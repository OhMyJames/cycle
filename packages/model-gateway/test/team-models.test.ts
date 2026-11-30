import { afterEach, expect, test } from "bun:test";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Model,
  ProviderStreams,
} from "@earendil-works/pi-ai";
import {
  type Gateway,
  type GatewayModel,
  type ModelStream,
  NO_GATEWAY_TOOLS,
  parsePortalModels,
  startGateway,
  teamModelInfo,
  vendorName,
  withAnswerLogprobs,
  withoutRefusedFields,
} from "../src/index.ts";
import { MODELS_FIXTURE } from "./mock-portal.ts";

const entries: GatewayModel[] = (
  (MODELS_FIXTURE as { data: Record<string, unknown>[] }).data ?? []
).map((e) => ({
  id: String(e.id),
  ...(typeof e.name === "string" ? { name: e.name } : {}),
  ...(typeof e.owned_by === "string" ? { ownedBy: e.owned_by } : {}),
  ...(typeof e.context_length === "number"
    ? { contextLength: e.context_length }
    : typeof e.max_input_tokens === "number"
      ? { contextLength: e.max_input_tokens }
      : {}),
}));
const models = parsePortalModels(entries, "https://gw.example.com/");
const byId = (id: string) => {
  const found = models.find((m) => m.id === id);
  if (!found) throw new Error(`no ${id}`);
  return found;
};

test("non-chat typesafe models are dropped", () => {
  expect(models.some((m) => m.id.startsWith("typesafe/"))).toBe(false);
  expect(models.length).toBe(entries.length - 3);
});

test("vendors are the real makers, whatever the supplier route", () => {
  const vendors = Object.fromEntries(models.map((m) => [m.id, vendorName(m.vendor ?? "")]));
  expect(vendors).toMatchObject({
    "deepseek/deepseek-flash": "DeepSeek",
    "magpie-claude-code/claude-opus-5-5": "Anthropic",
    "magpie/gpt-6.1-sol": "OpenAI",
    "magpie/glm-5.3": "Z.AI",
  });
  expect(Object.values(vendors)).not.toContain("magpie");
  expect(vendorName("mystery")).toBe("mystery");
});

test("OpenAI models use responses with no mid-conversation effort", () => {
  const gpt = byId("magpie/gpt-6.1-sol");
  expect(gpt.api).toBe("openai-responses");
  expect(gpt.compat).toMatchObject({ supportsMidConvoEffort: false });
});

test("other vendors use completions without store, with mid-conversation system messages", () => {
  for (const id of [
    "deepseek/deepseek-flash",
    "magpie/glm-5.3",
    "magpie-claude-code/claude-opus-5-5",
  ]) {
    const model = byId(id);
    expect(model.api).toBe("openai-completions");
    expect(model.compat).toMatchObject({
      supportsStore: false,
      supportsMidConvoSystemMessages: true,
    });
  }
});

test("only Claude gets the anthropic cache format", () => {
  expect(byId("magpie-claude-code/claude-haiku-5-5").compat).toMatchObject({
    cacheControlFormat: "anthropic",
  });
  expect(JSON.stringify(byId("deepseek/deepseek-flash").compat)).not.toContain("cacheControl");
  expect(JSON.stringify(byId("magpie/gpt-6.1-sol").compat)).not.toContain("cacheControl");
});

test("every model carries the headers that keep the gateway's MCP tools out, and its own address", () => {
  for (const model of models) {
    expect(model.headers).toMatchObject(NO_GATEWAY_TOOLS);
    expect(model.headers?.["x-bf-mcp-include-clients"]).toBe("");
    expect(model.baseUrl).toBe("https://gw.example.com/v1");
    expect(model.provider).toBe("cycle-team");
  }
});

test("the context window is the gateway's, and a bare-id name gives way to pi-ai's", () => {
  expect(byId("deepseek/deepseek-flash").contextWindow).toBe(1_048_576);
  expect(byId("magpie-claude-code/claude-haiku-5-5").contextWindow).toBe(1_000_000);
  const [claude] = parsePortalModels(
    [{ id: "magpie-claude-code/claude-haiku-5-5", name: "claude-haiku-5-5", contextLength: 777 }],
    "https://gw.example.com",
  );
  expect(claude?.name).not.toBe("claude-haiku-5-5");
  expect(claude?.contextWindow).toBe(777);
  const [empty] = parsePortalModels(
    [{ id: "magpie-claude-code/claude-haiku-5-5", name: "" }],
    "https://gw.example.com",
  );
  expect(empty?.name).not.toBe("");
});

test("an unknown model gets conservative defaults", () => {
  const [one] = parsePortalModels(
    [{ id: "mystery/thing-1", ownedBy: "acme" }],
    "https://gw.example.com",
  );
  expect(one).toMatchObject({
    name: "mystery/thing-1",
    api: "openai-completions",
    vendor: "acme",
    reasoning: false,
    contextWindow: 128_000,
    maxTokens: 16_384,
  });
  const [openai] = parsePortalModels(
    [{ id: "sub2api/gpt-unknown", ownedBy: "codex" }],
    "https://gw.example.com",
  );
  expect(openai).toMatchObject({ api: "openai-responses", vendor: "openai" });
});

const fakeApi = (seen: { body: unknown }): ProviderStreams => {
  const run = async (model: Model<Api>, _c: unknown, options: unknown) => {
    const hook = (options as { onPayload?: (p: unknown, m: Model<Api>) => Promise<unknown> })
      .onPayload;
    const original = (options as { payload: unknown }).payload;
    const replaced = await hook?.(original, model);
    seen.body = replaced ?? original;
    return {} as never;
  };
  return { stream: run, streamSimple: run } as unknown as ProviderStreams;
};

test("responses requests lose service_tier and prompt_cache_*, keep store, gain logprobs", async () => {
  const seen = { body: null as unknown };
  const api = withoutRefusedFields(fakeApi(seen));
  const body = {
    store: false,
    service_tier: "priority",
    prompt_cache_key: "k",
    prompt_cache_retention: "24h",
    prompt_cache_options: {},
    reasoning: { effort: "high" },
    input: [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "yo" }] },
    ],
  };
  await api.stream(byId("magpie/gpt-6.1-sol"), {} as never, { payload: body } as never);
  expect(seen.body).toEqual({
    store: false,
    reasoning: { effort: "high" },
    input: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "hi", logprobs: [] }],
      },
      { type: "message", role: "user", content: [{ type: "input_text", text: "yo" }] },
    ],
  });
});

test("completions requests lose service_tier but keep reasoning_effort and prompt_cache_key", async () => {
  const seen = { body: null as unknown };
  const api = withoutRefusedFields(fakeApi(seen));
  const body = { service_tier: "priority", reasoning_effort: "high", prompt_cache_key: "k" };
  await api.streamSimple(byId("deepseek/deepseek-flash"), {} as never, { payload: body } as never);
  expect(seen.body).toEqual({ reasoning_effort: "high", prompt_cache_key: "k" });
});

test("a payload hook that ran before is honoured, and a clean body is left alone", async () => {
  const seen = { body: null as unknown };
  const api = withoutRefusedFields(fakeApi(seen));
  const clean = { store: false, input: [] };
  await api.stream(byId("magpie/gpt-6.1-sol"), {} as never, { payload: clean } as never);
  expect(seen.body).toBe(clean);
});

test("logprobs are only added where missing", () => {
  expect(withAnswerLogprobs("x")).toBeUndefined();
  expect(
    withAnswerLogprobs([
      { type: "message", role: "assistant", content: [{ type: "output_text", logprobs: [1] }] },
    ]),
  ).toBeUndefined();
});

test("parsePortalModels and teamModelInfo consume normalized cloud/gateway cycle metadata", () => {
  const normalized: GatewayModel[] = [
    {
      id: "acme/nova-pro",
      name: "Nova Pro",
      contextLength: 200_000,
      maxOutputTokens: 16_384,
      cycle: {
        vendor: "moonshot",
        vendorName: "Moonshot AI",
        api: "openai-completions",
        contextWindow: 256_000,
        maxTokens: 32_768,
        reasoning: true,
        efforts: ["low", "medium", "high", "max", "unknown-tier"],
        input: ["text", "image"],
      },
    },
    {
      id: "magpie/gpt-6.1-sol",
      name: "GPT-6.1 Sol",
      ownedBy: "codex",
      cycle: {
        vendor: "openai",
        vendorName: "OpenAI",
        api: "openai-responses",
        contextWindow: 500_000,
        maxTokens: 64_000,
        reasoning: true,
        efforts: ["low", "medium", "high"],
        input: ["text", "image"],
      },
    },
    {
      id: "deepseek/deepseek-flash",
      name: "DeepSeek Flash",
      cycle: {
        vendor: "deepseek",
        vendorName: "DeepSeek",
        api: "openai-completions",
        contextWindow: 1_048_576,
        maxTokens: 393_216,
        reasoning: false,
        efforts: [],
        input: ["text"],
      },
    },
  ];

  const parsed = parsePortalModels(normalized, "https://cycle.ops.shrimpdot.ai/gateway/");
  expect(parsed).toHaveLength(3);

  const nova = parsed[0];
  if (!nova) throw new Error("missing nova");
  expect(nova).toMatchObject({
    id: "acme/nova-pro",
    name: "Nova Pro",
    provider: "cycle-team",
    baseUrl: "https://cycle.ops.shrimpdot.ai/gateway/v1",
    api: "openai-completions",
    vendor: "moonshot",
    vendorName: "Moonshot AI",
    contextWindow: 256_000,
    maxTokens: 32_768,
    reasoning: true,
    input: ["text", "image"],
    headers: NO_GATEWAY_TOOLS,
    compat: {
      supportsStore: false,
      supportsMidConvoSystemMessages: true,
      supportsReasoningEffort: true,
    },
  });
  expect(teamModelInfo(nova)).toEqual({
    id: "team/acme/nova-pro",
    name: "Nova Pro",
    description: "Moonshot AI",
    efforts: [
      { id: "low", description: "" },
      { id: "medium", description: "" },
      { id: "high", description: "" },
      { id: "max", description: "" },
    ],
    defaultEffort: "medium",
    images: true,
    contextWindow: 256_000,
    provider: { id: "team:moonshot", name: "Moonshot AI" },
  });

  const gpt = parsed[1];
  if (!gpt) throw new Error("missing gpt");
  expect(gpt).toMatchObject({
    api: "openai-responses",
    vendor: "openai",
    vendorName: "OpenAI",
    contextWindow: 500_000,
    maxTokens: 64_000,
    reasoning: true,
    input: ["text", "image"],
    compat: { supportsMidConvoEffort: false },
  });
  expect(teamModelInfo(gpt).efforts.map((e) => e.id)).toEqual(["low", "medium", "high"]);

  const flash = parsed[2];
  if (!flash) throw new Error("missing flash");
  expect(teamModelInfo(flash)).toMatchObject({
    efforts: [],
    defaultEffort: null,
    images: false,
    contextWindow: 1_048_576,
    provider: { id: "team:deepseek", name: "DeepSeek" },
  });
});

// ---- startGateway: pre-first-chunk 401 retry & gone team model guidance ----

let activeGateway: Gateway | null = null;
afterEach(() => {
  activeGateway?.stop();
  activeGateway = null;
});

const TEAM_TEST_MODEL: Model<Api> = {
  id: "magpie/gpt-6.1-sol",
  name: "GPT-6.1 Sol",
  api: "openai-responses",
  provider: "cycle-team",
  baseUrl: "https://gw.example.com/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 500_000,
  maxTokens: 32_768,
};

const assistantMsg = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text: "ok" }],
  api: "openai-responses",
  provider: "cycle-team",
  model: "magpie/gpt-6.1-sol",
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: 0,
  ...overrides,
});

async function* play(events: AssistantMessageEvent[]): AsyncIterable<AssistantMessageEvent> {
  yield* events;
}

const okEvents = (text: string): AssistantMessageEvent[] => {
  const msg = assistantMsg({ content: [{ type: "text", text }] });
  return [
    { type: "text_start", contentIndex: 0, partial: msg },
    { type: "text_delta", contentIndex: 0, delta: text, partial: msg },
    { type: "text_end", contentIndex: 0, content: text, partial: msg },
    { type: "done", reason: "stop", message: msg },
  ];
};

const errorEvents = (errorMessage: string): AssistantMessageEvent[] => [
  {
    type: "error",
    reason: "error",
    error: assistantMsg({ content: [], stopReason: "error", errorMessage }),
  },
];

async function postResponses(gateway: Gateway, model: string, token = "gw-tok"): Promise<Response> {
  return fetch(`${gateway.url}/responses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    }),
  });
}

test("startGateway retries once with refreshed apiKey on pre-first-chunk 401 (both pi-ai formats)", async () => {
  for (const errText of [
    '401: {"type":"token_revoked","message":"Gateway token has been revoked."}',
    'cycle-team API error (401): {"type":"token_revoked","message":"Gateway token has been revoked."}',
  ]) {
    let key = "cyc_gw_old";
    const seenKeys: (string | null)[] = [];
    const unauthorizedCalls: string[] = [];

    const stream: ModelStream = (_model, _context, request) => {
      seenKeys.push(request.apiKey);
      if (request.apiKey === "cyc_gw_old") return play(errorEvents(errText));
      return play(okEvents("healed"));
    };

    activeGateway?.stop();
    activeGateway = startGateway({
      token: "gw-tok",
      resolve: (ref) =>
        ref === "team/magpie/gpt-6.1-sol" ? { model: TEAM_TEST_MODEL, apiKey: key } : null,
      onUnauthorized: async (ref) => {
        unauthorizedCalls.push(ref);
        key = "cyc_gw_fresh";
        return true;
      },
      stream,
    });

    const response = await postResponses(activeGateway, "team/magpie/gpt-6.1-sol");
    expect(response.status).toBe(200);
    const sse = await response.text();
    expect(sse).toContain('"delta":"healed"');
    expect(sse).not.toContain("response.failed");
    expect(unauthorizedCalls).toEqual(["team/magpie/gpt-6.1-sol"]);
    expect(seenKeys).toEqual(["cyc_gw_old", "cyc_gw_fresh"]);
  }
});

test("startGateway stops after a single 401 retry and does not loop when retry also fails", async () => {
  let attempts = 0;
  let healCalls = 0;
  activeGateway = startGateway({
    token: "gw-tok",
    resolve: () => ({ model: TEAM_TEST_MODEL, apiKey: `cyc_gw_${attempts}` }),
    onUnauthorized: async () => {
      healCalls++;
      return true;
    },
    stream: () => {
      attempts++;
      return play(errorEvents("cycle-team API error (401): still revoked"));
    },
  });

  const response = await postResponses(activeGateway, "team/magpie/gpt-6.1-sol");
  expect(response.status).toBe(400);
  expect(healCalls).toBe(1);
  expect(attempts).toBe(2);
});

test("startGateway does not retry when onUnauthorized returns false or throws", async () => {
  for (const mode of ["false", "throw"] as const) {
    let attempts = 0;
    activeGateway?.stop();
    activeGateway = startGateway({
      token: "gw-tok",
      resolve: () => ({ model: TEAM_TEST_MODEL, apiKey: "cyc_gw_old" }),
      onUnauthorized: async () => {
        if (mode === "throw") throw new Error("heal exploded");
        return false;
      },
      stream: () => {
        attempts++;
        return play(errorEvents("401: revoked"));
      },
    });
    const response = await postResponses(activeGateway, "team/magpie/gpt-6.1-sol");
    expect(response.status).toBe(400);
    expect(attempts).toBe(1);
  }
});

test("startGateway never invokes onUnauthorized for non-401 errors or mid-stream errors", async () => {
  for (const errText of [
    '403: {"type":"account_disabled","message":"User account is disabled."}',
    'cycle-team API error (403): {"type":"account_disabled"}',
    "400: invalid request",
    "404: model_not_found",
    "429: rate_limited",
    "500: upstream returned 401",
  ]) {
    let healCalls = 0;
    activeGateway?.stop();
    activeGateway = startGateway({
      token: "gw-tok",
      resolve: () => ({ model: TEAM_TEST_MODEL, apiKey: "cyc_gw_1" }),
      onUnauthorized: async () => {
        healCalls++;
        return true;
      },
      stream: () => play(errorEvents(errText)),
    });
    await postResponses(activeGateway, "team/magpie/gpt-6.1-sol");
    expect(healCalls).toBe(0);
  }

  // Mid-stream 401 after first content event must NOT trigger onUnauthorized.
  let midStreamHealCalls = 0;
  activeGateway?.stop();
  activeGateway = startGateway({
    token: "gw-tok",
    resolve: () => ({ model: TEAM_TEST_MODEL, apiKey: "cyc_gw_1" }),
    onUnauthorized: async () => {
      midStreamHealCalls++;
      return true;
    },
    stream: () => {
      const msg = assistantMsg({ content: [{ type: "text", text: "partial" }] });
      return play([
        { type: "text_start", contentIndex: 0, partial: msg },
        { type: "text_delta", contentIndex: 0, delta: "partial", partial: msg },
        ...errorEvents("401: revoked mid-stream"),
      ]);
    },
  });
  const res = await postResponses(activeGateway, "team/magpie/gpt-6.1-sol");
  expect(res.status).toBe(200);
  const body = await res.text();
  expect(body).toContain('"delta":"partial"');
  expect(body).toContain("response.failed");
  expect(midStreamHealCalls).toBe(0);
});

test("startGateway returns actionable switch guidance when a team/* model is no longer available", async () => {
  activeGateway = startGateway({
    token: "gw-tok",
    resolve: () => null,
  });

  const teamRes = await postResponses(activeGateway, "team/magpie/retired-model");
  expect(teamRes.status).toBe(400);
  const teamBody = (await teamRes.json()) as { error: { message: string } };
  expect(teamBody.error.message).toBe(
    'The team model "magpie/retired-model" is no longer available from the company gateway. Switch to another model in session settings.',
  );

  const ownRes = await postResponses(activeGateway, "anthropic/claude-gone");
  expect(ownRes.status).toBe(400);
  const ownBody = (await ownRes.json()) as { error: { message: string } };
  expect(ownBody.error.message).toContain("No provider in Cycle's settings offers the model");
});

test("startGateway reports missing team model when re-resolve returns null after 401 heal", async () => {
  let available = true;
  activeGateway = startGateway({
    token: "gw-tok",
    resolve: () => (available ? { model: TEAM_TEST_MODEL, apiKey: "cyc_gw_old" } : null),
    onUnauthorized: async () => {
      available = false;
      return true;
    },
    stream: () => play(errorEvents("401: token_revoked")),
  });

  const res = await postResponses(activeGateway, "team/magpie/gpt-6.1-sol");
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: { message: string } };
  expect(body.error.message).toBe(
    'The team model "magpie/gpt-6.1-sol" is no longer available from the company gateway. Switch to another model in session settings.',
  );
});

test("parsePortalModels falls back per-field when cycle block is partial", () => {
  const [model] = parsePortalModels(
    [
      {
        id: "magpie-claude-code/claude-opus-5-5",
        name: "Claude Opus 5.5",
        contextLength: 1_000_000,
        cycle: {
          vendor: "anthropic",
          efforts: ["low", "medium", "high", "max"],
        },
      },
    ],
    "https://gw.example.com",
  );
  expect(model).toMatchObject({
    api: "openai-completions",
    vendor: "anthropic",
    contextWindow: 1_000_000,
    compat: { cacheControlFormat: "anthropic" },
  });
});

test("unknown reasoning completions models align supportsReasoningEffort with teamModelInfo efforts", () => {
  const [noEfforts, unknownOnly, validEfforts] = parsePortalModels(
    [
      {
        id: "acme/reasoner-no-efforts",
        name: "Reasoner No Efforts",
        cycle: {
          vendor: "acme",
          api: "openai-completions",
          reasoning: true,
        },
      },
      {
        id: "acme/reasoner-unknown-efforts",
        name: "Reasoner Unknown Efforts",
        cycle: {
          vendor: "acme",
          api: "openai-completions",
          reasoning: true,
          efforts: ["cosmic"],
        },
      },
      {
        id: "acme/reasoner-valid-efforts",
        name: "Reasoner Valid Efforts",
        cycle: {
          vendor: "acme",
          api: "openai-completions",
          reasoning: true,
          efforts: ["low", "high", "cosmic"],
        },
      },
    ],
    "https://gw.example.com",
  );
  if (!noEfforts || !unknownOnly || !validEfforts) throw new Error("missing parsed models");

  expect(noEfforts.compat).toMatchObject({ supportsReasoningEffort: false });
  expect(teamModelInfo(noEfforts).efforts).toEqual([]);
  expect(teamModelInfo(noEfforts).defaultEffort).toBeNull();

  expect(unknownOnly.compat).toMatchObject({ supportsReasoningEffort: false });
  expect(teamModelInfo(unknownOnly).efforts).toEqual([]);
  expect(teamModelInfo(unknownOnly).defaultEffort).toBeNull();

  expect(validEfforts.compat).toMatchObject({ supportsReasoningEffort: true });
  expect(teamModelInfo(validEfforts).efforts.map((e) => e.id)).toEqual(["low", "high"]);
  expect(teamModelInfo(validEfforts).defaultEffort).toBe("low");
});

test("startGateway passes failedApiKey to onUnauthorized and notifies onAccountDisabled on pre-first-chunk 403 account_disabled", async () => {
  const seenAuthCalls: { ref: string; apiKey: string | null }[] = [];
  let key = "cyc_gw_old_key";
  activeGateway = startGateway({
    token: "gw-tok",
    resolve: () => ({ model: TEAM_TEST_MODEL, apiKey: key }),
    onUnauthorized: async (ref, failedApiKey) => {
      seenAuthCalls.push({ ref, apiKey: failedApiKey });
      key = "cyc_gw_new_key";
      return true;
    },
    stream: (_model, _context, req) =>
      req.apiKey === "cyc_gw_old_key" ? play(errorEvents("401: revoked")) : play(okEvents("ok")),
  });
  const healedRes = await postResponses(activeGateway, "team/magpie/gpt-6.1-sol");
  expect(healedRes.status).toBe(200);
  expect(seenAuthCalls).toEqual([{ ref: "team/magpie/gpt-6.1-sol", apiKey: "cyc_gw_old_key" }]);

  for (const errText of [
    '403: {"error":{"type":"account_disabled","message":"User account is disabled."}}',
    'cycle-team API error (403): {"type":"account_disabled","message":"User account is disabled."}',
    '403: {"detail":{"code":"account_disabled","message":"User account is disabled."}}',
  ]) {
    const disabledCalls: { ref: string; apiKey: string | null }[] = [];
    let attempts = 0;
    activeGateway?.stop();
    activeGateway = startGateway({
      token: "gw-tok",
      resolve: () => ({ model: TEAM_TEST_MODEL, apiKey: "cyc_gw_1" }),
      onAccountDisabled: (ref, failedApiKey) => {
        disabledCalls.push({ ref, apiKey: failedApiKey });
      },
      stream: () => {
        attempts++;
        return play(errorEvents(errText));
      },
    });
    const res = await postResponses(activeGateway, "team/magpie/gpt-6.1-sol");
    expect(res.status).toBe(400);
    expect(attempts).toBe(1);
    expect(disabledCalls).toEqual([{ ref: "team/magpie/gpt-6.1-sol", apiKey: "cyc_gw_1" }]);
  }

  // Other 403 or non-403 mentioning account_disabled must NOT trigger onAccountDisabled.
  for (const errText of [
    '403: {"error":{"type":"forbidden","message":"Forbidden"}}',
    '401: {"error":{"type":"account_disabled"}}',
  ]) {
    const disabledCalls: string[] = [];
    activeGateway?.stop();
    activeGateway = startGateway({
      token: "gw-tok",
      resolve: () => ({ model: TEAM_TEST_MODEL, apiKey: "cyc_gw_1" }),
      onAccountDisabled: (ref) => {
        disabledCalls.push(ref);
      },
      stream: () => play(errorEvents(errText)),
    });
    await postResponses(activeGateway, "team/magpie/gpt-6.1-sol");
    expect(disabledCalls).toEqual([]);
  }
});
