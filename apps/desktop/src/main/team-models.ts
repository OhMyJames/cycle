import type { GatewayAuthNeeded, TeamReason, TeamStatus } from "@cycle/protocol";
import type { GatewayResult, GatewayTrigger } from "./gateway-provisioner.ts";
import type { Tracker } from "./runtime.ts";

export const RENEWAL_GUARD_WINDOW_MS = 600_000;

export class RenewalGuard {
  readonly #now: () => number;
  readonly #windowMs: number;
  readonly #last = new Map<string, number>();

  constructor(now: () => number = Date.now, windowMs: number = RENEWAL_GUARD_WINDOW_MS) {
    this.#now = now;
    this.#windowMs = windowMs;
  }
  tryAcquire(id: string): boolean {
    const [cur, prev] = [this.#now(), this.#last.get(id)];
    if (prev !== undefined && cur - prev < this.#windowMs) return false;
    this.#last.set(id, cur);
    return true;
  }
  reset = (id: string): void => void this.#last.delete(id);
  resetAll = (): void => this.#last.clear();
}

export type TeamClient = {
  teamStatus(): Promise<TeamStatus>;
  refreshTeamModels(options?: { force?: boolean }): Promise<TeamStatus>;
};
export type TeamProvisioner = {
  syncLocation(id: string, trigger: GatewayTrigger, o: { force: boolean }): Promise<GatewayResult>;
};
export type TeamDeps = {
  provisioner: TeamProvisioner;
  renewAccount: () => Promise<unknown>;
  clientOf(locationId: string): TeamClient | undefined;
  kindOf(locationId: string): "local" | "remote";
  track: Tracker;
  changed?: (locationId: string) => void;
  log: (message: string) => void;
  now?: () => number;
  renewalWindowMs?: number;
};

const disconnected = (): TeamStatus => ({
  state: "disconnected",
  sub: null,
  tokenId: null,
  label: null,
  reason: null,
  syncedAt: null,
  models: [],
});
const unsupported = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === -32601;

export class TeamModelsManager {
  readonly #d: TeamDeps;
  readonly #guard: RenewalGuard;
  readonly #throttled = new Set<string>();
  readonly #healing = new Map<string, Promise<void>>();

  constructor(deps: TeamDeps) {
    this.#d = deps;
    this.#guard = new RenewalGuard(deps.now, deps.renewalWindowMs);
  }

  async status(id: string): Promise<TeamStatus> {
    const c = this.#d.clientOf(id);
    if (!c) return disconnected();
    try {
      return this.#override(id, await c.teamStatus());
    } catch (e) {
      if (!unsupported(e)) this.#d.log(`team models: status failed at ${id}`);
      return disconnected();
    }
  }

  async onConnected(id: string): Promise<void> {
    const st = await this.#d
      .clientOf(id)
      ?.teamStatus()
      .catch(() => undefined);
    if (st?.state === "error" && (st.reason === "unauthorized" || st.reason === "account_disabled"))
      await this.onAuthNeeded(id, { reason: st.reason, source: "refresh" });
  }

  refresh = (id: string) => this.#syncModels(id, "refresh", "team models: refresh failed");

  async reconnect(id: string): Promise<TeamStatus> {
    this.resetGuard(id);
    if (!this.#d.clientOf(id)) return disconnected();
    const res = await this.#d.provisioner
      .syncLocation(id, "manual", { force: true })
      .catch(() => "failed" as const);
    if (res === "unsupported" || res === "signed_out") return disconnected();
    if (res !== "ok" && res !== "already_synced") {
      const reason: TeamReason =
        res === "offline"
          ? "unreachable"
          : res === "unauthorized"
            ? "unauthorized"
            : "gateway_error";
      this.#d.log(`team models: reconnect ${reason} at ${id}`);
      return this.#failure(id, reason, "reconnect");
    }
    return this.#syncModels(id, "reconnect", "team models: reconnect refresh failed");
  }

  async #syncModels(
    id: string,
    trigger: "reconnect" | "refresh",
    failMsg: string,
  ): Promise<TeamStatus> {
    const c = this.#d.clientOf(id);
    if (!c) return disconnected();
    try {
      const eff = this.#override(id, await c.refreshTeamModels({ force: true }));
      const ok = eff.state === "connected";
      this.#d.track("team_models_synced", {
        result: ok ? "ok" : "error",
        reason: ok ? "none" : (eff.reason ?? "other"),
        trigger,
        location: this.#d.kindOf(id),
        model_count: eff.models.length,
      });
      return eff;
    } catch (e) {
      if (unsupported(e)) return disconnected();
      this.#d.log(`${failMsg} at ${id}`);
      return this.#failure(id, "other", trigger);
    }
  }

  onAuthNeeded(id: string, ev: GatewayAuthNeeded): Promise<void> {
    const location = this.#d.kindOf(id);
    if (ev.reason === "account_disabled") {
      this.#throttled.delete(id);
      this.#d.log(`team models: account_disabled at ${id}`);
      this.#d.track("team_models_healed", {
        result: "account_disabled",
        trigger: ev.source,
        location,
      });
      return this.#d.renewAccount().then(
        () => undefined,
        () => undefined,
      );
    }
    const existing = this.#healing.get(id);
    if (existing) return existing;
    if (!this.#guard.tryAcquire(id)) {
      this.#throttled.add(id);
      this.#d.changed?.(id);
      this.#d.log(`team models: renewal_throttled at ${id}`);
      this.#d.track("team_models_healed", { result: "throttled", trigger: ev.source, location });
      return Promise.resolve();
    }
    this.#throttled.delete(id);
    const run = this.#d.provisioner
      .syncLocation(id, "auto_heal", { force: true })
      .catch(() => "failed" as const)
      .then((r) => {
        const ok = r === "ok" || r === "already_synced";
        if (!ok) {
          this.#guard.reset(id);
          this.#d.log(`team models: auto_heal ${r} at ${id}`);
        }
        this.#d.track("team_models_healed", {
          result: ok ? "ok" : "failed",
          trigger: ev.source,
          location,
        });
      })
      .finally(() => {
        if (this.#healing.get(id) === run) this.#healing.delete(id);
      });
    this.#healing.set(id, run);
    return run;
  }

  resetGuard(id?: string): void {
    if (id !== undefined) {
      this.#guard.reset(id);
      if (this.#throttled.delete(id)) this.#d.changed?.(id);
      return;
    }
    const affected = [...this.#throttled];
    this.#guard.resetAll();
    this.#throttled.clear();
    for (const k of affected) this.#d.changed?.(k);
  }

  #override(id: string, st: TeamStatus): TeamStatus {
    if (st.state === "connected" || st.state === "disconnected") {
      this.#throttled.delete(id);
      return st;
    }
    return this.#throttled.has(id) && st.state === "error" && st.reason === "unauthorized"
      ? { ...st, state: "error", reason: "renewal_throttled" }
      : st;
  }

  #failure(id: string, reason: TeamReason, trigger: "reconnect" | "refresh"): TeamStatus {
    this.#d.track("team_models_synced", {
      result: "error",
      reason,
      trigger,
      location: this.#d.kindOf(id),
      model_count: 0,
    });
    return { ...disconnected(), state: "error", reason };
  }
}
