import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";
import { generateSigningKey } from "../src/keys.ts";
import { sha256Hex } from "../src/oidc-broker.ts";
import { createGatewayHandler, stopServerGracefully } from "../src/server.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";

let store: SqliteGatewayStore;
let handler: ReturnType<typeof createGatewayHandler>;
const ORIGIN = "https://cycle.test";

const env = (base: string, extra: Record<string, string> = {}) => ({
  CYCLE_GATEWAY_BASE_URL: base,
  CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://auth.test/application/o/cycle-gateway/",
  CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
  CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "secret",
  ...extra,
});

const make = (base: string, extra: Record<string, string> = {}) => {
  store = new SqliteGatewayStore(":memory:");
  handler = createGatewayHandler({
    config: loadConfig(env(base, extra), { mkdir: false }),
    store,
    key: generateSigningKey(),
  });
};
beforeEach(() => make(`${ORIGIN}/gateway`));
afterEach(() => store.close());

describe("routing under /gateway", () => {
  test("health and discovery live under the prefix only", async () => {
    const ok = await handler(new Request(`${ORIGIN}/gateway/health`));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await handler(new Request(`${ORIGIN}/health`))).status).toBe(404);
    expect((await handler(new Request(`${ORIGIN}/gatewayx/health`))).status).toBe(404);
    const disco = (await (
      await handler(new Request(`${ORIGIN}/gateway/.well-known/openid-configuration`))
    ).json()) as { issuer: string; token_endpoint: string };
    expect(disco.issuer).toBe(`${ORIGIN}/gateway`);
    expect(disco.token_endpoint).toBe(`${ORIGIN}/gateway/oauth/token`);
    for (const path of [
      "/.well-known/oauth-authorization-server/gateway",
      "/gateway/.well-known/oauth-authorization-server",
    ]) {
      const response = await handler(new Request(`${ORIGIN}${path}`));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        issuer: `${ORIGIN}/gateway`,
        token_endpoint: `${ORIGIN}/gateway/oauth/token`,
        token_endpoint_auth_methods_supported: ["none"],
      });
      expect((await handler(new Request(`${ORIGIN}${path}`, { method: "POST" }))).status).toBe(405);
    }
    expect(
      (await handler(new Request(`${ORIGIN}/.well-known/oauth-authorization-server/gatewayx`)))
        .status,
    ).toBe(404);
    expect((await handler(new Request(`${ORIGIN}/gateway/nope`))).status).toBe(404);
  });

  test("/v1 and /mcp are routed and authenticated", async () => {
    expect((await handler(new Request(`${ORIGIN}/gateway/v1/me`))).status).toBe(401);
    const post = await handler(
      new Request(`${ORIGIN}/gateway/mcp`, { method: "POST", body: "{}" }),
    );
    expect(post.status).toBe(401);
    const u = store.upsertIdentityUser({
      provider: "authentik",
      subject: "s",
      email: "a@x.io",
      name: "a",
      adminEmails: ["a@x.io"],
    });
    store.mintGatewayTokenReplacingLabel({
      userId: u.id,
      label: "l",
      tokenHash: sha256Hex("cyc_gw_abc"),
      scopes: [],
    });
    const res = await handler(
      new Request(`${ORIGIN}/gateway/mcp`, {
        method: "POST",
        headers: { authorization: "Bearer cyc_gw_abc" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });

  test("model proxy routes live under /gateway, return 503 when unconfigured, and proxy Bifrost when configured", async () => {
    const u = store.upsertIdentityUser({
      provider: "authentik",
      subject: "s-models",
      email: "models@x.io",
      name: "Models User",
      adminEmails: [],
    });
    store.mintGatewayTokenReplacingLabel({
      userId: u.id,
      label: "desktop",
      tokenHash: sha256Hex("cyc_gw_models"),
      scopes: [],
    });

    // Without CYCLE_GATEWAY_BIFROST_URL, /v1/models returns 503 with security headers
    const unconfigured = await handler(
      new Request(`${ORIGIN}/gateway/v1/models`, {
        headers: { authorization: "Bearer cyc_gw_models" },
      }),
    );
    expect(unconfigured.status).toBe(503);
    expect(unconfigured.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await unconfigured.json()).toMatchObject({
      error: { type: "models_not_configured" },
    });
    expect((await handler(new Request(`${ORIGIN}/v1/models`))).status).toBe(404);

    // With CYCLE_GATEWAY_BIFROST_URL, /v1/models and /v1/responses proxy to Bifrost end-to-end
    const mockBifrost = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url);
        if (pathname === "/v1/models") {
          return Response.json({
            data: [{ id: "magpie/gpt-6.1-sol", owned_by: "codex", context_length: 500_000 }],
          });
        }
        if (pathname === "/v1/responses") {
          return new Response('data: {"type":"response.completed"}\n\n', {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      store.close();
      make(`${ORIGIN}/gateway`, {
        CYCLE_GATEWAY_BIFROST_URL: `http://127.0.0.1:${mockBifrost.port}`,
        CYCLE_GATEWAY_BIFROST_API_KEY: "bf-server-test-key",
      });
      const u2 = store.upsertIdentityUser({
        provider: "authentik",
        subject: "s-models-2",
        email: "models2@x.io",
        name: "Models User 2",
        adminEmails: [],
      });
      store.mintGatewayTokenReplacingLabel({
        userId: u2.id,
        label: "desktop",
        tokenHash: sha256Hex("cyc_gw_models2"),
        scopes: [],
      });

      const listRes = await handler(
        new Request(`${ORIGIN}/gateway/v1/models`, {
          headers: { authorization: "Bearer cyc_gw_models2" },
        }),
      );
      expect(listRes.status).toBe(200);
      expect(listRes.headers.get("x-content-type-options")).toBe("nosniff");
      const listJson = (await listRes.json()) as {
        object: string;
        data: { id: string; cycle: { vendor: string } }[];
      };
      expect(listJson.object).toBe("list");
      expect(listJson.data[0]?.id).toBe("magpie/gpt-6.1-sol");
      expect(listJson.data[0]?.cycle.vendor).toBe("openai");

      const sseRes = await handler(
        new Request(`${ORIGIN}/gateway/v1/responses`, {
          method: "POST",
          headers: {
            authorization: "Bearer cyc_gw_models2",
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "magpie/gpt-6.1-sol", stream: true, input: [] }),
        }),
      );
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toBe("text/event-stream");
      expect(sseRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await sseRes.text()).toContain("response.completed");

      // Per-request server.timeout: disabled (0) on authenticated inference routes, bounded on /v1/models, untouched on others/unauth
      const timeoutCalls: { path: string; seconds: number }[] = [];
      const mockServer = {
        timeout(req: Request, seconds: number) {
          timeoutCalls.push({ path: new URL(req.url).pathname, seconds });
        },
      };
      await handler(new Request(`${ORIGIN}/gateway/health`), mockServer);
      await handler(
        new Request(`${ORIGIN}/gateway/v1/responses`, { method: "POST", body: "{}" }),
        mockServer,
      );
      expect(timeoutCalls).toEqual([]);

      await handler(
        new Request(`${ORIGIN}/gateway/v1/models`, {
          headers: { authorization: "Bearer cyc_gw_models2" },
        }),
        mockServer,
      );
      await handler(
        new Request(`${ORIGIN}/gateway/v1/responses`, {
          method: "POST",
          headers: {
            authorization: "Bearer cyc_gw_models2",
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "magpie/gpt-6.1-sol", stream: false, input: [] }),
        }),
        mockServer,
      );
      await handler(
        new Request(`${ORIGIN}/gateway/v1/chat/completions`, {
          method: "POST",
          headers: {
            authorization: "Bearer cyc_gw_models2",
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", stream: false, messages: [] }),
        }),
        mockServer,
      );
      expect(timeoutCalls).toEqual([
        { path: "/gateway/v1/models", seconds: 20 },
        { path: "/gateway/v1/responses", seconds: 0 },
        { path: "/gateway/v1/chat/completions", seconds: 0 },
      ]);
    } finally {
      mockBifrost.stop(true);
    }
  });

  test("real Bun.serve disables per-request idle timeout for streaming inference and propagates client abort", async () => {
    let resolveUpstreamAborted!: () => void;
    const upstreamAborted = new Promise<boolean>((resolve) => {
      resolveUpstreamAborted = () => resolve(true);
    });

    const mockBifrost = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 30,
      async fetch(req) {
        const body = (await req.json()) as { mode?: string };
        const encoder = new TextEncoder();
        if (body.mode === "slow") {
          await Bun.sleep(15);
          return new Response('data: {"delta":"after-pause"}\n\n', {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        req.signal.addEventListener("abort", () => resolveUpstreamAborted());
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"delta":"start"}\n\n'));
          },
          cancel() {
            resolveUpstreamAborted();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    let gatewayServer: ReturnType<typeof Bun.serve> | null = null;
    try {
      store.close();
      store = new SqliteGatewayStore(":memory:");
      const u = store.upsertIdentityUser({
        provider: "authentik",
        subject: "s-bun-serve",
        email: "bun@x.io",
        name: "Bun Serve User",
        adminEmails: [],
      });
      store.mintGatewayTokenReplacingLabel({
        userId: u.id,
        label: "desktop",
        tokenHash: sha256Hex("cyc_gw_bun_serve"),
        scopes: [],
      });

      const gwHandler = createGatewayHandler({
        config: loadConfig(
          env("http://127.0.0.1/gateway", {
            CYCLE_GATEWAY_BIFROST_URL: `http://127.0.0.1:${mockBifrost.port}`,
            CYCLE_GATEWAY_BIFROST_API_KEY: "bf-real-serve-key",
          }),
          { mkdir: false },
        ),
        store,
        key: generateSigningKey(),
      });

      const seenTimeouts: number[] = [];
      gatewayServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 1,
        fetch(req, srv) {
          const orig = srv.timeout.bind(srv);
          const wrapped = Object.assign(Object.create(srv) as typeof srv, {
            timeout(r: Request, s: number) {
              seenTimeouts.push(s);
              orig(r, s);
            },
          });
          return gwHandler(req, wrapped);
        },
      });
      const gwBase = `http://127.0.0.1:${gatewayServer.port}/gateway`;

      const slowRes = await fetch(`${gwBase}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: "Bearer cyc_gw_bun_serve",
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "magpie/gpt-6.1-sol", stream: true, mode: "slow" }),
      });
      expect(slowRes.status).toBe(200);
      expect(await slowRes.text()).toContain("after-pause");
      expect(seenTimeouts).toContain(0);

      // 2. Client disconnect aborts/cancels the upstream Bifrost stream
      const ac = new AbortController();
      const abortRes = await fetch(`${gwBase}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: "Bearer cyc_gw_bun_serve",
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "magpie/gpt-6.1-sol", stream: true, mode: "hang" }),
        signal: ac.signal,
      });
      expect(abortRes.status).toBe(200);
      const reader = abortRes.body?.getReader();
      expect(reader).toBeDefined();
      const first = await reader?.read();
      expect(first?.done).toBe(false);
      ac.abort();
      await reader?.cancel().catch(() => {});

      const sawAbort = await Promise.race([upstreamAborted, Bun.sleep(2_000).then(() => false)]);
      expect(sawAbort).toBe(true);
    } finally {
      gatewayServer?.stop(true);
      mockBifrost.stop(true);
    }
  });

  test("stopServerGracefully forces shutdown after deadline when an SSE stream remains open", async () => {
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        server.timeout(req, 0);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("data: open\n\n"));
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/stream`);
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      const first = await reader?.read();
      expect(first?.done).toBe(false);

      const started = Date.now();
      await stopServerGracefully(srv, 15);
      expect(Date.now() - started).toBeLessThan(500);
      await reader?.cancel().catch(() => {});
    } finally {
      await srv.stop(true);
    }
  });
});

describe("root deployment", () => {
  test("empty basePath serves at /", async () => {
    store.close();
    make(ORIGIN);
    expect((await handler(new Request(`${ORIGIN}/health`))).status).toBe(200);
  });
});

describe("error sanitising", () => {
  test("unexpected failure returns a generic 500 without internals", async () => {
    const original = console.error;
    console.error = () => {};
    try {
      store.close();
      const res = await handler(
        new Request(`${ORIGIN}/gateway/v1/me`, {
          headers: { authorization: "Bearer cyc_gw_secretvalue" },
        }),
      );
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).toBe('{"error":"server_error"}');
      expect(text).not.toContain("secretvalue");
    } finally {
      console.error = original;
      store = new SqliteGatewayStore(":memory:");
    }
  });
});
