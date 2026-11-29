import { afterEach, expect, test } from "bun:test";
import {
  DEFAULT_TEAM_GATEWAY,
  type Fetcher,
  PortalClient,
  PortalError,
  resolveTeamGatewayUrl,
  validateGatewayUrl,
} from "../src/index.ts";
import { type MockPortal, mockPortal } from "./mock-portal.ts";

let portal: MockPortal | null = null;
afterEach(() => {
  portal?.stop();
  portal = null;
});

test("the gateway address defaults to the company's and only takes https or loopback http", () => {
  expect(resolveTeamGatewayUrl({})).toBe(DEFAULT_TEAM_GATEWAY);
  expect(resolveTeamGatewayUrl({ CYCLE_LLM_PORTAL: "" })).toBe(DEFAULT_TEAM_GATEWAY);
  expect(resolveTeamGatewayUrl({ CYCLE_LLM_PORTAL: "https://gw.example.com/" })).toBe(
    "https://gw.example.com",
  );
  for (const ok of ["http://127.0.0.1:8080", "http://localhost:1", "http://[::1]:9"]) {
    expect(validateGatewayUrl(ok)).toBe(ok);
  }
  for (const bad of [
    "http://llm-portal.example.com",
    "http://10.0.0.1",
    "ftp://127.0.0.1",
    "https://user:pw@gw.example.com",
    "not a url",
  ]) {
    expect(() => resolveTeamGatewayUrl({ CYCLE_LLM_PORTAL: bad })).toThrow();
  }
  expect(() => new PortalClient("http://example.com")).toThrow();
});

test("an error about the address never repeats it", () => {
  try {
    validateGatewayUrl("http://user:secret@example.com");
  } catch (error) {
    expect(String(error)).not.toContain("secret");
  }
});

test("mint, list, models and revoke go through the five endpoints", async () => {
  portal = mockPortal();
  const client = new PortalClient(portal.url);
  expect(await client.healthy()).toEqual({ ok: true, status: 200 });
  const { id, token } = await client.mint("sso-token", "cycle@mac#abc123");
  expect(id).toBe(1);
  expect((await client.models(token)).length).toBe(12);
  const listed = await client.tokens(token);
  expect(listed).toEqual([
    expect.objectContaining({ id, label: "cycle@mac#abc123", revokedAt: undefined }),
  ]);
  expect(await client.revoke(token, id)).toBe(true);
  expect(portal.tokens[0]?.revoked).toBe(true);
});

test("revoking a token that is gone is false, not an error", async () => {
  portal = mockPortal();
  const client = new PortalClient(portal.url);
  const { token } = await client.mint("sso-token", "a");
  expect(await client.revoke(token, 999)).toBe(false);
});

test("the models keep the gateway's context window, owner and name", async () => {
  portal = mockPortal();
  const client = new PortalClient(portal.url);
  const { token } = await client.mint("sso-token", "a");
  const models = await client.models(token);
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

test("a refusal carries the gateway's words and status, and never the token", async () => {
  portal = mockPortal();
  const client = new PortalClient(portal.url);
  const error = await client.models("vk-secret-value").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(PortalError);
  expect(error).toMatchObject({ status: 401, type: "mock", network: false });
  expect(String(error)).not.toContain("vk-secret-value");
});

test("an error body that echoes the token has it scrubbed", async () => {
  const echo: Fetcher = async () =>
    Response.json({ error: { message: "bad key vk-secret-value" } }, { status: 401 });
  const error = await new PortalClient("https://gw.example.com", { fetch: echo })
    .models("vk-secret-value")
    .catch((e: unknown) => e);
  expect(String(error)).not.toContain("vk-secret-value");
});

test("no answer is a network error without the request in it", async () => {
  const down: Fetcher = async () => {
    throw Object.assign(new Error("fetch failed for Bearer vk-secret-value"), {
      cause: { code: "ECONNREFUSED" },
    });
  };
  const client = new PortalClient("https://gw.example.com", { fetch: down });
  const error = await client.models("vk-secret-value").catch((e: unknown) => e);
  expect(error).toMatchObject({ network: true });
  expect(String(error)).toContain("ECONNREFUSED");
  expect(String(error)).not.toContain("vk-secret-value");
  expect((error as Error).cause).toBeUndefined();
  expect(await client.healthy()).toEqual({ ok: false, status: 0 });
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
  await expect(client.mint("s", "l")).rejects.toBeInstanceOf(PortalError);
  await expect(client.tokens("t")).rejects.toBeInstanceOf(PortalError);
});
