// `LoopStore` kept in `<stateDir>/loop.db` (CYC-475). The same methods as the file `RunStore`, plus what the tables
// make possible: `transaction`, and the intents, heartbeats, notices and actions the later work items use. Nothing in
// the pipeline calls those yet, and nothing here moves a running loop's data: `openStore` picks this only where a
// `loop.db` already exists.

import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { CriteriaBook } from "../criteria.ts";
import { type TaskGraph, TaskGraphSchema } from "../graph.ts";
import { type ConcurrencyConfig, resolveConcurrency } from "../lease-config.ts";
import {
  type CiState,
  type LoopEvent,
  type LoopStore,
  NO_CI,
  PLAN_ROUND_ID,
  type PlanIndex,
  PlanIndexSchema,
  type PlanMemory,
  PlanMemorySchema,
  type PlanRound,
  type PlanRoundInput,
  PlanRoundSchema,
  prUrlOf,
  type RunRecord,
  RunRecordSchema,
  RunStore,
  writeAtomic,
} from "../store.ts";
import { isWorkItemKey } from "../types.ts";
import { DaemonHub } from "./daemon-hub.ts";
import { DB_FILE, openDb } from "./db.ts";
import { LeaseOps } from "./leases.ts";
import { NodeScheduler } from "./scheduler.ts";

/** Parses a JSON array column, treating anything unparseable or non-array as empty. */
const parseJsonArray = (raw: string | null | undefined): unknown[] => {
  try {
    const v: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

type Json = Record<string, string | number | boolean>;

export type IntentStatus = "pending" | "done" | "stuck";
export interface Intent {
  id: number;
  runKey: string;
  kind: string;
  payload: unknown;
  dedupe: string;
  status: IntentStatus;
  attempts: number;
  lastError: string | null;
  /** A pending intent is not tried before this time (an ISO time), or null. */
  nextAt: string | null;
  /** How many times it waited for the network; sets the next wait. */
  waits: number;
  createdAt: string;
  updatedAt: string;
}
export interface Heartbeat {
  runKey: string;
  at: string;
  detail: string | null;
}
export interface Notice {
  id: number;
  runKey: string;
  kind: string;
  text: string;
  dedupe: string;
  createdAt: string;
  /** The session the notice is about (CYC-482), when it is about one. */
  sessionKind: string | null;
  sessionId: string | null;
}
export interface Action {
  id: number;
  ts: string;
  runKey: string;
  kind: string;
  data: unknown;
}

export type ReviewTaskStatus = "pending" | "running" | "done";
export interface ReviewTask {
  id: number;
  repo: string;
  pr: number;
  headSha: string;
  origin: string;
  status: ReviewTaskStatus;
  decision: string | null;
  verdict: unknown;
  /** The session id of every attempt. */
  sessions: string[];
  /** "<sha>:<decision>" of each comment already made. */
  commented: string[];
  createdAt: string;
  updatedAt: string;
}
export interface Wait {
  owner: string;
  subject: string;
  recheckAt: string;
  wokenAt: string | null;
  createdAt: string;
}
export interface PrReview {
  repo: string;
  pr: number;
  reviews: number;
  capped: boolean;
  lastSha: string | null;
}

interface ReviewTaskRow {
  id: number;
  repo: string;
  pr: number;
  head_sha: string;
  origin: string;
  status: ReviewTaskStatus;
  decision: string | null;
  verdict: string | null;
  sessions: string;
  commented: string;
  created_at: string;
  updated_at: string;
}
const toTask = (r: ReviewTaskRow): ReviewTask => ({
  id: r.id,
  repo: r.repo,
  pr: r.pr,
  headSha: r.head_sha,
  origin: r.origin,
  status: r.status,
  decision: r.decision,
  verdict: r.verdict === null ? null : JSON.parse(r.verdict),
  sessions: JSON.parse(r.sessions),
  commented: JSON.parse(r.commented),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
interface WaitRow {
  owner: string;
  subject: string;
  recheck_at: string;
  woken_at: string | null;
  created_at: string;
}
const toWait = (r: WaitRow): Wait => ({
  owner: r.owner,
  subject: r.subject,
  recheckAt: r.recheck_at,
  wokenAt: r.woken_at,
  createdAt: r.created_at,
});

/** The record's fields that have a column of their own; `state` holds the rest. */
const COLUMN_FIELDS = [
  "key",
  "kind",
  "phase",
  "round",
  "issueId",
  "issueNumber",
  "title",
  "worktree",
  "blockedReason",
  "resumeFrom",
  "prUrl",
  "startedAt",
  "updatedAt",
];

/** The record's columns the queries look at; everything else is the `state` JSON. */
const runColumns = (r: RunRecord) => ({
  kind: r.kind,
  phase: r.phase,
  round: r.round,
  issue_id: r.issueId,
  issue_number: r.issueNumber,
  title: r.title,
  worktree: r.worktree,
  blocked_reason: r.blockedReason,
  resume_from: r.resumeFrom,
  pr_url: prUrlOf(r),
  started_at: r.startedAt,
  updated_at: r.updatedAt,
});

interface RunRow {
  key: string;
  kind: string;
  phase: string;
  round: number;
  issue_id: number;
  issue_number: number;
  title: string;
  worktree: string | null;
  blocked_reason: string | null;
  resume_from: string | null;
  pr_url: string | null;
  started_at: string;
  updated_at: string;
  state: string;
}

const toRecord = (row: RunRow): RunRecord =>
  RunRecordSchema.parse({
    ...JSON.parse(row.state),
    key: row.key,
    kind: row.kind,
    phase: row.phase,
    round: row.round,
    issueId: row.issue_id,
    issueNumber: row.issue_number,
    title: row.title,
    worktree: row.worktree,
    blockedReason: row.blocked_reason,
    resumeFrom: row.resume_from,
    prUrl: row.pr_url,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
  });

const missing = (what: string): Error =>
  Object.assign(new Error(`ENOENT: ${what}`), { code: "ENOENT" });

/** The synchronous half: what a `transaction` callback gets. Every call is one statement or a few on one connection. */
export class StoreOps {
  readonly dir: string;
  readonly db: Database;
  readonly now: () => Date;
  readonly projectKey: string;
  /** Run leases (CYC-575), built once with the config the store was opened with (the file's `concurrency`). */
  readonly leases: LeaseOps;
  readonly scheduler: NodeScheduler;
  readonly hub: DaemonHub;
  readonly concurrency: ConcurrencyConfig;

  constructor(
    dir: string,
    db: Database,
    now: () => Date,
    concurrency: ConcurrencyConfig = resolveConcurrency(undefined),
    projectKey = "",
  ) {
    this.dir = dir;
    this.db = db;
    this.now = now;
    this.projectKey = projectKey;
    this.concurrency = concurrency;
    this.leases = new LeaseOps(db, now, concurrency);
    this.scheduler = new NodeScheduler(db, now, this.leases);
    this.hub = new DaemonHub(this.leases, this.scheduler);
  }

  #scope(value: string): string {
    return this.projectKey === "" ? value : `${this.projectKey}:${value}`;
  }

  #unscope(value: string): string {
    if (this.projectKey === "") return value;
    const prefix = `${this.projectKey}:`;
    return value.startsWith(prefix) ? value.slice(prefix.length) : value;
  }

  #scopePrefixLike(): string {
    const escaped = this.projectKey.replace(/[\\%_]/g, (c) => `\\${c}`);
    return `${escaped}:%`;
  }

  load(key: string): RunRecord | undefined {
    const row = this.db
      .query("SELECT * FROM runs WHERE key = ? AND project_key = ?")
      .get(key, this.projectKey) as RunRow | null;
    return row === null ? undefined : toRecord(row);
  }

  save(record: RunRecord): RunRecord {
    return this.put({ ...record, updatedAt: this.now().toISOString() });
  }

  /** Writes the record as it is, `updatedAt` too: `save` stamps it, an import must not. */
  put(next: RunRecord): RunRecord {
    const state: Record<string, unknown> = { ...next };
    for (const name of COLUMN_FIELDS) delete state[name];
    this.db
      .query(
        `INSERT INTO runs (key, project_key, kind, phase, round, issue_id, issue_number, title, worktree, blocked_reason,
           resume_from, pr_url, started_at, updated_at, state)
         VALUES ($key, $project_key, $kind, $phase, $round, $issue_id, $issue_number, $title, $worktree, $blocked_reason,
           $resume_from, $pr_url, $started_at, $updated_at, $state)
         ON CONFLICT (key) DO UPDATE SET project_key = excluded.project_key, kind = excluded.kind, phase = excluded.phase,
           round = excluded.round, issue_id = excluded.issue_id, issue_number = excluded.issue_number,
           title = excluded.title, worktree = excluded.worktree, blocked_reason = excluded.blocked_reason,
           resume_from = excluded.resume_from, pr_url = excluded.pr_url, started_at = excluded.started_at,
           updated_at = excluded.updated_at, state = excluded.state`,
      )
      .run({
        ...runColumns(next),
        key: next.key,
        project_key: this.projectKey,
        state: JSON.stringify(state),
      });
    return next;
  }

  all(): RunRecord[] {
    return (
      this.db
        .query("SELECT * FROM runs WHERE project_key = ? ORDER BY key")
        .all(this.projectKey) as RunRow[]
    ).map(toRecord);
  }

  unfinished(): RunRecord[] {
    return (
      this.db
        .query("SELECT * FROM runs WHERE project_key = ? AND phase != 'done' ORDER BY key")
        .all(this.projectKey) as RunRow[]
    ).map(toRecord);
  }

  loadCi(key: string): CiState {
    const row = this.db
      .query("SELECT green_sha, checks FROM ci_state WHERE run_key = ?")
      .get(key) as { green_sha: string | null; checks: string } | null;
    return row === null ? NO_CI : { greenSha: row.green_sha, checks: JSON.parse(row.checks) };
  }

  saveCi(key: string, patch: Partial<CiState>): void {
    const next = { ...this.loadCi(key), ...patch };
    this.db
      .query(
        `INSERT INTO ci_state (run_key, green_sha, checks, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (run_key) DO UPDATE SET green_sha = excluded.green_sha, checks = excluded.checks,
           updated_at = excluded.updated_at`,
      )
      .run(key, next.greenSha, JSON.stringify(next.checks), this.now().toISOString());
  }

  saveCriteria(key: string, book: CriteriaBook): void {
    this.db
      .query(
        `INSERT INTO criteria (run_key, items, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (run_key) DO UPDATE SET items = excluded.items, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(book.items), this.now().toISOString());
  }

  loadCriteria(key: string): CriteriaBook {
    const row = this.db.query("SELECT items FROM criteria WHERE run_key = ?").get(key) as {
      items: string;
    } | null;
    if (row === null) throw missing(`no criteria for ${key}`);
    return CriteriaBook.restore(JSON.parse(row.items));
  }

  loadGraph(key: string): TaskGraph | undefined {
    const meta = this.db
      .query(
        "SELECT run_key, source, revision, current_node_id, created_at, updated_at FROM run_graphs WHERE run_key = ?",
      )
      .get(key) as {
      run_key: string;
      source: string;
      revision: number;
      current_node_id: string | null;
      created_at: string;
      updated_at: string;
    } | null;
    if (meta === null) return undefined;
    const rows = this.db
      .query(
        `SELECT node_id, position, origin, title, goal, depends_on, files_hint, verify, status,
                session_id, commit_sha, rounds, last_error, summary, started_at, finished_at,
                role, verdict, report, inputs, artifacts, verdict_ref
         FROM graph_nodes WHERE run_key = ? ORDER BY position`,
      )
      .all(key) as {
      node_id: string;
      position: number;
      origin: string;
      title: string;
      goal: string;
      depends_on: string;
      files_hint: string;
      verify: string;
      status: string;
      session_id: string | null;
      commit_sha: string | null;
      rounds: number;
      last_error: string | null;
      summary: string | null;
      started_at: string | null;
      finished_at: string | null;
      role: string;
      verdict: string | null;
      report: string | null;
      inputs: string;
      artifacts: string;
      verdict_ref: string | null;
    }[];
    return TaskGraphSchema.parse({
      runKey: meta.run_key,
      source: meta.source,
      revision: meta.revision,
      currentNodeId: meta.current_node_id,
      createdAt: meta.created_at,
      updatedAt: meta.updated_at,
      nodes: rows.map((r) => ({
        id: r.node_id,
        position: r.position,
        origin: r.origin,
        title: r.title,
        goal: r.goal,
        dependsOn: JSON.parse(r.depends_on),
        filesHint: JSON.parse(r.files_hint),
        verify: JSON.parse(r.verify),
        status: r.status,
        sessionId: r.session_id,
        commitSha: r.commit_sha,
        rounds: r.rounds,
        lastError: r.last_error,
        summary: r.summary,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        role: r.role,
        verdict: r.verdict,
        report: r.report,
        inputs: parseJsonArray(r.inputs),
        artifacts: parseJsonArray(r.artifacts),
        verdictRef: r.verdict_ref,
      })),
    });
  }

  /** Atomically replaces the run's Task Graph metadata and nodes, stamping `updatedAt`. */
  saveGraph(graph: TaskGraph): TaskGraph {
    const now = this.now().toISOString();
    const next = TaskGraphSchema.parse({ ...graph, updatedAt: now });
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO run_graphs (run_key, source, revision, current_node_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (run_key) DO UPDATE SET source = excluded.source, revision = excluded.revision,
             current_node_id = excluded.current_node_id, updated_at = excluded.updated_at`,
        )
        .run(
          next.runKey,
          next.source,
          next.revision,
          next.currentNodeId,
          next.createdAt,
          next.updatedAt,
        );
      // The scheduler's ownership marks survive a re-save of the graph.
      const owned = this.db
        .query(
          "SELECT node_id, scheduled_by FROM graph_nodes WHERE run_key = ? AND scheduled_by IS NOT NULL",
        )
        .all(next.runKey) as { node_id: string; scheduled_by: number }[];
      this.db.query("DELETE FROM graph_nodes WHERE run_key = ?").run(next.runKey);
      const insert = this.db.query(
        `INSERT INTO graph_nodes (
           run_key, node_id, position, origin, title, goal, depends_on, files_hint, verify, status,
           session_id, commit_sha, rounds, last_error, summary, started_at, finished_at, updated_at,
           role, verdict, report, inputs, artifacts, verdict_ref
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const n of next.nodes) {
        insert.run(
          next.runKey,
          n.id,
          n.position,
          n.origin,
          n.title,
          n.goal,
          JSON.stringify(n.dependsOn),
          JSON.stringify(n.filesHint),
          JSON.stringify(n.verify),
          n.status,
          n.sessionId,
          n.commitSha,
          n.rounds,
          n.lastError,
          n.summary,
          n.startedAt,
          n.finishedAt,
          now,
          n.role,
          n.verdict,
          n.report,
          JSON.stringify(n.inputs),
          JSON.stringify(n.artifacts),
          n.verdictRef,
        );
      }
      for (const o of owned)
        this.db
          .query("UPDATE graph_nodes SET scheduled_by = ? WHERE run_key = ? AND node_id = ?")
          .run(o.scheduled_by, next.runKey, o.node_id);
    })();
    return next;
  }

  appendProgress(key: string, round: number, text: string): void {
    this.db
      .query("INSERT INTO progress (run_key, round, ts, text) VALUES (?, ?, ?, ?)")
      .run(key, round, this.now().toISOString(), text.trim());
  }

  readProgress(key: string): string {
    const rows = this.db
      .query("SELECT round, ts, text FROM progress WHERE run_key = ? ORDER BY id")
      .all(key) as { round: number; ts: string; text: string }[];
    return rows.map((r) => `## Turn ${r.round} (${r.ts})\n\n${r.text}\n\n`).join("");
  }

  event(run: string, kind: string, data: Json = {}): void {
    this.db
      .query("INSERT INTO events (project_key, ts, run, kind, data) VALUES (?, ?, ?, ?, ?)")
      .run(this.projectKey, this.now().toISOString(), run, kind, JSON.stringify(data));
  }

  /** The events of these kinds, optionally of one run, oldest first. */
  eventsOfKinds(kinds: string[], run?: string): LoopEvent[] {
    const marks = kinds.map(() => "?").join(",");
    const rows = this.db
      .query(
        `SELECT ts, run, kind, data FROM events WHERE project_key = ? AND kind IN (${marks})${run === undefined ? "" : " AND run = ?"} ORDER BY id`,
      )
      .all(this.projectKey, ...kinds, ...(run === undefined ? [] : [run])) as {
      ts: string;
      run: string;
      kind: string;
      data: string;
    }[];
    return rows.map((r) => ({ ts: r.ts, run: r.run, kind: r.kind, ...JSON.parse(r.data) }));
  }

  events(): LoopEvent[] {
    const rows = this.db
      .query("SELECT ts, run, kind, data FROM events WHERE project_key = ? ORDER BY id")
      .all(this.projectKey) as {
      ts: string;
      run: string;
      kind: string;
      data: string;
    }[];
    return rows.map((r) => ({ ts: r.ts, run: r.run, kind: r.kind, ...JSON.parse(r.data) }));
  }

  /**
   * What `runs/list` shows of each run, by key: the key, kind, phase and the two times, and no title, worktree,
   * branch or PR address (those columns are not selected).
   */
  runSummaries(): {
    key: string;
    kind: string;
    phase: string;
    startedAt: string;
    updatedAt: string;
  }[] {
    return (
      this.db
        .query(
          "SELECT key, kind, phase, started_at, updated_at FROM runs WHERE project_key = ? ORDER BY key",
        )
        .all(this.projectKey) as {
        key: string;
        kind: string;
        phase: string;
        started_at: string;
        updated_at: string;
      }[]
    ).map((r) => ({
      key: r.key,
      kind: r.kind,
      phase: r.phase,
      startedAt: r.started_at,
      updatedAt: r.updated_at,
    }));
  }

  /**
   * A page of events with `id > afterSeq`, oldest first (`id` is the `seq`), and the newest `id` there is
   * (0 when none). Only `id`, `ts`, `run` and `kind` are selected: `data` may hold paths or addresses.
   */
  eventsPage(
    afterSeq: number,
    limit: number,
  ): { events: { seq: number; ts: string; run: string; kind: string }[]; maxSeq: number } {
    const events = this.db
      .query(
        "SELECT id AS seq, ts, run, kind FROM events WHERE project_key = ? AND id > ? ORDER BY id LIMIT ?",
      )
      .all(this.projectKey, afterSeq, limit) as {
      seq: number;
      ts: string;
      run: string;
      kind: string;
    }[];
    const row = this.db
      .query("SELECT MAX(id) AS max FROM events WHERE project_key = ?")
      .get(this.projectKey) as { max: number | null };
    return { events, maxSeq: row.max ?? 0 };
  }

  #planId(id: string): string {
    if (!PLAN_ROUND_ID.test(id)) throw new Error(`not a planning round id: ${id}`);
    return id;
  }

  planBodiesDir(id: string): string {
    const safeId = this.#planId(id);
    return this.projectKey === ""
      ? join(this.dir, "plans", safeId, "bodies")
      : join(this.dir, "plans", this.projectKey, safeId, "bodies");
  }

  #planFrom(dbId: string, logicalId: string, row: { state: string }): PlanRound {
    const items = this.db
      .query("SELECT state FROM plan_items WHERE plan_id = ? ORDER BY position")
      .all(dbId) as { state: string }[];
    return PlanRoundSchema.parse({
      ...JSON.parse(row.state),
      id: logicalId,
      queue: items.map((i) => JSON.parse(i.state)),
    });
  }

  loadPlan(id: string): PlanRound | undefined {
    const logicalId = this.#planId(id);
    const dbId = this.#scope(logicalId);
    const row = this.db
      .query("SELECT state FROM plans WHERE id = ? AND project_key = ?")
      .get(dbId, this.projectKey) as {
      state: string;
    } | null;
    return row === null ? undefined : this.#planFrom(dbId, logicalId, row);
  }

  /** Saves the round and makes its `bodies/` directory the first time. */
  savePlan(round: PlanRoundInput): PlanRound {
    this.#planId(round.id);
    const next = this.putPlan(
      PlanRoundSchema.parse({ ...round, updatedAt: this.now().toISOString() }),
    );
    mkdirSync(this.planBodiesDir(next.id), { recursive: true, mode: 0o700 });
    return next;
  }

  /** Writes the round as it is, `updatedAt` too (an import keeps the time it had). */
  putPlan(next: PlanRound): PlanRound {
    this.#planId(next.id);
    const dbId = this.#scope(next.id);
    const { queue, ...rest } = next;
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO plans (id, project_key, phase, started_at, updated_at, state) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET project_key = excluded.project_key, phase = excluded.phase,
             started_at = excluded.started_at, updated_at = excluded.updated_at, state = excluded.state`,
        )
        .run(
          dbId,
          this.projectKey,
          next.phase,
          next.startedAt,
          next.updatedAt,
          JSON.stringify(rest),
        );
      this.db.query("DELETE FROM plan_items WHERE plan_id = ?").run(dbId);
      queue.forEach((item, position) => {
        this.db
          .query("INSERT INTO plan_items (plan_id, position, key, state) VALUES (?, ?, ?, ?)")
          .run(dbId, position, item.key, JSON.stringify(item));
      });
    })();
    return next;
  }

  plans(): PlanRound[] {
    const rows = this.db
      .query("SELECT id, state FROM plans WHERE project_key = ? ORDER BY id")
      .all(this.projectKey) as {
      id: string;
      state: string;
    }[];
    return rows.map((r) => this.#planFrom(r.id, this.#unscope(r.id), r));
  }

  unfinishedPlans(): PlanRound[] {
    return this.plans().filter((r) => r.phase !== "finished" && r.phase !== "abandoned");
  }

  loadPlanIndex(): PlanIndex {
    const row = this.db
      .query("SELECT value FROM meta WHERE key = ?")
      .get(this.#scope("plan_index")) as {
      value: string;
    } | null;
    return PlanIndexSchema.parse(row === null ? {} : JSON.parse(row.value));
  }

  savePlanIndex(index: PlanIndex): void {
    this.db
      .query(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      )
      .run(this.#scope("plan_index"), JSON.stringify(PlanIndexSchema.parse(index)));
  }

  loadPlanMemory(): PlanMemory {
    const rows = this.db
      .query("SELECT key, state FROM plan_memory WHERE project_key = ? ORDER BY key")
      .all(this.projectKey) as {
      key: string;
      state: string;
    }[];
    return PlanMemorySchema.parse(
      Object.fromEntries(rows.map((r) => [this.#unscope(r.key), JSON.parse(r.state)])),
    );
  }

  /** Replaces the whole memory, as the file does. */
  savePlanMemory(memory: PlanMemory): void {
    const checked = PlanMemorySchema.parse(memory);
    this.db.transaction(() => {
      this.db.query("DELETE FROM plan_memory WHERE project_key = ?").run(this.projectKey);
      for (const [key, entry] of Object.entries(checked)) {
        this.db
          .query("INSERT INTO plan_memory (project_key, key, state) VALUES (?, ?, ?)")
          .run(this.projectKey, this.#scope(key), JSON.stringify(entry));
      }
    })();
  }

  /**
   * Something to do to the tracker, written with the change that calls for it. A `dedupe` already there is left as it
   * is: returns whether this call made the intent.
   */
  intent(runKey: string, kind: string, payload: unknown, dedupe: string): boolean {
    const at = this.now().toISOString();
    return (
      this.db
        .query(
          `INSERT OR IGNORE INTO intents (project_key, run_key, kind, payload, dedupe, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(this.projectKey, runKey, kind, JSON.stringify(payload), this.#scope(dedupe), at, at)
        .changes > 0
    );
  }

  /** The intents that gave up, oldest first. */
  stuckIntents(): Intent[] {
    return this.#intents(
      "SELECT * FROM intents WHERE project_key = ? AND status = 'stuck' ORDER BY id",
      this.projectKey,
    );
  }

  /** Whether an intent of this id exists, whatever its status. */
  intentExists(id: number): boolean {
    return (
      this.db
        .query("SELECT 1 FROM intents WHERE id = ? AND project_key = ?")
        .get(id, this.projectKey) !== null
    );
  }

  /** The intents still to do, oldest first. */
  pendingIntents(): Intent[] {
    return this.#intents(
      "SELECT * FROM intents WHERE project_key = ? AND status = 'pending' ORDER BY id",
      this.projectKey,
    );
  }

  /** The newest intent of a kind for a run, whatever its status. */
  lastIntent(runKey: string, kind: string): Intent | undefined {
    return this.#intents(
      "SELECT * FROM intents WHERE project_key = ? AND run_key = ? AND kind = ? ORDER BY id DESC LIMIT 1",
      this.projectKey,
      runKey,
      kind,
    )[0];
  }

  /** How many intents of a kind a run has had: the sequence number of the next. */
  countIntents(runKey: string, kind: string): number {
    const row = this.db
      .query("SELECT COUNT(*) AS n FROM intents WHERE project_key = ? AND run_key = ? AND kind = ?")
      .get(this.projectKey, runKey, kind) as { n: number };
    return row.n;
  }

  /** How many events of a kind a run has had. */
  countEvents(run: string, kind: string): number {
    const row = this.db
      .query("SELECT COUNT(*) AS n FROM events WHERE project_key = ? AND run = ? AND kind = ?")
      .get(this.projectKey, run, kind) as { n: number };
    return row.n;
  }

  #intents(sql: string, ...args: string[]): Intent[] {
    const rows = this.db.query(sql).all(...args) as {
      id: number;
      run_key: string;
      kind: string;
      payload: string;
      dedupe: string;
      status: IntentStatus;
      attempts: number;
      last_error: string | null;
      next_at: string | null;
      waits: number;
      created_at: string;
      updated_at: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      runKey: r.run_key,
      kind: r.kind,
      payload: JSON.parse(r.payload),
      dedupe: this.#unscope(r.dedupe),
      status: r.status,
      attempts: r.attempts,
      lastError: r.last_error,
      nextAt: r.next_at,
      waits: r.waits,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  /** One attempt at an intent ended: `done`, `stuck`, or `pending` to try again. Counts the attempt. */
  markIntent(id: number, status: IntentStatus, error: string | null = null): void {
    const changed = this.db
      .query(
        `UPDATE intents SET status = ?, attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ? AND project_key = ?`,
      )
      .run(status, error, this.now().toISOString(), id, this.projectKey).changes;
    if (changed === 0) throw new Error(`no intent ${id}`);
  }

  /** An attempt failed for a reason that is not the intent's fault (the network): stays pending, not counted, tried again at `nextAt`. */
  deferIntent(id: number, error: string, nextAt: string): void {
    const changed = this.db
      .query(
        `UPDATE intents SET waits = waits + 1, next_at = ?, last_error = ?, updated_at = ? WHERE id = ? AND project_key = ? AND status = 'pending'`,
      )
      .run(nextAt, error, this.now().toISOString(), id, this.projectKey).changes;
    if (changed === 0) throw new Error(`no pending intent ${id}`);
  }

  /** A stuck intent goes back to pending with nothing counted. Returns the intents it changed. */
  requeueIntents(ids: number[]): number[] {
    const out: number[] = [];
    for (const id of ids) {
      const changed = this.db
        .query(
          `UPDATE intents SET status = 'pending', attempts = 0, waits = 0, next_at = NULL, updated_at = ? WHERE id = ? AND project_key = ? AND status = 'stuck'`,
        )
        .run(this.now().toISOString(), id, this.projectKey).changes;
      if (changed > 0) out.push(id);
    }
    return out;
  }

  /** The loop is alive on this run. */
  beat(runKey: string, detail: string | null = null): void {
    this.db
      .query(
        `INSERT INTO heartbeats (project_key, run_key, at, detail) VALUES (?, ?, ?, ?)
         ON CONFLICT (run_key) DO UPDATE SET project_key = excluded.project_key, at = excluded.at, detail = excluded.detail`,
      )
      .run(this.projectKey, this.#scope(runKey), this.now().toISOString(), detail);
  }

  /** The review task for this commit, made if it is not there; one row per repo, PR and commit. */
  reviewTask(repo: string, pr: number, headSha: string, origin: string): ReviewTask {
    const at = this.now().toISOString();
    this.db
      .query(
        `INSERT INTO review_tasks (repo, pr, head_sha, origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo, pr, head_sha) DO NOTHING`,
      )
      .run(repo, pr, headSha, origin, at, at);
    return this.findReviewTask(repo, pr, headSha) as ReviewTask;
  }

  findReviewTask(repo: string, pr: number, headSha: string): ReviewTask | undefined {
    const row = this.db
      .query("SELECT * FROM review_tasks WHERE repo = ? AND pr = ? AND head_sha = ?")
      .get(repo, pr, headSha) as ReviewTaskRow | null;
    return row === null ? undefined : toTask(row);
  }

  /**
   * Takes a pending task: true for exactly one caller. A running task nobody touched for `leaseMs` is taken too: its
   * claimer died without releasing it.
   */
  claimReviewTask(id: number, leaseMs = 0): boolean {
    const now = this.now();
    const stale = new Date(now.getTime() - leaseMs).toISOString();
    return (
      this.db
        .query(
          `UPDATE review_tasks SET status = 'running', updated_at = ?
           WHERE id = ? AND (status = 'pending' OR (status = 'running' AND ? > 0 AND updated_at < ?))`,
        )
        .run(now.toISOString(), id, leaseMs, stale).changes > 0
    );
  }

  /** Puts a running task back (the claimer died or gave up without a result). */
  releaseReviewTask(id: number): void {
    this.db
      .query(
        "UPDATE review_tasks SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'running'",
      )
      .run(this.now().toISOString(), id);
  }

  /** Puts a finished task back to pending so it is reviewed again (a person sent an escalated ticket back). */
  reopenReviewTask(id: number, forget: readonly string[] = []): void {
    this.db
      .query(
        "UPDATE review_tasks SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'done'",
      )
      .run(this.now().toISOString(), id);
    if (forget.length === 0) return;
    // Comment marks the caller wants said again the next time (the task was reviewed anew).
    const row = this.db.query("SELECT commented FROM review_tasks WHERE id = ?").get(id) as {
      commented: string;
    } | null;
    if (row === null) return;
    const kept = (JSON.parse(row.commented) as string[]).filter(
      (e) => !forget.some((f) => e.endsWith(`:${f}`)),
    );
    this.db
      .query("UPDATE review_tasks SET commented = ? WHERE id = ?")
      .run(JSON.stringify(kept), id);
  }

  /** Appends the session id of one attempt. */
  addReviewSession(id: number, sessionId: string): void {
    const row = this.db.query("SELECT sessions FROM review_tasks WHERE id = ?").get(id) as {
      sessions: string;
    } | null;
    if (row === null) return;
    const sessions = [...(JSON.parse(row.sessions) as string[]), sessionId];
    this.db
      .query("UPDATE review_tasks SET sessions = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(sessions), this.now().toISOString(), id);
  }

  finishReviewTask(id: number, decision: string, verdict: unknown): void {
    this.db
      .query(
        "UPDATE review_tasks SET status = 'done', decision = ?, verdict = ?, updated_at = ? WHERE id = ?",
      )
      .run(decision, JSON.stringify(verdict ?? null), this.now().toISOString(), id);
  }

  /** Notes that "<sha>:<decision>" was commented on the PR: true the first time only. */
  markReviewCommented(id: number, entry: string): boolean {
    const row = this.db.query("SELECT commented FROM review_tasks WHERE id = ?").get(id) as {
      commented: string;
    } | null;
    if (row === null) return false;
    const commented = JSON.parse(row.commented) as string[];
    if (commented.includes(entry)) return false;
    this.db
      .query("UPDATE review_tasks SET commented = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify([...commented, entry]), this.now().toISOString(), id);
    return true;
  }

  /** Work `owner` waits on `subject`; looks again at `recheckAt`. Registering again moves the time and clears the wake. */
  wait(owner: string, subject: string, recheckAt: string): void {
    this.db
      .query(
        `INSERT INTO waits (owner, subject, recheck_at, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (owner, subject) DO UPDATE SET recheck_at = excluded.recheck_at, woken_at = NULL`,
      )
      .run(this.#scope(owner), this.#scope(subject), recheckAt, this.now().toISOString());
  }

  clearWaits(owner: string): void {
    this.db.query("DELETE FROM waits WHERE owner = ?").run(this.#scope(owner));
  }

  waits(owner?: string): Wait[] {
    const rows = (
      owner !== undefined
        ? this.db
            .query("SELECT * FROM waits WHERE owner = ? ORDER BY subject")
            .all(this.#scope(owner))
        : this.projectKey === ""
          ? this.db.query("SELECT * FROM waits ORDER BY owner, subject").all()
          : this.db
              .query("SELECT * FROM waits WHERE owner LIKE ? ESCAPE '\\' ORDER BY owner, subject")
              .all(this.#scopePrefixLike())
    ) as WaitRow[];
    return rows.map((r) => ({
      ...toWait(r),
      owner: this.#unscope(r.owner),
      subject: this.#unscope(r.subject),
    }));
  }

  /** Waits that were woken or whose time has come. */
  dueWaits(): Wait[] {
    const nowIso = this.now().toISOString();
    const rows = (
      this.projectKey === ""
        ? this.db
            .query(
              "SELECT * FROM waits WHERE woken_at IS NOT NULL OR recheck_at <= ? ORDER BY owner, subject",
            )
            .all(nowIso)
        : this.db
            .query(
              "SELECT * FROM waits WHERE owner LIKE ? ESCAPE '\\' AND (woken_at IS NOT NULL OR recheck_at <= ?) ORDER BY owner, subject",
            )
            .all(this.#scopePrefixLike(), nowIso)
    ) as WaitRow[];
    return rows.map((r) => ({
      ...toWait(r),
      owner: this.#unscope(r.owner),
      subject: this.#unscope(r.subject),
    }));
  }

  /**
   * A signal on `subject`, once per `dedupe`: the first time wakes the work waiting on the subject (same
   * transaction), and returns true; a repeat changes nothing and returns false.
   */
  signal(dedupe: string, subject: string, source: string): boolean {
    const at = this.now().toISOString();
    const scopedSubject = this.#scope(subject);
    const inserted =
      this.db
        .query(
          "INSERT INTO signals (dedupe, subject, source, at) VALUES (?, ?, ?, ?) ON CONFLICT (dedupe) DO NOTHING",
        )
        .run(this.#scope(dedupe), scopedSubject, source, at).changes > 0;
    if (!inserted) return false;
    this.db
      .query("UPDATE waits SET woken_at = ? WHERE subject = ? AND woken_at IS NULL")
      .run(at, scopedSubject);
    return true;
  }

  prReview(repo: string, pr: number): PrReview {
    const row = this.db
      .query("SELECT reviews, capped, last_sha FROM pr_reviews WHERE repo = ? AND pr = ?")
      .get(repo, pr) as { reviews: number; capped: number; last_sha: string | null } | null;
    return {
      repo,
      pr,
      reviews: row?.reviews ?? 0,
      capped: (row?.capped ?? 0) !== 0,
      lastSha: row?.last_sha ?? null,
    };
  }

  /** Counts one more review of `sha`. */
  countPrReview(repo: string, pr: number, sha: string): PrReview {
    this.db
      .query(
        `INSERT INTO pr_reviews (repo, pr, reviews, last_sha) VALUES (?, ?, 1, ?)
         ON CONFLICT (repo, pr) DO UPDATE SET reviews = reviews + 1, last_sha = excluded.last_sha`,
      )
      .run(repo, pr, sha);
    return this.prReview(repo, pr);
  }

  /** Notes the cap was said on the PR: true the first time only. */
  markPrCapped(repo: string, pr: number): boolean {
    this.db
      .query("INSERT INTO pr_reviews (repo, pr) VALUES (?, ?) ON CONFLICT (repo, pr) DO NOTHING")
      .run(repo, pr);
    return (
      this.db
        .query("UPDATE pr_reviews SET capped = 1 WHERE repo = ? AND pr = ? AND capped = 0")
        .run(repo, pr).changes > 0
    );
  }

  heartbeats(): Heartbeat[] {
    const rows = this.db
      .query("SELECT run_key, at, detail FROM heartbeats WHERE project_key = ? ORDER BY run_key")
      .all(this.projectKey) as { run_key: string; at: string; detail: string | null }[];
    return rows.map((r) => ({ runKey: this.#unscope(r.run_key), at: r.at, detail: r.detail }));
  }

  /** Something to tell a person, once per `dedupe`: returns whether this call made it. */
  notice(
    runKey: string,
    kind: string,
    text: string,
    dedupe: string,
    session?: { kind: string; id: string },
  ): boolean {
    return (
      this.db
        .query(
          `INSERT OR IGNORE INTO notices (project_key, run_key, kind, text, dedupe, created_at, session_kind, session_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.projectKey,
          runKey,
          kind,
          text,
          this.#scope(dedupe),
          this.now().toISOString(),
          session?.kind ?? null,
          session?.id ?? null,
        ).changes > 0
    );
  }

  /** The latest `limit` events of a run, oldest first. */
  recentEvents(run: string, limit: number): { ts: string; kind: string }[] {
    const rows = this.db
      .query(
        "SELECT ts, kind FROM events WHERE project_key = ? AND run = ? ORDER BY id DESC LIMIT ?",
      )
      .all(this.projectKey, run, limit) as { ts: string; kind: string }[];
    return rows.reverse();
  }

  /** Removes the notice with this `dedupe`; returns whether there was one. */
  deleteNotice(dedupe: string): boolean {
    return (
      this.db
        .query("DELETE FROM notices WHERE project_key = ? AND dedupe = ?")
        .run(this.projectKey, this.#scope(dedupe)).changes > 0
    );
  }

  notices(): Notice[] {
    const rows = this.db
      .query("SELECT * FROM notices WHERE project_key = ? ORDER BY id")
      .all(this.projectKey) as {
      id: number;
      run_key: string;
      kind: string;
      text: string;
      dedupe: string;
      created_at: string;
      session_kind: string | null;
      session_id: string | null;
    }[];
    return rows.map((r) => ({
      id: r.id,
      runKey: r.run_key,
      kind: r.kind,
      text: r.text,
      dedupe: this.#unscope(r.dedupe),
      createdAt: r.created_at,
      sessionKind: r.session_kind,
      sessionId: r.session_id,
    }));
  }

  /** What the loop did to the outside, appended and never changed. */
  action(runKey: string, kind: string, data: unknown = {}): number {
    return Number(
      this.db
        .query("INSERT INTO actions (project_key, ts, run_key, kind, data) VALUES (?, ?, ?, ?, ?)")
        .run(this.projectKey, this.now().toISOString(), runKey, kind, JSON.stringify(data))
        .lastInsertRowid,
    );
  }

  actions(runKey?: string): Action[] {
    const rows = (
      runKey === undefined
        ? this.db
            .query("SELECT * FROM actions WHERE project_key = ? ORDER BY id")
            .all(this.projectKey)
        : this.db
            .query("SELECT * FROM actions WHERE project_key = ? AND run_key = ? ORDER BY id")
            .all(this.projectKey, runKey)
    ) as { id: number; ts: string; run_key: string; kind: string; data: string }[];
    return rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      runKey: r.run_key,
      kind: r.kind,
      data: JSON.parse(r.data),
    }));
  }
}

export class SqliteStore implements LoopStore {
  readonly #ops: StoreOps;
  readonly #ownsDb: boolean;

  private constructor(ops: StoreOps, ownsDb = true) {
    this.#ops = ops;
    this.#ownsDb = ownsDb;
  }

  /** The database as a file under the name `file` (the import fills `loop.db.importing`, then renames it). */
  static openFile(dir: string, file: string, now: () => Date): SqliteStore {
    return new SqliteStore(new StoreOps(dir, openDb(dir, undefined, file), now));
  }

  /** `concurrency` is the file's resolved section; left out, the defaults. Fixed for the life of the store. */
  static open(dir: string, now: () => Date, concurrency?: ConcurrencyConfig): SqliteStore {
    return new SqliteStore(new StoreOps(dir, openDb(dir), now, concurrency));
  }

  /**
   * Project-scoped view over a shared single `loop.db` handle (CYC-595). Project tables are isolated by `projectKey`,
   * while compute-pool tables (`daemons`, `node_leases`, `node_slots`, `review_tasks`, `pr_reviews`) share `db`.
   * Calling `close()` on a project view does not close the shared `db`.
   */
  static forProject(
    db: Database,
    baseDir: string,
    projectKey: string,
    now: () => Date,
    concurrency?: ConcurrencyConfig,
  ): SqliteStore {
    const trimmed = projectKey.trim();
    if (
      trimmed === "" ||
      trimmed !== projectKey ||
      trimmed.includes("/") ||
      trimmed.includes("\\") ||
      trimmed.includes("..") ||
      trimmed.includes("\0")
    ) {
      throw new Error(`invalid projectKey for shared store: ${projectKey}`);
    }
    return new SqliteStore(new StoreOps(baseDir, db, now, concurrency, trimmed), false);
  }

  close(): void {
    if (this.#ownsDb) this.#ops.db.close();
  }

  /** The concurrency settings this store was opened with. */
  get concurrency(): ConcurrencyConfig {
    return this.#ops.concurrency;
  }

  /** Run leases and daemon registry (CYC-575). */
  leases(): LeaseOps {
    return this.#ops.leases;
  }

  /** Node scheduling on top of the run leases (CYC-575). */
  scheduler(): NodeScheduler {
    return this.#ops.scheduler;
  }

  /** Daemon registration, heartbeats, agent exit and the recovery pass (CYC-575). */
  hub(): DaemonHub {
    return this.#ops.hub;
  }

  /**
   * Runs `fn` as one transaction: all of what it writes takes effect, or, if it throws, none of it. `fn` is
   * synchronous (a transaction held open across an await would block every other writer) and gets the store's
   * synchronous methods.
   */
  transaction<T>(fn: (tx: StoreOps) => T): T {
    return this.#ops.db.transaction(() => {
      const result = fn(this.#ops);
      if (result instanceof Promise) throw new Error("a transaction callback cannot be async");
      return result;
    })();
  }

  async load(key: string) {
    return this.#ops.load(key);
  }
  async save(record: RunRecord) {
    return this.#ops.save(record);
  }
  async all() {
    return this.#ops.all();
  }
  async unfinished() {
    return this.#ops.unfinished();
  }
  planBodiesDir(id: string): string {
    return this.#ops.planBodiesDir(id);
  }
  async loadPlan(id: string) {
    return this.#ops.loadPlan(id);
  }
  async savePlan(round: PlanRoundInput) {
    return this.#ops.savePlan(round);
  }
  async unfinishedPlans() {
    return this.#ops.unfinishedPlans();
  }
  /** The bodies are files: a session reads them, and it cannot read the database. */
  async writePlanBody(id: string, key: string, text: string): Promise<void> {
    if (!isWorkItemKey(key)) throw new Error(`not a work item key: ${key}`);
    const dir = this.planBodiesDir(id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeAtomic(join(dir, `${key}.md`), text);
  }
  async plans() {
    return this.#ops.plans();
  }
  async loadPlanIndex() {
    return this.#ops.loadPlanIndex();
  }
  async savePlanIndex(index: PlanIndex) {
    this.#ops.savePlanIndex(index);
  }
  async loadPlanMemory() {
    return this.#ops.loadPlanMemory();
  }
  async savePlanMemory(memory: PlanMemory) {
    this.#ops.savePlanMemory(memory);
  }
  async loadCi(key: string) {
    return this.#ops.loadCi(key);
  }
  async saveCi(key: string, patch: Partial<CiState>) {
    this.#ops.saveCi(key, patch);
  }
  async saveCriteria(key: string, book: CriteriaBook) {
    this.#ops.saveCriteria(key, book);
  }
  async loadCriteria(key: string) {
    return this.#ops.loadCriteria(key);
  }
  async loadGraph(key: string) {
    return this.#ops.loadGraph(key);
  }
  async saveGraph(graph: TaskGraph) {
    return this.#ops.saveGraph(graph);
  }
  async appendProgress(key: string, round: number, text: string) {
    this.#ops.appendProgress(key, round, text);
  }
  async readProgress(key: string) {
    return this.#ops.readProgress(key);
  }
  async event(run: string, kind: string, data: Json = {}) {
    this.#ops.event(run, kind, data);
  }
  async events() {
    return this.#ops.events();
  }
  async eventsOfKinds(kinds: string[], run?: string) {
    return this.#ops.eventsOfKinds(kinds, run);
  }

  intent(runKey: string, kind: string, payload: unknown, dedupe: string) {
    return this.#ops.intent(runKey, kind, payload, dedupe);
  }
  pendingIntents() {
    return this.#ops.pendingIntents();
  }
  stuckIntents() {
    return this.#ops.stuckIntents();
  }
  markIntent(id: number, status: IntentStatus, error: string | null = null) {
    this.#ops.markIntent(id, status, error);
  }
  deferIntent(id: number, error: string, nextAt: string) {
    this.#ops.deferIntent(id, error, nextAt);
  }
  requeueIntents(ids: number[]) {
    return this.#ops.requeueIntents(ids);
  }
  beat(runKey: string, detail: string | null = null) {
    this.#ops.beat(runKey, detail);
  }
  reviewTask(repo: string, pr: number, headSha: string, origin: string) {
    return this.#ops.reviewTask(repo, pr, headSha, origin);
  }
  findReviewTask(repo: string, pr: number, headSha: string) {
    return this.#ops.findReviewTask(repo, pr, headSha);
  }
  claimReviewTask(id: number, leaseMs?: number) {
    return this.#ops.claimReviewTask(id, leaseMs);
  }
  releaseReviewTask(id: number) {
    this.#ops.releaseReviewTask(id);
  }
  reopenReviewTask(id: number, forget: readonly string[] = []) {
    this.#ops.reopenReviewTask(id, forget);
  }
  addReviewSession(id: number, sessionId: string) {
    this.#ops.addReviewSession(id, sessionId);
  }
  finishReviewTask(id: number, decision: string, verdict: unknown) {
    this.#ops.finishReviewTask(id, decision, verdict);
  }
  markReviewCommented(id: number, entry: string) {
    return this.#ops.markReviewCommented(id, entry);
  }
  wait(owner: string, subject: string, recheckAt: string) {
    this.#ops.wait(owner, subject, recheckAt);
  }
  clearWaits(owner: string) {
    this.#ops.clearWaits(owner);
  }
  waits(owner?: string) {
    return this.#ops.waits(owner);
  }
  dueWaits() {
    return this.#ops.dueWaits();
  }
  signal(dedupe: string, subject: string, source: string) {
    return this.#ops.signal(dedupe, subject, source);
  }
  prReview(repo: string, pr: number) {
    return this.#ops.prReview(repo, pr);
  }
  countPrReview(repo: string, pr: number, sha: string) {
    return this.#ops.countPrReview(repo, pr, sha);
  }
  markPrCapped(repo: string, pr: number) {
    return this.#ops.markPrCapped(repo, pr);
  }
  heartbeats() {
    return this.#ops.heartbeats();
  }
  notice(
    runKey: string,
    kind: string,
    text: string,
    dedupe: string,
    session?: { kind: string; id: string },
  ) {
    return this.#ops.notice(runKey, kind, text, dedupe, session);
  }
  runSummaries() {
    return this.#ops.runSummaries();
  }
  eventsPage(afterSeq: number, limit: number) {
    return this.#ops.eventsPage(afterSeq, limit);
  }
  recentEvents(run: string, limit: number) {
    return this.#ops.recentEvents(run, limit);
  }
  deleteNotice(dedupe: string) {
    return this.#ops.deleteNotice(dedupe);
  }
  notices() {
    return this.#ops.notices();
  }
  action(runKey: string, kind: string, data: unknown = {}) {
    return this.#ops.action(runKey, kind, data);
  }
  actions(runKey?: string) {
    return this.#ops.actions(runKey);
  }
}

/** `<stateDir>/loop.db` there: the database. Not there: the files. Nothing here makes a `loop.db`. */
export const openStore = (stateDir: string, now: () => Date): LoopStore =>
  existsSync(join(stateDir, DB_FILE))
    ? SqliteStore.open(stateDir, now)
    : new RunStore(stateDir, now);

/** The store a running loop writes to: always `loop.db` (intents need it), made when it is not there yet. A dry run writes nothing, so it reads whichever there is. */
export const openLoopStore = (
  stateDir: string,
  now: () => Date,
  dryRun: boolean,
  concurrency?: ConcurrencyConfig,
): LoopStore => (dryRun ? openStore(stateDir, now) : SqliteStore.open(stateDir, now, concurrency));
