import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createAuthenticator } from "../src/auth.ts";
import type { BifrostConfig } from "../src/config.ts";
import { generateSigningKey, type SigningKey, signJwt } from "../src/keys.ts";
import { createModelsProxy, type ModelsProxy } from "../src/models/proxy.ts";
import { ACCESS_TOKEN_AUDIENCE, sha256Hex } from "../src/oidc-broker.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";
import type { User } from "../src/store/types.ts";

const BASE_URL = "https://cycle.test/gateway";
const BIFROST_API_KEY = "bf-super-secret-upstream-key-987654";
const CLIENT_TOKEN = "cyc_gw_client_token_active_123456";
const REVOKED_TOKEN = "cyc_gw_client_token_revoked_654321";

type RecordedRequest = {
  method: string;
  path: string;
  headers: Record<string, string>;
  bodyText: string;
};

type MockRouteHandler = (req: Request, recorded: RecordedRequest) => Response | Promise<Response>;

let mockServer: ReturnType<typeof Bun.serve>;
let mockBaseUrl: string;
let nextHandler: MockRouteHandler | null = null;
let recordedRequests: RecordedRequest[] = [];

beforeAll(() => {
  mockServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const bodyText = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const rec: RecordedRequest = {
        method: req.method,
        path: `${url.pathname}${url.search}`,
        headers,
        bodyText,
      };
      recordedRequests.push(rec);
      if (nextHandler) {
        return nextHandler(req, rec);
      }
      if (url.pathname === "/v1/models") {
        return Response.json({
          data: [
            {
              id: "magpie/gpt-6.1-sol",
              owned_by: "codex",
              context_length: 500_000,
              max_output_tokens: 16_384,
            },
            {
              id: "typesafe/jev-latest",
              name: "Jev (latest)",
              owned_by: "typesafe",
            },
          ],
        });
      }
      return Response.json({ id: "resp_default", ok: true });
    },
  });
  mockBaseUrl = `http://127.0.0.1:${mockServer.port}`;
});

afterAll(() => {
  mockServer.stop(true);
});

let store: SqliteGatewayStore;
let key: SigningKey;
let activeUser: User;
let disabledUser: User;
let disabledToken: string;

function makeAccessJwt(userId: string): string {
  const now = Math.floor(Date.now() / 1000);
  return signJwt(key, {
    iss: BASE_URL,
    sub: userId,
    aud: ACCESS_TOKEN_AUDIENCE,
    typ: "access",
    iat: now,
    exp: now + 3600,
  });
}

function makeProxy(
  opts: { bifrost?: BifrostConfig | undefined; now?: () => number } = {},
): ModelsProxy {
  const auth = createAuthenticator({
    store,
    key,
    baseUrl: BASE_URL,
    ...(opts.now ? { now: opts.now } : {}),
  });
  const bifrost =
    "bifrost" in opts
      ? opts.bifrost
      : {
          url: mockBaseUrl,
          apiKey: BIFROST_API_KEY,
          modelsTtlMs: 60_000,
          modelsTimeoutMs: 5_000,
        };
  return createModelsProxy({
    auth,
    ...(bifrost ? { bifrost } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
}

beforeEach(() => {
  nextHandler = null;
  recordedRequests = [];
  store = new SqliteGatewayStore(":memory:");
  key = generateSigningKey();

  activeUser = store.upsertIdentityUser({
    provider: "authentik",
    subject: "sub-active",
    email: "alice@example.com",
    name: "Alice",
    adminEmails: [],
  });
  store.mintGatewayTokenReplacingLabel({
    userId: activeUser.id,
    label: "desktop",
    tokenHash: sha256Hex(CLIENT_TOKEN),
    scopes: [],
  });
  const revoked = store.mintGatewayTokenReplacingLabel({
    userId: activeUser.id,
    label: "old-laptop",
    tokenHash: sha256Hex(REVOKED_TOKEN),
    scopes: [],
  });
  store.revokeGatewayToken(revoked.token.id, activeUser.id);

  disabledUser = store.upsertIdentityUser({
    provider: "authentik",
    subject: "sub-disabled",
    email: "bob@example.com",
    name: "Bob",
    adminEmails: [],
  });
  disabledToken = "cyc_gw_disabled_user_token_999";
  store.mintGatewayTokenReplacingLabel({
    userId: disabledUser.id,
    label: "desktop",
    tokenHash: sha256Hex(disabledToken),
    scopes: [],
  });
  store.setUserStatus(disabledUser.id, "disabled");
});

afterEach(() => {
  store.close();
});

describe("routing and method checks", () => {
  test("ignores unrelated paths and rejects disallowed HTTP methods with 405", async () => {
    const proxy = makeProxy();
    expect(await proxy.handle(new Request(`${BASE_URL}/v1/me`), "/v1/me")).toBeNull();
    expect(await proxy.handle(new Request(`${BASE_URL}/v1/other`), "/v1/other")).toBeNull();

    const authHeaders = { authorization: `Bearer ${CLIENT_TOKEN}` };
    const postModels = await proxy.handle(
      new Request(`${BASE_URL}/v1/models`, { method: "POST", headers: authHeaders }),
      "/v1/models",
    );
    expect(postModels?.status).toBe(405);
    expect(postModels?.headers.get("allow")).toBe("GET");

    const getResponses = await proxy.handle(
      new Request(`${BASE_URL}/v1/responses`, { method: "GET", headers: authHeaders }),
      "/v1/responses",
    );
    expect(getResponses?.status).toBe(405);
    expect(getResponses?.headers.get("allow")).toBe("POST");

    const getChat = await proxy.handle(
      new Request(`${BASE_URL}/v1/chat/completions`, { method: "GET", headers: authHeaders }),
      "/v1/chat/completions",
    );
    expect(getChat?.status).toBe(405);
    expect(getChat?.headers.get("allow")).toBe("POST");
  });
});

describe("authentication and bifrost configuration guards", () => {
  test("maps missing, invalid, revoked, and account_disabled to distinct status codes and error types", async () => {
    const proxy = makeProxy();

    const missing = await proxy.handle(new Request(`${BASE_URL}/v1/models`), "/v1/models");
    expect(missing?.status).toBe(401);
    expect(missing?.headers.get("www-authenticate")).toBe('Bearer realm="cycle-gateway"');
    expect(await missing?.json()).toMatchObject({ error: { type: "unauthorized" } });

    const invalid = await proxy.handle(
      new Request(`${BASE_URL}/v1/models`, {
        headers: { authorization: "Bearer cyc_gw_does_not_exist" },
      }),
      "/v1/models",
    );
    expect(invalid?.status).toBe(401);
    expect(invalid?.headers.get("www-authenticate")).toBe('Bearer realm="cycle-gateway"');
    expect(await invalid?.json()).toMatchObject({ error: { type: "unauthorized" } });

    const revoked = await proxy.handle(
      new Request(`${BASE_URL}/v1/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${REVOKED_TOKEN}` },
        body: JSON.stringify({ model: "magpie/gpt-6.1-sol" }),
      }),
      "/v1/responses",
    );
    expect(revoked?.status).toBe(401);
    expect(revoked?.headers.get("www-authenticate")).toBe('Bearer realm="cycle-gateway"');
    expect(await revoked?.json()).toMatchObject({ error: { type: "token_revoked" } });

    const disabledByToken = await proxy.handle(
      new Request(`${BASE_URL}/v1/models`, {
        headers: { authorization: `Bearer ${disabledToken}` },
      }),
      "/v1/models",
    );
    expect(disabledByToken?.status).toBe(403);
    expect(await disabledByToken?.json()).toMatchObject({ error: { type: "account_disabled" } });

    const disabledByJwt = await proxy.handle(
      new Request(`${BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${makeAccessJwt(disabledUser.id)}` },
        body: JSON.stringify({ model: "deepseek/deepseek-v4-pro" }),
      }),
      "/v1/chat/completions",
    );
    expect(disabledByJwt?.status).toBe(403);
    expect(await disabledByJwt?.json()).toMatchObject({ error: { type: "account_disabled" } });
    expect(recordedRequests.length).toBe(0);
  });

  test("returns 503 models_not_configured when bifrost is not configured", async () => {
    const proxy = makeProxy({ bifrost: undefined });
    const headers = { authorization: `Bearer ${CLIENT_TOKEN}` };

    for (const [method, path] of [
      ["GET", "/v1/models"],
      ["POST", "/v1/responses"],
      ["POST", "/v1/chat/completions"],
    ] as const) {
      const res = await proxy.handle(
        new Request(`${BASE_URL}${path}`, {
          method,
          headers,
          ...(method === "POST" ? { body: "{}" } : {}),
        }),
        path,
      );
      expect(res?.status).toBe(503);
      expect(await res?.json()).toMatchObject({ error: { type: "models_not_configured" } });
    }
  });

  test("accepts both cyc_gw_ tokens and valid Ed25519 access JWTs", async () => {
    const proxy = makeProxy();

    const byGw = await proxy.handle(
      new Request(`${BASE_URL}/v1/models`, {
        headers: { authorization: `Bearer ${CLIENT_TOKEN}` },
      }),
      "/v1/models",
    );
    expect(byGw?.status).toBe(200);

    const byJwt = await proxy.handle(
      new Request(`${BASE_URL}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${makeAccessJwt(activeUser.id)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "magpie/gpt-6.1-sol", input: [] }),
      }),
      "/v1/responses",
    );
    expect(byJwt?.status).toBe(200);
    expect(recordedRequests.at(-1)?.headers["x-cycle-user-id"]).toBe(activeUser.id);
  });
});

describe("GET /v1/models", () => {
  test("returns normalized model list with cycle metadata, caches within TTL, and refreshes on ?refresh=1 / ?refresh=true", async () => {
    let clock = 10_000;
    let version = 1;
    nextHandler = () =>
      Response.json({
        data: [
          {
            id: `magpie/gpt-6.${version}-sol`,
            owned_by: "codex",
            context_length: 500_000,
            max_output_tokens: 16_384,
          },
          { id: "typesafe/jev-latest", owned_by: "typesafe" },
        ],
      });

    const proxy = makeProxy({ now: () => clock });
    const headers = { authorization: `Bearer ${CLIENT_TOKEN}` };

    const first = await proxy.handle(
      new Request(`${BASE_URL}/v1/models`, { headers }),
      "/v1/models",
    );
    expect(first?.status).toBe(200);
    expect(first?.headers.get("cache-control")).toBe("no-store");
    const body1 = (await first?.json()) as {
      object: string;
      data: { id: string; cycle: unknown }[];
    };
    expect(body1.object).toBe("list");
    expect(body1.data.length).toBe(1);
    expect(body1.data[0]?.id).toBe("magpie/gpt-6.1-sol");
    expect(body1.data[0]?.cycle).toMatchObject({
      vendor: "openai",
      vendorName: "OpenAI",
      api: "openai-responses",
      contextWindow: 500_000,
      maxTokens: 16_384,
      reasoning: true,
    });
    expect(recordedRequests.length).toBe(1);

    // Cache hit
    version = 2;
    clock += 5_000;
    const second = await proxy.handle(
      new Request(`${BASE_URL}/v1/models`, { headers }),
      "/v1/models",
    );
    const body2 = (await second?.json()) as { data?: { id: string }[] } | undefined;
    expect(body2?.data?.[0]?.id).toBe("magpie/gpt-6.1-sol");
    expect(recordedRequests.length).toBe(1);

    // ?refresh=1 bypasses cache
    const refreshed1 = await proxy.handle(
      new Request(`${BASE_URL}/v1/models?refresh=1`, { headers }),
      "/v1/models",
    );
    const bodyRef1 = (await refreshed1?.json()) as { data?: { id: string }[] } | undefined;
    expect(bodyRef1?.data?.[0]?.id).toBe("magpie/gpt-6.2-sol");
    expect(recordedRequests.length).toBe(2);

    // ?refresh=true also bypasses cache
    version = 3;
    const refreshed2 = await proxy.handle(
      new Request(`${BASE_URL}/v1/models?refresh=true`, { headers }),
      "/v1/models",
    );
    const bodyRef2 = (await refreshed2?.json()) as { data?: { id: string }[] } | undefined;
    expect(bodyRef2?.data?.[0]?.id).toBe("magpie/gpt-6.3-sol");
    expect(recordedRequests.length).toBe(3);
  });

  test("maps upstream catalog 401 to 502 upstream_auth_error without leaking API key", async () => {
    const originalError = console.error;
    const errors: unknown[][] = [];
    console.error = (...args) => errors.push(args);
    try {
      nextHandler = () =>
        Response.json(
          { error: { message: `invalid key ${BIFROST_API_KEY}` } },
          { status: 401, headers: { "x-bifrost-trace-id": "trace-cat-401" } },
        );
      const proxy = makeProxy();
      const res = await proxy.handle(
        new Request(`${BASE_URL}/v1/models`, {
          headers: { authorization: `Bearer ${CLIENT_TOKEN}` },
        }),
        "/v1/models",
      );
      expect(res?.status).toBe(502);
      expect(res?.headers.get("x-bifrost-trace-id")).toBe("trace-cat-401");
      const text = await res?.text();
      expect(text).not.toContain(BIFROST_API_KEY);
      expect(text).not.toContain(CLIENT_TOKEN);
      expect(JSON.parse(text ?? "{}")).toMatchObject({ error: { type: "upstream_auth_error" } });
      expect(errors.some((args) => String(args[0]).includes("bifrost upstream auth failed"))).toBe(
        true,
      );
    } finally {
      console.error = originalError;
    }
  });

  test("maps upstream catalog 404 to 502 gateway_error instead of model_not_found", async () => {
    nextHandler = () =>
      Response.json(
        { error: { message: `Not found at wrong prefix for ${BIFROST_API_KEY}` } },
        { status: 404, headers: { "x-bifrost-trace-id": "trace-cat-404" } },
      );
    const proxy = makeProxy();
    const res = await proxy.handle(
      new Request(`${BASE_URL}/v1/models`, {
        headers: { authorization: `Bearer ${CLIENT_TOKEN}` },
      }),
      "/v1/models",
    );
    expect(res?.status).toBe(502);
    expect(res?.headers.get("x-bifrost-trace-id")).toBe("trace-cat-404");
    const text = await res?.text();
    expect(text).not.toContain(BIFROST_API_KEY);
    expect(JSON.parse(text ?? "{}")).toMatchObject({ error: { type: "gateway_error" } });
  });

  test("returns 502 upstream_unreachable when catalog fetch exceeds modelsTimeoutMs", async () => {
    nextHandler = (req) =>
      new Promise<Response>((resolve) => {
        req.signal.addEventListener("abort", () => {
          resolve(new Response("aborted", { status: 499 }));
        });
      });
    const proxy = makeProxy({
      bifrost: {
        url: mockBaseUrl,
        apiKey: BIFROST_API_KEY,
        modelsTtlMs: 60_000,
        modelsTimeoutMs: 50,
      },
    });
    const started = Date.now();
    const res = await proxy.handle(
      new Request(`${BASE_URL}/v1/models`, {
        headers: { authorization: `Bearer ${CLIENT_TOKEN}` },
      }),
      "/v1/models",
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(res?.status).toBe(502);
    expect(await res?.json()).toMatchObject({ error: { type: "upstream_unreachable" } });
  });
});

describe("POST /v1/responses and /v1/chat/completions compat & header isolation", () => {
  test("sanitizes /v1/responses body, isolates upstream headers, injects empty MCP headers and user id", async () => {
    nextHandler = () =>
      Response.json(
        { id: "resp_1", output: [] },
        { status: 200, headers: { "x-bifrost-trace-id": "trace-resp-1" } },
      );

    const proxy = makeProxy();
    const res = await proxy.handle(
      new Request(`${BASE_URL}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
          accept: "application/json",
          cookie: "session=secret-cookie",
          "x-bf-mcp-include-clients": "all",
          "x-bf-mcp-include-tools": "dangerous_tool",
          "x-bf-custom": "spoofed",
          "x-forwarded-for": "1.2.3.4",
        },
        body: JSON.stringify({
          model: "magpie/gpt-6.1-sol",
          stream: false,
          store: false,
          service_tier: "priority",
          prompt_cache_key: "k1",
          prompt_cache_retention: "24h",
          prompt_cache_options: { ttl: 60 },
          reasoning: { effort: "high" },
          input: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "answer" }],
            },
          ],
        }),
      }),
      "/v1/responses",
    );

    expect(res?.status).toBe(200);
    expect(res?.headers.get("cache-control")).toBe("no-store");
    expect(res?.headers.get("x-bifrost-trace-id")).toBe("trace-resp-1");
    expect(await res?.json()).toEqual({ id: "resp_1", output: [] });

    const upstream = recordedRequests[0];
    expect(upstream?.path).toBe("/v1/responses");
    expect(upstream?.headers.authorization).toBe(`Bearer ${BIFROST_API_KEY}`);
    expect(upstream?.headers["content-type"]).toBe("application/json");
    expect(upstream?.headers.accept).toBe("application/json");
    expect(upstream?.headers["x-bf-mcp-include-clients"]).toBe("");
    expect(upstream?.headers["x-bf-mcp-include-tools"]).toBe("");
    expect(upstream?.headers["x-cycle-user-id"]).toBe(activeUser.id);
    // Client-supplied sensitive/spoofed headers must never be forwarded
    expect(upstream?.headers.cookie).toBeUndefined();
    expect(upstream?.headers["x-bf-custom"]).toBeUndefined();
    expect(upstream?.headers["x-forwarded-for"]).toBeUndefined();

    expect(JSON.parse(upstream?.bodyText ?? "{}")).toEqual({
      model: "magpie/gpt-6.1-sol",
      stream: false,
      store: false,
      reasoning: { effort: "high" },
      input: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "answer", logprobs: [] }],
        },
      ],
    });
  });

  test("sanitizes /v1/chat/completions body and omits upstream authorization when apiKey is not configured", async () => {
    const proxy = makeProxy({
      bifrost: {
        url: mockBaseUrl,
        modelsTtlMs: 60_000,
        modelsTimeoutMs: 5_000,
      },
    });
    const res = await proxy.handle(
      new Request(`${BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "deepseek/deepseek-v4-pro",
          stream: false,
          service_tier: "priority",
          reasoning_effort: "high",
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
      "/v1/chat/completions",
    );
    expect(res?.status).toBe(200);
    const upstream = recordedRequests[0];
    expect(upstream?.path).toBe("/v1/chat/completions");
    expect(upstream?.headers.authorization).toBeUndefined();
    expect(upstream?.headers.accept).toBe("text/event-stream, application/json");
    expect(upstream?.headers["x-bf-mcp-include-clients"]).toBe("");
    expect(upstream?.headers["x-bf-mcp-include-tools"]).toBe("");
    expect(upstream?.headers["x-cycle-user-id"]).toBe(activeUser.id);
    expect(JSON.parse(upstream?.bodyText ?? "{}")).toEqual({
      model: "deepseek/deepseek-v4-pro",
      stream: false,
      reasoning_effort: "high",
      messages: [{ role: "user", content: "hello" }],
    });
  });
});

describe("request payload validation and 20 MB limit", () => {
  test("rejects invalid JSON and non-object JSON with 400 invalid_request", async () => {
    const proxy = makeProxy();
    const headers = {
      authorization: `Bearer ${CLIENT_TOKEN}`,
      "content-type": "application/json",
    };

    for (const body of ["{not-json", "", "[]", '"string"', "null", "42"]) {
      const res = await proxy.handle(
        new Request(`${BASE_URL}/v1/responses`, { method: "POST", headers, body }),
        "/v1/responses",
      );
      expect(res?.status).toBe(400);
      expect(await res?.json()).toMatchObject({ error: { type: "invalid_request" } });
    }
    expect(recordedRequests.length).toBe(0);
  });

  test("rejects payloads exceeding 20 MB via Content-Length and via streamed bytes with 413 payload_too_large", async () => {
    const proxy = makeProxy();
    const twentyMbPlusOne = 20 * 1024 * 1024 + 1;

    // 1. Fast reject on Content-Length header
    const byHeader = await proxy.handle(
      new Request(`${BASE_URL}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
          "content-length": String(twentyMbPlusOne),
        },
        body: "{}",
      }),
      "/v1/responses",
    );
    expect(byHeader?.status).toBe(413);
    expect(await byHeader?.json()).toMatchObject({ error: { type: "payload_too_large" } });

    // 2. Reject actual streamed body > 20 MB without Content-Length header
    const chunk = new Uint8Array(1024 * 1024).fill(0x61); // 1 MB of 'a'
    let emitted = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (emitted < 21) {
          emitted++;
          controller.enqueue(chunk);
        } else {
          controller.close();
        }
      },
    });
    const byStream = await proxy.handle(
      new Request(`${BASE_URL}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: stream,
      }),
      "/v1/responses",
    );
    expect(byStream?.status).toBe(413);
    expect(await byStream?.json()).toMatchObject({ error: { type: "payload_too_large" } });
    expect(recordedRequests.length).toBe(0);
  });
});

describe("SSE streaming passthrough and abort cancellation", () => {
  test("streams SSE chunks incrementally without buffering and sets SSE headers", async () => {
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });

    nextHandler = () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode('data: {"delta":"hello"}\n\n'));
          await secondGate;
          controller.enqueue(encoder.encode('data: {"delta":" world"}\n\n'));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "x-bifrost-trace-id": "trace-sse-1",
        },
      });
    };

    const proxy = makeProxy();
    const res = await proxy.handle(
      new Request(`${BASE_URL}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "magpie/gpt-6.1-sol", stream: true, input: [] }),
      }),
      "/v1/responses",
    );

    expect(res?.status).toBe(200);
    expect(res?.headers.get("content-type")).toBe("text/event-stream");
    expect(res?.headers.get("cache-control")).toBe("no-cache, no-store");
    expect(res?.headers.get("x-accel-buffering")).toBe("no");
    expect(res?.headers.get("x-bifrost-trace-id")).toBe("trace-sse-1");

    const reader = res?.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) throw new Error("expected SSE response body reader");
    const decoder = new TextDecoder();

    // First chunk must arrive while upstream is still blocked on secondGate (proves zero buffering).
    const firstRead = await reader.read();
    expect(firstRead.done).toBe(false);
    expect(decoder.decode(firstRead.value)).toContain('{"delta":"hello"}');

    releaseSecond();
    let rest = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += decoder.decode(chunk.value, { stream: true });
    }
    expect(rest).toContain('{"delta":" world"}');
    expect(rest).toContain("[DONE]");
  });

  test("propagates request.signal abort to upstream fetch", async () => {
    let seenUpstreamSignal: AbortSignal | undefined;
    let upstreamAborted!: () => void;
    const abortedPromise = new Promise<void>((resolve) => {
      upstreamAborted = resolve;
    });

    const auth = createAuthenticator({ store, key, baseUrl: BASE_URL });
    const proxy = createModelsProxy({
      auth,
      bifrost: {
        url: mockBaseUrl,
        apiKey: BIFROST_API_KEY,
        modelsTtlMs: 60_000,
        modelsTimeoutMs: 5_000,
      },
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          seenUpstreamSignal = init?.signal ?? undefined;
          init?.signal?.addEventListener("abort", () => {
            upstreamAborted();
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    });

    const ac = new AbortController();
    const pending = proxy.handle(
      new Request(`${BASE_URL}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "magpie/gpt-6.1-sol", stream: true }),
        signal: ac.signal,
      }),
      "/v1/responses",
    );

    // Wait a tick for proxy to start upstream fetch, then abort client request
    await Bun.sleep(10);
    ac.abort();
    await abortedPromise;
    expect(seenUpstreamSignal?.aborted).toBe(true);
    const res = await pending;
    expect(res?.status).toBe(502);
    expect(await res?.json()).toMatchObject({ error: { type: "upstream_unreachable" } });
  });

  test("bounds stalled upstream headers with upstreamHeadersTimeoutMs without aborting active streams", async () => {
    const auth = createAuthenticator({ store, key, baseUrl: BASE_URL });

    // 1. Upstream stalls before sending headers -> aborts after upstreamHeadersTimeoutMs and returns 502 upstream_unreachable
    const stalledProxy = createModelsProxy({
      auth,
      bifrost: {
        url: mockBaseUrl,
        apiKey: BIFROST_API_KEY,
        modelsTtlMs: 60_000,
        modelsTimeoutMs: 5_000,
      },
      upstreamHeadersTimeoutMs: 50,
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    });

    const started = Date.now();
    const stalledRes = await stalledProxy.handle(
      new Request(`${BASE_URL}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "magpie/gpt-6.1-sol", stream: true }),
      }),
      "/v1/responses",
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(stalledRes?.status).toBe(502);
    expect(await stalledRes?.json()).toMatchObject({ error: { type: "upstream_unreachable" } });

    // 2. Upstream sends headers promptly, then pauses longer than upstreamHeadersTimeoutMs between chunks -> stream completes normally
    const streamingProxy = createModelsProxy({
      auth,
      bifrost: {
        url: mockBaseUrl,
        apiKey: BIFROST_API_KEY,
        modelsTtlMs: 60_000,
        modelsTimeoutMs: 5_000,
      },
      upstreamHeadersTimeoutMs: 50,
      fetch: async (_url, init) => {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode('data: {"delta":"first"}\n\n'));
            await Bun.sleep(100);
            expect(init?.signal?.aborted).toBe(false);
            controller.enqueue(encoder.encode('data: {"delta":"second"}\n\n'));
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    const streamRes = await streamingProxy.handle(
      new Request(`${BASE_URL}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "magpie/gpt-6.1-sol", stream: true }),
      }),
      "/v1/responses",
    );
    expect(streamRes?.status).toBe(200);
    const streamText = await streamRes?.text();
    expect(streamText).toContain('{"delta":"first"}');
    expect(streamText).toContain('{"delta":"second"}');
  });

  test("cancelling client SSE reader mid-stream cancels the upstream response body", async () => {
    let upstreamCancelled!: () => void;
    const cancelledPromise = new Promise<boolean>((resolve) => {
      upstreamCancelled = () => resolve(true);
    });

    nextHandler = () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"delta":"first"}\n\n'));
        },
        cancel() {
          upstreamCancelled();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const proxy = makeProxy();
    const res = await proxy.handle(
      new Request(`${BASE_URL}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "magpie/gpt-6.1-sol", stream: true, input: [] }),
      }),
      "/v1/responses",
    );
    expect(res?.status).toBe(200);
    const reader = res?.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) throw new Error("expected SSE response body reader");

    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toContain('{"delta":"first"}');

    await reader.cancel();
    const sawCancel = await Promise.race([cancelledPromise, Bun.sleep(1_000).then(() => false)]);
    expect(sawCancel).toBe(true);
  });
});

describe("upstream error normalization and secret scrubbing", () => {
  test("maps all upstream 401 and 403 responses to 502 upstream_auth_error and logs auth failure", async () => {
    const originalError = console.error;
    const errors: unknown[][] = [];
    console.error = (...args) => errors.push(args);
    try {
      const cases: { name: string; build: () => Response }[] = [
        {
          name: "401 json",
          build: () =>
            Response.json(
              {
                error: {
                  message: `Bad credential ${BIFROST_API_KEY} for ${CLIENT_TOKEN}`,
                  type: "authentication_error",
                },
              },
              { status: 401, headers: { "x-bifrost-trace-id": "tr-401" } },
            ),
        },
        {
          name: "403 authentication_error",
          build: () =>
            Response.json(
              {
                error: {
                  message: `Bad credential ${BIFROST_API_KEY}`,
                  type: "authentication_error",
                },
              },
              { status: 403, headers: { "x-bifrost-trace-id": "tr-403-auth" } },
            ),
        },
        {
          name: "403 permission_error / model_not_allowed",
          build: () =>
            Response.json(
              {
                error: {
                  type: "permission_error",
                  code: "model_not_allowed",
                  message: `Model magpie/restricted is not allowed for key ${BIFROST_API_KEY}`,
                },
              },
              { status: 403, headers: { "x-bifrost-trace-id": "tr-403-perm" } },
            ),
        },
        {
          name: "403 unauthorized_model",
          build: () =>
            Response.json(
              {
                error: {
                  code: "unauthorized_model",
                  message: `Model magpie/restricted requires approval (${BIFROST_API_KEY})`,
                },
              },
              { status: 403, headers: { "x-bifrost-trace-id": "tr-403-unauth-model" } },
            ),
        },
        {
          name: "403 empty body",
          build: () =>
            new Response("", { status: 403, headers: { "x-bifrost-trace-id": "tr-403-empty" } }),
        },
        {
          name: "403 plain text",
          build: () =>
            new Response(`Forbidden for ${BIFROST_API_KEY}`, {
              status: 403,
              headers: { "x-bifrost-trace-id": "tr-403-text" },
            }),
        },
        {
          name: "403 html",
          build: () =>
            new Response("<html><body>403 Forbidden</body></html>", {
              status: 403,
              headers: {
                "content-type": "text/html",
                "x-bifrost-trace-id": "tr-403-html",
              },
            }),
        },
        {
          name: "403 generic json",
          build: () =>
            Response.json(
              { error: "Forbidden" },
              { status: 403, headers: { "x-bifrost-trace-id": "tr-403-json" } },
            ),
        },
      ];

      for (const tc of cases) {
        nextHandler = tc.build;
        const proxy = makeProxy();
        const res = await proxy.handle(
          new Request(`${BASE_URL}/v1/responses`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${CLIENT_TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "magpie/gpt-6.1-sol" }),
          }),
          "/v1/responses",
        );
        expect(res?.status, tc.name).toBe(502);
        expect(res?.headers.get("x-bifrost-trace-id"), tc.name).toBeTruthy();
        const text = await res?.text();
        expect(text, tc.name).not.toContain(BIFROST_API_KEY);
        expect(text, tc.name).not.toContain(CLIENT_TOKEN);
        expect(JSON.parse(text ?? "{}"), tc.name).toMatchObject({
          error: { type: "upstream_auth_error" },
        });
      }
      expect(errors.length).toBe(cases.length);
      for (const args of errors) {
        expect(String(args[0])).toBe("bifrost upstream auth failed");
      }
    } finally {
      console.error = originalError;
    }
  });

  test("bounds upstream inference error body reads to 64 KB and cancels oversized error streams", async () => {
    const chunkSize = 16 * 1024;
    let pulledChunks = 0;
    let streamCancelled = false;

    const auth = createAuthenticator({ store, key, baseUrl: BASE_URL });
    const proxy = createModelsProxy({
      auth,
      bifrost: {
        url: mockBaseUrl,
        apiKey: BIFROST_API_KEY,
        modelsTtlMs: 60_000,
        modelsTimeoutMs: 5_000,
      },
      fetch: async () => {
        const encoder = new TextEncoder();
        const prefix = encoder.encode(`upstream failure with ${BIFROST_API_KEY} `);
        const filler = new Uint8Array(chunkSize).fill(0x78); // 'x'
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulledChunks === 0) {
              pulledChunks++;
              controller.enqueue(prefix);
              return;
            }
            if (pulledChunks < 64) {
              pulledChunks++;
              controller.enqueue(filler);
              return;
            }
            controller.close();
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(body, {
          status: 500,
          headers: { "content-type": "text/plain", "x-bifrost-trace-id": "tr-huge-err" },
        });
      },
    });

    const res = await proxy.handle(
      new Request(`${BASE_URL}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "magpie/gpt-6.1-sol" }),
      }),
      "/v1/responses",
    );

    expect(res?.status).toBe(502);
    expect(res?.headers.get("x-bifrost-trace-id")).toBe("tr-huge-err");
    expect(streamCancelled).toBe(true);
    expect(pulledChunks).toBeLessThanOrEqual(6);
    const body = (await res?.json()) as { error: { type: string; message: string } };
    expect(body.error.type).toBe("gateway_error");
    expect(body.error.message).not.toContain(BIFROST_API_KEY);
    expect(body.error.message).toContain("***");
  });

  test("maps 429 rate_limited (with retry-after), 402/429 budget_exceeded, 404/model_not_found, 400/422 invalid_request, 5xx gateway_error, and scrubs keys", async () => {
    const proxy = makeProxy();
    const call = () =>
      proxy.handle(
        new Request(`${BASE_URL}/v1/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${CLIENT_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", messages: [] }),
        }),
        "/v1/chat/completions",
      );

    // 429 rate limited
    nextHandler = () =>
      Response.json(
        {
          error: { message: `Too many requests for ${BIFROST_API_KEY}`, type: "rate_limit_error" },
        },
        { status: 429, headers: { "retry-after": "12", "x-bifrost-trace-id": "tr-429" } },
      );
    const r429 = await call();
    expect(r429?.status).toBe(429);
    expect(r429?.headers.get("retry-after")).toBe("12");
    expect(r429?.headers.get("x-bifrost-trace-id")).toBe("tr-429");
    const j429 = (await r429?.json()) as { error: { type: string; message: string } };
    expect(j429.error.type).toBe("rate_limited");
    expect(j429.error.message).not.toContain(BIFROST_API_KEY);
    expect(j429.error.message).toContain("***");

    // 402 budget_exceeded
    nextHandler = () =>
      Response.json({ error: { message: "Account budget reached" } }, { status: 402 });
    const r402 = await call();
    expect(r402?.status).toBe(402);
    expect(await r402?.json()).toMatchObject({ error: { type: "budget_exceeded" } });

    // 429 with insufficient_balance -> preserves 429 + type budget_exceeded
    nextHandler = () =>
      Response.json(
        { error: { code: "insufficient_balance", message: "Out of balance" } },
        { status: 429 },
      );
    const r429Budget = await call();
    expect(r429Budget?.status).toBe(429);
    expect(await r429Budget?.json()).toMatchObject({ error: { type: "budget_exceeded" } });

    // 404 model_not_found
    nextHandler = () => Response.json({ error: { message: "No such model" } }, { status: 404 });
    const r404 = await call();
    expect(r404?.status).toBe(404);
    expect(await r404?.json()).toMatchObject({ error: { type: "model_not_found" } });

    // 400 with code model_not_found -> 404 model_not_found
    nextHandler = () =>
      Response.json(
        { error: { code: "model_not_found", message: "Model foo does not exist" } },
        { status: 400 },
      );
    const r400NotFound = await call();
    expect(r400NotFound?.status).toBe(404);
    expect(await r400NotFound?.json()).toMatchObject({ error: { type: "model_not_found" } });

    // 400 with context_length_exceeded -> preserves 400, code, and scrubbed message
    nextHandler = () =>
      Response.json(
        {
          error: {
            code: "context_length_exceeded",
            message: `Context exceeded for key ${BIFROST_API_KEY}`,
          },
        },
        { status: 400 },
      );
    const r400 = await call();
    expect(r400?.status).toBe(400);
    const j400 = (await r400?.json()) as {
      error: { type: string; code?: string; message: string };
    };
    expect(j400.error.type).toBe("invalid_request");
    expect(j400.error.code).toBe("context_length_exceeded");
    expect(j400.error.message).not.toContain(BIFROST_API_KEY);
    expect(j400.error.message).toContain("***");

    // 422 invalid_request -> preserves 422
    nextHandler = () =>
      Response.json({ error: { message: "Unprocessable payload" } }, { status: 422 });
    const r422 = await call();
    expect(r422?.status).toBe(422);
    expect(await r422?.json()).toMatchObject({ error: { type: "invalid_request" } });

    // 503 -> 502 gateway_error
    nextHandler = () => new Response(`backend exploded with ${BIFROST_API_KEY}`, { status: 503 });
    const r503 = await call();
    expect(r503?.status).toBe(502);
    const j503 = (await r503?.json()) as { error: { type: string; message: string } };
    expect(j503.error.type).toBe("gateway_error");
    expect(j503.error.message).not.toContain(BIFROST_API_KEY);
  });

  test("maps upstream network failure to 502 upstream_unreachable", async () => {
    const auth = createAuthenticator({ store, key, baseUrl: BASE_URL });
    const proxy = createModelsProxy({
      auth,
      bifrost: {
        url: "http://127.0.0.1:1",
        apiKey: BIFROST_API_KEY,
        modelsTtlMs: 60_000,
        modelsTimeoutMs: 5_000,
      },
      fetch: async () => {
        throw new Error(`ECONNREFUSED ${BIFROST_API_KEY}`);
      },
    });

    const resModels = await proxy.handle(
      new Request(`${BASE_URL}/v1/models`, {
        headers: { authorization: `Bearer ${CLIENT_TOKEN}` },
      }),
      "/v1/models",
    );
    expect(resModels?.status).toBe(502);
    const modelsText = await resModels?.text();
    expect(modelsText).not.toContain(BIFROST_API_KEY);
    expect(JSON.parse(modelsText ?? "{}")).toMatchObject({
      error: { type: "upstream_unreachable" },
    });

    const resInfer = await proxy.handle(
      new Request(`${BASE_URL}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "magpie/gpt-6.1-sol" }),
      }),
      "/v1/responses",
    );
    expect(resInfer?.status).toBe(502);
    const inferText = await resInfer?.text();
    expect(inferText).not.toContain(BIFROST_API_KEY);
    expect(JSON.parse(inferText ?? "{}")).toMatchObject({
      error: { type: "upstream_unreachable" },
    });
  });

  test("scrubs \\uXXXX JSON-escaped Bifrost API key in both catalog and inference error responses", async () => {
    const escapedKey = "bf-key<secret>&123";
    const jsonEscaped = "bf-key\\u003csecret\\u003e\\u0026123";
    const auth = createAuthenticator({ store, key, baseUrl: BASE_URL });
    const proxy = createModelsProxy({
      auth,
      bifrost: {
        url: mockBaseUrl,
        apiKey: escapedKey,
        modelsTtlMs: 0,
        modelsTimeoutMs: 5_000,
      },
    });

    const payload = `{"error":{"type":"invalid_request","code":"bad_${jsonEscaped}","message":"failed for ${jsonEscaped}"}}`;

    // Inference 400 path (relays both message and code)
    nextHandler = () =>
      new Response(payload, { status: 400, headers: { "content-type": "application/json" } });
    const inferRes = await proxy.handle(
      new Request(`${BASE_URL}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "magpie/gpt-6.1-sol" }),
      }),
      "/v1/responses",
    );
    expect(inferRes?.status).toBe(400);
    const inferText = await inferRes?.text();
    expect(inferText).not.toContain(escapedKey);
    expect(JSON.parse(inferText ?? "{}")).toMatchObject({
      error: { type: "invalid_request", code: "bad_***", message: "failed for ***" },
    });

    // Catalog 500 path
    nextHandler = () =>
      new Response(payload, { status: 500, headers: { "content-type": "application/json" } });
    const catRes = await proxy.handle(
      new Request(`${BASE_URL}/v1/models`, {
        headers: { authorization: `Bearer ${CLIENT_TOKEN}` },
      }),
      "/v1/models",
    );
    expect(catRes?.status).toBe(502);
    const catText = await catRes?.text();
    expect(catText).not.toContain(escapedKey);
    expect(JSON.parse(catText ?? "{}")).toMatchObject({
      error: { type: "gateway_error", message: "failed for ***" },
    });
  });

  test("maps upstream 401/403 with budget_exceeded marker to 502 upstream_auth_error rather than 402", async () => {
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      for (const status of [401, 403] as const) {
        nextHandler = () =>
          Response.json(
            { error: { type: "budget_exceeded", code: "insufficient_balance", message: "denied" } },
            { status },
          );
        const proxy = makeProxy();
        const res = await proxy.handle(
          new Request(`${BASE_URL}/v1/responses`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${CLIENT_TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "magpie/gpt-6.1-sol" }),
          }),
          "/v1/responses",
        );
        expect(res?.status).toBe(502);
        expect(await res?.json()).toMatchObject({ error: { type: "upstream_auth_error" } });
      }
      expect(errors.length).toBe(2);
    } finally {
      console.error = originalError;
    }
  });

  test("forwards original body text verbatim when sanitizeInferenceBody makes no changes", async () => {
    const rawBody = '{"model":"magpie/gpt-6.1-sol","seed":9007199254740993}';
    let receivedRaw = "";
    nextHandler = (_req, rec) => {
      receivedRaw = rec.bodyText;
      return Response.json({ id: "resp_1" });
    };
    const proxy = makeProxy();
    const res = await proxy.handle(
      new Request(`${BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CLIENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: rawBody,
      }),
      "/v1/chat/completions",
    );
    expect(res?.status).toBe(200);
    expect(receivedRaw).toBe(rawBody);
  });
});
