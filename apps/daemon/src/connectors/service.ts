import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { McpServer } from "@agentclientprotocol/sdk/experimental/v2";
import * as P from "@cycle/protocol";
import type { z } from "zod";
import { type CycleDb, resolveDb } from "../db.ts";
import { INVALID_PARAMS, RESOURCE_NOT_FOUND, RpcError } from "../errors.ts";
import { repositoryOf } from "../git.ts";
import * as D from "./documents-mcp.ts";
import { McpGateway } from "./gateway.ts";
import { type AuthFlow, type Fetch, OAuthBroker, secureUrl } from "./oauth.ts";
import { bunSpawn, type Spawn, StdioBridge } from "./stdio-bridge.ts";
import * as S from "./store.ts";
import * as T from "./tickets-mcp.ts";
import * as W from "./worktree-mcp.ts";

export const STDIO_ENV_ALLOWLIST = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR"] as const;
export const connectorsDir = (dataDir: string): string => join(dataDir, "connectors");
const DEFAULT_CAN_EXPOSE_TIMEOUT_MS = 1_000;

export type PluginServerSpec = {
  pluginId: string;
  pluginName: string;
  enabled: boolean;
  server: string;
  agentName: string;
  url: string;
  headers: Record<string, string>;
};
export type ConnectorServiceOptions = {
  catalog: S.ConnectorCatalog;
  vault: S.CredentialVault;
  fetch?: Fetch;
  now?: () => number;
  spawn?: Spawn;
  env?: Record<string, string | undefined>;
  canExposeTimeoutMs?: number;
};

type AddParams = z.infer<typeof P.connectorsAdd.params>;
type UpdateParams = z.infer<typeof P.connectorsUpdate.params>;
type FinishParams = {
  flowId: string;
  code?: string | undefined;
  state?: string | undefined;
  error?: string | undefined;
};
type Runtime = { state: "needs_auth" } | { state: "error"; reason: P.ConnectorErrorReason };
type StdioTransport = Extract<S.CatalogEntry["transport"], { type: "stdio" }>;
type StdioStart =
  | { ok: true; bridge: StdioBridge }
  | { ok: false; status: number; message: string };
type Slot = {
  cwd: string;
  bridges: Map<string, StdioBridge>;
  starting: Map<string, Promise<StdioStart>>;
  active: boolean;
};
type Held = {
  method: string;
  headers: Record<string, string>;
  body: ArrayBuffer | undefined;
  signal: AbortSignal;
};

const RESERVED = new Set(
  "host,content-length,content-type,transfer-encoding,connection,accept,mcp-session-id,mcp-protocol-version".split(
    ",",
  ),
);
const TO_SERVER = "accept,content-type,mcp-session-id,mcp-protocol-version,last-event-id".split(
  ",",
);
const TO_AGENT = "content-type,mcp-session-id,mcp-protocol-version,cache-control".split(",");

const invalid = (msg: string, reason: string, data: Record<string, unknown> = {}) =>
  new RpcError(INVALID_PARAMS, msg, { ...data, reason });
const notFound = (id: string) => new RpcError(RESOURCE_NOT_FOUND, "No such connector", { id });
const changedErr = () =>
  new RpcError(P.CycleErrorCode.ConnectorFailed, "The connector changed while signing in", {
    reason: "auth_rejected",
  });

const checkTransport = (t: P.ConnectorTransport, auth: P.ConnectorAuth): void => {
  if (t.type === "http") {
    if (secureUrl(t.url) === undefined)
      throw invalid("The address must be https (or http to this machine)", "insecure_url");
  } else {
    if (auth.type === "oauth")
      throw invalid("Signing in needs an http connector", "oauth_needs_http");
    if (t.cwd !== undefined && !isAbsolute(t.cwd))
      throw invalid("The folder must be an absolute path", "invalid_cwd");
  }
};

const applySecrets = (c: S.Credentials, s: P.ConnectorSecrets | undefined): S.Credentials => {
  if (s === undefined) return c;
  const next = { ...c, headers: { ...c.headers }, env: { ...c.env } };
  for (const [k, v] of Object.entries(s.headers ?? {})) {
    if (RESERVED.has(k.toLowerCase()))
      throw invalid("That header is set by Cycle", "reserved_header", { header: k });
    if (v === null) delete next.headers[k];
    else next.headers[k] = v;
  }
  for (const [k, v] of Object.entries(s.env ?? {}))
    if (v === null) delete next.env[k];
    else next.env[k] = v;
  return next;
};

const serverOf = (e: S.CatalogEntry): string =>
  JSON.stringify([
    e.transport.type === "http"
      ? e.transport.url
      : [e.transport.command, e.transport.args, e.transport.cwd ?? null],
    e.auth.type,
    e.auth.type === "oauth" ? (e.auth.clientId ?? null) : null,
  ]);

const requiredBy = (headers: Record<string, string>): string[] => {
  const names = new Set<string>();
  for (const v of Object.values(headers))
    for (const m of v.matchAll(/\$\{([A-Za-z0-9_-]+)\}/g)) names.add(m[1] as string);
  return [...names];
};

const filled = (
  headers: Record<string, string>,
  values: Record<string, string>,
): Record<string, string> | undefined => {
  const out: Record<string, string> = {};
  for (const [k, tpl] of Object.entries(headers)) {
    if (RESERVED.has(k.toLowerCase())) continue;
    let missing = false;
    out[k] = tpl.replace(/\$\{([A-Za-z0-9_-]+)\}/g, (_all, key: string) => {
      if (values[key] === undefined) missing = true;
      return values[key] ?? "";
    });
    if (missing) return undefined;
  }
  return out;
};

const slugFor = (plugin: string, server: string, taken: ReadonlySet<string>): string => {
  const base =
    `${plugin}-${server}`
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28) || "plugin";
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
};

const hold = async (req: Request): Promise<Held> => {
  const headers: Record<string, string> = {};
  for (const k of TO_SERVER) {
    const v = req.headers.get(k);
    if (v !== null) headers[k] = v;
  }
  const body =
    req.method === "GET" || req.method === "HEAD" || req.method === "DELETE"
      ? undefined
      : await req.arrayBuffer();
  return { method: req.method, headers, body, signal: req.signal };
};

const send = async (
  f: Fetch,
  url: string,
  held: Held,
  creds: Record<string, string>,
): Promise<Response> => {
  const init: RequestInit = {
    method: held.method,
    headers: { ...held.headers, ...creds },
    redirect: "error",
    signal: held.signal,
  };
  if (held.body !== undefined) init.body = held.body;
  const up = await f(url, init);
  const headers = new Headers();
  for (const k of TO_AGENT) {
    const v = up.headers.get(k);
    if (v !== null) headers.set(k, v);
  }
  return new Response(up.body, { status: up.status, headers });
};

const enqueueOn = <T>(
  map: Map<string, Promise<unknown>>,
  id: string,
  fn: () => Promise<T>,
): Promise<T> => {
  const run = (map.get(id) ?? Promise.resolve()).then(fn);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  map.set(id, settled);
  void settled.then(() => {
    if (map.get(id) === settled) map.delete(id);
  });
  return run;
};

const holdCount = (map: Map<string, number>, id: string, onDrop?: () => void): (() => void) => {
  map.set(id, (map.get(id) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const left = (map.get(id) ?? 1) - 1;
    if (left <= 0) map.delete(id);
    else map.set(id, left);
    onDrop?.();
  };
};

export class ConnectorService {
  readonly #catalog: S.ConnectorCatalog;
  readonly #vault: S.CredentialVault;
  readonly #broker: OAuthBroker;
  readonly #fetch: Fetch;
  readonly #spawn: Spawn;
  readonly #env: Record<string, string | undefined>;
  readonly #canExposeTimeoutMs: number;
  readonly #runtime = new Map<string, Runtime>();
  readonly #generations = new Map<string, number>();
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #serials = new Map<string, Promise<unknown>>();
  readonly #listeners = new Set<() => void>();
  readonly #refreshing = new Map<string, Promise<boolean>>();
  readonly #epochs = new Map<string, number>();
  readonly #detaching = new Map<string, number>();
  readonly #flowMeta = new WeakMap<AuthFlow, { server: string; epoch: number }>();
  readonly #sessions = new Map<string, Slot>();
  readonly #pendingSessions = new Map<string, symbol>();
  readonly #bridgeEpochs = new Map<string, number>();
  readonly #stopping = new Map<string, number>();
  #closed = false;
  #syncing: Promise<unknown> = Promise.resolve();
  #gateway: McpGateway | undefined;
  #worktrees: { host: W.WorktreeHost; agents: ReadonlySet<string> } | undefined;
  #documents: D.DocumentsHost | undefined;
  #documentsEpoch = 0;
  #tickets: T.TicketsHost | undefined;
  #ticketsEpoch = 0;

  constructor(opts: ConnectorServiceOptions) {
    this.#catalog = opts.catalog;
    this.#vault = opts.vault;
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.#broker = new OAuthBroker({
      fetch: this.#fetch,
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    });
    this.#spawn = opts.spawn ?? bunSpawn;
    this.#env = opts.env ?? process.env;
    this.#canExposeTimeoutMs = Math.max(
      1,
      Math.floor(opts.canExposeTimeoutMs ?? DEFAULT_CAN_EXPOSE_TIMEOUT_MS),
    );
  }

  static async load(
    dbOrDir: CycleDb | string,
    opts: Omit<ConnectorServiceOptions, "catalog" | "vault"> = {},
  ) {
    const { db } = resolveDb(dbOrDir);
    return new ConnectorService({
      ...opts,
      catalog: new S.SqliteConnectorCatalog(db),
      vault: new S.SqliteCredentialVault(db),
    });
  }

  onChanged = (fn: () => void): (() => void) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };
  #changed = (): void => {
    for (const fn of this.#listeners) fn();
  };
  #gen = (id: string): number => this.#generations.get(id) ?? 0;
  #epoch = (id: string): number => this.#epochs.get(id) ?? 0;
  #isDetaching = (id: string): boolean => (this.#detaching.get(id) ?? 0) > 0;
  #bridgeEpoch = (id: string): number => this.#bridgeEpochs.get(id) ?? 0;
  #reset = (id: string): void => {
    this.#runtime.delete(id);
    this.#generations.set(id, this.#gen(id) + 1);
  };
  #serial = <T>(id: string, fn: () => Promise<T>): Promise<T> => enqueueOn(this.#serials, id, fn);
  useWorktrees = (host: W.WorktreeHost, agents: Iterable<string>): void => {
    this.#worktrees = { host, agents: new Set(agents) };
  };
  useDocuments = (host: D.DocumentsHost | undefined): void => {
    const had = this.#documents !== undefined;
    this.#documents = host;
    this.#documentsEpoch += 1;
    if (had !== (host !== undefined)) this.#changed();
  };
  hasDocuments = (): boolean => this.#documents !== undefined;
  useTickets = (host: T.TicketsHost | undefined): void => {
    const had = this.#tickets !== undefined;
    this.#tickets = host;
    this.#ticketsEpoch += 1;
    if (had !== (host !== undefined)) this.#changed();
  };
  hasTickets = (): boolean => this.#tickets !== undefined;
  list = async (): Promise<P.Connector[]> =>
    Promise.all((await this.#catalog.list()).map((e) => this.#view(e)));

  #setRuntime(id: string, gen: number, rt: Runtime | undefined): void {
    if (gen !== this.#gen(id)) return;
    const before = JSON.stringify(this.#runtime.get(id));
    if (rt === undefined) this.#runtime.delete(id);
    else this.#runtime.set(id, rt);
    if (JSON.stringify(rt) !== before) this.#changed();
  }

  async #entry(id: string): Promise<S.CatalogEntry> {
    const e = await this.#catalog.get(id);
    if (e === undefined) throw notFound(id);
    return e;
  }

  #mutate = (
    id: string,
    apply: (c: S.Credentials, e: S.CatalogEntry) => S.Credentials | undefined,
  ): Promise<boolean> =>
    enqueueOn(this.#locks, id, async () => {
      const e = await this.#catalog.get(id);
      if (e === undefined) return false;
      const next = apply(await this.#vault.get(id), e);
      if (next === undefined) return false;
      await this.#vault.put(id, next);
      return true;
    });

  async #view(e: S.CatalogEntry): Promise<P.Connector> {
    const creds = await this.#vault.get(e.id);
    const [authorized, rt, requires] = [
      creds.oauth?.tokens !== undefined,
      this.#runtime.get(e.id),
      e.origin ? requiredBy(e.origin.headers) : [],
    ];
    const unfilled = requires.some((n) => creds.env[n] === undefined);
    const status: P.Connector["status"] = !e.enabled
      ? { state: "disabled" }
      : (e.auth.type === "oauth" && !authorized) || unfilled || rt?.state === "needs_auth"
        ? { state: "needs_auth" }
        : rt === undefined
          ? { state: "ready" }
          : { state: "error", reason: rt.reason };
    const secrets = { headers: Object.keys(creds.headers), env: Object.keys(creds.env) };
    const base = {
      id: e.id,
      name: e.name,
      enabled: e.enabled,
      transport: e.transport,
      auth: e.auth,
      secrets,
      authorized,
      status,
    };
    const o = e.origin;
    const origin = o
      ? {
          type: "plugin" as const,
          agentId: o.agentId,
          pluginId: o.pluginId,
          pluginName: o.pluginName ?? o.pluginId,
          server: o.server,
        }
      : undefined;
    return { ...base, ...(origin ? { origin } : {}), ...(requires.length > 0 ? { requires } : {}) };
  }

  async #nameFree(name: string, except?: string): Promise<void> {
    if ((await this.#catalog.list()).some((e) => e.name === name && e.id !== except))
      throw invalid("Another connector has that name", "name_taken", { name });
  }

  async add(p: AddParams): Promise<P.Connector> {
    checkTransport(p.transport, p.auth);
    await this.#nameFree(p.name);
    const entry: S.CatalogEntry = {
      id: randomUUID(),
      name: p.name,
      enabled: p.enabled ?? true,
      transport: p.transport,
      auth: p.auth,
      createdAt: new Date().toISOString(),
    };
    await this.#vault.put(entry.id, applySecrets({ headers: {}, env: {} }, p.secrets));
    await this.#catalog.put(entry);
    this.#changed();
    return this.#view(entry);
  }

  async update(p: UpdateParams): Promise<P.Connector> {
    const { entry, revoked } = await this.#serial(p.id, async () => {
      const before = await this.#entry(p.id);
      if (
        before.origin &&
        (p.name !== undefined ||
          p.enabled !== undefined ||
          p.transport !== undefined ||
          p.auth !== undefined ||
          p.secrets?.headers !== undefined)
      ) {
        throw invalid("This connector is a plugin's: only its values can be set", "managed");
      }
      const next: S.CatalogEntry = {
        ...before,
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
      };
      if (p.transport !== undefined) next.transport = p.transport;
      if (p.auth !== undefined) next.auth = p.auth;
      checkTransport(next.transport, next.auth);
      if (p.name !== undefined) await this.#nameFree(p.name, next.id);
      applySecrets({ headers: {}, env: {} }, p.secrets);
      const sameSrv = serverOf(before) === serverOf(next);
      const stopStdio =
        (before.transport.type === "stdio" || next.transport.type === "stdio") &&
        (!sameSrv || p.secrets?.env !== undefined || !next.enabled);
      const relBridges = stopStdio ? this.#holdBridges(next.id) : undefined;
      let relDetach: (() => void) | undefined;
      let detached: S.Credentials | undefined;
      try {
        if (!sameSrv) {
          ({ revoked: detached, release: relDetach } = await this.#beginDetach(next.id, (cur) => {
            const { oauth: _g, ...rest } = applySecrets(cur, p.secrets);
            return rest;
          }));
        } else if (p.secrets !== undefined)
          await this.#mutate(next.id, (cur) => applySecrets(cur, p.secrets));
        if (JSON.stringify(next) !== JSON.stringify(before)) await this.#catalog.put(next);
        const secChg =
          next.transport.type === "stdio" ? p.secrets?.env !== undefined : p.secrets !== undefined;
        const fresh =
          !sameSrv || p.auth !== undefined || secChg || (next.enabled && !before.enabled);
        if (fresh && next.origin) this.#renewed(next);
        else if (fresh) this.#reset(next.id);
      } finally {
        relDetach?.();
        relBridges?.();
      }
      this.#changed();
      return { entry: next, revoked: detached };
    });
    if (revoked) await this.#broker.revoke(revoked);
    return this.#view((await this.#catalog.get(entry.id)) ?? entry);
  }

  async remove(id: string): Promise<void> {
    const revoked = await this.#serial(id, async () => {
      const e = await this.#entry(id);
      if (e.origin) throw invalid("This connector is removed with its plugin", "managed");
      return this.#dropLocked(e);
    });
    this.#changed();
    if (revoked) await this.#broker.revoke(revoked);
  }

  async #dropLocked(e: S.CatalogEntry): Promise<S.Credentials | undefined> {
    const relBridges = this.#holdBridges(e.id);
    let relDetach: (() => void) | undefined;
    try {
      const d = await this.#beginDetach(e.id);
      relDetach = d.release;
      await this.#catalog.remove(e.id);
      await (this.#locks.get(e.id) ?? Promise.resolve());
      await this.#vault.remove(e.id);
      this.#reset(e.id);
      return d.revoked;
    } finally {
      relDetach?.();
      relBridges();
    }
  }

  async #beginDetach(
    id: string,
    fn?: (cur: S.Credentials) => S.Credentials | undefined,
  ): Promise<{ revoked: S.Credentials | undefined; release: () => void }> {
    const transform =
      fn ??
      ((cur: S.Credentials) => {
        if (!cur.oauth) return undefined;
        const { oauth: _g, ...rest } = cur;
        return rest;
      });
    const release = holdCount(this.#detaching, id);
    try {
      this.#epochs.set(id, this.#epoch(id) + 1);
      this.#broker.forget(id);
      this.#refreshing.delete(id);
      let revoked: S.Credentials | undefined;
      await this.#mutate(id, (cur) => {
        if (cur.oauth) revoked = cur;
        return transform(cur);
      });
      return { revoked, release };
    } catch (err) {
      release();
      throw err;
    }
  }

  async authStart(
    id: string,
    redirectUri: string,
  ): Promise<{ flowId: string; authorizationUrl: string }> {
    const e = await this.#entry(id);
    if (e.auth.type !== "oauth" || e.transport.type !== "http")
      throw invalid("This connector does not sign in", "oauth_needs_http");
    if (this.#isDetaching(id)) throw changedErr();
    const [server, epoch] = [serverOf(e), this.#epoch(id)];
    const opts = {
      connectorId: id,
      serverUrl: e.transport.url,
      redirectUri,
      credentials: await this.#vault.get(id),
    };
    const begun = await this.#broker.begin({
      ...opts,
      ...(e.auth.clientId ? { clientId: e.auth.clientId } : {}),
      ...(e.auth.scopes ? { scopes: e.auth.scopes } : {}),
    });
    let [activated, saved] = [false, false];
    try {
      saved = await this.#mutate(id, (cur, now) => {
        if (this.#isDetaching(id) || this.#epoch(id) !== epoch || serverOf(now) !== server)
          return undefined;
        this.#flowMeta.set(begun.flow, { server, epoch });
        this.#broker.activate(begun.flow);
        activated = true;
        return {
          ...cur,
          oauth: {
            ...begun.flow.oauth,
            ...(cur.oauth?.tokens ? { tokens: cur.oauth.tokens } : {}),
          },
        };
      });
    } catch (err) {
      if (activated) this.#broker.take(begun.flow.flowId);
      throw err;
    }
    if (!saved) {
      if ((await this.#catalog.get(id)) === undefined) throw notFound(id);
      throw changedErr();
    }
    return { flowId: begun.flow.flowId, authorizationUrl: begun.authorizationUrl };
  }

  async authFinish(p: FinishParams): Promise<P.Connector> {
    const flow = this.#broker.take(p.flowId);
    if (!flow) throw new RpcError(RESOURCE_NOT_FOUND, "That sign-in is over", { flowId: p.flowId });
    if (p.error !== undefined)
      throw new RpcError(P.CycleErrorCode.ConnectorFailed, "The connector's sign-in failed", {
        reason: "auth_rejected",
      });
    if (p.state !== flow.state) throw invalid("The sign-in does not match", "state_mismatch");
    if (p.code === undefined) throw invalid("No code came back", "auth_rejected");
    const [meta, id] = [this.#flowMeta.get(flow), flow.connectorId];
    if (!meta || this.#isDetaching(id) || this.#epoch(id) !== meta.epoch) {
      if ((await this.#catalog.get(id)) === undefined) throw notFound(id);
      throw changedErr();
    }
    const e = await this.#entry(id);
    if (this.#isDetaching(id) || this.#epoch(id) !== meta.epoch || serverOf(e) !== meta.server)
      throw changedErr();
    const exchanged = await this.#broker.exchange(flow, p.code);
    let latest: S.CatalogEntry | undefined;
    const saved = await this.#mutate(id, (cur, now) => {
      if (this.#isDetaching(id) || this.#epoch(id) !== meta.epoch || serverOf(now) !== meta.server)
        return undefined;
      latest = now;
      return { ...cur, oauth: exchanged.oauth as NonNullable<S.Credentials["oauth"]> };
    });
    if (!saved || !latest) {
      await this.#broker.revoke(exchanged);
      if ((await this.#catalog.get(id)) === undefined) throw notFound(id);
      throw changedErr();
    }
    this.#reset(id);
    this.#changed();
    return this.#view(latest);
  }

  async authClear(id: string): Promise<P.Connector> {
    const e = await this.#entry(id);
    const { revoked, release } = await this.#beginDetach(id);
    try {
      this.#reset(id);
    } finally {
      release();
    }
    this.#changed();
    if (revoked) await this.#broker.revoke(revoked);
    return this.#view((await this.#catalog.get(id)) ?? e);
  }

  async #refresh(cid: string, stale: S.Credentials): Promise<boolean> {
    const running = this.#refreshing.get(cid);
    if (running) return running;
    const run = (async () => {
      if (this.#isDetaching(cid)) return false;
      const e = await this.#catalog.get(cid);
      if (e?.auth.type !== "oauth") return false;
      const [server, epoch, cur] = [serverOf(e), this.#epoch(cid), await this.#vault.get(cid)];
      if (this.#isDetaching(cid) || this.#epoch(cid) !== epoch || !cur.oauth?.tokens) return false;
      if (cur.oauth.tokens.accessToken !== stale.oauth?.tokens?.accessToken) return true;
      const refreshed = await this.#broker.refresh(cur);
      const tokens = refreshed?.oauth?.tokens;
      if (!refreshed || !tokens) return false;
      let replaced: S.Credentials | undefined;
      const stored = await this.#mutate(cid, (now, nowE) => {
        if (
          this.#isDetaching(cid) ||
          this.#epoch(cid) !== epoch ||
          serverOf(nowE) !== server ||
          !now.oauth ||
          now.oauth.tokens?.accessToken !== stale.oauth?.tokens?.accessToken
        ) {
          replaced = now;
          return undefined;
        }
        return { ...now, oauth: { ...now.oauth, tokens } };
      });
      if (!stored) {
        if (this.#epoch(cid) !== epoch || this.#isDetaching(cid) || !replaced?.oauth?.tokens)
          await this.#broker.revoke(refreshed);
        else if (refreshed.oauth?.tokens) {
          const keep = replaced.oauth.tokens;
          const rt =
            tokens.refreshToken !== undefined && tokens.refreshToken !== keep.refreshToken
              ? tokens.refreshToken
              : undefined;
          const at = tokens.accessToken !== keep.accessToken ? tokens.accessToken : "";
          if (at !== "" || rt !== undefined)
            await this.#broker.revoke({
              ...refreshed,
              oauth: {
                ...refreshed.oauth,
                tokens: { accessToken: at, ...(rt ? { refreshToken: rt } : {}) },
              },
            });
        }
      }
      return stored;
    })().finally(() => {
      if (this.#refreshing.get(cid) === run) this.#refreshing.delete(cid);
    });
    this.#refreshing.set(cid, run);
    return run;
  }

  async syncPlugins(
    agentId: string,
    servers: readonly PluginServerSpec[],
  ): Promise<Map<string, Map<string, string>>> {
    const run = this.#syncing.then(() => this.#syncInner(agentId, servers));
    this.#syncing = run.catch(() => undefined);
    const { made, toRevoke } = await run;
    await Promise.all(toRevoke.map((c) => this.#broker.revoke(c)));
    return made;
  }

  async #syncInner(
    agentId: string,
    servers: readonly PluginServerSpec[],
  ): Promise<{ made: Map<string, Map<string, string>>; toRevoke: S.Credentials[] }> {
    const all = await this.#catalog.list();
    const mine = new Map<string, S.CatalogEntry>();
    for (const e of all)
      if (e.origin?.agentId === agentId)
        mine.set(JSON.stringify([e.origin.pluginId, e.origin.server]), e);
    const [names, made, seen] = [
      new Set(all.map((e) => e.name)),
      new Map<string, Map<string, string>>(),
      new Set<string>(),
    ];
    const toRevoke: S.Credentials[] = [];
    let changed = false;
    for (const sp of servers) {
      if (!secureUrl(sp.url)) continue;
      const key = JSON.stringify([sp.pluginId, sp.server]);
      if (seen.has(key)) continue;
      seen.add(key);
      const before = mine.get(key);
      mine.delete(key);
      const origin = {
        type: "plugin" as const,
        agentId,
        pluginId: sp.pluginId,
        pluginName: sp.pluginName,
        server: sp.server,
        agentName: sp.agentName,
        headers: sp.headers,
      };
      let entry: S.CatalogEntry;
      if (!before) {
        const name = slugFor(sp.pluginName, sp.server, names);
        names.add(name);
        const createdAt = new Date().toISOString();
        entry = {
          id: randomUUID(),
          name,
          enabled: sp.enabled,
          transport: { type: "http", url: sp.url },
          auth: { type: "none" },
          createdAt,
          origin,
        };
        await this.#vault.put(entry.id, { headers: {}, env: {} });
        await this.#catalog.put(entry);
        changed = true;
        if (sp.enabled) void this.#probe(entry.id);
      } else {
        entry = before;
        await this.#serial(before.id, async () => {
          const cur = (await this.#catalog.get(before.id)) ?? before;
          const moved = cur.transport.type !== "http" || cur.transport.url !== sp.url;
          entry = {
            ...cur,
            enabled: sp.enabled,
            transport: { type: "http", url: sp.url },
            ...(moved ? { auth: { type: "none" as const } } : {}),
            origin,
          };
          if (JSON.stringify(entry) !== JSON.stringify(cur)) {
            let rel: (() => void) | undefined;
            try {
              if (moved) {
                const d = await this.#beginDetach(entry.id, () => ({ headers: {}, env: {} }));
                rel = d.release;
                if (d.revoked) toRevoke.push(d.revoked);
              }
              const fresh =
                moved ||
                !isDeepStrictEqual(cur.origin?.headers, origin.headers) ||
                (sp.enabled && !cur.enabled);
              await this.#catalog.put(entry);
              if (fresh) this.#renewed(entry);
              changed = true;
            } finally {
              rel?.();
            }
          }
        });
      }
      let bySrv = made.get(sp.pluginId);
      if (!bySrv) {
        bySrv = new Map();
        made.set(sp.pluginId, bySrv);
      }
      bySrv.set(sp.server, entry.id);
    }
    for (const gone of mine.values()) {
      const r = await this.#serial(gone.id, () => this.#dropLocked(gone));
      if (r) toRevoke.push(r);
      changed = true;
    }
    if (changed) this.#changed();
    return { made, toRevoke };
  }

  #renewed = (e: S.CatalogEntry): void => {
    this.#reset(e.id);
    if (e.enabled && e.origin) void this.#probe(e.id);
  };

  #needsSignIn(id: string, gen: number, server: string): Promise<void> {
    if (gen !== this.#gen(id)) return Promise.resolve();
    const run = this.#syncing.then(() =>
      this.#serial(id, async () => {
        if (gen !== this.#gen(id)) return;
        const e = await this.#catalog.get(id);
        if (!e?.origin || e.auth.type !== "none" || serverOf(e) !== server) return;
        if (
          requiredBy(e.origin.headers).length > 0 ||
          Object.keys(e.origin.headers).some((n) => n.toLowerCase() === "authorization")
        )
          return;
        await this.#catalog.put({ ...e, auth: { type: "oauth" } });
        this.#reset(id);
        this.#changed();
      }),
    );
    this.#syncing = run.catch(() => undefined);
    return run;
  }

  async #probe(id: string): Promise<void> {
    const gen = this.#gen(id);
    try {
      const e = await this.#catalog.get(id);
      if (!e?.origin || e.transport.type !== "http") return;
      const [server, hdrs] = [
        serverOf(e),
        filled(e.origin.headers, (await this.#vault.get(id)).env),
      ];
      if (!hdrs) return;
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "cycle", version: "1" },
        },
      });
      const res = await this.#fetch(e.transport.url, {
        method: "POST",
        headers: {
          ...hdrs,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 401) await this.#needsSignIn(id, gen, server);
    } catch {}
  }

  async serversFor(
    sid: string,
    cwd: string,
    taken: ReadonlySet<string>,
    agentId?: string,
    origin?: P.SessionOrigin,
  ): Promise<McpServer[]> {
    if (this.#closed) return [];
    this.release(sid);
    const token = Symbol();
    this.#pendingSessions.set(sid, token);
    try {
      const nameOf = (e: S.CatalogEntry) => e.origin?.agentName ?? e.name;
      const entries = (await this.#catalog.list()).filter(
        (e) =>
          e.enabled &&
          !taken.has(nameOf(e)) &&
          (!e.origin || e.origin.agentId === "cycle" || e.origin.agentId === agentId),
      );
      const wt = Boolean(
        this.#worktrees &&
          agentId &&
          this.#worktrees.agents.has(agentId) &&
          !taken.has(W.WORKTREE_SERVER_NAME) &&
          (await repositoryOf(cwd)),
      );
      const docsHost = this.#documents;
      const docsEpoch = this.#documentsEpoch;
      const wantDocs = Boolean(
        docsHost &&
          origin?.kind !== "loop" &&
          !taken.has(D.DOCUMENTS_SERVER_NAME) &&
          !entries.some((e) => nameOf(e) === D.DOCUMENTS_SERVER_NAME),
      );
      const ticketsHost = this.#tickets;
      const ticketsEpoch = this.#ticketsEpoch;
      const wantTickets = Boolean(
        ticketsHost &&
          origin?.kind !== "loop" &&
          !taken.has(T.TICKETS_SERVER_NAME) &&
          !entries.some((e) => nameOf(e) === T.TICKETS_SERVER_NAME),
      );
      const [docs, tickets] = await Promise.all([
        wantDocs && docsHost?.canExpose
          ? this.#checkCanExpose(docsHost, sid, cwd)
              .then((ok) => ok && this.#documentsEpoch === docsEpoch)
              .catch(() => false)
          : Promise.resolve(wantDocs),
        wantTickets && ticketsHost?.canExpose
          ? this.#checkCanExpose(ticketsHost, sid, cwd)
              .then((ok) => ok && this.#ticketsEpoch === ticketsEpoch)
              .catch(() => false)
          : Promise.resolve(wantTickets),
      ]);
      if (this.#closed || this.#pendingSessions.get(sid) !== token) return [];
      if (entries.length === 0 && !wt && !docs && !tickets) return [];
      this.#gateway ??= McpGateway.start((s, c, r) => this.#forward(s, c, r));
      this.#sessions.set(sid, { cwd, bridges: new Map(), starting: new Map(), active: true });
      const key = this.#gateway.grant(sid, [
        ...entries.map((e) => e.id),
        ...(wt ? [W.WORKTREE_CONNECTOR_ID] : []),
        ...(docs ? [D.DOCUMENTS_CONNECTOR_ID] : []),
        ...(tickets ? [T.TICKETS_CONNECTOR_ID] : []),
      ]);
      const [gw, headers] = [this.#gateway, [{ name: "Authorization", value: `Bearer ${key}` }]];
      const mk = (name: string, id: string): McpServer =>
        ({ type: "http", name, url: gw.endpoint(id), headers }) as McpServer;
      return [
        ...(wt ? [mk(W.WORKTREE_SERVER_NAME, W.WORKTREE_CONNECTOR_ID)] : []),
        ...(docs ? [mk(D.DOCUMENTS_SERVER_NAME, D.DOCUMENTS_CONNECTOR_ID)] : []),
        ...(tickets ? [mk(T.TICKETS_SERVER_NAME, T.TICKETS_CONNECTOR_ID)] : []),
        ...entries.map((e) => mk(nameOf(e), e.id)),
      ];
    } finally {
      if (this.#pendingSessions.get(sid) === token) this.#pendingSessions.delete(sid);
    }
  }

  async #checkCanExpose(
    host: Pick<D.DocumentsHost, "canExpose" | "canExposeFallback">,
    sid: string,
    cwd: string,
  ): Promise<boolean> {
    const canExpose = host.canExpose;
    if (!canExpose) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = Promise.resolve()
      .then(() => canExpose(sid, cwd))
      .catch(() => false);
    const timeoutFallback = host.canExposeFallback ?? false;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(timeoutFallback), this.#canExposeTimeoutMs);
    });
    try {
      return await Promise.race([check, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  release(sid: string): void {
    this.#pendingSessions.delete(sid);
    this.#gateway?.revoke(sid);
    const slot = this.#sessions.get(sid);
    if (!slot) return;
    slot.active = false;
    this.#sessions.delete(sid);
    slot.starting.clear();
    for (const b of slot.bridges.values()) b.stop();
    slot.bridges.clear();
  }

  close(): void {
    this.#closed = true;
    this.#pendingSessions.clear();
    for (const sid of [...this.#sessions.keys()]) this.release(sid);
    this.#gateway?.stop();
    this.#gateway = undefined;
  }

  #stopBridges(cid: string): void {
    this.#bridgeEpochs.set(cid, this.#bridgeEpoch(cid) + 1);
    for (const slot of this.#sessions.values()) {
      slot.starting.delete(cid);
      slot.bridges.get(cid)?.stop();
      slot.bridges.delete(cid);
    }
  }

  #holdBridges = (cid: string): (() => void) => {
    const release = holdCount(this.#stopping, cid, () => this.#stopBridges(cid));
    this.#stopBridges(cid);
    return release;
  };

  async #forward(sid: string, cid: string, req: Request): Promise<Response> {
    if (cid === W.WORKTREE_CONNECTOR_ID && this.#worktrees)
      return W.handleWorktreeMcp(this.#worktrees.host, sid, req);
    if (cid === D.DOCUMENTS_CONNECTOR_ID) return D.handleDocumentsMcp(this.#documents, sid, req);
    if (cid === T.TICKETS_CONNECTOR_ID) return T.handleTicketsMcp(this.#tickets, sid, req);
    const [gen, e] = [this.#gen(cid), await this.#catalog.get(cid)];
    if (!e?.enabled) return new Response("Not found", { status: 404 });
    if (e.transport.type === "stdio") return this.#stdio(sid, e, e.transport, gen, req);
    const [url, held, origin] = [e.transport.url, await hold(req), e.origin];
    const credsOf = (c: S.Credentials): Record<string, string> => ({
      ...(origin ? filled(origin.headers, c.env) : {}),
      ...c.headers,
      ...(c.oauth?.tokens ? { Authorization: `Bearer ${c.oauth.tokens.accessToken}` } : {}),
    });
    let creds = await this.#vault.get(e.id);
    if (this.#gen(e.id) !== gen) return new Response("The connector changed", { status: 502 });
    if (origin && !filled(origin.headers, creds.env))
      return new Response("Set this connector's values in Cycle", { status: 401 });
    let res: Response;
    try {
      res = await send(this.#fetch, url, held, credsOf(creds));
      if (res.status === 401 && e.auth.type === "oauth") {
        await res.body?.cancel().catch(() => undefined);
        if ((await this.#refresh(e.id, creds)) && this.#gen(e.id) === gen) {
          creds = await this.#vault.get(e.id);
          res =
            this.#gen(e.id) === gen
              ? await send(this.#fetch, url, held, credsOf(creds))
              : new Response("Sign in to this connector in Cycle", { status: 401 });
        } else res = new Response("Sign in to this connector in Cycle", { status: 401 });
      }
    } catch {
      if (!held.signal.aborted)
        this.#setRuntime(e.id, gen, { state: "error", reason: "unreachable" });
      return new Response("The connector could not be reached", { status: 502 });
    }
    if (res.status === 401 && origin && e.auth.type === "none")
      await this.#needsSignIn(e.id, gen, serverOf(e));
    if (res.status === 401 || res.status === 403)
      this.#setRuntime(
        e.id,
        gen,
        e.auth.type === "oauth"
          ? { state: "needs_auth" }
          : { state: "error", reason: "auth_failed" },
      );
    else if (res.status < 500) this.#setRuntime(e.id, gen, undefined);
    return res;
  }

  #startStdio(slot: Slot, cid: string, t: StdioTransport, gen: number): Promise<StdioStart> {
    const ex = slot.starting.get(cid);
    if (ex) return ex;
    if ((this.#stopping.get(cid) ?? 0) > 0)
      return Promise.resolve({
        ok: false,
        status: 502,
        message: "The connector changed while starting",
      });
    const bEpoch = this.#bridgeEpoch(cid);
    const pending = (async (): Promise<StdioStart> => {
      const [creds, cur] = [await this.#vault.get(cid), await this.#catalog.get(cid)];
      if (!slot.active) return { ok: false, status: 401, message: "Unauthorized" };
      if (!cur?.enabled || cur.transport.type !== "stdio")
        return { ok: false, status: 404, message: "Not found" };
      if (
        (this.#stopping.get(cid) ?? 0) > 0 ||
        this.#gen(cid) !== gen ||
        this.#bridgeEpoch(cid) !== bEpoch
      )
        return { ok: false, status: 502, message: "The connector changed while starting" };
      const env: Record<string, string> = {};
      for (const n of STDIO_ENV_ALLOWLIST) if (this.#env[n] !== undefined) env[n] = this.#env[n];
      Object.assign(env, creds.env);
      let spawned: ReturnType<Spawn>;
      try {
        spawned = this.#spawn([t.command, ...t.args], { cwd: t.cwd ?? slot.cwd, env });
      } catch {
        this.#setRuntime(cid, gen, { state: "error", reason: "spawn_failed" });
        return { ok: false, status: 502, message: "The connector could not be started" };
      }
      const started = new StdioBridge(spawned, (failed) => {
        if (slot.bridges.get(cid) === started) slot.bridges.delete(cid);
        if (failed) this.#setRuntime(cid, gen, { state: "error", reason: "spawn_failed" });
      });
      slot.bridges.set(cid, started);
      return { ok: true, bridge: started };
    })().finally(() => {
      if (slot.starting.get(cid) === pending) slot.starting.delete(cid);
    });
    slot.starting.set(cid, pending);
    return pending;
  }

  async #stdio(
    sid: string,
    e: S.CatalogEntry,
    t: StdioTransport,
    gen: number,
    req: Request,
  ): Promise<Response> {
    const slot = this.#sessions.get(sid);
    if (!slot?.active) return new Response("Unauthorized", { status: 401 });
    let bridge = slot.bridges.get(e.id);
    if (!bridge) {
      const s = await this.#startStdio(slot, e.id, t, gen);
      if (!s.ok) return new Response(s.message, { status: s.status });
      bridge = s.bridge;
    }
    const res = await bridge.handle(req);
    if (res.ok) this.#setRuntime(e.id, gen, undefined);
    return res;
  }
}
