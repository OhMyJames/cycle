// Brings one Project's history from the `loop.db` of a standalone Loop into the shared cloud `loop.db` (CYC-616).
// Offline: the gateway is stopped. A standalone database wrote every row unscoped (`project_key` empty, no `<key>:`
// prefixes); here each row is written the way `SqliteStore.forProject` would have written it.
//
// The old file is never opened in place: it is copied next to the target (the container's `/tmp` is small), brought to
// the current schema there and normalised. Then one transaction on the target copies every Project table, reads the
// Project back through the store on both sides and compares them. Any difference rolls it back. Scratch files go in
// all cases.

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
import { applyPatch } from "../store.ts";
import { DB_FILE, openDb } from "./db.ts";
import { MIGRATIONS, schemaVersion } from "./schema.ts";
import { SqliteStore, StoreOps } from "./store.ts";

/** Why the import did not run. Nothing was written to the target. */
export class ProjectImportRefused extends Error {}

/**
 * The tables an import leaves out: the compute pool's runtime state (machines, slots, leases, the signals parked on
 * them). The scheduler rebuilds slots from `graph_nodes` (`NodeScheduler.backfillFromGraph`).
 */
export const SKIPPED_TABLES = [
  "daemons",
  "node_leases",
  "node_slots",
  "node_pending_signals",
  "node_signal_acks",
] as const;

type Row = Record<string, unknown>;
/** How a row of the old database is written for the Project `key`; `undefined` drops the row. */
type Rewrite = (row: Row, key: string) => Row | undefined;

const scoped = (key: string, value: unknown): string => `${key}:${String(value)}`;

/**
 * Every table an import copies, in insert order (`plans` before `plan_items`), and how its rows change. Mirrors
 * `StoreOps`: the columns it scopes with `#scope` get the `<key>:` prefix, and the tables it filters by `project_key`
 * get that column. Ids are kept: actions, events and intent dedupes name actions and intents by id (operator undo,
 * queued notes, retries), so the target must not have them taken (`conflicts`).
 */
export const COPIED_TABLES: Readonly<Record<string, Rewrite>> = {
  runs: (r, k) => ({ ...r, project_key: k }),
  criteria: (r) => r,
  progress: (r) => r,
  events: (r, k) => ({ ...r, project_key: k }),
  intents: (r, k) => ({ ...r, project_key: k, dedupe: scoped(k, r.dedupe) }),
  heartbeats: (r, k) => ({ ...r, project_key: k, run_key: scoped(k, r.run_key) }),
  actions: (r, k) => ({ ...r, project_key: k }),
  notices: (r, k) => ({ ...r, project_key: k, dedupe: scoped(k, r.dedupe) }),
  plans: (r, k) => ({ ...r, project_key: k, id: scoped(k, r.id) }),
  plan_items: (r, k) => ({ ...r, plan_id: scoped(k, r.plan_id) }),
  plan_memory: (r, k) => ({ ...r, project_key: k, key: scoped(k, r.key) }),
  ci_state: (r) => r,
  run_graphs: (r) => r,
  graph_nodes: (r) => r,
  review_tasks: (r) => r,
  waits: (r, k) => ({ ...r, owner: scoped(k, r.owner), subject: scoped(k, r.subject) }),
  signals: (r, k) => ({ ...r, dedupe: scoped(k, r.dedupe), subject: scoped(k, r.subject) }),
  pr_reviews: (r) => r,
  // Only the planning index belongs to a Project; `schema_version` is the target's own.
  meta: (r, k) => (r.key === "plan_index" ? { ...r, key: scoped(k, r.key) } : undefined),
};

const PROJECT_COLUMN_TABLES = [
  "runs",
  "events",
  "intents",
  "notices",
  "actions",
  "heartbeats",
  "plans",
  "plan_memory",
];
const RUN_KEYED_TABLES = ["criteria", "progress", "ci_state", "run_graphs", "graph_nodes"];
/** Tables whose `id` is an autoincrement the import keeps. */
const ID_TABLES = [
  "progress",
  "events",
  "intents",
  "actions",
  "notices",
  "signals",
  "review_tasks",
];
const SETTLED_RUN_PHASES = ["done", "blocked"];
const SETTLED_PLAN_PHASES = ["finished", "abandoned"];
const SCRATCH = `${DB_FILE}.import-project`;

export type ProjectImportResult = {
  /** Rows written, per table. */
  counts: Record<string, number>;
  /** Blocked runs whose worktree and sessions on the old machine were let go: put back, they are claimed again. */
  detached: string[];
};

const refuse = (message: string): never => {
  throw new ProjectImportRefused(message);
};

const rows = (db: Database, sql: string, ...params: (string | number)[]): Row[] =>
  db.query(sql).all(...params) as Row[];

/** Same rules as `SqliteStore.forProject`, said before anything is opened. */
const checkKey = (key: string): void => {
  if (
    key === "" ||
    key.trim() !== key ||
    key.includes("/") ||
    key.includes("\\") ||
    key.includes("..") ||
    key.includes("\0")
  )
    refuse(`"${key}" is not a Project key`);
};

const removeScratch = (loopDir: string): void => {
  for (const name of readdirSync(loopDir)) {
    if (name === SCRATCH || name.startsWith(`${SCRATCH}-`) || name.startsWith(`${SCRATCH}.bak-`))
      rmSync(join(loopDir, name), { force: true });
  }
};

/** A copy of the old database at the current schema, or a refusal saying why it cannot be one. */
const openScratch = (source: string, loopDir: string): Database => {
  copyFileSync(source, join(loopDir, SCRATCH));
  const peek = new Database(join(loopDir, SCRATCH));
  let version: number;
  try {
    version = schemaVersion(peek);
  } catch {
    version = -1;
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

/** What in the old database cannot come over as it is: rows of some Project, and work that is not settled. */
const checkSource = (src: Database): void => {
  const scopedTables = PROJECT_COLUMN_TABLES.filter(
    (t) => src.query(`SELECT 1 FROM ${t} WHERE project_key != '' LIMIT 1`).get() !== null,
  );
  if (scopedTables.length > 0)
    refuse(
      `the old database already has Project-scoped rows (in ${scopedTables.join(", ")}): it is a cloud database, not a standalone Loop's`,
    );
  const marks = (list: string[]) => list.map(() => "?").join(", ");
  const active = rows(
    src,
    `SELECT key, phase FROM runs WHERE phase NOT IN (${marks(SETTLED_RUN_PHASES)}) ORDER BY key`,
    ...SETTLED_RUN_PHASES,
  ).map((r) => `${r.key} (${r.phase})`);
  const planning = rows(
    src,
    `SELECT id, phase FROM plans WHERE phase NOT IN (${marks(SETTLED_PLAN_PHASES)}) ORDER BY id`,
    ...SETTLED_PLAN_PHASES,
  ).map((r) => `planning round ${r.id} (${r.phase})`);
  const unsettled = [...active, ...planning];
  if (unsettled.length > 0)
    refuse(
      `the old Loop still has work under way: ${unsettled.join(", ")}. Let it finish or block on the old machine, stop that Loop, take a new copy and import again`,
    );
};

/** What a run holds that points at the old machine: its worktree, local branch and sessions. */
const OLD_MACHINE = {
  worktree: null,
  localBranch: null,
  devSessionId: null,
  qaSessionId: null,
} as const;

/**
 * A blocked run as it comes over from another machine (written through `ops`, which must be the unscoped store of the
 * old database). It lets go of the worktree, local branch and sessions, and of its Task Graph, whose passed nodes'
 * commits are on the old machine's branch: the claim plans it again. `resumeFrom` becomes `claimed`, as `removeWorktree`
 * does for a run that is not blocked (for a blocked one it ends the run instead, which an import must not do): put back,
 * the run is claimed again with a new worktree and new sessions. Leaving `resumeFrom` empty would put a dev run straight
 * into `dev`, which needs a worktree. Returns whether anything changed.
 */
export const detachBlockedRun = (ops: StoreOps, key: string): boolean => {
  const run = ops.load(key);
  if (run === undefined || run.phase !== "blocked") return false;
  const next = applyPatch(run, {
    ...OLD_MACHINE,
    findings: null,
    resumeFrom: "claimed",
    cleanupNote: null,
    ...(run.kind === "dev"
      ? { dev: { reviewSessionId: null, prUrl: null, activeNodeId: null } }
      : {}),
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

/**
 * What only made sense on the old machine. Blocked runs are detached (`detachBlockedRun`). Done runs forget the old
 * worktree and sessions too, so the cloud's cleanup does not try to remove a path and branches that are not there.
 * Graph nodes and review tasks held by a lease or claimer that is gone go back to waiting. Returns the detached keys.
 */
const normalise = (src: Database, now: () => Date): string[] => {
  const ops = new StoreOps("", src, now);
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
        continue;
      }
      const next = applyPatch(run, {
        ...OLD_MACHINE,
        ...(run.kind === "dev" ? { dev: { reviewSessionId: null } } : {}),
      });
      if (!isDeepStrictEqual(next, run)) ops.put(next);
    }
    return detached;
  })();
};

/** Rows of the target that would meet the imported ones. Any of them means the Project was there already. */
const conflicts = (target: Database, src: Database, key: string): string[] => {
  const found: string[] = [];
  for (const t of PROJECT_COLUMN_TABLES) {
    const n = (
      target.query(`SELECT COUNT(*) AS n FROM ${t} WHERE project_key = ?`).get(key) as {
        n: number;
      }
    ).n;
    if (n > 0) found.push(`${t} has ${n} rows of ${key}`);
  }
  const prefix = `${key}:`;
  const like = `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  for (const [t, column] of [
    ["meta", "key"],
    ["waits", "owner"],
    ["signals", "dedupe"],
  ] as const) {
    if (target.query(`SELECT 1 FROM ${t} WHERE ${column} LIKE ? ESCAPE '\\' LIMIT 1`).get(like))
      found.push(`${t} has rows of ${key}`);
  }
  const overlap = (table: string, columns: string[]) => {
    const theirs = rows(src, `SELECT DISTINCT ${columns.join(", ")} FROM ${table}`);
    const where = columns.map((c) => `${c} = ?`).join(" AND ");
    const probe = target.query(`SELECT 1 FROM ${table} WHERE ${where} LIMIT 1`);
    const hit = theirs.find(
      (r) => probe.get(...columns.map((c) => r[c] as string | number)) !== null,
    );
    if (hit !== undefined)
      found.push(`${table} already has ${columns.map((c) => String(hit[c])).join(" ")}`);
  };
  for (const t of ID_TABLES) {
    const range = src.query(`SELECT MIN(id) AS lo, MAX(id) AS hi FROM ${t}`).get() as {
      lo: number | null;
      hi: number | null;
    };
    if (range.lo === null || range.hi === null) continue;
    const taken = target
      .query(`SELECT COUNT(*) AS n FROM ${t} WHERE id BETWEEN ? AND ?`)
      .get(range.lo, range.hi) as { n: number };
    if (taken.n > 0) found.push(`${t} already uses ids ${range.lo}..${range.hi}`);
  }
  overlap("runs", ["key"]);
  for (const t of RUN_KEYED_TABLES) overlap(t, ["run_key"]);
  overlap("review_tasks", ["repo", "pr", "head_sha"]);
  overlap("pr_reviews", ["repo", "pr"]);
  return found;
};

const copy = (target: Database, src: Database, key: string): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const [table, rewrite] of Object.entries(COPIED_TABLES)) {
    let n = 0;
    for (const row of rows(src, `SELECT * FROM ${table} ORDER BY rowid`)) {
      const next = rewrite(row, key);
      if (next === undefined) continue;
      const columns = Object.keys(next);
      target
        .query(
          `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        )
        .run(...(columns.map((c) => next[c]) as (string | number | null)[]));
      n++;
    }
    counts[table] = n;
  }
  return counts;
};

/** A read that throws ENOENT for "there is none", as a value both sides can be compared on. */
const orMissing = <T>(read: () => T): T | "missing" => {
  try {
    return read();
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return "missing";
    throw error;
  }
};

/** The Project as the store reads it, before (`src`, unscoped) and after (`target`, scoped): it must be the same. */
const verify = (before: StoreOps, after: StoreOps, counts: Record<string, number>): void => {
  const same = (what: string, a: unknown, b: unknown) => {
    if (!isDeepStrictEqual(a, b)) throw new Error(`${what} differ after the import`);
  };
  const runs = before.all();
  same("the runs", runs, after.all());
  const events = before.events();
  same("the events", events, after.events());
  same("the stats", computeStats(events), computeStats(after.events()));
  for (const r of runs) {
    same(
      `the criteria of ${r.key}`,
      orMissing(() => before.loadCriteria(r.key).items),
      orMissing(() => after.loadCriteria(r.key).items),
    );
    same(`the progress of ${r.key}`, before.readProgress(r.key), after.readProgress(r.key));
    same(`the graph of ${r.key}`, before.loadGraph(r.key), after.loadGraph(r.key));
    same(`the CI state of ${r.key}`, before.loadCi(r.key), after.loadCi(r.key));
  }
  same("the planning rounds", before.plans(), after.plans());
  same("the planning index", before.loadPlanIndex(), after.loadPlanIndex());
  same("the planning memory", before.loadPlanMemory(), after.loadPlanMemory());
  same("the pending intents", before.pendingIntents(), after.pendingIntents());
  same("the stuck intents", before.stuckIntents(), after.stuckIntents());
  same("the notices", before.notices(), after.notices());
  same("the actions", before.actions(), after.actions());
  same("the heartbeats", before.heartbeats(), after.heartbeats());
  same("the waits", before.waits(), after.waits());
  for (const [table, n] of Object.entries(counts)) {
    const had = (
      before.db
        .query(
          `SELECT COUNT(*) AS n FROM ${table}${table === "meta" ? " WHERE key = 'plan_index'" : ""}`,
        )
        .get() as { n: number }
    ).n;
    if (had !== n) throw new Error(`${table}: ${had} rows in the old database, ${n} written`);
  }
};

/**
 * Imports the history in the standalone Loop database `source` as the Project `projectKey` into `<loopDir>/loop.db`
 * (made if it is not there). Throws `ProjectImportRefused` when the Project already has data in the target, the source
 * is not a settled standalone database, or the two are the same file; the target is then unchanged. Run it with the
 * gateway stopped.
 */
export const importProjectDb = (options: {
  source: string;
  projectKey: string;
  loopDir: string;
  now?: () => Date;
}): ProjectImportResult => {
  const { projectKey: key, loopDir } = options;
  const now = options.now ?? (() => new Date());
  checkKey(key);
  const source = resolve(options.source);
  if (!existsSync(source) || !statSync(source).isFile()) refuse(`${source} is not a file`);
  const wal = `${source}-wal`;
  if (existsSync(wal) && statSync(wal).size > 0)
    refuse(
      `${wal} is not empty: the copy is not whole. Make it with sqlite3 "<loop.db>" ".backup <copy>" and import the copy`,
    );
  if (resolve(source).startsWith(join(resolve(loopDir), SCRATCH)))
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
    if (found.length > 0)
      refuse(`the target already has data for this Project: ${found.join("; ")}`);
    const before = new StoreOps("", src, now);
    const scopedStore = SqliteStore.forProject(target, loopDir, key, now);
    const into = target;
    const from = src;
    const counts = scopedStore.transaction((after) => {
      const counts = copy(into, from, key);
      verify(before, after, counts);
      return counts;
    });
    return { counts, detached };
  } finally {
    src?.close();
    target?.close();
    removeScratch(loopDir);
  }
};
