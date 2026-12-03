import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  client as acpClient,
  type ClientContext,
  methods,
} from "@agentclientprotocol/sdk/experimental/v2";
import { META, worktreeGit, worktreeVerify } from "@cycle/protocol";
import { ConfigSchema } from "../src/config.ts";
import { Daemon } from "../src/index.ts";
import { createWorktree } from "../src/worktree.ts";
import { connectClient } from "./client.ts";
import { fakeAgent } from "./fake-agent.ts";
import { daemonHarness, gitIn, tempDir } from "./support.ts";

let dir: string;
const open = daemonHarness<{ close(): unknown }>((made) => {
  dir = made;
});

const savedPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = savedPath;
});

const fakeUv = async (): Promise<void> => {
  const { dir: bin, dispose } = await tempDir();
  open.push({ close: dispose });
  const path = join(bin, "uv");
  await writeFile(path, '#!/bin/sh\necho "uv $* cache=$UV_CACHE_DIR"\n');
  await chmod(path, 0o755);
  process.env.PATH = `${bin}:${savedPath ?? ""}`;
};

const setup = async (verifyPrograms?: string[], env?: Record<string, string>) => {
  const { dir: raw, dispose } = await tempDir();
  open.push({ close: dispose });
  const repo = await realpath(raw);
  gitIn(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "a.txt"), "hello\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "init");
  const wt = await createWorktree(repo, { name: "py-wt" });
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  let agent: ClientContext | undefined;
  const app = acpClient({ name: "test-executor" }).onConnect((connection) => {
    agent = connection.agent;
  });
  open.push(
    daemon.acceptExecutorApp(
      app,
      { "acme/py": repo },
      verifyPrograms === undefined ? undefined : { verifyPrograms, ...(env ? { env } : {}) },
    ),
  );
  if (agent === undefined) throw new Error("executor client did not connect");
  const init = (await agent.request(methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: "test-executor", version: "0.0.0" },
    capabilities: {},
    _meta: { [META.protocolVersion]: "0.1" },
  })) as { _meta?: Record<string, Record<string, unknown>> };
  const exec = agent;
  const request = (method: string, params: unknown) =>
    exec.request(method as never, params as never) as Promise<Record<string, unknown>>;
  return { daemon, wt, request, init };
};

test("an executor allowing uv runs it for verify and for install, with a shared uv cache", async () => {
  await fakeUv();
  const { wt, request } = await setup(["uv"]);
  const verified = await request(worktreeVerify.name, {
    cwd: wt.path,
    runKey: "HUB-1",
    argv: ["uv", "run", "pytest", "tests"],
    timeoutMs: 15_000,
  });
  const cache = join(dir, "executor-cache", "uv");
  expect(verified.code).toBe(0);
  expect(String(verified.output).trim()).toBe(`uv run pytest tests cache=${cache}`);
  expect(
    await request(worktreeGit.name, {
      op: "install",
      cwd: wt.path,
      runKey: "HUB-1",
      argv: ["uv", "sync", "--frozen"],
    }),
  ).toEqual({ op: "install", ok: true });
});

test("only the owner's programs are added: anything else is still refused, for verify and for install", async () => {
  await fakeUv();
  const { wt, request } = await setup(["uv"]);
  for (const argv of [
    ["curl", "x"],
    ["sh", "-c", "id"],
    ["/usr/bin/uv", "x"],
    ["python3", "-c", "1"],
  ])
    await expect(
      request(worktreeVerify.name, { cwd: wt.path, runKey: "HUB-2", argv, timeoutMs: 5_000 }),
    ).rejects.toMatchObject({ code: -32602, data: { reason: "command_not_allowed" } });
  await expect(
    request(worktreeGit.name, { op: "install", cwd: wt.path, argv: ["curl", "x"] }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "command_not_allowed" } });
});

test("an executor that allows nothing more refuses uv, and its install without argv is bun install", async () => {
  await fakeUv();
  const { wt, request } = await setup();
  await expect(
    request(worktreeVerify.name, {
      cwd: wt.path,
      runKey: "HUB-3",
      argv: ["uv", "run", "pytest"],
      timeoutMs: 5_000,
    }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "command_not_allowed" } });
  await expect(
    request(worktreeGit.name, { op: "install", cwd: wt.path, argv: ["uv", "sync"] }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "command_not_allowed" } });
  await mkdir(join(wt.path, "dep"));
  await writeFile(
    join(wt.path, "dep", "package.json"),
    JSON.stringify({ name: "dep", version: "1.0.0" }),
  );
  await writeFile(
    join(wt.path, "package.json"),
    JSON.stringify({ name: "p", version: "0.0.0", dependencies: { dep: "file:./dep" } }),
  );
  expect(
    await request(worktreeGit.name, { op: "install", cwd: wt.path, timeoutMs: 60_000 }),
  ).toEqual({
    op: "install",
    ok: true,
  });
});

test("the desktop's own connection never takes an executor's programs", async () => {
  await fakeUv();
  const { daemon, wt } = await setup(["uv"]);
  const c = await connectClient(daemon);
  await expect(
    c.agent.request(
      worktreeVerify.name as never,
      {
        cwd: wt.path,
        runKey: "HUB-4",
        argv: ["uv", "--version"],
        timeoutMs: 5_000,
      } as never,
    ),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "command_not_allowed" } });
});

test("both connections say install takes an argv (worktreeExecPrograms)", async () => {
  const { daemon, init } = await setup(["uv"]);
  expect(init._meta?.[META.capabilities]?.worktreeExecPrograms).toBe(true);
  const c = await connectClient(daemon);
  const meta = (c.init as { _meta?: Record<string, Record<string, unknown>> })._meta;
  expect(meta?.[META.capabilities]?.worktreeExecPrograms).toBe(true);
});

test("executor.verifyPrograms takes bare program names, and none that runs whatever it is given", () => {
  const parse = (verifyPrograms: unknown) =>
    ConfigSchema.safeParse({ executor: { gatewayUrl: "https://g.example", verifyPrograms } })
      .success;
  expect(parse(["uv"])).toBe(true);
  expect(parse(["uv", "ruff"])).toBe(true);
  for (const bad of [
    ["/usr/bin/uv"],
    ["bash"],
    ["sh"],
    ["env"],
    ["sudo"],
    ["xargs"],
    ["python"],
    ["python3"],
    [""],
    ["uv run"],
  ])
    expect([bad, parse(bad)]).toEqual([bad, false]);
});

const fakeEnvPrinter = async (): Promise<void> => {
  const { dir: bin, dispose } = await tempDir();
  open.push({ close: dispose });
  const path = join(bin, "uv");
  await writeFile(path, '#!/bin/sh\nenv | grep -E "^(UV_|PIP_|PYTHONDONTWRITEBYTECODE)" | sort\n');
  await chmod(path, 0o755);
  process.env.PATH = `${bin}:${savedPath ?? ""}`;
};

test("the owner's env reaches programs besides bun, under the daemon's own variables", async () => {
  await fakeEnvPrinter();
  const env = {
    PYTHONDONTWRITEBYTECODE: "1",
    UV_INDEX_URL: "https://mirror.example/simple/",
    UV_CACHE_DIR: "/somewhere/else",
  };
  const { daemon, wt, request } = await setup(["uv"], env);
  const ran = await request(worktreeVerify.name, {
    cwd: wt.path,
    runKey: "HUB-5",
    argv: ["uv"],
    timeoutMs: 15_000,
  });
  expect(String(ran.output).trim().split("\n")).toEqual([
    "PYTHONDONTWRITEBYTECODE=1",
    `UV_CACHE_DIR=${join(dir, "executor-cache", "uv")}`,
    "UV_INDEX_URL=https://mirror.example/simple/",
  ]);
  const bun = await request(worktreeVerify.name, {
    cwd: wt.path,
    runKey: "HUB-5",
    argv: ["bun", "-e", "console.log(process.env.UV_INDEX_URL ?? 'none')"],
    timeoutMs: 15_000,
  });
  expect(String(bun.output).trim()).toBe("none");
  const c = await connectClient(daemon);
  await expect(
    c.agent.request(
      worktreeVerify.name as never,
      { cwd: wt.path, runKey: "HUB-5", argv: ["uv"], timeoutMs: 5_000 } as never,
    ),
  ).rejects.toMatchObject({ data: { reason: "command_not_allowed" } });
});

test("executor.env takes variable names without NUL in values", () => {
  const parse = (env: unknown) =>
    ConfigSchema.safeParse({ executor: { gatewayUrl: "https://g.example", env } }).success;
  expect(parse({ UV_INDEX_URL: "https://m/simple", PYTHONDONTWRITEBYTECODE: "1" })).toBe(true);
  for (const bad of [{ "A-B": "1" }, { "1A": "x" }, { A: "x\u0000" }])
    expect([bad, parse(bad)]).toEqual([bad, false]);
});

test("every program the owner allows gets the shared uv cache, for the uv it calls inside; bun does not", async () => {
  const { dir: bin, dispose } = await tempDir();
  open.push({ close: dispose });
  await writeFile(join(bin, "hubgate"), '#!/bin/sh\necho "cache=$UV_CACHE_DIR"\n');
  await chmod(join(bin, "hubgate"), 0o755);
  process.env.PATH = `${bin}:${savedPath ?? ""}`;
  const { wt, request } = await setup(["hubgate"]);
  const ran = await request(worktreeVerify.name, {
    cwd: wt.path,
    runKey: "HUB-7",
    argv: ["hubgate"],
    timeoutMs: 15_000,
  });
  expect(String(ran.output).trim()).toBe(`cache=${join(dir, "executor-cache", "uv")}`);
  const bun = await request(worktreeVerify.name, {
    cwd: wt.path,
    runKey: "HUB-7",
    argv: ["bun", "-e", "console.log(process.env.UV_CACHE_DIR ?? 'none')"],
    timeoutMs: 15_000,
  });
  expect(String(bun.output).trim()).toBe("none");
});

const repoScript = async (wtPath: string, rel: string, body: string) => {
  await mkdir(join(wtPath, rel, ".."), { recursive: true });
  await writeFile(join(wtPath, rel), `#!/bin/sh\n${body}\n`);
  await chmod(join(wtPath, rel), 0o755);
};

test("an owner may allow a program by its path in the worktree, for verify and install", async () => {
  const { wt, request } = await setup([".claude/verify-fast.sh", "scripts/new-worktree.sh"]);
  await repoScript(wt.path, ".claude/verify-fast.sh", 'echo "gate $*"');
  await repoScript(wt.path, "scripts/new-worktree.sh", "echo installed > installed.txt");
  const ran = await request(worktreeVerify.name, {
    cwd: wt.path,
    runKey: "HUB-8",
    argv: [".claude/verify-fast.sh", "-q"],
    timeoutMs: 15_000,
  });
  expect([ran.code, String(ran.output).trim()]).toEqual([0, "gate -q"]);
  expect(
    await request(worktreeGit.name, {
      op: "install",
      cwd: wt.path,
      argv: ["scripts/new-worktree.sh", "--here"],
    }),
  ).toEqual({ op: "install", ok: true });
  expect(await Bun.file(join(wt.path, "installed.txt")).text()).toBe("installed\n");
});

test("a path not listed, or one that leads out of the worktree, is refused", async () => {
  const { dir: outside, dispose } = await tempDir();
  open.push({ close: dispose });
  await writeFile(join(outside, "evil.sh"), "#!/bin/sh\necho evil\n");
  await chmod(join(outside, "evil.sh"), 0o755);
  const { wt, request } = await setup(["scripts/ok.sh", "scripts/link.sh"]);
  await repoScript(wt.path, "scripts/other.sh", "echo other");
  await symlink(join(outside, "evil.sh"), join(wt.path, "scripts", "link.sh"));
  for (const argv of [
    ["scripts/other.sh"],
    ["scripts/link.sh"],
    ["./scripts/ok.sh"],
    ["scripts/ok.sh"],
  ])
    await expect(
      request(worktreeVerify.name, { cwd: wt.path, runKey: "HUB-9", argv, timeoutMs: 5_000 }),
    ).rejects.toMatchObject({ code: -32602, data: { reason: "command_not_allowed" } });
});

test("executor.verifyPrograms takes paths inside the worktree, never ones that leave it", () => {
  const parse = (verifyPrograms: unknown) =>
    ConfigSchema.safeParse({ executor: { gatewayUrl: "https://g.example", verifyPrograms } })
      .success;
  expect(
    parse([".venv/bin/pytest", ".claude/verify-fast.sh", "scripts/new-worktree.sh", "uv"]),
  ).toBe(true);
  for (const bad of [
    ["/usr/bin/uv"],
    ["../x.sh"],
    ["a/../b.sh"],
    ["./x.sh"],
    ["~/x"],
    ["tools/bash"],
    ["a//b"],
    ["a/"],
  ])
    expect([bad, parse(bad)]).toEqual([bad, false]);
});

test("a listed path runs as the file it resolves to inside the worktree", async () => {
  const { wt, request } = await setup(["scripts/link.sh"]);
  await repoScript(wt.path, "scripts/real.sh", 'echo "$0"');
  await symlink(join(wt.path, "scripts", "real.sh"), join(wt.path, "scripts", "link.sh"));
  const ran = await request(worktreeVerify.name, {
    cwd: wt.path,
    runKey: "HUB-10",
    argv: ["scripts/link.sh"],
    timeoutMs: 15_000,
  });
  expect([ran.code, String(ran.output).trim()]).toEqual([
    0,
    join(await realpath(wt.path), "scripts", "real.sh"),
  ]);
});
