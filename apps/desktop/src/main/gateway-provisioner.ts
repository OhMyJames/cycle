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

const LEGACY = "cycle@local";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export const readOrCreateLocalId = async (userData: string): Promise<string> => {
  const path = join(userData, "install-id");
  const readValid = () =>
    readFile(path, "utf8").then(
      (s) => (/^[a-zA-Z0-9]{8,}$/.test(s.trim()) ? s.trim() : undefined),
      () => undefined,
    );
  const existing = await readValid();
  if (existing) return existing;
  const gen = randomBytes(8).toString("hex");
  try {
    await writeFile(path, `${gen}\n`, { flag: "wx", mode: 0o600 });
    return gen;
  } catch {
    return (await readValid()) ?? sha256(`${hostname()}:${userData}`);
  }
};

export const labelOf = (
  loc: { id: string; kind: "local" | "remote"; name: string },
  localId?: string,
): string => {
  if (loc.kind === "local") {
    const t = localId?.trim();
    return t ? `${LEGACY}#${sha256(t).slice(0, 8)}` : LEGACY;
  }
  const name =
    loc.name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "remote";
  return `cycle@${name}#${loc.id.replace(/[^a-zA-Z0-9]/g, "").slice(-6) || "0"}`;
};

const trimSlash = (u: string) => u.replace(/\/+$/, "");
const isUnsupported = (e: unknown) => (e as { code?: unknown } | null)?.code === -32601;
const kindOf = (e: unknown): string => (e instanceof Error ? e.name : "unknown");

class Timeout extends Error {
  override name = "Timeout";
}
const within = <T>(p: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fail = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Timeout("timed out")), ms);
  });
  return Promise.race([p, fail]).finally(() => clearTimeout(timer));
};

type Minted =
  | { kind: "minted"; id: number; token: string }
  | { kind: "unauthorized" | "offline" | "failed" };

export class GatewayProvisioner {
  readonly #d: GatewayProvisionerDeps;
  readonly #fetch: typeof fetch;
  readonly #states = new Map<string, LocationState>();
  readonly #minted = new Map<string, { tokenId: number; kind: "local" | "remote" }>();
  readonly #inFlight = new Map<string, Promise<GatewayResult>>();
  readonly #legacy = new Set<string>();

  constructor(deps: GatewayProvisionerDeps) {
    this.#d = deps;
    this.#fetch = deps.fetch ?? fetch;
  }

  summary(): GatewaySyncStatus | undefined {
    if (!this.#d.accountIdentity()) return undefined;
    const states = this.#d
      .locations()
      .map((l) => this.#states.get(l.id))
      .filter((s): s is LocationState => !!s && s !== "unsupported");
    const total = states.length;
    if (!total) return undefined;
    const synced = states.filter((s) => s === "synced").length;
    const state: GatewaySyncStatus["state"] = states.includes("syncing")
      ? "syncing"
      : synced === total
        ? "synced"
        : states.every((s) => s === "offline")
          ? "offline"
          : states.includes("error") && synced === 0
            ? "error"
            : "partial";
    return { state, syncedLocations: synced, totalLocations: total };
  }

  connected = (loc: ConnectedLocation) => this.#sync(loc, "connect", false);
  syncLocation(id: string, trigger: GatewayTrigger, o: { force: boolean }): Promise<GatewayResult> {
    const loc = this.#d.locations().find((l) => l.id === id);
    return loc ? this.#sync(loc, trigger, o.force) : Promise.resolve("failed");
  }
  async syncAll(trigger: GatewayTrigger, o: { force: boolean }): Promise<void> {
    await Promise.all(this.#d.locations().map((l) => this.#sync(l, trigger, o.force)));
  }
  async retry(): Promise<void> {
    const locs = this.#d.locations();
    const todo = locs.filter((l) => this.#states.get(l.id) !== "synced");
    await Promise.all(
      (todo.length > 0 ? todo : locs).map((l) => this.#sync(l, "manual", todo.length === 0)),
    );
  }

  async clearAll(reason: GatewayClearReason): Promise<void> {
    const [baseUrl, locs] = [trimSlash(this.#d.baseUrl()), this.#d.locations()];
    const ids = new Set([...locs.map((l) => l.id), ...this.#minted.keys()]);
    const access = this.#minted.size
      ? await within(this.#d.tokenFor(baseUrl), this.#clearMs()).catch((e) => {
          this.#log(`no access token to revoke with (${kindOf(e)})`);
          return undefined;
        })
      : undefined;
    await Promise.all(
      [...ids].map(async (id) => {
        const [loc, rec, pending] = [
          locs.find((l) => l.id === id),
          this.#minted.get(id),
          this.#inFlight.get(id),
        ];
        if (pending) await within(pending, this.#clearMs()).catch(() => undefined);
        const [daemonCleared, serverRevoked] = await Promise.all([
          loc ? this.#clearDaemon(loc) : false,
          rec && access ? this.#revoke(baseUrl, access, rec.tokenId) : false,
        ]);
        this.#d.track?.("gateway_credential_cleared", {
          location: loc?.kind ?? rec?.kind ?? "remote",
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

  #sync(loc: ConnectedLocation, trigger: GatewayTrigger, force: boolean): Promise<GatewayResult> {
    const running = this.#inFlight.get(loc.id);
    if (running && !force) return running;
    const run = (running ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.#syncOnce(loc, trigger, force))
      .finally(() => {
        if (this.#inFlight.get(loc.id) === run) this.#inFlight.delete(loc.id);
      });
    this.#inFlight.set(loc.id, run);
    return run;
  }

  async #syncOnce(
    loc: ConnectedLocation,
    trigger: GatewayTrigger,
    force: boolean,
  ): Promise<GatewayResult> {
    const id = this.#d.accountIdentity();
    if (!id) {
      if (trigger === "connect") await this.#clearStaleWhileSignedOut(loc);
      return "signed_out";
    }
    this.#states.set(loc.id, "syncing");
    this.#changed();
    const res = await this.#provision(loc, id.sub, force).catch((e) => {
      this.#log(`syncing a location failed (${kindOf(e)})`);
      return "failed" as const;
    });
    const st: LocationState =
      res === "ok" || res === "already_synced"
        ? "synced"
        : res === "offline" || res === "unsupported"
          ? res
          : "error";
    this.#states.set(loc.id, st);
    this.#changed();
    this.#d.track?.("gateway_credential_synced", { location: loc.kind, trigger, result: res });
    if (res === "unauthorized") this.#d.onUnauthorized?.();
    return res;
  }

  async #provision(
    loc: ConnectedLocation,
    sub: string,
    force: boolean,
  ): Promise<Exclude<GatewayResult, "signed_out">> {
    const [baseUrl, ms, label] = [
      trimSlash(this.#d.baseUrl()),
      this.#d.timeoutMs ?? 10_000,
      labelOf(loc, this.#d.localId),
    ];
    const [legKey, checkLeg] = [`${baseUrl}\0${sub}`, loc.kind === "local" && label !== LEGACY];
    if (!force || checkLeg) {
      try {
        const st = await within(loc.client.gatewayStatus(), ms);
        if (st.configured && st.baseUrl === baseUrl && st.userId === sub) {
          const isLeg = checkLeg && st.label === LEGACY;
          if (isLeg) this.#legacy.add(legKey);
          if (!force && !isLeg) {
            if (checkLeg && this.#legacy.has(legKey) && this.#d.isOnline()) {
              const acc = await within(this.#d.tokenFor(baseUrl), ms).catch(() => undefined);
              if (acc && (await this.#revokeLegacy(baseUrl, acc, ms))) this.#legacy.delete(legKey);
            }
            return "already_synced";
          }
        }
      } catch (e) {
        if (isUnsupported(e)) return "unsupported";
        if (!force) throw e;
        this.#log(`probing legacy gateway label failed (${kindOf(e)}); continuing forced sync`);
      }
    }
    if (!this.#d.isOnline()) return "offline";
    let access: string;
    try {
      access = await within(this.#d.tokenFor(baseUrl), ms);
    } catch (e) {
      if (e instanceof SignInRequired) return "unauthorized";
      if (e instanceof Unreachable || e instanceof Timeout) return "offline";
      this.#log(`obtaining a gateway access token failed (${kindOf(e)})`);
      return "failed";
    }
    const minted = await this.#mint(baseUrl, access, label, ms);
    if (minted.kind !== "minted") return minted.kind;
    const cur = this.#d.accountIdentity();
    try {
      if (cur?.sub !== sub) throw new Error("the login changed");
      await within(
        loc.client.gatewaySet({
          baseUrl,
          token: minted.token,
          userId: sub,
          ...(cur.email !== undefined ? { email: cur.email } : {}),
          label,
        }),
        ms,
      );
    } catch (e) {
      await this.#revoke(baseUrl, access, minted.id);
      if (isUnsupported(e)) return "unsupported";
      throw e;
    }
    this.#minted.set(loc.id, { tokenId: minted.id, kind: loc.kind });
    if (checkLeg && this.#legacy.has(legKey) && (await this.#revokeLegacy(baseUrl, access, ms)))
      this.#legacy.delete(legKey);
    return "ok";
  }

  async #mint(baseUrl: string, access: string, label: string, ms: number): Promise<Minted> {
    try {
      const headers = { authorization: `Bearer ${access}`, "content-type": "application/json" };
      const res = await this.#fetch(`${baseUrl}/v1/tokens`, {
        method: "POST",
        headers,
        body: JSON.stringify({ label, scopes: [] }),
        signal: AbortSignal.timeout(ms),
      });
      if (res.status === 401) return { kind: "unauthorized" };
      if (!res.ok) return { kind: "failed" };
      const b = (await res.json()) as { id?: unknown; token?: unknown };
      return typeof b.id === "number" && typeof b.token === "string"
        ? { kind: "minted", id: b.id, token: b.token }
        : { kind: "failed" };
    } catch (e) {
      this.#log(`minting a token failed (${kindOf(e)})`);
      return { kind: e instanceof TypeError || e instanceof DOMException ? "offline" : "failed" };
    }
  }

  async #clearStaleWhileSignedOut(loc: ConnectedLocation): Promise<void> {
    let configured = false;
    try {
      configured = (await within(loc.client.gatewayStatus(), this.#clearMs())).configured;
    } catch (e) {
      if (!isUnsupported(e))
        this.#log(`reading a daemon's credential while signed out failed (${kindOf(e)})`);
      return;
    }
    if (!configured || this.#d.accountIdentity()) return;
    const daemonCleared = await this.#clearDaemon(loc);
    this.#states.delete(loc.id);
    this.#d.track?.("gateway_credential_cleared", {
      location: loc.kind,
      reason: "sign_out",
      daemon_cleared: daemonCleared,
      server_revoked: false,
    });
  }

  async #clearDaemon(loc: ConnectedLocation): Promise<boolean> {
    try {
      await within(loc.client.gatewayClear(), this.#clearMs());
      return true;
    } catch (e) {
      this.#log(
        `clearing a daemon's credential failed (${isUnsupported(e) ? "unsupported" : kindOf(e)})`,
      );
      return false;
    }
  }

  async #revokeLegacy(baseUrl: string, access: string, ms: number): Promise<boolean> {
    try {
      const res = await this.#fetch(`${baseUrl}/v1/tokens`, {
        method: "GET",
        headers: { authorization: `Bearer ${access}` },
        signal: AbortSignal.timeout(ms),
      });
      if (!res.ok) return false;
      const b = (await res.json()) as {
        tokens?: { id?: unknown; label?: unknown; revokedAt?: unknown }[];
      };
      if (!Array.isArray(b.tokens)) return false;
      const ids = b.tokens
        .filter(
          (t): t is { id: number; label: string; revokedAt: null } =>
            typeof t.id === "number" && t.label === LEGACY && t.revokedAt === null,
        )
        .map((t) => t.id);
      return (await Promise.all(ids.map((id) => this.#revoke(baseUrl, access, id)))).every(Boolean);
    } catch (e) {
      this.#log(`cleaning up legacy gateway token failed (${kindOf(e)})`);
      return false;
    }
  }

  async #revoke(baseUrl: string, access: string, tokenId: number): Promise<boolean> {
    try {
      const res = await this.#fetch(`${baseUrl}/v1/tokens/${tokenId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${access}` },
        signal: AbortSignal.timeout(this.#clearMs()),
      });
      return res.status === 204 || res.status === 404;
    } catch (e) {
      this.#log(`revoking a token failed (${kindOf(e)})`);
      return false;
    }
  }

  #clearMs = () => this.#d.clearTimeoutMs ?? 3_000;
  #changed = () => this.#d.onChange?.(this.summary());
  #log = (m: string) => this.#d.log?.(m);
}

export type GatewayAccount = Pick<
  Account,
  "client" | "tokenFor" | "identity" | "status" | "renewNow"
>;
type ProvRest = Omit<
  GatewayProvisionerDeps,
  "baseUrl" | "tokenFor" | "accountIdentity" | "isOnline" | "onUnauthorized"
> & {
  baseUrl?: () => string;
};

export const createGatewayProvisionerForAccount = (
  account: GatewayAccount,
  deps: ProvRest,
): GatewayProvisioner =>
  new GatewayProvisioner({
    ...deps,
    baseUrl: deps.baseUrl ?? (() => account.client().issuer),
    tokenFor: (iss) => account.tokenFor(iss),
    accountIdentity: () => account.identity(),
    isOnline: () => account.status().state === "signed-in",
    onUnauthorized: () => void account.renewNow().catch(() => undefined),
  });
