import { Database } from "bun:sqlite";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { computeStats } from "../stats.ts";
import { applyPatch, type LoopEvent } from "../store.ts";
import { DB_FILE, MIGRATIONS, openDb, SqliteStore, type StoreOps, schemaVersion } from "./store.ts";

export class ProjectImportRefused extends Error {}
export const SKIPPED_TABLES = [
  "daemons",
  "node_leases",
  "node_slots",
  "node_pending_signals",
  "node_signal_acks",
] as const;
type Row = Record<string, unknown>;
const scoped = (k: string, v: unknown): string => `${k}:${String(v)}`;
const idRow = (r: Row): Row => r;
const pkRow = (r: Row, k: string): Row => ({ ...r, project_key: k });
const pkScoped =
  (col: string) =>
  (r: Row, k: string): Row => ({ ...r, project_key: k, [col]: scoped(k, r[col]) });

export const COPIED_TABLES: Readonly<Record<string, (row: Row, key: string) => Row | undefined>> = {
  runs: pkRow,
  criteria: idRow,
  progress: idRow,
  events: pkRow,
  intents: pkScoped("dedupe"),
  heartbeats: pkScoped("run_key"),
  actions: pkRow,
  notices: pkScoped("dedupe"),
  plans: pkScoped("id"),
  plan_items: (r, k) => ({ ...r, plan_id: scoped(k, r.plan_id) }),
  plan_memory: pkScoped("key"),
  ci_state: idRow,
  run_graphs: idRow,
  graph_nodes: idRow,
  review_tasks: idRow,
  waits: (r, k) => ({ ...r, owner: scoped(k, r.owner), subject: scoped(k, r.subject) }),
  signals: (r, k) => ({ ...r, dedupe: scoped(k, r.dedupe), subject: scoped(k, r.subject) }),
  pr_reviews: idRow,
  ticket_agents: pkRow,
  meta: (r, k) => (r.key === "plan_index" ? { ...r, key: scoped(k, r.key) } : undefined),
};

const PROJECT_COLUMN_TABLES =
  "runs events intents notices actions heartbeats plans plan_memory ticket_agents".split(" ");
const RUN_KEYED_TABLES = "criteria progress ci_state run_graphs graph_nodes".split(" ");
const ID_TABLES = [
  "progress",
  "events",
  "intents",
  "actions",
  "notices",
  "signals",
  "review_tasks",
] as const;
type IdTable = (typeof ID_TABLES)[number];
type IdOffsets = Record<IdTable, number>;
const SCRATCH = `${DB_FILE}.import-project`;
export type ProjectImportResult = { counts: Record<string, number>; detached: string[] };

const refuse = (msg: string): never => {
  throw new ProjectImportRefused(msg);
};
const rows = (db: Database, sql: string, ...params: (string | number)[]): Row[] =>
  db.query(sql).all(...params) as Row[];
const removeScratch = (loopDir: string): void => {
  for (const n of readdirSync(loopDir))
    if (n === SCRATCH || n.startsWith(`${SCRATCH}-`) || n.startsWith(`${SCRATCH}.bak-`))
      rmSync(join(loopDir, n), { force: true });
};

const openScratch = (source: string, loopDir: string): Database => {
  copyFileSync(source, join(loopDir, SCRATCH));
  const peek = new Database(join(loopDir, SCRATCH));
  let version = -1;
  try {
    version = schemaVersion(peek);
  } catch {
  } finally {
    peek.close();
  }
  if (version <= 0) refuse(`${source} is not a Loop database`);
  if (version > MIGRATIONS.length)
    refuse(
      `${source} was written by a newer Loop (schema ${version}, this one knows ${MIGRATIONS.length})`,
    );
  return openDb(loopDir, MIGRATIONS, SCRATCH);
};

const checkSource = (src: Database): void => {
  const scopedTables = PROJECT_COLUMN_TABLES.filter(
    (t) => src.query(`SELECT 1 FROM ${t} WHERE project_key != '' LIMIT 1`).get() !== null,
  );
  if (scopedTables.length)
    refuse(
      `the old database already has Project-scoped rows (in ${scopedTables.join(", ")}): it is a cloud database, not a standalone Loop's`,
    );
  const unsettled = [
    ...rows(
      src,
      "SELECT key, phase FROM runs WHERE phase NOT IN ('done', 'blocked') ORDER BY key",
    ).map((r) => `${r.key} (${r.phase})`),
    ...rows(
      src,
      "SELECT id, phase FROM plans WHERE phase NOT IN ('finished', 'abandoned') ORDER BY id",
    ).map((r) => `planning round ${r.id} (${r.phase})`),
  ];
  if (unsettled.length)
    refuse(
      `the old Loop still has work under way: ${unsettled.join(", ")}. Let it finish or block on the old machine, stop that Loop, take a new copy and import again`,
    );
};

const OLD_MACHINE = {
  worktree: null,
  localBranch: null,
  devSessionId: null,
  qaSessionId: null,
} as const;

export const detachBlockedRun = (ops: StoreOps, key: string): boolean => {
  const run = ops.load(key);
  if (run?.phase !== "blocked") return false;
  const devReset =
    run.kind === "dev" ? { dev: { reviewSessionId: null, prUrl: null, activeNodeId: null } } : {};
  const next = applyPatch(run, {
    ...OLD_MACHINE,
    findings: null,
    resumeFrom: "claimed",
    cleanupNote: null,
    ...devReset,
  });
  const graph =
    ops.db.query("SELECT 1 FROM run_graphs WHERE run_key = ?").get(key) !== null ||
    ops.db.query("SELECT 1 FROM graph_nodes WHERE run_key = ?").get(key) !== null;
  if (isDeepStrictEqual(next, run) && !graph) return false;
  ops.put(next);
  ops.db.query("DELETE FROM graph_nodes WHERE run_key = ?").run(key);
  ops.db.query("DELETE FROM run_graphs WHERE run_key = ?").run(key);
  return true;
};

const normalise = (src: Database, now: () => Date): string[] => {
  const ops = new SqliteStore("", src, now);
  return src.transaction(() => {
    src.run(
      "UPDATE graph_nodes SET status = 'pending' WHERE status = 'running' AND scheduled_by IS NOT NULL",
    );
    src.run("UPDATE graph_nodes SET scheduled_by = NULL");
    src.run("UPDATE review_tasks SET status = 'pending' WHERE status = 'running'");
    const detached: string[] = [];
    for (const run of ops.all()) {
      if (run.phase === "blocked") {
        if (detachBlockedRun(ops, run.key)) detached.push(run.key);
      } else {
        const next = applyPatch(run, {
          ...OLD_MACHINE,
          ...(run.kind === "dev" ? { dev: { reviewSessionId: null } } : {}),
        });
        if (!isDeepStrictEqual(next, run)) ops.put(next);
      }
    }
    return detached;
  })();
};

const conflicts = (target: Database, src: Database, key: string): string[] => {
  const found: string[] = [];
  for (const t of PROJECT_COLUMN_TABLES) {
    const { n } = target.query(`SELECT COUNT(*) AS n FROM ${t} WHERE project_key = ?`).get(key) as {
      n: number;
    };
    if (n > 0) found.push(`${t} has ${n} rows of ${key}`);
  }
  for (const [t, col] of [
    ["meta", "key"],
    ["waits", "owner"],
    ["signals", "dedupe"],
  ] as const)
    if (
      target
        .query(`SELECT 1 FROM ${t} WHERE ${col} >= ? AND ${col} < ? LIMIT 1`)
        .get(`${key}:`, `${key};`)
    )
      found.push(`${t} has rows of ${key}`);
  const overlap = (table: string, ...cols: string[]) => {
    const probe = target.query(
      `SELECT 1 FROM ${table} WHERE ${cols.map((c) => `${c} = ?`).join(" AND ")} LIMIT 1`,
    );
    const hit = rows(src, `SELECT DISTINCT ${cols.join(", ")} FROM ${table}`).find(
      (r) => probe.get(...cols.map((c) => r[c] as string | number)) !== null,
    );
    if (hit) found.push(`${table} already has ${cols.map((c) => String(hit[c])).join(" ")}`);
  };
  overlap("runs", "key");
  for (const t of RUN_KEYED_TABLES) overlap(t, "run_key");
  overlap("review_tasks", "repo", "pr", "head_sha");
  overlap("pr_reviews", "repo", "pr");
  return found;
};

const readIdOffsets = (target: Database): IdOffsets => {
  const out = {} as IdOffsets;
  const seqStmt = target.query(
    "SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = ?), 0) AS s",
  );
  for (const t of ID_TABLES)
    out[t] = Math.max(
      (target.query(`SELECT COALESCE(MAX(id), 0) AS m FROM ${t}`).get() as { m: number }).m,
      (seqStmt.get(t) as { s: number }).s,
    );
  return out;
};

const remapIds = (data: unknown, offsets: IdOffsets, shiftOwnId = false): unknown => {
  if (
    typeof data !== "object" ||
    data === null ||
    Array.isArray(data) ||
    (!offsets.actions && !offsets.intents)
  )
    return data;
  const out = { ...(data as Record<string, unknown>) };
  if (shiftOwnId && typeof out.id === "number" && offsets.actions > 0) out.id += offsets.actions;
  for (const f of ["actionId", "of", "undoOf"])
    if (typeof out[f] === "number" && offsets.actions > 0)
      out[f] = (out[f] as number) + offsets.actions;
  if (typeof out.intentId === "number" && offsets.intents > 0) out.intentId += offsets.intents;
  return out;
};
const remapNoticeDedupe = (dedupe: string, offsets: IdOffsets): string =>
  offsets.actions > 0
    ? dedupe.replace(
        /^operator:action:(\d+)$/,
        (_, n) => `operator:action:${Number(n) + offsets.actions}`,
      )
    : dedupe;
const isNoteEvt = (kind: unknown) =>
  kind === "operator_note_queued" || kind === "operator_note_revoked";

const copy = (
  target: Database,
  src: Database,
  key: string,
  offsets: IdOffsets,
): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const [table, rewrite] of Object.entries(COPIED_TABLES)) {
    let n = 0;
    const idShift = (ID_TABLES as readonly string[]).includes(table)
      ? offsets[table as IdTable]
      : 0;
    for (const row of rows(src, `SELECT * FROM ${table} ORDER BY rowid`)) {
      const next = rewrite(row, key);
      if (!next) continue;
      const out: Row = idShift > 0 ? { ...next, id: Number(next.id) + idShift } : { ...next };
      if (table === "actions" && typeof out.data === "string")
        out.data = JSON.stringify(remapIds(JSON.parse(out.data), offsets));
      else if (table === "events" && typeof out.data === "string" && out.data !== "{}")
        out.data = JSON.stringify(remapIds(JSON.parse(out.data), offsets, isNoteEvt(out.kind)));
      else if (table === "notices" && offsets.actions > 0)
        out.dedupe = scoped(key, remapNoticeDedupe(String(row.dedupe), offsets));
      const cols = Object.keys(out);
      target
        .query(
          `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
        )
        .run(...(cols.map((c) => out[c]) as (string | number | null)[]));
      n++;
    }
    counts[table] = n;
  }
  return counts;
};

const verify = (
  before: SqliteStore,
  after: SqliteStore,
  counts: Record<string, number>,
  offsets: IdOffsets,
): void => {
  const same = (what: string, a: unknown, b: unknown) => {
    if (!isDeepStrictEqual(a, b)) throw new Error(`${what} differ after the import`);
  };
  const runs = before.all();
  const expectedEvents = before
    .eventsSync()
    .map((e) => remapIds(e, offsets, isNoteEvt(e.kind)) as LoopEvent);
  const afterEvents = after.eventsSync();
  const shiftId = <T extends { id: number }>(xs: T[], d: number) =>
    xs.map((x) => ({ ...x, id: x.id + d }));
  const checks: [string, unknown, unknown][] = [
    ["the runs", runs, after.all()],
    ["the events", expectedEvents, afterEvents],
    ["the stats", computeStats(expectedEvents), computeStats(afterEvents)],
    ["the planning rounds", before.plans(), after.plans()],
    ["the planning index", before.loadPlanIndex(), after.loadPlanIndex()],
    ["the planning memory", before.loadPlanMemory(), after.loadPlanMemory()],
    [
      "the pending intents",
      shiftId(before.pendingIntents(), offsets.intents),
      after.pendingIntents(),
    ],
    ["the stuck intents", shiftId(before.stuckIntents(), offsets.intents), after.stuckIntents()],
    [
      "the notices",
      before.notices().map((n) => ({
        ...n,
        id: n.id + offsets.notices,
        dedupe: remapNoticeDedupe(n.dedupe, offsets),
      })),
      after.notices(),
    ],
    [
      "the actions",
      before
        .actions()
        .map((a) => ({ ...a, id: a.id + offsets.actions, data: remapIds(a.data, offsets) })),
      after.actions(),
    ],
    ["the heartbeats", before.heartbeats(), after.heartbeats()],
    ["the waits", before.waits(), after.waits()],
  ];
  for (const [w, a, b] of checks) same(w, a, b);
  const crit = (s: SqliteStore, k: string) => {
    try {
      return s.loadCriteria(k).items;
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT") return "missing";
      throw e;
    }
  };
  for (const r of runs) {
    same(`the criteria of ${r.key}`, crit(before, r.key), crit(after, r.key));
    same(`the progress of ${r.key}`, before.readProgress(r.key), after.readProgress(r.key));
    same(`the graph of ${r.key}`, before.loadGraph(r.key), after.loadGraph(r.key));
    same(`the CI state of ${r.key}`, before.loadCi(r.key), after.loadCi(r.key));
  }
  for (const [table, n] of Object.entries(counts)) {
    const { n: had } = before.db
      .query(
        `SELECT COUNT(*) AS n FROM ${table}${table === "meta" ? " WHERE key = 'plan_index'" : ""}`,
      )
      .get() as { n: number };
    if (had !== n) throw new Error(`${table}: ${had} rows in the old database, ${n} written`);
  }
};

export const importProjectDb = (options: {
  source: string;
  projectKey: string;
  loopDir: string;
  now?: () => Date;
}): ProjectImportResult => {
  const { projectKey: key, loopDir } = options;
  const now = options.now ?? (() => new Date());
  if (!key || key.trim() !== key || /[/\\\0]|\.\./.test(key))
    refuse(`"${key}" is not a Project key`);
  const source = resolve(options.source);
  if (!existsSync(source) || !statSync(source).isFile()) refuse(`${source} is not a file`);
  if (existsSync(`${source}-wal`) && statSync(`${source}-wal`).size > 0)
    refuse(
      `${source}-wal is not empty: the copy is not whole. Make it with sqlite3 "<loop.db>" ".backup <copy>" and import the copy`,
    );
  if (source.startsWith(join(resolve(loopDir), SCRATCH)))
    refuse(`${source} has the name the import uses for its scratch copy: move it elsewhere first`);
  const targetFile = join(loopDir, DB_FILE);
  if (existsSync(targetFile) && realpathSync(targetFile) === realpathSync(source))
    refuse("the old database and the target are the same file");
  mkdirSync(loopDir, { recursive: true, mode: 0o700 });
  let src: Database | undefined;
  let target: Database | undefined;
  try {
    removeScratch(loopDir);
    src = openScratch(source, loopDir);
    checkSource(src);
    const detached = normalise(src, now);
    target = openDb(loopDir);
    const found = conflicts(target, src, key);
    if (found.length) refuse(`the target already has data for this Project: ${found.join("; ")}`);
    const before = new SqliteStore("", src, now);
    const into = target;
    const from = src;
    const counts = SqliteStore.forProject(target, loopDir, key, now).transaction((after) => {
      const offsets = readIdOffsets(into);
      const written = copy(into, from, key, offsets);
      verify(before, after, written, offsets);
      return written;
    });
    return { counts, detached };
  } finally {
    src?.close();
    target?.close();
    removeScratch(loopDir);
  }
};
