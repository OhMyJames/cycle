// Team models orchestration in the desktop main process (CYC-586, docs/protocol.md §10 / §18).
// Credentials live in each daemon's `gateway.json` and are provisioned by `GatewayProvisioner` (`cyc_gw_` minted at
// `cloud/gateway`). This module owns:
// - Reading team model status, manual refresh (`?refresh=1`), and manual reconnect (force re-mint + refresh);
// - Handling `_cycle/gateway_auth_needed` from daemons: single-shot 401 auto-heal protected by a 10-minute
//   `RenewalGuard`, and immediate `account.renewNow()` melt-down on `403 account_disabled` without minting.
import type { GatewayAuthNeeded, TeamReason, TeamStatus } from "@cycle/protocol";
import type { GatewayResult, GatewayTrigger } from "./gateway-provisioner.ts";
import type { Tracker } from "./runtime.ts";

/** Minimum interval between automatic 401 credential renewals for the same environment. */
export const RENEWAL_GUARD_WINDOW_MS = 10 * 60_000;

/**
 * Per-location anti-loop guard: allows at most one automatic 401 credential renewal per location within `windowMs`
 * (default 10 minutes), preventing infinite mint-and-revoke loops if a newly minted token is immediately revoked.
 */
export class RenewalGuard {
  readonly #now: () => number;
  readonly #windowMs: number;
  readonly #last = new Map<string, number>();

  constructor(now: () => number = Date.now, windowMs: number = RENEWAL_GUARD_WINDOW_MS) {
    this.#now = now;
    this.#windowMs = windowMs;
  }

  /** Returns true and records the timestamp if renewal is allowed; false if already renewed inside the window. */
  tryAcquire(locationId: string): boolean {
    const current = this.#now();
    const previous = this.#last.get(locationId);
    if (previous !== undefined && current - previous < this.#windowMs) return false;
    this.#last.set(locationId, current);
    return true;
  }

  /** Clears the guard for one location (manual reconnect). */
  reset(locationId: string): void {
    this.#last.delete(locationId);
  }

  /** Clears the guard for every location (sign-out, account switch, or manual gateway sync). */
  resetAll(): void {
    this.#last.clear();
  }
}

/** The part of a connected location's `CycleClient` used for team models. */
export type TeamClient = {
  teamStatus(): Promise<TeamStatus>;
  refreshTeamModels(options?: { force?: boolean }): Promise<TeamStatus>;
};

/** The part of `GatewayProvisioner` used to force-mint a fresh `cyc_gw_` credential for one location. */
export type TeamProvisioner = {
  syncLocation(
    locationId: string,
    trigger: GatewayTrigger,
    options: { force: boolean },
  ): Promise<GatewayResult>;
};

export type TeamDeps = {
  provisioner: TeamProvisioner;
  /** Re-checks the signed-in account when the gateway reports `account_disabled` (`account.renewNow()`). */
  renewAccount: () => Promise<unknown>;
  clientOf(locationId: string): TeamClient | undefined;
  kindOf(locationId: string): "local" | "remote";
  track: Tracker;
  /** An environment's team state changed in main (e.g. `renewal_throttled`): the page reads it again. */
  changed?: (locationId: string) => void;
  /** A line for the log: fixed words only, never a token. */
  log: (message: string) => void;
  /** Clock for `RenewalGuard`; defaults to `Date.now`. */
  now?: () => number;
  /** Cooldown window for `RenewalGuard`; defaults to 10 minutes. */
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

/** An older daemon does not know the methods: quietly treated as not connected. */
const unsupported = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === -32601;

/** Classifies RPC transport failures (timeout / disconnect) as `unreachable` rather than `other`. */
const rpcErrorReason = (error: unknown): TeamReason => {
  if (typeof error === "object" && error !== null) {
    const { name, code } = error as { name?: unknown; code?: unknown };
    if (name === "Timeout" || name === "TimeoutError" || name === "AbortError")
      return "unreachable";
    if (
      code === "ETIMEDOUT" ||
      code === "ECONNREFUSED" ||
      code === "ECONNRESET" ||
      code === "EPIPE" ||
      code === "ENOTCONN"
    ) {
      return "unreachable";
    }
    if (typeof code === "number") return "other";
  }
  const message = error instanceof Error ? error.message : String(error);
  return /timed?\s*out|timeout|not connected|disconnect|connection.*(closed|lost|reset|drop|ended)|channel.*closed|stream.*closed|eof|broken pipe/i.test(
    message,
  )
    ? "unreachable"
    : "other";
};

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
  /** Environments whose automatic 401 self-heal was paused by `RenewalGuard` until manual reconnect. */
  readonly #throttled = new Set<string>();
  /** Local failure reason recorded when manual reconnect failed before reaching the daemon. */
  readonly #failed = new Map<string, TeamReason>();
  /** In-flight 401 auto-heal per location so overlapping notifications coalesce into one mint. */
  readonly #healing = new Map<string, Promise<void>>();

  constructor(deps: TeamDeps) {
    this.#deps = deps;
    this.#guard = new RenewalGuard(deps.now, deps.renewalWindowMs);
  }

  /** The state of an environment for the page: never contains any token. */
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

  /**
   * Called after a location connects and its `gateway.json` was already synced for this account: if the daemon hit
   * `unauthorized` or `account_disabled` while no desktop was attached, trigger the guarded auth handler now.
   */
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

  /** Re-reads the catalog from `cloud/gateway` (bypassing its 60s cache) with the daemon's saved credential. */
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
      return this.#failure(locationId, rpcErrorReason(error), "refresh");
    }
  }

  /** Clears the anti-loop guard, forces a fresh `cyc_gw_` token for the location, and refreshes its catalog. */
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
      return this.#failure(locationId, rpcErrorReason(error), "reconnect");
    }
  }

  /** Handles `_cycle/gateway_auth_needed` from a daemon: auto-heals 401 under `RenewalGuard`, or renews account on 403. */
  onAuthNeeded(locationId: string, event: GatewayAuthNeeded): Promise<void> {
    const location = this.#deps.kindOf(locationId);
    if (event.reason === "account_disabled") {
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
    this.#failed.delete(locationId);
    const run = this.#deps.provisioner
      .syncLocation(locationId, "auto_heal", { force: true })
      .catch(() => "failed" as const)
      .then((result) => {
        const ok = result === "ok" || result === "already_synced";
        if (!ok) this.#deps.log(`team models: auto_heal ${result} at ${locationId}`);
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

  /** Clears `RenewalGuard` and local overrides (on manual reconnect, sign-out, account switch, or manual gateway sync). */
  resetGuard(locationId?: string): void {
    if (locationId !== undefined) {
      this.#guard.reset(locationId);
      const wasThrottled = this.#throttled.delete(locationId);
      const wasFailed = this.#failed.delete(locationId);
      if (wasThrottled || wasFailed) this.#deps.changed?.(locationId);
      return;
    }
    const affected = new Set([...this.#throttled, ...this.#failed.keys()]);
    this.#guard.resetAll();
    this.#throttled.clear();
    this.#failed.clear();
    for (const id of affected) this.#deps.changed?.(id);
  }

  // ---- inside ----

  #applyOverrides(locationId: string, status: TeamStatus): TeamStatus {
    if (status.state === "connected") {
      this.#throttled.delete(locationId);
      this.#failed.delete(locationId);
      return status;
    }
    if (this.#throttled.has(locationId)) {
      return { ...status, state: "error", reason: "renewal_throttled" };
    }
    const failed = this.#failed.get(locationId);
    if (failed !== undefined && status.state !== "connecting") {
      return { ...status, state: "error", reason: failed };
    }
    return status;
  }

  #failure(locationId: string, reason: TeamReason, trigger: "reconnect" | "refresh"): TeamStatus {
    this.#failed.set(locationId, reason);
    this.#deps.changed?.(locationId);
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
    if (ok) this.#failed.delete(locationId);
    this.#deps.track("team_models_synced", {
      result: ok ? "ok" : "error",
      reason: ok ? "none" : (status.reason ?? "other"),
      trigger,
      location: this.#deps.kindOf(locationId),
      model_count: status.models.length,
    });
  }
}
