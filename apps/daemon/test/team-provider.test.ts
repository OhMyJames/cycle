import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GatewayAuthNeeded, META } from "@cycle/protocol";
import { gatewayPath, teamProviderPath } from "../src/data-dir.ts";
import { GatewayCredentialStore } from "../src/gateway.ts";
import { ModelProviders, withProviderModels } from "../src/providers.ts";
import { protectedFiles } from "../src/secrets.ts";
import { TeamProvider } from "../src/team-provider.ts";
import { until } from "./client.ts";

const STANDARD_MODELS = {
  data: [
    {
      id: "openai/gpt-5.4",
      name: "GPT-5.4",
      owned_by: "openai",
      cycle: {
        vendor: "openai",
        vendorName: "OpenAI",
        api: "openai-responses",
        contextWindow: 400_000,
        maxTokens: 128_000,
        reasoning: true,
        efforts: ["low", "medium", "high"],
        input: ["text", "image"],
      },
    },
    {
      id: "anthropic/claude-sonnet-4-6",
      name: "Claude Sonnet 4.6",
      owned_by: "anthropic",
      cycle: {
        vendor: "anthropic",
        vendorName: "Anthropic",
        api: "openai-completions",
        contextWindow: 200_000,
        maxTokens: 64_000,
        reasoning: true,
        efforts: ["low", "medium", "high"],
        input: ["text", "image"],
      },
    },
    {
      id: "deepseek/deepseek-reasoner",
      name: "DeepSeek Reasoner",
      owned_by: "deepseek",
      cycle: {
        vendor: "deepseek",
        vendorName: "DeepSeek",
        api: "openai-completions",
        contextWindow: 128_000,
        maxTokens: 32_000,
        reasoning: true,
        efforts: ["medium", "high"],
        input: ["text"],
      },
    },
    {
      id: "typesafe/classifier",
      name: "Classifier",
      owned_by: "openai",
    },
  ],
};

type MockGatewayHandler = (
  request: Request,
  url: URL,
  token: string,
) => Response | undefined | Promise<Response | undefined>;

interface MockGateway {
  url: string;
  calls: { method: string; path: string; token: string }[];
  setHandler(handler: MockGatewayHandler): void;
  stop(): void;
}

function startMockGateway(
  validTokens: Set<string>,
  models: unknown = STANDARD_MODELS,
): MockGateway {
  const calls: { method: string; path: string; token: string }[] = [];
  let customHandler: MockGatewayHandler | undefined;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const token = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      calls.push({ method: request.method, path: `${url.pathname}${url.search}`, token });
      if (customHandler) {
        const res = await customHandler(request, url, token);
        if (res) return res;
      }
      if (!validTokens.has(token)) {
        return Response.json(
          { error: { message: "Token revoked", type: "token_revoked" } },
          { status: 401 },
        );
      }
      if (request.method === "GET" && url.pathname === "/v1/models") {
        return Response.json(models);
      }
      return Response.json({ error: { message: "not found" } }, { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    calls,
    setHandler(handler) {
      customHandler = handler;
    },
    stop: () => void server.stop(true),
  };
}

let dir: string;
let validTokens: Set<string>;
let gateway: MockGateway;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cycle-team-"));
  validTokens = new Set(["cyc_gw_validtoken1"]);
  gateway = startMockGateway(validTokens);
});

afterEach(async () => {
  gateway.stop();
  await rm(dir, { recursive: true, force: true });
});

const cred = (token = "cyc_gw_validtoken1", overrides: Record<string, unknown> = {}) => ({
  baseUrl: gateway.url,
  token,
  userId: "user-1",
  email: "u@example.com",
  label: "cycle@local#abc123",
  ...overrides,
});

test("uses gateway.json (0600, protectedFiles), never creates team-provider.json, and leaks no token", async () => {
  const store = new GatewayCredentialStore(dir);
  const team = await TeamProvider.load(store);
  try {
    expect(team.status()).toMatchObject({
      state: "disconnected",
      sub: null,
      tokenId: null,
      label: null,
      models: [],
    });

    await store.set(cred("cyc_gw_validtoken1"));
    await until(() => team.status().state === "connected", "team connected");

    const status = team.status();
    expect(status).toMatchObject({
      state: "connected",
      sub: "user-1",
      tokenId: null,
      label: "cycle@local#abc123",
      reason: null,
    });
    expect(status.models.length).toBe(3);
    expect(JSON.stringify(status)).not.toContain("cyc_gw_validtoken1");
    expect(JSON.stringify(team.models())).not.toContain("cyc_gw_validtoken1");
    expect((await stat(join(dir, "cycle.db"))).mode & 0o777).toBe(0o600);
    expect(protectedFiles(dir)).toContain(join(dir, "cycle.db"));
    expect(protectedFiles(dir)).toContain(gatewayPath(dir));
    expect(await Bun.file(teamProviderPath(dir)).exists()).toBe(false);
  } finally {
    await team.close();
  }
});

test("silently removes legacy team-provider.json on startup", async () => {
  await writeFile(teamProviderPath(dir), JSON.stringify({ version: 1, token: "vk-old" }), {
    mode: 0o600,
  });
  expect(await Bun.file(teamProviderPath(dir)).exists()).toBe(true);
  const store = new GatewayCredentialStore(dir);
  const team = await TeamProvider.load(store);
  try {
    expect(await Bun.file(teamProviderPath(dir)).exists()).toBe(false);
    expect(team.status().state).toBe("disconnected");
  } finally {
    await team.close();
  }
});

test("models are grouped by maker, and refresh({ force: true }) appends ?refresh=1", async () => {
  const store = new GatewayCredentialStore(dir);
  const team = await TeamProvider.load(store);
  try {
    await store.set(cred());
    await until(() => team.status().state === "connected", "team connected");

    const groups = new Set(team.models().map((info) => info.provider.name));
    expect(groups).toEqual(new Set(["OpenAI", "Anthropic", "DeepSeek"]));
    for (const info of team.models()) {
      expect(info.id.startsWith("team/")).toBe(true);
      expect(info.provider.id.startsWith("team:")).toBe(true);
      expect(info.id.startsWith("team/typesafe/")).toBe(false);
    }

    await team.refresh({ force: true });
    expect(gateway.calls.some((c) => c.path === "/v1/models?refresh=1")).toBe(true);
    expect(gateway.calls.some((c) => c.path === "/v1/models")).toBe(true);
  } finally {
    await team.close();
  }
});

test("reads existing gateway.json at startup as connecting then connects in background", async () => {
  const store = new GatewayCredentialStore(dir);
  await store.set(cred());
  const team = await TeamProvider.load(store);
  try {
    expect(team.status().state).toBe("connecting");
    await until(() => team.status().state === "connected", "startup refresh");
    expect(team.status().models.length).toBe(3);
  } finally {
    await team.close();
  }
});

test("gateway.clear cancels retries, resets to disconnected, and fires onChange + onModelsChange", async () => {
  const store = new GatewayCredentialStore(dir);
  const team = await TeamProvider.load(store, { retryIntervalMs: 30 });
  try {
    await store.set(cred());
    await until(() => team.status().state === "connected", "connected");

    // Put into unreachable state so a retry timer is active
    gateway.stop();
    const failed = await team.refresh();
    expect(failed).toMatchObject({ state: "error", reason: "unreachable" });

    let changes = 0;
    let modelChanges = 0;
    team.onChange(() => changes++);
    team.onModelsChange(() => modelChanges++);

    await store.clear();
    expect(changes).toBeGreaterThan(0);
    expect(modelChanges).toBeGreaterThan(0);
    expect(team.status()).toMatchObject({
      state: "disconnected",
      sub: null,
      tokenId: null,
      label: null,
      reason: null,
      syncedAt: null,
      models: [],
    });
    expect(team.models()).toEqual([]);

    // Recreate gateway and ensure the cancelled retry timer never fires
    const callsBefore = gateway.calls.length;
    await Bun.sleep(80);
    expect(gateway.calls.length).toBe(callsBefore);
    gateway = startMockGateway(validTokens);
  } finally {
    await team.close();
  }
});

test("unreachable keeps last good catalog and retries automatically after retryIntervalMs", async () => {
  let failNetwork = false;
  const fetchCalls: string[] = [];
  const customFetch = async (input: string, init?: RequestInit) => {
    fetchCalls.push(input);
    if (failNetwork) throw new TypeError("connection refused");
    return fetch(input, init);
  };

  const store = new GatewayCredentialStore(dir);
  const team = await TeamProvider.load(store, { fetch: customFetch, retryIntervalMs: 30 });
  try {
    await store.set(cred());
    await until(() => team.status().state === "connected", "connected");
    const count = team.status().models.length;
    expect(count).toBe(3);

    failNetwork = true;
    const failed = await team.refresh();
    expect(failed).toMatchObject({ state: "error", reason: "unreachable" });
    expect(failed.models.length).toBe(count);

    // Wait for at least one automatic retry while still failing
    const afterFirstFail = fetchCalls.length;
    await until(() => fetchCalls.length > afterFirstFail, "auto retry fired");

    // Bring network back: next auto retry should reconnect and stop retrying
    failNetwork = false;
    await until(() => team.status().state === "connected", "auto retry recovered");
    expect(team.status().reason).toBeNull();
    const callsAtRecovery = fetchCalls.length;
    await Bun.sleep(90);
    expect(fetchCalls.length).toBe(callsAtRecovery);
  } finally {
    await team.close();
  }
});

test("401 during refresh emits gateway_auth_needed, waits for gateway.set, and retries once", async () => {
  const store = new GatewayCredentialStore(dir);
  const authEvents: GatewayAuthNeeded[] = [];
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 2000,
    onAuthNeeded: (event) => {
      authEvents.push(event);
      if (event.reason === "unauthorized") {
        validTokens.add("cyc_gw_freshToken2");
        void store.set(cred("cyc_gw_freshToken2"));
      }
    },
  });
  try {
    await store.set(cred("cyc_gw_revokedToken"));
    await until(() => team.status().state === "connected", "healed after 401");
    expect(authEvents).toEqual([{ reason: "unauthorized", source: "refresh" }]);
    expect(team.status().models.length).toBe(3);
    expect(team.resolve("openai/gpt-5.4")?.apiKey).toBe("cyc_gw_freshToken2");
  } finally {
    await team.close();
  }
});

test("401 during refresh times out without looping, keeps last good catalog, and sets unauthorized", async () => {
  const store = new GatewayCredentialStore(dir);
  const authEvents: GatewayAuthNeeded[] = [];
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 40,
    onAuthNeeded: (event) => authEvents.push(event),
  });
  try {
    await store.set(cred("cyc_gw_validtoken1"));
    await until(() => team.status().state === "connected", "initially connected");

    validTokens.clear();
    const status = await team.refresh();
    expect(status).toMatchObject({ state: "error", reason: "unauthorized" });
    expect(status.models.length).toBe(3);
    expect(authEvents).toEqual([{ reason: "unauthorized", source: "refresh" }]);
    expect(team.resolve("openai/gpt-5.4")).not.toBeNull();
  } finally {
    await team.close();
  }
});

test("recoverAuth skips the auth wait when no client is connected", async () => {
  const store = new GatewayCredentialStore(dir);
  const authEvents: GatewayAuthNeeded[] = [];
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 10_000,
    hasClients: () => false,
    onAuthNeeded: (event) => authEvents.push(event),
  });
  try {
    await store.set(cred("cyc_gw_validtoken1"));
    await until(() => team.status().state === "connected", "initially connected");

    validTokens.clear();
    const started = Date.now();
    const status = await team.refresh();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(status).toMatchObject({ state: "error", reason: "unauthorized" });
    expect(status.models.length).toBe(3);

    const inferStart = Date.now();
    const healed = await team.recoverAuth("inference", { token: "cyc_gw_validtoken1" });
    expect(Date.now() - inferStart).toBeLessThan(1_000);
    expect(healed).toBe(false);
    expect(authEvents).toEqual([]);
  } finally {
    await team.close();
  }
});

test("late 401 from an older token returns true immediately without triggering a second heal", async () => {
  const store = new GatewayCredentialStore(dir);
  const authEvents: GatewayAuthNeeded[] = [];
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 2000,
    onAuthNeeded: (event) => authEvents.push(event),
  });
  try {
    await store.set(cred("cyc_gw_validtoken1"));
    await until(() => team.status().state === "connected", "initially connected");

    // Credential gets rotated to a newer token.
    validTokens.add("cyc_gw_rotated2");
    await store.set(cred("cyc_gw_rotated2"));
    await until(() => team.resolve("openai/gpt-5.4")?.apiKey === "cyc_gw_rotated2", "rotated");

    // Late 401 arriving from a request that used the old token heals immediately without broadcasting.
    const lateHealed = await team.recoverAuth("inference", { token: "cyc_gw_validtoken1" });
    expect(lateHealed).toBe(true);
    expect(authEvents).toEqual([]);
  } finally {
    await team.close();
  }
});

test("inference 403 account_disabled clears catalog immediately and emits gateway_auth_needed(inference)", async () => {
  const store = new GatewayCredentialStore(dir);
  const authEvents: GatewayAuthNeeded[] = [];
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 2000,
    onAuthNeeded: (event) => authEvents.push(event),
  });
  const providers = await ModelProviders.load(join(dir, "providers.json"), team);
  try {
    await store.set(cred("cyc_gw_validtoken1"));
    await until(() => team.status().state === "connected", "connected");
    expect(team.models().length).toBe(3);

    const own = providers.adapterConfig();
    if (!own) throw new Error("expected adapterConfig");

    let inferenceCalls = 0;
    gateway.setHandler((request, url) => {
      if (request.method === "POST" && url.pathname === "/v1/responses") {
        inferenceCalls++;
        return Response.json(
          { error: { type: "account_disabled", message: "User account is disabled." } },
          { status: 403 },
        );
      }
      return undefined;
    });

    const response = await fetch(`${own.url}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${own.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "team/openai/gpt-5.4",
        input: [{ role: "user", content: "hello" }],
      }),
    });

    expect(response.status).toBe(400);
    expect(inferenceCalls).toBe(1);
    expect(team.status()).toMatchObject({
      state: "error",
      reason: "account_disabled",
      models: [],
    });
    expect(team.models()).toEqual([]);
    expect(authEvents).toEqual([{ reason: "account_disabled", source: "inference" }]);
  } finally {
    await providers.close();
  }
});

test("401 self-heal does not loop when replacement token also returns 401", async () => {
  const store = new GatewayCredentialStore(dir);
  const authEvents: GatewayAuthNeeded[] = [];
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 500,
    onAuthNeeded: (event) => {
      authEvents.push(event);
      void store.set(cred("cyc_gw_stillBadToken"));
    },
  });
  try {
    await store.set(cred("cyc_gw_badToken1"));
    await until(() => team.status().state === "error", "error after retry failed");
    expect(team.status()).toMatchObject({ state: "error", reason: "unauthorized", models: [] });
    expect(authEvents).toEqual([{ reason: "unauthorized", source: "refresh" }]);
  } finally {
    await team.close();
  }
});

test("gateway.clear aborts an in-flight 401 auth wait immediately", async () => {
  const store = new GatewayCredentialStore(dir);
  let onAuthFired = false;
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 10_000,
    onAuthNeeded: () => {
      onAuthFired = true;
    },
  });
  try {
    await store.set(cred("cyc_gw_revokedToken"));
    await until(() => onAuthFired, "auth needed emitted");
    const started = Date.now();
    await store.clear();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(team.status().state).toBe("disconnected");
  } finally {
    await team.close();
  }
});

test("403 account_disabled clears models immediately, emits gateway_auth_needed, and does not retry", async () => {
  const store = new GatewayCredentialStore(dir);
  const authEvents: GatewayAuthNeeded[] = [];
  const team = await TeamProvider.load(store, {
    retryIntervalMs: 25,
    onAuthNeeded: (event) => authEvents.push(event),
  });
  try {
    await store.set(cred());
    await until(() => team.status().state === "connected", "connected");
    expect(team.models().length).toBe(3);

    gateway.setHandler(() =>
      Response.json(
        { error: { message: "Account disabled", type: "account_disabled" } },
        { status: 403 },
      ),
    );

    let modelChanges = 0;
    team.onModelsChange(() => modelChanges++);
    const callsBefore = gateway.calls.length;
    const status = await team.refresh();

    expect(status).toMatchObject({ state: "error", reason: "account_disabled", models: [] });
    expect(modelChanges).toBeGreaterThan(0);
    expect(authEvents).toEqual([{ reason: "account_disabled", source: "refresh" }]);
    expect(gateway.calls.length).toBe(callsBefore + 1);

    // Must not schedule 30s retry timer
    await Bun.sleep(80);
    expect(gateway.calls.length).toBe(callsBefore + 1);
  } finally {
    await team.close();
  }
});

test("maps refined gateway error reasons and empty_catalog accurately", async () => {
  const store = new GatewayCredentialStore(dir);
  const team = await TeamProvider.load(store, { authWaitTimeoutMs: 20 });
  try {
    await store.set(cred());
    await until(() => team.status().state === "connected", "connected");

    const cases: { status: number; body: unknown; expected: string }[] = [
      {
        status: 429,
        body: { error: { type: "rate_limited", message: "slow" } },
        expected: "rate_limited",
      },
      {
        status: 402,
        body: { error: { type: "budget_exceeded", message: "cap" } },
        expected: "budget_exceeded",
      },
      {
        status: 503,
        body: { error: { type: "models_not_configured", message: "none" } },
        expected: "not_configured",
      },
      {
        status: 502,
        body: { error: { type: "upstream_auth_error", message: "bad" } },
        expected: "gateway_error",
      },
      { status: 200, body: { data: [] }, expected: "empty_catalog" },
    ];

    for (const c of cases) {
      gateway.setHandler(() => Response.json(c.body, { status: c.status }));
      const result = await team.refresh();
      expect(result.state).toBe("error");
      expect(result.reason).toBe(c.expected as never);
    }
  } finally {
    await team.close();
  }
});

test("team models join owner providers, resolve for gateway, and inference 401 self-heals transparently", async () => {
  const store = new GatewayCredentialStore(dir);
  const authEvents: GatewayAuthNeeded[] = [];
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 2000,
    onAuthNeeded: (event) => {
      authEvents.push(event);
      if (event.reason === "unauthorized") {
        validTokens.add("cyc_gw_healedInference");
        void store.set(cred("cyc_gw_healedInference"));
      }
    },
  });
  const providers = await ModelProviders.load(join(dir, "providers.json"), team);
  try {
    expect(providers.adapterConfig()).toBeUndefined();
    let announced = 0;
    providers.onChange(() => announced++);

    await store.set(cred("cyc_gw_validtoken1"));
    await until(() => team.status().state === "connected", "connected");
    expect(announced).toBeGreaterThan(0);

    const own = providers.adapterConfig();
    if (!own) throw new Error("expected adapterConfig");
    expect(own.models.length).toBe(team.models().length);
    const schema = { properties: { model: { oneOf: [] as unknown[] } } };
    const out = withProviderModels(schema, providers.models()) as typeof schema;
    const first = out.properties.model.oneOf[0] as { _meta: Record<string, { id: string }> };
    expect(first._meta[META.provider]?.id.startsWith("team:")).toBe(true);
    expect(JSON.stringify(own.models)).not.toContain("cyc_gw_validtoken1");

    // Revoke old token and serve SSE on /v1/responses only for the healed token
    validTokens.delete("cyc_gw_validtoken1");
    let inferenceCalls = 0;
    gateway.setHandler((request, url, token) => {
      if (request.method === "POST" && url.pathname === "/v1/responses") {
        inferenceCalls++;
        if (!validTokens.has(token)) {
          return Response.json(
            { error: { message: "Token revoked", type: "token_revoked" } },
            { status: 401 },
          );
        }
        const sse = [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1" } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({
            type: "response.output_item.added",
            output_index: 0,
            item: {
              id: "msg_1",
              type: "message",
              role: "assistant",
              status: "in_progress",
              content: [],
            },
          })}\n\n`,
          `event: response.content_part.added\ndata: ${JSON.stringify({
            type: "response.content_part.added",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "" },
          })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: "response.output_text.delta",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            delta: "healed ok",
          })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp_1",
              status: "completed",
              usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
            },
          })}\n\n`,
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return undefined;
    });

    const response = await fetch(`${own.url}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${own.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "team/openai/gpt-5.4",
        input: [{ role: "user", content: "hello" }],
      }),
    });

    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("healed ok");
    expect(inferenceCalls).toBe(2);
    expect(authEvents).toEqual([{ reason: "unauthorized", source: "inference" }]);

    await store.clear();
    expect(providers.adapterConfig()).toBeUndefined();
    expect(providers.models()).toEqual([]);
  } finally {
    await providers.close();
  }
});

test("recoverAuth coalesces concurrent inference 401s into a single gateway_auth_needed", async () => {
  const store = new GatewayCredentialStore(dir);
  const authEvents: GatewayAuthNeeded[] = [];
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 2000,
    onAuthNeeded: (event) => {
      authEvents.push(event);
    },
  });
  try {
    await store.set(cred("cyc_gw_validtoken1"));
    await until(() => team.status().state === "connected", "connected");

    const p1 = team.recoverAuth("inference");
    const p2 = team.recoverAuth("inference");
    expect(authEvents).toEqual([{ reason: "unauthorized", source: "inference" }]);

    validTokens.add("cyc_gw_singleflight2");
    await store.set(cred("cyc_gw_singleflight2"));
    expect(await Promise.all([p1, p2])).toEqual([true, true]);
    expect(authEvents).toHaveLength(1);
  } finally {
    await team.close();
  }
});

test("switching user in gateway.set clears previous models before reconnecting", async () => {
  const store = new GatewayCredentialStore(dir);
  const team = await TeamProvider.load(store);
  try {
    await store.set(cred("cyc_gw_validtoken1", { userId: "user-1" }));
    await until(() => team.status().state === "connected", "user-1 connected");
    expect(team.models().length).toBe(3);

    validTokens.add("cyc_gw_user2token");
    // Hold user-2's /v1/models request so we can inspect the intermediate state right after store.set
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    gateway.setHandler(async (_req, url, token) => {
      if (url.pathname === "/v1/models" && token === "cyc_gw_user2token") {
        await gate;
      }
      return undefined;
    });

    await store.set(cred("cyc_gw_user2token", { userId: "user-2", label: "cycle@u2" }));
    expect(team.status()).toMatchObject({
      state: "connecting",
      sub: "user-2",
      label: "cycle@u2",
      models: [],
    });

    release();
    await until(() => team.status().state === "connected", "user-2 connected");
    expect(team.status().sub).toBe("user-2");
    expect(team.models().length).toBe(3);
  } finally {
    await team.close();
  }
});

test("non-team owner provider 401 does not trigger team gateway_auth_needed", async () => {
  const store = new GatewayCredentialStore(dir);
  const authEvents: GatewayAuthNeeded[] = [];
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 500,
    onAuthNeeded: (event) => authEvents.push(event),
  });
  const providers = await ModelProviders.load(join(dir, "providers.json"), team);
  const customUpstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      return Response.json({ error: { message: "bad custom key" } }, { status: 401 });
    },
  });
  try {
    const saved = await providers.save({
      name: "Own",
      kind: "custom",
      api: "openai-responses",
      baseUrl: `http://127.0.0.1:${customUpstream.port}/v1`,
      apiKey: "own-bad-key",
      models: [
        {
          id: "m1",
          name: "m1",
          reasoning: false,
          images: false,
          contextWindow: 1000,
          maxTokens: 100,
        },
      ],
    });
    const own = providers.adapterConfig();
    if (!own) throw new Error("expected adapterConfig");
    const res = await fetch(`${own.url}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${own.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: `${saved.id}/m1`,
        input: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(400);
    expect(authEvents).toEqual([]);
  } finally {
    customUpstream.stop(true);
    await providers.close();
  }
});

test("an owner's provider never takes the id `team`", async () => {
  const providers = await ModelProviders.load(join(dir, "providers.json"));
  const saved = await providers.save({
    name: "Team",
    kind: "custom",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    models: [
      { id: "m", name: "m", reasoning: false, images: false, contextWindow: 1000, maxTokens: 100 },
    ],
  });
  expect(saved.id).toBe("team-2");
  await providers.close();
});

test("reportAccountDisabled during pending 401 refresh and inference wait is never overwritten with unauthorized", async () => {
  const store = new GatewayCredentialStore(dir);
  const authEvents: GatewayAuthNeeded[] = [];
  let authWaitStarted!: () => void;
  const waiting = new Promise<void>((resolve) => {
    authWaitStarted = resolve;
  });
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 5_000,
    onAuthNeeded: (event) => {
      authEvents.push(event);
      if (event.reason === "unauthorized") authWaitStarted();
    },
  });
  try {
    await store.set(cred("cyc_gw_validtoken1"));
    await until(() => team.status().state === "connected", "connected");

    // Token is revoked: refresh enters 401 wait, then account is disabled and inference reports 403.
    validTokens.clear();
    const pendingRefresh = team.refresh();
    await waiting;
    const pendingInferenceHeal = team.recoverAuth("inference", { token: "cyc_gw_validtoken1" });

    team.reportAccountDisabled("inference", { token: "cyc_gw_validtoken1" });

    const refreshStatus = await pendingRefresh;
    expect(await pendingInferenceHeal).toBe(false);
    expect(refreshStatus).toMatchObject({
      state: "error",
      reason: "account_disabled",
      models: [],
    });
    expect(team.status()).toMatchObject({
      state: "error",
      reason: "account_disabled",
      models: [],
    });
    expect(authEvents).toEqual([
      { reason: "unauthorized", source: "refresh" },
      { reason: "account_disabled", source: "inference" },
    ]);
  } finally {
    await team.close();
  }
});

test("reportAccountDisabled ignores a stale failed token after gateway.set rotated credentials", async () => {
  const store = new GatewayCredentialStore(dir);
  const authEvents: GatewayAuthNeeded[] = [];
  const team = await TeamProvider.load(store, {
    onAuthNeeded: (event) => authEvents.push(event),
  });
  try {
    validTokens.add("cyc_gw_fresh_token2");
    await store.set(cred("cyc_gw_validtoken1"));
    await until(() => team.status().state === "connected", "connected v1");

    await store.set(cred("cyc_gw_fresh_token2"));
    await until(
      () => team.resolve("openai/gpt-5.4")?.apiKey === "cyc_gw_fresh_token2",
      "rotated to v2",
    );

    // A late 403 from the old token must not wipe the fresh credential's catalog or emit auth_needed.
    team.reportAccountDisabled("inference", { token: "cyc_gw_validtoken1" });
    expect(team.status().state).toBe("connected");
    expect(team.status().models.length).toBeGreaterThan(0);
    expect(authEvents).toEqual([]);

    // A 403 matching the current token still transitions immediately to account_disabled.
    team.reportAccountDisabled("inference", { token: "cyc_gw_fresh_token2" });
    expect(team.status()).toMatchObject({
      state: "error",
      reason: "account_disabled",
      models: [],
    });
    expect(authEvents).toEqual([{ reason: "account_disabled", source: "inference" }]);
  } finally {
    await team.close();
  }
});

test("after a 401 auth wait times out on version N, later 401s on version N fail immediately until a new gateway.set", async () => {
  const store = new GatewayCredentialStore(dir);
  const authEvents: GatewayAuthNeeded[] = [];
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 80,
    onAuthNeeded: (event) => authEvents.push(event),
  });
  try {
    await store.set(cred("cyc_gw_validtoken1"));
    await until(() => team.status().state === "connected", "connected");

    // First 401 waits and times out.
    validTokens.clear();
    const first = await team.refresh();
    expect(first).toMatchObject({ state: "error", reason: "unauthorized" });
    expect(authEvents).toEqual([{ reason: "unauthorized", source: "refresh" }]);

    // Subsequent 401s on the same credential version fail at once without waiting or re-emitting.
    const started = Date.now();
    const inferHealed = await team.recoverAuth("inference", { token: "cyc_gw_validtoken1" });
    const secondRefresh = await team.refresh();
    expect(Date.now() - started).toBeLessThan(50);
    expect(inferHealed).toBe(false);
    expect(secondRefresh).toMatchObject({ state: "error", reason: "unauthorized" });
    expect(authEvents).toEqual([{ reason: "unauthorized", source: "refresh" }]);

    // After a new gateway.set arrives (version N+1), 401 recovery is active again.
    await store.set(cred("cyc_gw_revoked2"));
    await until(() => authEvents.length === 2, "second version emits auth needed");
    expect(authEvents[1]).toEqual({ reason: "unauthorized", source: "refresh" });
  } finally {
    await team.close();
  }
});

test("inference 401 retry waits for catalog refresh when healed credential changes userId", async () => {
  const store = new GatewayCredentialStore(dir);
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 2_000,
    onAuthNeeded: (event) => {
      if (event.reason === "unauthorized") {
        validTokens.add("cyc_gw_user2_token");
        void store.set(cred("cyc_gw_user2_token", { userId: "user-2", label: "cycle@u2" }));
      }
    },
  });
  const providers = await ModelProviders.load(join(dir, "providers.json"), team);
  try {
    await store.set(cred("cyc_gw_validtoken1", { userId: "user-1" }));
    await until(() => team.status().state === "connected", "user-1 connected");

    const own = providers.adapterConfig();
    if (!own) throw new Error("expected adapterConfig");

    validTokens.delete("cyc_gw_validtoken1");
    let inferenceCalls = 0;
    gateway.setHandler(async (request, url, token) => {
      if (url.pathname === "/v1/models" && token === "cyc_gw_user2_token") {
        // Delay catalog fetch slightly so #models is still empty right after gateway.set.
        await Bun.sleep(40);
        return undefined;
      }
      if (request.method === "POST" && url.pathname === "/v1/responses") {
        inferenceCalls++;
        if (token !== "cyc_gw_user2_token") {
          return Response.json(
            { error: { message: "Token revoked", type: "token_revoked" } },
            { status: 401 },
          );
        }
        const sse = [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_u2" } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({
            type: "response.output_item.added",
            output_index: 0,
            item: {
              id: "msg_1",
              type: "message",
              role: "assistant",
              status: "in_progress",
              content: [],
            },
          })}\n\n`,
          `event: response.content_part.added\ndata: ${JSON.stringify({
            type: "response.content_part.added",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "" },
          })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: "response.output_text.delta",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            delta: "switched ok",
          })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp_u2",
              status: "completed",
              usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
            },
          })}\n\n`,
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return undefined;
    });

    const response = await fetch(`${own.url}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${own.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "team/openai/gpt-5.4",
        input: [{ role: "user", content: "hello" }],
      }),
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("switched ok");
    expect(inferenceCalls).toBe(2);
  } finally {
    await providers.close();
  }
});

test("gateway.set refetches when a waiting 401 refresh was superseded by a failed forced refresh", async () => {
  const store = new GatewayCredentialStore(dir);
  let authWaitStarted!: () => void;
  const waiting = new Promise<void>((resolve) => {
    authWaitStarted = resolve;
  });
  let failForcedNetwork = false;
  const customFetch = async (input: string, init?: RequestInit) => {
    if (failForcedNetwork && input.includes("refresh=1")) {
      throw new TypeError("connection refused");
    }
    return fetch(input, init);
  };
  const team = await TeamProvider.load(store, {
    fetch: customFetch,
    retryIntervalMs: 30_000,
    authWaitTimeoutMs: 5_000,
    onAuthNeeded: (event) => {
      if (event.reason === "unauthorized" && event.source === "refresh") authWaitStarted();
    },
  });
  try {
    // 1. Refresh A (seq 1) hits 401 and blocks inside recoverAuth.
    await store.set(cred("cyc_gw_revoked_a"));
    await waiting;

    // 2. Forced user refresh B (seq 2) supersedes seq 1 and fails unreachable (schedules retry).
    failForcedNetwork = true;
    const forcedStatus = await team.refresh({ force: true });
    expect(forcedStatus).toMatchObject({ state: "error", reason: "unreachable" });

    // 3. Desktop's heal writes a fresh token via gateway.set: must start a new refresh instead of
    //    relying on the stale seq 1 waiter and getting stuck in "connecting".
    failForcedNetwork = false;
    validTokens.add("cyc_gw_healed_after_superseded");
    await store.set(cred("cyc_gw_healed_after_superseded"));
    await until(() => team.status().state === "connected", "recovered to connected");
    expect(team.status().models.length).toBe(3);
    expect(team.resolve("openai/gpt-5.4")?.apiKey).toBe("cyc_gw_healed_after_superseded");
  } finally {
    await team.close();
  }
});

test("inference 401 heal keeps status connected while waiting for credential update", async () => {
  const store = new GatewayCredentialStore(dir);
  let authWaitStarted!: () => void;
  const waiting = new Promise<void>((resolve) => {
    authWaitStarted = resolve;
  });
  const statesSeen: string[] = [];
  const team = await TeamProvider.load(store, {
    authWaitTimeoutMs: 2_000,
    onAuthNeeded: (event) => {
      if (event.reason === "unauthorized" && event.source === "inference") authWaitStarted();
    },
  });
  try {
    await store.set(cred("cyc_gw_validtoken1"));
    await until(() => team.status().state === "connected", "connected");
    team.onChange(() => statesSeen.push(team.status().state));

    const healPromise = team.recoverAuth("inference", { token: "cyc_gw_validtoken1" });
    await waiting;
    expect(team.status().state).toBe("connected");
    expect(statesSeen).toEqual([]);

    validTokens.add("cyc_gw_healed_quiet");
    await store.set(cred("cyc_gw_healed_quiet"));
    expect(await healPromise).toBe(true);
    await until(() => team.resolve("openai/gpt-5.4")?.apiKey === "cyc_gw_healed_quiet", "rotated");
    expect(statesSeen).not.toContain("connecting");
  } finally {
    await team.close();
  }
});
