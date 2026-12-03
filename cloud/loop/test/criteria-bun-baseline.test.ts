// A Project that configures no `verification` verifies exactly as main did before Project verification existed.
// Every value here was read from that baseline and is kept unchanged after; hashes stand for long prompt texts.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type * as Proto from "@cycle/protocol";
import { parseVerify, testLayers, verifyOutcome, withStrict } from "../src/criteria.ts";
import { decide } from "../src/policy.ts";
import { daemonWorkspace } from "../src/ports/daemon-workspace.ts";
import { ALLOWED_COMMANDS, UI_CRITERIA_GUIDE } from "../src/preflight.ts";
import { devBrief, graphPlannerBrief, triageBrief } from "../src/prompts/index.ts";
import type { Issue } from "../src/types.ts";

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
    [".venv/bin/pytest tests", undefined],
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
    "2c3c77630fa5b944fb3484a82eaf4e3106e7b1ed5ee55ac07da1f72fe2d2aae4",
  );
  const issue = { key: "CYC-1", title: "t", description: "d" } as Issue;
  expect(sha(graphPlannerBrief("I", issue))).toBe(
    "61d369c719659db66635d938f52e702b82ed80958ae2776844312be0a7b212ad",
  );
  expect(sha(devBrief("I", issue, []))).toBe(
    "edeb274f66cd924319b3e64e7784690ccdf2e58e7a17ee697eab381633547ad5",
  );
  const triage = triageBrief("I", {
    candidates: [],
    board: { todo: [], inProgress: [], pending: [], epics: [] },
    bodiesDir: "/b",
    readRoots: ["/r"],
    maxCriteria: 12,
  });
  expect(sha(triage)).toBe("dd30f613a1d987eafd4b94bf364bfafd6fb537c4888e65b9cc23249580be9a78");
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

test("install asks the daemon for its own install, with no argv and no env", async () => {
  const sent: Proto.WorktreeGitParams[] = [];
  const ws = daemonWorkspace({
    client: {
      capabilities: { worktreeExec: true },
      worktreeVerify: async () => ({ code: 0, output: "", timedOut: false }),
      worktreeGit: (async (p: Proto.WorktreeGitParams) => {
        sent.push(p);
        return { op: p.op, ok: true };
      }) as never,
      worktreeContext: (async () => ({})) as never,
    },
    exec: async () => ({ code: 0, output: "", timedOut: false }),
    env: {},
    repoRoot: "/repo",
    stateDir: "/state",
  });
  expect(await ws.install({ cwd: "/repo/wt", timeoutMs: 1000 }, "CYC-1")).toEqual({ ok: true });
  expect(sent).toEqual([{ op: "install", cwd: "/repo/wt", timeoutMs: 1000, runKey: "CYC-1" }]);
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
    ["bun run lint", "allow"],
    ["bun run typecheck", "allow"],
    ["bun run typecheck x", "ask"],
    ["bun run test:browser", "allow"],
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
    [".venv/bin/pytest tests", "ask"],
  ];
  for (const [command, expected] of cases)
    expect([command, dev(command)]).toEqual([command, expected]);
});
