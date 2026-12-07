import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CODEX_NOTIFICATION_METHODS, CODEX_VERSION } from "../src/protocol.ts";

test("the harness pins one Codex app-server baseline and an explicit notification allowlist", () => {
  expect(CODEX_VERSION).toBe("0.174.0");
  expect(CODEX_NOTIFICATION_METHODS).toContain("thread/tokenUsage/updated");
  expect(CODEX_NOTIFICATION_METHODS).toContain("turn/plan/updated");
  expect(CODEX_NOTIFICATION_METHODS).not.toContain("unknown/notification");
});

test("@openai/codex in package.json matches CODEX_VERSION", () => {
  const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, "../package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  expect(pkg.dependencies["@openai/codex"]).toBe(CODEX_VERSION);
});
