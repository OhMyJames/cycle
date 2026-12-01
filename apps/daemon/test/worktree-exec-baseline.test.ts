// A5 on the daemon side (spec §10): a daemon whose executor allows no other program runs only `bun` for the Loop's
// verification, and its `install` is `bun install`. Written before per-executor programs landed; kept unchanged after.

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { worktreeGit, worktreeVerify } from "@cycle/protocol";
import { Daemon } from "../src/index.ts";
import { createWorktree } from "../src/worktree.ts";
import { connectClient } from "./client.ts";
import { fakeAgent } from "./fake-agent.ts";
import { daemonHarness, gitIn, tempDir } from "./support.ts";

let dir: string;
const open = daemonHarness<{ close(): unknown }>((made) => {
  dir = made;
});

const setup = async () => {
  const { dir: raw, dispose } = await tempDir();
  open.push({ close: dispose });
  const repo = await realpath(raw);
  gitIn(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "a.txt"), "hello\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "init");
  const wt = await createWorktree(repo, { name: "baseline-wt" });
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);
  const request = (method: string, params: unknown) =>
    c.agent.request(method as never, params as never) as Promise<Record<string, unknown>>;
  return { wt, request };
};

test("verify runs bun and refuses any other program", async () => {
  const { wt, request } = await setup();
  const ran = await request(worktreeVerify.name, {
    cwd: wt.path,
    runKey: "A5-1",
    argv: ["bun", "--version"],
    timeoutMs: 15_000,
  });
  expect(ran.code).toBe(0);
  for (const program of ["uv", "python3", "pytest", "ruff"])
    await expect(
      request(worktreeVerify.name, {
        cwd: wt.path,
        runKey: "A5-1",
        argv: [program, "--version"],
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: -32602, data: { reason: "command_not_allowed" } });
});

test("install is bun install", async () => {
  const { wt, request } = await setup();
  // A local package as the one dependency: installing it needs no network, and leaves bun's marks.
  await mkdir(join(wt.path, "dep"));
  await writeFile(
    join(wt.path, "dep", "package.json"),
    JSON.stringify({ name: "dep", version: "1.0.0" }),
  );
  await writeFile(
    join(wt.path, "package.json"),
    JSON.stringify({ name: "a5", version: "0.0.0", dependencies: { dep: "file:./dep" } }),
  );
  expect(
    await request(worktreeGit.name, {
      op: "install",
      cwd: wt.path,
      runKey: "A5-2",
      timeoutMs: 60_000,
    }),
  ).toEqual({ op: "install", ok: true });
  // bun install writes its lockfile and links the dependency: what ran was bun's install.
  expect(existsSync(join(wt.path, "bun.lock"))).toBe(true);
  expect(existsSync(join(wt.path, "node_modules", "dep", "package.json"))).toBe(true);
});
