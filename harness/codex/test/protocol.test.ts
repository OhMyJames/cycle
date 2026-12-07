import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CODEX_NOTIFICATION_METHODS, CODEX_VERSION } from "../src/protocol.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

test("the harness pins one Codex app-server baseline and an explicit notification allowlist", () => {
  expect(CODEX_VERSION).toBe("0.174.0");
  expect(CODEX_NOTIFICATION_METHODS).toContain("thread/tokenUsage/updated");
  expect(CODEX_NOTIFICATION_METHODS).toContain("turn/plan/updated");
  expect(CODEX_NOTIFICATION_METHODS).not.toContain("unknown/notification");
});

test("docs/adapters/codex.md verified version matches @openai/codex in package.json", () => {
  const pkg = JSON.parse(
    readFileSync(resolve(REPO_ROOT, "harness/codex/package.json"), "utf8"),
  ) as { dependencies: Record<string, string> };
  const pinnedVersion = pkg.dependencies["@openai/codex"];
  expect(pinnedVersion).toBe(CODEX_VERSION);

  const doc = readFileSync(resolve(REPO_ROOT, "docs/adapters/codex.md"), "utf8");
  const match = doc.match(/验证所用版本[^0-9\n]*(\d+\.\d+\.\d+)/);
  expect(match?.[1]).toBe(pinnedVersion);
});
