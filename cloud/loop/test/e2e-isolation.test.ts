import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Daemon, listenUnix } from "@cycle/daemon";
import { fakeAgent, type Turn } from "../../../apps/daemon/test/fake-agent.ts";
import { type ApiTracker, LoopApiHandler, type ProjectApi } from "../src/api.ts";
import { setUpProject } from "../src/assemble.ts";
import { parseConfigFile } from "../src/config-file.ts";
import { openLoopStore, type SqliteStore } from "../src/db/store.ts";
import { Operator } from "../src/operator/index.ts";
import { Pipeline } from "../src/pipeline.ts";
import { daemonWorkspace } from "../src/ports/daemon-workspace.ts";
import type { CiStatus, Forge, OpenPr } from "../src/ports/forge.ts";
import { initDeliveryRepo } from "../src/ports/git.ts";
import { DaemonSessions } from "../src/ports/sessions.ts";
import { runCommand } from "../src/runner.ts";
import { RunRecordSchema } from "../src/store.ts";
import type { Exec } from "../src/types.ts";
import { config, FakeTracker, issue, PASS, REVIEW_MERGE } from "./helpers.ts";

let baseDir: string;
const cleanups: (() => void | Promise<void>)[] = [];
const realFetch = globalThis.fetch;

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "loop-e2e-iso-"));
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  await rm(baseDir, { recursive: true, force: true });
});

const gitEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
});

const runGit = async (cwd: string, args: string[]) => {
  const res = await runCommand(["git", ...args], {
    cwd,
    env: gitEnv(),
    timeoutMs: 15_000,
  });
  expect(res.code).toBe(0);
  return res.output.trim();
};

const isWithin = (target: string, root: string): boolean => {
  const a = resolve(target);
  const b = resolve(root);
  return a === b || a.startsWith(`${b}/`);
};

/**
 * Control-plane `Exec` guard proving physical isolation: throws immediately if Loop ever runs a local command inside
 * `daemonRepo`, references `daemonRepo` in argv, or invokes `bun` locally. Only `git` against `delivery.git` in
 * `stateDir` is permitted on the control plane.
 */
const makeIsolatedExec = (daemonRepo: string): { exec: Exec; seen: string[][] } => {
  const seen: string[][] = [];
  const exec: Exec = async (argv, options) => {
    seen.push([options.cwd, ...argv]);
    if (isWithin(options.cwd, daemonRepo)) {
      throw new Error(
        `isolation breach: control plane ran local command inside daemonRepo (${options.cwd}): ${argv.join(" ")}`,
      );
    }
    if (argv[0] === "bun") {
      throw new Error(`isolation breach: control plane ran bun locally: ${argv.join(" ")}`);
    }
    if (argv.some((arg) => arg.includes(daemonRepo))) {
      throw new Error(
        `isolation breach: control plane referenced daemonRepo in argv: ${argv.join(" ")}`,
      );
    }
    return runCommand(argv, options);
  };
  return { exec, seen };
};

type AgentHandler = (ctx: {
  sessionId: string;
  cwd: string;
  prompt: string;
  turn: Turn;
}) => Promise<string>;

const setupIsolatedEnv = async (onPrompt: AgentHandler) => {
  const upstream = join(baseDir, "upstream.git");
  const seed = join(baseDir, "seed");
  const daemonRepo = join(baseDir, "daemon-repo");
  const daemonData = join(baseDir, "daemon-data");
  const stateDir = join(baseDir, "loop-state");
  await mkdir(seed, { recursive: true });
  await mkdir(daemonData, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  await runGit(baseDir, ["init", "--bare", "-b", "main", upstream]);

  // Seed repository with a minimal runnable bun test & cycle-workflow skill.
  await runGit(seed, ["init", "-b", "main"]);
  await runGit(seed, ["config", "user.name", "Seed"]);
  await runGit(seed, ["config", "user.email", "seed@example.com"]);
  await runGit(seed, ["remote", "add", "origin", upstream]);
  await mkdir(join(seed, "src"), { recursive: true });
  await mkdir(join(seed, "test"), { recursive: true });
  await mkdir(join(seed, ".claude", "skills", "cycle-workflow"), { recursive: true });
  await writeFile(
    join(seed, "package.json"),
    JSON.stringify(
      {
        name: "fixture-repo",
        private: true,
        scripts: { check: "bun test ./test/app.test.ts" },
      },
      null,
      2,
    ),
  );
  await writeFile(join(seed, "src", "app.ts"), "export const x = 1;\n");
  await writeFile(
    join(seed, "test", "app.test.ts"),
    'import { expect, test } from "bun:test";\nimport { x } from "../src/app.ts";\ntest("app", () => expect(x).toBeGreaterThan(0));\n',
  );
  await writeFile(
    join(seed, ".claude", "skills", "cycle-workflow", "SKILL.md"),
    "## 标题\n标题规则\n\n## 正文\n正文规则\n\n## 拆分一张工单\n拆分规则\n",
  );
  await writeFile(join(seed, ".gitignore"), "node_modules/\n");
  await runGit(seed, ["add", "-A"]);
  await runGit(seed, ["commit", "-m", "initial"]);
  await runGit(seed, ["push", "-u", "origin", "main"]);

  // Daemon checkout has an intentionally broken origin URL: daemon can NEVER talk to upstream directly.
  await runGit(baseDir, ["clone", upstream, daemonRepo]);
  await runGit(daemonRepo, ["remote", "set-url", "origin", "file:///nonexistent-remote.git"]);

  const cwdBySession = new Map<string, string>();
  const fake = fakeAgent({
    onPrompt: async (turn) => {
      // `fake.log.news` records each session/new with its worktree `cwd`; correlate latest entry by order.
      for (const entry of fake.log.news) {
        const meta = entry._meta as Record<string, unknown> | undefined;
        const sid = typeof meta?.["cycle/sessionId"] === "string" ? meta["cycle/sessionId"] : "";
        const cwd = typeof entry.cwd === "string" ? entry.cwd : "";
        if (sid !== "" && cwd !== "") cwdBySession.set(sid, cwd);
      }
      const lastNew = fake.log.news.at(-1);
      const lastMeta = lastNew?._meta as Record<string, unknown> | undefined;
      const sessionId =
        typeof lastMeta?.["cycle/sessionId"] === "string" ? lastMeta["cycle/sessionId"] : "";
      const cwd =
        cwdBySession.get(sessionId) ?? (typeof lastNew?.cwd === "string" ? lastNew.cwd : "");
      let text: string;
      try {
        text = await onPrompt({ sessionId, cwd, prompt: turn.prompt, turn });
      } catch (error) {
        text = `AGENT_ERROR: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
      }
      await turn.say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text },
      });
    },
  });

  const daemon = await Daemon.start({
    dataDir: daemonData,
    agents: [fake.definition],
  });
  const socket = join(baseDir, "daemon.sock");
  const server = await listenUnix({
    path: socket,
    onConnection: ({ stream }) => void daemon.accept(stream),
  });
  const sessions = new DaemonSessions(socket, () => {});
  await sessions.start();
  cleanups.push(async () => {
    await sessions.close();
    server.close();
    await daemon.close();
  });

  const { exec, seen } = makeIsolatedExec(daemonRepo);
  const deliveryRepo = await initDeliveryRepo(stateDir, upstream, exec, process.env);
  const floorHitsSeen: string[][] = [];
  const tampersSeen: string[] = [];
  const workspace = daemonWorkspace({
    client: sessions.worktreeClient,
    exec,
    env: process.env,
    repoRoot: daemonRepo,
    baseBranch: "main",
    baseRef: "origin/main",
    stateDir,
    delivery: {
      repo: deliveryRepo,
      onTamper: (reason) => tampersSeen.push(reason),
    },
    onFloorHit: (hits) => floorHitsSeen.push(hits),
  });

  return {
    upstream,
    seed,
    daemonRepo,
    daemonData,
    stateDir,
    socket,
    fake,
    sessions,
    exec,
    seen,
    deliveryRepo,
    workspace,
    floorHitsSeen,
    tampersSeen,
  };
};

const makeForge = (over: Partial<Forge> = {}): Forge => ({
  prFor: async () => ({ ok: false, error: "none" }),
  createPr: async () => ({ ok: true, url: "https://github.com/org/repo/pull/42" }),
  editPr: async () => ({ ok: true }),
  prState: async () => ({ ok: true, state: "OPEN" }),
  prMergeStatus: async () => ({ ok: true, status: "mergeable" }),
  ciStatus: async (_at, _pr, headSha) => ({
    ok: true,
    status: {
      state: "passed",
      headSha: headSha ?? "a".repeat(40),
      checks: [],
      failed: [],
      pending: [],
    },
  }),
  failedLogs: async () => "",
  rerunFailed: async () => ({ ok: true, runIds: [] }),
  comment: async () => ({ ok: true }),
  autoMerge: async () => ({ ok: true }),
  autoMergeOn: async () => ({ ok: true, enabled: false }),
  changedPaths: async () => ({ ok: true, paths: ["src/app.ts", "test/app.test.ts"] }),
  openPrs: async () => ({ ok: true, prs: [] }),
  authorPermission: async () => ({ ok: true, permission: "write" }),
  mergeAt: async () => ({ ok: true }),
  prHead: async () => ({
    ok: true,
    sha: "a".repeat(40),
    state: "OPEN",
    isDraft: false,
    baseBranch: "main",
  }),
  cancelPipeline: async () => ({ ok: true }),
  ...over,
});

const fakeRoles = () => {
  const base = config().roles;
  return Object.fromEntries(
    Object.entries(base).map(([id, role]) => {
      const { plugins: _plugins, ...rest } = role;
      return [id, { ...rest, agent: { harness: "fake" } }];
    }),
  ) as ReturnType<typeof config>["roles"];
};

const devTicketDescription = [
  "## 背景与证据",
  "`src/app.ts` currently exports 1.",
  "",
  "## 范围",
  "Update `src/app.ts` to export 42 and verify it with `test/app.test.ts`.",
  "",
  "## 非目标",
  "No other modules.",
  "",
  "## 涉及面",
  "- `src/app.ts`",
  "",
  "## 验收标准",
  "1. `src/app.ts` exports 42. 验证：`bun test ./test/app.test.ts`",
  "2. 门禁通过。验证：`bun run check`",
].join("\n");

test("E2E isolated dev flow over real daemon: bundle sync, verify, QA, deliver push, review, and Done cleanup", async () => {
  let devWorktree = "";
  const env = await setupIsolatedEnv(async ({ cwd, prompt }) => {
    if (prompt.includes("<review>")) {
      return REVIEW_MERGE;
    }
    if (prompt.includes("<verdict>")) {
      return PASS;
    }
    devWorktree = devWorktree || cwd;
    await writeFile(join(devWorktree, "src", "app.ts"), "export const x = 42;\n");
    await writeFile(
      join(devWorktree, "test", "app.test.ts"),
      'import { expect, test } from "bun:test";\nimport { x } from "../src/app.ts";\ntest("app", () => expect(x).toBe(42));\n',
    );
    return "<progress>\ndone: updated src/app.ts to export 42\nnext: nothing\n</progress>";
  });

  // Push a fresh upstream commit after daemon cloned so `claim` must sync via incremental git bundle.
  await writeFile(join(env.seed, "src", "app.ts"), "export const x = 2;\n");
  await runGit(env.seed, ["add", "src/app.ts"]);
  await runGit(env.seed, ["commit", "-m", "upstream main advance"]);
  await runGit(env.seed, ["push", "origin", "main"]);

  let prState: "OPEN" | "MERGED" = "OPEN";
  let prMergeStatus: "mergeable" | "merged" = "mergeable";
  const forge = makeForge({
    prState: async () => ({ ok: true, state: prState }),
    prMergeStatus: async () => ({ ok: true, status: prMergeStatus }),
    autoMerge: async (_at, _pr, enable) => {
      if (enable) {
        prState = "MERGED";
        prMergeStatus = "merged";
      }
      return { ok: true };
    },
  });

  const clock = new Date("2026-11-30T06:00:00.000Z");
  const store = openLoopStore(env.stateDir, () => clock, false);
  const tracker = new FakeTracker([
    issue({
      id: 301,
      number: 301,
      key: "CYC-301",
      title: "Export 42 from app.ts",
      description: devTicketDescription,
      columnId: 22,
      labelIds: [11],
      typeId: 20,
    }),
  ]);

  const pipeline = new Pipeline({
    config: config({
      repoRoot: env.daemonRepo,
      stateDir: env.stateDir,
      workspaceMode: "daemon",
      repoSlug: "org/repo",
      roles: fakeRoles(),
    }),
    tracker,
    sessions: env.sessions,
    exec: env.exec,
    forge,
    workspace: env.workspace,
    store,
    clock: { now: () => clock },
    log: () => {},
    env: {},
  });

  // Step 1: claim -> dev -> verify (on daemon!) -> QA -> deliver (bundle push to upstream!) -> ci -> review -> merge.
  const step1 = await pipeline.step();
  expect(step1.status).toBe("delivered");
  expect(devWorktree).toContain(".agents/worktree/auto/cyc-301");

  // Upstream received the pushed branch from control-plane delivery.git (daemon never talked to upstream!).
  const pushedContent = await runGit(env.upstream, ["show", "refs/heads/auto/cyc-301:src/app.ts"]);
  expect(pushedContent).toBe("export const x = 42;");

  // Daemon created isolated executor-home for verify; Loop created NO local home dir under stateDir.
  expect(existsSync(join(env.daemonData, "executor-home", "CYC-301"))).toBe(true);
  expect(existsSync(join(env.stateDir, "home", "CYC-301"))).toBe(false);

  // Move ticket to Done and trigger cleanup: removes worktree, local branch, and daemon executor-home.
  const ticket = tracker.issues[0];
  if (ticket !== undefined) ticket.columnId = 24;
  await pipeline.step();

  expect(existsSync(devWorktree)).toBe(false);
  expect(existsSync(join(env.daemonData, "executor-home", "CYC-301"))).toBe(false);
  const branches = await runGit(env.daemonRepo, ["branch", "--list", "worktree-auto/cyc-301"]);
  expect(branches).toBe("");
  expect(env.tampersSeen).toEqual([]);
}, 30_000);

test("E2E isolated conflict resolution and unresolved rollback over real daemon", async () => {
  let devWorktree = "";
  let turnKind: "initial" | "resolve" | "leave-markers" = "initial";
  const conflictPrompts: string[] = [];
  const env = await setupIsolatedEnv(async ({ cwd, prompt }) => {
    if (prompt.includes("<review>")) return REVIEW_MERGE;
    if (prompt.includes("<verdict>")) return PASS;
    devWorktree = devWorktree || cwd;
    if (turnKind === "initial") {
      await writeFile(join(devWorktree, "src", "app.ts"), "export const x = 42;\n");
      await writeFile(
        join(devWorktree, "test", "app.test.ts"),
        'import { expect, test } from "bun:test";\nimport { x } from "../src/app.ts";\ntest("app", () => expect(x).toBeGreaterThanOrEqual(42));\n',
      );
      return "<progress>\ndone: initial edit\nnext: nothing\n</progress>";
    }
    conflictPrompts.push(prompt);
    if (turnKind === "resolve") {
      await writeFile(join(devWorktree, "src", "app.ts"), "export const x = 142;\n");
      return "<progress>\ndone: resolved conflict in src/app.ts\nnext: nothing\n</progress>";
    }
    // Leave conflict markers untouched to exercise rollbackMerge.
    return "<progress>\ndone: could not resolve\nnext: nothing\n</progress>";
  });

  // Control CI / merge state across phases.
  let ciState: CiStatus["state"] = "pending";
  let mergeStatus: "mergeable" | "conflicting" | "merged" = "conflicting";
  let autoMergeEnabled = true;
  const autoMergeChanges: boolean[] = [];

  const forge = makeForge({
    autoMergeOn: async () => ({ ok: true, enabled: autoMergeEnabled }),
    autoMerge: async (_at, _pr, enable) => {
      autoMergeEnabled = enable;
      autoMergeChanges.push(enable);
      if (enable) mergeStatus = "merged";
      return { ok: true };
    },
    ciStatus: async (_at, _pr, headSha) => ({
      ok: true,
      status: {
        state: ciState,
        headSha: headSha ?? "",
        checks: [],
        failed: [],
        pending:
          ciState === "pending"
            ? [{ name: "check", status: "pending", rawState: "IN_PROGRESS", detailsUrl: null }]
            : [],
      },
    }),
    prMergeStatus: async () => ({ ok: true, status: mergeStatus }),
    prState: async () => ({ ok: true, state: mergeStatus === "merged" ? "MERGED" : "OPEN" }),
  });

  let now = new Date("2026-11-30T07:00:00.000Z");
  const store = openLoopStore(env.stateDir, () => now, false);
  const tracker = new FakeTracker([
    issue({
      id: 302,
      number: 302,
      key: "CYC-302",
      title: "Conflict test",
      description: devTicketDescription,
      columnId: 22,
      labelIds: [11],
      typeId: 20,
    }),
  ]);

  const pipeline = new Pipeline({
    config: config({
      repoRoot: env.daemonRepo,
      stateDir: env.stateDir,
      workspaceMode: "daemon",
      repoSlug: "org/repo",
      roles: fakeRoles(),
    }),
    tracker,
    sessions: env.sessions,
    exec: env.exec,
    forge,
    workspace: env.workspace,
    store,
    clock: { now: () => now },
    log: () => {},
    env: {},
  });

  // First deliver pushes initial branch, then CI sees pending + mergeable -> waits.
  mergeStatus = "mergeable";
  const step1 = await pipeline.step();
  expect(step1.status).toBe("waiting");

  // Push a conflicting commit on upstream main touching src/app.ts.
  await writeFile(join(env.seed, "src", "app.ts"), "export const x = 100;\n");
  await runGit(env.seed, ["add", "src/app.ts"]);
  await runGit(env.seed, ["commit", "-m", "upstream conflict on app.ts"]);
  await runGit(env.seed, ["push", "origin", "main"]);
  const upstreamConflictSha = await runGit(env.seed, ["rev-parse", "HEAD"]);

  // Advance clock past CI recheck, report conflicting -> triggers handleConflict -> dev resolves -> re-verify -> re-push!
  now = new Date(now.getTime() + 15 * 60_000);
  mergeStatus = "conflicting";
  turnKind = "resolve";
  // After conflict merge & re-push, CI passes and PR is mergeable so step delivers.
  let conflictTriggered = false;
  const origMergeStatus = forge.prMergeStatus;
  forge.prMergeStatus = async (at, pr) => {
    if (!conflictTriggered) {
      conflictTriggered = true;
      mergeStatus = "mergeable";
      ciState = "passed";
      return { ok: true, status: "conflicting" };
    }
    return origMergeStatus(at, pr);
  };
  let firstCiAfterWake = true;
  const origCiStatus = forge.ciStatus;
  forge.ciStatus = async (at, pr, headSha, checks) => {
    if (firstCiAfterWake) {
      firstCiAfterWake = false;
      return {
        ok: true,
        status: {
          state: "pending",
          headSha: headSha ?? "",
          checks: [],
          failed: [],
          pending: [
            { name: "check", status: "pending", rawState: "IN_PROGRESS", detailsUrl: null },
          ],
        },
      };
    }
    return origCiStatus(at, pr, headSha, checks);
  };

  const step2 = await pipeline.step();
  expect(step2.status).toBe("delivered");
  expect(autoMergeChanges).toContain(false);
  expect(conflictPrompts.at(0)).toContain("upstream conflict on app.ts");

  // Upstream branch now contains the resolved file AND has upstreamConflictSha as an ancestor!
  const resolvedText = await runGit(env.upstream, ["show", "refs/heads/auto/cyc-302:src/app.ts"]);
  expect(resolvedText).toBe("export const x = 142;");
  const isAnc = await runCommand(
    ["git", "merge-base", "--is-ancestor", upstreamConflictSha, "refs/heads/auto/cyc-302"],
    { cwd: env.upstream, env: gitEnv(), timeoutMs: 10_000 },
  );
  expect(isAnc.code).toBe(0);

  // Sub-case B: Unresolved conflict triggers rollbackMerge on daemon (aborts merge & resets to preMergeSha).
  const runBefore = await store.load("CYC-302");
  const wt = runBefore?.worktree ?? "";
  expect(wt).not.toBe("");
  const preMerge = await env.workspace.head({ cwd: wt, timeoutMs: 10_000 });
  expect(preMerge.ok).toBe(true);
  const preMergeSha = preMerge.ok ? preMerge.sha : "";

  // Push a second conflicting commit on upstream main.
  await writeFile(join(env.seed, "src", "app.ts"), "export const x = 200;\n");
  await runGit(env.seed, ["add", "src/app.ts"]);
  await runGit(env.seed, ["commit", "-m", "second upstream conflict"]);
  await runGit(env.seed, ["push", "origin", "main"]);

  // Put the run back into `ci` waiting with conflicting status; dev leaves conflict markers.
  turnKind = "leave-markers";
  mergeStatus = "conflicting";
  const ticket2 = tracker.issues[0];
  if (ticket2 !== undefined) ticket2.columnId = 23;
  const saved = await store.load("CYC-302");
  expect(saved?.kind).toBe("dev");
  if (saved?.kind === "dev") {
    await store.save({
      ...saved,
      phase: "ci",
      dev: { ...saved.dev, ciWait: null },
    });
  }
  forge.ciStatus = async (_at, _pr, headSha) => ({
    ok: true,
    status: {
      state: "pending",
      headSha: headSha ?? "",
      checks: [],
      failed: [],
      pending: [{ name: "check", status: "pending", rawState: "IN_PROGRESS", detailsUrl: null }],
    },
  });
  forge.prMergeStatus = async () => ({ ok: true, status: "conflicting" });

  const step3 = await pipeline.step();
  expect(step3.status).toBe("blocked");
  // Daemon worktree must have rolled back cleanly to preMergeSha with no open merge.
  expect(await env.workspace.mergeInProgress({ cwd: wt, timeoutMs: 10_000 })).toBe(false);
  const headAfterRollback = await env.workspace.head({ cwd: wt, timeoutMs: 10_000 });
  expect(headAfterRollback).toEqual({ ok: true, sha: preMergeSha });
}, 40_000);

test("E2E isolated human PR review over real daemon: fetchPrBranch bundle, review worktree at headSha, diff, and mergeAt", async () => {
  const reviewPrompts: string[] = [];
  const env = await setupIsolatedEnv(async ({ prompt }) => {
    reviewPrompts.push(prompt);
    return REVIEW_MERGE;
  });

  // Push a human PR branch on upstream.git (daemon has never seen it).
  await runGit(env.seed, ["checkout", "-b", "feat/human-feature"]);
  await writeFile(join(env.seed, "src", "human.ts"), "export const greeting = 'hello';\n");
  await runGit(env.seed, ["add", "src/human.ts"]);
  await runGit(env.seed, ["commit", "-m", "feat: add human greeting"]);
  await runGit(env.seed, ["push", "origin", "feat/human-feature"]);
  const prSha = await runGit(env.seed, ["rev-parse", "HEAD"]);
  await runGit(env.seed, ["checkout", "main"]);

  const openPr: OpenPr = {
    number: 7,
    headBranch: "feat/human-feature",
    headSha: prSha,
    baseBranch: "main",
    isDraft: false,
    crossRepository: false,
    author: "alice",
    title: "Add human greeting",
    body: "Simple greeting helper",
  };
  const comments: string[] = [];
  const merged: { pr: string; sha: string }[] = [];
  const forge = makeForge({
    openPrs: async () => ({ ok: true, prs: [openPr] }),
    prHead: async () => ({
      ok: true,
      sha: prSha,
      state: "OPEN",
      isDraft: false,
      baseBranch: "main",
    }),
    ciStatus: async () => ({
      ok: true,
      status: { state: "passed", headSha: prSha, checks: [], failed: [], pending: [] },
    }),
    changedPaths: async () => ({ ok: true, paths: ["src/human.ts"] }),
    comment: async (_at, _pr, bodyPath) => {
      comments.push(await readFile(bodyPath, "utf8"));
      return { ok: true };
    },
    mergeAt: async (_at, pr, sha) => {
      merged.push({ pr, sha });
      return { ok: true };
    },
  });

  const clock = new Date("2026-11-30T08:00:00.000Z");
  const store = openLoopStore(env.stateDir, () => clock, false);
  const pipeline = new Pipeline({
    config: config({
      repoRoot: env.daemonRepo,
      stateDir: env.stateDir,
      workspaceMode: "daemon",
      repoSlug: "org/repo",
      prReview: { maxReviewsPerPr: 3 },
      roles: fakeRoles(),
    }),
    tracker: new FakeTracker([]),
    sessions: env.sessions,
    exec: env.exec,
    forge,
    workspace: env.workspace,
    store,
    clock: { now: () => clock },
    log: () => {},
    env: {},
  });

  const step = await pipeline.step();
  expect(step).toEqual({ status: "pr_step", key: "pr:org/repo#7", outcome: "merged" });
  expect(reviewPrompts).toHaveLength(1);
  // Diff computed on daemon against origin/main was passed to the review session.
  expect(reviewPrompts[0]).toContain("src/human.ts");
  expect(reviewPrompts[0]).toContain("export const greeting = 'hello';");
  expect(comments).toHaveLength(1);
  expect(merged).toEqual([{ pr: "7", sha: prSha }]);
}, 30_000);

test("E2E isolated PlanFlow and Operator over real daemon: detached worktree, staged context, checkPaths, and cleanup", async () => {
  let observedBodyText = "";
  let observedOperatorExport = "";
  const env = await setupIsolatedEnv(async ({ prompt }) => {
    if (prompt.includes("<triage>")) {
      const pathMatch = /(\/[^\s`"']*executor-context\/[^\s`"']+)/.exec(prompt);
      expect(pathMatch?.[1]).toBeDefined();
      observedBodyText = await readFile(join(pathMatch?.[1] as string, "CYC-401.md"), "utf8");
      return '<triage>\n{"key":"CYC-401","category":"能做","priority":"medium","reason":"ready"}\n</triage>\n<order>CYC-401</order>';
    }
    if (prompt.includes("<verdict>")) {
      return PASS;
    }
    if (prompt.includes("<diagnosis>")) {
      const pathMatch = /(\/[^\s`"']*executor-context\/operator-CYC)/.exec(prompt);
      expect(pathMatch?.[1]).toBeDefined();
      observedOperatorExport = await readFile(
        join(pathMatch?.[1] as string, "notices.json"),
        "utf8",
      );
      return "<diagnosis>operator inspected daemon-staged export cleanly</diagnosis>";
    }
    return [
      "<title>Improve app.ts export</title>",
      `<description>Opening sentence explaining what and why.\n\n${devTicketDescription}</description>`,
      "<notes>Shaped clearly.</notes>",
    ].join("\n");
  });

  // Part A: PlanFlow over real daemon.
  const clock = new Date("2026-11-30T09:00:00.000Z");
  const store = openLoopStore(env.stateDir, () => clock, false) as SqliteStore;
  const tracker = new FakeTracker([
    issue({
      id: 401,
      number: 401,
      key: "CYC-401",
      title: "Rough backlog idea",
      description: "Make app.ts cleaner",
      columnId: 21,
      labelIds: [],
      typeId: 20,
    }),
  ]);
  const cfg = config({
    repoRoot: env.daemonRepo,
    stateDir: env.stateDir,
    workspaceMode: "daemon",
    roles: fakeRoles(),
    planning: {
      labels: { pending: 40, awaitingAnswer: 41, skip: 42, fullProcess: null },
      backlogColumn: 21,
      epicTypeId: 17,
      templates: { feature: "## 验收标准\n", bug: "## 现象\n" },
      maxPending: 5,
      intervalMinutes: 30,
      maxSplit: 4,
    },
  });

  const pipeline = new Pipeline({
    config: cfg,
    tracker,
    sessions: env.sessions,
    exec: env.exec,
    workspace: env.workspace,
    store,
    clock: { now: () => clock },
    log: () => {},
    env: {},
    planInIntake: true,
  });

  const planned = await pipeline.step();
  expect(planned.status).toBe("planned");
  expect(observedBodyText).toContain("CYC-401 Rough backlog idea");
  expect(observedBodyText).toContain("Make app.ts cleaner");
  // Detached worktree created no local branch, and both worktree & executor-context were cleaned up.
  const planBranches = await runGit(env.daemonRepo, ["branch", "--list", "worktree-plan-*"]);
  expect(planBranches).toBe("");
  const wtList = await runGit(env.daemonRepo, ["worktree", "list", "--porcelain"]);
  expect(wtList).not.toContain("plan-2026-11-30");
  expect(
    existsSync(join(env.daemonData, "executor-context", "plan-2026-11-30T09-00-00-000Z")),
  ).toBe(false);
  // Loop never wrote local candidate body files under stateDir/plans/.../bodies.
  expect(
    existsSync(join(env.stateDir, "plans", "2026-11-30T09-00-00-000Z", "bodies", "CYC-401.md")),
  ).toBe(false);

  // Part B: Operator over real daemon.
  await store.save(
    RunRecordSchema.parse({
      key: "CYC-402",
      kind: "dev",
      issueId: 402,
      issueNumber: 402,
      title: "Stuck run",
      phase: "dev",
      round: 1,
      worktree: join(env.daemonRepo, ".agents", "worktree", "auto", "cyc-402"),
      localBranch: null,
      remoteBranch: "auto/cyc-402",
      devSessionId: null,
      qaSessionId: null,
      replacedSessions: [],
      blockedReason: null,
      resumeFrom: null,
      findings: null,
      startedAt: "2026-11-30T08:00:00.000Z",
      updatedAt: "2026-11-30T08:00:00.000Z",
      dev: {},
    }),
  );
  store.notice("CYC-402", "stuck", "连续超时两次", "stuck:CYC-402:dev:1");

  const apiTracker: ApiTracker = {
    getProject: async () => ({
      data: { columns: [{ id: 23, name: "Doing", stateType: "started", position: 0 }] },
    }),
    listRows: async () => [],
    get: async () => {
      throw new Error("unused");
    },
    listComments: async () => [],
    moveToColumn: async () => {},
    setLabelIds: async () => {},
    comment: async () => {},
  };
  const project: ProjectApi = {
    projectKey: "CYC",
    tracker: apiTracker,
    store,
    labels: { auto: "auto", pending: "p", skip: "s" },
    workers: 1,
  };
  const operator = new Operator({
    config: cfg,
    project,
    handler: new LoopApiHandler({
      version: "t",
      startedAt: clock,
      now: () => clock,
      log: () => {},
      projects: [project],
    }),
    sessions: env.sessions,
    workspace: env.workspace,
    now: () => clock,
    log: () => {},
  });

  expect(await operator.tick()).toBe(true);
  expect(observedOperatorExport).toContain("CYC-402");
  expect(existsSync(join(env.daemonData, "executor-context", "operator-CYC"))).toBe(false);
  expect(existsSync(join(env.stateDir, "operator-export"))).toBe(false);
}, 30_000);

test("setUpProject starts in daemon mode without local repoRoot and rolls back cleanly to local mode sharing stateDir", async () => {
  const upstream = join(baseDir, "upstream.git");
  const localCheckout = join(baseDir, "local-checkout");
  const daemonData = join(baseDir, "daemon-data");
  const stateDir = join(baseDir, "shared-state");
  await mkdir(localCheckout, { recursive: true });
  await mkdir(daemonData, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  await runGit(baseDir, ["init", "--bare", "-b", "main", upstream]);
  await runGit(localCheckout, ["init", "-b", "main"]);
  await runGit(localCheckout, ["config", "user.name", "Local"]);
  await runGit(localCheckout, ["config", "user.email", "local@example.com"]);
  await runGit(localCheckout, ["remote", "add", "origin", upstream]);
  await writeFile(join(localCheckout, "README.md"), "hello\n");
  await runGit(localCheckout, ["add", "-A"]);
  await runGit(localCheckout, ["commit", "-m", "initial"]);
  await runGit(localCheckout, ["push", "-u", "origin", "main"]);

  // Real daemon listening on a Unix socket.
  const fake = fakeAgent();
  const daemon = await Daemon.start({ dataDir: daemonData, agents: [fake.definition] });
  const socket = join(daemonData, "daemon.sock");
  const server = await listenUnix({
    path: socket,
    onConnection: ({ stream }) => void daemon.accept(stream),
  });
  cleanups.push(async () => {
    server.close();
    await daemon.close();
  });

  // Mock PlanTracker MCP over fetch.
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as { params?: { name?: string } };
    const name = body.params?.name;
    const payload =
      name === "get_project"
        ? {
            ok: true,
            data: {
              columns: [
                { id: 21, name: "Backlog", stateType: "backlog", position: 0 },
                { id: 22, name: "Todo", stateType: "unstarted", position: 1 },
                { id: 23, name: "Doing", stateType: "started", position: 2 },
                { id: 34, name: "Review", stateType: "started", position: 3 },
                { id: 35, name: "Blocked", stateType: "started", position: 4 },
                { id: 24, name: "Done", stateType: "completed", position: 5 },
                { id: 25, name: "Canceled", stateType: "canceled", position: 6 },
              ],
              labels: [{ id: 11, name: "auto" }],
              issueTypes: [
                { id: 20, name: "Feature" },
                { id: 21, name: "Bug" },
              ],
            },
          }
        : name === "list_custom_fields"
          ? { ok: true, data: [] }
          : { ok: true, data: [] };
    return new Response(
      JSON.stringify({ result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }),
    );
  }) as unknown as typeof fetch;

  const prevSocket = process.env.CYCLE_SOCKET;
  process.env.CYCLE_SOCKET = socket;
  cleanups.push(() => {
    if (prevSocket === undefined) delete process.env.CYCLE_SOCKET;
    else process.env.CYCLE_SOCKET = prevSocket;
  });

  const baseJson = {
    projectKey: "CYC",
    stateDir,
    planUrl: "http://plan.local/mcp",
    planKey: "test-key",
    autoLabel: "auto",
    featureType: "Feature",
    bugType: "Bug",
  };

  // 1. Start in `workspaceMode: "daemon"` with a separate daemon-side repo whose origin URL is broken
  // (proving Loop initializes delivery.git from repo.url and probes the repo via daemon RPC, never local disk).
  const daemonSideRepo = join(baseDir, "daemon-only-repo");
  await runGit(baseDir, ["clone", upstream, daemonSideRepo]);
  await runGit(daemonSideRepo, ["remote", "set-url", "origin", "file:///broken-origin.git"]);
  const daemonConfig = parseConfigFile(
    JSON.stringify({
      ...baseJson,
      repoRoot: daemonSideRepo,
      workspaceMode: "daemon",
      repo: { url: upstream },
    }),
  );
  const unitDaemon = await setUpProject(daemonConfig, {
    dataDir: daemonData,
    configPath: join(baseDir, "loop.json"),
    once: true,
    dryRun: false,
    workersFlag: 1,
    stopped: () => false,
    log: () => {},
  });
  try {
    // delivery.git was initialized directly from repo.url without touching repoRoot!
    const deliveryUrl = await runGit(join(stateDir, "delivery.git"), [
      "config",
      "--get",
      "remote.origin.url",
    ]);
    expect(deliveryUrl).toBe(upstream);
    expect(existsSync(join(stateDir, "loop.db"))).toBe(true);

    // Seed a run record in loop.db to verify state survives rollback.
    await unitDaemon.api?.store.save(
      RunRecordSchema.parse({
        key: "CYC-500",
        kind: "dev",
        issueId: 500,
        issueNumber: 500,
        title: "Persisted across rollback",
        phase: "blocked",
        round: 1,
        worktree: null,
        localBranch: null,
        remoteBranch: "auto/cyc-500",
        devSessionId: null,
        qaSessionId: null,
        replacedSessions: [],
        blockedReason: "paused",
        resumeFrom: "dev",
        findings: null,
        startedAt: "2026-11-30T09:00:00.000Z",
        updatedAt: "2026-11-30T09:00:00.000Z",
        dev: {},
      }),
    );
  } finally {
    await unitDaemon.close();
  }

  // 2. Roll back the SAME stateDir to `workspaceMode: "local"` (omitting `workspaceMode` defaults to `"local"`).
  const localConfig = parseConfigFile(
    JSON.stringify({
      ...baseJson,
      repoRoot: localCheckout,
    }),
  );
  expect(localConfig.workspaceMode).toBe("local");
  const unitLocal = await setUpProject(localConfig, {
    dataDir: daemonData,
    configPath: join(baseDir, "loop.json"),
    once: true,
    dryRun: false,
    workersFlag: 1,
    stopped: () => false,
    log: () => {},
  });
  try {
    // Existing loop.db state and delivery.git survive rollback intact.
    const preserved = await unitLocal.api?.store.load("CYC-500");
    expect(preserved?.title).toBe("Persisted across rollback");
    const deliveryUrl = await runGit(join(stateDir, "delivery.git"), [
      "config",
      "--get",
      "remote.origin.url",
    ]);
    expect(deliveryUrl).toBe(upstream);
  } finally {
    await unitLocal.close();
  }

  // 3. Starting in `workspaceMode: "daemon"` against a legacy daemon lacking `worktreeExec` refuses clearly.
  const legacySocket = join(baseDir, "legacy.sock");
  const legacyServer = await listenUnix({
    path: legacySocket,
    onConnection: ({ stream }) => {
      void (async () => {
        const reader = stream.readable.getReader();
        const writer = stream.writable.getWriter();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const msg = value as { id?: number | string; method?: string };
            if (msg.method === "initialize" && msg.id !== undefined) {
              await writer.write({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: 2,
                  info: { name: "cycle", version: "0.1.0" },
                  capabilities: { session: {} },
                  _meta: {
                    "cycle/protocolVersion": "1.0",
                    "cycle/capabilities": { worktrees: true },
                  },
                },
              } as never);
            }
          }
        } catch {
          // Connection closed.
        }
      })();
    },
  });
  cleanups.push(() => legacyServer.close());
  process.env.CYCLE_SOCKET = legacySocket;
  await expect(
    setUpProject(daemonConfig, {
      dataDir: daemonData,
      configPath: join(baseDir, "loop.json"),
      once: true,
      dryRun: false,
      workersFlag: 1,
      stopped: () => false,
      log: () => {},
    }),
  ).rejects.toThrow(/worktreeExec/);

  // 4. Starting in `workspaceMode: "daemon"` refuses immediately when the daemon repo does not exist (not_a_repository)
  // or when its `.git/config` is tampered.
  process.env.CYCLE_SOCKET = socket;
  const missingRepoDaemonCfg = parseConfigFile(
    JSON.stringify({
      ...baseJson,
      repoRoot: "/nonexistent/remote-daemon-host/cycle-v1",
      workspaceMode: "daemon",
      repo: { url: upstream },
    }),
  );
  await expect(
    setUpProject(missingRepoDaemonCfg, {
      dataDir: daemonData,
      configPath: join(baseDir, "loop.json"),
      once: true,
      dryRun: false,
      workersFlag: 1,
      stopped: () => false,
      log: () => {},
    }),
  ).rejects.toThrow(/refusing to start.*(not a git repository|does not exist|probe)/i);

  const { appendFile } = await import("node:fs/promises");
  await appendFile(
    join(localCheckout, ".git", "config"),
    '\n[merge "evil"]\n\tdriver = /tmp/evil-merge %O %A %B\n',
  );
  const tamperedDaemonCfg = parseConfigFile(
    JSON.stringify({
      ...baseJson,
      repoRoot: localCheckout,
      workspaceMode: "daemon",
      repo: { url: upstream },
    }),
  );
  await expect(
    setUpProject(tamperedDaemonCfg, {
      dataDir: daemonData,
      configPath: join(baseDir, "loop.json"),
      once: true,
      dryRun: false,
      workersFlag: 1,
      stopped: () => false,
      log: () => {},
    }),
  ).rejects.toThrow(/refusing to start.*merge\.\*\.driver|config/i);

  // 5. Starting in `workspaceMode: "daemon"` refuses when the daemon repository is missing `refs/remotes/origin/<baseBranch>`.
  const missingRefRepo = join(baseDir, "daemon-missing-ref-repo");
  await mkdir(missingRefRepo, { recursive: true });
  await runGit(missingRefRepo, ["init", "-b", "main"]);
  await runGit(missingRefRepo, ["config", "user.name", "Test"]);
  await runGit(missingRefRepo, ["config", "user.email", "test@example.com"]);
  await writeFile(join(missingRefRepo, "README.md"), "no origin ref\n");
  await runGit(missingRefRepo, ["add", "-A"]);
  await runGit(missingRefRepo, ["commit", "-m", "init"]);
  const missingRefCfg = parseConfigFile(
    JSON.stringify({
      ...baseJson,
      repoRoot: missingRefRepo,
      workspaceMode: "daemon",
      repo: { url: upstream },
    }),
  );
  await expect(
    setUpProject(missingRefCfg, {
      dataDir: daemonData,
      configPath: join(baseDir, "loop.json"),
      once: true,
      dryRun: false,
      workersFlag: 1,
      stopped: () => false,
      log: () => {},
    }),
  ).rejects.toThrow(/refusing to start.*refs\/remotes\/origin\/main/i);
}, 30_000);
