import { createAdminMcp } from "./admin-mcp.ts";
import { createAuthenticator } from "./auth.ts";
import type { GatewayConfig } from "./config.ts";
import type { SigningKey } from "./keys.ts";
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

/** Returns the fetch handler: strips basePath, routes, sanitises errors. */
export function createGatewayHandler(deps: {
  config: GatewayConfig;
  store: GatewayStore;
  key: SigningKey;
  fetch?: BrokerFetch;
  now?: () => number;
}): (request: Request, server?: RequestTimeoutControl) => Promise<Response> {
  const { config, store, key } = deps;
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
  const mcp = createAdminMcp({ store, auth });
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
        return withHeaders(
          new Response(JSON.stringify({ ok: true }), {
            headers: { "content-type": "application/json", "cache-control": "no-store" },
          }),
        );
      }
      const res =
        (await broker.handle(request, path)) ??
        (await tokens.handle(request, path)) ??
        (await models.handle(request, path, server)) ??
        (await mcp.handle(request, path)) ??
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
