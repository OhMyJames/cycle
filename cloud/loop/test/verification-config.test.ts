// A Project's own verification commands (spec §2; DECISIONS D5, D5.1, D14, D15, D18 N2).

import { expect, test } from "bun:test";
import { parseConfigFile } from "../src/config-file.ts";
import { parseVerify, verifyArgv, verifyOutcome, withStrict } from "../src/criteria.ts";
import {
  projectAllowedText,
  readPytestSummary,
  type Verification,
  VerificationSchema,
} from "../src/verify-rules.ts";

export const PY: Verification = {
  install: ["uv", "sync", "--frozen"],
  gate: [
    ["uv", "run", "ruff", "check", "."],
    ["uv", "run", "pytest", "-q"],
  ],
  allow: [
    { argv: ["uv", "run", "pytest"], rest: "pytest-nodes", evidence: "pytest" },
    { argv: ["uv", "run", "ruff", "check"], rest: "paths" },
  ],
  guide: "测试放在 tests/ 下。",
};

test("an acceptance command must fit an allowed shape or be a gate command", () => {
  const cases: [string, boolean][] = [
    ["uv run pytest tests", true],
    ["uv run pytest tests/test_a.py tests/test_b.py", true],
    ["uv run pytest tests/test_a.py::test_x", true],
    ["uv run pytest tests/test_a.py::TestA::test_x", true],
    ["uv run ruff check src/a.py", true],
    ["uv run ruff check .", true],
    ["uv run pytest -q", true],
    ["uv run pytest", false],
    ["uv run pytest ../x", false],
    ["uv run pytest /abs", false],
    ["uv run pytest -k x", false],
    ["uv run pytest tests/a.py::test_x[1]", false],
    ["uv run pytest tests/a.py::", false],
    ["uv run pytest tests/a.py::1x", false],
    ["uv run ruff check", false],
    ["uv run ruff check . --fix", false],
    ["uv run pytest tests; rm -rf /", false],
    ["bun run check", false],
    ["bun test ./a.test.ts", false],
  ];
  for (const [command, ok] of cases)
    expect([command, parseVerify(command, PY) !== undefined]).toEqual([command, ok]);
  expect(verifyArgv(["uv run pytest tests", "bun run check"], PY)).toEqual({
    ok: false,
    rejected: ["bun run check"],
  });
  expect(verifyArgv(["uv run pytest tests"], PY)).toEqual({
    ok: true,
    argv: [["uv", "run", "pytest", "tests"]],
  });
});

test("withStrict leaves a Project's commands alone", () => {
  const argv = ["bun", "run", "test:integration", "web"];
  expect(withStrict(argv, { ...PY, gate: [argv] })).toEqual(argv);
});

test("pytest evidence: some test must have passed (D14)", () => {
  const ok = (output: string) => ({ code: 0, output, timedOut: false });
  const pytest = ["uv", "run", "pytest", "tests"];
  expect(verifyOutcome(pytest, ok("..\n3 passed, 1 skipped in 0.12s\n"), PY)).toEqual({
    failed: false,
    note: "3 passed, 1 skipped\n",
  });
  expect(verifyOutcome(pytest, ok("===== 3 passed in 0.12s =====\n"), PY)).toEqual({
    failed: false,
    note: "",
  });
  expect(verifyOutcome(pytest, ok("===== 0 passed, 2 skipped in 0.1s =====\n"), PY)).toEqual({
    failed: true,
    note: "0 passed, 2 skipped：没有测试通过\n",
  });
  expect(verifyOutcome(pytest, ok("====== 2 skipped in 0.1s ======"), PY).failed).toBe(true);
  expect(verifyOutcome(pytest, ok("all good"), PY)).toEqual({
    failed: true,
    note: "输出里没有 pytest 汇总行，无法确认有测试跑过\n",
  });
  // Colour codes are taken out first.
  expect(
    readPytestSummary("\u001b[32m\u001b[1m5 passed\u001b[0m\u001b[32m in 1.02s\u001b[0m"),
  ).toEqual({
    passed: 5,
    skipped: 0,
  });
  // The gate's own pytest is covered by the prefix too.
  expect(verifyOutcome(["uv", "run", "pytest", "-q"], ok("no tests ran in 0.01s"), PY).failed).toBe(
    true,
  );
  // A shape without evidence: the exit code alone.
  expect(verifyOutcome(["uv", "run", "ruff", "check", "."], ok(""), PY)).toEqual({
    failed: false,
    note: "",
  });
  expect(verifyOutcome(pytest, { code: 1, output: "", timedOut: false }, PY).failed).toBe(true);
});

test("the allowed commands read as one line", () => {
  expect(projectAllowedText(PY)).toBe(
    "uv run pytest <path>[::test], uv run ruff check <path>, uv run ruff check ., uv run pytest -q",
  );
});

const entry = (verification: unknown) =>
  JSON.stringify({
    repoRoot: "/r",
    projectKey: "HUB",
    stateDir: "/s",
    planKey: "k",
    verification,
  });

test("loop.json takes a verification section and keeps it", () => {
  expect(parseConfigFile(entry(PY)).verification).toEqual(PY);
  expect(parseConfigFile(entry(undefined)).verification).toBeUndefined();
});

test("a verification section that could run anything is refused, naming the Project and the field", () => {
  const bad =
    (allow: unknown[], more: Record<string, unknown> = {}) =>
    () =>
      parseConfigFile(entry({ gate: [["uv", "run", "pytest"]], allow, ...more }));
  const shape = (argv: string[]) => ({ argv, rest: "none" });
  for (const argv of [
    ["sh", "x"],
    ["bash"],
    ["zsh", "-c"],
    ["env", "pytest"],
    ["sudo", "pytest"],
    ["xargs", "pytest"],
    ["python", "-c"],
    ["uv", "run", "python3", "-m", "pytest"],
    ["uv", "run"],
    ["poetry", "run"],
    ["pipx", "run"],
    ["npx"],
  ])
    expect(bad([shape(argv)])).toThrow(/Project HUB: invalid verification\.allow\.0\.argv/);
  expect(bad([{ argv: ["uv", "run", "pytest"], rest: "anything" }])).toThrow(
    /verification\.allow\.0\.rest/,
  );
  expect(bad([{ argv: ["uv", "run", "pytest"], rest: "none", evidence: "junit" }])).toThrow(
    /verification\.allow\.0\.evidence/,
  );
  expect(bad([shape(["uv", "run", "pytest;rm"])])).toThrow(/verification\.allow\.0\.argv\.2/);
  expect(() => parseConfigFile(entry({ allow: [shape(["uv", "run", "pytest"])] }))).toThrow(
    /verification\.gate/,
  );
  expect(bad([], {})).toThrow(/verification\.allow/);
  expect(bad([shape(["uv", "run", "pytest"])], { guide: "x".repeat(2001) })).toThrow(
    /verification\.guide/,
  );
  expect(bad([shape(["uv", "run", "pytest"])], { extra: 1 })).toThrow(/verification/);
  expect(VerificationSchema.safeParse(PY).success).toBe(true);
});

// ---- The Project's rules reach the run: preflight, install, gate, criteria, prompts (spec §2.3, §2.6, §2.7) ----

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/db/store.ts";
import { Pipeline } from "../src/pipeline.ts";
import type { Exec, Issue, TurnResult } from "../src/types.ts";
import {
  config,
  done,
  FakeSessions,
  FakeTracker,
  issue,
  makeExec,
  PASS,
  REVIEW_MERGE,
  type World,
} from "./helpers.ts";

const pyDescription = `## 背景与证据
x

## 范围
x

## 非目标
x

## 涉及面
x

## 验收标准

1. 报价有下限。验证：\`uv run pytest tests/test_quote.py::test_floor\`
2. 门禁通过。验证：\`uv run ruff check .\`
`;

const runPy = async (
  verification: Verification,
  pytestOutput: string,
  description = pyDescription,
  dev: (TurnResult | Error)[] = [done()],
) => {
  const dir = await mkdtemp(join(tmpdir(), "loop-py-"));
  const world: World = {
    fail: new Set(),
    calls: [],
    dirty: false,
    qaWrites: false,
    headSha: "abc",
    ciResponses: [],
    ciLogs: {},
    prState: "OPEN",
    prMerge: [["MERGED", "UNKNOWN"]],
    mergeTreeOutput: "",
    ignoredDirs: "",
  };
  const base = makeExec(world);
  const exec: Exec = async (argv, o) => {
    if (argv[0] === "uv" && argv.includes("pytest")) {
      world.calls.push(argv.join(" "));
      return { code: 0, output: pytestOutput, timedOut: false };
    }
    return base(argv, o);
  };
  const tracker = new FakeTracker([issue({ description } as Partial<Issue>)]);
  const sessions = new FakeSessions({ dev, qa: [done(PASS)], review: [done(REVIEW_MERGE)] });
  const now = () => new Date("2026-11-25T00:00:00Z");
  const store = SqliteStore.open(dir, now);
  const pipeline = new Pipeline({
    config: config({ stateDir: dir, verification }),
    tracker,
    sessions,
    exec,
    store,
    clock: { now },
    log: () => {},
    env: { PATH: "/bin" },
    sleep: async () => {},
    stopped: () => false,
  });
  // A script that runs out throws out of the step: what was sent before it is what the test reads.
  const result = await pipeline
    .step()
    .catch((error: Error) => ({ status: `threw: ${error.message}` }));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  return { result, world, sessions, tracker, store, cleanup };
};

test("a Python work item runs on the Project's commands from install to delivery", async () => {
  const s = await runPy(PY, "...\n3 passed in 0.10s\n");
  try {
    expect(s.result.status).toBe("delivered");
    const ran = s.world.calls;
    expect(ran).toContain("uv sync --frozen");
    expect(ran).toContain("uv run ruff check .");
    expect(ran).toContain("uv run pytest -q");
    expect(ran).toContain("uv run pytest tests/test_quote.py::test_floor");
    expect(ran.some((c) => c.startsWith("bun "))).toBe(false);
    const devPrompt = s.sessions.prompts.find((p) => p.role === "dev")?.prompt ?? "";
    expect(devPrompt).toContain("`uv run ruff check .`, then `uv run pytest -q`");
    expect(devPrompt).not.toContain("`bun run check`");
  } finally {
    await s.cleanup();
  }
});

test("a pytest run where nothing passed sends the work back to Dev (D14)", async () => {
  const s = await runPy(PY, "===== 0 passed, 2 skipped in 0.1s =====\n", pyDescription, [
    done(),
    new Error("stop here"),
  ]);
  try {
    expect(s.result.status).not.toBe("delivered");
    const fix = s.sessions.prompts.filter((p) => p.role === "dev").at(1)?.prompt ?? "";
    expect(fix).toContain("0 passed, 2 skipped：没有测试通过");
  } finally {
    await s.cleanup();
  }
});

test("a Python Project sends back a criterion written as a bun command, naming its own forms", async () => {
  const s = await runPy(PY, "", pyDescription.replace("uv run ruff check .", "bun run check"));
  try {
    expect(s.result.status).toBe("rejected");
    const said = s.tracker.comments.join("\n");
    expect(said).toContain("`bun run check`");
    expect(said).toContain("uv run pytest <path>[::test]");
  } finally {
    await s.cleanup();
  }
});

test("a Project with verification but no install command installs nothing", async () => {
  const { install: _, ...noInstall } = PY;
  const s = await runPy(noInstall, "3 passed in 0.1s");
  try {
    expect(s.result.status).toBe("delivered");
    expect(s.world.calls.some((c) => c.includes("install") || c.startsWith("uv sync"))).toBe(false);
  } finally {
    await s.cleanup();
  }
});

// ---- D15: the Project's commands need no approval in Dev ----

import { decide, devShapes } from "../src/policy.ts";

test("Dev runs the Project's gate, install and acceptance shapes without asking; QA does not (D15)", () => {
  const W = "/repo/.agents/worktree/auto/hub-1";
  const ask = (command: string, role: "dev" | "qa", devAllow = devShapes(PY)) =>
    decide(
      {
        subject: { type: "tool_call", toolCall: { kind: "execute", rawInput: { command } } },
        options: [],
      },
      { role, worktree: W, devAllow },
    ).decision;
  const cases: [string, "allow" | "ask"][] = [
    ["uv run pytest tests/test_a.py::test_x", "allow"],
    ["uv run pytest tests", "allow"],
    ["uv run pytest -q", "allow"],
    ["uv run ruff check .", "allow"],
    ["uv run ruff check src/a.py", "allow"],
    ["uv sync --frozen", "allow"],
    ["uv sync", "ask"],
    ["uv run pytest ../x", "ask"],
    ["uv run pytest /etc", "ask"],
    ["uv run pytest -k x", "ask"],
    ["uv run python -c 1", "ask"],
    ["bun run check", "allow"],
  ];
  for (const [command, expected] of cases)
    expect([command, ask(command, "dev")]).toEqual([command, expected]);
  expect(ask("uv run pytest tests", "qa")).toBe("deny");
  // No verification: nothing is added.
  expect(devShapes(null)).toEqual([]);
  expect(ask("uv run pytest tests", "dev", devShapes(undefined))).toBe("ask");
});

// ---- D21.1: the executor's own gate, as the Loop meets it (spec §3.3, §3.6) ----

import { daemonWorkspace } from "../src/ports/daemon-workspace.ts";
import { gitWorkspace } from "../src/ports/git.ts";
import type { WorktreeClient } from "../src/ports/sessions.ts";
import { notAllowedText, TOO_OLD_FOR_ENV, TOO_OLD_TO_INSTALL } from "../src/verify-rules.ts";

const refused = Object.assign(new Error("Command is not allowed: uv"), {
  code: -32602,
  data: { reason: "command_not_allowed" },
});

const fakeExecutor = (capabilities: Record<string, unknown>, failWith?: Error) => {
  const sent: Record<string, unknown>[] = [];
  const client: WorktreeClient = {
    capabilities,
    worktreeVerify: async () => {
      if (failWith) throw failWith;
      return { code: 0, output: "1 passed in 0.1s", timedOut: false };
    },
    worktreeGit: (async (params: Record<string, unknown>) => {
      sent.push(params);
      if (failWith) throw failWith;
      return { op: "install", ok: true };
    }) as WorktreeClient["worktreeGit"],
    worktreeContext: (async () => ({})) as unknown as WorktreeClient["worktreeContext"],
  };
  const ws = daemonWorkspace({
    client,
    exec: async () => ({ code: 0, output: "", timedOut: false }),
    env: {},
    repoRoot: "@repo/g/hub",
    stateDir: "/tmp/never-written",
  });
  return { ws, sent };
};
const at = { cwd: "/wt", timeoutMs: 1000 };

test("an executor that reads install argv is given the Project's install command", async () => {
  const { ws, sent } = fakeExecutor({ worktreeExec: true, worktreeExecPrograms: true });
  expect(await ws.install(at, "HUB-1", ["uv", "sync", "--frozen"])).toEqual({ ok: true });
  expect(sent).toEqual([
    {
      op: "install",
      cwd: "/wt",
      runKey: "HUB-1",
      argv: ["uv", "sync", "--frozen"],
      timeoutMs: 1000,
    },
  ]);
});

test("bun install, or no command, sends no argv: what an older executor understands (A5)", async () => {
  const { ws, sent } = fakeExecutor({ worktreeExec: true });
  expect(await ws.install(at, "CYC-1", ["bun", "install"])).toEqual({ ok: true });
  expect(await ws.install(at, "CYC-1")).toEqual({ ok: true });
  expect(sent.map((p) => "argv" in p)).toEqual([false, false]);
});

test("an executor too old to read install argv is not asked: the run is told why", async () => {
  const { ws, sent } = fakeExecutor({ worktreeExec: true });
  expect(await ws.install(at, "HUB-1", ["uv", "sync"])).toEqual({
    ok: false,
    error: TOO_OLD_TO_INSTALL,
  });
  expect(sent).toEqual([]);
});

test("an executor that does not allow uv: install says which config to change", async () => {
  const { ws } = fakeExecutor({ worktreeExec: true, worktreeExecPrograms: true }, refused);
  expect(await ws.install(at, "HUB-1", ["uv", "sync"])).toEqual({
    ok: false,
    error: notAllowedText("uv"),
  });
});

test("a verify command whose program the executor refuses Blocks the run, not a fix round", async () => {
  const { ws } = fakeExecutor({ worktreeExec: true, worktreeExecPrograms: true }, refused);
  expect(await ws.verify?.(at, "HUB-1", ["uv", "run", "pytest", "tests"])).toMatchObject({
    code: 1,
    notAllowed: "uv",
  });
  const { install: _, ...noInstall } = PY;
  const dir = await mkdtemp(join(tmpdir(), "loop-py-refused-"));
  try {
    const world: World = {
      fail: new Set(),
      calls: [],
      dirty: false,
      qaWrites: false,
      headSha: "abc",
      ciResponses: [],
      ciLogs: {},
      prState: "OPEN",
      prMerge: [["MERGED", "UNKNOWN"]],
      mergeTreeOutput: "",
      ignoredDirs: "",
    };
    const exec = makeExec(world);
    const local = gitWorkspace({ exec, env: {}, repoRoot: "/repo", remote: "origin" });
    const now = () => new Date("2026-11-25T00:00:00Z");
    const tracker = new FakeTracker([issue({ description: pyDescription } as Partial<Issue>)]);
    const pipeline = new Pipeline({
      config: config({ stateDir: dir, verification: noInstall }),
      tracker,
      sessions: new FakeSessions({ dev: [done()], qa: [] }),
      exec,
      workspace: {
        ...local,
        verify: async (_at, _key, argv) => ({
          code: 1,
          output: "Command is not allowed",
          timedOut: false,
          notAllowed: argv[0],
        }),
      },
      store: SqliteStore.open(dir, now),
      clock: { now },
      log: () => {},
      env: { PATH: "/bin" },
      sleep: async () => {},
      stopped: () => false,
    });
    const result = await pipeline.step();
    expect(result).toMatchObject({ status: "blocked" });
    expect(tracker.comments.join("\n")).toContain("executor.verifyPrograms");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- D25: a Project's env, for uv's index and PYTHONDONTWRITEBYTECODE ----

test("verification.env takes uv's, pip's and PYTHONDONTWRITEBYTECODE only", () => {
  const withEnv = (env: unknown) => VerificationSchema.safeParse({ ...PY, env }).success;
  expect(
    withEnv({ PYTHONDONTWRITEBYTECODE: "1", UV_INDEX_URL: "https://m/simple", PIP_NO_INPUT: "1" }),
  ).toBe(true);
  for (const bad of [
    { HOME: "/x" },
    { PATH: "/x" },
    { LD_PRELOAD: "x" },
    { uv_x: "1" },
    { UV_X: "a\u0000" },
  ])
    expect([bad, withEnv(bad)]).toEqual([bad, false]);
  expect(() =>
    parseConfigFile(
      JSON.stringify({
        repoRoot: "/r",
        projectKey: "HUB",
        stateDir: "/s",
        planKey: "k",
        verification: { ...PY, env: { HOME: "/x" } },
      }),
    ),
  ).toThrow(/verification\.env/);
});

const recordingExecutor = (capabilities: Record<string, unknown>) => {
  const verifies: Record<string, unknown>[] = [];
  const gits: Record<string, unknown>[] = [];
  const client: WorktreeClient = {
    capabilities,
    worktreeVerify: async (params) => {
      verifies.push(params as unknown as Record<string, unknown>);
      return { code: 0, output: "", timedOut: false };
    },
    worktreeGit: (async (params: Record<string, unknown>) => {
      gits.push(params);
      return { op: "install", ok: true };
    }) as WorktreeClient["worktreeGit"],
    worktreeContext: (async () => ({})) as unknown as WorktreeClient["worktreeContext"],
  };
  const ws = daemonWorkspace({
    client,
    exec: async () => ({ code: 0, output: "", timedOut: false }),
    env: {},
    repoRoot: "@repo/ai/clawdot-hub",
    stateDir: "/tmp/never-written",
  });
  return { ws, verifies, gits };
};

test("the Project's env goes with verify and install to an executor that reads it", async () => {
  const env = { PYTHONDONTWRITEBYTECODE: "1", UV_INDEX_URL: "https://m/simple" };
  const { ws, verifies, gits } = recordingExecutor({
    worktreeExec: true,
    worktreeExecPrograms: true,
  });
  await ws.verify?.(at, "HUB-1", ["uv", "run", "pytest"], env);
  await ws.install(at, "HUB-1", ["scripts/new-worktree.sh", "--here"], env);
  expect(verifies.map((p) => p.env)).toEqual([env]);
  expect(gits.map((p) => p.env)).toEqual([env]);
});

test("no env, nothing sent: the requests are as before, to any executor (A5)", async () => {
  const { ws, verifies, gits } = recordingExecutor({ worktreeExec: true });
  await ws.verify?.(at, "CYC-1", ["bun", "test", "./a.test.ts"]);
  await ws.verify?.(at, "CYC-1", ["bun", "run", "check"], {});
  await ws.install(at, "CYC-1", ["bun", "install"]);
  expect(verifies).toEqual([
    { cwd: "/wt", runKey: "CYC-1", argv: ["bun", "test", "./a.test.ts"], timeoutMs: 1000 },
    { cwd: "/wt", runKey: "CYC-1", argv: ["bun", "run", "check"], timeoutMs: 1000 },
  ]);
  expect(gits).toEqual([{ op: "install", cwd: "/wt", runKey: "CYC-1", timeoutMs: 1000 }]);
});

test("an executor too old for env is not asked to run without it", async () => {
  const env = { PYTHONDONTWRITEBYTECODE: "1" };
  const { ws, verifies, gits } = recordingExecutor({ worktreeExec: true });
  await expect(ws.verify?.(at, "HUB-1", ["uv"], env) ?? Promise.resolve()).rejects.toThrow(
    TOO_OLD_FOR_ENV,
  );
  expect(await ws.install(at, "HUB-1", ["bun", "install"], env)).toEqual({
    ok: false,
    error: TOO_OLD_TO_INSTALL,
  });
  expect([verifies, gits]).toEqual([[], []]);
});
