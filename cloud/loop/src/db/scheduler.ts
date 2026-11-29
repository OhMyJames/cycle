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

/** An early signal older than this is dropped instead of waking a later wait. */
const SIGNAL_TTL_MS = 60 * 60 * 1000;

/** Explicit mapping from graph_nodes.role to LeaseRole; unknown roles are skipped instead of misrouted. */
const GRAPH_ROLE_MAP: Record<string, LeaseRole> = {
  dev: "coder",
  coder: "coder",
  qa: "qa",
  reviewer: "reviewer",
  review: "reviewer",
  research: "research",
  design: "research",
};

const mapGraphRole = (role: string): LeaseRole | undefined => GRAPH_ROLE_MAP[role];

/** The agent (daemon capability) configured for each role; backfilled ready nodes are matched against it. */
export type AgentByRole = Partial<Record<LeaseRole, string>>;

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
        `INSERT OR IGNORE INTO node_slots (run_key, node_id, role, workspace_key, capability, state, ready_at, last_graph_status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'ready', ?, 'pending', ?)`,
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
      const loads = new Map<string, number>();
      const active = this.#leases.active();
      for (const l of active) loads.set(l.owner, (loads.get(l.owner) ?? 0) + 1);
      const load = (id: string) => loads.get(id) ?? 0;
      const finished = this.#takenInGraph();
      const blockedRuns = new Set(
        (
          this.#db.query("SELECT key FROM runs WHERE phase = 'blocked'").all() as { key: string }[]
        ).map((r) => r.key),
      );
      for (const slot of this.list("ready")) {
        // A blocked work item is not advanced until it is resumed.
        if (blockedRuns.has(slot.runKey)) continue;
        // The legacy path already finished this graph node, or is running it now: a lease would double-execute it.
        if (finished.has(`${slot.runKey}\u0000${slot.nodeId}`)) continue;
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
          const got = this.#leases.acquire(
            {
              runKey: slot.runKey,
              nodeId: slot.nodeId,
              role: slot.role,
              workspaceKey: slot.workspaceKey,
              owner: d.id,
              capability,
            },
            { daemons, active },
          );
          if (!got.ok) {
            if (
              got.why === "role_full" ||
              got.why === "workspace_busy" ||
              got.why === "graph_taken"
            )
              break;
            continue;
          }
          this.#db
            .query(
              "UPDATE node_slots SET state = 'running', updated_at = ? WHERE run_key = ? AND node_id = ? AND state = 'ready'",
            )
            .run(this.#now().toISOString(), slot.runKey, slot.nodeId);
          loads.set(d.id, load(d.id) + 1);
          active.push(got.lease);
          out.push({ slot: { ...slot, state: "running" }, lease: got.lease });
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
    if (ref === null && wakeAt === null)
      throw new Error("a wait needs a ref or a wakeAt, or the node could never wake");
    let wake = wakeAt;
    if (wake !== null) {
      const d = new Date(wake);
      if (Number.isNaN(d.getTime())) throw new Error(`wakeAt is not a valid time: ${wake}`);
      wake = d.toISOString();
    }
    return this.#finish(runKey, nodeId, owner, "released", (lease) => {
      const at = this.#now().toISOString();
      // A graph row the lease's own executor claimed goes back to pending, or the re-lease would be refused as taken.
      this.#db
        .query(
          "UPDATE graph_nodes SET status = 'pending', scheduled_by = NULL, updated_at = ? WHERE run_key = ? AND node_id = ? AND status = 'running' AND scheduled_by = ?",
        )
        .run(at, runKey, nodeId, lease.id);
      // Prune stale pending signals and acks before checking for an early arrival.
      const cutoff = new Date(this.#now().getTime() - SIGNAL_TTL_MS).toISOString();
      this.#db.query("DELETE FROM node_pending_signals WHERE at < ?").run(cutoff);
      this.#db.query("DELETE FROM node_signal_acks WHERE signal_at < ?").run(cutoff);
      let early = false;
      if (ref !== null) {
        // A signal from before this run of the node started is stale (a reused ref, an earlier attempt): never an early arrival.
        this.#db
          .query(
            "DELETE FROM node_pending_signals WHERE run_key = ? AND ref = ? AND node_id = ? AND at < ?",
          )
          .run(runKey, ref, nodeId, lease.startedAt);
        // 1) Node-scoped signal: consumed by this node alone.
        if (
          this.#db
            .query("DELETE FROM node_pending_signals WHERE run_key = ? AND ref = ? AND node_id = ?")
            .run(runKey, ref, nodeId).changes > 0
        ) {
          early = true;
        } else {
          // 2) Run-wide broadcast signal: kept for other nodes in the run, acked per node so this node sees it once.
          const runSig = this.#db
            .query(
              "SELECT at FROM node_pending_signals WHERE run_key = ? AND ref = ? AND node_id = ''",
            )
            .get(runKey, ref) as { at: string } | null;
          if (runSig !== null) {
            const ack = this.#db
              .query(
                "SELECT signal_at FROM node_signal_acks WHERE run_key = ? AND ref = ? AND node_id = ?",
              )
              .get(runKey, ref, nodeId) as { signal_at: string } | null;
            if (runSig.at >= lease.startedAt && (ack === null || ack.signal_at < runSig.at)) {
              this.#db
                .query(
                  `INSERT INTO node_signal_acks (run_key, ref, node_id, signal_at) VALUES (?, ?, ?, ?)
                   ON CONFLICT (run_key, ref, node_id) DO UPDATE SET signal_at = excluded.signal_at`,
                )
                .run(runKey, ref, nodeId, runSig.at);
              early = true;
            }
          }
        }
      }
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
        .run(ref, wake, at, runKey, nodeId);
    });
  }

  /** The node finished. Writes the outcome back to graph_nodes if present. False when already ended, fenced, or stale. */
  complete(runKey: string, nodeId: string, owner: string, ok: boolean): boolean {
    const nextState = ok ? "succeeded" : "failed";
    return this.#finish(runKey, nodeId, owner, nextState, () => {
      const at = this.#now().toISOString();
      const graphStatus = this.#writeGraphResult(runKey, nodeId, nextState, at);
      this.#db
        .query(
          "UPDATE node_slots SET state = ?, last_graph_status = COALESCE(?, last_graph_status), updated_at = ? WHERE run_key = ? AND node_id = ?",
        )
        .run(nextState, graphStatus, at, runKey, nodeId);
      this.#clearSignals(runKey, nodeId);
    });
  }

  /**
   * Cancels a node in any non-final state, frees its lease, and marks graph_nodes blocked if present (not skipped:
   * skipped satisfies dependencies, so its dependents would become ready). Repeats change nothing.
   */
  cancel(runKey: string, nodeId: string): boolean {
    return this.#db.transaction(() => {
      const at = this.#now().toISOString();
      const lease = this.#leases.forNode(runKey, nodeId);
      if (lease !== undefined) this.#leases.end(lease.id, "canceled", "node canceled");
      this.#clearSignals(runKey, nodeId);
      const changed =
        this.#db
          .query(
            "UPDATE node_slots SET state = 'canceled', updated_at = ? WHERE run_key = ? AND node_id = ? AND state IN ('ready','running','waiting')",
          )
          .run(at, runKey, nodeId).changes > 0;
      if (changed) {
        const graphStatus = this.#writeGraphResult(runKey, nodeId, "canceled", at);
        if (graphStatus !== null) {
          this.#db
            .query("UPDATE node_slots SET last_graph_status = ? WHERE run_key = ? AND node_id = ?")
            .run(graphStatus, runKey, nodeId);
        }
      }
      return changed;
    })();
  }

  /**
   * An external event arrived (e.g. CI settled) for this run: waiting nodes with this ref go back to ready now.
   * Node-scoped signals (`nodeId !== ""`) target one node and are stored under `(run_key, ref, node_id)` if not waiting yet.
   * Run-wide signals (`nodeId === ""`) broadcast to the whole run: always kept (until TTL) so other nodes reaching `wait`
   * later also wake once, while nodes woken now are acknowledged so they do not double-consume the same broadcast.
   */
  signal(runKey: string, ref: string, nodeId = ""): number {
    const at = this.#now().toISOString();
    return this.#db.transaction(() => {
      const waiting = this.#db
        .query(
          "SELECT node_id FROM node_slots WHERE run_key = ? AND state = 'waiting' AND wait_ref = ? AND (? = '' OR node_id = ?)",
        )
        .all(runKey, ref, nodeId, nodeId) as { node_id: string }[];
      const woken = this.#db
        .query(
          "UPDATE node_slots SET state = 'ready', ready_at = ?, wait_ref = NULL, wake_at = NULL, updated_at = ? WHERE run_key = ? AND state = 'waiting' AND wait_ref = ? AND (? = '' OR node_id = ?)",
        )
        .run(at, at, runKey, ref, nodeId, nodeId).changes;
      if (nodeId === "") {
        this.#db
          .query(
            `INSERT INTO node_pending_signals (run_key, ref, node_id, at) VALUES (?, ?, '', ?)
             ON CONFLICT (run_key, ref, node_id) DO UPDATE SET at = excluded.at`,
          )
          .run(runKey, ref, at);
        for (const w of waiting) {
          this.#db
            .query(
              `INSERT INTO node_signal_acks (run_key, ref, node_id, signal_at) VALUES (?, ?, ?, ?)
               ON CONFLICT (run_key, ref, node_id) DO UPDATE SET signal_at = excluded.signal_at`,
            )
            .run(runKey, ref, w.node_id, at);
        }
      } else if (woken === 0) {
        this.#db
          .query(
            `INSERT INTO node_pending_signals (run_key, ref, node_id, at) VALUES (?, ?, ?, ?)
             ON CONFLICT (run_key, ref, node_id) DO UPDATE SET at = excluded.at`,
          )
          .run(runKey, ref, nodeId, at);
      }
      return woken;
    })();
  }

  #clearSignals(runKey: string, nodeId: string): void {
    this.#db
      .query("DELETE FROM node_pending_signals WHERE run_key = ? AND node_id = ?")
      .run(runKey, nodeId);
    this.#db
      .query("DELETE FROM node_signal_acks WHERE run_key = ? AND node_id = ?")
      .run(runKey, nodeId);
  }

  #writeGraphResult(
    runKey: string,
    nodeId: string,
    state: "succeeded" | "failed" | "canceled",
    at: string,
  ): string | null {
    const graphStatus =
      state === "succeeded" ? "passed" : state === "failed" ? "failed" : "blocked";
    const changed = this.#db
      .query(
        "UPDATE graph_nodes SET status = ?, finished_at = COALESCE(finished_at, ?), updated_at = ?, last_error = CASE WHEN ? = 'canceled' THEN 'canceled by the scheduler' ELSE last_error END WHERE run_key = ? AND node_id = ?",
      )
      .run(graphStatus, at, at, state, runKey, nodeId).changes;
    return changed > 0 ? graphStatus : null;
  }

  /** Graph nodes the legacy path ended or is running: their slots must not be leased. */
  #takenInGraph(): Set<string> {
    const rows = this.#db
      .query(
        "SELECT run_key, node_id FROM graph_nodes WHERE status IN ('running','passed','skipped','failed','blocked')",
      )
      .all() as { run_key: string; node_id: string }[];
    return new Set(rows.map((r) => `${r.run_key}\u0000${r.node_id}`));
  }

  /** A daemon registers again: leases it holds for a role or agent it no longer declares are reclaimed (retryable). */
  registerDaemon(id: string, roles: readonly LeaseRole[], capabilities: readonly string[]): void {
    this.#db.transaction(() => {
      this.#leases.registerDaemon(id, roles, capabilities);
      const stale = this.#leases
        .active()
        .filter(
          (l) =>
            l.owner === id && (!roles.includes(l.role) || !capabilities.includes(l.capability)),
        );
      const ended = stale.flatMap((l) =>
        this.#leases.end(l.id, "daemon_lost", "daemon re-registered without it; retryable")
          ? [this.#leases.get(l.id) as Lease]
          : [],
      );
      this.#requeue(ended, false);
    })();
  }

  /**
   * Rollback to the legacy path (`concurrency.mode` back to "workitem"): every active lease ends (released, with the
   * reason), the live slots are dropped, and graph nodes the scheduler had started go back to pending so the old
   * worker path runs them (rows the legacy worker is running are never touched). Finished nodes are untouched; a repeat finds nothing. Returns how many nodes were handed back.
   */
  handBackToLegacy(): number {
    return this.#db.transaction(() => {
      const at = this.#now().toISOString();
      for (const l of this.#leases.active())
        this.#leases.end(
          l.id,
          "released",
          "node scheduling turned off; handed back to the legacy path",
        );
      const live = this.list().filter(
        (s) => s.state === "ready" || s.state === "running" || s.state === "waiting",
      );
      for (const s of live) {
        // Only a node the scheduler started (its executor claimed it) goes back to pending; a 'running' row the
        // legacy worker is executing is left alone, or it would run twice.
        this.#db
          .query(
            "UPDATE graph_nodes SET status = 'pending', scheduled_by = NULL, updated_at = ? WHERE run_key = ? AND node_id = ? AND status = 'running' AND scheduled_by IS NOT NULL",
          )
          .run(at, s.runKey, s.nodeId);
        this.#db
          .query("DELETE FROM node_slots WHERE run_key = ? AND node_id = ?")
          .run(s.runKey, s.nodeId);
        this.#clearSignals(s.runKey, s.nodeId);
      }
      return live.length;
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
   * and a repeat call finds nothing. `countAttempt` is false at Loop start: downtime is not the agent's crash.
   */
  recover(countAttempt = true): NodeSlot[] {
    return this.#db.transaction(() =>
      this.#requeue(
        [...this.#leases.reapExpired(), ...this.#leases.reapSilentDaemons()],
        countAttempt,
      ),
    )();
  }

  /** The daemon's agent exited (or the daemon was removed): its leases come back as retryable ready nodes. */
  daemonLost(owner: string, reason: string): NodeSlot[] {
    return this.#db.transaction(() => {
      // Removing a daemon on purpose is not the agent's crash: no attempt is counted.
      const lost = this.#requeue(this.#leases.reapOwner(owner, reason), false);
      // The daemon is gone: its row must not keep a fresh heartbeat and win its own work back.
      this.#leases.removeDaemon(owner);
      return lost;
    })();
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
      const outcome =
        slot === undefined ? "lease_ended" : slot.state === "failed" ? "failed" : "requeued";
      const finalReason =
        outcome === "requeued"
          ? `${reason}; retryable`
          : outcome === "failed"
            ? `${reason}; attempts exhausted`
            : reason;
      this.#db.query("UPDATE node_leases SET reason = ? WHERE id = ?").run(finalReason, lease.id);
      return outcome;
    })();
  }

  /** Running nodes whose lease was lost (a crash, not a wait) count one attempt and go back to ready (original `ready_at`), or to failed once attempts run out. */
  #requeue(lost: Lease[], countAttempt = true): NodeSlot[] {
    const out: NodeSlot[] = [];
    const inc = countAttempt ? 1 : 0;
    for (const l of lost) {
      const at = this.#now().toISOString();
      const changed = this.#db
        .query(
          `UPDATE node_slots SET attempts = attempts + ?,
             state = CASE WHEN attempts + ? >= ? THEN 'failed' ELSE 'ready' END, updated_at = ?
           WHERE run_key = ? AND node_id = ? AND state = 'running'`,
        )
        .run(inc, inc, this.#leases.maxAttempts, at, l.runKey, l.nodeId).changes;
      // A node its executor had started goes back to pending, or the retry would be refused as taken.
      if (changed > 0)
        this.#db
          .query(
            "UPDATE graph_nodes SET status = 'pending', scheduled_by = NULL, updated_at = ? WHERE run_key = ? AND node_id = ? AND status = 'running' AND scheduled_by = ?",
          )
          .run(at, l.runKey, l.nodeId, l.id);
      const slot = this.get(l.runKey, l.nodeId);
      if (changed > 0 && slot !== undefined) {
        if (slot.state === "failed") {
          const graphStatus = this.#writeGraphResult(l.runKey, l.nodeId, "failed", at);
          if (graphStatus !== null) {
            this.#db
              .query(
                "UPDATE node_slots SET last_graph_status = ? WHERE run_key = ? AND node_id = ?",
              )
              .run(graphStatus, l.runKey, l.nodeId);
          }
          this.#clearSignals(l.runKey, l.nodeId);
        }
        out.push(slot);
      }
    }
    return out;
  }

  /**
   * Compatibility with run graphs made before node scheduling: each live-run `graph_nodes` row that has no slot gets one.
   * pending with its dependencies met -> ready (pending with unmet ones gets its slot on a later call, once they are);
   * running -> no slot yet (the legacy worker owns it, and dispatch never leases it); passed/skipped -> succeeded;
   * ready nodes take their capability from `agents[role]` (no configured agent: no slot) and `ready_at` from the run's start;
   * runs in phase blocked or done are skipped;
   * failed/blocked -> failed. Role: dev/coder -> coder, qa -> qa, reviewer/review -> reviewer, research/design -> research
   * (unknown roles are skipped). Existing slots are synced by `#syncFromGraph`. Repeating is safe. Returns how many slots it made.
   */
  backfillFromGraph(agents: AgentByRole = {}): number {
    this.#syncFromGraph();
    return this.#db.transaction(() => {
      const at = this.#now().toISOString();
      const rows = this.#db
        .query(
          `SELECT g.run_key, g.node_id, g.role, g.status, g.depends_on, COALESCE(r.started_at, g.updated_at) AS since
           FROM graph_nodes g
           LEFT JOIN runs r ON r.key = g.run_key
           WHERE r.phase IS NULL OR r.phase NOT IN ('done', 'blocked')
           ORDER BY g.run_key, g.position`,
        )
        .all() as {
        run_key: string;
        node_id: string;
        role: string;
        status: string;
        depends_on: string;
        since: string;
      }[];
      const status = new Map(rows.map((r) => [`${r.run_key}\u0000${r.node_id}`, r.status]));
      let made = 0;
      for (const r of rows) {
        const role = mapGraphRole(r.role);
        if (role === undefined) continue;
        let state: NodeSlotState;
        if (r.status === "passed" || r.status === "skipped") state = "succeeded";
        else if (r.status === "failed" || r.status === "blocked") state = "failed";
        else if (r.status === "running")
          continue; // the legacy worker holds it; it gets a slot once it ends or resets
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
        // A ready node runs on the agent its role is configured for; with none configured it is not scheduled.
        const capability = agents[role] ?? null;
        if (state === "ready" && capability === null) continue;
        made += this.#db
          .query(
            `INSERT OR IGNORE INTO node_slots (run_key, node_id, role, workspace_key, capability, state, ready_at, last_graph_status, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            r.run_key,
            r.node_id,
            role,
            r.run_key,
            capability,
            state,
            state === "ready" ? r.since : at,
            r.status,
            at,
          ).changes;
      }
      return made;
    })();
  }

  #syncFromGraph(): void {
    this.#db.transaction(() => {
      const at = this.#now().toISOString();
      // Only scan live runs (plus any finished run that still has a live slot to settle).
      const rows = this.#db
        .query(
          `SELECT g.run_key, g.node_id, g.scheduled_by, g.status, g.depends_on, s.state, s.last_graph_status
           FROM graph_nodes g
           JOIN node_slots s ON s.run_key = g.run_key AND s.node_id = g.node_id
           LEFT JOIN runs r ON r.key = g.run_key
           WHERE r.phase IS NULL OR r.phase != 'done' OR s.state IN ('ready','running','waiting')`,
        )
        .all() as {
        run_key: string;
        node_id: string;
        scheduled_by: number | null;
        status: string;
        depends_on: string;
        state: string;
        last_graph_status: string | null;
      }[];
      if (rows.length === 0) return;
      const runKeys = [...new Set(rows.map((r) => r.run_key))];
      const placeholders = runKeys.map(() => "?").join(", ");
      const status = new Map(
        (
          this.#db
            .query(
              `SELECT run_key, node_id, status FROM graph_nodes WHERE run_key IN (${placeholders})`,
            )
            .all(...runKeys) as {
            run_key: string;
            node_id: string;
            status: string;
          }[]
        ).map((r) => [`${r.run_key}\u0000${r.node_id}`, r.status]),
      );
      for (const r of rows) {
        // The lease's own executor owns this graph node: its status is the scheduler's, not the legacy path's.
        if (
          r.scheduled_by !== null &&
          this.#leases.forNode(r.run_key, r.node_id)?.id === r.scheduled_by
        )
          continue;
        const live = r.state === "ready" || r.state === "running" || r.state === "waiting";
        const ended: NodeSlotState | undefined =
          r.status === "passed" || r.status === "skipped"
            ? "succeeded"
            : r.status === "failed" || r.status === "blocked"
              ? "failed"
              : undefined;
        if (ended !== undefined) {
          // Sync BOTH live slots and mismatched terminal slots to the graph's authoritative terminal state,
          // while preserving `canceled` when the graph holds its matching `skipped` status.
          const keepCanceled =
            r.state === "canceled" && (r.status === "blocked" || r.status === "skipped");
          if (r.state !== ended && !keepCanceled) {
            const lease = this.#leases.forNode(r.run_key, r.node_id);
            if (lease !== undefined) this.#leases.end(lease.id, "released", "graph node ended");
            this.#db
              .query(
                "UPDATE node_slots SET state = ?, wait_ref = NULL, wake_at = NULL, last_graph_status = ?, updated_at = ? WHERE run_key = ? AND node_id = ?",
              )
              .run(ended, r.status, at, r.run_key, r.node_id);
            this.#clearSignals(r.run_key, r.node_id);
          } else if (r.last_graph_status !== r.status) {
            this.#db
              .query(
                "UPDATE node_slots SET last_graph_status = ? WHERE run_key = ? AND node_id = ?",
              )
              .run(r.status, r.run_key, r.node_id);
          }
        } else if (r.status === "running") {
          // Fence any active lease whose graph node was started under the legacy worker path.
          const lease = this.#leases.forNode(r.run_key, r.node_id);
          if (lease !== undefined)
            this.#leases.end(lease.id, "released", "fenced: graph node running under legacy path");
          if (r.state === "running") {
            this.#db
              .query(
                "UPDATE node_slots SET state = 'ready', wait_ref = NULL, wake_at = NULL, last_graph_status = 'running', updated_at = ? WHERE run_key = ? AND node_id = ?",
              )
              .run(at, r.run_key, r.node_id);
          } else if (r.last_graph_status !== "running") {
            this.#db
              .query(
                "UPDATE node_slots SET last_graph_status = 'running' WHERE run_key = ? AND node_id = ?",
              )
              .run(r.run_key, r.node_id);
          }
        } else if (r.status === "pending") {
          // Only a genuine graph status transition from a non-pending state back to pending resets a terminal slot.
          // Re-saving the graph (which restamps updated_at without changing status) never resets succeeded/canceled/failed slots.
          const wasNonPending = r.last_graph_status !== null && r.last_graph_status !== "pending";
          if (!live && wasNonPending) {
            let deps: unknown;
            try {
              deps = JSON.parse(r.depends_on);
            } catch {
              deps = [];
            }
            const met = (Array.isArray(deps) ? deps : []).every((d) => {
              const st = status.get(`${r.run_key}\u0000${String(d)}`);
              return st === "passed" || st === "skipped";
            });
            if (!met) continue;
            this.#db
              .query(
                "UPDATE node_slots SET state = 'ready', ready_at = ?, attempts = 0, wait_ref = NULL, wake_at = NULL, last_graph_status = 'pending', updated_at = ? WHERE run_key = ? AND node_id = ?",
              )
              .run(at, at, r.run_key, r.node_id);
          } else if (r.last_graph_status !== "pending") {
            this.#db
              .query(
                "UPDATE node_slots SET last_graph_status = 'pending' WHERE run_key = ? AND node_id = ?",
              )
              .run(r.run_key, r.node_id);
          }
        }
      }
    })();
  }

  #finish(
    runKey: string,
    nodeId: string,
    owner: string,
    outcome: "succeeded" | "failed" | "released",
    apply: (lease: Lease) => void,
  ): boolean {
    return this.#db.transaction(() => {
      const lease = this.#leases.forNode(runKey, nodeId);
      if (lease === undefined || lease.owner !== owner) return false;
      if (this.get(runKey, nodeId)?.state !== "running") return false;
      // Fence: the legacy worker started or already ended this graph node (and the lease's executor did not claim
      // it). The lease ends and the slot follows the graph; the legacy result is never overwritten.
      const taken = this.#leases.legacyTaken(lease);
      if (taken !== null) {
        this.#leases.end(lease.id, "released", "fenced: graph node taken by legacy path");
        const at = this.#now().toISOString();
        const next =
          taken === "running"
            ? "ready"
            : taken === "passed" || taken === "skipped"
              ? "succeeded"
              : "failed";
        this.#db
          .query(
            "UPDATE node_slots SET state = ?, wait_ref = NULL, wake_at = NULL, last_graph_status = ?, updated_at = ? WHERE run_key = ? AND node_id = ? AND state = 'running'",
          )
          .run(next, taken, at, runKey, nodeId);
        if (next !== "ready") this.#clearSignals(runKey, nodeId);
        return false;
      }
      this.#leases.end(lease.id, outcome);
      apply(lease);
      return true;
    })();
  }
}
