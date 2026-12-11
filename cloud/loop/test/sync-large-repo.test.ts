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
  prerequisites: string[];
};

const parseBundlePrerequisites = (bundle: Buffer): string[] => {
  const sep = bundle.indexOf("\n\n");
  const header = (sep === -1 ? bundle : bundle.subarray(0, sep)).toString("utf8");
  const prereqs: string[] = [];
  for (const line of header.split("\n")) {
    if (line.startsWith("-")) {
      const sha = line.slice(1).split(" ", 1)[0];
      if (sha) prereqs.push(sha);
    }
  }
  return prereqs;
};

const setupLargeRepoEnv = async (opts: {
  bundleMaxBytes: number;
  revListPageSize?: number;
  maxExecOutputChars?: number;
  onImportBundle?: (info: { callIndex: number; size: number }) => void | Promise<void>;
  onExec?: (argv: readonly string[]) => void;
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
        const raw = Buffer.from(params.bundleBase64, "base64");
        const size = raw.byteLength;
        await opts.onImportBundle?.({ callIndex: importCallIndex, size });
        importedBundles.push({
          size,
          refs: params.refs,
          prerequisites: parseBundlePrerequisites(raw),
        });
      }
      const resolved =
        "repoRoot" in params
          ? { ...params, repoRoot: await resolver.resolveRepoRoot(params.repoRoot) }
          : params;
      return runWorktreeGit(daemonData, resolved, { maxBundleBytes: opts.bundleMaxBytes });
    }) as WorktreeClient["worktreeGit"],
  };

  const execWithOpts: typeof runCommand = async (argv, execOpts) => {
    opts.onExec?.(argv);
    const res = await runCommand(argv, execOpts);
    if (opts.maxExecOutputChars !== undefined && res.output.length > opts.maxExecOutputChars) {
      return {
        ...res,
        output: res.output.slice(res.output.length - opts.maxExecOutputChars),
      };
    }
    return res;
  };

  const workspace = daemonWorkspace({
    client,
    exec: execWithOpts,
    env: process.env,
    repoRoot,
    baseBranch: "main",
    baseRef: "origin/main",
    stateDir,
    delivery: { repo: deliveryRepo },
    bundleMaxBytes: opts.bundleMaxBytes,
    ...(opts.revListPageSize !== undefined ? { revListPageSize: opts.revListPageSize } : {}),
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

  const resumedBundles = importedBundles.slice(batchesBeforeDisconnect);
  expect(resumedBundles.length).toBeGreaterThan(0);
  expect(resumedBundles[0]?.prerequisites).toContain(midSha);
  for (const batch of resumedBundles) {
    expect(batch.prerequisites.length).toBeGreaterThan(0);
  }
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

test("stops at mid-range oversized commit after importing earlier fitting batches", async () => {
  const limit = 12 * 1024;
  const { seed, deliveryRepo, repoRoot, daemonRepoPath, workspace, commitBlob } =
    await setupLargeRepoEnv({ bundleMaxBytes: limit });

  await commitBlob("base.bin", 1024, "base");
  await runGit(seed, ["push", "-u", "origin", "main"]);
  expect((await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 })).code).toBe(0);

  await runGit(seed, ["checkout", "-b", "feat/keep-mid"]);
  const keepPrSha = await commitBlob("keep-mid.bin", 512, "keep pr");
  await runGit(seed, ["push", "origin", "feat/keep-mid"]);
  await runGit(seed, ["checkout", "main"]);
  expect(
    (
      await workspace.fetchPrBranch(
        { cwd: repoRoot, timeoutMs: 30_000 },
        "feat/keep-mid",
        "pr-keep-mid",
        keepPrSha,
      )
    ).code,
  ).toBe(0);

  await commitBlob("fit-1.bin", 4096, "fit 1");
  const lastFitSha = await commitBlob("fit-2.bin", 4096, "fit 2");
  const hugeSha = await commitBlob("mid-huge.bin", limit + 4096, "mid oversized");
  await commitBlob("after-huge.bin", 1024, "after oversized");
  await runGit(seed, ["push", "origin", "main"]);

  const res = await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 });
  expect(res.code).not.toBe(0);
  expect(res.output).toContain(hugeSha);
  const sizeMatch = res.output.match(/(\d+)\s*字节/);
  expect(sizeMatch).not.toBeNull();
  expect(Number(sizeMatch?.[1])).toBeGreaterThan(limit);

  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/remotes/origin/main"])).toBe(lastFitSha);
  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/loop-pr/pr-keep-mid"])).toBe(keepPrSha);
  expect(await runGit(deliveryRepo.dir, ["for-each-ref", "refs/loop/sync-tmp"])).toBe("");
}, 30_000);

test("pages rev-list past exec output cap and validates commit list completeness", async () => {
  const limit = 12 * 1024;
  const { seed, deliveryRepo, repoRoot, daemonRepoPath, workspace, importedBundles, commitBlob } =
    await setupLargeRepoEnv({
      bundleMaxBytes: limit,
      revListPageSize: 3,
      maxExecOutputChars: 200,
    });

  for (let i = 1; i <= 10; i += 1) {
    await commitBlob(`paged-${i}.bin`, 4096, `paged ${i}`);
  }
  await runGit(seed, ["push", "-u", "origin", "main"]);
  const mainTip = await runGit(seed, ["rev-parse", "HEAD"]);

  const res = await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 });
  expect(res.code).toBe(0);
  expect(importedBundles.length).toBeGreaterThan(1);
  for (const batch of importedBundles) {
    expect(batch.size).toBeLessThanOrEqual(limit);
  }
  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/remotes/origin/main"])).toBe(mainTip);
  expect(await runGit(daemonRepoPath, ["rev-list", "--count", "refs/remotes/origin/main"])).toBe(
    "10",
  );
  expect(await runGit(deliveryRepo.dir, ["for-each-ref", "refs/loop/sync-tmp"])).toBe("");
}, 30_000);

test("fails cleanly instead of misreporting oversized commit when rev-list page is truncated", async () => {
  const limit = 12 * 1024;
  const { seed, deliveryRepo, repoRoot, workspace, commitBlob } = await setupLargeRepoEnv({
    bundleMaxBytes: limit,
    revListPageSize: 10,
    maxExecOutputChars: 82,
  });

  for (let i = 1; i <= 6; i += 1) {
    await commitBlob(`trunc-${i}.bin`, 4096, `trunc ${i}`);
  }
  await runGit(seed, ["push", "-u", "origin", "main"]);

  const res = await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 });
  expect(res.code).not.toBe(0);
  expect(res.output).not.toContain("单次提交");
  expect(await runGit(deliveryRepo.dir, ["for-each-ref", "refs/loop/sync-tmp"])).toBe("");
}, 30_000);

test("searches outward per batch without bundling the full remainder on every step", async () => {
  const limit = 10 * 1024;
  const probedShas: string[] = [];
  const { seed, repoRoot, daemonRepoPath, workspace, importedBundles, commitBlob } =
    await setupLargeRepoEnv({
      bundleMaxBytes: limit,
      onExec: (argv) => {
        const idx = argv.indexOf("update-ref");
        if (idx !== -1 && argv[idx + 1]?.startsWith("refs/loop/sync-tmp/") && argv[idx + 2]) {
          probedShas.push(argv[idx + 2] ?? "");
        }
      },
    });

  for (let i = 1; i <= 10; i += 1) {
    await commitBlob(`probe-${i}.bin`, 4096, `probe ${i}`);
  }
  await runGit(seed, ["push", "-u", "origin", "main"]);
  const mainTip = await runGit(seed, ["rev-parse", "HEAD"]);

  const res = await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 });
  expect(res.code).toBe(0);
  expect(importedBundles.length).toBeGreaterThanOrEqual(4);
  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/remotes/origin/main"])).toBe(mainTip);
  expect(probedShas.filter((sha) => sha === mainTip).length).toBeLessThanOrEqual(1);
}, 30_000);
