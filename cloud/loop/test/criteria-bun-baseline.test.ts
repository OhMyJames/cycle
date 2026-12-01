// A5 (DECISIONS D5 negative red line): a Project that configures no `verification` (infra.CYC today) verifies exactly as
// it did at 30478e3. Written before project verification landed and kept unchanged after: every value here was read
// from the baseline. Hashes stand for long prompt texts, so a change of one byte shows.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { parseVerify, verifyOutcome, withStrict } from "../src/criteria.ts";
import { testLayers } from "../src/layers.ts";
import { decide } from "../src/policy.ts";
import { gitWorkspace } from "../src/ports/git.ts";
import { ALLOWED_COMMANDS, UI_CRITERIA_GUIDE } from "../src/preflight.ts";
import { graphPlannerBrief } from "../src/prompts/graph.ts";
import { triageBrief } from "../src/prompts/plan.ts";
import type { Exec, Issue } from "../src/types.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

test("parseVerify accepts the four bun forms and nothing else", () => {
  const cases: [string, string[] | undefined][] = [
    ["bun run check", ["bun", "run", "check"]],
    ["bun run test:browser", ["bun", "run", "test:browser"]],
    ["bun run test:integration", ["bun", "run", "test:integration"]],
    ["bun run test:integration web", ["bun", "run", "test:integration", "web"]],
    ["bun test ./a/b.test.ts", ["bun", "test", "./a/b.test.ts"]],
    ["bun test a/../b.ts", undefined],
    ["bun test /abs", undefined],
    ["bun test -x", undefined],
    ["bun run check --x", undefined],
    ["uv run pytest tests", undefined],
    ["bun run check; rm -rf /", undefined],
  ];
  for (const [command, expected] of cases)
    expect([command, parseVerify(command)]).toEqual([command, expected]);
});

test("testLayers keeps its path rules", () => {
  const check = ["bun", "run", "check"];
  const browser = ["bun", "run", "test:browser"];
  const integration = ["bun", "run", "test:integration"];
  expect(testLayers([])).toEqual([check]);
  expect(testLayers(["README.md"])).toEqual([check]);
  expect(testLayers(["packages/ui/x.tsx"])).toEqual([check, browser]);
  expect(testLayers(["apps/daemon/x.ts"])).toEqual([check, integration]);
  expect(testLayers(["apps/desktop/src/renderer/x.tsx", "apps/daemon/y.ts"])).toEqual([
    check,
    browser,
    integration,
  ]);
});

test("the texts that tell people and sessions which commands exist are unchanged", () => {
  expect(ALLOWED_COMMANDS).toBe(
    "bun run check, bun run test:browser, bun run test:integration [suite], bun test <path>",
  );
  expect(sha(UI_CRITERIA_GUIDE)).toBe(
    "ed516f988a8c7969f82e604a97b1093cb8c5a977a82403e8c8e51e9e6015acde",
  );
  const issue = { key: "CYC-1", title: "t", description: "d" } as Issue;
  expect(sha(graphPlannerBrief("I", issue))).toBe(
    "61d369c719659db66635d938f52e702b82ed80958ae2776844312be0a7b212ad",
  );
  const triage = triageBrief("I", {
    candidates: [],
    board: { todo: [], inProgress: [], pending: [], epics: [] },
    bodiesDir: "/b",
    readRoots: ["/r"],
    maxCriteria: 12,
  });
  expect(sha(triage)).toBe("f1ddced8f9915a27bbe93d224f4039d6274c31a1d56f1d1e916bdd40189fa9f8");
});

test("withStrict and verifyOutcome treat bun commands as before", () => {
  expect(withStrict(["bun", "run", "test:integration", "web"])).toEqual([
    "bun",
    "run",
    "test:integration",
    "web",
    "--strict",
  ]);
  expect(withStrict(["bun", "run", "test:integration"])).toEqual([
    "bun",
    "run",
    "test:integration",
  ]);
  expect(withStrict(["bun", "run", "check"])).toEqual(["bun", "run", "check"]);
  const ok = (output: string) => ({ code: 0, output, timedOut: false });
  expect(verifyOutcome(["bun", "run", "check"], ok(""))).toEqual({ failed: false, note: "" });
  expect(verifyOutcome(["bun", "test", "./a"], ok(" 3 pass\n 0 fail\n"))).toEqual({
    failed: false,
    note: "",
  });
  expect(verifyOutcome(["bun", "test", "./a"], ok(" 0 pass\n 2 skip\n"))).toEqual({
    failed: true,
    note: "0 pass, 2 skip: no test passed\n",
  });
  expect(verifyOutcome(["bun", "test", "./a"], ok("nothing"))).toEqual({
    failed: true,
    note: "no test summary in the output: cannot tell that any test ran\n",
  });
  expect(verifyOutcome(["bun", "run", "check"], { code: 1, output: "", timedOut: false })).toEqual({
    failed: true,
    note: "",
  });
});

test("install runs bun install", async () => {
  const seen: string[][] = [];
  const exec: Exec = async (argv) => {
    seen.push(argv);
    return { code: 0, output: "", timedOut: false };
  };
  const ws = gitWorkspace({ exec, env: {}, repoRoot: "/repo", remote: "origin" });
  await ws.install({ cwd: "/repo/wt", timeoutMs: 1000 });
  expect(seen).toEqual([["bun", "install"]]);
});

test("Dev's no-approval list is unchanged", () => {
  const W = "/repo/.agents/worktree/auto/cyc-1";
  const run = (command: string) => ({
    subject: { type: "tool_call", toolCall: { kind: "execute", rawInput: { command } } },
    options: [],
  });
  const dev = (command: string) => decide(run(command), { role: "dev", worktree: W }).decision;
  const cases: [string, "allow" | "ask"][] = [
    ["bun run check", "allow"],
    ["bun run check --fix", "ask"],
    ["bun run format", "allow"],
    ["bun run format x", "ask"],
    ["bun run lint", "allow"],
    ["bun run lint x", "ask"],
    ["bun run typecheck", "allow"],
    ["bun run typecheck x", "ask"],
    ["bun run test:browser", "allow"],
    ["bun run test:browser x", "ask"],
    ["bun run test:integration web", "allow"],
    ["bun run test:integration a b", "ask"],
    ["bun test ./a.test.ts", "allow"],
    ["bun test a.test.ts", "ask"],
    ["bun install --frozen-lockfile", "allow"],
    ["bun install left-pad", "ask"],
    ["git add a.ts", "allow"],
    ["git add ../a.ts", "ask"],
    ["git commit -m x", "allow"],
    ["git commit --amend", "ask"],
    ["git branch --show-current", "allow"],
    ["git branch -D x", "ask"],
    ["uv run pytest tests", "ask"],
  ];
  for (const [command, expected] of cases)
    expect([command, dev(command)]).toEqual([command, expected]);
});
