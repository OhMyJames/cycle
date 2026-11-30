// Brings the cloud gateway's credential to every connected daemon, and takes it back when the login ends
// (.agents/notes/2026-11-29-desktop-login-via-cloud-gateway.md, docs/protocol.md §18). Main's only: the account's own
// tokens stay here; a daemon is given one token minted for its own machine (`cyc_gw_...`, label per environment), which
// the server replaces by label whenever it is minted again.
//
// Nothing here throws at a caller: how a location stands is in its state (`synced`, `offline`, `error`, `unsupported`),
// and the page is told only the summary of those, never a token, address, name or label.

import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { SignInRequired, Unreachable } from "@cycle/oidc";
import type { GatewaySyncStatus } from "@cycle/ui/api";
import type { Account } from "./account.ts";
import type { ConnectedLocation, Tracker } from "./runtime.ts";

export type GatewayTrigger = "connect" | "sign_in" | "manual" | "auto_heal";
export type GatewayResult =
  | "ok"
  | "already_synced"
  | "signed_out"
  | "offline"
  | "unauthorized"
  | "unsupported"
  | "failed";
export type GatewayClearReason = "sign_out" | "account_switch";

type LocationState = "synced" | "syncing" | "offline" | "error" | "unsupported";

export type GatewayProvisionerDeps = {
  /** The gateway's address (the account's issuer). */
  baseUrl: () => string;
  /** Obtains an access token scoped to `expectedIssuer` (bound to `account.tokenFor` in main). */
  tokenFor: (expectedIssuer: string) => Promise<string>;
  /** Who is signed in; undefined when nobody is. */
  accountIdentity: () => { sub: string; email?: string } | undefined;
  /** Whether the account is reaching the provider (not in its offline grace). */
  isOnline: () => boolean;
  /** The provider's server said the login is not valid: asks the account to look (`account.renewNow()`). */
  onUnauthorized?: () => void;
  locations: () => ConnectedLocation[];
  /** Stable per-install identifier so two local installs for the same user do not share one label. */
  localId?: string;
  fetch?: typeof fetch;
  onChange?: (summary: GatewaySyncStatus | undefined) => void;
  track?: Tracker;
  log?: (message: string) => void;
  /** Per request to the gateway and to a daemon. Default ten seconds. */
  timeoutMs?: number;
  /** For each location's clearing at a sign-out, so a slow ssh cannot hold it back. Default three seconds. */
  clearTimeoutMs?: number;
};

const LEGACY_LOCAL_LABEL = "cycle@local";

/** Stable per-install id for the local daemon's gateway token label so two Macs never share `cycle@local`. */
export const readOrCreateLocalId = async (userData: string): Promise<string> => {
  const path = join(userData, "install-id");
  try {
    const existing = (await readFile(path, "utf8")).trim();
    if (/^[a-zA-Z0-9]{8,}$/.test(existing)) return existing;
  } catch {
    // Missing or unreadable; create one below.
  }
  const generated = randomBytes(8).toString("hex");
  try {
    await writeFile(path, `${generated}\n`, { flag: "wx", mode: 0o600 });
    return generated;
  } catch {
    try {
      const raced = (await readFile(path, "utf8")).trim();
      if (/^[a-zA-Z0-9]{8,}$/.test(raced)) return raced;
    } catch {
      // Fall back to a deterministic host+path digest if userData is not writable.
    }
    return createHash("sha256").update(`${hostname()}:${userData}`).digest("hex");
  }
};

/** The environment's label: stable, unique per location (and per install for local), and what the server replaces an older token by. */
export const labelOf = (
  location: {
    id: string;
    kind: "local" | "remote";
    name: string;
  },
  localId?: string,
): string => {
  if (location.kind === "local") {
    const trimmed = localId?.trim();
    if (!trimmed) return LEGACY_LOCAL_LABEL;
    const suffix = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
    return `${LEGACY_LOCAL_LABEL}#${suffix}`;
  }
  const name =
    location.name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "remote";
  const suffix = location.id.replace(/[^a-zA-Z0-9]/g, "").slice(-6) || "0";
  return `cycle@${name}#${suffix}`;
};

const trimSlash = (url: string) => url.replace(/\/+$/, "");
const isUnsupported = (error: unknown) => (error as { code?: unknown } | null)?.code === -32601;
const kindOf = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

class Timeout extends Error {
  override name = "Timeout";
}
const within = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Timeout("timed out")), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

/** What minting said, as a word: the token is only ever in `minted`. */
type Minted =
  | { kind: "minted"; id: number; token: string }
  | { kind: "unauthorized" | "offline" | "failed" };

export class GatewayProvisioner {
  readonly #deps: GatewayProvisionerDeps;
  readonly #fetch: typeof fetch;
  readonly #states = new Map<string, LocationState>();
  /** What the server holds of this session's minting, to revoke at a sign-out. */
  readonly #minted = new Map<string, { tokenId: number; kind: "local" | "remote" }>();
  readonly #inFlight = new Map<string, Promise<GatewayResult>>();
  /** `${baseUrl}\0${sub}` keys whose migrated bare `cycle@local` token still needs server-side revocation. */
  readonly #pendingLegacyCleanup = new Set<string>();

  constructor(deps: GatewayProvisionerDeps) {
    this.#deps = deps;
    this.#fetch = deps.fetch ?? fetch;
  }

  /** How the credential stands in the connected locations; undefined when there is nothing to say. */
  summary(): GatewaySyncStatus | undefined {
    if (this.#deps.accountIdentity() === undefined) return undefined;
    const states = this.#deps
      .locations()
      .map((location) => this.#states.get(location.id))
      .filter((state): state is LocationState => state !== undefined && state !== "unsupported");
    const total = states.length;
    if (total === 0) return undefined;
    const synced = states.filter((s) => s === "synced").length;
    const has = (state: LocationState) => states.includes(state);
    const out = (state: GatewaySyncStatus["state"]): GatewaySyncStatus => ({
      state,
      syncedLocations: synced,
      totalLocations: total,
    });
    if (has("syncing")) return out("syncing");
    if (synced === total) return out("synced");
    if (states.every((s) => s === "offline")) return out("offline");
    if (has("error") && synced === 0) return out("error");
    return out("partial");
  }

  /** A location came up: brought up to date unless it already holds this account's credential. */
  connected(location: ConnectedLocation): Promise<GatewayResult> {
    return this.#sync(location, "connect", false);
  }

  /** Brings one connected location up to date (`force`: mint again even if already synced). */
  syncLocation(
    locationId: string,
    trigger: GatewayTrigger,
    options: { force: boolean },
  ): Promise<GatewayResult> {
    const location = this.#deps.locations().find((l) => l.id === locationId);
    if (location === undefined) return Promise.resolve("failed");
    return this.#sync(location, trigger, options.force);
  }

  /** Every connected location, now. `force`: mint again even where the daemon already holds this account's. */
  async syncAll(trigger: GatewayTrigger, options: { force: boolean }): Promise<void> {
    await Promise.all(
      this.#deps.locations().map((location) => this.#sync(location, trigger, options.force)),
    );
  }

  /** The person retries: where it is not synced, one more time. */
  async retry(): Promise<void> {
    const locations = this.#deps.locations();
    const todo = locations.filter((location) => this.#states.get(location.id) !== "synced");
    await Promise.all(
      (todo.length > 0 ? todo : locations).map((location) =>
        this.#sync(location, "manual", todo.length === 0),
      ),
    );
  }

  /**
   * The login ends: every connected daemon forgets the credential, and what this session minted is revoked at the
   * server. Each location has its own short time; a failure is only a word in the report.
   */
  async clearAll(reason: GatewayClearReason): Promise<void> {
    const baseUrl = trimSlash(this.#deps.baseUrl());
    const locations = this.#deps.locations();
    const ids = new Set([...locations.map((l) => l.id), ...this.#minted.keys()]);
    let access: string | undefined;
    if (this.#minted.size > 0) {
      try {
        access = await within(this.#deps.tokenFor(baseUrl), this.#clearMs());
      } catch (error) {
        this.#log(`no access token to revoke with (${kindOf(error)})`);
      }
    }
    await Promise.all(
      [...ids].map(async (id) => {
        const location = locations.find((l) => l.id === id);
        const record = this.#minted.get(id);
        const kind = location?.kind ?? record?.kind ?? "remote";
        const pending = this.#inFlight.get(id);
        if (pending !== undefined) await within(pending, this.#clearMs()).catch(() => undefined);
        const [daemonCleared, serverRevoked] = await Promise.all([
          location === undefined ? false : this.#clearDaemon(location),
          record === undefined || access === undefined
            ? false
            : this.#revoke(baseUrl, access, record.tokenId),
        ]);
        this.#deps.track?.("gateway_credential_cleared", {
          location: kind,
          reason,
          daemon_cleared: daemonCleared,
          server_revoked: serverRevoked,
        });
      }),
    );
    this.#states.clear();
    this.#minted.clear();
    this.#changed();
  }

  // ---- inside ----

  #sync(
    location: ConnectedLocation,
    trigger: GatewayTrigger,
    force: boolean,
  ): Promise<GatewayResult> {
    const running = this.#inFlight.get(location.id);
    // One at a time per location; a sync that is not forced adds nothing to the one that is under way.
    if (running !== undefined && !force) return running;
    const run = (running ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.#syncOnce(location, trigger, force))
      .finally(() => {
        if (this.#inFlight.get(location.id) === run) this.#inFlight.delete(location.id);
      });
    this.#inFlight.set(location.id, run);
    return run;
  }

  async #syncOnce(
    location: ConnectedLocation,
    trigger: GatewayTrigger,
    force: boolean,
  ): Promise<GatewayResult> {
    const identity = this.#deps.accountIdentity();
    if (identity === undefined) {
      if (trigger === "connect") await this.#clearStaleWhileSignedOut(location);
      return "signed_out";
    }
    this.#states.set(location.id, "syncing");
    this.#changed();
    const result = await this.#provision(location, identity.sub, force).catch((error) => {
      this.#log(`syncing a location failed (${kindOf(error)})`);
      return "failed" as const;
    });
    this.#states.set(
      location.id,
      result === "ok" || result === "already_synced"
        ? "synced"
        : result === "offline"
          ? "offline"
          : result === "unsupported"
            ? "unsupported"
            : "error",
    );
    this.#changed();
    this.#deps.track?.("gateway_credential_synced", { location: location.kind, trigger, result });
    if (result === "unauthorized") this.#deps.onUnauthorized?.();
    return result;
  }

  async #provision(
    location: ConnectedLocation,
    sub: string,
    force: boolean,
  ): Promise<Exclude<GatewayResult, "signed_out">> {
    const baseUrl = trimSlash(this.#deps.baseUrl());
    const ms = this.#deps.timeoutMs ?? 10_000;
    const label = labelOf(location, this.#deps.localId);
    const legacyKey = `${baseUrl}\0${sub}`;
    const checkLegacyLocal = location.kind === "local" && label !== LEGACY_LOCAL_LABEL;
    if (!force || checkLegacyLocal) {
      try {
        const status = await within(location.client.gatewayStatus(), ms);
        if (status.configured && status.baseUrl === baseUrl && status.userId === sub) {
          // Only migrate local daemons still holding the legacy bare `cycle@local` label; remote daemons may be
          // shared across desktops with different location ids and must not be re-minted on reconnect.
          const isLegacyLocal = checkLegacyLocal && status.label === LEGACY_LOCAL_LABEL;
          if (isLegacyLocal) this.#pendingLegacyCleanup.add(legacyKey);
          if (!force && !isLegacyLocal) {
            if (
              checkLegacyLocal &&
              this.#pendingLegacyCleanup.has(legacyKey) &&
              this.#deps.isOnline()
            ) {
              const access = await within(this.#deps.tokenFor(baseUrl), ms).catch(() => undefined);
              if (access !== undefined) {
                const cleaned = await this.#revokeLegacyLabel(
                  baseUrl,
                  access,
                  LEGACY_LOCAL_LABEL,
                  ms,
                );
                if (cleaned) this.#pendingLegacyCleanup.delete(legacyKey);
              }
            }
            return "already_synced";
          }
        }
      } catch (error) {
        if (isUnsupported(error)) return "unsupported";
        if (!force) throw error;
        this.#log(`probing legacy gateway label failed (${kindOf(error)}); continuing forced sync`);
      }
    }
    if (!this.#deps.isOnline()) return "offline";
    let access: string;
    try {
      access = await within(this.#deps.tokenFor(baseUrl), ms);
    } catch (error) {
      if (error instanceof SignInRequired) return "unauthorized";
      if (error instanceof Unreachable || error instanceof Timeout) return "offline";
      this.#log(`obtaining a gateway access token failed (${kindOf(error)})`);
      return "failed";
    }
    const minted = await this.#mint(baseUrl, access, label, ms);
    if (minted.kind !== "minted") return minted.kind;
    const identity = this.#deps.accountIdentity();
    try {
      // The login may have ended while the token was being minted: it is not given to a daemon then.
      if (identity?.sub !== sub) throw new Error("the login changed");
      await within(
        location.client.gatewaySet({
          baseUrl,
          token: minted.token,
          userId: sub,
          ...(identity.email !== undefined ? { email: identity.email } : {}),
          label,
        }),
        ms,
      );
    } catch (error) {
      await this.#revoke(baseUrl, access, minted.id);
      if (isUnsupported(error)) return "unsupported";
      throw error;
    }
    this.#minted.set(location.id, { tokenId: minted.id, kind: location.kind });
    if (checkLegacyLocal && this.#pendingLegacyCleanup.has(legacyKey)) {
      const cleaned = await this.#revokeLegacyLabel(baseUrl, access, LEGACY_LOCAL_LABEL, ms);
      if (cleaned) this.#pendingLegacyCleanup.delete(legacyKey);
    }
    return "ok";
  }

  async #mint(baseUrl: string, access: string, label: string, ms: number): Promise<Minted> {
    try {
      const response = await this.#fetch(`${baseUrl}/v1/tokens`, {
        method: "POST",
        headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
        body: JSON.stringify({ label, scopes: [] }),
        signal: AbortSignal.timeout(ms),
      });
      if (response.status === 401) return { kind: "unauthorized" };
      if (!response.ok) return { kind: "failed" };
      const body = (await response.json()) as { id?: unknown; token?: unknown };
      if (typeof body.id !== "number" || typeof body.token !== "string") return { kind: "failed" };
      return { kind: "minted", id: body.id, token: body.token };
    } catch (error) {
      this.#log(`minting a token failed (${kindOf(error)})`);
      // Not reachable: the same as the account being offline. Anything else is a failure.
      return {
        kind: error instanceof TypeError || error instanceof DOMException ? "offline" : "failed",
      };
    }
  }

  async #clearStaleWhileSignedOut(location: ConnectedLocation): Promise<void> {
    let configured = false;
    try {
      const status = await within(location.client.gatewayStatus(), this.#clearMs());
      configured = status.configured;
    } catch (error) {
      if (!isUnsupported(error)) {
        this.#log(`reading a daemon's credential while signed out failed (${kindOf(error)})`);
      }
      return;
    }
    if (!configured) return;
    // Re-check before clearing in case the person signed in while `gatewayStatus()` was in flight.
    if (this.#deps.accountIdentity() !== undefined) return;
    const daemonCleared = await this.#clearDaemon(location);
    this.#states.delete(location.id);
    this.#deps.track?.("gateway_credential_cleared", {
      location: location.kind,
      reason: "sign_out",
      daemon_cleared: daemonCleared,
      server_revoked: false,
    });
  }

  async #clearDaemon(location: ConnectedLocation): Promise<boolean> {
    try {
      await within(location.client.gatewayClear(), this.#clearMs());
      return true;
    } catch (error) {
      this.#log(
        `clearing a daemon's credential failed (${isUnsupported(error) ? "unsupported" : kindOf(error)})`,
      );
      return false;
    }
  }

  async #revokeLegacyLabel(
    baseUrl: string,
    access: string,
    legacyLabel: string,
    ms: number,
  ): Promise<boolean> {
    try {
      const response = await this.#fetch(`${baseUrl}/v1/tokens`, {
        method: "GET",
        headers: { authorization: `Bearer ${access}` },
        signal: AbortSignal.timeout(ms),
      });
      if (!response.ok) return false;
      const body = (await response.json()) as {
        tokens?: { id?: unknown; label?: unknown; revokedAt?: unknown }[];
      };
      if (!Array.isArray(body.tokens)) return false;
      const legacyIds = body.tokens
        .filter(
          (t): t is { id: number; label: string; revokedAt: null } =>
            typeof t.id === "number" && t.label === legacyLabel && t.revokedAt === null,
        )
        .map((t) => t.id);
      const results = await Promise.all(legacyIds.map((id) => this.#revoke(baseUrl, access, id)));
      return results.every(Boolean);
    } catch (error) {
      this.#log(`cleaning up legacy gateway token failed (${kindOf(error)})`);
      return false;
    }
  }

  async #revoke(baseUrl: string, access: string, tokenId: number): Promise<boolean> {
    try {
      const response = await this.#fetch(`${baseUrl}/v1/tokens/${tokenId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${access}` },
        signal: AbortSignal.timeout(this.#clearMs()),
      });
      return response.status === 204 || response.status === 404;
    } catch (error) {
      this.#log(`revoking a token failed (${kindOf(error)})`);
      return false;
    }
  }

  #clearMs(): number {
    return this.#deps.clearTimeoutMs ?? 3_000;
  }

  #changed(): void {
    this.#deps.onChange?.(this.summary());
  }

  #log(message: string): void {
    this.#deps.log?.(message);
  }
}

/** The slice of `Account` that `GatewayProvisioner` binds to in the main process. */
export type GatewayAccount = Pick<
  Account,
  "client" | "tokenFor" | "identity" | "status" | "renewNow"
>;

/**
 * Wires `GatewayProvisioner` to `account` in the main process: `baseUrl` follows `account.client().issuer` and
 * every token request goes through `account.tokenFor(expectedIssuer)` so a mismatched target URL fails before any
 * HTTP request is sent.
 */
export const createGatewayProvisionerForAccount = (
  account: GatewayAccount,
  deps: Omit<
    GatewayProvisionerDeps,
    "baseUrl" | "tokenFor" | "accountIdentity" | "isOnline" | "onUnauthorized"
  > & {
    /** Override target URL (tests only); still verified against `account.tokenFor(expectedIssuer)`. */
    baseUrl?: () => string;
  },
): GatewayProvisioner =>
  new GatewayProvisioner({
    ...deps,
    baseUrl: deps.baseUrl ?? (() => account.client().issuer),
    tokenFor: (expectedIssuer) => account.tokenFor(expectedIssuer),
    accountIdentity: () => account.identity(),
    isOnline: () => account.status().state === "signed-in",
    onUnauthorized: () => void account.renewNow().catch(() => undefined),
  });
