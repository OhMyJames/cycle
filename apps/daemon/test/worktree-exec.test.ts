import { expect, test } from "bun:test";
import { realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CycleErrorCode,
  type WorktreeVerifyParams,
  type WorktreeVerifyResult,
  worktreeVerify,
} from "@cycle/protocol";
import { Daemon } from "../src/index.ts";
import { createWorktree } from "../src/worktree.ts";
import { runWorktreeVerify, WorktreeExecTracker } from "../src/worktree-exec.ts";
import { connectClient } from "./client.ts";
import { fakeAgent } from "./fake-agent.ts";
import { daemonHarness, gitIn, tempDir } from "./support.ts";

let dir: string;
const open = daemonHarness<{ close(): unknown }>((made) => {
  dir = made;
});

const setupWorktree = async () => {
  const { dir: raw, dispose } = await tempDir();
  open.push({ close: dispose });
  const repo = await realpath(raw);
  gitIn(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "a.txt"), "hello\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "init");
  const wt = await createWorktree(repo, { name: "exec-wt" });
  return { repo, wt };
};

const verifyCall = (
  c: Awaited<ReturnType<typeof connectClient>>,
  params: WorktreeVerifyParams,
): Promise<WorktreeVerifyResult> =>
  c.agent.request(worktreeVerify.name as never, params as never) as Promise<WorktreeVerifyResult>;

test("_cycle/worktree/verify runs in isolated HOME with shared caches and strips daemon credentials", async () => {
  const { wt } = await setupWorktree();
  const prevGh = process.env.GH_TOKEN;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  const prevSecret = process.env.CYCLE_TEST_SECRET_TOKEN;
  process.env.GH_TOKEN = "ghp_0123456789abcdef0123456789abcdef0123";
  process.env.ANTHROPIC_API_KEY = "sk-ant-secretvalue1234567890";
  process.env.CYCLE_TEST_SECRET_TOKEN = "super-secret-value";
  try {
    const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
    open.push(daemon);
    const c = await connectClient(daemon);

    const res = await verifyCall(c, {
      cwd: wt.path,
      runKey: "CYC-594",
      argv: [
        "bun",
        "-e",
        [
          "console.log(JSON.stringify({",
          "  home: process.env.HOME,",
          "  bunCache: process.env.BUN_INSTALL_CACHE_DIR,",
          "  playwright: process.env.PLAYWRIGHT_BROWSERS_PATH,",
          "  electron: process.env.ELECTRON_CACHE,",
          "  ci: process.env.CI,",
          "  gh: process.env.GH_TOKEN ?? null,",
          "  anthropic: process.env.ANTHROPIC_API_KEY ?? null,",
          "  secret: process.env.CYCLE_TEST_SECRET_TOKEN ?? null,",
          "}));",
        ].join("\n"),
      ],
      timeoutMs: 15_000,
    });
    expect(res.code).toBe(0);
    expect(res.timedOut).toBe(false);
    const env = JSON.parse(res.output.trim()) as Record<string, string | null>;
    const realDataDir = await realpath(dir);
    expect(await realpath(env.home ?? "")).toBe(join(realDataDir, "executor-home", "CYC-594"));
    expect(await realpath(env.bunCache ?? "")).toBe(join(realDataDir, "executor-cache", "bun"));
    expect(await realpath(env.playwright ?? "")).toBe(
      join(realDataDir, "executor-cache", "ms-playwright"),
    );
    expect(await realpath(env.electron ?? "")).toBe(
      join(realDataDir, "executor-cache", "electron"),
    );
    expect(env.ci).toBe("1");
    expect(env.gh).toBeNull();
    expect(env.anthropic).toBeNull();
    expect(env.secret).toBeNull();
    expect((await stat(join(dir, "executor-home", "CYC-594"))).mode & 0o777).toBe(0o700);
  } finally {
    if (prevGh === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prevGh;
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
    if (prevSecret === undefined) delete process.env.CYCLE_TEST_SECRET_TOKEN;
    else process.env.CYCLE_TEST_SECRET_TOKEN = prevSecret;
  }
});

test("_cycle/worktree/verify redacts credentials in output and terminates timed-out process groups", async () => {
  const { wt } = await setupWorktree();
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);

  // Redacts credential-shaped tokens printed by the command.
  const leaked = await verifyCall(c, {
    cwd: wt.path,
    runKey: "CYC-594-redact",
    argv: [
      "bun",
      "-e",
      'console.log("token=ghp_0123456789abcdef0123456789abcdef0123"); process.exit(2);',
    ],
    timeoutMs: 10_000,
  });
  expect(leaked.code).toBe(2);
  expect(leaked.timedOut).toBe(false);
  expect(leaked.output).not.toContain("ghp_0123456789abcdef0123456789abcdef0123");
  expect(leaked.output).toContain("[redacted]");

  // Kills process group (including child process) on timeout.
  const pidFile = join(wt.path, "grandchild.pid");
  const timed = await verifyCall(c, {
    cwd: wt.path,
    runKey: "CYC-594-timeout",
    argv: [
      "bun",
      "-e",
      `import { writeFileSync } from "node:fs";
       const child = Bun.spawn(["bun", "-e", "setInterval(() => {}, 1000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
       writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
       await new Promise(() => {});`,
    ],
    timeoutMs: 1_500,
  });
  expect(timed.timedOut).toBe(true);
  expect(timed.code).not.toBe(0);
  // Give the OS a moment to reap the killed grandchild.
  await Bun.sleep(150);
  const pidText = await Bun.file(pidFile).text();
  const pid = Number(pidText.trim());
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch {
    alive = false;
  }
  expect(alive).toBe(false);
});

test("_cycle/worktree/verify rejects non-allowlisted commands, main checkout, and unmanaged paths", async () => {
  const { repo, wt } = await setupWorktree();
  const { dir: outside, dispose: disposeOutside } = await tempDir();
  open.push({ close: disposeOutside });
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);

  // Disallowed executables.
  for (const argv of [
    ["sh", "-c", "echo hi"],
    ["/bin/sh", "-c", "id"],
    ["node", "-e", "console.log(1)"],
    ["git", "status"],
  ] as [string, ...string[]][]) {
    await expect(
      verifyCall(c, { cwd: wt.path, runKey: "CYC-1", argv, timeoutMs: 5_000 }),
    ).rejects.toMatchObject({ code: -32602, data: { reason: "command_not_allowed" } });
  }

  // Main checkout is rejected (not a worktree).
  await expect(
    verifyCall(c, { cwd: repo, runKey: "CYC-1", argv: ["bun", "--version"], timeoutMs: 5_000 }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "not_a_worktree" } });

  // Non-git directory is rejected.
  await expect(
    verifyCall(c, { cwd: outside, runKey: "CYC-1", argv: ["bun", "--version"], timeoutMs: 5_000 }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "not_a_worktree" } });

  // Unmanaged worktree created outside .agents/worktree is rejected.
  const unmanaged = join(outside, "stray-wt");
  gitIn(repo, "worktree", "add", "-b", "stray-branch", unmanaged, "main");
  await expect(
    verifyCall(c, {
      cwd: unmanaged,
      runKey: "CYC-1",
      argv: ["bun", "--version"],
      timeoutMs: 5_000,
    }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "not_a_worktree" } });

  // Symlink pointing at main checkout is rejected.
  const linkToMain = join(repo, ".agents", "worktree", "escape-link");
  await symlink(repo, linkToMain);
  await expect(
    verifyCall(c, {
      cwd: linkToMain,
      runKey: "CYC-1",
      argv: ["bun", "--version"],
      timeoutMs: 5_000,
    }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "not_a_worktree" } });
});

test("_cycle/worktree/verify keeps partial output and reaps grandchild when grandchild holds pipes open after exit", async () => {
  const { wt } = await setupWorktree();
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);

  const pidFile = join(wt.path, "lingering-grandchild.pid");
  const res = await verifyCall(c, {
    cwd: wt.path,
    runKey: "CYC-594-partial",
    argv: [
      "bun",
      "-e",
      `const child = Bun.spawn(["bun", "-e", "setInterval(() => {}, 1000)"], {
         stdin: "ignore",
         stdout: "inherit",
         stderr: "inherit",
       });
       await Bun.write(${JSON.stringify(pidFile)}, String(child.pid));
       console.log("partial stdout failure detail");
       console.error("partial stderr failure detail");
       process.exit(1);`,
    ],
    timeoutMs: 10_000,
  });
  expect(res.code).toBe(1);
  expect(res.timedOut).toBe(false);
  expect(res.output).toContain("partial stdout failure detail");
  expect(res.output).toContain("partial stderr failure detail");

  await Bun.sleep(150);
  const pidText = await Bun.file(pidFile).text();
  const pid = Number(pidText.trim());
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch {
    alive = false;
  }
  expect(alive).toBe(false);
}, 15_000);

test("_cycle/worktree/verify does not report timedOut when command exits cleanly before deadline while grandchild holds stdout open", async () => {
  const { wt } = await setupWorktree();
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);

  // Command exits 0 well before the 600 ms deadline, while its grandchild holds stdout open across the 2 s grace wait.
  // The timeout timer must be cleared on `proc.exited` so the grace wait cannot flip `timedOut` to true.
  const res = await verifyCall(c, {
    cwd: wt.path,
    runKey: "CYC-594-exit-race",
    argv: [
      "bun",
      "-e",
      `Bun.spawn(["bun", "-e", "setInterval(() => {}, 1000)"], {
         stdin: "ignore",
         stdout: "inherit",
         stderr: "inherit",
       });
       console.log("exiting cleanly");
       process.exit(0);`,
    ],
    timeoutMs: 600,
  });
  expect(res.code).toBe(0);
  expect(res.timedOut).toBe(false);
  expect(res.output).toContain("exiting cleanly");
}, 15_000);

test("active _cycle/worktree/verify is tracked in activity/update checks and killed on client disconnect and daemon close", async () => {
  const { wt } = await setupWorktree();
  let clock = 1_000_000;
  const daemon = await Daemon.start({
    dataDir: dir,
    agents: [fakeAgent().definition],
    now: () => clock,
  });
  open.push(daemon);
  const c1 = await connectClient(daemon);

  const pidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  // 1. While verify is running, daemon reports activity and refuses quietForUpdate/drainedForUpdate;
  // disconnecting the initiating client kills its process group (including grandchildren).
  const pidFile1 = join(wt.path, "disconnect-child.pid");
  const running1 = verifyCall(c1, {
    cwd: wt.path,
    runKey: "CYC-594-track-1",
    argv: [
      "bun",
      "-e",
      `import { writeFileSync } from "node:fs";
       const child = Bun.spawn(["bun", "-e", "setInterval(() => {}, 1000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
       writeFileSync(${JSON.stringify(pidFile1)}, String(child.pid));
       await new Promise(() => {});`,
    ],
    timeoutMs: 30_000,
  });

  const deadline1 = Date.now() + 5_000;
  while (!(await Bun.file(pidFile1).exists()) && Date.now() < deadline1) await Bun.sleep(20);
  const pid1 = Number((await Bun.file(pidFile1).text()).trim());
  expect(Number.isInteger(pid1) && pid1 > 0).toBe(true);
  expect(pidAlive(pid1)).toBe(true);

  expect(daemon.activity().length).toBeGreaterThan(0);
  expect(await daemon.quietForUpdate(15_000)).toBe(false);
  expect(await daemon.drainedForUpdate()).toBe(false);

  c1.close();
  await c1.closed;
  await running1.catch(() => undefined);

  const killDeadline1 = Date.now() + 5_000;
  while (pidAlive(pid1) && Date.now() < killDeadline1) await Bun.sleep(30);
  expect(pidAlive(pid1)).toBe(false);
  // The tracker entry is released once the aborted run settles, which can land just after the process is gone.
  const idleDeadline1 = Date.now() + 5_000;
  while (daemon.activity().length > 0 && Date.now() < idleDeadline1) await Bun.sleep(20);
  expect(daemon.activity()).toEqual([]);
  // Quiet window applies after worktree-exec settles; drainedForUpdate becomes true immediately.
  expect(await daemon.drainedForUpdate()).toBe(true);
  expect(await daemon.quietForUpdate(15_000)).toBe(false);
  clock += 16_000;
  expect(await daemon.quietForUpdate(15_000)).toBe(true);

  // 2. daemon.close() kills any still-running worktree-exec process group.
  const c2 = await connectClient(daemon);
  const pidFile2 = join(wt.path, "close-child.pid");
  const running2 = verifyCall(c2, {
    cwd: wt.path,
    runKey: "CYC-594-track-2",
    argv: [
      "bun",
      "-e",
      `import { writeFileSync } from "node:fs";
       const child = Bun.spawn(["bun", "-e", "setInterval(() => {}, 1000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
       writeFileSync(${JSON.stringify(pidFile2)}, String(child.pid));
       await new Promise(() => {});`,
    ],
    timeoutMs: 30_000,
  });

  const deadline2 = Date.now() + 5_000;
  while (!(await Bun.file(pidFile2).exists()) && Date.now() < deadline2) await Bun.sleep(20);
  const pid2 = Number((await Bun.file(pidFile2).text()).trim());
  expect(pidAlive(pid2)).toBe(true);

  await daemon.close();
  await running2.catch(() => undefined);
  const killDeadline2 = Date.now() + 5_000;
  while (pidAlive(pid2) && Date.now() < killDeadline2) await Bun.sleep(30);
  expect(pidAlive(pid2)).toBe(false);
}, 20_000);

test("runWorktreeVerify throws retryable DaemonStopped RpcError when aborted by tracker close or disconnect", async () => {
  const { wt } = await setupWorktree();

  const tracker1 = new WorktreeExecTracker();
  const started1 = join(wt.path, "abort-conn.started");
  const p1 = runWorktreeVerify(
    dir,
    {
      cwd: wt.path,
      runKey: "CYC-594-abort-1",
      argv: [
        "bun",
        "-e",
        `await Bun.write(${JSON.stringify(started1)}, "1"); await new Promise(() => {});`,
      ],
      timeoutMs: 30_000,
    },
    { tracker: tracker1, connectionId: "conn-1" },
  );
  const d1 = Date.now() + 5_000;
  while (!(await Bun.file(started1).exists()) && Date.now() < d1) await Bun.sleep(20);
  tracker1.abortConnection("conn-1");
  await expect(p1).rejects.toMatchObject({ code: CycleErrorCode.DaemonStopped });

  const tracker2 = new WorktreeExecTracker();
  const started2 = join(wt.path, "abort-close.started");
  const p2 = runWorktreeVerify(
    dir,
    {
      cwd: wt.path,
      runKey: "CYC-594-abort-2",
      argv: [
        "bun",
        "-e",
        `await Bun.write(${JSON.stringify(started2)}, "1"); await new Promise(() => {});`,
      ],
      timeoutMs: 30_000,
    },
    { tracker: tracker2, connectionId: "conn-2" },
  );
  const d2 = Date.now() + 5_000;
  while (!(await Bun.file(started2).exists()) && Date.now() < d2) await Bun.sleep(20);
  await tracker2.closeAll();
  await expect(p2).rejects.toMatchObject({ code: CycleErrorCode.DaemonStopped });
}, 15_000);
