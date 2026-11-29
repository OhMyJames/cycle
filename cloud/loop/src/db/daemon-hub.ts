// Daemon side of node scheduling (CYC-575): registration with roles and agent capabilities, heartbeats that keep
// leases alive, agent exit, and the recovery pass that runs on Loop start and every tick. Thin on purpose: all state
// changes go through LeaseOps and NodeScheduler, which are transactional and idempotent.

import { LEASE_ROLES, type LeaseRole } from "../lease-config.ts";
import type { LeaseOps } from "./leases.ts";
import type { AgentByRole, Dispatch, NodeScheduler } from "./scheduler.ts";

export interface Beat {
  /** False for an unknown daemon (never registered): it must register again before it gets work. */
  known: boolean;
  /** The nodes the daemon still holds a lease on; anything it runs that is not here was reclaimed and must stop. */
  holds: { runKey: string; nodeId: string }[];
}

export interface TickResult {
  requeued: number;
  woken: number;
  dispatched: Dispatch[];
}

export class DaemonHub {
  readonly #leases: LeaseOps;
  readonly #sched: NodeScheduler;

  constructor(leases: LeaseOps, sched: NodeScheduler) {
    this.#leases = leases;
    this.#sched = sched;
  }

  /** Registers (or re-registers) a daemon. Unknown roles are rejected, and so is a daemon with no role or agent. */
  register(id: string, roles: readonly string[], capabilities: readonly string[]): void {
    const known = roles.filter((r): r is LeaseRole =>
      (LEASE_ROLES as readonly string[]).includes(r),
    );
    if (
      id === "" ||
      known.length === 0 ||
      known.length !== roles.length ||
      capabilities.length === 0
    ) {
      throw new Error("daemon needs an id, known roles and at least one agent capability");
    }
    this.#sched.registerDaemon(id, [...new Set(known)], [...new Set(capabilities)]);
  }

  heartbeat(id: string): Beat {
    if (!this.#leases.heartbeat(id)) return { known: false, holds: [] };
    return {
      known: true,
      holds: this.#leases
        .active()
        .filter((l) => l.owner === id)
        .map((l) => ({ runKey: l.runKey, nodeId: l.nodeId })),
    };
  }

  /** The agent for a node exited without reporting a result: the node is retried (or failed when its attempts ran out); "stale" when it no longer holds it. */
  agentExited(runKey: string, nodeId: string, owner: string, reason = "agent exited") {
    return this.#sched.agentExited(runKey, nodeId, owner, reason);
  }

  /** The daemon went away for good (disconnected, removed): everything it held is retried. */
  daemonGone(id: string): number {
    return this.#sched.daemonLost(id, "daemon removed; retryable").length;
  }

  /** Loop start: reclaim what expired or went silent while we were down. Safe to repeat. */
  recoverOnStart(): number {
    return this.#sched.recover(false).length;
  }

  /** One scheduling pass: backfill (ready graph nodes need their configured agent in `agents`), recover, wake due waits, dispatch. */
  tick(agents: AgentByRole = {}): TickResult {
    this.#sched.backfillFromGraph(agents);
    const requeued = this.#sched.recover().length;
    const woken = this.#sched.wakeDue();
    return { requeued, woken, dispatched: this.#sched.dispatch() };
  }
}
