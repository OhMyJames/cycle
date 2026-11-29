// Node scheduling (CYC-575): the graph node is the unit; a node holds a role slot (a lease) only while an agent
// really runs. States: ready -> running -> waiting -> ready ... -> succeeded | failed | canceled. Every transition is
// guarded by the state it leaves, so repeats, late reports after a reap, and restarts never double-apply.
// Dispatch order is `ready_at`, then node id (then run key, so equal ids across work items stay stable).

import type { Database } from "bun:sqlite";
import type { LeaseRole } from "../lease-config.ts";
import type { Lease, LeaseOps } from "./leases.ts";

export type NodeSlotState = "ready" | "running" | "waiting" | "succeeded" | "failed" | "canceled";

export interface NodeSlot {
  runKey: string;
  nodeId: string;
  role: LeaseRole;
  workspaceKey: string;
  capability: string | null;
  state: NodeSlotState;
  readyAt: string;
  waitRef: string | null;
  wakeAt: string | null;
  attempts: number;
}

export interface Dispatch {
  slot: NodeSlot;
  lease: Lease;
}

interface SlotRow {
  run_key: string;
  node_id: string;
  role: string;
  workspace_key: string;
  capability: string | null;
  state: string;
  ready_at: string;
  wait_ref: string | null;
  wake_at: string | null;
  attempts: number;
}

const toSlot = (r: SlotRow): NodeSlot => ({
  runKey: r.run_key,
  nodeId: r.node_id,
  role: r.role as LeaseRole,
  workspaceKey: r.workspace_key,
  capability: r.capability,
  state: r.state as NodeSlotState,
  readyAt: r.ready_at,
  waitRef: r.wait_ref,
  wakeAt: r.wake_at,
  attempts: r.attempts,
});

export class NodeScheduler {
  readonly #db: Database;
  readonly #now: () => Date;
  readonly #leases: LeaseOps;

  constructor(db: Database, now: () => Date, leases: LeaseOps) {
    this.#db = db;
    this.#now = now;
    this.#leases = leases;
  }

  get(runKey: string, nodeId: string): NodeSlot | undefined {
    const row = this.#db
      .query("SELECT * FROM node_slots WHERE run_key = ? AND node_id = ?")
      .get(runKey, nodeId) as SlotRow | null;
    return row === null ? undefined : toSlot(row);
  }

  list(state?: NodeSlotState): NodeSlot[] {
    const order = "ORDER BY ready_at, node_id, run_key";
    const rows = (
      state === undefined
        ? this.#db.query(`SELECT * FROM node_slots ${order}`).all()
        : this.#db.query(`SELECT * FROM node_slots WHERE state = ? ${order}`).all(state)
    ) as SlotRow[];
    return rows.map(toSlot);
  }

  /** A node whose dependencies are met becomes ready now. A node already known keeps its state (idempotent). */
  enqueue(input: {
    runKey: string;
    nodeId: string;
    role: LeaseRole;
    workspaceKey: string;
    capability?: string;
  }): void {
    const at = this.#now().toISOString();
    this.#db
      .query(
        `INSERT OR IGNORE INTO node_slots (run_key, node_id, role, workspace_key, capability, state, ready_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'ready', ?, ?)`,
      )
      .run(
        input.runKey,
        input.nodeId,
        input.role,
        input.workspaceKey,
        input.capability ?? null,
        at,
        at,
      );
  }

  /**
   * Hands ready nodes to healthy daemons in fair order. A node that cannot run now (role full, workspace held, no
   * fitting daemon) is skipped, not blocking those behind it. One transaction, so quota is never over-committed.
   */
  dispatch(): Dispatch[] {
    return this.#db.transaction(() => {
      const out: Dispatch[] = [];
      const now = this.#now().getTime();
      const daemons = this.#leases
        .daemons()
        .filter((d) => now - new Date(d.lastBeatAt).getTime() <= this.#leases.timeoutMs);
      for (const slot of this.list("ready")) {
        const load = (id: string) => this.#leases.active().filter((l) => l.owner === id).length;
        const fit = daemons
          .filter(
            (d) =>
              d.roles.includes(slot.role) &&
              (slot.capability === null || d.capabilities.includes(slot.capability)),
          )
          .sort((a, b) => load(a.id) - load(b.id) || a.id.localeCompare(b.id));
        for (const d of fit) {
          const capability = slot.capability ?? d.capabilities[0];
          if (capability === undefined) continue;
          const got = this.#leases.acquire({
            runKey: slot.runKey,
            nodeId: slot.nodeId,
            role: slot.role,
            workspaceKey: slot.workspaceKey,
            owner: d.id,
            capability,
          });
          if (!got.ok) {
            if (got.why === "role_full" || got.why === "workspace_busy") break;
            continue;
          }
          this.#db
            .query(
              "UPDATE node_slots SET state = 'running', attempts = attempts + 1, updated_at = ? WHERE run_key = ? AND node_id = ? AND state = 'ready'",
            )
            .run(this.#now().toISOString(), slot.runKey, slot.nodeId);
          out.push({
            slot: { ...slot, state: "running", attempts: slot.attempts + 1 },
            lease: got.lease,
          });
          break;
        }
      }
      return out;
    })();
  }

  /** The agent waits on something outside (CI, a timer): free the slot. Only the lease owner may do it. */
  wait(
    runKey: string,
    nodeId: string,
    owner: string,
    ref: string | null,
    wakeAt: string | null,
  ): boolean {
    return this.#finish(runKey, nodeId, owner, "released", () => {
      const at = this.#now().toISOString();
      // The event may have come before the agent got here: it is consumed now, so the node goes straight back to ready.
      const early =
        ref !== null &&
        this.#db.query("DELETE FROM node_signals WHERE run_key = ? AND ref = ?").run(runKey, ref)
          .changes > 0;
      if (early) {
        this.#db
          .query(
            "UPDATE node_slots SET state = 'ready', ready_at = ?, wait_ref = NULL, wake_at = NULL, updated_at = ? WHERE run_key = ? AND node_id = ?",
          )
          .run(at, at, runKey, nodeId);
        return;
      }
      this.#db
        .query(
          "UPDATE node_slots SET state = 'waiting', wait_ref = ?, wake_at = ?, updated_at = ? WHERE run_key = ? AND node_id = ?",
        )
        .run(ref, wakeAt, at, runKey, nodeId);
    });
  }

  /** The node finished. False when it already ended, or its lease was reaped (the report is stale). */
  complete(runKey: string, nodeId: string, owner: string, ok: boolean): boolean {
    return this.#finish(runKey, nodeId, owner, ok ? "succeeded" : "failed", () => {
      this.#db
        .query("UPDATE node_slots SET state = ?, updated_at = ? WHERE run_key = ? AND node_id = ?")
        .run(ok ? "succeeded" : "failed", this.#now().toISOString(), runKey, nodeId);
    });
  }

  /** Cancels a node in any non-final state and frees its lease. Repeats change nothing. */
  cancel(runKey: string, nodeId: string): boolean {
    return this.#db.transaction(() => {
      const lease = this.#leases.forNode(runKey, nodeId);
      if (lease !== undefined) this.#leases.end(lease.id, "canceled", "node canceled");
      return (
        this.#db
          .query(
            "UPDATE node_slots SET state = 'canceled', updated_at = ? WHERE run_key = ? AND node_id = ? AND state IN ('ready','running','waiting')",
          )
          .run(this.#now().toISOString(), runKey, nodeId).changes > 0
      );
    })();
  }

  /**
   * An external event arrived (e.g. CI settled) for this run: its waiting nodes with this ref go back to ready now.
   * With none waiting yet the event is kept, and the node's `wait` consumes it (so an early event is never lost).
   */
  signal(runKey: string, ref: string): number {
    const at = this.#now().toISOString();
    return this.#db.transaction(() => {
      const woken = this.#db
        .query(
          "UPDATE node_slots SET state = 'ready', ready_at = ?, wait_ref = NULL, wake_at = NULL, updated_at = ? WHERE run_key = ? AND state = 'waiting' AND wait_ref = ?",
        )
        .run(at, at, runKey, ref).changes;
      if (woken === 0)
        this.#db
          .query("INSERT OR REPLACE INTO node_signals (run_key, ref, at) VALUES (?, ?, ?)")
          .run(runKey, ref, at);
      return woken;
    })();
  }

  /** Recheck time reached: waiting nodes past `wake_at` go back to ready. */
  wakeDue(): number {
    const at = this.#now().toISOString();
    return this.#db
      .query(
        "UPDATE node_slots SET state = 'ready', ready_at = ?, wait_ref = NULL, wake_at = NULL, updated_at = ? WHERE state = 'waiting' AND wake_at IS NOT NULL AND wake_at <= ?",
      )
      .run(at, at, at).changes;
  }

  /**
   * Recovery (on start and each tick): expired leases and silent daemons' leases are reclaimed and their running
   * nodes go back to ready with the ORIGINAL ready_at, so a retry keeps its place. Finished nodes are never touched,
   * and a repeat call finds nothing.
   */
  recover(): NodeSlot[] {
    return this.#db.transaction(() =>
      this.#requeue([...this.#leases.reapExpired(), ...this.#leases.reapSilentDaemons()]),
    )();
  }

  /** The daemon's agent exited (or the daemon was removed): its leases come back as retryable ready nodes. */
  daemonLost(owner: string, reason: string): NodeSlot[] {
    return this.#db.transaction(() => this.#requeue(this.#leases.reapOwner(owner, reason)))();
  }

  /**
   * The agent for one node exited without reporting: only the lease owner may end it, once. "requeued" is a retry,
   * "failed" means the attempts ran out, "stale" means it no longer held the lease. The lease and the slot are
   * reported apart: "lease_ended" is a lease that ended while the slot was no longer running (nothing to retry).
   */
  agentExited(
    runKey: string,
    nodeId: string,
    owner: string,
    reason: string,
  ): "requeued" | "failed" | "lease_ended" | "stale" {
    return this.#db.transaction(() => {
      const lease = this.#leases.forNode(runKey, nodeId);
      if (lease === undefined || lease.owner !== owner) return "stale";
      if (!this.#leases.end(lease.id, "daemon_lost", reason)) return "stale";
      const slot = this.#requeue([this.#leases.get(lease.id) as Lease])[0];
      if (slot === undefined) return "lease_ended";
      return slot.state === "failed" ? "failed" : "requeued";
    })();
  }

  /** Running nodes whose lease was lost go back to ready (original `ready_at`), or to failed once attempts run out. */
  #requeue(lost: Lease[]): NodeSlot[] {
    const out: NodeSlot[] = [];
    for (const l of lost) {
      const at = this.#now().toISOString();
      const changed = this.#db
        .query(
          `UPDATE node_slots SET state = CASE WHEN attempts >= ? THEN 'failed' ELSE 'ready' END, updated_at = ?
           WHERE run_key = ? AND node_id = ? AND state = 'running'`,
        )
        .run(this.#leases.maxAttempts, at, l.runKey, l.nodeId).changes;
      const slot = this.get(l.runKey, l.nodeId);
      if (changed > 0 && slot !== undefined) out.push(slot);
    }
    return out;
  }

  /**
   * Compatibility with run graphs made before node scheduling: each `graph_nodes` row that has no slot gets one.
   * pending with its dependencies met -> ready (pending with unmet ones gets its slot on a later call, once they are);
   * running -> ready (no lease exists, the old worker is gone, so it is retried); passed/skipped -> succeeded;
   * failed/blocked -> failed. Role: dev -> coder, qa -> qa, research/design -> research. The workspace is the run's.
   * A slot that exists is never touched, so repeating it is safe. Returns how many slots it made.
   */
  backfillFromGraph(): number {
    return this.#db.transaction(() => {
      const at = this.#now().toISOString();
      const rows = this.#db
        .query(
          "SELECT run_key, node_id, role, status, depends_on FROM graph_nodes ORDER BY run_key, position",
        )
        .all() as {
        run_key: string;
        node_id: string;
        role: string;
        status: string;
        depends_on: string;
      }[];
      const status = new Map(rows.map((r) => [`${r.run_key}\u0000${r.node_id}`, r.status]));
      let made = 0;
      for (const r of rows) {
        let state: NodeSlotState;
        if (r.status === "passed" || r.status === "skipped") state = "succeeded";
        else if (r.status === "failed" || r.status === "blocked") state = "failed";
        else {
          let deps: unknown;
          try {
            deps = JSON.parse(r.depends_on);
          } catch {
            deps = [];
          }
          const met = (Array.isArray(deps) ? deps : []).every((d) => {
            const s = status.get(`${r.run_key}\u0000${String(d)}`);
            return s === "passed" || s === "skipped";
          });
          if (!met) continue;
          state = "ready";
        }
        const role: LeaseRole = r.role === "dev" ? "coder" : r.role === "qa" ? "qa" : "research";
        made += this.#db
          .query(
            `INSERT OR IGNORE INTO node_slots (run_key, node_id, role, workspace_key, capability, state, ready_at, updated_at)
             VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`,
          )
          .run(r.run_key, r.node_id, role, r.run_key, state, at, at).changes;
      }
      return made;
    })();
  }

  #finish(
    runKey: string,
    nodeId: string,
    owner: string,
    outcome: "succeeded" | "failed" | "released",
    apply: () => void,
  ): boolean {
    return this.#db.transaction(() => {
      const lease = this.#leases.forNode(runKey, nodeId);
      if (lease === undefined || lease.owner !== owner) return false;
      if (this.get(runKey, nodeId)?.state !== "running") return false;
      this.#leases.end(lease.id, outcome);
      apply();
      return true;
    })();
  }
}
