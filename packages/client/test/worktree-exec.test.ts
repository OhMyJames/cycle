import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent as acpAgent, methods } from "@agentclientprotocol/sdk/experimental/v2";
import { listenUnix } from "@cycle/daemon";
import {
  CYCLE_PROTOCOL_VERSION,
  META,
  type WorktreeContextParams,
  type WorktreeGitParams,
  type WorktreeVerifyParams,
  worktreeContext,
  worktreeGit,
  worktreeVerify,
} from "@cycle/protocol";
import { CycleClient, connectUnix } from "../src/index.ts";

let dir: string;
let cleanup: (() => void | Promise<void>)[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cv1-wtexec-"));
});
afterEach(async () => {
  for (const clean of cleanup.reverse()) await clean();
  cleanup = [];
  await rm(dir, { recursive: true, force: true });
});

const fakeWorktreeDaemon = async (options: { worktreeExec: boolean; returnMeta?: boolean }) => {
  const received: { method: string; params: unknown }[] = [];
  const app = acpAgent({ name: "fake-worktree-exec" });
  app.onRequest(methods.agent.initialize, async () => ({
    protocolVersion: 2,
    info: { name: "cycle", version: "dev" },
    capabilities: { session: {} },
    _meta: {
      [META.protocolVersion]: CYCLE_PROTOCOL_VERSION,
      [META.capabilities]: {
        agents: ["fake"],
        replay: ["start", "seq"],
        sessionOps: [],
        worktrees: true,
        ...(options.worktreeExec ? { worktreeExec: true } : {}),
      },
    },
  }));
  app.onRequest(methods.agent.session.new, async ({ params }) => {
    received.push({ method: "session/new", params });
    const req = (params._meta as Record<string, unknown> | undefined)?.[META.worktree] as
      | { name?: string; detach?: boolean }
      | undefined;
    const name = req?.name ?? "wt-1234";
    const meta =
      options.returnMeta !== false && req !== undefined
        ? {
            [META.worktree]: {
              path: `/repo/.agents/worktree/${name}`,
              ...(req.detach ? {} : { branch: `worktree-${name}` }),
            },
          }
        : undefined;
    return { sessionId: `sess-${name}`, ...(meta !== undefined ? { _meta: meta } : {}) } as never;
  });
  app.onRequest(worktreeVerify.name as `_${string}`, worktreeVerify.params, async ({ params }) => {
    received.push({ method: worktreeVerify.name, params });
    return { code: 0, output: "all green\n", timedOut: false };
  });
  app.onRequest(worktreeGit.name as `_${string}`, worktreeGit.params, async ({ params }) => {
    received.push({ method: worktreeGit.name, params });
    const p = params as WorktreeGitParams;
    if (p.op === "head") return { op: "head", ok: true, sha: "a".repeat(40) };
    if (p.op === "export_bundle") {
      return {
        op: "export_bundle",
        headSha: "b".repeat(40),
        bundleBase64: "AAAA",
        changedFiles: ["a.ts"],
        commitSubjects: "feat: test\n",
      };
    }
    if (p.op === "has_commit") return { op: "has_commit", exists: false, refSha: null };
    return { op: "snapshot", snapshot: `${"a".repeat(40)}\n` };
  });
  app.onRequest(
    worktreeContext.name as `_${string}`,
    worktreeContext.params,
    async ({ params }) => {
      received.push({ method: worktreeContext.name, params });
      const p = params as WorktreeContextParams;
      if (p.op === "stage") return { op: "stage", dir: `/data/executor-context/${p.scope}` };
      if (p.op === "read_text") return { op: "read_text", content: "# Skill", truncated: false };
      if (p.op === "check_paths")
        return { op: "check_paths", exists: { [p.paths[0] ?? ""]: true } };
      return { op: "clean", removed: true };
    },
  );

  const socket = join(dir, `wt-${options.worktreeExec ? "new" : "old"}.sock`);
  const server = await listenUnix({
    path: socket,
    onConnection: ({ stream }) => {
      app.connect(stream);
    },
  });
  return { socket, received, close: () => server.close() };
};

test("createSession returns worktree metadata for branch and detached worktrees and keeps newSession compatible", async () => {
  const daemon = await fakeWorktreeDaemon({ worktreeExec: true });
  const client = new CycleClient({ connect: () => connectUnix(daemon.socket) });
  cleanup.push(
    () => client.close(),
    () => daemon.close(),
  );
  await client.start();

  const branched = await client.createSession({
    cwd: "/repo",
    worktree: { base: "origin/main", name: "auto/cyc-594" },
  });
  expect(branched).toEqual({
    sessionId: "sess-auto/cyc-594",
    worktree: {
      path: "/repo/.agents/worktree/auto/cyc-594",
      branch: "worktree-auto/cyc-594",
    },
  });

  const detached = await client.createSession({
    cwd: "/repo",
    worktree: { base: "origin/main", name: "plan-1", detach: true },
  });
  expect(detached).toEqual({
    sessionId: "sess-plan-1",
    worktree: { path: "/repo/.agents/worktree/plan-1" },
  });

  const idOnly = await client.newSession({ cwd: "/repo", worktree: { name: "compat" } });
  expect(idOnly).toBe("sess-compat");
});

test("worktreeVerify, worktreeGit, and worktreeContext round-trip with typed results", async () => {
  const daemon = await fakeWorktreeDaemon({ worktreeExec: true });
  const client = new CycleClient({ connect: () => connectUnix(daemon.socket) });
  cleanup.push(
    () => client.close(),
    () => daemon.close(),
  );
  await client.start();

  const verifyParams: WorktreeVerifyParams = {
    cwd: "/repo/.agents/worktree/auto/cyc-594",
    runKey: "CYC-594",
    argv: ["bun", "test", "./packages/protocol/test"],
    timeoutMs: 30_000,
  };
  expect(await client.worktreeVerify(verifyParams)).toEqual({
    code: 0,
    output: "all green\n",
    timedOut: false,
  });

  const head = await client.worktreeGit({ op: "head", cwd: verifyParams.cwd });
  expect(head).toEqual({ op: "head", ok: true, sha: "a".repeat(40) });

  const exported = await client.worktreeGit({
    op: "export_bundle",
    cwd: verifyParams.cwd,
    baseRef: "origin/main",
  });
  expect(exported.headSha).toBe("b".repeat(40));
  expect(exported.changedFiles).toEqual(["a.ts"]);

  const staged = await client.worktreeContext({
    op: "stage",
    scope: "plan-1",
    files: { "CYC-1.md": "body" },
  });
  expect(staged.dir).toBe("/data/executor-context/plan-1");

  const read = await client.worktreeContext({
    op: "read_text",
    cwd: verifyParams.cwd,
    path: ".claude/skills/cycle-workflow/SKILL.md",
  });
  expect(read.content).toBe("# Skill");

  const checked = await client.worktreeContext({
    op: "check_paths",
    cwd: verifyParams.cwd,
    paths: ["./packages/protocol/test/protocol.test.ts"],
  });
  expect(checked.exists["./packages/protocol/test/protocol.test.ts"]).toBe(true);

  const cleaned = await client.worktreeContext({ op: "clean", scope: "plan-1" });
  expect(cleaned.removed).toBe(true);
});

test("older daemon without worktreeExec refuses worktree execution methods and detached worktree, while createSession stays compatible", async () => {
  const daemon = await fakeWorktreeDaemon({ worktreeExec: false, returnMeta: false });
  const client = new CycleClient({ connect: () => connectUnix(daemon.socket) });
  cleanup.push(
    () => client.close(),
    () => daemon.close(),
  );
  await client.start();

  // An older daemon omitting _meta["cycle/worktree"] still works for regular worktree sessions.
  const regular = await client.createSession({ cwd: "/repo", worktree: { name: "old-wt" } });
  expect(regular).toEqual({ sessionId: "sess-old-wt" });

  await expect(
    client.createSession({ cwd: "/repo", worktree: { name: "plan-1", detach: true } }),
  ).rejects.toThrow(/detached worktree/i);
  await expect(
    client.worktreeVerify({
      cwd: "/repo/.agents/worktree/x",
      runKey: "CYC-1",
      argv: ["bun", "run", "check"],
      timeoutMs: 1000,
    }),
  ).rejects.toThrow(/too old/i);
  await expect(client.worktreeGit({ op: "head", cwd: "/repo/.agents/worktree/x" })).rejects.toThrow(
    /too old/i,
  );
  await expect(client.worktreeContext({ op: "clean", scope: "plan-1" })).rejects.toThrow(
    /too old/i,
  );
});
