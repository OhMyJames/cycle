import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutorRepoResolver } from "@cycle/daemon";
import type * as Proto from "@cycle/protocol";
import { runWorktreeGit } from "../../../apps/daemon/src/worktree-exec.ts";
import { NetworkWait } from "../src/engine/flow.ts";
import { daemonWorkspace } from "../src/ports/daemon-workspace.ts";
import { initDeliveryRepo } from "../src/ports/git.ts";
import { DaemonUnavailableError, type WorktreeClient } from "../src/ports/sessions.ts";
import { runCommand } from "../src/runner.ts";

let baseDir: string;

const gitEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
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

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "loop-sync-large-"));
});

afterEach(async () => {
  await rm(baseDir, { recursive: true, force: true });
});

type ImportedBundle = {
  size: number;
  refs: readonly { src: string; dst: string }[];
};

const setupLargeRepoEnv = async (opts: {
  bundleMaxBytes: number;
  onImportBundle?: (info: { callIndex: number; size: number }) => void | Promise<void>;
}) => {
  const upstream = join(baseDir, "upstream.git");
  const seed = join(baseDir, "seed");
  const stateDir = join(baseDir, "loop-state");
  const daemonData = join(baseDir, "daemon-data");
  await Promise.all([
    mkdir(seed, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
    mkdir(daemonData, { recursive: true }),
  ]);

  await runGit(baseDir, ["init", "--bare", "-b", "main", upstream]);
  await runGit(seed, ["init", "-b", "main"]);
  await runGit(seed, ["config", "user.name", "Seed"]);
  await runGit(seed, ["config", "user.email", "seed@example.com"]);
  await runGit(seed, ["remote", "add", "origin", upstream]);

  const deliveryRepo = await initDeliveryRepo(stateDir, upstream, runCommand, process.env);
  const resolver = new ExecutorRepoResolver({ dataDir: daemonData });
  const repoRoot = "@repo/acme/large-repo";
  const daemonRepoPath = join(daemonData, "executor-repos", "acme", "large-repo");

  const importedBundles: ImportedBundle[] = [];
  let importCallIndex = 0;

  const client: WorktreeClient = {
    capabilities: { worktreeExec: true },
    worktreeVerify: async () => {
      throw new Error("unused in sync-large-repo tests");
    },
    worktreeContext: async () => {
      throw new Error("unused in sync-large-repo tests");
    },
    worktreeGit: (async (params: Proto.WorktreeGitParams) => {
      if (params.op === "import_bundle" && params.bundleBase64 !== undefined) {
        importCallIndex += 1;
        const size = Buffer.from(params.bundleBase64, "base64").byteLength;
        await opts.onImportBundle?.({ callIndex: importCallIndex, size });
        importedBundles.push({ size, refs: params.refs });
      }
      const resolved =
        "repoRoot" in params
          ? { ...params, repoRoot: await resolver.resolveRepoRoot(params.repoRoot) }
          : params;
      return runWorktreeGit(daemonData, resolved, { maxBundleBytes: opts.bundleMaxBytes });
    }) as WorktreeClient["worktreeGit"],
  };

  const workspace = daemonWorkspace({
    client,
    exec: runCommand,
    env: process.env,
    repoRoot,
    baseBranch: "main",
    baseRef: "origin/main",
    stateDir,
    delivery: { repo: deliveryRepo },
    bundleMaxBytes: opts.bundleMaxBytes,
  });

  const commitBlob = async (name: string, bytes: number, msg: string) => {
    await writeFile(join(seed, name), randomBytes(bytes));
    await runGit(seed, ["add", name]);
    await runGit(seed, ["commit", "-m", msg]);
    return runGit(seed, ["rev-parse", "HEAD"]);
  };

  return {
    upstream,
    seed,
    stateDir,
    daemonData,
    deliveryRepo,
    repoRoot,
    daemonRepoPath,
    workspace,
    importedBundles,
    commitBlob,
  };
};

test("syncs oversized history to an empty daemon repo in multiple bounded batches", async () => {
  const limit = 12 * 1024;
  const { seed, deliveryRepo, repoRoot, daemonRepoPath, workspace, importedBundles, commitBlob } =
    await setupLargeRepoEnv({ bundleMaxBytes: limit });

  for (let i = 1; i <= 6; i += 1) {
    await commitBlob(`chunk-${i}.bin`, 4096, `commit ${i}`);
  }
  await runGit(seed, ["push", "-u", "origin", "main"]);
  const mainTip = await runGit(seed, ["rev-parse", "HEAD"]);
  const sourceCount = await runGit(seed, ["rev-list", "--count", "HEAD"]);

  expect(existsSync(daemonRepoPath)).toBe(false);

  const res = await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 });
  expect(res.code).toBe(0);

  expect(importedBundles.length).toBeGreaterThan(1);
  for (const batch of importedBundles) {
    expect(batch.size).toBeLessThanOrEqual(limit);
  }
  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/remotes/origin/main"])).toBe(mainTip);
  expect(await runGit(daemonRepoPath, ["rev-list", "--count", "refs/remotes/origin/main"])).toBe(
    sourceCount,
  );
  expect(await runGit(deliveryRepo.dir, ["for-each-ref", "refs/loop/sync-tmp"])).toBe("");

  // Subsequent incremental sync sends only the new commit in a single batch.
  const batchesAfterSeed = importedBundles.length;
  const nextSha = await commitBlob("incremental.bin", 1024, "incremental commit");
  await runGit(seed, ["push", "origin", "main"]);

  const incRes = await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 });
  expect(incRes.code).toBe(0);
  expect(importedBundles.length - batchesAfterSeed).toBe(1);
  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/remotes/origin/main"])).toBe(nextSha);
  expect(await runGit(daemonRepoPath, ["rev-list", "--count", "refs/remotes/origin/main"])).toBe(
    "7",
  );
}, 30_000);

test("resumes from daemon refSha after mid-sync disconnect with fewer batches and complete history", async () => {
  const limit = 12 * 1024;
  let disconnectOnce = true;
  const { seed, deliveryRepo, repoRoot, daemonRepoPath, workspace, importedBundles, commitBlob } =
    await setupLargeRepoEnv({
      bundleMaxBytes: limit,
      onImportBundle: ({ callIndex }) => {
        if (disconnectOnce && callIndex === 3) {
          disconnectOnce = false;
          throw new DaemonUnavailableError("injected mid-sync disconnect");
        }
      },
    });

  for (let i = 1; i <= 7; i += 1) {
    await commitBlob(`part-${i}.bin`, 4096, `part ${i}`);
  }
  await runGit(seed, ["push", "-u", "origin", "main"]);
  const mainTip = await runGit(seed, ["rev-parse", "HEAD"]);
  const sourceCount = await runGit(seed, ["rev-list", "--count", "HEAD"]);

  await expect(workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 })).rejects.toBeInstanceOf(
    NetworkWait,
  );

  const batchesBeforeDisconnect = importedBundles.length;
  expect(batchesBeforeDisconnect).toBe(2);
  const midSha = await runGit(daemonRepoPath, ["rev-parse", "refs/remotes/origin/main"]);
  const midCount = Number(
    await runGit(daemonRepoPath, ["rev-list", "--count", "refs/remotes/origin/main"]),
  );
  expect(midSha).not.toBe(mainTip);
  expect(midCount).toBeGreaterThan(0);
  expect(midCount).toBeLessThan(Number(sourceCount));
  expect(await runGit(deliveryRepo.dir, ["for-each-ref", "refs/loop/sync-tmp"])).toBe("");

  const resumed = await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 });
  expect(resumed.code).toBe(0);

  const resumedBatches = importedBundles.length - batchesBeforeDisconnect;
  expect(resumedBatches).toBeGreaterThan(0);
  expect(resumedBatches).toBeLessThan(importedBundles.length);
  for (const batch of importedBundles) {
    expect(batch.size).toBeLessThanOrEqual(limit);
  }
  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/remotes/origin/main"])).toBe(mainTip);
  expect(await runGit(daemonRepoPath, ["rev-list", "--count", "refs/remotes/origin/main"])).toBe(
    sourceCount,
  );
  expect(await runGit(deliveryRepo.dir, ["for-each-ref", "refs/loop/sync-tmp"])).toBe("");
}, 30_000);

test("imports a bundle under the limit in a single batch", async () => {
  const limit = 32 * 1024;
  const { seed, deliveryRepo, repoRoot, daemonRepoPath, workspace, importedBundles, commitBlob } =
    await setupLargeRepoEnv({ bundleMaxBytes: limit });

  for (let i = 1; i <= 3; i += 1) {
    await commitBlob(`small-${i}.bin`, 1024, `small ${i}`);
  }
  await runGit(seed, ["push", "-u", "origin", "main"]);
  const mainTip = await runGit(seed, ["rev-parse", "HEAD"]);

  const res = await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 });
  expect(res.code).toBe(0);
  expect(importedBundles).toHaveLength(1);
  expect(importedBundles[0]?.size).toBeLessThanOrEqual(limit);
  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/remotes/origin/main"])).toBe(mainTip);
  expect(await runGit(daemonRepoPath, ["rev-list", "--count", "refs/remotes/origin/main"])).toBe(
    "3",
  );
  expect(await runGit(deliveryRepo.dir, ["for-each-ref", "refs/loop/sync-tmp"])).toBe("");
}, 30_000);

test("stops with commit SHA and size when a single commit exceeds the limit, leaving daemon refs unchanged", async () => {
  const limit = 12 * 1024;
  const { seed, deliveryRepo, repoRoot, daemonRepoPath, workspace, commitBlob } =
    await setupLargeRepoEnv({ bundleMaxBytes: limit });

  await commitBlob("base-1.bin", 1024, "base 1");
  const baseTip = await commitBlob("base-2.bin", 1024, "base 2");
  await runGit(seed, ["push", "-u", "origin", "main"]);

  expect((await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 })).code).toBe(0);

  await runGit(seed, ["checkout", "-b", "feat/existing"]);
  const existingPrSha = await commitBlob("pr-keep.bin", 512, "keep pr");
  await runGit(seed, ["push", "origin", "feat/existing"]);
  await runGit(seed, ["checkout", "main"]);
  expect(
    (
      await workspace.fetchPrBranch(
        { cwd: repoRoot, timeoutMs: 30_000 },
        "feat/existing",
        "pr-keep",
        existingPrSha,
      )
    ).code,
  ).toBe(0);

  const hugeSha = await commitBlob("huge.bin", limit + 4096, "oversized single commit");
  await runGit(seed, ["push", "origin", "main"]);

  const res = await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 });
  expect(res.code).not.toBe(0);
  expect(res.output).toContain(hugeSha);
  const sizeMatch = res.output.match(/(\d+)\s*字节/);
  expect(sizeMatch).not.toBeNull();
  expect(Number(sizeMatch?.[1])).toBeGreaterThan(limit);

  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/remotes/origin/main"])).toBe(baseTip);
  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/loop-pr/pr-keep"])).toBe(existingPrSha);
  expect(await runGit(deliveryRepo.dir, ["for-each-ref", "refs/loop/sync-tmp"])).toBe("");
}, 30_000);

test("PR branch target steps origin/main without moving it past real main and fails if PR delta alone exceeds limit", async () => {
  const limit = 12 * 1024;
  const { seed, deliveryRepo, repoRoot, daemonRepoPath, workspace, importedBundles, commitBlob } =
    await setupLargeRepoEnv({ bundleMaxBytes: limit });

  await commitBlob("m0.bin", 1024, "m0");
  await runGit(seed, ["push", "-u", "origin", "main"]);
  expect((await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 })).code).toBe(0);

  // Advance main past limit, fetch into delivery.git without syncing daemon yet.
  for (let i = 1; i <= 5; i += 1) {
    await commitBlob(`m${i}.bin`, 4096, `main ${i}`);
  }
  await runGit(seed, ["push", "origin", "main"]);
  const realMainTip = await runGit(seed, ["rev-parse", "HEAD"]);
  await runGit(deliveryRepo.dir, ["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"]);

  await runGit(seed, ["checkout", "-b", "feat/small-pr"]);
  const prSha = await commitBlob("pr-small.bin", 1024, "small pr delta");
  await runGit(seed, ["push", "origin", "feat/small-pr"]);
  await runGit(seed, ["checkout", "main"]);

  const batchesBeforePr = importedBundles.length;
  const prRes = await workspace.fetchPrBranch(
    { cwd: repoRoot, timeoutMs: 30_000 },
    "feat/small-pr",
    "pr-small",
    prSha,
  );
  expect(prRes.code).toBe(0);
  expect(importedBundles.length - batchesBeforePr).toBeGreaterThan(1);
  for (const batch of importedBundles) {
    expect(batch.size).toBeLessThanOrEqual(limit);
  }
  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/remotes/origin/main"])).toBe(realMainTip);
  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/loop-pr/pr-small"])).toBe(prSha);
  expect(await runGit(deliveryRepo.dir, ["for-each-ref", "refs/loop/sync-tmp"])).toBe("");

  // A PR branch whose own delta exceeds the limit fails with size and leaves origin/main untouched.
  await runGit(seed, ["checkout", "-b", "feat/huge-pr"]);
  const hugePrSha = await commitBlob("pr-huge.bin", limit + 4096, "huge pr delta");
  await runGit(seed, ["push", "origin", "feat/huge-pr"]);
  await runGit(seed, ["checkout", "main"]);

  const hugePrRes = await workspace.fetchPrBranch(
    { cwd: repoRoot, timeoutMs: 30_000 },
    "feat/huge-pr",
    "pr-huge",
    hugePrSha,
  );
  expect(hugePrRes.code).not.toBe(0);
  const sizeMatch = hugePrRes.output.match(/(\d+)\s*字节/);
  expect(sizeMatch).not.toBeNull();
  expect(Number(sizeMatch?.[1])).toBeGreaterThan(limit);
  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/remotes/origin/main"])).toBe(realMainTip);
  expect(await runGit(deliveryRepo.dir, ["for-each-ref", "refs/loop/sync-tmp"])).toBe("");
}, 30_000);
