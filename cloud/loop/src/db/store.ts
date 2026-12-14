import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CriteriaBook } from "../criteria.ts";
import { type TaskGraph, TaskGraphSchema } from "../graph.ts";
import { computeStats, type Stats } from "../stats.ts";
import * as S from "../store.ts";
import { resolveProjectIssueKey, shortProjectKey } from "../types.ts";

type Stmt = ReturnType<Database["query"]>;
type RawRow = Record<string, unknown>;
type SqlArg = string | number | null;
type Json = Record<string, string | number | boolean>;
type EventRow = { ts: string; run: string; kind: string; data: string };

const getDbMap = <V>(cache: WeakMap<Database, Map<string, V>>, db: Database): Map<string, V> => {
  let map = cache.get(db);
  if (!map) {
    map = new Map();
    cache.set(db, map);
  }
  return map;
};
const STMT_CACHE = new WeakMap<Database, Map<string, Stmt>>();
const SESSION_CACHE = new WeakMap<Database, Map<string, Set<string>>>();
const STATS_CACHE = new WeakMap<Database, Map<string, { maxId: number; value: Stats }>>();

const stmt = (db: Database, sql: string, cacheable = true): Stmt => {
  if (!cacheable) return db.query(sql);
  const map = getDbMap(STMT_CACHE, db);
  let s = map.get(sql);
  if (!s) {
    s = db.query(sql);
    map.set(sql, s);
  }
  return s;
};
const jp = (v: unknown) => JSON.parse(v as string);
const jArr = (raw: unknown): unknown[] => {
  if (typeof raw !== "string" || !raw || raw === "[]") return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};
const camel = <T = RawRow>(r: RawRow): T =>
  Object.fromEntries(
    Object.entries(r).map(([k, v]) => [
      k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
      v,
    ]),
  ) as T;
const inSql = (xs: readonly unknown[]) => xs.map(() => "?").join(",");
const addIds = (set: Set<string> | undefined, ...ids: unknown[]) => {
  if (set) for (const id of ids) if (typeof id === "string" && id !== "") set.add(id);
};

type IntentStatus = "pending" | "done" | "stuck";
export type Intent = {
  id: number;
  runKey: string;
  kind: string;
  payload: unknown;
  dedupe: string;
  status: IntentStatus;
  attempts: number;
  lastError: string | null;
  nextAt: string | null;
  waits: number;
  createdAt: string;
  updatedAt: string;
};
export type Notice = {
  id: number;
  runKey: string;
  kind: string;
  text: string;
  dedupe: string;
  createdAt: string;
  sessionKind: string | null;
  sessionId: string | null;
  dismissedAt: string | null;
  dismissedBy: string | null;
};
export type ReviewTask = {
  id: number;
  repo: string;
  pr: number;
  headSha: string;
  origin: string;
  status: "pending" | "running" | "done";
  decision: string | null;
  verdict: unknown;
  sessions: string[];
  commented: string[];
  createdAt: string;
  updatedAt: string;
};
export type Wait = {
  owner: string;
  subject: string;
  recheckAt: string;
  wokenAt: string | null;
  createdAt: string;
};

const COLUMN_FIELDS =
  "key kind phase round issueId issueNumber title worktree blockedReason resumeFrom prUrl startedAt updatedAt".split(
    " ",
  );

const toRecord = (r: RawRow, validate = true): S.RunRecord => {
  const { state, projectKey: _p, ...cols } = camel(r);
  const raw = jp(state) as RawRow;
  if (validate || (r.kind === "dev" && !raw.dev))
    return S.RunRecordSchema.parse({ ...raw, ...cols });
  return {
    ...raw,
    ...cols,
    worktree: (cols.worktree as string | null) ?? null,
    blockedReason: (cols.blockedReason as string | null) ?? null,
    resumeFrom: (cols.resumeFrom as S.RunRecord["resumeFrom"]) ?? null,
    cleanedAt: (raw.cleanedAt as string | null | undefined) ?? null,
    findings: (raw.findings as string | null | undefined) ?? "",
    replacedSessions: Array.isArray(raw.replacedSessions) ? (raw.replacedSessions as string[]) : [],
  } as S.RunRecord;
};

const GRAPH_NODE_COLS =
  "run_key, node_id, position, origin, title, goal, depends_on, files_hint, verify, status, session_id, commit_sha, rounds, last_error, summary, started_at, finished_at, role, verdict, report, inputs, artifacts, verdict_ref";
const toGraphNode = (r: RawRow): TaskGraph["nodes"][number] => {
  const {
    runKey: _r,
    nodeId,
    dependsOn,
    filesHint,
    verify,
    inputs,
    artifacts,
    role,
    ...rest
  } = camel<Record<string, unknown>>(r);
  return {
    ...rest,
    id: nodeId as string,
    role: ((role as string | null) ?? "dev") as TaskGraph["nodes"][number]["role"],
    dependsOn: jp(dependsOn) as string[],
    filesHint: jp(filesHint) as string[],
    verify: jp(verify) as string[],
    inputs: jArr(inputs) as TaskGraph["nodes"][number]["inputs"],
    artifacts: jArr(artifacts) as TaskGraph["nodes"][number]["artifacts"],
  } as TaskGraph["nodes"][number];
};
const toGraph = (m: RawRow, rows: RawRow[], validate = true): TaskGraph => {
  const c = camel<Record<string, unknown>>(m);
  const g = {
    runKey: c.runKey as string,
    source: c.source as TaskGraph["source"],
    revision: c.revision as number,
    currentNodeId: (c.currentNodeId as string | null) ?? null,
    createdAt: c.createdAt as string,
    updatedAt: c.updatedAt as string,
    nodes: rows.map(toGraphNode),
  };
  return validate ? TaskGraphSchema.parse(g) : g;
};
const toEvent = (r: EventRow): S.LoopEvent =>
  r.data === "{}"
    ? { ts: r.ts, run: r.run, kind: r.kind }
    : { ts: r.ts, run: r.run, kind: r.kind, ...jp(r.data) };

const RUN_COLS =
  "key, project_key, kind, phase, round, issue_id, issue_number, title, worktree, blocked_reason, resume_from, pr_url, started_at, updated_at, state";
const UPSERT_RUN_SQL = `INSERT INTO runs (${RUN_COLS}) VALUES (${Array(15).fill("?").join(",")}) ON CONFLICT (key) DO UPDATE SET ${RUN_COLS.split(
  ", ",
)
  .slice(1)
  .map((c) => `${c} = excluded.${c}`)
  .join(", ")}`;

export type TicketAgentActor = { actor: string; actorKind?: string };
export type TicketAgentChange = {
  previous: string | null;
  agent: string | null;
  actionId: number;
};

export type StoreOps = SqliteStore;
export class SqliteStore {
  readonly dir: string;
  readonly db: Database;
  readonly now: () => Date;
  readonly projectKey: string;
  readonly #ownsDb: boolean;

  constructor(dir: string, db: Database, now: () => Date, projectKey = "", ownsDb = false) {
    this.dir = dir;
    this.db = db;
    this.now = now;
    this.projectKey = projectKey;
    this.#ownsDb = ownsDb;
  }
  static open = (dir: string, now: () => Date) => new SqliteStore(dir, openDb(dir), now, "", true);
  static forProject(
    db: Database,
    dir: string,
    projectKey: string,
    now: () => Date,
    _c?: unknown,
  ): SqliteStore {
    const t = projectKey.trim();
    if (!t || t !== projectKey || /[/\\\0]|\.\./.test(t))
      throw new Error(`invalid projectKey for shared store: ${projectKey}`);
    return new SqliteStore(dir, db, now, t, false);
  }
  close(): void {
    if (this.#ownsDb) this.db.close();
  }
  #q = (sql: string, cacheable = true): Stmt => stmt(this.db, sql, cacheable);
  #all = <T = RawRow>(sql: string, ...args: SqlArg[]): T[] => this.#q(sql).all(...args) as T[];
  #get = <T = RawRow>(sql: string, ...args: SqlArg[]): T | null =>
    this.#q(sql).get(...args) as T | null;
  #run = (sql: string, ...args: SqlArg[]): number => this.#q(sql).run(...args).changes;
  #iso = (): string => this.now().toISOString();
  #scope = (v: string): string => (this.projectKey === "" ? v : `${this.projectKey}:${v}`);
  #unscope = (v: string): string =>
    this.projectKey !== "" && v.startsWith(`${this.projectKey}:`)
      ? v.slice(this.projectKey.length + 1)
      : v;
  #cachedSessions = () => SESSION_CACHE.get(this.db)?.get(this.projectKey);
  #runs = (where = ""): S.RunRecord[] =>
    this.#all(`SELECT * FROM runs WHERE project_key = ?${where} ORDER BY key`, this.projectKey).map(
      (r) => toRecord(r),
    );
  #events = (where: string, args: SqlArg[], cacheable = true): S.LoopEvent[] =>
    (
      this.#q(
        `SELECT ts, run, kind, data FROM events WHERE project_key = ?${where} ORDER BY id`,
        cacheable,
      ).all(this.projectKey, ...args) as EventRow[]
    ).map(toEvent);

  invalidateCaches(): void {
    SESSION_CACHE.get(this.db)?.delete(this.projectKey);
    STATS_CACHE.get(this.db)?.delete(this.projectKey);
  }
  transaction<T>(fn: (tx: StoreOps) => T): T {
    return this.db.transaction(() => {
      try {
        const res = fn(this);
        if (res instanceof Promise) throw new Error("a transaction callback cannot be async");
        return res;
      } catch (err) {
        this.invalidateCaches();
        throw err;
      }
    })();
  }
  load(key: string): S.RunRecord | undefined {
    const r = this.#get(
      "SELECT * FROM runs WHERE key = ? AND project_key = ?",
      key,
      this.projectKey,
    );
    return r ? toRecord(r) : undefined;
  }
  findRun(projectKey: string, rawKey: string): S.RunRecord | undefined {
    const p = resolveProjectIssueKey(projectKey || this.projectKey, rawKey);
    return !p
      ? projectKey
        ? undefined
        : this.load(rawKey)
      : (this.load(rawKey) ?? this.load(p.fullKey) ?? this.load(p.shortKey));
  }
  save = (record: S.RunRecord): S.RunRecord => this.put({ ...record, updatedAt: this.#iso() });
  put(n: S.RunRecord): S.RunRecord {
    const st: RawRow = { ...n };
    for (const k of COLUMN_FIELDS) delete st[k];
    const head: SqlArg[] = [
      n.key,
      this.projectKey,
      n.kind,
      n.phase,
      n.round,
      n.issueId,
      n.issueNumber,
      n.title,
    ];
    const tail: SqlArg[] = [
      n.worktree,
      n.blockedReason,
      n.resumeFrom,
      S.prUrlOf(n),
      n.startedAt,
      n.updatedAt,
      JSON.stringify(st),
    ];
    this.#run(UPSERT_RUN_SQL, ...head, ...tail);
    addIds(
      this.#cachedSessions(),
      n.devSessionId,
      n.qaSessionId,
      ...(n.replacedSessions ?? []),
      n.kind === "dev" ? n.dev?.reviewSessionId : null,
      n.kind === "dev" ? n.dev?.resultDocSessionId : null,
    );
    return n;
  }
  all = (): S.RunRecord[] => this.#runs();
  unfinished = async (): Promise<S.RunRecord[]> => this.#runs(" AND phase != 'done'");
  uncleanedTerminal = (): S.RunRecord[] =>
    this.#runs(" AND phase IN ('done', 'blocked') AND json_extract(state, '$.cleanedAt') IS NULL");

  loadCi(key: string): S.CiState {
    const r = this.#get("SELECT green_sha, checks FROM ci_state WHERE run_key = ?", key);
    return r ? { greenSha: r.green_sha as string | null, checks: jp(r.checks) } : S.NO_CI;
  }
  saveCi(key: string, patch: Partial<S.CiState>): void {
    const n = { ...this.loadCi(key), ...patch };
    const sql =
      "INSERT INTO ci_state (run_key, green_sha, checks, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (run_key) DO UPDATE SET green_sha = excluded.green_sha, checks = excluded.checks, updated_at = excluded.updated_at";
    this.#run(sql, key, n.greenSha, JSON.stringify(n.checks), this.#iso());
  }
  saveCriteria = (key: string, book: CriteriaBook): void =>
    void this.#run(
      "INSERT INTO criteria (run_key, items, updated_at) VALUES (?, ?, ?) ON CONFLICT (run_key) DO UPDATE SET items = excluded.items, updated_at = excluded.updated_at",
      key,
      JSON.stringify(book.items),
      this.#iso(),
    );
  loadCriteria(key: string): CriteriaBook {
    const r = this.#get("SELECT items FROM criteria WHERE run_key = ?", key);
    if (!r) throw Object.assign(new Error(`ENOENT: no criteria for ${key}`), { code: "ENOENT" });
    return CriteriaBook.restore(jp(r.items));
  }

  loadGraph(key: string): TaskGraph | undefined {
    const m = this.#get("SELECT * FROM run_graphs WHERE run_key = ?", key);
    return m
      ? toGraph(
          m,
          this.#all(
            `SELECT ${GRAPH_NODE_COLS} FROM graph_nodes WHERE run_key = ? ORDER BY position`,
            key,
          ),
        )
      : undefined;
  }
  loadGraphs(runKeys: readonly string[], validate = false): Map<string, TaskGraph> {
    const out = new Map<string, TaskGraph>();
    if (!runKeys.length) return out;
    const metas = this.#q(
      `SELECT * FROM run_graphs WHERE run_key IN (${inSql(runKeys)})`,
      runKeys.length <= 16,
    ).all(...runKeys) as RawRow[];
    if (!metas.length) return out;
    const keys = metas.map((m) => m.run_key as string);
    const rows = this.#q(
      `SELECT ${GRAPH_NODE_COLS} FROM graph_nodes WHERE run_key IN (${inSql(keys)}) ORDER BY run_key, position`,
      keys.length <= 16,
    ).all(...keys) as RawRow[];
    const grouped = new Map<string, RawRow[]>();
    for (const r of rows) {
      const k = r.run_key as string;
      const list = grouped.get(k) ?? [];
      if (!list.length) grouped.set(k, list);
      list.push(r);
    }
    for (const m of metas)
      out.set(m.run_key as string, toGraph(m, grouped.get(m.run_key as string) ?? [], validate));
    return out;
  }
  saveGraph(graph: TaskGraph): TaskGraph {
    const now = this.#iso();
    const j = JSON.stringify;
    const next = TaskGraphSchema.parse({ ...graph, updatedAt: now });
    this.db.transaction(() => {
      const metaSql =
        "INSERT INTO run_graphs (run_key, source, revision, current_node_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (run_key) DO UPDATE SET source = excluded.source, revision = excluded.revision, current_node_id = excluded.current_node_id, updated_at = excluded.updated_at";
      this.#run(
        metaSql,
        next.runKey,
        next.source,
        next.revision,
        next.currentNodeId,
        next.createdAt,
        next.updatedAt,
      );
      this.#run("DELETE FROM graph_nodes WHERE run_key = ?", next.runKey);
      const ins = this.#q(
        `INSERT INTO graph_nodes (${GRAPH_NODE_COLS}, updated_at) VALUES (${Array(24).fill("?").join(",")})`,
      );
      for (const n of next.nodes) {
        const a: SqlArg[] = [
          next.runKey,
          n.id,
          n.position,
          n.origin,
          n.title,
          n.goal,
          j(n.dependsOn),
          j(n.filesHint),
          j(n.verify),
          n.status,
        ];
        const b: SqlArg[] = [
          n.sessionId,
          n.commitSha,
          n.rounds,
          n.lastError,
          n.summary,
          n.startedAt,
          n.finishedAt,
          n.role,
          n.verdict,
          n.report,
        ];
        ins.run(...a, ...b, j(n.inputs), j(n.artifacts), n.verdictRef, now);
      }
    })();
    addIds(this.#cachedSessions(), ...next.nodes.map((n) => n.sessionId));
    return next;
  }
  deleteGraph(key: string): void {
    this.db.transaction(() => {
      this.#run("DELETE FROM graph_nodes WHERE run_key = ?", key);
      this.#run("DELETE FROM run_graphs WHERE run_key = ?", key);
    })();
  }

  appendProgress = (key: string, round: number, text: string) =>
    void this.#run(
      "INSERT INTO progress (run_key, round, ts, text) VALUES (?, ?, ?, ?)",
      key,
      round,
      this.#iso(),
      text.trim(),
    );
  readProgress = (key: string): string =>
    this.#all<{ round: number; ts: string; text: string }>(
      "SELECT round, ts, text FROM progress WHERE run_key = ? ORDER BY id",
      key,
    )
      .map((r) => `## Turn ${r.round} (${r.ts})\n\n${r.text}\n\n`)
      .join("");

  event = (run: string, kind: string, data: Json = {}) => {
    STATS_CACHE.get(this.db)?.delete(this.projectKey);
    const json = Object.keys(data).length ? JSON.stringify(data) : "{}";
    this.#run(
      "INSERT INTO events (project_key, ts, run, kind, data) VALUES (?, ?, ?, ?, ?)",
      this.projectKey,
      this.#iso(),
      run,
      kind,
      json,
    );
  };
  latestEvent(runKey: string, kind: string): S.LoopEvent | undefined {
    const r = this.#get<EventRow>(
      "SELECT ts, run, kind, data FROM events WHERE project_key = ? AND run = ? AND kind = ? ORDER BY id DESC LIMIT 1",
      this.projectKey,
      runKey,
      kind,
    );
    return r ? toEvent(r) : undefined;
  }
  eventsOfKinds = (kinds: string[], run?: string): S.LoopEvent[] =>
    !kinds.length
      ? []
      : this.#events(
          ` AND kind IN (${inSql(kinds)})${run === undefined ? "" : " AND run = ?"}`,
          [...kinds, ...(run === undefined ? [] : [run])],
          kinds.length <= 16,
        );
  eventsForRuns = (runs: readonly string[]) =>
    !runs.length ? [] : this.#events(` AND run IN (${inSql(runs)})`, [...runs], runs.length <= 16);
  eventsSince = (iso: string) => this.#events(" AND ts >= ?", [iso]);
  eventsSync = () => this.#events("", []);
  events = async () => this.eventsSync();

  stats(): Stats {
    const maxId =
      this.#get<{ id: number }>(
        "SELECT id FROM events WHERE project_key = ? ORDER BY id DESC LIMIT 1",
        this.projectKey,
      )?.id ?? 0;
    const dbMap = getDbMap(STATS_CACHE, this.db);
    const hit = dbMap.get(this.projectKey);
    if (hit && hit.maxId === maxId) return hit.value;
    const value = computeStats(this.eventsSync());
    dbMap.set(this.projectKey, { maxId, value });
    return value;
  }

  knownSessionIds(): string[] {
    const dbMap = getDbMap(SESSION_CACHE, this.db);
    let set = dbMap.get(this.projectKey);
    if (!set) {
      set = new Set<string>();
      const pk = this.projectKey;
      for (const r of this.#all("SELECT state FROM runs WHERE project_key = ?", pk)) {
        const s = jp(r.state) as RawRow;
        addIds(
          set,
          s.devSessionId,
          s.qaSessionId,
          s.reviewSessionId,
          (s.dev as RawRow | undefined)?.reviewSessionId,
          (s.dev as RawRow | undefined)?.resultDocSessionId,
          ...(Array.isArray(s.replacedSessions) ? s.replacedSessions : []),
        );
      }
      const nSql =
        pk === ""
          ? "SELECT session_id FROM graph_nodes WHERE session_id IS NOT NULL AND session_id != ''"
          : "SELECT gn.session_id FROM graph_nodes gn INNER JOIN runs r ON r.key = gn.run_key WHERE r.project_key = ? AND gn.session_id IS NOT NULL AND gn.session_id != ''";
      addIds(
        set,
        ...this.#all<{ session_id: string }>(nSql, ...(pk === "" ? [] : [pk])).map(
          (n) => n.session_id,
        ),
      );
      for (const p of this.#all("SELECT state FROM plans WHERE project_key = ?", pk))
        addIds(set, (jp(p.state) as RawRow).triageSessionId);
      for (const i of this.#all(
        "SELECT pi.state FROM plan_items pi INNER JOIN plans p ON p.id = pi.plan_id WHERE p.project_key = ?",
        pk,
      )) {
        const s = jp(i.state) as RawRow;
        addIds(set, s.shapeSessionId, s.qaSessionId);
      }
      const noticeSql =
        "SELECT session_id FROM notices WHERE project_key = ? AND session_id IS NOT NULL AND session_id != ''";
      addIds(set, ...this.#all<{ session_id: string }>(noticeSql, pk).map((n) => n.session_id));
      dbMap.set(pk, set);
    }
    return [...set];
  }

  #hydratePlans(pRows: { id: string; state: string }[]): S.PlanRound[] {
    if (!pRows.length) return [];
    const ids = pRows.map((r) => r.id);
    const iRows = this.#q(
      `SELECT plan_id, state FROM plan_items WHERE plan_id IN (${inSql(ids)}) ORDER BY plan_id, position`,
      ids.length <= 16,
    ).all(...ids) as {
      plan_id: string;
      state: string;
    }[];
    const byPlan = new Map<string, unknown[]>();
    for (const i of iRows) {
      const list = byPlan.get(i.plan_id) ?? [];
      if (!list.length) byPlan.set(i.plan_id, list);
      list.push(jp(i.state));
    }
    return pRows.map((r) =>
      S.PlanRoundSchema.parse({
        ...jp(r.state),
        id: this.#unscope(r.id),
        queue: byPlan.get(r.id) ?? [],
      }),
    );
  }

  timelinePage(limit: number, before?: { ts: string; id: string }) {
    const pk = this.projectKey;
    const cap = limit + 1;
    const pageRows = (table: string, idCol: string, sortExpr: string, exprArgs: SqlArg[]) => {
      const [where, tail] = !before
        ? ["", [cap]]
        : before.id === ""
          ? [" AND updated_at < ?", [before.ts, cap]]
          : [
              ` AND (updated_at < ? OR (updated_at = ? AND ${sortExpr} < ?))`,
              [before.ts, before.ts, ...exprArgs, before.id, cap],
            ];
      const sql = `SELECT ${idCol} AS raw_id, updated_at AS ts, ${sortExpr} AS sort_key FROM ${table} WHERE project_key = ?${where} ORDER BY updated_at DESC, ${idCol} DESC LIMIT ?`;
      return this.#all<{ raw_id: string; ts: string; sort_key: string }>(
        sql,
        ...exprArgs,
        pk,
        ...tail,
      );
    };
    const pExpr = "('plan:' || CASE WHEN ? = '' THEN id ELSE substr(id, length(?) + 2) END)";
    const merged = [
      ...pageRows("runs", "key", "('run:' || key)", []).map((r) => ({
        kind: "run" as const,
        ...r,
      })),
      ...pageRows("plans", "id", pExpr, [pk, pk]).map((p) => ({ kind: "plan" as const, ...p })),
    ].sort((a, b) => (b.ts !== a.ts ? (b.ts > a.ts ? 1 : -1) : b.sort_key > a.sort_key ? 1 : -1));
    const slice = merged.slice(0, limit);
    const rKeys = slice.filter((r) => r.kind === "run").map((r) => r.raw_id);
    const pIds = slice.filter((r) => r.kind === "plan").map((r) => r.raw_id);
    const runs = rKeys.length
      ? (
          this.#q(
            `SELECT * FROM runs WHERE project_key = ? AND key IN (${inSql(rKeys)})`,
            rKeys.length <= 16,
          ).all(pk, ...rKeys) as RawRow[]
        ).map((r) => toRecord(r, false))
      : [];
    const plans = pIds.length
      ? this.#hydratePlans(
          this.#q(
            `SELECT id, state FROM plans WHERE project_key = ? AND id IN (${inSql(pIds)})`,
            pIds.length <= 16,
          ).all(pk, ...pIds) as { id: string; state: string }[],
        )
      : [];
    return { runs, plans, hasMore: merged.length > limit };
  }

  runSummaries = () =>
    this.#all<{ key: string; kind: string; phase: string; startedAt: string; updatedAt: string }>(
      "SELECT key, kind, phase, started_at AS startedAt, updated_at AS updatedAt FROM runs WHERE project_key = ? ORDER BY key",
      this.projectKey,
    );
  runListRows = () =>
    this.#all<
      Pick<S.RunRecord, "key" | "title" | "kind" | "phase" | "round" | "startedAt" | "updatedAt">
    >(
      "SELECT key, title, kind, phase, round, started_at AS startedAt, updated_at AS updatedAt FROM runs WHERE project_key = ? ORDER BY key",
      this.projectKey,
    );
  eventsPage = (afterSeq: number, limit: number) => ({
    events: this.#all<{ seq: number; ts: string; run: string; kind: string }>(
      "SELECT id AS seq, ts, run, kind FROM events WHERE project_key = ? AND id > ? ORDER BY id LIMIT ?",
      this.projectKey,
      afterSeq,
      limit,
    ),
    maxSeq:
      this.#get<{ max: number | null }>(
        "SELECT MAX(id) AS max FROM events WHERE project_key = ?",
        this.projectKey,
      )?.max ?? 0,
  });

  #planId(id: string): string {
    if (!S.PLAN_ROUND_ID.test(id)) throw new Error(`not a planning round id: ${id}`);
    return id;
  }
  loadPlan(id: string): S.PlanRound | undefined {
    const r = this.#get<{ id: string; state: string }>(
      "SELECT id, state FROM plans WHERE id = ? AND project_key = ?",
      this.#scope(this.#planId(id)),
      this.projectKey,
    );
    return r ? this.#hydratePlans([r])[0] : undefined;
  }
  savePlan = (round: S.PlanRoundInput): S.PlanRound =>
    this.putPlan(
      S.PlanRoundSchema.parse({ ...round, id: this.#planId(round.id), updatedAt: this.#iso() }),
    );
  putPlan(next: S.PlanRound): S.PlanRound {
    const dbId = this.#scope(this.#planId(next.id));
    const { queue, ...rest } = next;
    this.db.transaction(() => {
      const sql =
        "INSERT INTO plans (id, project_key, phase, started_at, updated_at, state) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET project_key = excluded.project_key, phase = excluded.phase, started_at = excluded.started_at, updated_at = excluded.updated_at, state = excluded.state";
      this.#run(
        sql,
        dbId,
        this.projectKey,
        next.phase,
        next.startedAt,
        next.updatedAt,
        JSON.stringify(rest),
      );
      this.#run("DELETE FROM plan_items WHERE plan_id = ?", dbId);
      const ins = this.#q(
        "INSERT INTO plan_items (plan_id, position, key, state) VALUES (?, ?, ?, ?)",
      );
      for (const [pos, item] of queue.entries()) ins.run(dbId, pos, item.key, JSON.stringify(item));
    })();
    addIds(
      this.#cachedSessions(),
      next.triageSessionId,
      ...queue.flatMap((i) => [i.shapeSessionId, i.qaSessionId]),
    );
    return next;
  }
  plans = () =>
    this.#hydratePlans(
      this.#all("SELECT id, state FROM plans WHERE project_key = ? ORDER BY id", this.projectKey),
    );
  unfinishedPlans = () =>
    this.#hydratePlans(
      this.#all(
        "SELECT id, state FROM plans WHERE project_key = ? AND phase NOT IN ('finished', 'abandoned') ORDER BY id",
        this.projectKey,
      ),
    );
  loadPlanIndex = (): S.PlanIndex =>
    S.PlanIndexSchema.parse(
      jp(
        this.#get<{ value: string }>(
          "SELECT value FROM meta WHERE key = ?",
          this.#scope("plan_index"),
        )?.value ?? "{}",
      ),
    );
  savePlanIndex = (index: S.PlanIndex) =>
    void this.#run(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      this.#scope("plan_index"),
      JSON.stringify(S.PlanIndexSchema.parse(index)),
    );
  loadPlanMemory = (): S.PlanMemory =>
    S.PlanMemorySchema.parse(
      Object.fromEntries(
        this.#all<{ key: string; state: string }>(
          "SELECT key, state FROM plan_memory WHERE project_key = ? ORDER BY key",
          this.projectKey,
        ).map((r) => [this.#unscope(r.key), jp(r.state)]),
      ),
    );
  savePlanMemory(memory: S.PlanMemory): void {
    const checked = S.PlanMemorySchema.parse(memory);
    this.db.transaction(() => {
      this.#run("DELETE FROM plan_memory WHERE project_key = ?", this.projectKey);
      const ins = this.#q("INSERT INTO plan_memory (project_key, key, state) VALUES (?, ?, ?)");
      for (const [k, v] of Object.entries(checked))
        ins.run(this.projectKey, this.#scope(k), JSON.stringify(v));
    })();
  }

  intent(runKey: string, kind: string, payload: unknown, dedupe: string): boolean {
    const at = this.#iso();
    const sql =
      "INSERT OR IGNORE INTO intents (project_key, run_key, kind, payload, dedupe, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)";
    return (
      this.#run(
        sql,
        this.projectKey,
        runKey,
        kind,
        JSON.stringify(payload),
        this.#scope(dedupe),
        at,
        at,
      ) > 0
    );
  }
  #intents = (sql: string, ...args: SqlArg[]): Intent[] =>
    this.#all(sql, ...args).map((r) => {
      const { projectKey: _p, ...c } = camel(r);
      return { ...c, payload: jp(r.payload), dedupe: this.#unscope(r.dedupe as string) } as Intent;
    });
  stuckIntents = () =>
    this.#intents(
      "SELECT * FROM intents WHERE project_key = ? AND status = 'stuck' ORDER BY id",
      this.projectKey,
    );
  pendingIntents = () =>
    this.#intents(
      "SELECT * FROM intents WHERE project_key = ? AND status = 'pending' ORDER BY id",
      this.projectKey,
    );
  intentExists = (id: number) =>
    this.#get("SELECT 1 FROM intents WHERE id = ? AND project_key = ?", id, this.projectKey) !==
    null;
  pendingMoveKeys = (): string[] =>
    this.#all<{ run_key: string }>(
      "SELECT DISTINCT run_key FROM intents WHERE project_key = ? AND status = 'pending' AND kind = 'move'",
      this.projectKey,
    ).map((r) => r.run_key);
  lastIntent = (runKey: string, kind: string): Intent | undefined =>
    this.#intents(
      "SELECT * FROM intents WHERE project_key = ? AND run_key = ? AND kind = ? ORDER BY id DESC LIMIT 1",
      this.projectKey,
      runKey,
      kind,
    )[0];
  countIntents = (runKey: string, kind: string): number =>
    this.#get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM intents WHERE project_key = ? AND run_key = ? AND kind = ?",
      this.projectKey,
      runKey,
      kind,
    )?.n ?? 0;
  countEvents = (run: string, kind: string): number =>
    this.#get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM events WHERE project_key = ? AND run = ? AND kind = ?",
      this.projectKey,
      run,
      kind,
    )?.n ?? 0;
  markIntent(id: number, status: IntentStatus, error: string | null = null): void {
    const sql =
      "UPDATE intents SET status = ?, attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ? AND project_key = ?";
    if (!this.#run(sql, status, error, this.#iso(), id, this.projectKey))
      throw new Error(`no intent ${id}`);
  }
  deferIntent(id: number, error: string, nextAt: string): void {
    const sql =
      "UPDATE intents SET waits = waits + 1, next_at = ?, last_error = ?, updated_at = ? WHERE id = ? AND project_key = ? AND status = 'pending'";
    if (!this.#run(sql, nextAt, error, this.#iso(), id, this.projectKey))
      throw new Error(`no pending intent ${id}`);
  }
  requeueIntents(ids: number[]): number[] {
    const upd = this.#q(
      "UPDATE intents SET status = 'pending', attempts = 0, waits = 0, next_at = NULL, updated_at = ? WHERE id = ? AND project_key = ? AND status = 'stuck'",
    );
    const ts = this.#iso();
    return ids.filter((id) => upd.run(ts, id, this.projectKey).changes > 0);
  }

  beat = (runKey: string, detail: string | null = null) =>
    void this.#run(
      "INSERT INTO heartbeats (project_key, run_key, at, detail) VALUES (?, ?, ?, ?) ON CONFLICT (run_key) DO UPDATE SET project_key = excluded.project_key, at = excluded.at, detail = excluded.detail",
      this.projectKey,
      this.#scope(runKey),
      this.#iso(),
      detail,
    );
  heartbeats = () =>
    this.#all<{ run_key: string; at: string; detail: string | null }>(
      "SELECT run_key, at, detail FROM heartbeats WHERE project_key = ? ORDER BY run_key",
      this.projectKey,
    ).map((r) => ({
      runKey: this.#unscope(r.run_key),
      at: r.at,
      detail: r.detail,
    }));

  reviewTask(repo: string, pr: number, headSha: string, origin: string): ReviewTask {
    const at = this.#iso();
    this.#run(
      "INSERT INTO review_tasks (repo, pr, head_sha, origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (repo, pr, head_sha) DO NOTHING",
      repo,
      pr,
      headSha,
      origin,
      at,
      at,
    );
    return this.findReviewTask(repo, pr, headSha) as ReviewTask;
  }
  findReviewTask(repo: string, pr: number, headSha: string): ReviewTask | undefined {
    const r = this.#get(
      "SELECT * FROM review_tasks WHERE repo = ? AND pr = ? AND head_sha = ?",
      repo,
      pr,
      headSha,
    );
    return r
      ? {
          ...camel<ReviewTask>(r),
          verdict: r.verdict === null ? null : jp(r.verdict),
          sessions: jp(r.sessions),
          commented: jp(r.commented),
        }
      : undefined;
  }
  claimReviewTask(id: number, leaseMs = 0): boolean {
    const now = this.now();
    const sql =
      "UPDATE review_tasks SET status = 'running', updated_at = ? WHERE id = ? AND (status = 'pending' OR (status = 'running' AND ? > 0 AND updated_at < ?))";
    return (
      this.#run(
        sql,
        now.toISOString(),
        id,
        leaseMs,
        new Date(now.getTime() - leaseMs).toISOString(),
      ) > 0
    );
  }
  releaseReviewTask = (id: number) =>
    void this.#run(
      "UPDATE review_tasks SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'running'",
      this.#iso(),
      id,
    );
  #editReviewList(
    id: number,
    col: "sessions" | "commented",
    withTs: boolean,
    fn: (xs: string[]) => string[] | null,
  ): boolean {
    const r = this.#get(`SELECT ${col} FROM review_tasks WHERE id = ?`, id);
    if (!r) return false;
    const next = fn(jp(r[col]) as string[]);
    if (!next) return false;
    this.#run(
      `UPDATE review_tasks SET ${col} = ?${withTs ? ", updated_at = ?" : ""} WHERE id = ?`,
      JSON.stringify(next),
      ...(withTs ? [this.#iso(), id] : [id]),
    );
    return true;
  }
  reopenReviewTask(id: number, forget: readonly string[] = []): void {
    this.#run(
      "UPDATE review_tasks SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'done'",
      this.#iso(),
      id,
    );
    if (forget.length)
      this.#editReviewList(id, "commented", false, (xs) =>
        xs.filter((e) => !forget.some((f) => e.endsWith(`:${f}`))),
      );
  }
  addReviewSession = (id: number, sessionId: string) =>
    void this.#editReviewList(id, "sessions", true, (xs) => [...xs, sessionId]);
  finishReviewTask = (id: number, decision: string, verdict: unknown) =>
    void this.#run(
      "UPDATE review_tasks SET status = 'done', decision = ?, verdict = ?, updated_at = ? WHERE id = ?",
      decision,
      JSON.stringify(verdict ?? null),
      this.#iso(),
      id,
    );
  markReviewCommented = (id: number, entry: string) =>
    this.#editReviewList(id, "commented", true, (xs) =>
      xs.includes(entry) ? null : [...xs, entry],
    );

  wait = (owner: string, subject: string, recheckAt: string) => {
    const parsed = Date.parse(recheckAt);
    const normalized = Number.isFinite(parsed) ? new Date(parsed).toISOString() : recheckAt;
    this.#run(
      "INSERT INTO waits (owner, subject, recheck_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (owner, subject) DO UPDATE SET recheck_at = excluded.recheck_at, woken_at = NULL, created_at = excluded.created_at",
      this.#scope(owner),
      this.#scope(subject),
      normalized,
      this.#iso(),
    );
  };
  clearWaits = (owner: string) =>
    void this.#run("DELETE FROM waits WHERE owner = ?", this.#scope(owner));
  #toWait = (r: RawRow): Wait => ({
    ...camel<Wait>(r),
    owner: this.#unscope(r.owner as string),
    subject: this.#unscope(r.subject as string),
  });
  #waitsQuery = (extraWhere = "", extraArgs: SqlArg[] = []): Wait[] => {
    const [base, args] =
      this.projectKey === ""
        ? [`SELECT * FROM waits${extraWhere ? ` WHERE ${extraWhere}` : ""}`, extraArgs]
        : [
            `SELECT * FROM waits WHERE owner >= ? AND owner < ?${extraWhere ? ` AND (${extraWhere})` : ""}`,
            [`${this.projectKey}:`, `${this.projectKey};`, ...extraArgs],
          ];
    return this.#all(`${base} ORDER BY owner, subject`, ...args).map(this.#toWait);
  };
  waits = (owner?: string): Wait[] =>
    owner === undefined
      ? this.#waitsQuery()
      : this.#all("SELECT * FROM waits WHERE owner = ? ORDER BY subject", this.#scope(owner)).map(
          this.#toWait,
        );
  dueWaits = (): Wait[] =>
    this.#waitsQuery("woken_at IS NOT NULL OR recheck_at <= ?", [this.#iso()]);
  signal(dedupe: string, subject: string, source: string): boolean {
    const [at, scoped] = [this.#iso(), this.#scope(subject)];
    if (
      !this.#run(
        "INSERT INTO signals (dedupe, subject, source, at) VALUES (?, ?, ?, ?) ON CONFLICT (dedupe) DO NOTHING",
        this.#scope(dedupe),
        scoped,
        source,
        at,
      )
    )
      return false;
    this.#run("UPDATE waits SET woken_at = ? WHERE subject = ? AND woken_at IS NULL", at, scoped);
    return true;
  }

  prReview(repo: string, pr: number) {
    const r = this.#get<{ reviews: number; capped: number; last_sha: string | null }>(
      "SELECT reviews, capped, last_sha FROM pr_reviews WHERE repo = ? AND pr = ?",
      repo,
      pr,
    );
    return {
      repo,
      pr,
      reviews: r?.reviews ?? 0,
      capped: (r?.capped ?? 0) !== 0,
      lastSha: r?.last_sha ?? null,
    };
  }
  countPrReview(repo: string, pr: number, sha: string) {
    this.#run(
      "INSERT INTO pr_reviews (repo, pr, reviews, last_sha) VALUES (?, ?, 1, ?) ON CONFLICT (repo, pr) DO UPDATE SET reviews = reviews + 1, last_sha = excluded.last_sha",
      repo,
      pr,
      sha,
    );
    return this.prReview(repo, pr);
  }
  markPrCapped(repo: string, pr: number): boolean {
    this.#run(
      "INSERT INTO pr_reviews (repo, pr) VALUES (?, ?) ON CONFLICT (repo, pr) DO NOTHING",
      repo,
      pr,
    );
    return (
      this.#run(
        "UPDATE pr_reviews SET capped = 1 WHERE repo = ? AND pr = ? AND capped = 0",
        repo,
        pr,
      ) > 0
    );
  }

  notice(
    runKey: string,
    kind: string,
    text: string,
    dedupe: string,
    session?: { kind: string; id: string },
  ): boolean {
    const sql =
      "INSERT OR IGNORE INTO notices (project_key, run_key, kind, text, dedupe, created_at, session_kind, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
    const ok =
      this.#run(
        sql,
        this.projectKey,
        runKey,
        kind,
        text,
        this.#scope(dedupe),
        this.#iso(),
        session?.kind ?? null,
        session?.id ?? null,
      ) > 0;
    if (ok && session?.id) addIds(this.#cachedSessions(), session.id);
    return ok;
  }
  recentEvents = (run: string, limit: number) =>
    this.#all<{ ts: string; kind: string }>(
      "SELECT ts, kind FROM events WHERE project_key = ? AND run = ? ORDER BY id DESC LIMIT ?",
      this.projectKey,
      run,
      limit,
    ).reverse();
  deleteNotice = (dedupe: string) =>
    this.#run(
      "DELETE FROM notices WHERE project_key = ? AND dedupe = ?",
      this.projectKey,
      this.#scope(dedupe),
    ) > 0;
  #noticesFrom = (rows: RawRow[]): Notice[] =>
    rows.map((r) => {
      const { projectKey: _p, ...c } = camel(r);
      return { ...c, dedupe: this.#unscope(r.dedupe as string) } as Notice;
    });
  notices = () =>
    this.#noticesFrom(
      this.#all("SELECT * FROM notices WHERE project_key = ? ORDER BY id", this.projectKey),
    );
  noticesFor = (runKeys: readonly string[], kind?: string): Notice[] =>
    !runKeys.length
      ? []
      : this.#noticesFrom(
          this.#q(
            `SELECT * FROM notices WHERE project_key = ? AND run_key IN (${inSql(runKeys)})${kind ? " AND kind = ?" : ""} ORDER BY id`,
            runKeys.length <= 16,
          ).all(this.projectKey, ...runKeys, ...(kind ? [kind] : [])) as RawRow[],
        );
  dismissNotices(
    target: { ids: readonly number[] } | { kind: "operator" },
    by: string,
    at: string = this.#iso(),
  ): Notice[] {
    let where: string;
    let args: SqlArg[];
    let cacheable = true;
    if ("kind" in target) {
      where = "project_key = ? AND dismissed_at IS NULL AND kind = 'operator'";
      args = [this.projectKey];
    } else {
      const ids = [...new Set(target.ids)];
      if (!ids.length) return [];
      where = `project_key = ? AND dismissed_at IS NULL AND kind IN ('supervisor', 'operator') AND id IN (${inSql(ids)})`;
      args = [this.projectKey, ...ids];
      cacheable = ids.length <= 16;
    }
    const rows = this.#q(`SELECT * FROM notices WHERE ${where} ORDER BY id`, cacheable).all(
      ...args,
    ) as RawRow[];
    if (!rows.length) return [];
    this.#q(`UPDATE notices SET dismissed_at = ?, dismissed_by = ? WHERE ${where}`, cacheable).run(
      at,
      by,
      ...args,
    );
    return this.#noticesFrom(rows).map((n) => ({ ...n, dismissedAt: at, dismissedBy: by }));
  }
  action = (runKey: string, kind: string, data: unknown = {}): number =>
    Number(
      this.#q(
        "INSERT INTO actions (project_key, ts, run_key, kind, data) VALUES (?, ?, ?, ?, ?)",
      ).run(this.projectKey, this.#iso(), runKey, kind, JSON.stringify(data)).lastInsertRowid,
    );
  actions = (runKey?: string) =>
    this.#all(
      `SELECT * FROM actions WHERE project_key = ?${runKey === undefined ? "" : " AND run_key = ?"} ORDER BY id`,
      this.projectKey,
      ...(runKey === undefined ? [] : [runKey]),
    ).map((r) => ({
      id: r.id as number,
      ts: r.ts as string,
      runKey: r.run_key as string,
      kind: r.kind as string,
      data: jp(r.data),
    }));

  ticketAgent(ticketNumber: number): string | null {
    const r = this.#get<{ agent: string }>(
      "SELECT agent FROM ticket_agents WHERE project_key = ? AND ticket_number = ?",
      this.projectKey,
      ticketNumber,
    );
    return r ? r.agent : null;
  }
  ticketAgents(): Map<number, string> {
    const rows = this.#all<{ ticket_number: number; agent: string }>(
      "SELECT ticket_number, agent FROM ticket_agents WHERE project_key = ? ORDER BY ticket_number",
      this.projectKey,
    );
    return new Map(rows.map((r) => [r.ticket_number, r.agent]));
  }
  setTicketAgent(
    ticketNumber: number,
    agent: string | null,
    who: string | TicketAgentActor,
    runKey?: string,
  ): TicketAgentChange {
    if (!Number.isSafeInteger(ticketNumber) || ticketNumber <= 0)
      throw new Error(`invalid ticket number: ${ticketNumber}`);
    const next = agent === null ? null : agent.trim();
    if (next !== null && next === "") throw new Error("ticket agent must be non-empty or null");
    const actor = (typeof who === "string" ? who : who.actor).trim();
    if (!actor) throw new Error("ticket agent change requires an actor");
    const actorKind = typeof who === "string" ? undefined : who.actorKind;
    const auditKey =
      runKey ??
      (this.projectKey !== ""
        ? `${shortProjectKey(this.projectKey)}-${ticketNumber}`
        : `#${ticketNumber}`);
    return this.transaction(() => {
      const previous = this.ticketAgent(ticketNumber);
      if (next === null)
        this.#run(
          "DELETE FROM ticket_agents WHERE project_key = ? AND ticket_number = ?",
          this.projectKey,
          ticketNumber,
        );
      else
        this.#run(
          "INSERT INTO ticket_agents (project_key, ticket_number, agent, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT (project_key, ticket_number) DO UPDATE SET agent = excluded.agent, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
          this.projectKey,
          ticketNumber,
          next,
          this.#iso(),
          actor,
        );
      const actionId = this.action(auditKey, "ticket_agent_set", {
        ticketNumber,
        previous,
        agent: next,
        actor,
        ...(actorKind !== undefined ? { actorKind } : {}),
      });
      return { previous, agent: next, actionId };
    });
  }
}

const addPk = (t: string, idx: string, cols: string) => [
  `ALTER TABLE ${t} ADD COLUMN project_key TEXT NOT NULL DEFAULT ''`,
  `CREATE INDEX ${idx} ON ${t} (${cols})`,
];
export const MIGRATIONS: readonly string[] = [
  "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE runs (key TEXT PRIMARY KEY, kind TEXT NOT NULL, phase TEXT NOT NULL, round INTEGER NOT NULL, issue_id INTEGER NOT NULL, issue_number INTEGER NOT NULL, title TEXT NOT NULL, worktree TEXT, blocked_reason TEXT, resume_from TEXT, pr_url TEXT, started_at TEXT NOT NULL, updated_at TEXT NOT NULL, state TEXT NOT NULL)",
  "CREATE INDEX runs_phase ON runs (phase)",
  "CREATE TABLE criteria (run_key TEXT PRIMARY KEY, items TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE TABLE progress (id INTEGER PRIMARY KEY AUTOINCREMENT, run_key TEXT NOT NULL, round INTEGER NOT NULL, ts TEXT NOT NULL, text TEXT NOT NULL)",
  "CREATE INDEX progress_run ON progress (run_key, id)",
  "CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, run TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE INDEX events_run ON events (run, id)",
  "CREATE TABLE intents (id INTEGER PRIMARY KEY AUTOINCREMENT, run_key TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, dedupe TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'stuck')), attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE INDEX intents_status ON intents (status, id)",
  "CREATE TABLE heartbeats (run_key TEXT PRIMARY KEY, at TEXT NOT NULL, detail TEXT)",
  "CREATE TABLE actions (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, run_key TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE INDEX actions_run ON actions (run_key, id)",
  "CREATE TABLE notices (id INTEGER PRIMARY KEY AUTOINCREMENT, run_key TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, dedupe TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL)",
  "CREATE TABLE plans (id TEXT PRIMARY KEY, phase TEXT NOT NULL, started_at TEXT NOT NULL, updated_at TEXT NOT NULL, state TEXT NOT NULL)",
  "CREATE TABLE plan_items (plan_id TEXT NOT NULL REFERENCES plans (id), position INTEGER NOT NULL, key TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY (plan_id, position))",
  "CREATE TABLE plan_memory (key TEXT PRIMARY KEY, state TEXT NOT NULL)",
  "CREATE TABLE ci_state (run_key TEXT PRIMARY KEY, green_sha TEXT, checks TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "ALTER TABLE notices ADD COLUMN session_kind TEXT",
  "ALTER TABLE notices ADD COLUMN session_id TEXT",
  "ALTER TABLE intents ADD COLUMN next_at TEXT",
  "ALTER TABLE intents ADD COLUMN waits INTEGER NOT NULL DEFAULT 0",
  "CREATE TABLE run_graphs (run_key TEXT PRIMARY KEY, source TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, current_node_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE TABLE graph_nodes (run_key TEXT NOT NULL, node_id TEXT NOT NULL, position INTEGER NOT NULL, origin TEXT NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL, depends_on TEXT NOT NULL, files_hint TEXT NOT NULL, verify TEXT NOT NULL, status TEXT NOT NULL, session_id TEXT, commit_sha TEXT, rounds INTEGER NOT NULL DEFAULT 0, last_error TEXT, summary TEXT, started_at TEXT, finished_at TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (run_key, node_id))",
  "CREATE INDEX graph_nodes_run_pos ON graph_nodes (run_key, position)",
  "CREATE TABLE review_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, pr INTEGER NOT NULL, head_sha TEXT NOT NULL, origin TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done')), decision TEXT, verdict TEXT, sessions TEXT NOT NULL DEFAULT '[]', commented TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (repo, pr, head_sha))",
  "CREATE TABLE waits (owner TEXT NOT NULL, subject TEXT NOT NULL, recheck_at TEXT NOT NULL, woken_at TEXT, created_at TEXT NOT NULL, PRIMARY KEY (owner, subject))",
  "CREATE INDEX waits_subject ON waits (subject)",
  "CREATE TABLE signals (id INTEGER PRIMARY KEY AUTOINCREMENT, dedupe TEXT NOT NULL UNIQUE, subject TEXT NOT NULL, source TEXT NOT NULL, at TEXT NOT NULL)",
  "CREATE TABLE pr_reviews (repo TEXT NOT NULL, pr INTEGER NOT NULL, reviews INTEGER NOT NULL DEFAULT 0, capped INTEGER NOT NULL DEFAULT 0, last_sha TEXT, PRIMARY KEY (repo, pr))",
  ...[
    "role TEXT NOT NULL DEFAULT 'dev'",
    "verdict TEXT",
    "report TEXT",
    "inputs TEXT NOT NULL DEFAULT '[]'",
    "artifacts TEXT NOT NULL DEFAULT '[]'",
    "verdict_ref TEXT",
  ].map((c) => `ALTER TABLE graph_nodes ADD COLUMN ${c}`),
  "CREATE TABLE daemons (id TEXT PRIMARY KEY, roles TEXT NOT NULL, capabilities TEXT NOT NULL, registered_at TEXT NOT NULL, last_beat_at TEXT NOT NULL)",
  "CREATE TABLE node_leases (id INTEGER PRIMARY KEY AUTOINCREMENT, run_key TEXT NOT NULL, node_id TEXT NOT NULL, role TEXT NOT NULL, workspace_key TEXT NOT NULL, owner TEXT NOT NULL, capability TEXT NOT NULL, started_at TEXT NOT NULL, renewed_at TEXT NOT NULL, expires_at TEXT NOT NULL, released_at TEXT, outcome TEXT, reason TEXT)",
  "CREATE UNIQUE INDEX node_leases_active_node ON node_leases (run_key, node_id) WHERE released_at IS NULL",
  "CREATE UNIQUE INDEX node_leases_active_workspace ON node_leases (workspace_key) WHERE released_at IS NULL AND role = 'coder'",
  "CREATE INDEX node_leases_owner ON node_leases (owner)",
  "CREATE TABLE node_slots (run_key TEXT NOT NULL, node_id TEXT NOT NULL, role TEXT NOT NULL, workspace_key TEXT NOT NULL, capability TEXT, state TEXT NOT NULL, ready_at TEXT NOT NULL, wait_ref TEXT, wake_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (run_key, node_id))",
  "CREATE INDEX node_slots_state ON node_slots (state, ready_at, node_id)",
  "ALTER TABLE graph_nodes ADD COLUMN scheduled_by INTEGER",
  "ALTER TABLE node_slots ADD COLUMN last_graph_status TEXT",
  "CREATE TABLE node_pending_signals (run_key TEXT NOT NULL, ref TEXT NOT NULL, node_id TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, PRIMARY KEY (run_key, ref, node_id))",
  "CREATE TABLE node_signal_acks (run_key TEXT NOT NULL, ref TEXT NOT NULL, node_id TEXT NOT NULL, signal_at TEXT NOT NULL, PRIMARY KEY (run_key, ref, node_id))",
  ...addPk("runs", "runs_project_phase", "project_key, phase"),
  ...addPk("events", "events_project_id", "project_key, id"),
  ...addPk("intents", "intents_project_status", "project_key, status, id"),
  ...addPk("notices", "notices_project_id", "project_key, id"),
  ...addPk("actions", "actions_project_id", "project_key, id"),
  ...addPk("heartbeats", "heartbeats_project", "project_key, run_key"),
  ...addPk("plans", "plans_project", "project_key, id"),
  ...addPk("plan_memory", "plan_memory_project", "project_key, key"),
  ...[
    ["idx_events_project_kind_id", "events (project_key, kind, id)"],
    ["idx_events_project_run_kind_id", "events (project_key, run, kind, id)"],
    ["idx_intents_project_run_kind_id", "intents (project_key, run_key, kind, id)"],
    ["idx_runs_project_updated", "runs (project_key, updated_at, key)"],
    ["idx_plans_project_started", "plans (project_key, started_at, id)"],
    ["idx_plans_project_updated", "plans (project_key, updated_at, id)"],
  ].map(([n, def]) => `CREATE INDEX IF NOT EXISTS ${n} ON ${def}`),
  "ALTER TABLE notices ADD COLUMN dismissed_at TEXT",
  "ALTER TABLE notices ADD COLUMN dismissed_by TEXT",
  "CREATE TABLE ticket_agents (project_key TEXT NOT NULL, ticket_number INTEGER NOT NULL, agent TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, PRIMARY KEY (project_key, ticket_number))",
];

export const ALLOWED =
  /^\s*(CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)\b|ALTER\s+TABLE\s+\S+\s+ADD\s+COLUMN\b)/i;
export const schemaVersion = (db: Database): number => {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get())
    return 0;
  const r = db.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
    value: string;
  } | null;
  return r === null ? 0 : Number.parseInt(r.value, 10);
};
export const migrate = (db: Database, path: string, migrations = MIGRATIONS): void => {
  for (const sql of migrations)
    if (!ALLOWED.test(sql)) throw new Error(`a migration may only add: ${sql.slice(0, 40)}`);
  const from = schemaVersion(db);
  if (from >= migrations.length) return;
  if (from > 0) {
    const backup = `${path}.bak-${from}`;
    if (existsSync(backup)) rmSync(backup);
    db.run("VACUUM INTO ?", [backup]);
    chmodSync(backup, 0o600);
  }
  const setVersion =
    "INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value";
  db.transaction(() => {
    for (let i = from; i < migrations.length; i++) {
      db.run(migrations[i] as string);
      db.run(setVersion, [String(i + 1)]);
    }
  })();
};
export const DB_FILE = "loop.db";
export const openDb = (
  stateDir: string,
  migrations: readonly string[] = MIGRATIONS,
  file: string = DB_FILE,
): Database => {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, file);
  closeSync(openSync(path, "a", 0o600));
  chmodSync(path, 0o600);
  const db = new Database(path, { create: true, strict: true });
  try {
    for (const p of ["journal_mode = WAL", "busy_timeout = 5000", "foreign_keys = ON"])
      db.run(`PRAGMA ${p}`);
    migrate(db, path, migrations);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
};
