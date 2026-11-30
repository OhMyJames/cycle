import { afterEach, expect, test } from "bun:test";
import {
  type Fetcher,
  InvalidGatewayUrl,
  PortalClient,
  PortalError,
  portalReasonOf,
  validateGatewayUrl,
} from "../src/index.ts";
import { type MockPortal, mockPortal } from "./mock-portal.ts";

let portal: MockPortal | null = null;
afterEach(() => {
  portal?.stop();
  portal = null;
});

test("validateGatewayUrl only accepts https or loopback http without credentials", () => {
  expect(validateGatewayUrl("https://cycle.ops.shrimpdot.ai/gateway/")).toBe(
    "https://cycle.ops.shrimpdot.ai/gateway",
  );
  for (const ok of ["http://127.0.0.1:8080", "http://localhost:1", "http://[::1]:9"]) {
    expect(validateGatewayUrl(ok)).toBe(ok);
  }
  for (const bad of [
    "http://gateway.example.com",
    "http://10.0.0.1",
    "ftp://127.0.0.1",
    "https://user:pw@gw.example.com",
    "not a url",
  ]) {
    expect(() => validateGatewayUrl(bad)).toThrow(InvalidGatewayUrl);
  }
  expect(() => new PortalClient("http://example.com")).toThrow(InvalidGatewayUrl);
});

test("an error about the address never repeats it", () => {
  try {
    validateGatewayUrl("http://user:secret@example.com");
  } catch (error) {
    expect(String(error)).not.toContain("secret");
  }
});

test("models requests /v1/models by default and /v1/models?refresh=1 when force is true", async () => {
  const requested: { url: string; auth: string | null }[] = [];
  const spy: Fetcher = async (url, init) => {
    const headers = new Headers(init?.headers);
    requested.push({ url, auth: headers.get("authorization") });
    return Response.json({ object: "list", data: [] });
  };
  const client = new PortalClient("https://cycle.ops.shrimpdot.ai/gateway/", { fetch: spy });
  await client.models("cyc_gw_secret");
  await client.models("cyc_gw_secret", { force: false });
  await client.models("cyc_gw_secret", { force: true });

  expect(requested).toEqual([
    {
      url: "https://cycle.ops.shrimpdot.ai/gateway/v1/models",
      auth: "Bearer cyc_gw_secret",
    },
    {
      url: "https://cycle.ops.shrimpdot.ai/gateway/v1/models",
      auth: "Bearer cyc_gw_secret",
    },
    {
      url: "https://cycle.ops.shrimpdot.ai/gateway/v1/models?refresh=1",
      auth: "Bearer cyc_gw_secret",
    },
  ]);
});

test("models parses the cloud/gateway normalized cycle metadata block", async () => {
  const spy: Fetcher = async () =>
    Response.json({
      object: "list",
      data: [
        {
          id: "magpie/gpt-6.1-sol",
          object: "model",
          name: "GPT-6.1 Sol",
          owned_by: "codex",
          context_length: 500_000,
          max_output_tokens: 32_768,
          cycle: {
            vendor: "openai",
            vendorName: "OpenAI",
            api: "openai-responses",
            contextWindow: 500_000,
            maxTokens: 32_768,
            reasoning: true,
            efforts: ["low", "medium", "high"],
            input: ["text", "image"],
          },
        },
        {
          id: "deepseek/deepseek-flash",
          object: "model",
          name: "DeepSeek Flash",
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
        },
      ],
    });
  const models = await new PortalClient("https://gw.example.com", { fetch: spy }).models(
    "cyc_gw_1",
  );
  expect(models).toEqual([
    {
      id: "magpie/gpt-6.1-sol",
      name: "GPT-6.1 Sol",
      ownedBy: "codex",
      contextLength: 500_000,
      maxOutputTokens: 32_768,
      cycle: {
        vendor: "openai",
        vendorName: "OpenAI",
        api: "openai-responses",
        contextWindow: 500_000,
        maxTokens: 32_768,
        reasoning: true,
        efforts: ["low", "medium", "high"],
        input: ["text", "image"],
      },
    },
    {
      id: "deepseek/deepseek-flash",
      name: "DeepSeek Flash",
      ownedBy: "deepseek",
      contextLength: 1_048_576,
      maxOutputTokens: 393_216,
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
  ]);
});

test("models keeps raw gateway fields when no cycle block is present", async () => {
  portal = mockPortal();
  const seeded = portal.seed("a");
  const client = new PortalClient(portal.url);
  const models = await client.models(seeded.token);
  expect(models.length).toBe(12);
  expect(models.find((m) => m.id === "deepseek/deepseek-flash")).toEqual({
    id: "deepseek/deepseek-flash",
    ownedBy: "deepseek",
    contextLength: 1_048_576,
    maxOutputTokens: 393_216,
  });
  expect(models.find((m) => m.id === "magpie-claude-code/claude-haiku-5-5")).toEqual(
    expect.objectContaining({ name: "Claude Haiku 5.5", contextLength: 1_000_000 }),
  );
});

test("portalReasonOf distinguishes every gateway failure reason accurately", () => {
  expect(portalReasonOf(new PortalError("down", { network: true }))).toBe("unreachable");
  expect(
    portalReasonOf(new PortalError("disabled", { status: 403, type: "account_disabled" })),
  ).toBe("account_disabled");
  expect(portalReasonOf(new PortalError("revoked", { status: 401, type: "token_revoked" }))).toBe(
    "unauthorized",
  );
  expect(portalReasonOf(new PortalError("bad", { status: 401 }))).toBe("unauthorized");
  expect(portalReasonOf(new PortalError("slow down", { status: 429, type: "rate_limited" }))).toBe(
    "rate_limited",
  );
  expect(portalReasonOf(new PortalError("slow down", { status: 429 }))).toBe("rate_limited");
  expect(portalReasonOf(new PortalError("no budget", { status: 402 }))).toBe("budget_exceeded");
  expect(
    portalReasonOf(new PortalError("no budget", { status: 429, type: "budget_exceeded" })),
  ).toBe("budget_exceeded");
  expect(
    portalReasonOf(new PortalError("unconfigured", { status: 503, type: "models_not_configured" })),
  ).toBe("not_configured");
  expect(
    portalReasonOf(new PortalError("upstream auth", { status: 502, type: "upstream_auth_error" })),
  ).toBe("gateway_error");
  expect(portalReasonOf(new PortalError("forbidden", { status: 403, type: "other_403" }))).toBe(
    "gateway_error",
  );
  expect(portalReasonOf(new PortalError("unavailable", { status: 503 }))).toBe("gateway_error");
  expect(portalReasonOf(new PortalError("boom", { status: 500 }))).toBe("gateway_error");
  expect(portalReasonOf(new Error("non-portal"))).toBe("other");
  expect(portalReasonOf("oops")).toBe("other");
});

test("a refusal carries the gateway's words and status, and never the token", async () => {
  portal = mockPortal();
  const client = new PortalClient(portal.url);
  const error = await client.models("cyc_gw_secret-value").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(PortalError);
  expect(error).toMatchObject({ status: 401, type: "mock", network: false });
  expect(String(error)).not.toContain("cyc_gw_secret-value");
});

test("an error body that echoes the token has it scrubbed", async () => {
  const echo: Fetcher = async () =>
    Response.json({ error: { message: "bad key cyc_gw_secret-value" } }, { status: 401 });
  const error = await new PortalClient("https://gw.example.com", { fetch: echo })
    .models("cyc_gw_secret-value")
    .catch((e: unknown) => e);
  expect(String(error)).not.toContain("cyc_gw_secret-value");
});

test("no answer is a network error without the request in it", async () => {
  const down: Fetcher = async () => {
    throw Object.assign(new Error("fetch failed for Bearer cyc_gw_secret-value"), {
      cause: { code: "ECONNREFUSED" },
    });
  };
  const client = new PortalClient("https://gw.example.com", { fetch: down });
  const error = await client.models("cyc_gw_secret-value").catch((e: unknown) => e);
  expect(error).toMatchObject({ network: true });
  expect(String(error)).toContain("ECONNREFUSED");
  expect(String(error)).not.toContain("cyc_gw_secret-value");
  expect((error as Error).cause).toBeUndefined();
});

test("requests refuse redirects", async () => {
  const seen: RequestInit[] = [];
  const spy: Fetcher = async (_url, init) => {
    seen.push(init ?? {});
    return Response.json({ data: [] });
  };
  await new PortalClient("https://gw.example.com", { fetch: spy }).models("t");
  expect(seen[0]?.redirect).toBe("error");
  expect(seen[0]?.signal).toBeDefined();
});

test("an answer of the wrong shape is a PortalError", async () => {
  const odd: Fetcher = async () => Response.json({ nope: 1 });
  const client = new PortalClient("https://gw.example.com", { fetch: odd });
  await expect(client.models("t")).rejects.toBeInstanceOf(PortalError);
});
