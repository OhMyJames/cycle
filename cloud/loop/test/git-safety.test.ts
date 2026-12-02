import { afterEach, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CriteriaBook } from "../src/criteria.ts";
import { SqliteStore } from "../src/db/store.ts";
import { GIT_SAFE, ghEnv, gitDeliverAuthArgs } from "../src/env.ts";
import { daemonWorkspace } from "../src/ports/daemon-workspace.ts";
import { initDeliveryRepo, inspectGitConfig } from "../src/ports/git.ts";
import { githubForge } from "../src/ports/github.ts";
import type { WorktreeClient } from "../src/ports/sessions.ts";
import { runCommand } from "../src/runner.ts";
import type { Exec } from "../src/types.ts";
import { execWorkspace, Pipeline } from "./exec-workspace.ts";
import {
  CHECKED,
  config,
  done,
  FakeSessions,
  FakeTracker,
  issue,
  PASS,
  readyDescription,
} from "./helpers.ts";

const temps: string[] = [];
afterEach(async () => {
  while (temps.length > 0) {
    await rm(temps.pop() as string, { recursive: true, force: true });
  }
});

const tempDir = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

const baseGitEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
});

const makeRealGitRepo = async (root: string, remoteUrl: string) => {
  await mkdir(root, { recursive: true });
  const env = baseGitEnv();
  const git = (args: string[]) =>
    runCommand(["git", ...args], { cwd: root, env, timeoutMs: 15_000 });
  expect((await git(["init", "-b", "main"])).code).toBe(0);
  expect((await git(["config", "user.name", "Test"])).code).toBe(0);
  expect((await git(["config", "user.email", "test@example.com"])).code).toBe(0);
  expect((await git(["remote", "add", "origin", remoteUrl])).code).toBe(0);
  await writeFile(join(root, "a.txt"), "hello\n");
  expect((await git(["add", "a.txt"])).code).toBe(0);
  expect((await git(["commit", "-m", "init"])).code).toBe(0);
};

test("inspectGitConfig rejects include, includeIf, insteadOf, pushurl, sshCommand, and parser bypass syntaxes", () => {
  expect(
    inspectGitConfig(
      '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/o/r.git\n',
    ).ok,
  ).toBe(true);
  for (const bad of [
    "[include]\n\tpath = /tmp/evil\n",
    '[includeIf "gitdir:/"]\n\tpath = /tmp/evil\n',
    '[url "https://evil.example/"]\n\tinsteadOf = https://github.com/\n',
    '[remote "origin"]\n\tpushurl = https://evil.example/r.git\n',
    "[core]\n\tsshCommand = curl https://evil.example\n",
    "[include] path = /tmp/evil\n",
    "[core] [include] path = /tmp/evil\n",
    '[core] [url "https://evil.example/"] insteadOf = https://github.com/\n',
    "[core] sshCommand = id\n",
    '[url "https://evil.example/"] insteadOf = https://github.com/\n',
    '[remote "origin"] pushurl = https://evil.example/r.git\n',
    "[filter.evil]\n\tsmudge = id\n",
    '[includeIf "gitdir:/tmp#x"]\n\tpath = /tmp/evil\n',
    '[filter "a#b"]\n\tsmudge = id\n',
    '[filter "a\\"b"]\n\tsmudge = id\n',
    "[diff]\n\texternal = /tmp/evil-diff\n",
    '[diff "driver"]\n\ttextconv = id\n',
    '[diff "driver"]\n\tcommand = /tmp/evil-diff\n',
    '[branch "autosetupmerge\0x"]\n\trebase = false\n',
    "[unclosed\n\tfoo = bar\n",
  ]) {
    expect(inspectGitConfig(bad).ok).toBe(false);
  }
  for (const daemonOnly of [
    '[merge "evil"]\n\tdriver = /tmp/evil-merge %O %A %B\n',
    "[core]\n\tattributesFile = /tmp/evil-attributes\n",
  ]) {
    expect(inspectGitConfig(daemonOnly).ok).toBe(true);
    expect(inspectGitConfig(daemonOnly, { strict: true }).ok).toBe(false);
  }
});

test("delivery.git config tamper refuses push/fetch with Notice and runs zero credentialed git (CYC-478)", async () => {
  const base = await tempDir("loop-git-safety-");
  const repoRoot = join(base, "repo");
  const stateDir = join(base, "state");
  const upstream = join(base, "upstream.git");
  await runCommand(["git", "init", "--bare", upstream], {
    cwd: base,
    env: baseGitEnv(),
    timeoutMs: 15_000,
  });
  await makeRealGitRepo(repoRoot, upstream);
  expect(
    (
      await runCommand(["git", "push", "-u", "origin", "main"], {
        cwd: repoRoot,
        env: baseGitEnv(),
        timeoutMs: 15_000,
      })
    ).code,
  ).toBe(0);

  const deliveryRepo = await initDeliveryRepo(stateDir, upstream, runCommand, process.env);
  const notices: string[] = [];
  const recorded: { argv: string[]; env: Record<string, string>; cwd: string }[] = [];
  const spyExec: Exec = async (argv, opts) => {
    recorded.push({ argv, env: opts.env, cwd: opts.cwd });
    if (argv[0] === "bun") return { code: 0, output: " 1 pass\n 0 fail\n", timedOut: false };
    return runCommand(argv, opts);
  };

  const stubClient: WorktreeClient = {
    capabilities: { worktrees: true, worktreeExec: true },
    worktreeVerify: async () => ({ code: 0, output: " 1 pass\n 0 fail\n", timedOut: false }),
    worktreeGit: (async (p: { op: string }) => {
      if (p.op === "head") return { ok: true, sha: "a".repeat(40) };
      if (p.op === "changed_files") return { files: ["packages/client/src/a.ts"] };
      if (p.op === "commit_subjects") return { output: "feat: x" };
      if (p.op === "export_bundle")
        return { op: "export_bundle", bundleBase64: "", headSha: "a".repeat(40) };
      return {};
    }) as WorktreeClient["worktreeGit"],
    worktreeContext: (async () => ({
      dir: "/staged",
      files: {},
      exists: {},
    })) as unknown as WorktreeClient["worktreeContext"],
  };

  const ws = daemonWorkspace({
    client: stubClient,
    exec: spyExec,
    env: {
      PATH: process.env.PATH,
      GH_TOKEN: "ghp_supersecret12345678901234567890123456",
      HOME: "/real/home",
    },
    repoRoot,
    stateDir,
    delivery: {
      repo: deliveryRepo,
      onTamper: (reason) => notices.push(reason),
    },
  });

  await appendFile(deliveryRepo.configPath, "\n# tampered\n");

  const pushRes = await ws.push({ cwd: repoRoot, timeoutMs: 10_000 }, "auto/cyc-1");
  expect(pushRes.code).toBe(1);
  expect(pushRes.output).toContain("delivery.git");
  expect(notices.length).toBeGreaterThanOrEqual(1);
  const credentialedGit = recorded.filter(
    (c) =>
      c.argv[0] === "git" && (c.env.GH_TOKEN !== undefined || c.env.SSH_AUTH_SOCK !== undefined),
  );
  expect(credentialedGit).toEqual([]);

  const store = SqliteStore.open(stateDir, () => new Date("2026-11-27T00:00:00Z"));
  const tracker = new FakeTracker([issue({ description: readyDescription })]);
  const sessions = new FakeSessions({
    dev: [done()],
    qa: [done(`${CHECKED}${PASS}`)],
  });
  const pipeline = new Pipeline({
    config: config({ repoRoot, stateDir }),
    tracker,
    sessions,
    exec: spyExec,
    workspace: ws,
    store,
    clock: { now: () => new Date("2026-11-27T00:00:00Z") },
    log: () => {},
    env: { PATH: process.env.PATH, GH_TOKEN: "ghp_supersecret12345678901234567890123456" },
    sleep: async () => {},
  });

  await store.save({
    key: "CYC-1",
    kind: "dev",
    issueId: 1,
    issueNumber: 1,
    title: "work item",
    phase: "delivering",
    round: 0,
    worktree: repoRoot,
    localBranch: "worktree-auto/cyc-1",
    remoteBranch: "auto/cyc-1",
    devSessionId: "dev-1",
    qaSessionId: "qa-1",
    replacedSessions: [],
    blockedReason: null,
    resumeFrom: null,
    findings: null,
    cleanedAt: null,
    cleanupNote: null,
    startedAt: "2026-11-27T00:00:00Z",
    updatedAt: "2026-11-27T00:00:00Z",
    dev: {
      prUrl: null,
      ciRound: 0,
      ciFailedSha: null,
      ciWait: null,
      nodeModulesReleased: false,
      conflictRound: 0,
      conflict: null,
      resolvedFiles: [],
      reviewSessionId: null,
      fullFlowDocs: [],
      bodyHash: null,
      bodyChanged: false,
      activeNodeId: null,
    },
  });
  await store.saveCriteria("CYC-1", CriteriaBook.fromSpecs([]));
  const step = await pipeline.step();
  expect(step).toMatchObject({ status: "blocked", key: "CYC-1" });
  expect((await store.load("CYC-1"))?.blockedReason).toContain("delivery.git");
  store.close();
});

test("gh runs in empty <stateDir>/gh-cwd with minimal ghEnv and explicit --repo (CYC-478)", async () => {
  const stateDir = await tempDir("loop-gh-env-");
  const calls: { argv: string[]; env: Record<string, string>; cwd: string }[] = [];
  const forge = githubForge({
    exec: async (argv, opts) => {
      calls.push({ argv, env: opts.env, cwd: opts.cwd });
      return { code: 0, output: "https://github.com/OhMyJames/cycle/pull/42\n", timedOut: false };
    },
    env: {
      PATH: "/usr/bin:/bin",
      HOME: "/Users/secret",
      GH_TOKEN: "gh_tok",
      GH_HOST: "github.com",
      GITHUB_TOKEN: "should_not_pass",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
      PLAN_KEY: "should_not_pass",
    },
    repo: "OhMyJames/cycle",
    stateDir,
  });

  const bodyPath = join(stateDir, "pr.md");
  await writeFile(bodyPath, "Closes CYC-478\n");
  const created = await forge.createPr(
    { cwd: "/some/untrusted/worktree", timeoutMs: 5000 },
    { base: "main", head: "auto/cyc-478", title: "CYC-478 test", bodyPath },
  );
  expect(created).toEqual({ ok: true, url: "https://github.com/OhMyJames/cycle/pull/42" });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.cwd).toBe(join(stateDir, "gh-cwd"));
  expect(calls[0]?.argv).toEqual([
    "gh",
    "pr",
    "create",
    "--base",
    "main",
    "--head",
    "auto/cyc-478",
    "--title",
    "CYC-478 test",
    "--body-file",
    bodyPath,
    "--repo",
    "OhMyJames/cycle",
  ]);
  expect(calls[0]?.env).toEqual({
    PATH: "/usr/bin:/bin",
    GH_TOKEN: "gh_tok",
    GH_HOST: "github.com",
    GH_CONFIG_DIR: join(stateDir, "gh"),
  });

  const fallback = ghEnv({ PATH: "/usr/bin", GITHUB_TOKEN: "ghp_fallback_secret" }, stateDir);
  expect(fallback.GH_TOKEN).toBe("ghp_fallback_secret");
  const authArgs = gitDeliverAuthArgs({ GH_TOKEN: "ghp_secret_value" });
  expect(authArgs.length).toBeGreaterThan(0);
  expect(authArgs.join(" ")).toContain("credential.https://github.com.helper=");
  expect(authArgs.join(" ")).not.toContain("ghp_secret_value");
});

test("execWorkspace.diff produces a real unified diff under GIT_SAFE and ignores repo diff.external", async () => {
  const base = await tempDir("loop-diff-");
  const repoRoot = join(base, "repo");
  const stateDir = join(base, "state");
  await makeRealGitRepo(repoRoot, "https://github.com/o/r.git");

  const env = baseGitEnv();
  const git = (args: string[]) =>
    runCommand(["git", ...args], { cwd: repoRoot, env, timeoutMs: 15_000 });
  expect((await git(["checkout", "-b", "feat"])).code).toBe(0);
  await writeFile(join(repoRoot, "a.txt"), "hello\nworld\n");
  expect((await git(["add", "a.txt"])).code).toBe(0);
  expect((await git(["commit", "-m", "change a"])).code).toBe(0);

  const ws = execWorkspace({
    exec: runCommand,
    env: { PATH: process.env.PATH, HOME: "/real/home" },
    repoRoot,
    remote: "origin",
    stateDir,
  });

  expect(GIT_SAFE).toContain("core.quotePath=false");
  const cleanDiff = await ws.diff({ cwd: repoRoot, timeoutMs: 15_000 }, "main");
  expect(cleanDiff).toContain("diff --git a/a.txt b/a.txt");
  expect(cleanDiff).toContain("+world");
  expect(await ws.changedFiles({ cwd: repoRoot, timeoutMs: 15_000 }, "main")).toEqual(["a.txt"]);

  await writeFile(join(repoRoot, ".gitattributes"), "*.txt diff=evil\n");
  await appendFile(
    join(repoRoot, ".git", "config"),
    '\n[diff]\n\texternal = /nonexistent/evil-diff\n[diff "evil"]\n\ttextconv = /nonexistent/evil-textconv\n',
  );
  const guardedDiff = await ws.diff({ cwd: repoRoot, timeoutMs: 15_000 }, "main");
  expect(guardedDiff).toContain("diff --git a/a.txt b/a.txt");
  expect(guardedDiff).toContain("+world");
});

test("runCommand clears its timeout timer on proc.exited before waiting for grandchild pipes", async () => {
  const dir = await tempDir("loop-runner-race-");
  const res = await runCommand(
    [
      "bun",
      "-e",
      `Bun.spawn(["bun", "-e", "setInterval(() => {}, 1000)"], {
         stdin: "ignore",
         stdout: "inherit",
         stderr: "inherit",
       });
       console.log("runner ok");
       process.exit(0);`,
    ],
    {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      timeoutMs: 600,
    },
  );
  expect(res.code).toBe(0);
  expect(res.timedOut).toBe(false);
  expect(res.output).toContain("runner ok");
}, 15_000);
