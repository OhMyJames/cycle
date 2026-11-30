import { expect, test } from "bun:test";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk/experimental/v2";
import { META, WorktreeResultSchema } from "@cycle/protocol";
import { Daemon } from "../src/index.ts";
import { connectClient } from "./client.ts";
import { fakeAgent } from "./fake-agent.ts";
import { daemonHarness, gitIn, tempDir } from "./support.ts";

let dir: string;
const open = daemonHarness<{ close(): unknown }>((made) => {
  dir = made;
});

const setupRepo = async () => {
  const { dir: raw, dispose } = await tempDir();
  open.push({ close: dispose });
  const repo = await realpath(raw);
  gitIn(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "a.txt"), "one\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "first");
  const firstSha = gitIn(repo, "rev-parse", "HEAD").trim();
  await writeFile(join(repo, "a.txt"), "two\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "second");
  const secondSha = gitIn(repo, "rev-parse", "HEAD").trim();
  return { repo, firstSha, secondSha };
};

test("initialize advertises worktreeExec capability", async () => {
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);
  const caps = (c.init._meta as Record<string, Record<string, unknown>>)[META.capabilities];
  expect(caps?.worktrees).toBe(true);
  expect(caps?.worktreeExec).toBe(true);
});

test("session/new returns _meta['cycle/worktree'] for created, reused, SHA-based, and detached worktrees", async () => {
  const { repo, firstSha } = await setupRepo();
  const fake = fakeAgent();
  const daemon = await Daemon.start({ dataDir: dir, agents: [fake.definition] });
  open.push(daemon);
  const c = await connectClient(daemon);

  // Regular session without worktree keeps old shape (no cycle/worktree meta).
  const plain = (await c.agent.request(methods.agent.session.new, { cwd: repo })) as {
    sessionId: string;
    _meta?: Record<string, unknown>;
  };
  expect(plain._meta?.[META.worktree]).toBeUndefined();

  // New branched worktree starting from an explicit commit SHA.
  const created = (await c.agent.request(methods.agent.session.new, {
    cwd: repo,
    _meta: {
      [META.worktree]: { base: firstSha, name: "auto/cyc-594" },
    },
  })) as { sessionId: string; _meta?: Record<string, unknown> };
  const expectedPath = join(repo, ".agents", "worktree", "auto", "cyc-594");
  const createdMeta = WorktreeResultSchema.parse(created._meta?.[META.worktree]);
  expect(createdMeta).toEqual({
    path: expectedPath,
    branch: "worktree-auto/cyc-594",
  });
  expect(gitIn(expectedPath, "rev-parse", "HEAD").trim()).toBe(firstSha);

  // Reusing the same worktree name returns the same path & branch.
  const reused = (await c.agent.request(methods.agent.session.new, {
    cwd: repo,
    _meta: {
      [META.worktree]: { name: "auto/cyc-594" },
    },
  })) as { sessionId: string; _meta?: Record<string, unknown> };
  expect(WorktreeResultSchema.parse(reused._meta?.[META.worktree])).toEqual({
    path: expectedPath,
    branch: "worktree-auto/cyc-594",
  });

  // Detached worktree omits branch and does not create a local branch.
  const detached = (await c.agent.request(methods.agent.session.new, {
    cwd: repo,
    _meta: {
      [META.worktree]: { base: firstSha, name: "plan-1", detach: true },
    },
  })) as { sessionId: string; _meta?: Record<string, unknown> };
  const detachedPath = join(repo, ".agents", "worktree", "plan-1");
  const detachedMeta = WorktreeResultSchema.parse(detached._meta?.[META.worktree]);
  expect(detachedMeta).toEqual({ path: detachedPath });
  expect(gitIn(detachedPath, "rev-parse", "HEAD").trim()).toBe(firstSha);
  expect(gitIn(repo, "branch", "--list", "worktree-plan-1").trim()).toBe("");

  // Deleting a detached worktree session cleans up cleanly.
  await c.agent.request(methods.agent.session.delete, { sessionId: detached.sessionId });
  expect(gitIn(repo, "worktree", "list", "--porcelain")).not.toContain(detachedPath);
});

test("session/new rejects invalid worktree base and option injection", async () => {
  const { repo } = await setupRepo();
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);

  await expect(
    c.agent.request(methods.agent.session.new, {
      cwd: repo,
      _meta: { [META.worktree]: { base: "--orphan", name: "bad-base", detach: true } },
    }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "invalid_base" } });
});
