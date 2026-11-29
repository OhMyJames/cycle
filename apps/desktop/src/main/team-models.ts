// The company's models on each environment (CYC-302, docs/protocol.md §10 "团队模型"). Signed in, main mints a personal
// Virtual Key at the company gateway for each environment (this computer, every remote daemon), checks it, and hands it
// to that daemon, one way: no call returns it. A key is minted under a label of its own per environment, and the
// older keys of the same label are revoked after; other labels are never touched. Signing out revokes the keys and has
// every connected daemon forget them.
//
// The key of a session is kept here in memory only, to revoke it at sign-out (the gateway takes only the key itself for
// that). After a restart the daemon revokes with the key it saved (`clear({ revoke: true })`).
import type { EventName, EventProps } from "@cycle/analytics/events";
import type { PortalClient } from "@cycle/model-gateway";
import { portalReasonOf } from "@cycle/model-gateway";
import { Unreachable } from "@cycle/oidc";
import type { TeamStatus } from "@cycle/protocol";

/** The part of the client of a location this uses. */
export type TeamClient = {
  teamStatus(): Promise<TeamStatus>;
  setTeamCredentials(credentials: {
    sub: string;
    tokenId: number;
    token: string;
    label: string;
    gatewayUrl: string;
  }): Promise<TeamStatus>;
  clearTeamCredentials(options?: { revoke?: boolean }): Promise<TeamStatus>;
  refreshTeamModels(): Promise<TeamStatus>;
};

export type TeamPortal = Pick<PortalClient, "mint" | "tokens" | "revoke" | "models">;

export type TeamAccount = {
  /** Who is signed in, or undefined. */
  sub(): string | undefined;
  accessToken(): Promise<string>;
};

export type TeamDeps = {
  account: TeamAccount;
  portal: TeamPortal;
  gatewayUrl: string;
  /** The locations that are connected now. */
  connected(): string[];
  clientOf(locationId: string): TeamClient | undefined;
  describe(locationId: string): { name: string; kind: "local" | "remote" };
  /** A stable part of the label for this computer (several computers may share a name). */
  localId: string;
  track(name: EventName, props: EventProps<EventName>): void;
  /** An environment's state changed without its daemon saying so (a failed sync): the page reads it again. */
  changed?(locationId: string): void;
  /** A line for the log: words only, never a token. */
  log(message: string): void;
};

export type TeamTrigger = "auto" | "reconnect" | "refresh";
type Reason = NonNullable<TeamStatus["reason"]>;

const MAX_LABEL = 100;

const cleanName = (name: string): string =>
  name
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "env";

/** `cycle@<name>#<id6>`: one per environment, and never the label of another tool (`shrimpdot-durable@…`). */
export const teamTokenLabel = (name: string, id: string): string => {
  const suffix = `#${id.replace(/[^A-Za-z0-9]/g, "").slice(0, 6) || "000000"}`;
  return `cycle@${cleanName(name)}`.slice(0, MAX_LABEL - suffix.length) + suffix;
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

/** An older daemon does not know the methods: that is "not connected", not a failure. */
const unsupported = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === -32601;

/** The SSO login could not give a token: the person has to sign in again. */
class SsoTokenError extends Error {
  readonly unreachable: boolean;
  constructor(message: string, unreachable = false) {
    super(message);
    this.unreachable = unreachable;
  }
}

/** Why a call failed, as a fixed word; the same mapping as the daemon's. */
export const reasonOf = (error: unknown): Reason =>
  error instanceof SsoTokenError
    ? error.unreachable
      ? "unreachable"
      : "unauthorized"
    : portalReasonOf(error);

export class TeamModelsManager {
  readonly #deps: TeamDeps;
  readonly #inflight = new Map<string, Promise<TeamStatus>>();
  /** What this run minted: the key can be revoked at sign-out. Memory only; never logged. */
  readonly #minted = new Map<string, { tokenId: number; token: string; sub: string }>();
  /** Why the last attempt at an environment failed, while the daemon has nothing to say about it. */
  readonly #failed = new Map<string, Reason>();
  readonly #triggers = new Map<string, TeamTrigger>();
  /** Bumped by every sign-out: a sync that began before it must not hand its key over. */
  #epoch = 0;
  /** A sign-out is clearing the environments: no sync starts meanwhile (its key would be handed over after the clear). */
  #signingOut = false;
  /** Who the environments were last brought to. */
  #lastSub: string | undefined;

  constructor(deps: TeamDeps) {
    this.#deps = deps;
  }

  labelOf(locationId: string): string {
    const { name, kind } = this.#deps.describe(locationId);
    return teamTokenLabel(name, kind === "local" ? this.#deps.localId : locationId);
  }

  /** A location is connected, or the person signed in: bring it to the state of the account. Never throws. */
  async sync(locationId: string, trigger: TeamTrigger = "auto"): Promise<TeamStatus> {
    if (this.#signingOut) return disconnected();
    const running = this.#inflight.get(locationId);
    // A reconnect joining an auto run waits for it, then runs on its own: that run may end on "connected".
    if (running !== undefined && !(trigger !== "auto" && this.#triggers.get(locationId) === "auto"))
      return running;
    const epoch = this.#epoch;
    const run = (running === undefined ? Promise.resolve() : running.catch(() => undefined))
      .then(() => this.#sync(locationId, trigger, epoch))
      .catch((error: unknown) => {
        this.#deps.log(`team models: ${reasonOf(error)} at ${locationId}`);
        return this.#failure(locationId, reasonOf(error), trigger);
      })
      .finally(() => {
        if (this.#inflight.get(locationId) === run) {
          this.#inflight.delete(locationId);
          this.#triggers.delete(locationId);
        }
      });
    this.#inflight.set(locationId, run);
    this.#triggers.set(locationId, trigger);
    return run;
  }

  async syncAll(trigger: TeamTrigger = "auto"): Promise<void> {
    await Promise.all(this.#deps.connected().map((id) => this.sync(id, trigger)));
  }

  /** The account changed: a sign-in as someone new (first, or a switch) brings every connected environment to it. */
  onAccount(sub: string | undefined): void {
    const previous = this.#lastSub;
    this.#lastSub = sub;
    if (sub !== undefined && sub !== previous) void this.syncAll("auto");
  }

  /** The state of an environment for the page: no key in it. */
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
    const failed = this.#failed.get(locationId);
    if (failed !== undefined && status.state !== "connected" && status.state !== "connecting")
      return { ...status, state: "error", reason: failed };
    return status;
  }

  /** Reads the catalog again with the key the daemon holds. */
  async refresh(locationId: string): Promise<TeamStatus> {
    const client = this.#deps.clientOf(locationId);
    if (client === undefined) return disconnected();
    try {
      const status = await client.refreshTeamModels();
      this.#noteSynced(locationId, status, "refresh");
      return status;
    } catch (error) {
      if (unsupported(error)) return disconnected();
      return this.#failure(locationId, reasonOf(error), "refresh");
    }
  }

  /** Mints a new key and hands it over, whatever the daemon holds. */
  reconnect(locationId: string): Promise<TeamStatus> {
    return this.sync(locationId, "reconnect");
  }

  /**
   * Before the login ends (sign-out, or a sign-in as someone else): every connected environment's key is revoked and
   * deleted. A failure is logged and never stops the sign-out.
   */
  async signOut(info: { switched?: boolean } = {}): Promise<void> {
    const trigger = info.switched === true ? "account_switched" : "sign_out";
    this.#signingOut = true;
    this.#epoch++;
    try {
      await this.#signOut(trigger);
    } finally {
      this.#signingOut = false;
    }
  }

  async #signOut(trigger: "sign_out" | "account_switched"): Promise<void> {
    // A sync under way would hand a key over after the clear: let it end (it sees the epoch and revokes its key).
    await Promise.all([...this.#inflight.values()].map((run) => run.catch(() => undefined)));
    await Promise.all(
      this.#deps.connected().map(async (id) => {
        try {
          await this.#clear(id, trigger);
        } catch {
          this.#deps.log(`team models: could not clear ${id}`);
        }
      }),
    );
    this.#minted.clear();
    this.#failed.clear();
  }

  // ---- inside ----

  async #sync(locationId: string, trigger: TeamTrigger, epoch: number): Promise<TeamStatus> {
    const client = this.#deps.clientOf(locationId);
    if (client === undefined) return disconnected();
    let status: TeamStatus;
    try {
      status = await client.teamStatus();
    } catch (error) {
      if (unsupported(error)) return disconnected();
      throw error;
    }
    const sub = this.#deps.account.sub();
    if (sub === undefined) {
      // Not signed in: what the daemon still holds is another time's.
      if (status.sub !== null) return this.#clear(locationId, "mismatch");
      return status;
    }
    if (status.sub !== null && status.sub !== sub) {
      status = await this.#clear(locationId, "mismatch");
    }
    // "connecting" with our sub: the daemon is reading the catalog with the key it saved; no new key for that.
    if (
      trigger === "auto" &&
      (status.state === "connected" || status.state === "connecting") &&
      status.sub === sub
    )
      return status;

    this.#failed.delete(locationId);
    const { portal, gatewayUrl } = this.#deps;
    const label = this.labelOf(locationId);
    let ssoToken: string;
    try {
      ssoToken = await this.#deps.account.accessToken();
    } catch (error) {
      throw new SsoTokenError("no SSO token", error instanceof Unreachable);
    }
    const { id, token } = await portal.mint(ssoToken, label);
    try {
      // A key that cannot list the models is not handed over.
      await portal.models(token);
    } catch (error) {
      await portal.revoke(token, id).catch(() => undefined);
      throw error;
    }
    if (epoch !== this.#epoch || this.#deps.account.sub() !== sub) {
      // Signed out meanwhile: the key goes nowhere.
      await portal.revoke(token, id).catch(() => undefined);
      return disconnected();
    }
    let set: TeamStatus;
    try {
      set = await client.setTeamCredentials({ sub, tokenId: id, token, label, gatewayUrl });
    } catch (error) {
      // The daemon may not have it: the key must not stay live where nothing records it.
      await portal.revoke(token, id).catch(() => undefined);
      throw error;
    }
    this.#minted.set(locationId, { tokenId: id, token, sub });
    this.#noteSynced(locationId, set, trigger);
    await this.#retireOld(token, id, label);
    return set;
  }

  /** Revokes this person's older keys with the same label (never another label's). */
  async #retireOld(token: string, newId: number, label: string): Promise<void> {
    try {
      const all = await this.#deps.portal.tokens(token);
      for (const entry of all) {
        if (entry.label !== label || entry.id === newId || entry.revokedAt) continue;
        try {
          await this.#deps.portal.revoke(token, entry.id);
        } catch {
          this.#deps.log("team models: an older key could not be revoked");
        }
      }
    } catch {
      this.#deps.log("team models: the older keys could not be listed");
    }
  }

  async #clear(
    locationId: string,
    trigger: "sign_out" | "account_switched" | "mismatch",
  ): Promise<TeamStatus> {
    const client = this.#deps.clientOf(locationId);
    if (client === undefined) return disconnected();
    let before: TeamStatus;
    try {
      before = await client.teamStatus();
    } catch (error) {
      if (unsupported(error)) return disconnected();
      throw error;
    }
    this.#failed.delete(locationId);
    const minted = this.#minted.get(locationId);
    this.#minted.delete(locationId);
    if (before.sub === null && minted === undefined) return before;
    let revoke: "ok" | "failed" | "skipped" = "skipped";
    let cleared: TeamStatus;
    if (minted !== undefined && minted.tokenId === before.tokenId) {
      try {
        await this.#deps.portal.revoke(minted.token, minted.tokenId);
        revoke = "ok";
      } catch {
        revoke = "failed";
        this.#deps.log("team models: the key could not be revoked");
      }
      cleared = await client.clearTeamCredentials();
    } else {
      // After a restart: the daemon revokes with the key it kept, as far as it can; it does not say whether it did.
      if (minted !== undefined) {
        try {
          await this.#deps.portal.revoke(minted.token, minted.tokenId);
        } catch {
          this.#deps.log("team models: the key could not be revoked");
        }
      }
      cleared = await client.clearTeamCredentials({ revoke: true });
    }
    this.#deps.track("team_models_cleared", { trigger, revoke_result: revoke });
    this.#deps.changed?.(locationId);
    return cleared;
  }

  #failure(locationId: string, reason: Reason, trigger: TeamTrigger = "auto"): TeamStatus {
    this.#failed.set(locationId, reason);
    this.#deps.changed?.(locationId);
    this.#deps.track("team_models_synced", {
      result: "error",
      reason,
      trigger,
      location: this.#deps.describe(locationId).kind,
      model_count: 0,
    });
    return { ...disconnected(), state: "error", reason };
  }

  #noteSynced(locationId: string, status: TeamStatus, trigger: TeamTrigger): void {
    const ok = status.state === "connected";
    if (ok) this.#failed.delete(locationId);
    this.#deps.track("team_models_synced", {
      result: ok ? "ok" : "error",
      reason: ok ? "none" : (status.reason ?? "other"),
      trigger,
      location: this.#deps.describe(locationId).kind,
      model_count: status.models.length,
    });
  }
}
