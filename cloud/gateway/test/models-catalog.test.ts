import { describe, expect, test } from "bun:test";
import type { BifrostConfig } from "../src/config.ts";
import {
  CatalogUpstreamError,
  createModelsCatalog,
  normalizeBifrostModels,
  toModelListResponse,
} from "../src/models/catalog.ts";
import {
  BIFROST_NO_MCP_HEADERS,
  readErrorTextSafe,
  sanitizeInferenceBody,
  scrub,
  withAnswerLogprobs,
} from "../src/models/compat.ts";

/** Sample recorded Bifrost /v1/models payload (mirrors real production response shape). */
const BIFROST_SAMPLE = {
  data: [
    {
      id: "deepseek/deepseek-flash",
      normalized_name: "Deepseek Flash",
      context_length: 1048576,
      max_input_tokens: 1048576,
      max_output_tokens: 393216,
      owned_by: "deepseek",
    },
    {
      id: "deepseek/deepseek-v4-pro",
      normalized_name: "Deepseek V4 Pro",
      context_length: 1048576,
      max_input_tokens: 1000000,
      max_output_tokens: 393216,
      owned_by: "deepseek",
    },
    {
      id: "magpie-claude-code/claude-haiku-5-5",
      name: "Claude Haiku 5.5",
      alias: "claude/claude-haiku-5-5",
      created: 1735689600,
      max_input_tokens: 1000000,
    },
    {
      id: "magpie-claude-code/claude-opus-5-5",
      name: "Claude Opus 5.5",
      alias: "claude/claude-opus-5-5",
      created: 1735689600,
      max_input_tokens: 1000000,
    },
    {
      id: "magpie-claude-code/claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      alias: "claude/claude-sonnet-5-5",
      created: 1735689600,
      max_input_tokens: 1000000,
    },
    {
      id: "magpie/glm-5.3",
      alias: "zcode/GLM-5.3",
      created: 0,
      context_length: 1000000,
      owned_by: "zcode",
    },
    {
      id: "magpie/glm-5.3-flash",
      alias: "zcode/GLM-5.3-Flash",
      created: 0,
      context_length: 1000000,
      owned_by: "zcode",
    },
    {
      id: "magpie/gpt-6-luna",
      alias: "group/gpt-6-luna",
      created: 0,
      context_length: 272000,
      owned_by: "codex",
    },
    {
      id: "magpie/gpt-6.1-sol",
      alias: "group/gpt-6-1-sol",
      created: 0,
      context_length: 500000,
      owned_by: "codex",
    },
    {
      id: "typesafe/jev-1.13.0",
      name: "Jev 1.13.0",
      context_length: 65536,
      owned_by: "typesafe",
    },
    {
      id: "typesafe/jev-latest",
      name: "Jev (latest)",
      context_length: 65536,
      owned_by: "typesafe",
    },
    {
      id: "typesafe/jev-preview",
      name: "Jev (preview)",
      context_length: 65536,
      owned_by: "typesafe",
    },
  ],
  extra_fields: { request_type: "list_models", latency: 109 },
};

const bifrostConfig = (over: Partial<BifrostConfig> = {}): BifrostConfig => ({
  url: "http://127.0.0.1:8080",
  apiKey: "bf-secret-key-12345",
  modelsTtlMs: 60_000,
  modelsTimeoutMs: 5_000,
  ...over,
});

describe("normalizeBifrostModels", () => {
  test("filters non-chat typesafe/* and empty ids, and normalizes real Bifrost sample", () => {
    const models = normalizeBifrostModels([
      ...BIFROST_SAMPLE.data,
      { id: "" },
      { id: "   " },
      { name: "no-id" },
    ]);
    expect(models.length).toBe(9);
    expect(models.some((m) => m.id.startsWith("typesafe/"))).toBe(false);

    const byId = new Map(models.map((m) => [m.id, m]));

    expect(byId.get("magpie/gpt-6.1-sol")).toEqual({
      id: "magpie/gpt-6.1-sol",
      object: "model",
      name: "GPT-6.1 Sol",
      owned_by: "codex",
      context_length: 500_000,
      max_output_tokens: 16_384,
      cycle: {
        vendor: "openai",
        vendorName: "OpenAI",
        api: "openai-responses",
        contextWindow: 500_000,
        maxTokens: 16_384,
        reasoning: true,
        efforts: ["low", "medium", "high"],
        input: ["text", "image"],
      },
    });

    expect(byId.get("deepseek/deepseek-flash")).toMatchObject({
      name: "Deepseek Flash",
      owned_by: "deepseek",
      context_length: 1_048_576,
      max_output_tokens: 393_216,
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
    });

    expect(byId.get("deepseek/deepseek-v4-pro")).toMatchObject({
      name: "Deepseek V4 Pro",
      cycle: {
        vendor: "deepseek",
        vendorName: "DeepSeek",
        api: "openai-completions",
        contextWindow: 1_048_576,
        maxTokens: 393_216,
        reasoning: true,
        efforts: ["low", "medium", "high"],
        input: ["text"],
      },
    });

    expect(byId.get("magpie-claude-code/claude-opus-5-5")).toMatchObject({
      name: "Claude Opus 5.5",
      context_length: 1_000_000,
      max_output_tokens: 16_384,
      cycle: {
        vendor: "anthropic",
        vendorName: "Anthropic",
        api: "openai-completions",
        contextWindow: 1_000_000,
        maxTokens: 16_384,
        reasoning: true,
        efforts: ["low", "medium", "high", "max"],
        input: ["text", "image"],
      },
    });

    expect(byId.get("magpie/glm-5.3")).toMatchObject({
      name: "GLM-5.3",
      owned_by: "zcode",
      cycle: {
        vendor: "zai",
        vendorName: "Z.AI",
        api: "openai-completions",
        contextWindow: 1_000_000,
        maxTokens: 16_384,
        reasoning: true,
        efforts: ["low", "medium", "high"],
        input: ["text"],
      },
    });

    expect(toModelListResponse(models)).toEqual({ object: "list", data: models });
  });

  test("maps owned_by and route prefixes accurately for known and unknown vendors", () => {
    const models = normalizeBifrostModels([
      { id: "sub2api/gpt-5.2" },
      { id: "magpie-anthropic/claude-sonnet-4-5" },
      { id: "custom-route/some-model" },
      { id: "mystery/thing-1", owned_by: "acme" },
      { id: "openai-proxy/o3-mini", owned_by: "openai" },
    ]);
    const byId = new Map(models.map((m) => [m.id, m]));

    expect(byId.get("sub2api/gpt-5.2")).toMatchObject({
      name: "GPT-5.2",
      cycle: {
        vendor: "openai",
        vendorName: "OpenAI",
        api: "openai-responses",
        reasoning: true,
        efforts: ["low", "medium", "high"],
        input: ["text", "image"],
      },
    });

    expect(byId.get("magpie-anthropic/claude-sonnet-4-5")).toMatchObject({
      name: "Claude Sonnet 4.5",
      cycle: {
        vendor: "anthropic",
        vendorName: "Anthropic",
        api: "openai-completions",
        reasoning: true,
        input: ["text", "image"],
      },
    });

    expect(byId.get("custom-route/some-model")).toMatchObject({
      name: "custom-route/some-model",
      cycle: {
        vendor: "custom-route",
        vendorName: "custom-route",
        api: "openai-completions",
        contextWindow: 128_000,
        maxTokens: 16_384,
        reasoning: false,
        efforts: [],
        input: ["text"],
      },
    });

    expect(byId.get("mystery/thing-1")).toMatchObject({
      name: "mystery/thing-1",
      owned_by: "acme",
      cycle: {
        vendor: "acme",
        vendorName: "acme",
        api: "openai-completions",
        contextWindow: 128_000,
        maxTokens: 16_384,
        reasoning: false,
        efforts: [],
        input: ["text"],
      },
    });

    expect(byId.get("openai-proxy/o3-mini")?.cycle).toMatchObject({
      vendor: "openai",
      vendorName: "OpenAI",
      api: "openai-responses",
      reasoning: true,
      efforts: ["low", "medium", "high"],
    });
  });

  test("falls back from bare-id or empty name, and honors explicit upstream capability overrides", () => {
    const models = normalizeBifrostModels([
      {
        id: "magpie-claude-code/claude-haiku-5-5",
        name: "claude-haiku-5-5",
        context_length: -1,
        max_input_tokens: 777,
        max_output_tokens: 0,
      },
      {
        id: "magpie/gpt-6.1-sol",
        name: "   ",
        normalized_name: "gpt-6.1-sol",
        reasoning: false,
        input_modalities: ["text"],
      },
      {
        id: "mystery/reasoner-x",
        owned_by: "acme",
        name: "Reasoner X",
        reasoning: true,
        supported_reasoning_efforts: ["low", "high", "max"],
        input_modalities: ["text", "image", "audio"],
      },
    ]);

    expect(models[0]).toMatchObject({
      name: "Claude Haiku 5.5",
      context_length: 777,
      max_output_tokens: 16_384,
      cycle: { contextWindow: 777, maxTokens: 16_384 },
    });

    expect(models[1]).toMatchObject({
      name: "GPT-6.1 Sol",
      cycle: {
        reasoning: false,
        efforts: [],
        input: ["text"],
      },
    });

    expect(models[2]).toMatchObject({
      name: "Reasoner X",
      cycle: {
        reasoning: true,
        efforts: ["low", "high", "max"],
        input: ["text", "image"],
      },
    });
  });

  test("handles dated Claude ids, legacy Claude 3 non-reasoning vs 3.7 Sonnet, and non-reasoning GPT-5 chat variants", () => {
    const models = normalizeBifrostModels([
      { id: "magpie-anthropic/claude-sonnet-4-20250514" },
      { id: "magpie-anthropic/claude-sonnet-4-5-20250929" },
      { id: "magpie-anthropic/claude-opus-4-1-20250805" },
      { id: "magpie-anthropic/claude-3-5-sonnet-20241022" },
      { id: "magpie-anthropic/claude-3-haiku-20240307" },
      { id: "magpie-anthropic/claude-3-opus-20240229" },
      { id: "magpie-anthropic/claude-sonnet-3-5" },
      { id: "magpie-anthropic/claude-3-7-sonnet-20250219" },
      { id: "magpie-anthropic/claude-3.7-sonnet" },
      { id: "magpie-anthropic/claude-sonnet-3-7" },
      { id: "sub2api/gpt-5-chat-latest" },
      { id: "sub2api/gpt-5.1-chat" },
    ]);
    const byId = new Map(models.map((m) => [m.id, m]));

    expect(byId.get("magpie-anthropic/claude-sonnet-4-20250514")).toMatchObject({
      name: "Claude Sonnet 4",
      cycle: { reasoning: true, efforts: ["low", "medium", "high"], input: ["text", "image"] },
    });
    expect(byId.get("magpie-anthropic/claude-sonnet-4-5-20250929")).toMatchObject({
      name: "Claude Sonnet 4.5",
      cycle: { reasoning: true, efforts: ["low", "medium", "high"], input: ["text", "image"] },
    });
    expect(byId.get("magpie-anthropic/claude-opus-4-1-20250805")).toMatchObject({
      name: "Claude Opus 4.1",
      cycle: {
        reasoning: true,
        efforts: ["low", "medium", "high", "max"],
        input: ["text", "image"],
      },
    });

    for (const legacyId of [
      "magpie-anthropic/claude-3-5-sonnet-20241022",
      "magpie-anthropic/claude-3-haiku-20240307",
      "magpie-anthropic/claude-3-opus-20240229",
      "magpie-anthropic/claude-sonnet-3-5",
    ]) {
      expect(byId.get(legacyId)?.cycle).toMatchObject({
        reasoning: false,
        efforts: [],
        input: ["text", "image"],
      });
    }

    for (const thinkingId of [
      "magpie-anthropic/claude-3-7-sonnet-20250219",
      "magpie-anthropic/claude-3.7-sonnet",
      "magpie-anthropic/claude-sonnet-3-7",
    ]) {
      expect(byId.get(thinkingId)?.cycle).toMatchObject({
        reasoning: true,
        efforts: ["low", "medium", "high"],
        input: ["text", "image"],
      });
    }

    expect(byId.get("sub2api/gpt-5-chat-latest")).toMatchObject({
      name: "GPT-5 Chat Latest",
      cycle: {
        vendor: "openai",
        api: "openai-responses",
        reasoning: false,
        efforts: [],
        input: ["text", "image"],
      },
    });
    expect(byId.get("sub2api/gpt-5.1-chat")).toMatchObject({
      name: "GPT-5.1 Chat",
      cycle: { reasoning: false, efforts: [], input: ["text", "image"] },
    });
  });
});

describe("createModelsCatalog caching and single-flight", () => {
  test("sends expected upstream headers, caches within TTL, and refetches after TTL expiry", async () => {
    let clock = 1_000_000;
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchMock = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Response.json(BIFROST_SAMPLE);
    };

    const catalog = createModelsCatalog({
      config: bifrostConfig({ modelsTtlMs: 10_000 }),
      fetch: fetchMock,
      now: () => clock,
    });

    const first = await catalog.getModels();
    expect(first.length).toBe(9);
    expect(calls.length).toBe(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:8080/v1/models");
    expect(calls[0]?.init?.redirect).toBe("error");
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get("accept")).toBe("application/json");
    expect(headers.get("authorization")).toBe("Bearer bf-secret-key-12345");

    // Within TTL -> cache hit
    clock += 9_999;
    const second = await catalog.getModels();
    expect(second).toEqual(first);
    expect(calls.length).toBe(1);

    // At/past TTL -> cache miss
    clock += 1;
    const third = await catalog.getModels();
    expect(third.length).toBe(9);
    expect(calls.length).toBe(2);
  });

  test("omits authorization header when bifrost apiKey is not configured", async () => {
    let seenAuth: string | null = "unset";
    const catalog = createModelsCatalog({
      config: {
        url: "http://127.0.0.1:8080",
        modelsTtlMs: 60_000,
        modelsTimeoutMs: 5_000,
      },
      fetch: async (_url, init) => {
        seenAuth = new Headers(init?.headers).get("authorization");
        return Response.json({ data: [{ id: "magpie/gpt-6.1-sol", owned_by: "codex" }] });
      },
    });

    await catalog.getModels();
    expect(seenAuth).toBeNull();
  });

  test("coalesces concurrent requests into a single upstream call (single-flight)", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const catalog = createModelsCatalog({
      config: bifrostConfig({ modelsTtlMs: 60_000 }),
      fetch: async () => {
        calls++;
        await gate;
        return Response.json(BIFROST_SAMPLE);
      },
    });

    const p1 = catalog.getModels();
    const p2 = catalog.getModels();
    const p3 = catalog.getModels();
    release();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(calls).toBe(1);
    expect(r1.length).toBe(9);
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
  });

  test("refresh=true bypasses cache and updates cache on success, preserving error on failure", async () => {
    let clock = 1_000;
    let version = 1;
    let failNext = false;
    let calls = 0;

    const catalog = createModelsCatalog({
      config: bifrostConfig({ modelsTtlMs: 60_000 }),
      now: () => clock,
      fetch: async () => {
        calls++;
        if (failNext) {
          return Response.json(
            { error: { message: "bad key bf-secret-key-12345" } },
            { status: 401, headers: { "x-bifrost-trace-id": "tr-1" } },
          );
        }
        return Response.json({
          data: [{ id: `magpie/gpt-6.${version}-sol`, owned_by: "codex" }],
        });
      },
    });

    const initial = await catalog.getModels();
    expect(initial[0]?.id).toBe("magpie/gpt-6.1-sol");
    expect(calls).toBe(1);

    // Refresh updates cache
    version = 2;
    clock += 1_000;
    const refreshed = await catalog.getModels({ refresh: true });
    expect(refreshed[0]?.id).toBe("magpie/gpt-6.2-sol");
    expect(calls).toBe(2);

    // Subsequent cached read sees refreshed data
    const cached = await catalog.getModels();
    expect(cached[0]?.id).toBe("magpie/gpt-6.2-sol");
    expect(calls).toBe(2);

    // Failed refresh throws scrubbed UpstreamError and does not wipe valid cache
    failNext = true;
    let caught: unknown;
    try {
      await catalog.getModels({ refresh: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CatalogUpstreamError);
    const upErr = caught as CatalogUpstreamError;
    expect(upErr.status).toBe(401);
    expect(upErr.traceId).toBe("tr-1");
    expect(upErr.bodyText).not.toContain("bf-secret-key-12345");
    expect(upErr.bodyText).toContain("***");

    // Existing valid cache remains intact after failed refresh
    const stillCached = await catalog.getModels();
    expect(stillCached[0]?.id).toBe("magpie/gpt-6.2-sol");
  });

  test("coalesces concurrent refreshes and prevents older in-flight fetch from overwriting newer refresh", async () => {
    let calls = 0;
    const resolvers: Array<(res: Response) => void> = [];
    const catalog = createModelsCatalog({
      config: bifrostConfig({ modelsTtlMs: 60_000 }),
      fetch: () => {
        calls++;
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });

    // 1. Start an older normal cold-cache fetch
    const coldFetch = catalog.getModels();
    expect(calls).toBe(1);

    // 2. While it is in-flight, two concurrent refreshes arrive -> coalesced into one second fetch
    const ref1 = catalog.getModels({ refresh: true });
    const ref2 = catalog.getModels({ refresh: true });
    expect(calls).toBe(2);

    // 3. Newer refresh completes FIRST
    resolvers[1]?.(Response.json({ data: [{ id: "magpie/gpt-6.2-sol", owned_by: "codex" }] }));
    const [r1, r2] = await Promise.all([ref1, ref2]);
    expect(r1[0]?.id).toBe("magpie/gpt-6.2-sol");
    expect(r2[0]?.id).toBe("magpie/gpt-6.2-sol");

    // 4. Older cold fetch completes AFTER -> must NOT overwrite the newer cached entry
    resolvers[0]?.(Response.json({ data: [{ id: "magpie/gpt-6.1-sol", owned_by: "codex" }] }));
    const coldResult = await coldFetch;
    expect(coldResult[0]?.id).toBe("magpie/gpt-6.1-sol");

    const cached = await catalog.getModels();
    expect(cached[0]?.id).toBe("magpie/gpt-6.2-sol");
    expect(calls).toBe(2);
  });

  test("disables caching when modelsTtlMs is 0", async () => {
    let calls = 0;
    const catalog = createModelsCatalog({
      config: bifrostConfig({ modelsTtlMs: 0 }),
      fetch: async () => {
        calls++;
        return Response.json({ data: [{ id: "magpie/gpt-6.1-sol", owned_by: "codex" }] });
      },
    });

    await catalog.getModels();
    await catalog.getModels();
    expect(calls).toBe(2);
  });

  test("clears inflight after failure so next call retries, and reports network/invalid-payload errors", async () => {
    let mode: "network" | "bad-json" | "ok" = "network";
    let calls = 0;
    const catalog = createModelsCatalog({
      config: bifrostConfig(),
      fetch: async () => {
        calls++;
        if (mode === "network") throw new Error("connect ECONNREFUSED bf-secret-key-12345");
        if (mode === "bad-json") return new Response("not-json", { status: 200 });
        return Response.json({ data: [{ id: "magpie/gpt-6.1-sol", owned_by: "codex" }] });
      },
    });

    await expect(catalog.getModels()).rejects.toMatchObject({
      name: "CatalogUpstreamError",
      network: true,
    });

    mode = "bad-json";
    await expect(catalog.getModels()).rejects.toMatchObject({
      name: "CatalogUpstreamError",
      network: false,
      status: 502,
    });

    mode = "ok";
    const ok = await catalog.getModels();
    expect(ok.length).toBe(1);
    expect(calls).toBe(3);
  });

  test("reports mid-body stream failure or timeout on 200 catalog as network error (upstream_unreachable)", async () => {
    const catalog = createModelsCatalog({
      config: bifrostConfig({ modelsTimeoutMs: 50 }),
      fetch: async () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"data":['));
          },
          pull(controller) {
            controller.error(new DOMException("The operation timed out.", "TimeoutError"));
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/json", "x-bifrost-trace-id": "tr-body-timeout" },
        });
      },
    });

    await expect(catalog.getModels()).rejects.toMatchObject({
      name: "CatalogUpstreamError",
      network: true,
      traceId: "tr-body-timeout",
    });
  });

  test("bounds 200 catalog body reads and cancels oversized catalog streams", async () => {
    let pulledChunks = 0;
    let cancelled = false;
    const chunk = new Uint8Array(256 * 1024).fill(0x20);

    const catalog = createModelsCatalog({
      config: bifrostConfig(),
      fetch: async () => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulledChunks < 64) {
              pulledChunks++;
              controller.enqueue(chunk);
              return;
            }
            controller.close();
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/json", "x-bifrost-trace-id": "tr-huge-cat" },
        });
      },
    });

    await expect(catalog.getModels()).rejects.toMatchObject({
      name: "CatalogUpstreamError",
      network: false,
      status: 502,
      traceId: "tr-huge-cat",
    });
    expect(cancelled).toBe(true);
    expect(pulledChunks).toBeLessThanOrEqual(20);
  });

  test("bounds non-2xx catalog error body reads and scrubs secrets", async () => {
    let pulledChunks = 0;
    let cancelled = false;
    const chunk = new Uint8Array(16 * 1024).fill(0x78);

    const catalog = createModelsCatalog({
      config: bifrostConfig(),
      fetch: async () => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulledChunks === 0) {
              pulledChunks++;
              controller.enqueue(new TextEncoder().encode("fail bf-secret-key-12345 "));
              return;
            }
            if (pulledChunks < 32) {
              pulledChunks++;
              controller.enqueue(chunk);
              return;
            }
            controller.close();
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, {
          status: 500,
          headers: { "content-type": "text/plain", "x-bifrost-trace-id": "tr-cat-big-err" },
        });
      },
    });

    let caught: unknown;
    try {
      await catalog.getModels();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CatalogUpstreamError);
    const upErr = caught as CatalogUpstreamError;
    expect(upErr.status).toBe(500);
    expect(upErr.traceId).toBe("tr-cat-big-err");
    expect(upErr.bodyText).not.toContain("bf-secret-key-12345");
    expect(upErr.bodyText).toContain("***");
    expect(cancelled).toBe(true);
    expect(pulledChunks).toBeLessThanOrEqual(6);
  });
});

describe("compat request sanitization and scrubbing", () => {
  test("exports empty Bifrost MCP disable headers", () => {
    expect(BIFROST_NO_MCP_HEADERS).toEqual({
      "x-bf-mcp-include-clients": "",
      "x-bf-mcp-include-tools": "",
    });
  });

  test("responses requests strip service_tier and prompt_cache_*, patch assistant output_text logprobs, and keep legal fields", () => {
    const body = {
      model: "magpie/gpt-6.1-sol",
      stream: true,
      store: false,
      service_tier: "priority",
      prompt_cache_key: "cache-k",
      prompt_cache_retention: "24h",
      prompt_cache_options: { ttl: 300 },
      reasoning: { effort: "high" },
      input: [
        {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "first" },
            { type: "output_text", text: "already-has", logprobs: [{ token: "a" }] },
            { type: "refusal", refusal: "no" },
          ],
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hello" }],
        },
        {
          type: "function_call",
          name: "read",
          arguments: "{}",
        },
      ],
    };
    const snapshot = structuredClone(body);

    const sanitized = sanitizeInferenceBody(body, "responses");

    // Original input is never mutated
    expect(body).toEqual(snapshot);

    expect(sanitized).toEqual({
      model: "magpie/gpt-6.1-sol",
      stream: true,
      store: false,
      reasoning: { effort: "high" },
      input: [
        {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "first", logprobs: [] },
            { type: "output_text", text: "already-has", logprobs: [{ token: "a" }] },
            { type: "refusal", refusal: "no" },
          ],
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hello" }],
        },
        {
          type: "function_call",
          name: "read",
          arguments: "{}",
        },
      ],
    });
  });

  test("chat_completions requests strip only service_tier and keep reasoning_effort and prompt_cache_*", () => {
    const body = {
      model: "deepseek/deepseek-v4-pro",
      stream: true,
      service_tier: "priority",
      reasoning_effort: "high",
      prompt_cache_key: "keep-me",
      messages: [{ role: "user", content: "hi" }],
    };

    const sanitized = sanitizeInferenceBody(body, "chat_completions");
    expect(sanitized).toEqual({
      model: "deepseek/deepseek-v4-pro",
      stream: true,
      reasoning_effort: "high",
      prompt_cache_key: "keep-me",
      messages: [{ role: "user", content: "hi" }],
    });
  });

  test("clean bodies are returned unchanged and withAnswerLogprobs ignores non-arrays or already-populated items", () => {
    const clean = { model: "magpie/gpt-6.1-sol", store: false, input: [] };
    expect(sanitizeInferenceBody(clean, "responses")).toBe(clean);
    expect(withAnswerLogprobs("not-an-array")).toBeUndefined();
    expect(
      withAnswerLogprobs([
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "ok", logprobs: [] }],
        },
      ]),
    ).toBeUndefined();
  });

  test("scrub redacts all secret occurrences, ignores empty/undefined secrets, and handles overlapping secrets", () => {
    expect(
      scrub("auth failed for secret-long-token and secret-long and cyc_gw_abc", [
        undefined,
        "",
        "secret-long",
        "secret-long-token",
        "cyc_gw_abc",
      ]),
    ).toBe("auth failed for *** and *** and ***");
    expect(scrub("no secrets here", ["missing"])).toBe("no secrets here");
  });

  test("readErrorTextSafe scrubs secrets that straddle the byte limit or the extended read boundary", async () => {
    const secret = "bf-super-secret-token-9999";
    // 1. Secret starts 10 bytes before maxBytes (straddles maxBytes)
    const straddlingLimit = `${"a".repeat(22)}${secret}${"z".repeat(40)}`;
    const out1 = await readErrorTextSafe(new Response(straddlingLimit), 32, [secret]);
    expect(out1).not.toContain(secret);
    expect(out1).not.toContain("bf-super-s");
    expect(out1).toContain("***");

    // 2. Secret starts right before maxBytes + secret.length (straddles the extended cut)
    const straddlingExtended = `${"b".repeat(32 + secret.length - 10)}${secret}${"y".repeat(40)}`;
    const out2 = await readErrorTextSafe(new Response(straddlingExtended), 32, [secret]);
    expect(out2).not.toContain(secret);
    expect(out2).not.toContain("bf-super-s");

    // 3. Normal truncated text ending in a single character matching secret[0] is not mangled
    const normalEndingInB = `${"x".repeat(32 + secret.length - 1)}b${"z".repeat(40)}`;
    const out3 = await readErrorTextSafe(new Response(normalEndingInB), 32, [secret]);
    expect(out3.endsWith("b")).toBe(true);
    expect(out3).not.toContain("***");
  });
});
