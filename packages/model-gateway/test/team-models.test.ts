import { expect, test } from "bun:test";
import type { Api, Model, ProviderStreams } from "@earendil-works/pi-ai";
import {
  type GatewayModel,
  NO_GATEWAY_TOOLS,
  parsePortalModels,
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
