import type { GatewayAuthNeeded, TeamReason, TeamStatus } from "@cycle/protocol";
import type { GatewayResult, GatewayTrigger } from "./gateway-provisioner.ts";
import type { Tracker } from "./runtime.ts";

export const RENEWAL_GUARD_WINDOW_MS = 10 * 60_000;

export class RenewalGuard {
  readonly #now: () => number;
  readonly #windowMs: number;
  readonly #last = new Map<string, number>();

  constructor(now: () => number = Date.now, windowMs: number = RENEWAL_GUARD_WINDOW_MS) {
    this.#now = now;
    this.#windowMs = windowMs;
  }

  tryAcquire(locationId: string): boolean {
    const current = this.#now();
    const previous = this.#last.get(locationId);
    if (previous !== undefined && current - previous < this.#windowMs) return false;
    this.#last.set(locationId, current);
    return true;
  }

  reset(locationId: string): void {
    this.#last.delete(locationId);
  }

  resetAll(): void {
    this.#last.clear();
  }
}

export type TeamClient = {
  teamStatus(): Promise<TeamStatus>;
  refreshTeamModels(options?: { force?: boolean }): Promise<TeamStatus>;
};

export type TeamProvisioner = {
  syncLocation(
    locationId: string,
    trigger: GatewayTrigger,
    options: { force: boolean },
  ): Promise<GatewayResult>;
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

const unsupported = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === -32601;

const reasonFromGateway = (
  result: Exclude<GatewayResult, "ok" | "already_synced" | "signed_out" | "unsupported">,
): TeamReason => {
  switch (result) {
    case "offline":
      return "unreachable";
    case "unauthorized":
      return "unauthorized";
    case "failed":
      return "gateway_error";
  }
};

export class TeamModelsManager {
  readonly #deps: TeamDeps;
  readonly #guard: RenewalGuard;
  readonly #throttled = new Set<string>();
  readonly #healing = new Map<string, Promise<void>>();

  constructor(deps: TeamDeps) {
    this.#deps = deps;
    this.#guard = new RenewalGuard(deps.now, deps.renewalWindowMs);
  }

  async status(locationId: string): Promise<TeamStatus> {
    const client = this.#deps.clientOf(locationId);
    if (client === undefined) return disconnected();
    let status: TeamStatus;
    try {
      status = await client.teamStatus();
    } catch (error) {
      if (!unsupported(error)) this.#deps.log(`team models: status failed at ${locationId}`);
      return disconnected();
    }
    return this.#applyOverrides(locationId, status);
  }

  async onConnected(locationId: string): Promise<void> {
    const client = this.#deps.clientOf(locationId);
    if (client === undefined) return;
    let status: TeamStatus;
    try {
      status = await client.teamStatus();
    } catch {
      return;
    }
    if (
      status.state === "error" &&
      (status.reason === "unauthorized" || status.reason === "account_disabled")
    ) {
      await this.onAuthNeeded(locationId, { reason: status.reason, source: "refresh" });
    }
  }

  async refresh(locationId: string): Promise<TeamStatus> {
    const client = this.#deps.clientOf(locationId);
    if (client === undefined) return disconnected();
    try {
      const status = await client.refreshTeamModels({ force: true });
      const effective = this.#applyOverrides(locationId, status);
      this.#noteSynced(locationId, effective, "refresh");
      return effective;
    } catch (error) {
      if (unsupported(error)) return disconnected();
      this.#deps.log(`team models: refresh failed at ${locationId}`);
      return this.#failure(locationId, "other", "refresh");
    }
  }

  async reconnect(locationId: string): Promise<TeamStatus> {
    this.resetGuard(locationId);
    const client = this.#deps.clientOf(locationId);
    if (client === undefined) return disconnected();
    const synced = await this.#deps.provisioner
      .syncLocation(locationId, "manual", { force: true })
      .catch(() => "failed" as const);
    if (synced === "unsupported" || synced === "signed_out") return disconnected();
    if (synced !== "ok" && synced !== "already_synced") {
      const reason = reasonFromGateway(synced);
      this.#deps.log(`team models: reconnect ${reason} at ${locationId}`);
      return this.#failure(locationId, reason, "reconnect");
    }
    try {
      const status = await client.refreshTeamModels({ force: true });
      const effective = this.#applyOverrides(locationId, status);
      this.#noteSynced(locationId, effective, "reconnect");
      return effective;
    } catch (error) {
      if (unsupported(error)) return disconnected();
      this.#deps.log(`team models: reconnect refresh failed at ${locationId}`);
      return this.#failure(locationId, "other", "reconnect");
    }
  }

  onAuthNeeded(locationId: string, event: GatewayAuthNeeded): Promise<void> {
    const location = this.#deps.kindOf(locationId);
    if (event.reason === "account_disabled") {
      this.#throttled.delete(locationId);
      this.#deps.log(`team models: account_disabled at ${locationId}`);
      this.#deps.track("team_models_healed", {
        result: "account_disabled",
        trigger: event.source,
        location,
      });
      return this.#deps.renewAccount().then(
        () => undefined,
        () => undefined,
      );
    }

    const existing = this.#healing.get(locationId);
    if (existing !== undefined) return existing;

    if (!this.#guard.tryAcquire(locationId)) {
      this.#throttled.add(locationId);
      this.#deps.changed?.(locationId);
      this.#deps.log(`team models: renewal_throttled at ${locationId}`);
      this.#deps.track("team_models_healed", {
        result: "throttled",
        trigger: event.source,
        location,
      });
      return Promise.resolve();
    }

    this.#throttled.delete(locationId);
    const run = this.#deps.provisioner
      .syncLocation(locationId, "auto_heal", { force: true })
      .catch(() => "failed" as const)
      .then((result) => {
        const ok = result === "ok" || result === "already_synced";
        if (!ok) {
          this.#guard.reset(locationId);
          this.#deps.log(`team models: auto_heal ${result} at ${locationId}`);
        }
        this.#deps.track("team_models_healed", {
          result: ok ? "ok" : "failed",
          trigger: event.source,
          location,
        });
      })
      .finally(() => {
        if (this.#healing.get(locationId) === run) this.#healing.delete(locationId);
      });
    this.#healing.set(locationId, run);
    return run;
  }

  resetGuard(locationId?: string): void {
    if (locationId !== undefined) {
      this.#guard.reset(locationId);
      if (this.#throttled.delete(locationId)) this.#deps.changed?.(locationId);
      return;
    }
    const affected = [...this.#throttled];
    this.#guard.resetAll();
    this.#throttled.clear();
    for (const id of affected) this.#deps.changed?.(id);
  }

  #applyOverrides(locationId: string, status: TeamStatus): TeamStatus {
    if (status.state === "connected" || status.state === "disconnected") {
      this.#throttled.delete(locationId);
      return status;
    }
    if (
      this.#throttled.has(locationId) &&
      status.state === "error" &&
      status.reason === "unauthorized"
    ) {
      return { ...status, state: "error", reason: "renewal_throttled" };
    }
    return status;
  }

  #failure(locationId: string, reason: TeamReason, trigger: "reconnect" | "refresh"): TeamStatus {
    this.#deps.track("team_models_synced", {
      result: "error",
      reason,
      trigger,
      location: this.#deps.kindOf(locationId),
      model_count: 0,
    });
    return { ...disconnected(), state: "error", reason };
  }

  #noteSynced(locationId: string, status: TeamStatus, trigger: "reconnect" | "refresh"): void {
    const ok = status.state === "connected";
    this.#deps.track("team_models_synced", {
      result: ok ? "ok" : "error",
      reason: ok ? "none" : (status.reason ?? "other"),
      trigger,
      location: this.#deps.kindOf(locationId),
      model_count: status.models.length,
    });
  }
}
