import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, listenUnix } from "@cycle/daemon";
import { CycleErrorCode, WORKTREE_CONTEXT_MAX_BYTES } from "@cycle/protocol";
import { fakeAgent } from "../../../apps/daemon/test/fake-agent.ts";
import { type ApiTracker, LoopApiHandler, type ProjectApi } from "../src/api.ts";
import { openLoopStore, type SqliteStore } from "../src/db/store.ts";
import { Blocked, NetworkWait } from "../src/engine/flow.ts";
import { Operator } from "../src/operator/index.ts";
import { Pipeline } from "../src/pipeline.ts";
import { daemonWorkspace } from "../src/ports/daemon-workspace.ts";
import { initDeliveryRepo } from "../src/ports/git.ts";
import { DaemonSessions, DaemonUnavailableError } from "../src/ports/sessions.ts";
import type { Workspace } from "../src/ports/workspace.ts";
import { runCommand } from "../src/runner.ts";
import { RunRecordSchema } from "../src/store.ts";
import {
  config,
  done,
  FakeSessions,
  FakeTracker,
  issue,
  PASS,
  readyDescription,
} from "./helpers.ts";

let baseDir: string;
const cleanups: (() => void | Promise<void>)[] = [];

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "loop-daemon-ws-"));
});

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  await rm(baseDir, { recursive: true, force: true });
});

const gitEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  // CI runners have no global git identity; commits made by these helpers must not depend on one.
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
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

const setupRealDaemonEnv = async () => {
  const upstream = join(baseDir, "upstream.git");
  const seed = join(baseDir, "seed");
  const daemonRepo = join(baseDir, "daemon-repo");
  const daemonData = join(baseDir, "daemon-data");
  const stateDir = join(baseDir, "loop-state");
  await mkdir(seed, { recursive: true });
  await mkdir(daemonData, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  // Upstream bare repo (simulates remote GitHub/GitLab).
  await runGit(baseDir, ["init", "--bare", "-b", "main", upstream]);

  // Seed initial commit and push to upstream.
  await runGit(seed, ["init", "-b", "main"]);
  await runGit(seed, ["config", "user.name", "Seed"]);
  await runGit(seed, ["config", "user.email", "seed@example.com"]);
  await runGit(seed, ["remote", "add", "origin", upstream]);
  await mkdir(join(seed, "src"), { recursive: true });
  await mkdir(join(seed, ".claude", "skills", "cycle-workflow"), { recursive: true });
  await writeFile(join(seed, "src", "app.ts"), "export const x = 1;\n");
  await writeFile(
    join(seed, ".claude", "skills", "cycle-workflow", "SKILL.md"),
    "## 标题\n规则1\n\n## 正文\n规则2\n\n## 拆分一张工单\n规则3\n",
  );
  await writeFile(join(seed, ".gitignore"), "node_modules/\n");
  await runGit(seed, ["add", "-A"]);
  await runGit(seed, ["commit", "-m", "initial"]);
  await runGit(seed, ["push", "-u", "origin", "main"]);

  // Daemon's local repo clone (notice: its origin URL is broken on purpose to prove daemon never talks to upstream!).
  await runGit(baseDir, ["clone", upstream, daemonRepo]);
  await runGit(daemonRepo, ["remote", "set-url", "origin", "file:///nonexistent-remote.git"]);

  // Start a real Cycle daemon.
  const fake = fakeAgent();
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

  // Control plane delivery.git points to upstream (never reads daemonRepo/.git/config).
  const deliveryRepo = await initDeliveryRepo(stateDir, upstream, runCommand, process.env);

  const floorHitsSeen: string[][] = [];
  const tampersSeen: string[] = [];
  const workspace = daemonWorkspace({
    client: sessions.worktreeClient,
    exec: runCommand,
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
    sessions,
    deliveryRepo,
    workspace,
    floorHitsSeen,
    tampersSeen,
  };
};

test("DaemonWorkspace end-to-end: bundle sync, verify, conflict merge, push, and cleanup", async () => {
  const {
    upstream,
    seed,
    daemonRepo,
    daemonData,
    sessions,
    deliveryRepo,
    workspace,
    floorHitsSeen,
    tampersSeen,
  } = await setupRealDaemonEnv();
  const atRoot = { cwd: daemonRepo, timeoutMs: 30_000 };

  // 1. Add a new commit to upstream after daemon cloned; fetchMain must sync it via incremental bundle.
  await writeFile(join(seed, "src", "app.ts"), "export const x = 2;\n");
  await runGit(seed, ["add", "src/app.ts"]);
  await runGit(seed, ["commit", "-m", "upstream main v2"]);
  await runGit(seed, ["push", "origin", "main"]);
  const mainV2 = await runGit(seed, ["rev-parse", "HEAD"]);

  const fetched1 = await workspace.fetchMain(atRoot);
  expect(fetched1.code).toBe(0);
  expect(await runGit(daemonRepo, ["rev-parse", "refs/remotes/origin/main"])).toBe(mainV2);

  // Calling fetchMain again when up-to-date succeeds with zero-byte transfer.
  const fetched2 = await workspace.fetchMain(atRoot);
  expect(fetched2.code).toBe(0);

  // 2. Push a human PR branch on upstream; fetchPrBranch syncs it to daemon's refs/loop-pr/pr-7.
  await runGit(seed, ["checkout", "-b", "feat/human-pr"]);
  await writeFile(join(seed, "src", "pr.ts"), "export const pr = true;\n");
  await runGit(seed, ["add", "src/pr.ts"]);
  await runGit(seed, ["commit", "-m", "human pr commit"]);
  await runGit(seed, ["push", "origin", "feat/human-pr"]);
  const prSha = await runGit(seed, ["rev-parse", "HEAD"]);
  await runGit(seed, ["checkout", "main"]);

  const fetchedPr = await workspace.fetchPrBranch(atRoot, "feat/human-pr", "pr-7", prSha);
  expect(fetchedPr.code).toBe(0);
  expect(await runGit(daemonRepo, ["rev-parse", "refs/loop-pr/pr-7"])).toBe(prSha);

  // 3. Create a dev session worktree via DaemonSessions.create (returns path+branch directly from daemon).
  const created = await sessions.create({
    role: "dev",
    agent: "fake",
    title: "[CYC-594] Dev",
    cwd: daemonRepo,
    worktree: { base: "origin/main", name: "auto/cyc-594" },
  });
  expect(created.cwd).toContain(".agents/worktree/auto/cyc-594");
  expect(created.branch).toBe("worktree-auto/cyc-594");
  const atWt = { cwd: created.cwd, timeoutMs: 30_000 };

  // 4. Verify command runs on daemon in isolated HOME without leaking ambient secrets.
  process.env.LOOP_TEST_SECRET_TOKEN = "ghp_shouldNeverLeakToVerify1234567890";
  try {
    const verifyRes = await workspace.verify?.(atWt, "CYC-594", [
      "bun",
      "-e",
      "console.log(process.env.HOME); console.log(process.env.LOOP_TEST_SECRET_TOKEN ?? 'CLEAN')",
    ]);
    expect(verifyRes?.code).toBe(0);
    expect(verifyRes?.timedOut).toBe(false);
    expect(verifyRes?.output).toContain(join(daemonData, "executor-home", "CYC-594"));
    expect(verifyRes?.output).toContain("CLEAN");
    expect(verifyRes?.output).not.toContain("shouldNeverLeakToVerify");
  } finally {
    delete process.env.LOOP_TEST_SECRET_TOKEN;
  }

  // 5. Make changes in worktree (including a floor path to verify delivery.git floor detection), checkpoint & inspect.
  await mkdir(join(created.cwd, "cloud", "loop", "src", "guard"), { recursive: true });
  await writeFile(join(created.cwd, "src", "app.ts"), "export const x = 20;\n");
  await writeFile(
    join(created.cwd, "cloud", "loop", "src", "guard", "note.ts"),
    "export const g = 1;\n",
  );
  await workspace.checkpoint(atWt, "feat: branch edit");

  const head = await workspace.head(atWt);
  expect(head.ok).toBe(true);
  expect(await workspace.changedFiles(atWt, "origin/main")).toEqual([
    "cloud/loop/src/guard/note.ts",
    "src/app.ts",
  ]);
  expect(await workspace.commitSubjects(atWt, "origin/main")).toContain("feat: branch edit");
  expect(await workspace.log(atWt, "origin/main")).toContain("feat: branch edit");
  expect(await workspace.diff(atWt, "origin/main")).toContain("export const x = 20;");
  expect(await workspace.freeKb(atWt)).toBeGreaterThan(0);

  // 6. Create a conflicting upstream commit on main, fetchMain, mergeMain, resolve conflict, commitMerge.
  await writeFile(join(seed, "src", "app.ts"), "export const x = 3;\n");
  await runGit(seed, ["add", "src/app.ts"]);
  await runGit(seed, ["commit", "-m", "upstream conflict commit"]);
  await runGit(seed, ["push", "origin", "main"]);

  const probe = await workspace.conflictProbe(atWt, "origin/main");
  expect(probe).toContain("src/app.ts");

  const preMerge = await workspace.head(atWt);
  expect(preMerge.ok).toBe(true);
  const preMergeSha = preMerge.ok ? preMerge.sha : "";
  const merged = await workspace.mergeMain(atWt, "origin/main");
  expect(merged.ok).toBe(false);
  expect(await workspace.mergeInProgress(atWt)).toBe(true);
  expect(await workspace.unmergedFiles(atWt)).toEqual(["src/app.ts"]);
  expect(await workspace.theirCommits(atWt, preMergeSha, "origin/main", ["src/app.ts"])).toContain(
    "upstream conflict commit",
  );
  expect(await workspace.conflictMarkers(atWt, ["src/app.ts"])).toEqual({
    kind: "found",
    files: ["src/app.ts"],
  });

  // Resolve conflict, stage, verify clean markers, and commit merge.
  await writeFile(join(created.cwd, "src", "app.ts"), "export const x = 23;\n");
  expect(await workspace.conflictMarkers(atWt, ["src/app.ts"])).toEqual({ kind: "clean" });
  await workspace.stage(atWt, ["src/app.ts"]);
  expect((await workspace.commitMerge(atWt)).ok).toBe(true);
  expect(await workspace.mergeInProgress(atWt)).toBe(false);
  expect(await workspace.isAncestor(atWt, "origin/main")).toBe(true);

  // 7. Push exports bundle from daemon -> delivery.git -> upstream!
  expect((await workspace.configClean(atWt)).ok).toBe(true);
  const pushed = await workspace.push(atWt, "auto/cyc-594");
  expect(pushed.code).toBe(0);
  const wtHead = await workspace.head(atWt);
  expect(wtHead.ok).toBe(true);
  const remoteSha = await runGit(upstream, ["rev-parse", "refs/heads/auto/cyc-594"]);
  expect(remoteSha).toBe(wtHead.ok ? wtHead.sha : "");
  // Floor hit detected authoritatively inside delivery.git.
  expect(floorHitsSeen).toEqual([["cloud/loop/src/guard/note.ts"]]);
  expect(tampersSeen).toEqual([]);

  // 8. Context staging, reading worktree text, checking relative paths, and cleanup.
  const stagedDir = await workspace.stageContext?.("scope-1", { "CYC-1.md": "# Title\n" });
  expect(stagedDir).toBeDefined();
  expect(await readFile(join(stagedDir as string, "CYC-1.md"), "utf8")).toBe("# Title\n");
  expect(
    await workspace.readText?.(created.cwd, ".claude/skills/cycle-workflow/SKILL.md"),
  ).toContain("## 标题");
  expect(
    await workspace.checkPaths?.(created.cwd, ["src/app.ts", "src/missing.ts", "../escape"]),
  ).toEqual({
    "src/app.ts": true,
    "src/missing.ts": false,
    "../escape": false,
  });

  // 9. Remove worktree, local branch, daemon executor-home and context scope.
  const removed = await workspace.remove(atRoot, created.cwd, ["worktree-auto/cyc-594"], {
    runKey: "CYC-594",
    contextScope: "scope-1",
  });
  expect(removed).toBe("removed");
  expect(existsSync(created.cwd)).toBe(false);
  expect(existsSync(join(daemonData, "executor-home", "CYC-594"))).toBe(false);
  expect(existsSync(stagedDir as string)).toBe(false);

  // 10. Tampering delivery.git/config blocks push and notifies onTamper.
  await appendFile(deliveryRepo.configPath, "\n[core]\n\tsshCommand = evil\n");
  expect((await workspace.configClean(atRoot)).ok).toBe(false);
  expect(tampersSeen.length).toBeGreaterThan(0);
}, 30_000);

test("DaemonWorkspace.push refuses when daemon repo .git/config is tampered", async () => {
  const { daemonRepo, sessions, workspace, tampersSeen } = await setupRealDaemonEnv();
  const atRoot = { cwd: daemonRepo, timeoutMs: 30_000 };
  expect((await workspace.fetchMain(atRoot)).code).toBe(0);
  const created = await sessions.create({
    role: "dev",
    agent: "fake",
    title: "[CYC-595] Dev",
    cwd: daemonRepo,
    worktree: { base: "origin/main", name: "auto/cyc-595" },
  });
  await writeFile(join(created.cwd, "src", "app.ts"), "export const x = 99;\n");
  await workspace.checkpoint({ cwd: created.cwd, timeoutMs: 30_000 }, "edit");
  await appendFile(join(daemonRepo, ".git", "config"), "\n[core]\n\tsshCommand = evil\n");

  const pushed = await workspace.push({ cwd: created.cwd, timeoutMs: 30_000 }, "auto/cyc-595");
  expect(pushed.code).not.toBe(0);
  expect(tampersSeen.length).toBeGreaterThan(0);
}, 20_000);

test("Operator in daemon mode stages export via context RPC without writing local stateDir/operator-export", async () => {
  const stateDir = join(baseDir, "op-state");
  const clock = new Date("2026-11-30T03:00:00.000Z");
  const store = openLoopStore(stateDir, () => clock, false) as SqliteStore;
  const sessions = new FakeSessions({
    dev: [],
    qa: [],
    operator: [done("<diagnosis>all good</diagnosis>")],
  });
  const staged: { scope: string; files: Record<string, string> }[] = [];
  const cleaned: string[] = [];
  const fakeDaemonContext: Pick<Workspace, "stageContext" | "cleanContext"> = {
    stageContext: async (scope, files) => {
      staged.push({ scope, files });
      return `/daemon-data/executor-context/${scope}`;
    },
    cleanContext: async (scope) => {
      cleaned.push(scope);
    },
  };
  const cfg = config({
    repoRoot: "/nonexistent/daemon-only/repo",
    stateDir,
    workspaceMode: "daemon",
  });
  const tracker: ApiTracker = {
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
    tracker,
    store,
    labels: { auto: "auto", pending: "p", skip: "s" },
    workers: 1,
  };
  await store.save(
    RunRecordSchema.parse({
      key: "CYC-1",
      kind: "dev",
      issueId: 1,
      issueNumber: 1,
      title: "Run CYC-1",
      phase: "dev",
      round: 1,
      worktree: "/nonexistent/daemon-only/repo/.agents/worktree/auto/cyc-1",
      localBranch: null,
      remoteBranch: "auto/cyc-1",
      devSessionId: null,
      qaSessionId: null,
      replacedSessions: [],
      blockedReason: null,
      resumeFrom: null,
      findings: null,
      startedAt: "2026-11-30T01:00:00.000Z",
      updatedAt: "2026-11-30T01:00:00.000Z",
      dev: {},
    }),
  );
  store.notice("CYC-1", "stuck", "连续超时两次", "stuck:CYC-1:dev:1");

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
    sessions,
    workspace: fakeDaemonContext,
    now: () => clock,
    log: () => {},
  });

  expect(await operator.tick()).toBe(true);
  expect(staged).toHaveLength(1);
  const stagedScope = staged[0]?.scope ?? "";
  expect(stagedScope).toBe("operator-CYC");
  expect(Object.keys(staged[0]?.files ?? {}).sort()).toEqual([
    "board.json",
    "events/CYC-1.json",
    "notices.json",
    "runs.json",
  ]);
  expect(cleaned).toEqual([stagedScope]);
  // Local stateDir/operator-export must NOT be created in daemon mode.
  expect(existsSync(join(stateDir, "operator-export"))).toBe(false);
  // Session turn got the daemon-staged read root.
  expect(sessions.prompts[0]?.readRoots?.[0]).toBe(`/daemon-data/executor-context/${stagedScope}`);
});

test("PlanFlow in daemon mode uses detached session worktree and context RPC without touching local repoRoot", async () => {
  const stateDir = join(baseDir, "plan-state");
  const clock = new Date("2026-11-30T04:00:00.000Z");
  const store = openLoopStore(stateDir, () => clock, false);
  const tracker = new FakeTracker([
    issue({
      id: 101,
      number: 101,
      key: "CYC-101",
      title: "Rough idea",
      description: "Make something better",
      columnId: 21,
      labelIds: [],
      typeId: 20,
    }),
  ]);
  const staged: { scope: string; files: Record<string, string> }[] = [];
  const cleaned: string[] = [];
  const removedCalls: { worktree: string; force?: boolean; contextScope?: string }[] = [];
  const checkPathsCalls: string[][] = [];
  const localExecCalled: string[][] = [];

  const daemonWtPath = "/nonexistent/daemon-repo/.agents/worktree/plan-2026-11-30T04-00-00-000Z";
  const sessions = new FakeSessions(
    {
      dev: [],
      qa: [],
      triage: [
        done(
          '<triage>\n{"key":"CYC-101","category":"能做","priority":"medium","reason":"ready"}\n</triage>\n<order>CYC-101</order>',
        ),
      ],
      shape: [
        done(
          `<title>Clear shaped title</title>\n<description>Opening sentence explaining what and why.\n\n${readyDescription.replace("cloud/loop/test/a.test.ts", "./cloud/loop/test/a.test.ts")}</description>\n<notes>Shaped clearly.</notes>`,
        ),
      ],
      shape_qa: [done(PASS)],
    },
    daemonWtPath,
  );

  const ws: Workspace = {
    fetchMain: async () => ({ code: 0, output: "", timedOut: false }),
    push: async () => ({ code: 0, output: "", timedOut: false }),
    fetchPrBranch: async () => ({ code: 0, output: "", timedOut: false }),
    head: async () => ({ ok: true, sha: "a".repeat(40) }),
    diff: async () => "",
    changedFiles: async () => [],
    log: async () => "",
    commitSubjects: async () => "",
    snapshot: async () => "clean",
    status: async () => ({ ok: true, porcelain: "" }),
    checkpoint: async () => {},
    mergeInProgress: async () => false,
    mergeMain: async () => ({ ok: true }),
    abortMerge: async () => ({ ok: true }),
    resetHard: async () => ({ ok: true }),
    isAncestor: async () => true,
    unmergedFiles: async () => [],
    theirCommits: async () => [],
    conflictMarkers: async () => ({ kind: "clean" }),
    stage: async () => {},
    commitMerge: async () => ({ ok: true }),
    conflictProbe: async () => [],
    install: async () => ({ ok: true }),
    nodeModulesDirs: async () => ({ ok: true, dirs: [] }),
    releaseNodeModules: async () => ({ ok: true }),
    freeKb: async () => 1000,
    remove: async (_at, worktree, _branches, options) => {
      removedCalls.push({
        worktree,
        ...(options?.force !== undefined ? { force: options.force } : {}),
        ...(options?.contextScope !== undefined ? { contextScope: options.contextScope } : {}),
      });
      return "removed";
    },
    configClean: async () => ({ ok: true }),
    stageContext: async (scope, files) => {
      staged.push({ scope, files });
      return `/daemon-data/executor-context/${scope}`;
    },
    cleanContext: async (scope) => {
      cleaned.push(scope);
    },
    readText: async (_cwd, relPath) => {
      expect(relPath).toBe(".claude/skills/cycle-workflow/SKILL.md");
      return "## 标题\n标题规则\n\n## 正文\n正文规则\n\n## 拆分一张工单\n拆分规则\n";
    },
    checkPaths: async (_cwd, paths) => {
      checkPathsCalls.push(paths);
      return Object.fromEntries(paths.map((p) => [p, true]));
    },
  };

  const pipeline = new Pipeline({
    config: config({
      repoRoot: "/nonexistent/daemon-repo",
      stateDir,
      workspaceMode: "daemon",
      planning: {
        labels: { pending: 40, awaitingAnswer: 41, skip: 42, fullProcess: null },
        backlogColumn: 21,
        epicTypeId: 17,
        templates: { feature: "## 验收标准\n", bug: "## 现象\n" },
        maxPending: 5,
        intervalMinutes: 30,
        maxSplit: 4,
      },
    }),
    tracker,
    sessions,
    exec: async (argv) => {
      localExecCalled.push(argv);
      throw new Error(`unexpected local exec in daemon mode: ${argv.join(" ")}`);
    },
    workspace: ws,
    store,
    clock: { now: () => clock },
    log: () => {},
    env: {},
    planInIntake: true,
  });

  const step = await pipeline.step();
  expect(step.status).toBe("planned");
  expect(localExecCalled).toEqual([]);
  // Triage session requested detached worktree.
  expect(sessions.places[0]?.worktree?.detach).toBe(true);
  // Candidate body staged via daemon context RPC.
  expect(staged).toHaveLength(1);
  expect(Object.keys(staged[0]?.files ?? {})).toEqual(["CYC-101.md"]);
  // checkShape verified test path via daemon check_paths RPC.
  expect(checkPathsCalls.length).toBeGreaterThan(0);
  // Detached worktree and staged context cleaned via daemon remove/clean.
  expect(removedCalls).toHaveLength(1);
  expect(removedCalls[0]?.worktree).toBe(daemonWtPath);
  expect(removedCalls[0]?.force).toBe(true);
  expect(removedCalls[0]?.contextScope).toBe(staged[0]?.scope);
});

test("dev flow in daemon mode runs verify via workspace.verify without local exec or local stateDir/home", async () => {
  const stateDir = join(baseDir, "dev-verify-state");
  const clock = new Date("2026-11-30T05:00:00.000Z");
  const store = openLoopStore(stateDir, () => clock, false);
  const tracker = new FakeTracker([
    issue({
      id: 201,
      number: 201,
      key: "CYC-201",
      title: "Small fix",
      description: readyDescription,
      columnId: 22,
      labelIds: [11],
      typeId: 20,
    }),
  ]);
  const verifyCalls: { cwd: string; runKey: string; argv: string[] }[] = [];
  const removeCalls: { worktree: string; runKey?: string }[] = [];
  const localExecCalled: string[][] = [];
  const daemonWt = "/nonexistent/daemon-repo/.agents/worktree/auto/cyc-201";
  const sessions = new FakeSessions(
    {
      dev: [done("<progress>done: fixed\nnext: nothing</progress>")],
      qa: [done(PASS)],
    },
    daemonWt,
  );
  let verifyAttempts = 0;
  const ws: Workspace = {
    fetchMain: async () => ({ code: 0, output: "", timedOut: false }),
    push: async () => ({ code: 0, output: "", timedOut: false }),
    fetchPrBranch: async () => ({ code: 0, output: "", timedOut: false }),
    head: async () => ({ ok: true, sha: "b".repeat(40) }),
    diff: async () => "diff --git a/cloud/loop/test/a.test.ts b/cloud/loop/test/a.test.ts\n",
    changedFiles: async () => ["cloud/loop/test/a.test.ts"],
    log: async () => "bbbbbbb fix\n",
    commitSubjects: async () => "fix\n",
    snapshot: async () => "clean",
    status: async () => ({ ok: true, porcelain: "" }),
    checkpoint: async () => {},
    mergeInProgress: async () => false,
    mergeMain: async () => ({ ok: true }),
    abortMerge: async () => ({ ok: true }),
    resetHard: async () => ({ ok: true }),
    isAncestor: async () => true,
    unmergedFiles: async () => [],
    theirCommits: async () => [],
    conflictMarkers: async () => ({ kind: "clean" }),
    stage: async () => {},
    commitMerge: async () => ({ ok: true }),
    conflictProbe: async () => [],
    install: async () => ({ ok: true }),
    nodeModulesDirs: async () => ({ ok: true, dirs: [] }),
    releaseNodeModules: async () => ({ ok: true }),
    freeKb: async () => 1000,
    remove: async (_at, worktree, _branches, options) => {
      removeCalls.push({
        worktree,
        ...(options?.runKey !== undefined ? { runKey: options.runKey } : {}),
      });
      return "removed";
    },
    configClean: async () => ({ ok: true }),
    verify: async (at, runKey, argv) => {
      verifyCalls.push({ cwd: at.cwd, runKey, argv: [...argv] });
      verifyAttempts += 1;
      // First attempt fails transiently to exercise retry budget over daemon verify RPC.
      if (verifyAttempts === 1) return { code: 1, output: "transient flake", timedOut: false };
      return { code: 0, output: " 1 pass\n 0 fail\n", timedOut: false };
    },
  };
  const forge = {
    prFor: async () => ({ ok: false as const, error: "none" }),
    createPr: async () => ({ ok: true as const, url: "https://github.com/o/r/pull/42" }),
    editPr: async () => ({ ok: true as const }),
    prState: async () => ({ ok: true as const, state: "MERGED" as const }),
    prMergeStatus: async () => ({ ok: true as const, status: "merged" as const }),
    ciStatus: async () => ({
      ok: true as const,
      status: {
        state: "passed" as const,
        headSha: "b".repeat(40),
        checks: [],
        failed: [],
        pending: [],
      },
    }),
    failedLogs: async () => "",
    rerunFailed: async () => ({ ok: true as const, runIds: [] }),
    comment: async () => ({ ok: true as const }),
    autoMerge: async () => ({ ok: true as const }),
    autoMergeOn: async () => ({ ok: true as const, enabled: true }),
    changedPaths: async () => ({ ok: true as const, paths: ["cloud/loop/test/a.test.ts"] }),
    openPrs: async () => ({ ok: true as const, prs: [] }),
    authorPermission: async () => ({ ok: true as const, permission: "write" }),
    mergeAt: async () => ({ ok: true as const }),
    prHead: async () => ({
      ok: true as const,
      sha: "b".repeat(40),
      state: "OPEN" as const,
      isDraft: false,
      baseBranch: "main",
    }),
    cancelPipeline: async () => ({ ok: true as const }),
  };

  const pipeline = new Pipeline({
    config: config({
      repoRoot: "/nonexistent/daemon-repo",
      stateDir,
      workspaceMode: "daemon",
    }),
    tracker,
    sessions,
    exec: async (argv) => {
      localExecCalled.push(argv);
      throw new Error(`unexpected local exec in daemon mode: ${argv.join(" ")}`);
    },
    forge,
    workspace: ws,
    store,
    clock: { now: () => clock },
    log: () => {},
    env: {},
  });

  const step = await pipeline.step();
  expect(step.status).toBe("delivered");
  expect(localExecCalled).toEqual([]);
  expect(verifyCalls.length).toBeGreaterThanOrEqual(2);
  expect(verifyCalls[0]?.runKey).toBe("CYC-201");
  expect(verifyCalls[0]?.cwd).toBe(daemonWt);
  // No local per-run HOME directory created under Loop's stateDir in daemon mode.
  expect(existsSync(join(stateDir, "home", "CYC-201"))).toBe(false);

  // Move ticket to Done and trigger cleanup: must forward runKey to daemon workspace.remove.
  const ticket = tracker.issues[0];
  if (ticket !== undefined) ticket.columnId = 24;
  await pipeline.step();
  expect(removeCalls).toEqual([{ worktree: daemonWt, runKey: "CYC-201" }]);
});

test("DaemonWorkspace supports 240-minute timeoutMs, treats '.' as existing in checkPaths, and maps RPC errors to soft defaults", async () => {
  const { daemonRepo, sessions, workspace } = await setupRealDaemonEnv();
  const atRoot = { cwd: daemonRepo, timeoutMs: 240 * 60_000 };
  expect((await workspace.fetchMain(atRoot)).code).toBe(0);
  const created = await sessions.create({
    role: "dev",
    agent: "fake",
    title: "[CYC-596] Dev",
    cwd: daemonRepo,
    worktree: { base: "origin/main", name: "auto/cyc-596" },
  });
  const atMax = { cwd: created.cwd, timeoutMs: 240 * 60_000 };
  expect((await workspace.head(atMax)).ok).toBe(true);
  expect(
    (await workspace.verify?.(atMax, "CYC-596", ["bun", "-e", "console.log('ok')"]))?.code,
  ).toBe(0);
  expect(
    await workspace.checkPaths?.(created.cwd, [".", "./", "./.", ".//", "src/app.ts", "../escape"]),
  ).toEqual({
    ".": true,
    "./": true,
    "./.": true,
    ".//": true,
    "src/app.ts": true,
    "../escape": false,
  });

  // Soft defaults on structured JSON-RPC errors (numeric code, matching local gitWorkspace non-throwing contract).
  const rpcError = Object.assign(new Error("rpc invalid params"), { code: -32602 });
  const rpcFailingWs = daemonWorkspace({
    client: {
      capabilities: { worktreeExec: true },
      worktreeVerify: async () => {
        throw rpcError;
      },
      worktreeGit: async () => {
        throw rpcError;
      },
      worktreeContext: async () => {
        throw rpcError;
      },
    },
    exec: runCommand,
    env: {},
    repoRoot: daemonRepo,
    stateDir: join(baseDir, "failing-state"),
  });
  const at = { cwd: created.cwd, timeoutMs: 5_000 };
  expect(await rpcFailingWs.diff(at, "origin/main")).toBe("");
  expect(await rpcFailingWs.changedFiles(at, "origin/main")).toEqual([]);
  expect(await rpcFailingWs.log(at, "origin/main")).toBe("");
  expect(await rpcFailingWs.commitSubjects(at, "origin/main")).toBe("");
  const snap1 = await rpcFailingWs.snapshot(at);
  const snap2 = await rpcFailingWs.snapshot(at);
  expect(snap1).not.toBe(snap2);
  await expect(rpcFailingWs.checkpoint(at, "msg")).resolves.toBeUndefined();
  expect(await rpcFailingWs.mergeInProgress(at)).toBe(false);
  expect(await rpcFailingWs.isAncestor(at, "origin/main")).toBe(false);
  expect(await rpcFailingWs.unmergedFiles(at)).toEqual([]);
  expect(await rpcFailingWs.theirCommits(at, "a".repeat(40), "origin/main", ["a.ts"])).toEqual([]);
  expect(await rpcFailingWs.conflictMarkers(at, ["a.ts"])).toEqual({
    kind: "error",
    output: "rpc invalid params",
  });
  await expect(rpcFailingWs.stage(at, ["a.ts"])).resolves.toBeUndefined();
  expect(await rpcFailingWs.conflictProbe(at, "origin/main")).toEqual([]);
  expect(await rpcFailingWs.nodeModulesDirs(at)).toEqual({ ok: false, reason: "status_failed" });

  // Transport disconnect (DaemonUnavailableError or DaemonStopped -32018) throws NetworkWait across all non-cleanup
  // operations instead of returning empty/false/{ok:false} fallbacks that would misclassify a mid-call drop.
  const disconnectDelivery = await initDeliveryRepo(
    join(baseDir, "disconnect-delivery"),
    join(baseDir, "upstream.git"),
    runCommand,
    process.env,
  );
  for (const disconnectErr of [
    new DaemonUnavailableError("socket closed"),
    Object.assign(new Error("daemon stopped"), { code: CycleErrorCode.DaemonStopped }),
  ]) {
    const disconnectedWs = daemonWorkspace({
      client: {
        capabilities: { worktreeExec: true },
        worktreeVerify: async () => {
          throw disconnectErr;
        },
        worktreeGit: async () => {
          throw disconnectErr;
        },
        worktreeContext: async () => {
          throw disconnectErr;
        },
      },
      exec: runCommand,
      env: {},
      repoRoot: daemonRepo,
      stateDir: join(baseDir, "disconnect-state"),
      delivery: { repo: disconnectDelivery },
    });
    await expect(disconnectedWs.changedFiles(at, "origin/main")).rejects.toBeInstanceOf(
      NetworkWait,
    );
    await expect(disconnectedWs.diff(at, "origin/main")).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.log(at, "origin/main")).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.commitSubjects(at, "origin/main")).rejects.toBeInstanceOf(
      NetworkWait,
    );
    await expect(disconnectedWs.snapshot(at)).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.checkpoint(at, "msg")).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.mergeInProgress(at)).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.isAncestor(at, "origin/main")).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.unmergedFiles(at)).rejects.toBeInstanceOf(NetworkWait);
    await expect(
      disconnectedWs.theirCommits(at, "a".repeat(40), "origin/main", ["a.ts"]),
    ).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.stage(at, ["a.ts"])).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.nodeModulesDirs(at)).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.head(at)).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.status(at)).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.mergeMain(at, "origin/main")).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.abortMerge(at)).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.resetHard(at, "a".repeat(40))).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.commitMerge(at)).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.install(at, "CYC-596")).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.conflictMarkers(at, ["a.ts"])).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.releaseNodeModules(at, ["node_modules"])).rejects.toBeInstanceOf(
      NetworkWait,
    );
    await expect(disconnectedWs.push(at, "auto/cyc-596")).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.stageContext?.("scope-x", { "a.txt": "1" })).rejects.toBeInstanceOf(
      NetworkWait,
    );
    await expect(disconnectedWs.cleanContext?.("scope-x")).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.readText?.(created.cwd, "src/app.ts")).rejects.toBeInstanceOf(
      NetworkWait,
    );
    await expect(disconnectedWs.checkPaths?.(created.cwd, ["src/app.ts"])).rejects.toBeInstanceOf(
      NetworkWait,
    );
    await expect(disconnectedWs.fetchMain(at)).rejects.toBeInstanceOf(NetworkWait);
    await expect(disconnectedWs.fetchPrBranch(at, "main", "pr-1")).rejects.toBeInstanceOf(
      NetworkWait,
    );
    await expect(disconnectedWs.remove(at, created.cwd, [])).rejects.toBeInstanceOf(NetworkWait);
    // Best-effort disk telemetry still swallows transport disconnects.
    expect(await disconnectedWs.freeKb(at)).toBeUndefined();
    const ver = await disconnectedWs.verify?.(at, "CYC-596", ["bun", "run", "check"]);
    expect(ver?.disconnected).toBe(true);
  }

  // Non-transport errors without a numeric JSON-RPC code (e.g. "daemon too old", Node fs ENOENT, zod parse errors)
  // must NOT be misclassified as transport disconnects or NetworkWait; they fail visibly.
  for (const nonTransportErr of [
    new Error("This daemon is too old to run worktree operations"),
    Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
    new SyntaxError("zod parse error: unexpected response shape"),
  ]) {
    const permanentErrWs = daemonWorkspace({
      client: {
        capabilities: { worktreeExec: true },
        worktreeVerify: async () => {
          throw nonTransportErr;
        },
        worktreeGit: async () => {
          throw nonTransportErr;
        },
        worktreeContext: async () => {
          throw nonTransportErr;
        },
      },
      exec: async () => ({ code: 0, output: "a".repeat(40), timedOut: false }),
      env: {},
      repoRoot: daemonRepo,
      stateDir: join(baseDir, "permanent-err-state"),
      delivery: { repo: disconnectDelivery },
    });
    for (const call of [
      () => permanentErrWs.diff(at, "origin/main"),
      () => permanentErrWs.changedFiles(at, "origin/main"),
      () => permanentErrWs.log(at, "origin/main"),
      () => permanentErrWs.commitSubjects(at, "origin/main"),
      () => permanentErrWs.snapshot(at),
      () => permanentErrWs.checkpoint(at, "msg"),
      () => permanentErrWs.mergeInProgress(at),
      () => permanentErrWs.isAncestor(at, "origin/main"),
      () => permanentErrWs.unmergedFiles(at),
      () => permanentErrWs.theirCommits(at, "a".repeat(40), "origin/main", ["a.ts"]),
      () => permanentErrWs.stage(at, ["a.ts"]),
      () => permanentErrWs.nodeModulesDirs(at),
    ]) {
      try {
        await call();
        throw new Error("expected call to reject");
      } catch (err) {
        expect(err).toBe(nonTransportErr);
        expect(err).not.toBeInstanceOf(NetworkWait);
      }
    }
    expect(await permanentErrWs.head(at)).toEqual({ ok: false, error: nonTransportErr.message });
    expect(await permanentErrWs.status(at)).toEqual({ ok: false, error: nonTransportErr.message });
    expect(await permanentErrWs.mergeMain(at, "origin/main")).toEqual({
      ok: false,
      error: nonTransportErr.message,
    });
    expect(await permanentErrWs.abortMerge(at)).toEqual({
      ok: false,
      error: nonTransportErr.message,
    });
    expect(await permanentErrWs.resetHard(at, "a".repeat(40))).toEqual({
      ok: false,
      error: nonTransportErr.message,
    });
    expect(await permanentErrWs.commitMerge(at)).toEqual({
      ok: false,
      error: nonTransportErr.message,
    });
    expect(await permanentErrWs.install(at, "CYC-596")).toEqual({
      ok: false,
      error: nonTransportErr.message,
    });
    expect(await permanentErrWs.conflictMarkers(at, ["a.ts"])).toEqual({
      kind: "error",
      output: nonTransportErr.message,
    });
    expect(await permanentErrWs.releaseNodeModules(at, ["node_modules"])).toEqual({
      ok: false,
      error: nonTransportErr.message,
    });
    const pushed = await permanentErrWs.push(at, "auto/cyc-596");
    expect(pushed.code).toBe(1);
    expect(pushed.output).toBe(nonTransportErr.message);
    const ver = await permanentErrWs.verify?.(at, "CYC-596", ["bun", "run", "check"]);
    expect(ver?.code).toBe(1);
    expect(ver?.disconnected).toBeUndefined();
    const fetched = await permanentErrWs.fetchMain(at);
    expect(fetched.code).toBe(1);
    expect(fetched.disconnected).toBeUndefined();
  }

  // Fatal security/boundary RPC errors (config_tampered, not_a_worktree, invalid_path) must surface instead of
  // silently collapsing to empty fallbacks.
  for (const reason of ["config_tampered", "not_a_worktree", "invalid_path"] as const) {
    const fatalErr = Object.assign(new Error(`fatal:${reason}`), {
      code: -32602,
      data: { reason },
    });
    const fatalWs = daemonWorkspace({
      client: {
        capabilities: { worktreeExec: true },
        worktreeVerify: async () => {
          throw fatalErr;
        },
        worktreeGit: async () => {
          throw fatalErr;
        },
        worktreeContext: async () => {
          throw fatalErr;
        },
      },
      exec: runCommand,
      env: {},
      repoRoot: daemonRepo,
      stateDir: join(baseDir, `fatal-${reason}`),
    });
    await expect(fatalWs.diff(at, "origin/main")).rejects.toThrow(`fatal:${reason}`);
    await expect(fatalWs.changedFiles(at, "origin/main")).rejects.toThrow(`fatal:${reason}`);
    await expect(fatalWs.log(at, "origin/main")).rejects.toThrow(`fatal:${reason}`);
    await expect(fatalWs.commitSubjects(at, "origin/main")).rejects.toThrow(`fatal:${reason}`);
    await expect(fatalWs.checkpoint(at, "msg")).rejects.toThrow(`fatal:${reason}`);
    await expect(fatalWs.nodeModulesDirs(at)).rejects.toThrow(`fatal:${reason}`);
  }

  // Truncated git query responses must throw instead of silently returning incomplete diff/file lists.
  const truncatedWs = daemonWorkspace({
    client: {
      capabilities: { worktreeExec: true },
      worktreeVerify: async () => ({ code: 0, output: "", timedOut: false }),
      worktreeGit: (async (params: { op: string }) => {
        if (params.op === "diff") return { op: "diff", output: "partial", truncated: true };
        if (params.op === "changed_files")
          return { op: "changed_files", files: ["a.ts"], truncated: true };
        if (params.op === "log") return { op: "log", output: "abc msg\n", truncated: true };
        if (params.op === "commit_subjects")
          return { op: "commit_subjects", output: "msg\n", truncated: true };
        throw new Error(`unexpected op: ${params.op}`);
      }) as never,
      worktreeContext: async () => {
        throw new Error("unused");
      },
    },
    exec: runCommand,
    env: {},
    repoRoot: daemonRepo,
    stateDir: join(baseDir, "truncated-state"),
  });
  await expect(truncatedWs.diff(at, "origin/main")).rejects.toBeInstanceOf(Blocked);
  await expect(truncatedWs.changedFiles(at, "origin/main")).rejects.toBeInstanceOf(Blocked);
  await expect(truncatedWs.log(at, "origin/main")).rejects.toBeInstanceOf(Blocked);
  await expect(truncatedWs.commitSubjects(at, "origin/main")).rejects.toBeInstanceOf(Blocked);
  await expect(truncatedWs.diff(at, "origin/main")).rejects.toThrow(/truncated/i);
  await expect(truncatedWs.changedFiles(at, "origin/main")).rejects.toThrow(/truncated/i);
  await expect(truncatedWs.log(at, "origin/main")).rejects.toThrow(/truncated/i);
  await expect(truncatedWs.commitSubjects(at, "origin/main")).rejects.toThrow(/truncated/i);

  // conflictProbe must stop if fetchMain fails and propagate NetworkWait on transport disconnects.
  let probeCalled = false;
  const fetchFailProbeWs = daemonWorkspace({
    client: {
      capabilities: { worktreeExec: true },
      worktreeVerify: async () => ({ code: 0, output: "", timedOut: false }),
      worktreeGit: (async () => {
        probeCalled = true;
        return { op: "conflict_probe", files: ["should-not-run.ts"] };
      }) as never,
      worktreeContext: async () => {
        throw new Error("unused");
      },
    },
    exec: runCommand,
    env: {},
    repoRoot: daemonRepo,
    stateDir: join(baseDir, "probe-fetch-fail"),
  });
  expect(await fetchFailProbeWs.conflictProbe(at, "origin/main")).toEqual([]);
  expect(probeCalled).toBe(false);

  const probeDisconnectWs = daemonWorkspace({
    client: {
      capabilities: { worktreeExec: true },
      worktreeVerify: async () => ({ code: 0, output: "", timedOut: false }),
      worktreeGit: (async (params: { op: string }) => {
        if (params.op === "has_commit") {
          throw new DaemonUnavailableError("socket closed");
        }
        return { op: "conflict_probe", files: [] };
      }) as never,
      worktreeContext: async () => {
        throw new Error("unused");
      },
    },
    exec: async (_argv) => ({ code: 0, output: "a".repeat(40), timedOut: false }),
    env: {},
    repoRoot: daemonRepo,
    stateDir: join(baseDir, "probe-disconnect"),
    delivery: {
      repo: await initDeliveryRepo(
        join(baseDir, "probe-disconnect"),
        join(baseDir, "upstream.git"),
        runCommand,
        process.env,
      ),
    },
  });
  await expect(probeDisconnectWs.conflictProbe(at, "origin/main")).rejects.toBeInstanceOf(
    NetworkWait,
  );
}, 30_000);

test("PlanFlow in daemon mode preserves staged bodiesDir on resumed shaping round and accepts bun test ./", async () => {
  const stateDir = join(baseDir, "plan-resume-state");
  const clock = new Date("2026-11-30T04:30:00.000Z");
  const store = openLoopStore(stateDir, () => clock, false);
  const tracker = new FakeTracker([
    issue({
      id: 102,
      number: 102,
      key: "CYC-102",
      title: "Needs shaping after restart",
      description: "Make something clear",
      columnId: 21,
      labelIds: [],
      typeId: 20,
    }),
  ]);
  const daemonWtPath = "/nonexistent/daemon-repo/.agents/worktree/plan-2026-11-30T04-30-00-000Z";
  const stagedBodiesDir = "/daemon-data/executor-context/plan-2026-11-30T04-30-00-000Z";

  // Seed an open round resumed directly in "shaping" (as after a process restart following triage).
  await store.savePlan({
    id: "2026-11-30T04-30-00-000Z",
    startedAt: clock.toISOString(),
    updatedAt: clock.toISOString(),
    phase: "shaping",
    worktree: daemonWtPath,
    bodiesDir: stagedBodiesDir,
    triageSessionId: "s-triage-1",
    candidates: ["CYC-102"],
    triage: {
      categories: { "CYC-102": "能做" },
      priorities: { "CYC-102": "medium" },
      order: ["CYC-102"],
      reasons: { "CYC-102": "ready" },
      questions: {},
    },
    queue: [
      {
        key: "CYC-102",
        issueId: 102,
        number: 102,
        hash: "",
        state: "waiting",
        round: 0,
        shapeSessionId: null,
        qaSessionId: null,
        stoppedReason: null,
        originalCommented: false,
        rewritten: false,
        before: null,
        created: [],
        pendingCreate: null,
        linked: false,
        notesCommented: false,
        labelled: false,
        findings: null,
        output: null,
        linkedCount: 0,
        questions: null,
        askCommented: false,
        askLabelled: false,
        stopCommented: false,
      },
    ],
    triageRound: 0,
    triageFindings: null,
    triageDone: {},
    stoppedReason: null,
    endedAt: null,
  });
  await store.savePlanIndex({
    open: "2026-11-30T04-30-00-000Z",
    lastCheckedAt: null,
    lastEndedAt: null,
    snapshot: null,
    leftovers: [],
  });

  const sessions = new FakeSessions(
    {
      dev: [],
      qa: [],
      shape: [
        done(
          `<title>Clear shaped title</title>\n<description>Opening sentence explaining what and why.\n\n${readyDescription.replace("bun test cloud/loop/test/a.test.ts", "bun test ./")}</description>\n<notes>Shaped clearly.</notes>`,
        ),
      ],
      shape_qa: [done(PASS)],
    },
    daemonWtPath,
  );

  const ws: Workspace = {
    fetchMain: async () => ({ code: 0, output: "", timedOut: false }),
    push: async () => ({ code: 0, output: "", timedOut: false }),
    fetchPrBranch: async () => ({ code: 0, output: "", timedOut: false }),
    head: async () => ({ ok: true, sha: "a".repeat(40) }),
    diff: async () => "",
    changedFiles: async () => [],
    log: async () => "",
    commitSubjects: async () => "",
    snapshot: async () => "clean",
    status: async () => ({ ok: true, porcelain: "" }),
    checkpoint: async () => {},
    mergeInProgress: async () => false,
    mergeMain: async () => ({ ok: true }),
    abortMerge: async () => ({ ok: true }),
    resetHard: async () => ({ ok: true }),
    isAncestor: async () => true,
    unmergedFiles: async () => [],
    theirCommits: async () => [],
    conflictMarkers: async () => ({ kind: "clean" }),
    stage: async () => {},
    commitMerge: async () => ({ ok: true }),
    conflictProbe: async () => [],
    install: async () => ({ ok: true }),
    nodeModulesDirs: async () => ({ ok: true, dirs: [] }),
    releaseNodeModules: async () => ({ ok: true }),
    freeKb: async () => 1000,
    remove: async () => "removed",
    configClean: async () => ({ ok: true }),
    stageContext: async (scope) => `/daemon-data/executor-context/${scope}`,
    cleanContext: async () => {},
    readText: async () => "## 标题\n标题规则\n\n## 正文\n正文规则\n\n## 拆分一张工单\n拆分规则\n",
    checkPaths: async (_cwd, paths) => Object.fromEntries(paths.map((p) => [p, p === "."])),
  };

  const pipeline = new Pipeline({
    config: config({
      repoRoot: "/nonexistent/daemon-repo",
      stateDir,
      workspaceMode: "daemon",
      planning: {
        labels: { pending: 40, awaitingAnswer: 41, skip: 42, fullProcess: null },
        backlogColumn: 21,
        epicTypeId: 17,
        templates: { feature: "## 验收标准\n", bug: "## 现象\n" },
        maxPending: 5,
        intervalMinutes: 30,
        maxSplit: 4,
      },
    }),
    tracker,
    sessions,
    exec: async () => {
      throw new Error("unexpected local exec");
    },
    workspace: ws,
    store,
    clock: { now: () => clock },
    log: () => {},
    env: {},
    planInIntake: true,
  });

  const step = await pipeline.step();
  expect(step.status).toBe("planned");
  // Both shape and shape_qa turns must receive the staged bodiesDir in readRoots!
  expect(sessions.prompts.length).toBeGreaterThanOrEqual(2);
  for (const turn of sessions.prompts) {
    expect(turn.readRoots).toContain(stagedBodiesDir);
  }
});

test("PlanFlow in daemon mode replaces stale triageSessionId when creating detached worktree instead of dropping the new session", async () => {
  const stateDir = join(baseDir, "plan-triage-orphan-state");
  const clock = new Date("2026-11-30T04:45:00.000Z");
  const store = openLoopStore(stateDir, () => clock, false);
  const tracker = new FakeTracker([
    issue({
      id: 103,
      number: 103,
      key: "CYC-103",
      title: "Needs triage",
      description: "Make something clear",
      columnId: 21,
      labelIds: [],
      typeId: 20,
    }),
  ]);
  const daemonWtPath = "/nonexistent/daemon-repo/.agents/worktree/plan-2026-11-30T04-45-00-000Z";
  // Round has worktree: null but a stale triageSessionId: creating the detached worktree makes a new session which must be used, not dropped.
  await store.savePlan({
    id: "2026-11-30T04-45-00-000Z",
    startedAt: clock.toISOString(),
    updatedAt: clock.toISOString(),
    phase: "triage",
    worktree: null,
    triageSessionId: "stale-triage-session",
    candidates: ["CYC-103"],
    triage: null,
    queue: [],
    triageRound: 0,
    triageFindings: null,
    triageDone: {},
    stoppedReason: null,
    endedAt: null,
  });
  await store.savePlanIndex({
    open: "2026-11-30T04-45-00-000Z",
    lastCheckedAt: null,
    lastEndedAt: null,
    snapshot: null,
    leftovers: [],
  });
  const sessions = new FakeSessions(
    {
      dev: [],
      qa: [],
      triage: [
        done(
          '<triage>\n{"key":"CYC-103","category":"不适合","priority":"low","reason":"no"}\n</triage>\n<order></order>',
        ),
      ],
    },
    daemonWtPath,
  );
  const ws: Workspace = {
    fetchMain: async () => ({ code: 0, output: "", timedOut: false }),
    push: async () => ({ code: 0, output: "", timedOut: false }),
    fetchPrBranch: async () => ({ code: 0, output: "", timedOut: false }),
    head: async () => ({ ok: true, sha: "a".repeat(40) }),
    diff: async () => "",
    changedFiles: async () => [],
    log: async () => "",
    commitSubjects: async () => "",
    snapshot: async () => "clean",
    status: async () => ({ ok: true, porcelain: "" }),
    checkpoint: async () => {},
    mergeInProgress: async () => false,
    mergeMain: async () => ({ ok: true }),
    abortMerge: async () => ({ ok: true }),
    resetHard: async () => ({ ok: true }),
    isAncestor: async () => true,
    unmergedFiles: async () => [],
    theirCommits: async () => [],
    conflictMarkers: async () => ({ kind: "clean" }),
    stage: async () => {},
    commitMerge: async () => ({ ok: true }),
    conflictProbe: async () => [],
    install: async () => ({ ok: true }),
    nodeModulesDirs: async () => ({ ok: true, dirs: [] }),
    releaseNodeModules: async () => ({ ok: true }),
    freeKb: async () => 1000,
    remove: async () => "removed",
    configClean: async () => ({ ok: true }),
    stageContext: async (scope) => `/daemon-data/executor-context/${scope}`,
    cleanContext: async () => {},
    readText: async () => "## 标题\n标题规则\n\n## 正文\n正文规则\n\n## 拆分一张工单\n拆分规则\n",
    checkPaths: async () => ({}),
  };

  const pipeline = new Pipeline({
    config: config({
      repoRoot: "/nonexistent/daemon-repo",
      stateDir,
      workspaceMode: "daemon",
      planning: {
        labels: { pending: 40, awaitingAnswer: 41, skip: 42, fullProcess: null },
        backlogColumn: 21,
        epicTypeId: 17,
        templates: { feature: "## 验收标准\n", bug: "## 现象\n" },
        maxPending: 5,
        intervalMinutes: 30,
        maxSplit: 4,
      },
    }),
    tracker,
    sessions,
    exec: async () => {
      throw new Error("unexpected local exec");
    },
    workspace: ws,
    store,
    clock: { now: () => clock },
    log: () => {},
    env: {},
    planInIntake: true,
  });

  const step = await pipeline.step();
  expect(step.status).toBe("planned");
  const saved = await store.loadPlan("2026-11-30T04-45-00-000Z");
  expect(saved?.triageSessionId).not.toBe("stale-triage-session");
  expect(saved?.triageSessionId).toBe("triage-1");
  expect(sessions.deleted).toBe(1);
});

test("Operator in daemon mode trims oversized export to fit context limit and reports trimming", async () => {
  const { WORKTREE_CONTEXT_MAX_BYTES, worktreeContext } = await import("@cycle/protocol");
  const stateDir = join(baseDir, "op-oversize-state");
  const clock = new Date("2026-11-30T03:00:00.000Z");
  const store = openLoopStore(stateDir, () => clock, false) as SqliteStore;
  const sessions = new FakeSessions({
    dev: [],
    qa: [],
    operator: [done("<diagnosis>trimmed export was still readable</diagnosis>")],
  });
  const staged: { scope: string; files: Record<string, string> }[] = [];
  const logs: string[] = [];
  const fakeDaemonContext: Pick<Workspace, "stageContext" | "cleanContext"> = {
    stageContext: async (scope, files) => {
      // Enforce the exact protocol schema (4 MiB / 512 files) just like real daemon does!
      worktreeContext.params.parse({ op: "stage", scope, files });
      staged.push({ scope, files });
      return `/daemon-data/executor-context/${scope}`;
    },
    cleanContext: async () => {},
  };
  const cfg = config({
    repoRoot: "/nonexistent/daemon-only/repo",
    stateDir,
    workspaceMode: "daemon",
  });
  const tracker: ApiTracker = {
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
    tracker,
    store,
    labels: { auto: "auto", pending: "p", skip: "s" },
    workers: 1,
  };

  // Seed active stuck run plus thousands of historical done runs and events so raw export exceeds 4 MiB.
  await store.save(
    RunRecordSchema.parse({
      key: "CYC-1",
      kind: "dev",
      issueId: 1,
      issueNumber: 1,
      title: "Active stuck run",
      phase: "dev",
      round: 1,
      worktree: "/nonexistent/daemon-only/repo/.agents/worktree/auto/cyc-1",
      localBranch: null,
      remoteBranch: "auto/cyc-1",
      devSessionId: null,
      qaSessionId: null,
      replacedSessions: [],
      blockedReason: null,
      resumeFrom: null,
      findings: null,
      startedAt: "2026-11-30T01:00:00.000Z",
      updatedAt: "2026-11-30T02:59:00.000Z",
      dev: {},
    }),
  );
  const longPad = "x".repeat(1600);
  store.transaction((tx) => {
    for (let i = 2; i <= 3200; i += 1) {
      tx.save(
        RunRecordSchema.parse({
          key: `CYC-${i}`,
          kind: "dev",
          issueId: i,
          issueNumber: i,
          title: `Historical done run ${i} ${longPad}`,
          phase: "done",
          round: 1,
          worktree: null,
          localBranch: null,
          remoteBranch: `auto/cyc-${i}`,
          devSessionId: null,
          qaSessionId: null,
          replacedSessions: [],
          blockedReason: null,
          resumeFrom: null,
          findings: null,
          startedAt: "2026-11-01T00:00:00.000Z",
          updatedAt: "2026-11-01T00:00:00.000Z",
          dev: {},
        }),
      );
    }
    for (let i = 0; i < 600; i += 1) {
      tx.event("CYC-1", "verify_failed", { detail: `failure-${i}-${"y".repeat(600)}` });
    }
  });
  store.notice("CYC-1", "stuck", "连续超时两次", "stuck:CYC-1:dev:1");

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
    sessions,
    workspace: fakeDaemonContext,
    now: () => clock,
    log: (line) => logs.push(line),
  });

  expect(await operator.tick()).toBe(true);
  expect(staged).toHaveLength(1);
  const totalBytes = Object.values(staged[0]?.files ?? {}).reduce(
    (sum, text) => sum + Buffer.byteLength(text, "utf8"),
    0,
  );
  expect(totalBytes).toBeLessThanOrEqual(WORKTREE_CONTEXT_MAX_BYTES);
  // Active stuck run must be preserved in runs.json even after trimming historical done runs.
  const runsJson = JSON.parse(staged[0]?.files["runs.json"] ?? "{}") as {
    runs: { key: string }[];
    trimmed?: boolean;
  };
  expect(runsJson.runs.some((r) => r.key === "CYC-1")).toBe(true);
  expect(runsJson.trimmed).toBe(true);
  expect(logs.some((line) => line.includes("trimmed"))).toBe(true);
  const trimmedEvents = (await store.events()).filter((e) => e.kind === "operator_export_trimmed");
  expect(trimmedEvents).toHaveLength(1);
  const failedEvents = (await store.events()).filter((e) => e.kind === "operator_failed");
  expect(failedEvents).toEqual([]);

  // Untrimmable overflow throws a clear error naming the byte limit.
  const { buildBoundedExportFiles } = await import("../src/operator/export.ts");
  await expect(
    buildBoundedExportFiles({
      handler: new LoopApiHandler({
        version: "t",
        startedAt: clock,
        now: () => clock,
        log: () => {},
        projects: [project],
      }),
      project,
      runKeys: ["CYC-1"],
      events: [],
      maxBytes: 10,
      maxFiles: 512,
    }),
  ).rejects.toThrow(/operator export overflow/);
}, 30_000);

test("DaemonWorkspace.push retry fetchMain serializes with concurrent fetchMain under withRepoLock", async () => {
  const { upstream, seed, daemonRepo, sessions, stateDir } = await setupRealDaemonEnv();
  // Create a fresh delivery.git that has NOT fetched origin/main yet so push hits the retry fetchDeliveryMain path.
  const freshStateDir = join(baseDir, "concurrent-push-state");
  const freshDelivery = await initDeliveryRepo(freshStateDir, upstream, runCommand, process.env);

  // Advance upstream, sync daemonRepo via seed directly so daemon has a worktree with a commit ahead of main.
  await writeFile(join(seed, "src", "app.ts"), "export const x = 5;\n");
  await runGit(seed, ["add", "src/app.ts"]);
  await runGit(seed, ["commit", "-m", "main v5"]);
  await runGit(seed, ["push", "origin", "main"]);
  const mainV5 = await runGit(seed, ["rev-parse", "HEAD"]);
  // Give daemonRepo mainV5 directly so we can create a worktree on it without populating freshDelivery.
  await runGit(daemonRepo, ["fetch", upstream, "+refs/heads/main:refs/remotes/origin/main"]);
  expect(await runGit(daemonRepo, ["rev-parse", "refs/remotes/origin/main"])).toBe(mainV5);

  const created = await sessions.create({
    role: "dev",
    agent: "fake",
    title: "[CYC-599] Dev",
    cwd: daemonRepo,
    worktree: { base: "origin/main", name: "auto/cyc-599" },
  });
  await writeFile(join(created.cwd, "src", "concurrent.ts"), "export const c = 1;\n");

  let activeFetches = 0;
  let maxConcurrentFetches = 0;
  const guardedExec: typeof runCommand = async (argv, opts) => {
    const isDeliveryFetch = argv[0] === "git" && argv.includes("fetch") && argv.includes("origin");
    if (isDeliveryFetch) {
      activeFetches += 1;
      maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches);
      await Bun.sleep(60);
    }
    try {
      return await runCommand(argv, opts);
    } finally {
      if (isDeliveryFetch) activeFetches -= 1;
    }
  };

  const ws = daemonWorkspace({
    client: sessions.worktreeClient,
    exec: guardedExec,
    env: process.env,
    repoRoot: daemonRepo,
    baseBranch: "main",
    baseRef: "origin/main",
    stateDir: freshStateDir,
    delivery: { repo: freshDelivery },
  });

  await ws.checkpoint({ cwd: created.cwd, timeoutMs: 15_000 }, "feat: concurrent push");
  expect(existsSync(stateDir)).toBe(true);

  const [fetched, pushed] = await Promise.all([
    ws.fetchMain({ cwd: daemonRepo, timeoutMs: 20_000 }),
    ws.push({ cwd: created.cwd, timeoutMs: 20_000 }, "auto/cyc-599"),
  ]);
  expect(fetched.code).toBe(0);
  expect(pushed.code).toBe(0);
  expect(maxConcurrentFetches).toBe(1);
}, 30_000);

test("DaemonWorkspace.syncRefToDaemon skips rewinding an ahead ref and rejects missing prerequisite instead of full-bundle fallback", async () => {
  const { seed, daemonRepo, workspace } = await setupRealDaemonEnv();
  const atRoot = { cwd: daemonRepo, timeoutMs: 20_000 };

  // 1. Advance upstream to v2 and sync to daemon.
  await writeFile(join(seed, "src", "app.ts"), "export const x = 2;\n");
  await runGit(seed, ["add", "src/app.ts"]);
  await runGit(seed, ["commit", "-m", "v2"]);
  await runGit(seed, ["push", "origin", "main"]);
  const v2 = await runGit(seed, ["rev-parse", "HEAD"]);
  expect((await workspace.fetchMain(atRoot)).code).toBe(0);
  expect(await runGit(daemonRepo, ["rev-parse", "refs/remotes/origin/main"])).toBe(v2);

  // Simulate upstream/fetch returning older v1 while daemon's origin/main is already ahead at v2:
  // force-push v1 back to upstream so fetchDeliveryMain resolves origin/main to v1 (ancestor of v2).
  const v1 = await runGit(seed, ["rev-parse", "HEAD~1"]);
  await runGit(seed, ["push", "--force", "origin", `${v1}:refs/heads/main`]);
  const resAhead = await workspace.fetchMain(atRoot);
  expect(resAhead.code).toBe(0);
  // Daemon's origin/main must NOT be rewound back to v1!
  expect(await runGit(daemonRepo, ["rev-parse", "refs/remotes/origin/main"])).toBe(v2);

  // 1b. Also skip rewinding when daemon's origin/main is ahead at a commit that delivery.git does NOT know
  // (e.g. someone ran a fetch directly on the daemon host), so targetSha is an ancestor of refSha on the daemon.
  await runGit(daemonRepo, ["checkout", "-B", "local-ahead", v2]);
  await writeFile(join(daemonRepo, "daemon-ahead.txt"), "ahead\n");
  await runGit(daemonRepo, ["add", "daemon-ahead.txt"]);
  await runGit(daemonRepo, ["commit", "-m", "daemon-only ahead commit"]);
  const daemonAheadSha = await runGit(daemonRepo, ["rev-parse", "HEAD"]);
  await runGit(daemonRepo, ["update-ref", "refs/remotes/origin/main", daemonAheadSha]);
  const resUnknownAhead = await workspace.fetchMain(atRoot);
  expect(resUnknownAhead.code).toBe(0);
  // Daemon's origin/main must NOT be rewound back to v1 even though delivery.git lacks daemonAheadSha!
  expect(await runGit(daemonRepo, ["rev-parse", "refs/remotes/origin/main"])).toBe(daemonAheadSha);

  // 2. If daemon's origin/main points to an unrelated commit missing from delivery.git, refuse cleanly without full-bundle fallback.
  await runGit(seed, ["push", "--force", "origin", `${v2}:refs/heads/main`]);
  await runGit(daemonRepo, ["checkout", "--orphan", "unrelated-orphan"]);
  await writeFile(join(daemonRepo, "orphan.txt"), "orphan\n");
  await runGit(daemonRepo, ["add", "orphan.txt"]);
  await runGit(daemonRepo, ["commit", "-m", "orphan"]);
  const orphanSha = await runGit(daemonRepo, ["rev-parse", "HEAD"]);
  await runGit(daemonRepo, ["update-ref", "refs/remotes/origin/main", orphanSha]);

  // Add a brand-new commit v3 on upstream that daemon doesn't have yet.
  await writeFile(join(seed, "src", "app.ts"), "export const x = 3;\n");
  await runGit(seed, ["add", "src/app.ts"]);
  await runGit(seed, ["commit", "-m", "v3"]);
  await runGit(seed, ["push", "origin", "main"]);

  const failed = await workspace.fetchMain(atRoot);
  expect(failed.code).not.toBe(0);
  expect(failed.output).toContain("delivery.git");
}, 30_000);

test("DaemonWorkspace.readText throws when daemon reports truncation, and onFloorHit receives headSha", async () => {
  const { daemonRepo, sessions, workspace, floorHitsSeen } = await setupRealDaemonEnv();
  const atRoot = { cwd: daemonRepo, timeoutMs: 20_000 };
  expect((await workspace.fetchMain(atRoot)).code).toBe(0);
  const created = await sessions.create({
    role: "dev",
    agent: "fake",
    title: "[CYC-600] Dev",
    cwd: daemonRepo,
    worktree: { base: "origin/main", name: "auto/cyc-600" },
  });

  // File over WORKTREE_READ_TEXT_MAX_BYTES (512 KiB) must throw instead of silently returning truncated rules.
  await writeFile(join(created.cwd, "huge.md"), "a".repeat(512 * 1024 + 1024));
  await expect(workspace.readText?.(created.cwd, "huge.md")).rejects.toThrow(/截断|truncated/);

  // onFloorHit receives (hits, branch, headSha).
  const seenFloor: { hits: string[]; branch: string; headSha: string }[] = [];
  const wsWithSha = daemonWorkspace({
    client: sessions.worktreeClient,
    exec: runCommand,
    env: process.env,
    repoRoot: daemonRepo,
    baseBranch: "main",
    baseRef: "origin/main",
    stateDir: join(baseDir, "loop-state"),
    delivery: {
      repo: await initDeliveryRepo(
        join(baseDir, "loop-state"),
        join(baseDir, "upstream.git"),
        runCommand,
        process.env,
      ),
    },
    onFloorHit: (hits, branch, headSha) => seenFloor.push({ hits, branch, headSha }),
  });
  await mkdir(join(created.cwd, "cloud", "loop", "src", "guard"), { recursive: true });
  await writeFile(
    join(created.cwd, "cloud", "loop", "src", "guard", "x.ts"),
    "export const a=1;\n",
  );
  await wsWithSha.checkpoint({ cwd: created.cwd, timeoutMs: 15_000 }, "touch guard");
  const head = await wsWithSha.head({ cwd: created.cwd, timeoutMs: 15_000 });
  expect(head.ok).toBe(true);
  expect((await wsWithSha.push({ cwd: created.cwd, timeoutMs: 20_000 }, "auto/cyc-600")).code).toBe(
    0,
  );
  expect(floorHitsSeen).toEqual([]);
  expect(seenFloor).toEqual([
    {
      hits: ["cloud/loop/src/guard/x.ts"],
      branch: "auto/cyc-600",
      headSha: head.ok ? head.sha : "",
    },
  ]);
}, 30_000);

test("runCleanup in daemon mode cleans up a Done run whose localBranch has a legacy non-worktree prefix", async () => {
  const { daemonRepo, sessions, workspace, stateDir } = await setupRealDaemonEnv();
  const atRoot = { cwd: daemonRepo, timeoutMs: 20_000 };
  expect((await workspace.fetchMain(atRoot)).code).toBe(0);
  const created = await sessions.create({
    role: "dev",
    agent: "fake",
    title: "[CYC-601] Dev",
    cwd: daemonRepo,
    worktree: { base: "origin/main", name: "auto/cyc-601" },
  });

  const clock = new Date("2026-11-30T10:00:00.000Z");
  const store = openLoopStore(stateDir, () => clock, false);
  const tracker = new FakeTracker([
    issue({
      id: 601,
      number: 601,
      key: "CYC-601",
      title: "Legacy branch run",
      description: readyDescription,
      columnId: 24, // Done
      labelIds: [11],
      typeId: 20,
    }),
  ]);
  await store.save(
    RunRecordSchema.parse({
      key: "CYC-601",
      kind: "dev",
      issueId: 601,
      issueNumber: 601,
      title: "Legacy branch run",
      phase: "done",
      round: 1,
      worktree: created.cwd,
      // Legacy local-mode branch name without `worktree-` prefix!
      localBranch: "auto/cyc-601",
      remoteBranch: "auto/cyc-601",
      devSessionId: null,
      qaSessionId: null,
      replacedSessions: [],
      blockedReason: null,
      resumeFrom: null,
      findings: null,
      startedAt: "2026-11-30T09:00:00.000Z",
      updatedAt: "2026-11-30T09:30:00.000Z",
      dev: { prUrl: "https://github.com/o/r/pull/601" },
    }),
  );

  const forge = {
    prFor: async () => ({ ok: false as const, error: "none" }),
    createPr: async () => ({ ok: true as const, url: "https://github.com/o/r/pull/601" }),
    editPr: async () => ({ ok: true as const }),
    prState: async () => ({ ok: true as const, state: "MERGED" as const }),
    prMergeStatus: async () => ({ ok: true as const, status: "merged" as const }),
    ciStatus: async () => ({
      ok: true as const,
      status: {
        state: "passed" as const,
        headSha: "a".repeat(40),
        checks: [],
        failed: [],
        pending: [],
      },
    }),
    failedLogs: async () => "",
    rerunFailed: async () => ({ ok: true as const, runIds: [] }),
    comment: async () => ({ ok: true as const }),
    autoMerge: async () => ({ ok: true as const }),
    autoMergeOn: async () => ({ ok: true as const, enabled: true }),
    changedPaths: async () => ({ ok: true as const, paths: [] }),
    openPrs: async () => ({ ok: true as const, prs: [] }),
    authorPermission: async () => ({ ok: true as const, permission: "write" }),
    mergeAt: async () => ({ ok: true as const }),
    prHead: async () => ({
      ok: true as const,
      sha: "a".repeat(40),
      state: "MERGED" as const,
      isDraft: false,
      baseBranch: "main",
    }),
    cancelPipeline: async () => ({ ok: true as const }),
  };

  const pipeline = new Pipeline({
    config: config({
      repoRoot: daemonRepo,
      stateDir,
      workspaceMode: "daemon",
    }),
    tracker,
    sessions,
    exec: runCommand,
    forge,
    workspace,
    store,
    clock: { now: () => clock },
    log: () => {},
    env: {},
  });

  await pipeline.step();
  const after = await store.load("CYC-601");
  expect(after?.cleanedAt).not.toBeNull();
  expect(after?.cleanupNote).toBeNull();
  expect(existsSync(created.cwd)).toBe(false);
}, 30_000);

test("DaemonWorkspace.verify reports transport disconnects as retryable network_wait instead of failing criteria", async () => {
  const stateDir = join(baseDir, "verify-disconnect-state");
  const clock = new Date("2026-11-30T11:00:00.000Z");
  const store = openLoopStore(stateDir, () => clock, false);
  const tracker = new FakeTracker([
    issue({
      id: 602,
      number: 602,
      key: "CYC-602",
      title: "Verify disconnect handling",
      description: readyDescription,
      columnId: 22,
      labelIds: [11],
      typeId: 20,
    }),
  ]);
  const daemonWt = "/nonexistent/daemon-repo/.agents/worktree/auto/cyc-602";

  // 1. DaemonWorkspace.verify marks DaemonUnavailableError and DaemonStopped as disconnected,
  // while JSON-RPC errors and non-transport errors stay normal non-disconnected failures.
  const disconnectWs = daemonWorkspace({
    client: {
      capabilities: { worktreeExec: true },
      worktreeVerify: async () => {
        throw new DaemonUnavailableError("connection closed");
      },
      worktreeGit: async () => {
        throw new Error("unused");
      },
      worktreeContext: async () => {
        throw new Error("unused");
      },
    },
    exec: runCommand,
    env: {},
    repoRoot: "/nonexistent/daemon-repo",
    stateDir,
  });
  const disconnected = await disconnectWs.verify?.({ cwd: daemonWt, timeoutMs: 5_000 }, "CYC-602", [
    "bun",
    "run",
    "check",
  ]);
  expect(disconnected?.disconnected).toBe(true);

  const rpcErrWs = daemonWorkspace({
    client: {
      capabilities: { worktreeExec: true },
      worktreeVerify: async () => {
        throw Object.assign(new Error("command not allowed"), { code: -32602 });
      },
      worktreeGit: async () => {
        throw new Error("unused");
      },
      worktreeContext: async () => {
        throw new Error("unused");
      },
    },
    exec: runCommand,
    env: {},
    repoRoot: "/nonexistent/daemon-repo",
    stateDir,
  });
  const rpcFailed = await rpcErrWs.verify?.({ cwd: daemonWt, timeoutMs: 5_000 }, "CYC-602", [
    "bun",
    "run",
    "check",
  ]);
  expect(rpcFailed?.disconnected).toBeUndefined();

  // 2. Inside Pipeline verify phase, persistent daemon disconnect yields retryable `network_wait`
  // rather than marking the criterion failed with "connection closed" or burning a dev fix round.
  const sessions = new FakeSessions(
    {
      dev: [done("<progress>done: edited\nnext: nothing</progress>")],
      qa: [],
    },
    daemonWt,
  );
  let verifyAttempts = 0;
  const ws: Workspace = {
    fetchMain: async () => ({ code: 0, output: "", timedOut: false }),
    push: async () => ({ code: 0, output: "", timedOut: false }),
    fetchPrBranch: async () => ({ code: 0, output: "", timedOut: false }),
    head: async () => ({ ok: true, sha: "c".repeat(40) }),
    diff: async () => "diff --git a/cloud/loop/test/a.test.ts b/cloud/loop/test/a.test.ts\n",
    changedFiles: async () => ["cloud/loop/test/a.test.ts"],
    log: async () => "ccccccc edit\n",
    commitSubjects: async () => "edit\n",
    snapshot: async () => "clean",
    status: async () => ({ ok: true, porcelain: "" }),
    checkpoint: async () => {},
    mergeInProgress: async () => false,
    mergeMain: async () => ({ ok: true }),
    abortMerge: async () => ({ ok: true }),
    resetHard: async () => ({ ok: true }),
    isAncestor: async () => true,
    unmergedFiles: async () => [],
    theirCommits: async () => [],
    conflictMarkers: async () => ({ kind: "clean" }),
    stage: async () => {},
    commitMerge: async () => ({ ok: true }),
    conflictProbe: async () => [],
    install: async () => ({ ok: true }),
    nodeModulesDirs: async () => ({ ok: true, dirs: [] }),
    releaseNodeModules: async () => ({ ok: true }),
    freeKb: async () => 1000,
    remove: async () => "removed",
    configClean: async () => ({ ok: true }),
    verify: async () => {
      verifyAttempts += 1;
      return { code: 1, output: "connection closed", timedOut: false, disconnected: true };
    },
  };
  const pipeline = new Pipeline({
    config: config({
      repoRoot: "/nonexistent/daemon-repo",
      stateDir,
      workspaceMode: "daemon",
      maxInterruptRetries: 1,
    }),
    tracker,
    sessions,
    exec: async () => {
      throw new Error("unexpected local exec");
    },
    workspace: ws,
    store,
    clock: { now: () => clock },
    sleep: async () => {},
    log: () => {},
    env: {},
  });

  const step = await pipeline.step();
  expect(step).toMatchObject({ status: "network_wait", key: "CYC-602" });
  expect(verifyAttempts).toBe(2); // initial + 1 interrupt retry
  const run = await store.load("CYC-602");
  expect(run?.phase).toBe("verify");
  expect(run?.round).toBe(0);
  const criteria = await store.loadCriteria("CYC-602");
  expect(criteria.items.every((c) => c.status === "pending")).toBe(true);
});

test("PlanFlow in daemon mode over real DaemonWorkspace and daemon shapes an item with bun test ./ without invalid_path", async () => {
  const { daemonRepo, sessions: realSessions, workspace } = await setupRealDaemonEnv();
  const stateDir = join(baseDir, "plan-real-dot-slash-state");
  const clock = new Date("2026-11-30T05:00:00.000Z");
  const store = openLoopStore(stateDir, () => clock, false);

  // Create a real detached worktree on the daemon and add SKILL.md inside it.
  expect((await workspace.fetchMain({ cwd: daemonRepo, timeoutMs: 15_000 })).code).toBe(0);
  const wtSession = await realSessions.create({
    role: "triage",
    agent: "fake",
    title: "Plan detached",
    cwd: daemonRepo,
    worktree: { base: "origin/main", name: "plan-real-dot-slash", detach: true },
  });
  await mkdir(join(wtSession.cwd, ".claude", "skills", "cycle-workflow"), { recursive: true });
  await writeFile(
    join(wtSession.cwd, ".claude", "skills", "cycle-workflow", "SKILL.md"),
    "## 标题\n标题规则\n\n## 正文\n正文规则\n\n## 拆分一张工单\n拆分规则\n",
  );
  const bodiesDir = await workspace.stageContext?.("plan-2026-11-30T05-00-00-000Z", {
    "CYC-109.md": "Make something clear",
  });

  const tracker = new FakeTracker([
    issue({
      id: 109,
      number: 109,
      key: "CYC-109",
      title: "Needs root bun test shaping",
      description: "Make something clear",
      columnId: 21,
      labelIds: [],
      typeId: 20,
    }),
  ]);

  await store.savePlan({
    id: "2026-11-30T05-00-00-000Z",
    startedAt: clock.toISOString(),
    updatedAt: clock.toISOString(),
    phase: "shaping",
    worktree: wtSession.cwd,
    bodiesDir: bodiesDir ?? null,
    triageSessionId: wtSession.sessionId,
    candidates: ["CYC-109"],
    triage: {
      categories: { "CYC-109": "能做" },
      priorities: { "CYC-109": "medium" },
      order: ["CYC-109"],
      reasons: { "CYC-109": "ready" },
      questions: {},
    },
    queue: [
      {
        key: "CYC-109",
        issueId: 109,
        number: 109,
        hash: "",
        state: "waiting",
        round: 0,
        shapeSessionId: null,
        qaSessionId: null,
        stoppedReason: null,
        originalCommented: false,
        rewritten: false,
        before: null,
        created: [],
        pendingCreate: null,
        linked: false,
        notesCommented: false,
        labelled: false,
        findings: null,
        output: null,
        linkedCount: 0,
        questions: null,
        askCommented: false,
        askLabelled: false,
        stopCommented: false,
      },
    ],
    triageRound: 0,
    triageFindings: null,
    triageDone: {},
    stoppedReason: null,
    endedAt: null,
  });
  await store.savePlanIndex({
    open: "2026-11-30T05-00-00-000Z",
    lastCheckedAt: null,
    lastEndedAt: null,
    snapshot: null,
    leftovers: [],
  });

  const sessions = new FakeSessions(
    {
      dev: [],
      qa: [],
      shape: [
        done(
          `<title>Clear shaped title</title>\n<description>Opening sentence explaining what and why.\n\n${readyDescription.replace("bun test cloud/loop/test/a.test.ts", "bun test ./")}</description>\n<notes>Shaped clearly.</notes>`,
        ),
      ],
      shape_qa: [done(PASS)],
    },
    wtSession.cwd,
  );

  const pipeline = new Pipeline({
    config: config({
      repoRoot: daemonRepo,
      stateDir,
      workspaceMode: "daemon",
      planning: {
        labels: { pending: 40, awaitingAnswer: 41, skip: 42, fullProcess: null },
        backlogColumn: 21,
        epicTypeId: 17,
        templates: { feature: "## 验收标准\n", bug: "## 现象\n" },
        maxPending: 5,
        intervalMinutes: 30,
        maxSplit: 4,
      },
    }),
    tracker,
    sessions,
    exec: async () => {
      throw new Error("unexpected local exec");
    },
    workspace,
    store,
    clock: { now: () => clock },
    log: () => {},
    env: {},
    planInIntake: true,
  });

  const step = await pipeline.step();
  expect(step).toMatchObject({ status: "planned", shaped: 1, stopped: 0 });
}, 30_000);

test("DaemonWorkspace diff/changedFiles/log/commitSubjects throw Blocked for missing base ref", async () => {
  const { daemonRepo, sessions, workspace } = await setupRealDaemonEnv();
  expect((await workspace.fetchMain({ cwd: daemonRepo, timeoutMs: 15_000 })).code).toBe(0);
  const created = await sessions.create({
    role: "dev",
    agent: "fake",
    title: "[CYC-610] Missing base",
    cwd: daemonRepo,
    worktree: { base: "origin/main", name: "auto/cyc-610" },
  });
  const atWt = { cwd: created.cwd, timeoutMs: 15_000 };
  await expect(workspace.diff(atWt, "origin/does-not-exist")).rejects.toBeInstanceOf(Blocked);
  await expect(workspace.changedFiles(atWt, "origin/does-not-exist")).rejects.toBeInstanceOf(
    Blocked,
  );
  await expect(workspace.log(atWt, "origin/does-not-exist")).rejects.toBeInstanceOf(Blocked);
  await expect(workspace.commitSubjects(atWt, "origin/does-not-exist")).rejects.toBeInstanceOf(
    Blocked,
  );
}, 30_000);

test("PlanFlow in daemon mode trims oversized bodies and stops cleanly on too_large", async () => {
  const stateDir = join(baseDir, "plan-stage-bound-state");
  const clock = new Date("2026-11-30T06:00:00.000Z");
  const store = openLoopStore(stateDir, () => clock, false);
  const hugeBody = "x".repeat(Math.floor(WORKTREE_CONTEXT_MAX_BYTES * 0.6));
  const tracker = new FakeTracker([
    issue({
      id: 201,
      number: 201,
      key: "CYC-201",
      title: "Huge body 1",
      description: hugeBody,
      columnId: 21,
      labelIds: [],
      typeId: 20,
    }),
    issue({
      id: 202,
      number: 202,
      key: "CYC-202",
      title: "Huge body 2",
      description: hugeBody,
      columnId: 21,
      labelIds: [],
      typeId: 20,
    }),
  ]);

  let stagedBytes = 0;
  const makeWs = (stageContext: NonNullable<Workspace["stageContext"]>): Workspace => ({
    fetchMain: async () => ({ code: 0, output: "", timedOut: false }),
    push: async () => ({ code: 0, output: "", timedOut: false }),
    fetchPrBranch: async () => ({ code: 0, output: "", timedOut: false }),
    head: async () => ({ ok: true, sha: "a".repeat(40) }),
    diff: async () => "",
    changedFiles: async () => [],
    log: async () => "",
    commitSubjects: async () => "",
    snapshot: async () => "clean",
    status: async () => ({ ok: true, porcelain: "" }),
    checkpoint: async () => {},
    mergeInProgress: async () => false,
    mergeMain: async () => ({ ok: true }),
    abortMerge: async () => ({ ok: true }),
    resetHard: async () => ({ ok: true }),
    isAncestor: async () => true,
    unmergedFiles: async () => [],
    theirCommits: async () => [],
    conflictMarkers: async () => ({ kind: "clean" }),
    stage: async () => {},
    commitMerge: async () => ({ ok: true }),
    conflictProbe: async () => [],
    install: async () => ({ ok: true }),
    nodeModulesDirs: async () => ({ ok: true, dirs: [] }),
    releaseNodeModules: async () => ({ ok: true }),
    freeKb: async () => 1000,
    remove: async () => "removed",
    configClean: async () => ({ ok: true }),
    readText: async () => "## 标题\n规则1\n\n## 正文\n规则2\n\n## 拆分一张工单\n规则3\n",
    stageContext,
    cleanContext: async () => {},
  });

  // 1. Trims bodies so total UTF-8 size stays <= WORKTREE_CONTEXT_MAX_BYTES.
  const triageReply = [
    "<triage>",
    '{"key":"CYC-201","category":"不适合","priority":"low","reason":"too big"}',
    '{"key":"CYC-202","category":"不适合","priority":"low","reason":"too big"}',
    "</triage>",
    "<order></order>",
  ].join("\n");
  const pipeline1 = new Pipeline({
    config: config({
      repoRoot: "/nonexistent/daemon-repo",
      stateDir,
      workspaceMode: "daemon",
      planning: {
        labels: { pending: 40, awaitingAnswer: 41, skip: 42, fullProcess: null },
        backlogColumn: 21,
        epicTypeId: 17,
        templates: { feature: "## 验收标准\n", bug: "## 现象\n" },
        maxPending: 5,
        intervalMinutes: 30,
        maxSplit: 4,
      },
    }),
    tracker,
    sessions: new FakeSessions(
      { dev: [], qa: [], triage: [done(triageReply)] },
      "/nonexistent/daemon-repo/.agents/worktree/plan-1",
    ),
    exec: async () => {
      throw new Error("unexpected local exec");
    },
    workspace: makeWs(async (_scope, files) => {
      stagedBytes = Object.values(files).reduce((sum, v) => sum + Buffer.byteLength(v, "utf8"), 0);
      return "/daemon-data/executor-context/plan-1";
    }),
    store,
    clock: { now: () => clock },
    log: () => {},
    env: {},
    planInIntake: true,
  });
  const step1 = await pipeline1.step();
  expect(step1).toMatchObject({ status: "planned" });
  expect(stagedBytes).toBeGreaterThan(0);
  expect(stagedBytes).toBeLessThanOrEqual(WORKTREE_CONTEXT_MAX_BYTES);

  // 2. If daemon still rejects with too_large, PlanFlow stops the round cleanly instead of crashing.
  const stateDir2 = join(baseDir, "plan-too-large-state");
  const store2 = openLoopStore(stateDir2, () => clock, false);
  const pipeline2 = new Pipeline({
    config: config({
      repoRoot: "/nonexistent/daemon-repo",
      stateDir: stateDir2,
      workspaceMode: "daemon",
      planning: {
        labels: { pending: 40, awaitingAnswer: 41, skip: 42, fullProcess: null },
        backlogColumn: 21,
        epicTypeId: 17,
        templates: { feature: "## 验收标准\n", bug: "## 现象\n" },
        maxPending: 5,
        intervalMinutes: 30,
        maxSplit: 4,
      },
    }),
    tracker,
    sessions: new FakeSessions(
      { dev: [], qa: [], triage: [] },
      "/nonexistent/daemon-repo/.agents/worktree/plan-2",
    ),
    exec: async () => {
      throw new Error("unexpected local exec");
    },
    workspace: makeWs(async () => {
      throw Object.assign(new Error("Staged context files exceed size limit"), {
        code: -32602,
        data: { reason: "too_large" },
      });
    }),
    store: store2,
    clock: { now: () => clock },
    log: () => {},
    env: {},
    planInIntake: true,
  });
  const step2 = await pipeline2.step();
  expect(step2).toMatchObject({ status: "plan_stopped" });
  if (step2.status === "plan_stopped") {
    expect(step2.reason).toContain("上下文");
  }
});
