import { createAdminMcp } from "./admin-mcp.ts";
import {
  type Authenticator,
  createAuthenticator,
  isPrivilegedLoopScope,
  requireAuth,
} from "./auth.ts";
import type { GatewayConfig } from "./config.ts";
import { createDocumentsApi } from "./documents.ts";
import { createS3ObjectStoreFromEnv, type ObjectStore } from "./documents-objects.ts";
import { buildProjectScope, isVisibleInScope } from "./documents-scope.ts";
import { forbidden, json, kv, methodNotAllowed } from "./http.ts";
import type { SigningKey } from "./keys.ts";
import * as LC from "./loop-control.ts";
import * as LE from "./loop-executor.ts";
import { createModelsProxy, type RequestTimeoutControl } from "./models/proxy.ts";
import { type BrokerFetch, createOidcBroker } from "./oidc-broker.ts";
import type { GatewayStore } from "./store/types.ts";
import { createTokensApi } from "./tokens.ts";
import { createWebSession } from "./web-session.ts";
import { createWebStatic } from "./web-static.ts";

const SEC = Object.entries(
  kv("x-content-type-options:nosniff,referrer-policy:no-referrer,x-frame-options:DENY"),
);
const sec = (res: Response): Response => {
  for (const [k, v] of SEC) if (!res.headers.has(k)) res.headers.set(k, v);
  return res;
};
type Stoppable = { stop(closeActiveConnections?: boolean): Promise<void> | void };
export async function stopServerGracefully(server: Stoppable, graceMs = 5_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dl = new Promise<"to">((r) => {
    timer = setTimeout(() => r("to"), graceMs);
  });
  const out = await Promise.race([Promise.resolve(server.stop(false)).then(() => "ok"), dl]);
  clearTimeout(timer);
  if (out === "to") await server.stop(true);
}
export type GatewayServerControl = RequestTimeoutControl & Partial<LE.WebSocketUpgradeServer>;
type FetchFn = (req: Request, server?: GatewayServerControl) => Promise<Response>;
type Deps0 = { config: GatewayConfig; store: GatewayStore; key: SigningKey };
type BaseDeps = Deps0 & {
  fetch?: BrokerFetch;
  now?: () => number;
  documentsObjectStore?: ObjectStore;
  env?: Record<string, string | undefined>;
};
type HExtra = { auth?: Authenticator; loop?: LC.LoopControlPlane; executorHub?: LE.ExecutorHub };
type LoopExtra = Omit<LC.LoopControlPlaneOptions, "dataDir" | "sharedClient" | "store">;
type AppDeps = BaseDeps & { executorHeartbeatMs?: number; loopOptions?: LoopExtra };
export type GatewayApp = Awaited<ReturnType<typeof createGatewayApp>>;

export function createGatewayHandler(deps: BaseDeps & HExtra): FetchFn {
  const { config, store, key, executorHub, loop = LC.createUnconfiguredLoopControlPlane() } = deps;
  const nowOpt = deps.now ? { now: deps.now } : {};
  const auth =
    deps.auth ??
    createAuthenticator({
      store,
      key,
      baseUrl: config.baseUrl,
      webSessionTtlMs: config.web.sessionTtlMs,
      ...nowOpt,
    });
  const [broker, tokens] = [createOidcBroker(deps), createTokensApi({ store, auth })];
  const webSession = createWebSession(deps);
  const webStatic = config.webApp
    ? createWebStatic({ basePath: config.basePath, webApp: config.webApp })
    : null;
  const bfOpt = config.bifrost ? { bifrost: config.bifrost } : {};
  const fOpt = deps.fetch ? { fetch: deps.fetch } : {};
  const models = createModelsProxy({ auth, ...bfOpt, ...fOpt, ...nowOpt });
  const documents = config.documents
    ? createDocumentsApi({
        store,
        auth,
        objectStore:
          deps.documentsObjectStore ?? createS3ObjectStoreFromEnv(config.documents, deps.env),
        maxBytes: config.documents.maxBytes,
      })
    : null;
  const listConnectedExecutors = () => executorHub?.listConnectedExecutors() ?? [];
  const exOpt = executorHub
    ? { listConnectedExecutors, onMutate: () => executorHub.revalidate() }
    : {};
  const degOpt = deps.loop ? { listDegradedProjects: () => loop.degradedProjects() } : {};
  const mcp = createAdminMcp({ store, auth, ...exOpt, ...degOpt, ...fOpt, loop });
  const handleProjects = (req: Request, path: string): Response | null => {
    if (path !== "/v1/projects") return null;
    const ctx = requireAuth(req, auth, { allowWebCookie: req.method === "GET" });
    if (ctx instanceof Response) return ctx;
    if (ctx.scopes?.some(isPrivilegedLoopScope)) return forbidden();
    if (req.method !== "GET") return methodNotAllowed("GET");
    const scope = buildProjectScope(store, ctx.user);
    const projects = store
      .listProjects()
      .filter((p) => isVisibleInScope(scope, { projectKey: p.key }))
      .map((p) => ({
        key: p.key,
        name: p.name,
        repo: { forge: p.repo.forge, url: p.repo.url },
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      }));
    return json(200, { projects });
  };
  const { basePath } = config;
  return async (req, server) => {
    try {
      const { pathname } = new URL(req.url);
      if (pathname === `/.well-known/oauth-authorization-server${basePath}`) {
        return sec(
          (await broker.handle(req, "/.well-known/oauth-authorization-server")) ??
            json(404, { error: "not_found" }),
        );
      }
      if (basePath && pathname !== basePath && !pathname.startsWith(`${basePath}/`))
        return sec(json(404, { error: "not_found" }));
      const path = pathname.slice(basePath.length) || "/";
      if (path === "/health") {
        const ok = req.method === "GET" || req.method === "HEAD";
        return sec(ok ? json(200, { ok: true }) : methodNotAllowed("GET, HEAD"));
      }
      if (executorHub) {
        const srv = server?.upgrade ? (server as LE.WebSocketUpgradeServer) : undefined;
        const up = executorHub.handleUpgrade(req, path, srv);
        if (up === "upgraded") return undefined as unknown as Response;
        if (up) return sec(up);
      }
      const r0 =
        (await mcp.handle(req, path)) ??
        (await broker.handle(req, path)) ??
        (await webSession.handle(req, path));
      const r1 =
        r0 ??
        (await tokens.handle(req, path)) ??
        handleProjects(req, path) ??
        (await models.handle(req, path, server));
      const r2 =
        r1 ??
        (documents ? await documents.handle(req, path) : null) ??
        (webStatic ? webStatic.handle(req, path) : null);
      return sec(
        r2 ?? (await loop.handleRpc(req, path, auth)) ?? json(404, { error: "not_found" }),
      );
    } catch {
      console.error("gateway request failed");
      return sec(json(500, { error: "server_error" }));
    }
  };
}
export async function createGatewayApp(deps: AppDeps) {
  const { config, store, key, executorHeartbeatMs: hb } = deps;
  const documentsObjectStore = config.documents
    ? (deps.documentsObjectStore ?? createS3ObjectStoreFromEnv(config.documents, deps.env))
    : undefined;
  const nowOpt = deps.now ? { now: deps.now } : {};
  const auth = createAuthenticator({
    store,
    key,
    baseUrl: config.baseUrl,
    webSessionTtlMs: config.web.sessionTtlMs,
    ...nowOpt,
  });
  const hbOpt = hb !== undefined ? { heartbeatMs: hb } : {};
  const executorHub = LE.createExecutorHub({ store, auth, ...nowOpt, ...hbOpt });
  const sc = executorHub.sharedClient;
  const docsOpt = documentsObjectStore ? { documentsObjectStore } : {};
  const lOpts = {
    dataDir: config.dataDir,
    store,
    sharedClient: sc,
    ...docsOpt,
    ...deps.loopOptions,
  };
  const uncfg = LC.createUnconfiguredLoopControlPlane;
  const loop = config.loopEnabled ? await LC.createLoopControlPlane(lOpts) : uncfg();
  const fetch = createGatewayHandler({ ...deps, ...docsOpt, auth, loop, executorHub });
  const close = async () => {
    loop.stop();
    await executorHub.close();
    await loop.close();
  };
  return { fetch, websocket: executorHub.websocket, loop, executorHub, close };
}
