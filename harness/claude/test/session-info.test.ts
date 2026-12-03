import { expect, test } from "bun:test";
import type { getSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { withSessionInfo } from "../src/run.ts";

test("each lookup sees its own CLAUDE_CONFIG_DIR until it settles, one at a time", async () => {
  const before = process.env.CLAUDE_CONFIG_DIR;
  const seen: string[] = [];
  const read = (async (sessionId: string) => {
    seen.push(`${sessionId}:start:${process.env.CLAUDE_CONFIG_DIR}`);
    await Bun.sleep(5);
    seen.push(`${sessionId}:end:${process.env.CLAUDE_CONFIG_DIR}`);
    return undefined;
  }) as unknown as typeof getSessionInfo;
  const a = withSessionInfo({ env: { CLAUDE_CONFIG_DIR: "/a" } }, read).sessionInfo;
  const b = withSessionInfo({ env: { CLAUDE_CONFIG_DIR: "/b" } }, read).sessionInfo;
  await Promise.all([a?.("one", "/w"), b?.("two", "/w")]);
  expect(seen).toEqual(["one:start:/a", "one:end:/a", "two:start:/b", "two:end:/b"]);
  expect(process.env.CLAUDE_CONFIG_DIR).toBe(before);
});

test("a lookup that fails does not hold up the next one", async () => {
  const read = (async (sessionId: string) => {
    if (sessionId === "bad") throw new Error("nope");
    return process.env.CLAUDE_CONFIG_DIR;
  }) as unknown as typeof getSessionInfo;
  const info = withSessionInfo({ env: { CLAUDE_CONFIG_DIR: "/c" } }, read).sessionInfo;
  await expect(info?.("bad", "/w")).rejects.toThrow("nope");
  expect(await info?.("good", "/w")).toBe("/c" as never);
});
