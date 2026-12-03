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
  baseUrl: () => string;
  tokenFor: (expectedIssuer: string) => Promise<string>;
  accountIdentity: () => { sub: string; email?: string } | undefined;
  isOnline: () => boolean;
  onUnauthorized?: () => void;
  locations: () => ConnectedLocation[];
  localId?: string;
  fetch?: typeof fetch;
  onChange?: (summary: GatewaySyncStatus | undefined) => void;
  track?: Tracker;
  log?: (message: string) => void;
  timeoutMs?: number;
  clearTimeoutMs?: number;
};

const LEGACY_LOCAL_LABEL = "cycle@local";

export const readOrCreateLocalId = async (userData: string): Promise<string> => {
  const path = join(userData, "install-id");
  try {
    const existing = (await readFile(path, "utf8")).trim();
    if (/^[a-zA-Z0-9]{8,}$/.test(existing)) return existing;
  } catch {}
  const generated = randomBytes(8).toString("hex");
  try {
    await writeFile(path, `${generated}\n`, { flag: "wx", mode: 0o600 });
    return generated;
  } catch {
    try {
      const raced = (await readFile(path, "utf8")).trim();
      if (/^[a-zA-Z0-9]{8,}$/.test(raced)) return raced;
    } catch {}
    return createHash("sha256").update(`${hostname()}:${userData}`).digest("hex");
  }
};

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

type Minted =
  | { kind: "minted"; id: number; token: string }
  | { kind: "unauthorized" | "offline" | "failed" };

export class GatewayProvisioner {
  readonly #deps: GatewayProvisionerDeps;
  readonly #fetch: typeof fetch;
  readonly #states = new Map<string, LocationState>();
  readonly #minted = new Map<string, { tokenId: number; kind: "local" | "remote" }>();
  readonly #inFlight = new Map<string, Promise<GatewayResult>>();
  readonly #pendingLegacyCleanup = new Set<string>();

  constructor(deps: GatewayProvisionerDeps) {
    this.#deps = deps;
    this.#fetch = deps.fetch ?? fetch;
  }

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

  connected(location: ConnectedLocation): Promise<GatewayResult> {
    return this.#sync(location, "connect", false);
  }

  syncLocation(
    locationId: string,
    trigger: GatewayTrigger,
    options: { force: boolean },
  ): Promise<GatewayResult> {
    const location = this.#deps.locations().find((l) => l.id === locationId);
    if (location === undefined) return Promise.resolve("failed");
    return this.#sync(location, trigger, options.force);
  }

  async syncAll(trigger: GatewayTrigger, options: { force: boolean }): Promise<void> {
    await Promise.all(
      this.#deps.locations().map((location) => this.#sync(location, trigger, options.force)),
    );
  }

  async retry(): Promise<void> {
    const locations = this.#deps.locations();
    const todo = locations.filter((location) => this.#states.get(location.id) !== "synced");
    await Promise.all(
      (todo.length > 0 ? todo : locations).map((location) =>
        this.#sync(location, "manual", todo.length === 0),
      ),
    );
  }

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

  #sync(
    location: ConnectedLocation,
    trigger: GatewayTrigger,
    force: boolean,
  ): Promise<GatewayResult> {
    const running = this.#inFlight.get(location.id);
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

export type GatewayAccount = Pick<
  Account,
  "client" | "tokenFor" | "identity" | "status" | "renewNow"
>;

export const createGatewayProvisionerForAccount = (
  account: GatewayAccount,
  deps: Omit<
    GatewayProvisionerDeps,
    "baseUrl" | "tokenFor" | "accountIdentity" | "isOnline" | "onUnauthorized"
  > & {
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
