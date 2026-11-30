// The schema as an ordered list of migrations (CYC-475). A migration is one SQL statement and only adds: a table, a
// column or an index. Never DROP or RENAME: a database written by a newer loop must stay readable by an older one, and
// the data an older loop wrote must stay where the newer one looks for it. A change to a column is a new column.
// Append to the end; do not edit or reorder what is there.

import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, rmSync } from "node:fs";

export const MIGRATIONS: readonly string[] = [
  `CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  // The columns every query looks at; the rest of the record is `state`, JSON checked by zod when read.
  `CREATE TABLE runs (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    phase TEXT NOT NULL,
    round INTEGER NOT NULL,
    issue_id INTEGER NOT NULL,
    issue_number INTEGER NOT NULL,
    title TEXT NOT NULL,
    worktree TEXT,
    blocked_reason TEXT,
    resume_from TEXT,
    pr_url TEXT,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    state TEXT NOT NULL
  )`,
  `CREATE INDEX runs_phase ON runs (phase)`,
  `CREATE TABLE criteria (
    run_key TEXT PRIMARY KEY,
    items TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE progress (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_key TEXT NOT NULL,
    round INTEGER NOT NULL,
    ts TEXT NOT NULL,
    text TEXT NOT NULL
  )`,
  `CREATE INDEX progress_run ON progress (run_key, id)`,
  // Append-only: nothing updates or deletes a row.
  `CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    run TEXT NOT NULL,
    kind TEXT NOT NULL,
    data TEXT NOT NULL
  )`,
  `CREATE INDEX events_run ON events (run, id)`,
  // What to do to the tracker, written in the same transaction as the change that calls for it.
  `CREATE TABLE intents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    dedupe TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'stuck')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX intents_status ON intents (status, id)`,
  `CREATE TABLE heartbeats (
    run_key TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    detail TEXT
  )`,
  `CREATE TABLE actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    run_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    data TEXT NOT NULL
  )`,
  `CREATE INDEX actions_run ON actions (run_key, id)`,
  `CREATE TABLE notices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    dedupe TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE plans (
    id TEXT PRIMARY KEY,
    phase TEXT NOT NULL,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    state TEXT NOT NULL
  )`,
  `CREATE TABLE plan_items (
    plan_id TEXT NOT NULL REFERENCES plans (id),
    position INTEGER NOT NULL,
    key TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (plan_id, position)
  )`,
  `CREATE TABLE plan_memory (
    key TEXT PRIMARY KEY,
    state TEXT NOT NULL
  )`,
  // What `Pipeline` holds only in memory today: the commit CI was green on and the checks last seen.
  `CREATE TABLE ci_state (
    run_key TEXT PRIMARY KEY,
    green_sha TEXT,
    checks TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  // CYC-482: the session a notice is about, so a client can open it without parsing the text.
  `ALTER TABLE notices ADD COLUMN session_kind TEXT`,
  `ALTER TABLE notices ADD COLUMN session_id TEXT`,
  // CYC-497: when a pending intent may be tried again, and how many network waits it has had (they do not count as attempts).
  `ALTER TABLE intents ADD COLUMN next_at TEXT`,
  `ALTER TABLE intents ADD COLUMN waits INTEGER NOT NULL DEFAULT 0`,
  // CYC-508: Level-2 Task Graph execution state for one Level-1 run (metadata + standardized task nodes).
  `CREATE TABLE run_graphs (
    run_key TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    current_node_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE graph_nodes (
    run_key TEXT NOT NULL,
    node_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    origin TEXT NOT NULL,
    title TEXT NOT NULL,
    goal TEXT NOT NULL,
    depends_on TEXT NOT NULL,
    files_hint TEXT NOT NULL,
    verify TEXT NOT NULL,
    status TEXT NOT NULL,
    session_id TEXT,
    commit_sha TEXT,
    rounds INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    summary TEXT,
    started_at TEXT,
    finished_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (run_key, node_id)
  )`,
  `CREATE INDEX graph_nodes_run_pos ON graph_nodes (run_key, position)`,
  // CYC-540: one review per repo, PR and commit; whoever starts it first claims it.
  `CREATE TABLE review_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    pr INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    origin TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done')),
    decision TEXT,
    verdict TEXT,
    sessions TEXT NOT NULL DEFAULT '[]',
    commented TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (repo, pr, head_sha)
  )`,
  // What a piece of work waits on (a subject string the store does not interpret) and when to look again.
  `CREATE TABLE waits (
    owner TEXT NOT NULL,
    subject TEXT NOT NULL,
    recheck_at TEXT NOT NULL,
    woken_at TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (owner, subject)
  )`,
  `CREATE INDEX waits_subject ON waits (subject)`,
  `CREATE TABLE signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dedupe TEXT NOT NULL UNIQUE,
    subject TEXT NOT NULL,
    source TEXT NOT NULL,
    at TEXT NOT NULL
  )`,
  `CREATE TABLE pr_reviews (
    repo TEXT NOT NULL,
    pr INTEGER NOT NULL,
    reviews INTEGER NOT NULL DEFAULT 0,
    capped INTEGER NOT NULL DEFAULT 0,
    last_sha TEXT,
    PRIMARY KEY (repo, pr)
  )`,
  // CYC-542: a graph node has a role (dev / qa), and a QA node a verdict and its report.
  `ALTER TABLE graph_nodes ADD COLUMN role TEXT NOT NULL DEFAULT 'dev'`,
  `ALTER TABLE graph_nodes ADD COLUMN verdict TEXT`,
  `ALTER TABLE graph_nodes ADD COLUMN report TEXT`,
  // CYC-552: a node records the upstream artifacts it took, the artifacts it produced, and the version its verdict covers.
  `ALTER TABLE graph_nodes ADD COLUMN inputs TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE graph_nodes ADD COLUMN artifacts TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE graph_nodes ADD COLUMN verdict_ref TEXT`,
  // CYC-575: daemons that run agents (roles, agent capabilities, last heartbeat) and the short run leases they hold.
  `CREATE TABLE daemons (
    id TEXT PRIMARY KEY,
    roles TEXT NOT NULL,
    capabilities TEXT NOT NULL,
    registered_at TEXT NOT NULL,
    last_beat_at TEXT NOT NULL
  )`,
  // A lease is one node's slot while an agent runs. `released_at` NULL means active; `outcome` says how it ended.
  `CREATE TABLE node_leases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_key TEXT NOT NULL,
    node_id TEXT NOT NULL,
    role TEXT NOT NULL,
    workspace_key TEXT NOT NULL,
    owner TEXT NOT NULL,
    capability TEXT NOT NULL,
    started_at TEXT NOT NULL,
    renewed_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    released_at TEXT,
    outcome TEXT,
    reason TEXT
  )`,
  `CREATE UNIQUE INDEX node_leases_active_node ON node_leases (run_key, node_id) WHERE released_at IS NULL`,
  `CREATE UNIQUE INDEX node_leases_active_workspace ON node_leases (workspace_key) WHERE released_at IS NULL AND role = 'coder'`,
  `CREATE INDEX node_leases_owner ON node_leases (owner)`,
  // CYC-575: the scheduling state of one graph node. `ready_at` is when it last became ready (the fairness key);
  // a waiting node is not leased and comes back to ready at `wake_at` or when its `wait_ref` is signalled.
  `CREATE TABLE node_slots (
    run_key TEXT NOT NULL,
    node_id TEXT NOT NULL,
    role TEXT NOT NULL,
    workspace_key TEXT NOT NULL,
    capability TEXT,
    state TEXT NOT NULL,
    ready_at TEXT NOT NULL,
    wait_ref TEXT,
    wake_at TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (run_key, node_id)
  )`,
  `CREATE INDEX node_slots_state ON node_slots (state, ready_at, node_id)`,
  // CYC-575: which lease owns a graph node's run (set by the executor through LeaseOps.claimGraph). NULL means the legacy
  // worker path, so a node it started or ended is fenced; a node whose active lease owns it is not.
  `ALTER TABLE graph_nodes ADD COLUMN scheduled_by INTEGER`,
  // CYC-575: track the last observed graph_nodes.status on a slot so only real status transitions back to pending reset it.
  `ALTER TABLE node_slots ADD COLUMN last_graph_status TEXT`,
  // CYC-575: pending signals keyed by (run_key, ref, node_id) so early signals for different nodes never overwrite each other.
  `CREATE TABLE node_pending_signals (
    run_key TEXT NOT NULL,
    ref TEXT NOT NULL,
    node_id TEXT NOT NULL DEFAULT '',
    at TEXT NOT NULL,
    PRIMARY KEY (run_key, ref, node_id)
  )`,
  // CYC-575: per-node acknowledgements for run-wide signals so every node sees a broadcast once without double-waking.
  `CREATE TABLE node_signal_acks (
    run_key TEXT NOT NULL,
    ref TEXT NOT NULL,
    node_id TEXT NOT NULL,
    signal_at TEXT NOT NULL,
    PRIMARY KEY (run_key, ref, node_id)
  )`,
  // CYC-595: single-DB multi-project isolation columns and composite indexes.
  `ALTER TABLE runs ADD COLUMN project_key TEXT NOT NULL DEFAULT ''`,
  `CREATE INDEX runs_project_phase ON runs (project_key, phase)`,
  `ALTER TABLE events ADD COLUMN project_key TEXT NOT NULL DEFAULT ''`,
  `CREATE INDEX events_project_id ON events (project_key, id)`,
  `ALTER TABLE intents ADD COLUMN project_key TEXT NOT NULL DEFAULT ''`,
  `CREATE INDEX intents_project_status ON intents (project_key, status, id)`,
  `ALTER TABLE notices ADD COLUMN project_key TEXT NOT NULL DEFAULT ''`,
  `CREATE INDEX notices_project_id ON notices (project_key, id)`,
  `ALTER TABLE actions ADD COLUMN project_key TEXT NOT NULL DEFAULT ''`,
  `CREATE INDEX actions_project_id ON actions (project_key, id)`,
  `ALTER TABLE heartbeats ADD COLUMN project_key TEXT NOT NULL DEFAULT ''`,
  `CREATE INDEX heartbeats_project ON heartbeats (project_key, run_key)`,
  `ALTER TABLE plans ADD COLUMN project_key TEXT NOT NULL DEFAULT ''`,
  `CREATE INDEX plans_project ON plans (project_key, id)`,
  `ALTER TABLE plan_memory ADD COLUMN project_key TEXT NOT NULL DEFAULT ''`,
  `CREATE INDEX plan_memory_project ON plan_memory (project_key, key)`,
];

/** The statements a migration may be made of. */
export const ALLOWED =
  /^\s*(CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)\b|ALTER\s+TABLE\s+\S+\s+ADD\s+COLUMN\b)/i;

export const schemaVersion = (db: Database): number => {
  const meta = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  if (meta === null) return 0;
  const row = db.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
    value: string;
  } | null;
  return row === null ? 0 : Number.parseInt(row.value, 10);
};

/**
 * Brings the database up to the list. Behind it, a copy is made first (`loop.db.bak-<old version>`) unless the database
 * is new. Each step and the version it reaches are one transaction. A database ahead of this code is left alone.
 */
export const migrate = (
  db: Database,
  path: string,
  migrations: readonly string[] = MIGRATIONS,
): void => {
  for (const sql of migrations) {
    if (!ALLOWED.test(sql)) throw new Error(`a migration may only add: ${sql.slice(0, 40)}`);
  }
  const from = schemaVersion(db);
  if (from >= migrations.length) return;
  if (from > 0) {
    const backup = `${path}.bak-${from}`;
    if (existsSync(backup)) rmSync(backup);
    db.run("VACUUM INTO ?", [backup]);
    chmodSync(backup, 0o600);
  }
  for (let i = from; i < migrations.length; i++) {
    db.transaction(() => {
      db.run(migrations[i] as string);
      db.run(
        "INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        [String(i + 1)],
      );
    })();
  }
};
