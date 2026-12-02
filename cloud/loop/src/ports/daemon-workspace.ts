// Daemon-backed `Workspace` implementation (CYC-594): executes every worktree git, install, verify, and read-only
// context operation over L1 `_cycle/worktree/*` RPCs while keeping remote credentials exclusively in control-plane
// `<stateDir>/delivery.git` and transferring code objects via incremental `git bundle`.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { CycleErrorCode, WORKTREE_BUNDLE_MAX_BYTES } from "@cycle/protocol";
import { isVirtualRepoRoot } from "../config-file.ts";
import { Blocked, NetworkWait } from "../engine/flow.ts";
import { GIT_SAFE, gitCleanEnv, gitDeliverAuthArgs, gitDeliverEnv } from "../env.ts";
import { withRepoLock } from "../git-lock.ts";
import { floorHits } from "../guard/floor.ts";
import type { Exec } from "../types.ts";
import { notAllowedText, TOO_OLD_FOR_ENV, TOO_OLD_TO_INSTALL } from "../verify-rules.ts";
import { type DeliveryRepo, inspectGitConfig } from "./git.ts";
import { DaemonUnavailableError, type WorktreeClient } from "./sessions.ts";
import type { Done, Out, Workspace } from "./workspace.ts";

export type DaemonDeliveryConfig = {
  repo: DeliveryRepo;
  /** Called whenever a `delivery.git/config` or daemon `.git/config` tamper is detected. */
  onTamper?: (reason: string) => void;
};

const SHA = /^[0-9a-f]{40,64}$/i;
const CHECK_PATHS_BATCH = 256;

const errText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The executor refused the program (docs/protocol.md §19 `command_not_allowed`). */
const isNotAllowed = (error: unknown): boolean =>
  (error as { data?: { reason?: unknown } } | null)?.data?.reason === "command_not_allowed";

const isRpcError = (error: unknown): boolean =>
  typeof (error as { code?: unknown } | null)?.code === "number";

const isDisconnectError = (error: unknown): boolean => {
  if (error instanceof DaemonUnavailableError) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return code === CycleErrorCode.DaemonStopped;
};

const errReason = (error: unknown): string | undefined => {
  const data = (error as { data?: { reason?: unknown } } | null)?.data;
  return typeof data?.reason === "string" ? data.reason : undefined;
};

const FATAL_WORKTREE_REASONS = new Set([
  "config_tampered",
  "not_a_worktree",
  "not_a_repository",
  "invalid_path",
]);

const isSafeCheckPath = (path: string): boolean => {
  if (
    path === "" ||
    path.length > 1024 ||
    path.startsWith("/") ||
    path.startsWith("\\") ||
    path.includes("\0")
  )
    return false;
  return !path.split(/[/\\]/).includes("..");
};

const isWorktreeRootPath = (path: string): boolean => {
  if (!isSafeCheckPath(path)) return false;
  const normalized = posix.normalize(path.replaceAll("\\", "/"));
  return normalized === "." || normalized === "./";
};

export const daemonWorkspace = (deps: {
  client: WorktreeClient;
  exec: Exec;
  env: Record<string, string | undefined>;
  /** Repository checkout path on the daemon host (never touched on the Loop control-plane disk). */
  repoRoot: string;
  baseBranch?: string;
  baseRef?: string;
  stateDir: string;
  delivery?: DaemonDeliveryConfig;
  /** Optional observer invoked when `push` detects paths matching `guard/floor.ts` inside `delivery.git`. */
  onFloorHit?: (hits: string[], branch: string, headSha: string) => void;
}): Workspace => {
  const { client, exec, env, repoRoot, stateDir, delivery, onFloorHit } = deps;
  const baseBranch = deps.baseBranch ?? "main";
  const baseRef = deps.baseRef ?? `origin/${baseBranch}`;
  const originMainRef = `refs/remotes/origin/${baseBranch}`;

  const deliveryCwd = () => (delivery !== undefined ? dirname(delivery.repo.dir) : stateDir);

  const throwIfDisconnected = (op: string, error: unknown): void => {
    if (error instanceof NetworkWait) throw error;
    if (isDisconnectError(error)) throw new NetworkWait(`worktreeGit:${op}`);
  };

  /**
   * Maps benign structured daemon JSON-RPC errors to local-compatible fallbacks while propagating positive transport
   * disconnects as `NetworkWait` and surfacing fatal security/boundary errors (`config_tampered`, `not_a_worktree`,
   * `not_a_repository`, `invalid_path`) and non-RPC faults (e.g. version skew, fs errors, "daemon too old").
   */
  const soft = async <T>(op: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      throwIfDisconnected(op, error);
      if (!isRpcError(error)) throw error;
      const reason = errReason(error);
      if (reason === "config_tampered") {
        delivery?.onTamper?.(`仓库配置被改动（${errText(error)}）`);
      }
      if (reason !== undefined && FATAL_WORKTREE_REASONS.has(reason)) {
        throw error;
      }
      return fallback;
    }
  };

  const gitControl = (timeoutMs: number, args: string[]) =>
    exec(["git", ...GIT_SAFE, ...args], {
      cwd: deliveryCwd(),
      env: gitCleanEnv(env, stateDir),
      timeoutMs,
    });

  const gitDeliver = (timeoutMs: number, args: string[]) =>
    exec(["git", ...GIT_SAFE, ...gitDeliverAuthArgs(env), ...args], {
      cwd: deliveryCwd(),
      env: gitDeliverEnv(env, stateDir),
      timeoutMs,
    });

  const checkDeliveryConfig = (): Done => {
    if (delivery === undefined) return { ok: true };
    if (!existsSync(delivery.repo.configPath)) {
      const reason = "delivery.git 配置缺失，拒绝带凭据执行";
      delivery.onTamper?.(reason);
      return { ok: false, error: reason };
    }
    const text = readFileSync(delivery.repo.configPath, "utf8");
    const inspected = inspectGitConfig(text, { strict: true });
    if (!inspected.ok || inspected.hash !== delivery.repo.configHash) {
      const reason = "delivery.git 配置被改动，拒绝带凭据执行";
      delivery.onTamper?.(reason);
      return { ok: false, error: reason };
    }
    return { ok: true };
  };

  const withTempBundle = async <T>(
    prefix: string,
    fn: (tmpFile: string) => Promise<T>,
  ): Promise<T> => {
    const tmpDir = join(stateDir, "tmp");
    await mkdir(tmpDir, { recursive: true, mode: 0o700 });
    const tmpFile = join(tmpDir, `${prefix}-${randomBytes(8).toString("hex")}.bundle`);
    try {
      return await fn(tmpFile);
    } finally {
      await rm(tmpFile, { force: true }).catch(() => undefined);
    }
  };

  const hasCommitInDelivery = async (sha: string, timeoutMs: number): Promise<boolean> => {
    if (delivery === undefined || !SHA.test(sha)) return false;
    const res = await gitControl(timeoutMs, [
      "--git-dir",
      delivery.repo.dir,
      "cat-file",
      "-e",
      `${sha}^{commit}`,
    ]);
    return res.code === 0;
  };

  const isAncestorInDelivery = async (
    ancestor: string,
    descendant: string,
    timeoutMs: number,
  ): Promise<boolean> => {
    if (delivery === undefined || !SHA.test(ancestor) || !SHA.test(descendant)) return false;
    const res = await gitControl(timeoutMs, [
      "--git-dir",
      delivery.repo.dir,
      "merge-base",
      "--is-ancestor",
      ancestor,
      descendant,
    ]);
    return res.code === 0;
  };

  /**
   * Synchronizes `refName` (resolved to `targetSha`) from control-plane `delivery.git` to daemon's `repoRoot`.
   * Zero-byte update when daemon already has `targetSha` (skipping rewind when daemon's ref is already ahead);
   * otherwise builds an incremental bundle against daemon's known `prerequisiteRef`. Fails clearly instead of falling
   * back to a full-history bundle when no common prerequisite exists in `delivery.git`.
   */
  const syncRefToDaemon = async (input: {
    refName: string;
    targetSha: string;
    prerequisiteRef: string;
    timeoutMs: number;
  }): Promise<Out> => {
    if (delivery === undefined) {
      return { code: 1, output: "delivery.git 未初始化，无法同步代码", timedOut: false };
    }
    const { refName, targetSha, prerequisiteRef, timeoutMs } = input;
    try {
      const has = await client.worktreeGit({
        op: "has_commit",
        repoRoot,
        sha: targetSha,
        ref: prerequisiteRef,
        timeoutMs,
      });
      if (has.exists) {
        if (prerequisiteRef === refName && has.refSha === targetSha) {
          return { code: 0, output: "", timedOut: false };
        }
        if (
          prerequisiteRef === refName &&
          has.refSha !== null &&
          (has.isAncestor === true ||
            (has.isAncestor === undefined &&
              (await isAncestorInDelivery(targetSha, has.refSha, timeoutMs))))
        ) {
          return { code: 0, output: "", timedOut: false };
        }
        await client.worktreeGit({
          op: "import_bundle",
          repoRoot,
          refs: [{ src: targetSha, dst: refName }],
          timeoutMs,
        });
        return { code: 0, output: "", timedOut: false };
      }

      const allowInitialSeed = has.refSha === null && isVirtualRepoRoot(repoRoot);
      if (
        !allowInitialSeed &&
        (has.refSha === null || !(await hasCommitInDelivery(has.refSha, timeoutMs)))
      ) {
        return {
          code: 1,
          output: `无法增量同步 ${refName}：daemon 仓库当前基准引用 ${prerequisiteRef}（${has.refSha ?? "缺失"}）不在控制面 delivery.git 中，已拒绝全量打包；请重新同步 daemon 仓库基准`,
          timedOut: false,
        };
      }

      return await withTempBundle("down", async (tmpFile) => {
        const bundleArgs = allowInitialSeed
          ? ["--git-dir", delivery.repo.dir, "bundle", "create", tmpFile, refName]
          : [
              "--git-dir",
              delivery.repo.dir,
              "bundle",
              "create",
              tmpFile,
              `^${has.refSha}`,
              refName,
            ];
        const bundled = await gitControl(timeoutMs, bundleArgs);
        if (bundled.code !== 0 || bundled.timedOut) {
          return bundled.timedOut
            ? bundled
            : {
                code: 1,
                output: `增量打包 ${has.refSha}..${refName} 失败（已拒绝全量打包）：${bundled.output.trim()}`,
                timedOut: false,
              };
        }
        const info = await stat(tmpFile);
        if (info.size > WORKTREE_BUNDLE_MAX_BYTES) {
          return {
            code: 1,
            output: `同步包体积 ${info.size} 字节超出上限 ${WORKTREE_BUNDLE_MAX_BYTES} 字节`,
            timedOut: false,
          };
        }
        const bytes = await readFile(tmpFile);
        await client.worktreeGit({
          op: "import_bundle",
          repoRoot,
          bundleBase64: bytes.toString("base64"),
          refs: [{ src: refName, dst: refName }],
          timeoutMs,
        });
        return { code: 0, output: "", timedOut: false };
      });
    } catch (error) {
      throwIfDisconnected("sync_ref", error);
      return {
        code: 1,
        output: errText(error),
        timedOut: false,
      };
    }
  };

  const fetchDeliveryMain = (timeoutMs: number): Promise<Out> => {
    if (delivery === undefined) {
      return Promise.resolve({ code: 1, output: "delivery.git 未初始化", timedOut: false });
    }
    return gitDeliver(timeoutMs, [
      "--git-dir",
      delivery.repo.dir,
      "fetch",
      "origin",
      `+refs/heads/${baseBranch}:${originMainRef}`,
    ]);
  };

  const fetchMain: Workspace["fetchMain"] = (at) =>
    withRepoLock(repoRoot, async () => {
      if (delivery === undefined) {
        return { code: 1, output: "delivery.git 未初始化，无法拉取主分支", timedOut: false };
      }
      const valid = checkDeliveryConfig();
      if (!valid.ok) return { code: 1, output: valid.error, timedOut: false };
      const fetched = await fetchDeliveryMain(at.timeoutMs);
      if (fetched.code !== 0 || fetched.timedOut) return fetched;
      const rev = await gitControl(at.timeoutMs, [
        "--git-dir",
        delivery.repo.dir,
        "rev-parse",
        "--verify",
        `${originMainRef}^{commit}`,
      ]);
      if (rev.code !== 0 || rev.timedOut) return rev;
      return syncRefToDaemon({
        refName: originMainRef,
        targetSha: rev.output.trim(),
        prerequisiteRef: originMainRef,
        timeoutMs: at.timeoutMs,
      });
    });

  const fetchPrBranch: Workspace["fetchPrBranch"] = (at, branch, localName, sha) =>
    withRepoLock(repoRoot, async () => {
      const bad = (output: string): Out => ({ code: 1, output, timedOut: false });
      const source = sha !== undefined && /^[0-9a-f]{40}$/.test(sha) ? sha : `refs/heads/${branch}`;
      if (
        source !== sha &&
        (!/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(branch) || branch.includes(".."))
      ) {
        return bad(`不支持的分支名（不重试）：${branch}`);
      }
      if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(localName) || localName.includes("..")) {
        return bad(`本地分支名不安全：${localName}`);
      }
      if (delivery === undefined) return bad("delivery.git 未初始化，无法拉取 PR 分支");
      const valid = checkDeliveryConfig();
      if (!valid.ok) return bad(valid.error);
      const stageRef = `refs/loop-pr/${localName}`;
      const fetched = await gitDeliver(at.timeoutMs, [
        "--git-dir",
        delivery.repo.dir,
        "fetch",
        "origin",
        `+${source}:${stageRef}`,
      ]);
      if (fetched.code !== 0 || fetched.timedOut) return fetched;
      const rev = await gitControl(at.timeoutMs, [
        "--git-dir",
        delivery.repo.dir,
        "rev-parse",
        "--verify",
        `${stageRef}^{commit}`,
      ]);
      if (rev.code !== 0 || rev.timedOut) return rev;
      return syncRefToDaemon({
        refName: stageRef,
        targetSha: rev.output.trim(),
        prerequisiteRef: originMainRef,
        timeoutMs: at.timeoutMs,
      });
    });

  const push: Workspace["push"] = async (at, branch) => {
    const bad = (output: string): Out => ({ code: 1, output, timedOut: false });
    if (delivery === undefined) return bad("delivery.git 未初始化，无法推送");
    const valid = checkDeliveryConfig();
    if (!valid.ok) return bad(valid.error);

    let exported: Awaited<ReturnType<WorktreeClient["worktreeGit"]>> & { op: "export_bundle" };
    try {
      exported = await client.worktreeGit({
        op: "export_bundle",
        cwd: at.cwd,
        baseRef,
        timeoutMs: at.timeoutMs,
      });
    } catch (error) {
      throwIfDisconnected("export_bundle", error);
      const msg = errText(error);
      if (errReason(error) === "config_tampered") {
        delivery.onTamper?.(`仓库配置被改动，未推送（${msg}）`);
      }
      return bad(msg);
    }

    if (!SHA.test(exported.headSha)) {
      return bad(`导出的提交 SHA 非法：${exported.headSha}`);
    }

    if (exported.bundleBase64 !== "") {
      const bytes = Buffer.from(exported.bundleBase64, "base64");
      if (bytes.byteLength === 0) return bad("导出的 git bundle 为空");
      if (bytes.byteLength > WORKTREE_BUNDLE_MAX_BYTES) {
        return bad(
          `导出的 git bundle 体积 ${bytes.byteLength} 字节超出上限 ${WORKTREE_BUNDLE_MAX_BYTES} 字节`,
        );
      }
      const imported = await withTempBundle("up", async (tmpFile) => {
        await writeFile(tmpFile, bytes, { mode: 0o600 });
        let verified = await gitControl(at.timeoutMs, [
          "--git-dir",
          delivery.repo.dir,
          "bundle",
          "verify",
          tmpFile,
        ]);
        if (verified.code !== 0 && !verified.timedOut) {
          // A fresh delivery.git (e.g. after restart) may not have fetched baseBranch yet; refresh once under the
          // same repo lock as `fetchMain`/`fetchPrBranch` so concurrent fetches never collide on ref locks.
          const refreshed = await withRepoLock(repoRoot, () => fetchDeliveryMain(at.timeoutMs));
          if (refreshed.code === 0 && !refreshed.timedOut) {
            verified = await gitControl(at.timeoutMs, [
              "--git-dir",
              delivery.repo.dir,
              "bundle",
              "verify",
              tmpFile,
            ]);
          }
        }
        if (verified.code !== 0 || verified.timedOut) return verified;
        return gitControl(at.timeoutMs, [
          "--git-dir",
          delivery.repo.dir,
          "bundle",
          "unbundle",
          tmpFile,
        ]);
      });
      if (imported.code !== 0 || imported.timedOut) return imported;
    }

    if (!(await hasCommitInDelivery(exported.headSha, at.timeoutMs))) {
      return bad(`解包后在 delivery.git 中找不到提交 ${exported.headSha}`);
    }

    const stageRef = `refs/loop/${branch.replace(/[^A-Za-z0-9._/-]/g, "_")}`;
    const updated = await gitControl(at.timeoutMs, [
      "--git-dir",
      delivery.repo.dir,
      "update-ref",
      stageRef,
      exported.headSha,
    ]);
    if (updated.code !== 0 || updated.timedOut) return updated;

    // Authoritative path-floor inspection inside control-plane delivery.git (never trusting daemon's file list alone).
    const baseExists = await gitControl(at.timeoutMs, [
      "--git-dir",
      delivery.repo.dir,
      "rev-parse",
      "--verify",
      "--quiet",
      `${originMainRef}^{commit}`,
    ]);
    if (baseExists.code === 0) {
      const diffNames = await gitControl(at.timeoutMs, [
        "--git-dir",
        delivery.repo.dir,
        "diff",
        "--no-ext-diff",
        "--name-only",
        `${originMainRef}...${exported.headSha}`,
      ]);
      if (diffNames.code === 0) {
        const files = diffNames.output
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "");
        const hits = floorHits(files);
        if (hits.length > 0) onFloorHit?.(hits, branch, exported.headSha);
      }
    }

    const stillClean = checkDeliveryConfig();
    if (!stillClean.ok) return bad(stillClean.error);
    return gitDeliver(at.timeoutMs, [
      "--git-dir",
      delivery.repo.dir,
      "push",
      "origin",
      `${exported.headSha}:refs/heads/${branch}`,
    ]);
  };

  const gitRangeQuery = async <T extends { truncated?: boolean | undefined }>(
    op: "diff" | "changed_files" | "log" | "commit_subjects",
    base: string,
    fn: () => Promise<T>,
  ): Promise<T | null> => {
    try {
      const r = await fn();
      if (r.truncated) {
        throw new Blocked(`worktreeGit:${op} output truncated（输出超过上限，无法安全继续）`);
      }
      return r;
    } catch (error) {
      if (error instanceof Blocked) throw error;
      throwIfDisconnected(op, error);
      if (!isRpcError(error)) throw error;
      const reason = errReason(error);
      if (reason === "config_tampered") {
        delivery?.onTamper?.(`仓库配置被改动（${errText(error)}）`);
      }
      if (reason === "not_found") {
        throw new Blocked(`worktreeGit:${op} 基线引用 ${base} 不可用：${errText(error)}`);
      }
      if (reason !== undefined && FATAL_WORKTREE_REASONS.has(reason)) {
        throw error;
      }
      return null;
    }
  };

  return {
    fetchMain,
    fetchPrBranch,
    push,
    async head(at) {
      try {
        const r = await client.worktreeGit({ op: "head", cwd: at.cwd, timeoutMs: at.timeoutMs });
        return r.ok ? { ok: true, sha: r.sha } : { ok: false, error: r.error };
      } catch (error) {
        throwIfDisconnected("head", error);
        return { ok: false, error: errText(error) };
      }
    },
    diff: async (at, base) => {
      const r = await gitRangeQuery("diff", base, () =>
        client.worktreeGit({ op: "diff", cwd: at.cwd, base, timeoutMs: at.timeoutMs }),
      );
      return r === null ? "" : r.output;
    },
    changedFiles: async (at, base, filter) => {
      const r = await gitRangeQuery("changed_files", base, () =>
        client.worktreeGit({
          op: "changed_files",
          cwd: at.cwd,
          base,
          ...(filter !== undefined ? { filter } : {}),
          timeoutMs: at.timeoutMs,
        }),
      );
      return r === null ? [] : r.files;
    },
    log: async (at, base) => {
      const r = await gitRangeQuery("log", base, () =>
        client.worktreeGit({ op: "log", cwd: at.cwd, base, timeoutMs: at.timeoutMs }),
      );
      return r === null ? "" : r.output;
    },
    commitSubjects: async (at, base) => {
      const r = await gitRangeQuery("commit_subjects", base, () =>
        client.worktreeGit({
          op: "commit_subjects",
          cwd: at.cwd,
          base,
          timeoutMs: at.timeoutMs,
        }),
      );
      return r === null ? "" : r.output;
    },
    async snapshot(at) {
      try {
        return (await client.worktreeGit({ op: "snapshot", cwd: at.cwd, timeoutMs: at.timeoutMs }))
          .snapshot;
      } catch (error) {
        throwIfDisconnected("snapshot", error);
        if (!isRpcError(error)) throw error;
        const reason = errReason(error);
        if (reason === "config_tampered") {
          delivery?.onTamper?.(`仓库配置被改动（${errText(error)}）`);
        }
        if (reason !== undefined && FATAL_WORKTREE_REASONS.has(reason)) {
          throw error;
        }
        // Unique sentinel per failed call so before/after tamper comparisons always fail closed.
        return `snapshot-error:${randomBytes(8).toString("hex")}\n`;
      }
    },
    async status(at) {
      try {
        const r = await client.worktreeGit({ op: "status", cwd: at.cwd, timeoutMs: at.timeoutMs });
        return r.ok ? { ok: true, porcelain: r.porcelain } : { ok: false, error: r.error };
      } catch (error) {
        throwIfDisconnected("status", error);
        return { ok: false, error: errText(error) };
      }
    },
    checkpoint: (at, message) =>
      soft(
        "checkpoint",
        async () => {
          await client.worktreeGit({
            op: "checkpoint",
            cwd: at.cwd,
            message,
            timeoutMs: at.timeoutMs,
          });
        },
        undefined,
      ),
    mergeInProgress: (at) =>
      soft(
        "merge_state",
        async () =>
          (await client.worktreeGit({ op: "merge_state", cwd: at.cwd, timeoutMs: at.timeoutMs }))
            .inProgress,
        false,
      ),
    async mergeMain(at, base) {
      try {
        const r = await client.worktreeGit({
          op: "merge_base",
          cwd: at.cwd,
          base,
          timeoutMs: at.timeoutMs,
        });
        return r.ok ? { ok: true } : { ok: false, error: r.error };
      } catch (error) {
        throwIfDisconnected("merge_base", error);
        return { ok: false, error: errText(error) };
      }
    },
    async abortMerge(at) {
      try {
        const r = await client.worktreeGit({
          op: "abort_merge",
          cwd: at.cwd,
          timeoutMs: at.timeoutMs,
        });
        return r.ok ? { ok: true } : { ok: false, error: r.error };
      } catch (error) {
        throwIfDisconnected("abort_merge", error);
        return { ok: false, error: errText(error) };
      }
    },
    async resetHard(at, sha) {
      try {
        const r = await client.worktreeGit({
          op: "reset_hard",
          cwd: at.cwd,
          sha,
          timeoutMs: at.timeoutMs,
        });
        return r.ok ? { ok: true } : { ok: false, error: r.error };
      } catch (error) {
        throwIfDisconnected("reset_hard", error);
        return { ok: false, error: errText(error) };
      }
    },
    isAncestor: (at, ref) =>
      soft(
        "is_ancestor",
        async () =>
          (
            await client.worktreeGit({
              op: "is_ancestor",
              cwd: at.cwd,
              ref,
              timeoutMs: at.timeoutMs,
            })
          ).isAncestor,
        false,
      ),
    unmergedFiles: (at) =>
      soft(
        "merge_state",
        async () =>
          (await client.worktreeGit({ op: "merge_state", cwd: at.cwd, timeoutMs: at.timeoutMs }))
            .unmergedFiles,
        [],
      ),
    theirCommits: (at, preMergeSha, base, files) =>
      soft(
        "their_commits",
        async () =>
          (
            await client.worktreeGit({
              op: "their_commits",
              cwd: at.cwd,
              preMergeSha,
              base,
              files,
              timeoutMs: at.timeoutMs,
            })
          ).subjects,
        [],
      ),
    async conflictMarkers(at, files) {
      if (files.length === 0) return { kind: "clean" };
      try {
        const r = await client.worktreeGit({
          op: "conflict_markers",
          cwd: at.cwd,
          files,
          timeoutMs: at.timeoutMs,
        });
        if (r.kind === "clean") return { kind: "clean" };
        if (r.kind === "found") return { kind: "found", files: r.files };
        return { kind: "error", output: r.output };
      } catch (error) {
        throwIfDisconnected("conflict_markers", error);
        return { kind: "error", output: errText(error) };
      }
    },
    stage: (at, files) =>
      files.length === 0
        ? Promise.resolve()
        : soft(
            "stage",
            async () => {
              await client.worktreeGit({
                op: "stage",
                cwd: at.cwd,
                files,
                timeoutMs: at.timeoutMs,
              });
            },
            undefined,
          ),
    async commitMerge(at) {
      try {
        const r = await client.worktreeGit({
          op: "commit_merge",
          cwd: at.cwd,
          timeoutMs: at.timeoutMs,
        });
        return r.ok ? { ok: true } : { ok: false, error: r.error };
      } catch (error) {
        throwIfDisconnected("commit_merge", error);
        return { ok: false, error: errText(error) };
      }
    },
    conflictProbe: (at, base) =>
      soft("conflict_probe", async () => {
        const fetched = await fetchMain(at);
        if (fetched.code !== 0 || fetched.timedOut) return [];
        return (
          await client.worktreeGit({
            op: "conflict_probe",
            cwd: at.cwd,
            base,
            timeoutMs: at.timeoutMs,
          })
        ).files;
      }, []),
    async install(at, runKey, argv, env) {
      // A Project's own install command (D5) and env (D25): only an executor that says it reads them gets them, or
      // the older one would drop them and run `bun install`.
      const own =
        argv !== undefined && !(argv[0] === "bun" && argv[1] === "install" && argv.length === 2);
      const withEnv = env !== undefined && Object.keys(env).length > 0;
      if ((own || withEnv) && client.capabilities.worktreeExecPrograms !== true)
        return { ok: false, error: TOO_OLD_TO_INSTALL };
      try {
        const r = await client.worktreeGit({
          op: "install",
          cwd: at.cwd,
          ...(runKey !== undefined ? { runKey } : {}),
          ...(own ? { argv: argv as [string, ...string[]] } : {}),
          ...(withEnv ? { env: { ...env } } : {}),
          timeoutMs: at.timeoutMs,
        });
        return r.ok ? { ok: true } : { ok: false, error: r.error };
      } catch (error) {
        throwIfDisconnected("install", error);
        if (own && isNotAllowed(error)) return { ok: false, error: notAllowedText(argv[0] ?? "") };
        return { ok: false, error: errText(error) };
      }
    },
    nodeModulesDirs: (at) =>
      soft(
        "node_modules_dirs",
        async () => {
          const r = await client.worktreeGit({
            op: "node_modules_dirs",
            cwd: at.cwd,
            timeoutMs: at.timeoutMs,
          });
          return r.ok ? { ok: true, dirs: r.dirs } : { ok: false, reason: r.reason };
        },
        { ok: false, reason: "status_failed" },
      ),
    async releaseNodeModules(at, dirs) {
      if (dirs.length === 0) return { ok: true };
      try {
        const r = await client.worktreeGit({
          op: "release_node_modules",
          cwd: at.cwd,
          dirs,
          timeoutMs: at.timeoutMs,
        });
        return r.ok ? { ok: true } : { ok: false, error: r.error };
      } catch (error) {
        throwIfDisconnected("release_node_modules", error);
        return { ok: false, error: errText(error) };
      }
    },
    async freeKb(at) {
      try {
        const r = await client.worktreeGit({
          op: "free_kb",
          cwd: at.cwd,
          timeoutMs: at.timeoutMs,
        });
        return r.freeKb ?? undefined;
      } catch {
        return undefined;
      }
    },
    async remove(at, worktree, branches, options) {
      try {
        const r = await client.worktreeGit({
          op: "remove",
          repoRoot,
          worktree,
          branches,
          ...(options?.force === true ? { force: true } : {}),
          ...(options?.runKey !== undefined ? { runKey: options.runKey } : {}),
          ...(options?.contextScope !== undefined ? { contextScope: options.contextScope } : {}),
          timeoutMs: at.timeoutMs,
        });
        return r.status;
      } catch (error) {
        throwIfDisconnected("remove", error);
        return "failed";
      }
    },
    async configClean() {
      return checkDeliveryConfig();
    },
    async verify(at, runKey, argv, env) {
      const withEnv = env !== undefined && Object.keys(env).length > 0;
      // An older executor would run the command without the Project's env: a different result, silently.
      if (withEnv && client.capabilities.worktreeExecPrograms !== true)
        throw new Blocked(TOO_OLD_FOR_ENV);
      try {
        return await client.worktreeVerify({
          cwd: at.cwd,
          runKey,
          argv,
          timeoutMs: at.timeoutMs,
          ...(withEnv ? { env: { ...env } } : {}),
        });
      } catch (error) {
        // Distinguish transport loss or DaemonStopped interruption from daemon RPC validation rejection.
        const disconnected = isDisconnectError(error);
        return {
          code: 1,
          output: errText(error),
          timedOut: false,
          ...(disconnected ? { disconnected: true } : {}),
          ...(isNotAllowed(error) ? { notAllowed: argv[0] } : {}),
        };
      }
    },
    async stageContext(scope, files) {
      try {
        const r = await client.worktreeContext({ op: "stage", scope, files });
        return r.dir;
      } catch (error) {
        throwIfDisconnected("stage_context", error);
        throw error;
      }
    },
    async cleanContext(scope) {
      try {
        await client.worktreeContext({ op: "clean", scope });
      } catch (error) {
        throwIfDisconnected("clean_context", error);
        throw error;
      }
    },
    async readText(cwd, relPath) {
      try {
        const r = await client.worktreeContext({ op: "read_text", cwd, path: relPath });
        if (r.truncated) {
          throw new Error(`文件过大已被截断，无法完整读取：${relPath}`);
        }
        return r.content;
      } catch (error) {
        throwIfDisconnected("read_text", error);
        throw error;
      }
    },
    async checkPaths(cwd, paths) {
      const out: Record<string, boolean> = {};
      const requestByOriginal: Array<{ original: string; wire: string }> = [];
      const uniqueWire: string[] = [];
      const seenWire = new Set<string>();
      for (const path of paths) {
        if (!isSafeCheckPath(path)) {
          out[path] = false;
          continue;
        }
        const wire = isWorktreeRootPath(path) ? "." : path;
        requestByOriginal.push({ original: path, wire });
        if (!seenWire.has(wire)) {
          seenWire.add(wire);
          uniqueWire.push(wire);
        }
      }
      const checked: Record<string, boolean> = {};
      try {
        for (let i = 0; i < uniqueWire.length; i += CHECK_PATHS_BATCH) {
          const batch = uniqueWire.slice(i, i + CHECK_PATHS_BATCH);
          const r = await client.worktreeContext({ op: "check_paths", cwd, paths: batch });
          Object.assign(checked, r.exists);
        }
      } catch (error) {
        throwIfDisconnected("check_paths", error);
        throw error;
      }
      for (const { original, wire } of requestByOriginal) {
        out[original] = checked[wire] === true;
      }
      return out;
    },
  };
};
