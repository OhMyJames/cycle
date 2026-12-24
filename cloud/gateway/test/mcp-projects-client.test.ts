import { expect, test } from "bun:test";
import { generateSigningKey } from "../src/keys.ts";
import { loadMcpConfig } from "../src/mcp-config.ts";
import { createMcpProjectsClient } from "../src/mcp-projects-client.ts";

const options = {
  baseUrl: "https://example.test/gateway",
  key: generateSigningKey(),
  now: Date.now,
};
test("project discovery bounds slow body and noncooperative fetch, cancels stream and limits concurrency", async () => {
  let cancelled = false;
  let calls = 0;
  const slow = createMcpProjectsClient({
    ...options,
    request: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"projects":['));
          },
          cancel() {
            cancelled = true;
          },
        }),
      ),
  });
  const stuck = createMcpProjectsClient({
    ...options,
    request: () => {
      calls++;
      return new Promise<Response>(() => {});
    },
  });
  const settle = (p: Promise<string[]>) =>
    p.then(
      () => "unexpected success",
      (e: Error) => e.message,
    );
  const jobs = Array.from({ length: 32 }, () => settle(stuck("user")));
  expect(await settle(stuck("user"))).toBe("projects unavailable");
  expect(calls).toBe(32);
  const results = await Promise.all([...jobs, settle(slow("user"))]);
  expect(results.every((r) => r === "projects unavailable")).toBe(true);
  expect(cancelled).toBe(true);
  expect(await settle(stuck("user"))).toBe("projects unavailable");
  expect(calls).toBe(32);
}, 10_000);
test("project response bounds and schema fail closed", async () => {
  for (const response of [
    new Response("x".repeat(65537)),
    Response.json({ projects: ["*"] }),
    Response.json({ projects: ["bad\nname"] }),
    Response.json({ projects: Array(257).fill("A") }),
    Response.json({ projects: ["x".repeat(65)] }),
    new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
  ]) {
    const read = createMcpProjectsClient({ ...options, request: async () => response });
    await expect(read("user")).rejects.toThrow("projects unavailable");
  }
});
test("MCP config default closed, strict opt in and controlled public clients", () => {
  expect(loadMcpConfig({}, options.baseUrl, ["desktop"])).toBeUndefined();
  for (const value of ["true", "yes", "", "2"])
    expect(() =>
      loadMcpConfig({ CYCLE_GATEWAY_MCP_ENABLED: value }, options.baseUrl, ["desktop"]),
    ).toThrow();
  const c = { clientId: "codex", name: "Codex", redirectUris: ["http://127.0.0.1:1/callback"] };
  const load = (clients: unknown) =>
    loadMcpConfig(
      { CYCLE_GATEWAY_MCP_ENABLED: "1", CYCLE_GATEWAY_MCP_CLIENTS_JSON: JSON.stringify(clients) },
      options.baseUrl,
      ["desktop"],
    );
  expect(load([c])?.resource).toBe(`${options.baseUrl}/cycle/mcp`);
  for (const clients of [
    [],
    [c, c],
    [{ ...c, clientId: "desktop" }],
    [{ ...c, name: " name " }],
    [{ ...c, name: "bad\nname" }],
    [{ ...c, redirectUris: ["http://evil.example/cb"] }],
    [{ ...c, redirectUris: ["http://localhost:1/cb"] }],
  ])
    expect(() => load(clients)).toThrow();
});
