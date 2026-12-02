// An executor's own programs for the Loop (docs/protocol.md §19, §20; Loop DECISIONS D21.1): `executor.verifyPrograms`
// adds programs to `bun` on the executor channel only; `install` may carry the Project's own command. The machine's
// owner decides which programs, in its own config; nothing a client sends can widen it.

import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, realpath, writeFile } from "node:fs/promises";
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

/** A stand-in `uv` on PATH: prints its arguments and the cache it was given, so the test sees what ran and how. */
const fakeUv = async (): Promise<void> => {
  const { dir: bin, dispose } = await tempDir();
  open.push({ close: dispose });
  const path = join(bin, "uv");
  await writeFile(path, '#!/bin/sh\necho "uv $* cache=$UV_CACHE_DIR"\n');
  await chmod(path, 0o755);
  process.env.PATH = `${bin}:${savedPath ?? ""}`;
};

const setup = async (verifyPrograms?: string[]) => {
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
      verifyPrograms === undefined ? undefined : { verifyPrograms },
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

/** A stand-in program that prints the environment variables the Loop may set, one per line. */
const fakeEnvPrinter = async (): Promise<void> => {
  const { dir: bin, dispose } = await tempDir();
  open.push({ close: dispose });
  const path = join(bin, "uv");
  await writeFile(path, '#!/bin/sh\nenv | grep -E "^(UV_|PIP_|PYTHONDONTWRITEBYTECODE)" | sort\n');
  await chmod(path, 0o755);
  process.env.PATH = `${bin}:${savedPath ?? ""}`;
};

test("a Project's env reaches verify and install; the daemon's uv cache stays the daemon's", async () => {
  await fakeEnvPrinter();
  const { wt, request } = await setup(["uv"]);
  const env = {
    PYTHONDONTWRITEBYTECODE: "1",
    UV_INDEX_URL: "https://mirror.example/simple/",
    UV_CACHE_DIR: "/somewhere/else",
  };
  const ran = await request(worktreeVerify.name, {
    cwd: wt.path,
    runKey: "HUB-5",
    argv: ["uv"],
    timeoutMs: 15_000,
    env,
  });
  expect(String(ran.output).trim().split("\n")).toEqual([
    "PYTHONDONTWRITEBYTECODE=1",
    `UV_CACHE_DIR=${join(dir, "executor-cache", "uv")}`,
    "UV_INDEX_URL=https://mirror.example/simple/",
  ]);
  expect(
    await request(worktreeGit.name, { op: "install", cwd: wt.path, argv: ["uv"], env }),
  ).toEqual({ op: "install", ok: true });
});

test("env outside the list is refused by the daemon itself, not only by the schema", async () => {
  const { wt } = await setup(["uv"]);
  const { runWorktreeVerify } = await import("../src/worktree-exec.ts");
  await expect(
    runWorktreeVerify(
      dir,
      {
        cwd: wt.path,
        runKey: "HUB-6",
        argv: ["uv"],
        timeoutMs: 5_000,
        env: { HOME: "/x" },
      } as never,
      { programs: ["uv"] },
    ),
  ).rejects.toMatchObject({ data: { reason: "env_not_allowed" } });
});

test("every program the owner allows gets the shared uv cache, for the uv it calls inside (Hub E2); bun does not", async () => {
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
