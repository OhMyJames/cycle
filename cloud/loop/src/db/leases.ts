// Run leases (CYC-575): a graph node holds one short lease on a role slot while an agent actually runs. Everything
// here is synchronous and meant to be called inside `store.transaction`, so role quota, one-lease-per-node and
// workspace exclusivity are checked and written together. Release, completion, cancel and reap are idempotent.

import type { Database } from "bun:sqlite";
import { type ConcurrencyConfig, LEASE_ROLES, type LeaseRole } from "../lease-config.ts";

export type LeaseOutcome =
  | "succeeded"
  | "failed"
  | "canceled"
  | "released"
  | "expired"
  | "daemon_lost";

export interface Daemon {
  id: string;
  roles: LeaseRole[];
  capabilities: string[];
  registeredAt: string;
  lastBeatAt: string;
}

export interface Lease {
  id: number;
  runKey: string;
  nodeId: string;
  role: LeaseRole;
  workspaceKey: string;
  owner: string;
  capability: string;
  startedAt: string;
  renewedAt: string;
  expiresAt: string;
  releasedAt: string | null;
  outcome: LeaseOutcome | null;
  reason: string | null;
}

export type AcquireResult =
  | { ok: true; lease: Lease }
  | {
      ok: false;
      why:
        | "role_full"
        | "workspace_busy"
        | "node_leased"
        | "daemon_unfit"
        | "bad_role"
        | "graph_taken";
    };

interface LeaseRow {
  id: number;
  run_key: string;
  node_id: string;
  role: string;
  workspace_key: string;
  owner: string;
  capability: string;
  started_at: string;
  renewed_at: string;
  expires_at: string;
  released_at: string | null;
  outcome: string | null;
  reason: string | null;
}

const toLease = (r: LeaseRow): Lease => ({
  id: r.id,
  runKey: r.run_key,
  nodeId: r.node_id,
  role: r.role as LeaseRole,
  workspaceKey: r.workspace_key,
  owner: r.owner,
  capability: r.capability,
  startedAt: r.started_at,
  renewedAt: r.renewed_at,
  expiresAt: r.expires_at,
  releasedAt: r.released_at,
  outcome: r.outcome as LeaseOutcome | null,
  reason: r.reason,
});

const parseList = (raw: string): string[] => {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

export class LeaseOps {
  readonly #db: Database;
  readonly #now: () => Date;
  readonly #config: ConcurrencyConfig;

  constructor(db: Database, now: () => Date, config: ConcurrencyConfig) {
    this.#db = db;
    this.#now = now;
    this.#config = config;
  }

  /** Runs of one node before a crashing or expiring agent fails it instead of requeueing again. */
  get maxAttempts(): number {
    return this.#config.maxAttempts;
  }

  /** Heartbeat timeout in ms: a daemon silent for longer is unhealthy. */
  get timeoutMs(): number {
    return this.#config.heartbeatTimeoutMs;
  }

  /** Registers a daemon, or refreshes its roles and capabilities; counts as a heartbeat. */
  registerDaemon(id: string, roles: readonly LeaseRole[], capabilities: readonly string[]): void {
    const at = this.#now().toISOString();
    this.#db
      .query(
        `INSERT INTO daemons (id, roles, capabilities, registered_at, last_beat_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET roles = excluded.roles, capabilities = excluded.capabilities,
           last_beat_at = excluded.last_beat_at`,
      )
      .run(id, JSON.stringify(roles), JSON.stringify(capabilities), at, at);
  }

  /** Forgets a daemon for good (idempotent); it must register again before it gets work. */
  removeDaemon(id: string): void {
    this.#db.query("DELETE FROM daemons WHERE id = ?").run(id);
  }

  daemons(): Daemon[] {
    const rows = this.#db.query("SELECT * FROM daemons ORDER BY id").all() as {
      id: string;
      roles: string;
      capabilities: string;
      registered_at: string;
      last_beat_at: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      roles: parseList(r.roles).filter((x): x is LeaseRole =>
        (LEASE_ROLES as readonly string[]).includes(x),
      ),
      capabilities: parseList(r.capabilities),
      registeredAt: r.registered_at,
      lastBeatAt: r.last_beat_at,
    }));
  }

  /** A heartbeat: records the time, fences leases taken by the legacy graph path, and extends the rest. False for an unknown daemon. */
  heartbeat(id: string): boolean {
    const now = this.#now();
    const at = now.toISOString();
    return this.#db.transaction(() => {
      const changed = this.#db
        .query("UPDATE daemons SET last_beat_at = ? WHERE id = ?")
        .run(at, id);
      if (changed.changes === 0) return false;
      // Fence any lease whose graph node was started or finished by the legacy path so the daemon stops running it.
      const fenced = this.#db
        .query(
          `SELECT l.id, l.run_key, l.node_id, g.status AS g_status
           FROM node_leases l
           JOIN graph_nodes g ON g.run_key = l.run_key AND g.node_id = l.node_id
           WHERE l.owner = ? AND l.released_at IS NULL
             AND g.status IN ('running','passed','skipped','failed','blocked')
             AND (g.scheduled_by IS NULL OR g.scheduled_by != l.id)`,
        )
        .all(id) as { id: number; run_key: string; node_id: string; g_status: string }[];
      for (const f of fenced) {
        this.end(
          f.id,
          "released",
          f.g_status === "running"
            ? "fenced: graph node running under legacy path"
            : "fenced: graph node ended",
        );
        const nextState =
          f.g_status === "passed" || f.g_status === "skipped"
            ? "succeeded"
            : f.g_status === "failed" || f.g_status === "blocked"
              ? "failed"
              : "ready";
        this.#db
          .query(
            "UPDATE node_slots SET state = ?, last_graph_status = ?, wait_ref = NULL, wake_at = NULL, updated_at = ? WHERE run_key = ? AND node_id = ? AND state = 'running'",
          )
          .run(nextState, f.g_status, at, f.run_key, f.node_id);
      }
      // A lease already past its expiry is not revived: reapExpired reclaims it and the node is retried.
      this.#db
        .query(
          "UPDATE node_leases SET renewed_at = ?, expires_at = ? WHERE owner = ? AND released_at IS NULL AND expires_at > ?",
        )
        .run(at, new Date(now.getTime() + this.#config.leaseMs).toISOString(), id, at);
      return true;
    })();
  }

  /** Active leases, or the ones for one role. */
  active(role?: LeaseRole): Lease[] {
    const rows = (
      role === undefined
        ? this.#db.query("SELECT * FROM node_leases WHERE released_at IS NULL ORDER BY id").all()
        : this.#db
            .query("SELECT * FROM node_leases WHERE released_at IS NULL AND role = ? ORDER BY id")
            .all(role)
    ) as LeaseRow[];
    return rows.map(toLease);
  }

  /** The node's active lease, if any. */
  forNode(runKey: string, nodeId: string): Lease | undefined {
    const row = this.#db
      .query("SELECT * FROM node_leases WHERE run_key = ? AND node_id = ? AND released_at IS NULL")
      .get(runKey, nodeId) as LeaseRow | null;
    return row === null ? undefined : toLease(row);
  }

  /** A lease by id, active or ended. */
  get(id: number): Lease | undefined {
    const row = this.#db.query("SELECT * FROM node_leases WHERE id = ?").get(id) as LeaseRow | null;
    return row === null ? undefined : toLease(row);
  }

  /**
   * Takes a slot for a node. Refused when the node already holds a lease, the role is at its limit, a coder lease
   * already holds the workspace, or the daemon is not healthy / does not offer the role and capability.
   */
  acquire(
    input: {
      runKey: string;
      nodeId: string;
      role: LeaseRole;
      workspaceKey: string;
      owner: string;
      capability: string;
    },
    loaded?: { daemons: readonly Daemon[]; active: readonly Lease[] },
  ): AcquireResult {
    if (!(LEASE_ROLES as readonly string[]).includes(input.role))
      return { ok: false, why: "bad_role" };
    const now = this.#now();
    // `loaded` is the caller's one read of daemons and active leases (dispatch makes many calls in one pass); it must
    // include every lease taken since. Without it, both are read here.
    const daemon = (loaded?.daemons ?? this.daemons()).find((d) => d.id === input.owner);
    const active = loaded?.active ?? this.active();
    if (
      daemon === undefined ||
      !daemon.roles.includes(input.role) ||
      !daemon.capabilities.includes(input.capability) ||
      now.getTime() - new Date(daemon.lastBeatAt).getTime() > this.#config.heartbeatTimeoutMs
    )
      return { ok: false, why: "daemon_unfit" };
    if (active.some((l) => l.runKey === input.runKey && l.nodeId === input.nodeId))
      return { ok: false, why: "node_leased" };
    if (active.filter((l) => l.role === input.role).length >= this.#config.slots[input.role])
      return { ok: false, why: "role_full" };
    if (
      input.role === "coder" &&
      active.some((l) => l.role === "coder" && l.workspaceKey === input.workspaceKey)
    )
      return { ok: false, why: "workspace_busy" };
    // Re-check live graph_nodes right when taking the lease so a node started/ended by the legacy worker is never leased.
    if (this.#isGraphTaken(input.runKey, input.nodeId)) return { ok: false, why: "graph_taken" };
    const at = now.toISOString();
    const { lastInsertRowid } = this.#db
      .query(
        `INSERT INTO node_leases (run_key, node_id, role, workspace_key, owner, capability, started_at, renewed_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runKey,
        input.nodeId,
        input.role,
        input.workspaceKey,
        input.owner,
        input.capability,
        at,
        at,
        new Date(now.getTime() + this.#config.leaseMs).toISOString(),
      );
    return { ok: true, lease: this.get(Number(lastInsertRowid)) as Lease };
  }

  /** Extends one lease from now. False when it is gone, ended, expired, fenced by the legacy graph path, or held by someone else. */
  renew(id: number, owner: string): boolean {
    const now = this.#now();
    const at = now.toISOString();
    return this.#db.transaction(() => {
      const lease = this.get(id);
      if (lease === undefined || lease.owner !== owner || lease.releasedAt !== null) return false;
      if (this.legacyTaken(lease) !== null) {
        this.end(id, "released", "fenced: graph node taken by legacy path");
        return false;
      }
      return (
        this.#db
          .query(
            "UPDATE node_leases SET renewed_at = ?, expires_at = ? WHERE id = ? AND owner = ? AND released_at IS NULL AND expires_at > ?",
          )
          .run(at, new Date(now.getTime() + this.#config.leaseMs).toISOString(), id, owner, at)
          .changes > 0
      );
    })();
  }

  /**
   * The graph status when the legacy path started or ended this leased node (null when it did not). A graph node the
   * lease's own executor claimed (`claimGraph`) is the scheduler's, so it is never fenced.
   */
  legacyTaken(lease: Lease): string | null {
    const row = this.#db
      .query(
        `SELECT status FROM graph_nodes WHERE run_key = ? AND node_id = ?
           AND status IN ('running','passed','skipped','failed','blocked')
           AND (scheduled_by IS NULL OR scheduled_by != ?)`,
      )
      .get(lease.runKey, lease.nodeId, lease.id) as { status: string } | null;
    return row === null ? null : row.status;
  }

  /** The executor starts the node under this lease: graph status pending -> running, owned by the lease. False if not pending. */
  claimGraph(leaseId: number): boolean {
    const at = this.#now().toISOString();
    return this.#db.transaction(() => {
      const lease = this.get(leaseId);
      if (lease === undefined || lease.releasedAt !== null) return false;
      const changed = this.#db
        .query(
          `UPDATE graph_nodes SET status = 'running', scheduled_by = ?, started_at = COALESCE(started_at, ?), updated_at = ?
           WHERE run_key = ? AND node_id = ? AND status = 'pending'`,
        )
        .run(leaseId, at, at, lease.runKey, lease.nodeId).changes;
      if (changed > 0)
        this.#db
          .query(
            "UPDATE node_slots SET last_graph_status = 'running' WHERE run_key = ? AND node_id = ?",
          )
          .run(lease.runKey, lease.nodeId);
      return changed > 0;
    })();
  }

  #isGraphTaken(runKey: string, nodeId: string): boolean {
    return (
      this.#db
        .query(
          "SELECT 1 FROM graph_nodes WHERE run_key = ? AND node_id = ? AND status IN ('running','passed','skipped','failed','blocked')",
        )
        .get(runKey, nodeId) !== null
    );
  }

  /**
   * Ends a lease. Idempotent: the first call wins and returns true; a repeat (or an unknown id) changes nothing and
   * returns false, so a late completion report cannot overwrite a reap, nor the reverse.
   */
  end(id: number, outcome: LeaseOutcome, reason: string | null = null): boolean {
    return (
      this.#db
        .query(
          "UPDATE node_leases SET released_at = ?, outcome = ?, reason = ? WHERE id = ? AND released_at IS NULL",
        )
        .run(this.#now().toISOString(), outcome, reason, id).changes > 0
    );
  }

  /** Reclaims leases past `expiresAt`; returns them (as ended) so the caller can put their nodes back to ready. */
  reapExpired(): Lease[] {
    const at = this.#now().toISOString();
    const rows = this.#db
      .query("SELECT id FROM node_leases WHERE released_at IS NULL AND expires_at <= ? ORDER BY id")
      .all(at) as { id: number }[];
    return this.#reap(
      rows.map((r) => r.id),
      "expired",
      "lease expired; retryable",
    );
  }

  /** Reclaims leases of daemons whose last heartbeat is older than the timeout (or that are not registered). */
  reapSilentDaemons(): Lease[] {
    const cutoff = new Date(this.#now().getTime() - this.#config.heartbeatTimeoutMs).toISOString();
    const rows = this.#db
      .query(
        `SELECT l.id FROM node_leases l LEFT JOIN daemons d ON d.id = l.owner
         WHERE l.released_at IS NULL AND (d.id IS NULL OR d.last_beat_at < ?) ORDER BY l.id`,
      )
      .all(cutoff) as { id: number }[];
    return this.#reap(
      rows.map((r) => r.id),
      "daemon_lost",
      "daemon heartbeat timed out; retryable",
    );
  }

  /** Reclaims everything one daemon holds (its agent exited, or it was removed). */
  reapOwner(owner: string, reason: string): Lease[] {
    const rows = this.#db
      .query("SELECT id FROM node_leases WHERE released_at IS NULL AND owner = ? ORDER BY id")
      .all(owner) as { id: number }[];
    return this.#reap(
      rows.map((r) => r.id),
      "daemon_lost",
      reason,
    );
  }

  #reap(ids: number[], outcome: LeaseOutcome, reason: string): Lease[] {
    const out: Lease[] = [];
    for (const id of ids) {
      if (this.end(id, outcome, reason)) out.push(this.get(id) as Lease);
    }
    return out;
  }
}
