import type { WebSocketHandler } from "bun";
import { createAdminMcp } from "./admin-mcp.ts";
import { createAuthenticator } from "./auth.ts";
import type { GatewayConfig } from "./config.ts";
import type { SigningKey } from "./keys.ts";
import {
  createLoopControlPlane,
  createUnconfiguredLoopControlPlane,
  type LoopControlPlane,
  type LoopControlPlaneOptions,
} from "./loop-control.ts";
import {
  createExecutorHub,
  type ExecutorHub,
  type ExecutorWsData,
  type WebSocketUpgradeServer,
} from "./loop-executor.ts";
import { createModelsProxy, type RequestTimeoutControl } from "./models/proxy.ts";
import { type BrokerFetch, createOidcBroker } from "./oidc-broker.ts";
import type { GatewayStore } from "./store/types.ts";
import { createTokensApi } from "./tokens.ts";

const securityHeaders = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

function withHeaders(res: Response): Response {
  for (const [k, v] of Object.entries(securityHeaders))
    if (!res.headers.has(k)) res.headers.set(k, v);
  return res;
}

const notFound = () =>
  new Response(JSON.stringify({ error: "not_found" }), {
    status: 404,
    headers: { "content-type": "application/json" },
  });

/**
 * Stops listening for new requests and waits up to `graceMs` for in-flight requests to drain,
 * then forcefully closes remaining connections (such as long-lived SSE streams) so shutdown
 * finishes cleanly before the container stop grace period expires.
 */
export async function stopServerGracefully(
  server: { stop(closeActiveConnections?: boolean): Promise<void> | void },
  graceMs = 5_000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const graceful = Promise.resolve(server.stop(false));
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, graceMs);
  });
  await Promise.race([graceful, deadline]);
  if (timer !== undefined) clearTimeout(timer);
  if (timedOut) {
    await server.stop(true);
  }
}

export type GatewayServerControl = RequestTimeoutControl & Partial<WebSocketUpgradeServer>;

/** Returns the fetch handler: strips basePath, routes, sanitises errors. */
export function createGatewayHandler(deps: {
  config: GatewayConfig;
  store: GatewayStore;
  key: SigningKey;
  fetch?: BrokerFetch;
  now?: () => number;
  loop?: LoopControlPlane;
  executorHub?: ExecutorHub;
}): (request: Request, server?: GatewayServerControl) => Promise<Response> {
  const { config, store, key, executorHub } = deps;
  const loop = deps.loop ?? createUnconfiguredLoopControlPlane();
  const auth = createAuthenticator({
    store,
    key,
    baseUrl: config.baseUrl,
    ...(deps.now ? { now: deps.now } : {}),
  });
  const broker = createOidcBroker(deps);
  const tokens = createTokensApi({ store, auth });
  const models = createModelsProxy({
    auth,
    ...(config.bifrost ? { bifrost: config.bifrost } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });
  const mcp = createAdminMcp({
    store,
    auth,
    ...(executorHub ? { listConnectedExecutors: () => executorHub.listConnectedExecutors() } : {}),
    ...(deps.loop ? { listDegradedProjects: () => loop.degradedProjects() } : {}),
    loop,
  });
  const { basePath } = config;

  return async (request, server) => {
    try {
      const { pathname } = new URL(request.url);
      if (basePath !== "" && pathname !== basePath && !pathname.startsWith(`${basePath}/`))
        return withHeaders(notFound());
      const path = pathname.slice(basePath.length) || "/";
      if (path === "/health") {
        if (request.method !== "GET" && request.method !== "HEAD")
          return withHeaders(new Response(null, { status: 405, headers: { allow: "GET, HEAD" } }));
        const degraded = loop.degradedProjects();
        return withHeaders(
          new Response(
            JSON.stringify(
              degraded.length > 0 ? { ok: true, degradedProjects: degraded } : { ok: true },
            ),
            {
              headers: { "content-type": "application/json", "cache-control": "no-store" },
            },
          ),
        );
      }
      if (executorHub !== undefined) {
        const upgrade = executorHub.handleUpgrade(
          request,
          path,
          server?.upgrade ? (server as WebSocketUpgradeServer) : undefined,
        );
        if (upgrade === "upgraded") {
          return undefined as unknown as Response;
        }
        if (upgrade !== null) return withHeaders(upgrade);
      }
      const mcpRes = await mcp.handle(request, path);
      if (mcpRes !== null) {
        // Re-check live executor sessions immediately after admin MCP mutations (revoke_token, set_user_status, etc.).
        if (request.method === "POST") executorHub?.revalidate();
        return withHeaders(mcpRes);
      }
      const res =
        (await broker.handle(request, path)) ??
        (await tokens.handle(request, path)) ??
        (await models.handle(request, path, server)) ??
        (await loop.handleRpc(request, path, auth)) ??
        notFound();
      return withHeaders(res);
    } catch {
      // Never echo internals (or anything from the request) to the client.
      console.error("gateway request failed");
      return withHeaders(
        new Response(JSON.stringify({ error: "server_error" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      );
    }
  };
}

export type GatewayApp = {
  fetch: (request: Request, server?: GatewayServerControl) => Promise<Response>;
  websocket: WebSocketHandler<ExecutorWsData>;
  loop: LoopControlPlane;
  executorHub: ExecutorHub;
  close(): Promise<void>;
};

/** Full gateway runtime including the reverse WebSocket executor hub and embedded Loop control plane (CYC-595). */
export async function createGatewayApp(deps: {
  config: GatewayConfig;
  store: GatewayStore;
  key: SigningKey;
  fetch?: BrokerFetch;
  now?: () => number;
  executorHeartbeatMs?: number;
  loopOptions?: Omit<LoopControlPlaneOptions, "dataDir" | "sharedClient" | "store">;
}): Promise<GatewayApp> {
  const auth = createAuthenticator({
    store: deps.store,
    key: deps.key,
    baseUrl: deps.config.baseUrl,
    ...(deps.now ? { now: deps.now } : {}),
  });
  const executorHub = createExecutorHub({
    store: deps.store,
    auth,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.executorHeartbeatMs !== undefined ? { heartbeatMs: deps.executorHeartbeatMs } : {}),
  });
  const loop = !deps.config.loopEnabled
    ? createUnconfiguredLoopControlPlane()
    : await createLoopControlPlane({
        dataDir: deps.config.dataDir,
        store: deps.store,
        sharedClient: executorHub.sharedClient,
        ...(deps.loopOptions ?? {}),
      });
  const handler = createGatewayHandler({
    config: deps.config,
    store: deps.store,
    key: deps.key,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    loop,
    executorHub,
  });
  return {
    fetch: handler,
    websocket: executorHub.websocket,
    loop,
    executorHub,
    async close() {
      loop.stop();
      await executorHub.close();
      await loop.close();
    },
  };
}
