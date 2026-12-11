import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import type * as Proto from "@cycle/protocol";
import { CycleErrorCode, WORKTREE_BUNDLE_MAX_BYTES } from "@cycle/protocol";
import { isVirtualRepoRoot } from "../config-file.ts";
import { Blocked, NetworkWait } from "../engine/flow.ts";
import * as E from "../env.ts";
import { floorHits } from "../guard/floor.ts";
import type { Exec } from "../types.ts";
import * as V from "../verify-rules.ts";
import { type At, errMsg, fail, HEX_SHA, OK } from "./forge.ts";
import { type DeliveryRepo, inspectGitConfig, resolvePrFetch, withRepoLock } from "./git.ts";
import { DaemonUnavailableError, type WorktreeClient } from "./sessions.ts";
import { badOut, type Done, type Out, okOut, trimLines, type Workspace } from "./workspace.ts";

const DEFAULT_SYNC_BUNDLE_MAX_BYTES = 23 * 1024 * 1024;
export type DaemonDeliveryConfig = { repo: DeliveryRepo; onTamper?: (reason: string) => void };
const FATAL_REASONS = new Set(
  "config_tampered not_a_worktree not_a_repository invalid_path".split(" "),
);
const REV_QUIET = "rev-parse --verify --quiet".split(" ");
const DIFF_NAMES = "diff --no-ext-diff --name-only".split(" ");
const isRpcError = (e: unknown): boolean =>
  typeof (e as { code?: unknown } | null)?.code === "number";
const isNotAllowed = (e: unknown): boolean =>
  (e as { data?: { reason?: unknown } } | null)?.data?.reason === "command_not_allowed";
const isDisconnectError = (e: unknown): boolean =>
  e instanceof DaemonUnavailableError ||
  (e as { code?: unknown } | null)?.code === CycleErrorCode.DaemonStopped;
const errReason = (e: unknown): string | undefined => {
  const r = (e as { data?: { reason?: unknown } } | null)?.data?.reason;
  return typeof r === "string" ? r : undefined;
};
const isSafeCheckPath = (p: string): boolean =>
  p !== "" &&
  p.length <= 1024 &&
  !p.startsWith("/") &&
  !p.startsWith("\\") &&
  !p.includes("\0") &&
  !p.split(/[/\\]/).includes("..");
const isWorktreeRootPath = (p: string): boolean => {
  if (!isSafeCheckPath(p)) return false;
  const n = posix.normalize(p.replaceAll("\\", "/"));
  return n === "." || n === "./";
};
type DaemonWsBase = { client: WorktreeClient; exec: Exec; env: Record<string, string | undefined> };
type DaemonWsRepo = { repoRoot: string; baseBranch?: string; baseRef?: string; stateDir: string };
type DaemonWsHooks = {
  delivery?: DaemonDeliveryConfig;
  auth?: E.GitDeliverAuth;
  onFloorHit?: (hits: string[], branch: string, headSha: string) => void;
  bundleMaxBytes?: number;
  revListPageSize?: number;
};
export type DaemonWsDeps = DaemonWsBase & DaemonWsRepo & DaemonWsHooks;
export const daemonWorkspace = (deps: DaemonWsDeps): Workspace => {
  const { client, exec, env, repoRoot, stateDir, delivery, auth, onFloorHit } = deps;
  const bundleMaxBytes = deps.bundleMaxBytes ?? DEFAULT_SYNC_BUNDLE_MAX_BYTES;
  const revListPageSize = Math.max(1, Math.floor(deps.revListPageSize ?? 2000));
  const baseBranch = deps.baseBranch ?? "main";
  const baseRef = deps.baseRef ?? `origin/${baseBranch}`;
  const originMainRef = `refs/remotes/origin/${baseBranch}`;
  const mainFetchSpec = `+refs/heads/${baseBranch}:${originMainRef}`;
  const deliveryCwd = () => (delivery ? dirname(delivery.repo.dir) : stateDir);
  let tmpDirReady = false;
  const [wgit, wctx] = [client.worktreeGit.bind(client), client.worktreeContext.bind(client)];
  const atArgs = ({ cwd, timeoutMs }: At) => ({ cwd, timeoutMs });
  const throwIfDisconnected = (op: string, err: unknown): void => {
    if (err instanceof NetworkWait) throw err;
    if (isDisconnectError(err)) throw new NetworkWait(`worktreeGit:${op}`);
  };
  const noteTamper = (err: unknown, suffix = "") => {
    const r = errReason(err);
    if (r === "config_tampered") delivery?.onTamper?.(`仓库配置被改动${suffix}（${errMsg(err)}）`);
    return r;
  };
  const soft = async <T>(op: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      throwIfDisconnected(op, err);
      if (!isRpcError(err)) throw err;
      const r = noteTamper(err);
      if (r !== undefined && FATAL_REASONS.has(r)) throw err;
      return fallback;
    }
  };
  const gitRes = async <T>(op: string, fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch (err) {
      throwIfDisconnected(op, err);
      return fail(errMsg(err));
    }
  };
  type DoneOp =
    | "merge_base"
    | "abort_merge"
    | "reset_hard"
    | "commit_merge"
    | "install"
    | "release_node_modules";
  const gitOp = <P extends Proto.WorktreeGitParams & { op: DoneOp }>(params: P): Promise<Done> =>
    gitRes(params.op, async () => {
      const r = (await wgit(params)) as { ok: boolean; error?: string };
      return r.ok ? OK : fail(r.error ?? "failed");
    });
  const gitSoft = <P extends Proto.WorktreeGitParams, R>(
    params: P,
    fallback: R,
    pick: (r: Proto.WorktreeGitResultFor<P["op"]>) => R,
  ): Promise<R> => soft(params.op, async () => pick(await wgit(params)), fallback);
  const ctxCall = async <T>(op: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      throwIfDisconnected(op, err);
      throw err;
    }
  };
  const gitDir = (timeoutMs: number, ...args: string[]) =>
    exec(["git", ...E.GIT_SAFE, "--git-dir", delivery?.repo.dir ?? "", ...args], {
      cwd: deliveryCwd(),
      env: E.gitCleanEnv(env, stateDir),
      timeoutMs,
    });
  const gitDeliver = (timeoutMs: number, ...args: string[]) => {
    const pre = [
      ...E.GIT_SAFE,
      ...E.gitDeliverAuthArgs(env, auth),
      "--git-dir",
      delivery?.repo.dir ?? "",
    ];
    return exec(["git", ...pre, ...args], {
      cwd: deliveryCwd(),
      env: E.gitDeliverEnv(env, stateDir, auth),
      timeoutMs,
    });
  };
  const failTamper = (reason: string): Done => {
    delivery?.onTamper?.(reason);
    return fail(reason);
  };
  const checkDeliveryConfig = (): Done => {
    if (!delivery) return OK;
    if (!existsSync(delivery.repo.configPath))
      return failTamper("delivery.git 配置缺失，拒绝带凭据执行");
    const inspected = inspectGitConfig(readFileSync(delivery.repo.configPath, "utf8"), {
      strict: true,
    });
    return !inspected.ok || inspected.hash !== delivery.repo.configHash
      ? failTamper("delivery.git 配置被改动，拒绝带凭据执行")
      : OK;
  };
  const withTempBundle = async <T>(prefix: string, fn: (f: string) => Promise<T>): Promise<T> => {
    const tmpDir = join(stateDir, "tmp");
    if (!tmpDirReady || !existsSync(tmpDir)) {
      await mkdir(tmpDir, { recursive: true, mode: 0o700 });
      tmpDirReady = true;
    }
    const tmpFile = join(tmpDir, `${prefix}-${randomBytes(8).toString("hex")}.bundle`);
    try {
      return await fn(tmpFile);
    } finally {
      await rm(tmpFile, { force: true }).catch(() => undefined);
    }
  };
  const hasCommitInDelivery = async (sha: string, timeoutMs: number) =>
    Boolean(delivery && HEX_SHA.test(sha)) &&
    (await gitDir(timeoutMs, "cat-file", "-e", `${sha}^{commit}`)).code === 0;
  const isAncestorInDelivery = async (a: string, d: string, timeoutMs: number) =>
    Boolean(delivery && HEX_SHA.test(a) && HEX_SHA.test(d)) &&
    (await gitDir(timeoutMs, "merge-base", "--is-ancestor", a, d)).code === 0;
  type BundleSendResult =
    | { kind: "ok" }
    | { kind: "too_large"; size: number }
    | { kind: "error"; out: Out };
  const sendBundleRange = (
    range: readonly string[],
    srcRef: string,
    dstRef: string,
    rangeLabel: string,
    timeoutMs: number,
  ): Promise<BundleSendResult> =>
    withTempBundle("down", async (tmpFile) => {
      const bundled = await gitDir(timeoutMs, "bundle", "create", tmpFile, ...range);
      if (bundled.code !== 0 || bundled.timedOut)
        return {
          kind: "error",
          out: bundled.timedOut
            ? bundled
            : badOut(`增量打包 ${rangeLabel} 失败（已拒绝全量打包）：${bundled.output.trim()}`),
        };
      const info = await stat(tmpFile);
      if (info.size > bundleMaxBytes) return { kind: "too_large", size: info.size };
      const bundleBase64 = (await readFile(tmpFile)).toString("base64");
      await wgit({
        op: "import_bundle",
        repoRoot,
        bundleBase64,
        refs: [{ src: srcRef, dst: dstRef }],
        timeoutMs,
      });
      return { kind: "ok" };
    });
  const listFirstParentCommits = async (
    targetSha: string,
    initialBase: string | null,
    dstRef: string,
    timeoutMs: number,
  ): Promise<Out | string[]> => {
    const rangeSpec = initialBase === null ? targetSha : `${initialBase}..${targetSha}`;
    const countOut = await gitDir(timeoutMs, "rev-list", "--first-parent", "--count", rangeSpec);
    if (countOut.code !== 0 || countOut.timedOut) return countOut;
    const expectedCount = Number(countOut.output.trim());
    if (!Number.isInteger(expectedCount) || expectedCount <= 0)
      return badOut(
        `无法分批同步 ${dstRef}：未找到从 ${initialBase ?? "根提交"} 到 ${targetSha} 的提交序列`,
      );
    const newestFirst: string[] = [];
    let cursor = targetSha;
    while (newestFirst.length < expectedCount) {
      const limit = Math.min(revListPageSize, expectedCount - newestFirst.length);
      const pageRange = initialBase === null ? cursor : `${initialBase}..${cursor}`;
      const rev = await gitDir(
        timeoutMs,
        "rev-list",
        "--first-parent",
        `--max-count=${limit}`,
        pageRange,
      );
      if (rev.code !== 0 || rev.timedOut) return rev;
      const page = trimLines(rev.output);
      if (page.length !== limit || !page.every((sha) => HEX_SHA.test(sha)))
        return badOut(
          `无法分批同步 ${dstRef}：提交序列不完整（期望 ${expectedCount} 条，当前页返回 ${page.length} 条）`,
        );
      newestFirst.push(...page);
      if (newestFirst.length < expectedCount) {
        const oldest = page[page.length - 1];
        if (oldest === undefined) break;
        cursor = `${oldest}^1`;
      }
    }
    const commits = newestFirst.reverse();
    if (
      commits.length !== expectedCount ||
      commits[commits.length - 1] !== targetSha ||
      !commits.every((sha) => HEX_SHA.test(sha))
    )
      return badOut(
        `无法分批同步 ${dstRef}：提交序列校验失败（期望 ${expectedCount} 条且以 ${targetSha} 结尾，实际 ${commits.length} 条）`,
      );
    return commits;
  };
  const stepRefToDaemon = async (
    targetSha: string,
    dstRef: string,
    initialBase: string | null,
    timeoutMs: number,
    initialTooLargeSize?: number,
  ): Promise<Out> => {
    const listed = await listFirstParentCommits(targetSha, initialBase, dstRef, timeoutMs);
    if (!Array.isArray(listed)) return listed;
    const commits = listed;
    const tmpRef = `refs/loop/sync-tmp/${randomBytes(8).toString("hex")}`;
    try {
      let base = initialBase;
      let idx = 0;
      let lastStepSize: number | undefined;
      while (idx < commits.length) {
        const stepOut = await withTempBundle("step-best", (bestFile) =>
          withTempBundle(
            "step-probe",
            async (probeFile): Promise<Out | { nextIdx: number; nextBase: string }> => {
              const probe = async (commitIndex: number): Promise<BundleSendResult> => {
                const sha = commits[commitIndex];
                if (sha === undefined)
                  return { kind: "error", out: badOut(`无效提交索引：${commitIndex}`) };
                const upd = await gitDir(timeoutMs, "update-ref", tmpRef, sha);
                if (upd.code !== 0 || upd.timedOut) return { kind: "error", out: upd };
                const range = base === null ? [tmpRef] : [`^${base}`, tmpRef];
                const bundled = await gitDir(timeoutMs, "bundle", "create", probeFile, ...range);
                if (bundled.code !== 0 || bundled.timedOut)
                  return {
                    kind: "error",
                    out: bundled.timedOut
                      ? bundled
                      : badOut(`分批打包 ${base ?? "root"}..${sha} 失败：${bundled.output.trim()}`),
                  };
                const info = await stat(probeFile);
                if (info.size > bundleMaxBytes) return { kind: "too_large", size: info.size };
                await rename(probeFile, bestFile);
                return { kind: "ok" };
              };

              let lo = idx;
              let hi = commits.length - 1;
              let best = -1;
              let firstTooLargeSize: number | undefined;

              if (idx === 0 && initialTooLargeSize !== undefined) {
                if (hi === idx) firstTooLargeSize = initialTooLargeSize;
                hi -= 1;
              }

              if (lo <= hi) {
                const hasEstimate =
                  lastStepSize !== undefined ||
                  (idx === 0 && initialTooLargeSize !== undefined && initialTooLargeSize > 0);
                const estimatedStep =
                  lastStepSize !== undefined
                    ? lastStepSize
                    : idx === 0 && initialTooLargeSize !== undefined && initialTooLargeSize > 0
                      ? Math.max(
                          1,
                          Math.floor((commits.length * bundleMaxBytes) / initialTooLargeSize),
                        )
                      : 1;
                let step = Math.min(hi - lo + 1, Math.max(1, estimatedStep));
                let usedEstimate = hasEstimate;
                while (lo <= hi) {
                  const candidate = Math.min(hi, lo + step - 1);
                  const res = await probe(candidate);
                  if (res.kind === "error") return res.out;
                  if (res.kind === "ok") {
                    best = candidate;
                    lo = candidate + 1;
                    if (lo > hi) break;
                    step = Math.min(
                      hi - lo + 1,
                      usedEstimate ? Math.max(1, Math.ceil(estimatedStep / 4)) : step * 2,
                    );
                    usedEstimate = false;
                  } else {
                    if (candidate === idx) firstTooLargeSize = res.size;
                    hi = candidate - 1;
                    break;
                  }
                }
              }

              while (lo <= hi) {
                const mid = lo + Math.floor((hi - lo) / 2);
                const res = await probe(mid);
                if (res.kind === "error") return res.out;
                if (res.kind === "ok") {
                  best = mid;
                  lo = mid + 1;
                } else {
                  if (mid === idx) firstTooLargeSize = res.size;
                  hi = mid - 1;
                }
              }

              if (best === -1)
                return badOut(
                  `单次提交 ${commits[idx]} 的同步包体积 ${firstTooLargeSize ?? "未知"} 字节超出上限 ${bundleMaxBytes} 字节`,
                );

              const nextBase = commits[best];
              if (nextBase === undefined) return badOut(`无效提交索引：${best}`);
              const bundleBase64 = (await readFile(bestFile)).toString("base64");
              await wgit({
                op: "import_bundle",
                repoRoot,
                bundleBase64,
                refs: [{ src: tmpRef, dst: dstRef }],
                timeoutMs,
              });
              return { nextIdx: best + 1, nextBase };
            },
          ),
        );
        if ("code" in stepOut) return stepOut;
        lastStepSize = stepOut.nextIdx - idx;
        idx = stepOut.nextIdx;
        base = stepOut.nextBase;
      }
      return okOut();
    } finally {
      await gitDir(Math.max(timeoutMs, 5_000), "update-ref", "-d", tmpRef).catch(() => undefined);
    }
  };
  const syncRefToDaemon = async (
    refName: string,
    targetSha: string,
    prereqRef: string,
    timeoutMs: number,
  ) => {
    if (!delivery) return badOut("delivery.git 未初始化，无法同步代码");
    try {
      const has = await wgit({
        op: "has_commit",
        repoRoot,
        sha: targetSha,
        ref: prereqRef,
        timeoutMs,
      });
      if (has.exists) {
        const anc =
          has.refSha !== null &&
          (has.isAncestor === true ||
            (has.isAncestor === undefined &&
              (await isAncestorInDelivery(targetSha, has.refSha, timeoutMs))));
        if (!(prereqRef === refName && (has.refSha === targetSha || anc)))
          await wgit({
            op: "import_bundle",
            repoRoot,
            refs: [{ src: targetSha, dst: refName }],
            timeoutMs,
          });
        return okOut();
      }
      const allowSeed = has.refSha === null && isVirtualRepoRoot(repoRoot);
      if (
        !allowSeed &&
        (has.refSha === null || !(await hasCommitInDelivery(has.refSha, timeoutMs)))
      )
        return badOut(
          `无法增量同步 ${refName}：daemon 仓库当前基准引用 ${prereqRef}（${has.refSha ?? "缺失"}）不在控制面 delivery.git 中，已拒绝全量打包；请重新同步 daemon 仓库基准`,
        );
      const range = allowSeed ? [refName] : [`^${has.refSha}`, refName];
      const sent = await sendBundleRange(
        range,
        refName,
        refName,
        `${has.refSha}..${refName}`,
        timeoutMs,
      );
      if (sent.kind === "ok") return okOut();
      if (sent.kind === "error") return sent.out;
      if (refName === prereqRef)
        return await stepRefToDaemon(targetSha, prereqRef, has.refSha, timeoutMs, sent.size);
      const tooLargeOut = (size: number) =>
        badOut(`同步包体积 ${size} 字节超出上限 ${bundleMaxBytes} 字节`);
      const mainRev = await gitDir(timeoutMs, ...REV_QUIET, `${prereqRef}^{commit}`);
      if (mainRev.timedOut) return mainRev;
      if (mainRev.code !== 0) return tooLargeOut(sent.size);
      const mainSha = mainRev.output.trim();
      const mainAlreadyOnDaemon =
        has.refSha === mainSha ||
        (has.refSha !== null && (await isAncestorInDelivery(mainSha, has.refSha, timeoutMs)));
      if (mainAlreadyOnDaemon) return tooLargeOut(sent.size);
      const stepped = await stepRefToDaemon(mainSha, prereqRef, has.refSha, timeoutMs);
      if (stepped.code !== 0 || stepped.timedOut) return stepped;
      if (targetSha === mainSha || (await isAncestorInDelivery(targetSha, mainSha, timeoutMs))) {
        await wgit({
          op: "import_bundle",
          repoRoot,
          refs: [{ src: targetSha, dst: refName }],
          timeoutMs,
        });
        return okOut();
      }
      const branchSent = await sendBundleRange(
        [`^${mainSha}`, refName],
        refName,
        refName,
        `${mainSha}..${refName}`,
        timeoutMs,
      );
      if (branchSent.kind === "ok") return okOut();
      if (branchSent.kind === "too_large") return tooLargeOut(branchSent.size);
      return branchSent.out;
    } catch (err) {
      throwIfDisconnected("sync_ref", err);
      return badOut(errMsg(err));
    }
  };
  const fetchAndSync = async (
    spec: string,
    targetRef: string,
    prereqRef: string,
    timeoutMs: number,
  ) => {
    const valid = checkDeliveryConfig();
    if (!valid.ok) return badOut(valid.error);
    const fetched = await gitDeliver(timeoutMs, "fetch", "origin", spec);
    if (fetched.code !== 0 || fetched.timedOut) return fetched;
    const rev = await gitDir(timeoutMs, "rev-parse", "--verify", `${targetRef}^{commit}`);
    return rev.code !== 0 || rev.timedOut
      ? rev
      : syncRefToDaemon(targetRef, rev.output.trim(), prereqRef, timeoutMs);
  };
  const fetchMain: Workspace["fetchMain"] = (at) =>
    withRepoLock(repoRoot, async () =>
      !delivery
        ? badOut("delivery.git 未初始化，无法拉取主分支")
        : fetchAndSync(mainFetchSpec, originMainRef, originMainRef, at.timeoutMs),
    );
  const fetchPrBranch: Workspace["fetchPrBranch"] = (at, branch, localName, sha) =>
    withRepoLock(repoRoot, async () => {
      const res = resolvePrFetch(branch, localName, sha);
      if (!res.ok) return badOut(res.error);
      if (!delivery) return badOut("delivery.git 未初始化，无法拉取 PR 分支");
      return fetchAndSync(
        `+${res.source}:${res.stageRef}`,
        res.stageRef,
        originMainRef,
        at.timeoutMs,
      );
    });
  const push: Workspace["push"] = async (at, branch) => {
    if (!delivery) return badOut("delivery.git 未初始化，无法推送");
    const valid = checkDeliveryConfig();
    if (!valid.ok) return badOut(valid.error);
    let exported: Awaited<ReturnType<WorktreeClient["worktreeGit"]>> & { op: "export_bundle" };
    try {
      exported = await wgit({ op: "export_bundle", ...atArgs(at), baseRef });
    } catch (err) {
      throwIfDisconnected("export_bundle", err);
      noteTamper(err, "，未推送");
      return badOut(errMsg(err));
    }
    if (!HEX_SHA.test(exported.headSha)) return badOut(`导出的提交 SHA 非法：${exported.headSha}`);
    if (exported.bundleBase64 !== "") {
      const bytes = Buffer.from(exported.bundleBase64, "base64");
      if (bytes.byteLength === 0) return badOut("导出的 git bundle 为空");
      if (bytes.byteLength > WORKTREE_BUNDLE_MAX_BYTES)
        return badOut(
          `导出的 git bundle 体积 ${bytes.byteLength} 字节超出上限 ${WORKTREE_BUNDLE_MAX_BYTES} 字节`,
        );
      const imported = await withTempBundle("up", async (tmpFile) => {
        await writeFile(tmpFile, bytes, { mode: 0o600 });
        let verified = await gitDir(at.timeoutMs, "bundle", "verify", tmpFile);
        if (verified.code !== 0 && !verified.timedOut) {
          const refreshed = await withRepoLock(repoRoot, () =>
            gitDeliver(at.timeoutMs, "fetch", "origin", mainFetchSpec),
          );
          if (refreshed.code === 0 && !refreshed.timedOut)
            verified = await gitDir(at.timeoutMs, "bundle", "verify", tmpFile);
        }
        return verified.code !== 0 || verified.timedOut
          ? verified
          : gitDir(at.timeoutMs, "bundle", "unbundle", tmpFile);
      });
      if (imported.code !== 0 || imported.timedOut) return imported;
    }
    if (!(await hasCommitInDelivery(exported.headSha, at.timeoutMs)))
      return badOut(`解包后在 delivery.git 中找不到提交 ${exported.headSha}`);
    const ref = `refs/loop/${branch.replace(/[^A-Za-z0-9._/-]/g, "_")}`;
    const updated = await gitDir(at.timeoutMs, "update-ref", ref, exported.headSha);
    if (updated.code !== 0 || updated.timedOut) return updated;
    if ((await gitDir(at.timeoutMs, ...REV_QUIET, `${originMainRef}^{commit}`)).code === 0) {
      const diff = await gitDir(
        at.timeoutMs,
        ...DIFF_NAMES,
        `${originMainRef}...${exported.headSha}`,
      );
      if (diff.code === 0) {
        const hits = floorHits(trimLines(diff.output));
        if (hits.length > 0) onFloorHit?.(hits, branch, exported.headSha);
      }
    }
    const stillClean = checkDeliveryConfig();
    return !stillClean.ok
      ? badOut(stillClean.error)
      : gitDeliver(at.timeoutMs, "push", "origin", `${exported.headSha}:refs/heads/${branch}`);
  };
  type RangeOp = "diff" | "changed_files" | "log" | "commit_subjects";
  const gitRangeQuery = async <T extends { truncated?: boolean | undefined }>(
    op: RangeOp,
    base: string,
    fn: () => Promise<T>,
  ) => {
    try {
      const r = await fn();
      if (r.truncated)
        throw new Blocked(`worktreeGit:${op} output truncated（输出超过上限，无法安全继续）`);
      return r;
    } catch (err) {
      if (err instanceof Blocked) throw err;
      throwIfDisconnected(op, err);
      if (!isRpcError(err)) throw err;
      const r = noteTamper(err);
      if (r === "not_found")
        throw new Blocked(`worktreeGit:${op} 基线引用 ${base} 不可用：${errMsg(err)}`);
      if (r !== undefined && FATAL_REASONS.has(r)) throw err;
      return null;
    }
  };
  const gitRangeText = async (op: "diff" | "log" | "commit_subjects", at: At, base: string) =>
    (await gitRangeQuery(op, base, () => wgit({ op, ...atArgs(at), base })))?.output ?? "";
  return {
    fetchMain,
    fetchPrBranch,
    push,
    head: (at) =>
      gitRes("head", async () => {
        const r = await wgit({ op: "head", ...atArgs(at) });
        return r.ok ? { ok: true as const, sha: r.sha } : fail(r.error);
      }),
    diff: (at, base) => gitRangeText("diff", at, base),
    changedFiles: async (at, base, filter) => {
      const p = {
        op: "changed_files" as const,
        ...atArgs(at),
        base,
        ...(filter ? { filter } : {}),
      };
      return (await gitRangeQuery("changed_files", base, () => wgit(p)))?.files ?? [];
    },
    log: (at, base) => gitRangeText("log", at, base),
    commitSubjects: (at, base) => gitRangeText("commit_subjects", at, base),
    snapshot: (at) =>
      gitSoft(
        { op: "snapshot", ...atArgs(at) },
        `snapshot-error:${randomBytes(8).toString("hex")}\n`,
        (r) => r.snapshot,
      ),
    status: (at) =>
      gitRes("status", async () => {
        const r = await wgit({ op: "status", ...atArgs(at) });
        return r.ok ? { ok: true as const, porcelain: r.porcelain } : fail(r.error);
      }),
    checkpoint: (at, message) =>
      gitSoft({ op: "checkpoint", ...atArgs(at), message }, undefined, () => undefined),
    mergeInProgress: (at) =>
      gitSoft({ op: "merge_state", ...atArgs(at) }, false, (r) => r.inProgress),
    mergeMain: (at, base) => gitOp({ op: "merge_base", ...atArgs(at), base }),
    abortMerge: (at) => gitOp({ op: "abort_merge", ...atArgs(at) }),
    resetHard: (at, sha) => gitOp({ op: "reset_hard", ...atArgs(at), sha }),
    isAncestor: (at, ref) =>
      gitSoft({ op: "is_ancestor", ...atArgs(at), ref }, false, (r) => r.isAncestor),
    unmergedFiles: (at) =>
      gitSoft({ op: "merge_state", ...atArgs(at) }, [], (r) => r.unmergedFiles),
    theirCommits: (at, preMergeSha, base, files) =>
      gitSoft(
        { op: "their_commits", ...atArgs(at), preMergeSha, base, files },
        [],
        (r) => r.subjects,
      ),
    conflictMarkers: async (at, files) => {
      if (files.length === 0) return { kind: "clean" };
      try {
        const r = await wgit({ op: "conflict_markers", ...atArgs(at), files });
        if (r.kind === "clean") return { kind: "clean" };
        return r.kind === "found"
          ? { kind: "found", files: r.files }
          : { kind: "error", output: r.output };
      } catch (err) {
        throwIfDisconnected("conflict_markers", err);
        return { kind: "error", output: errMsg(err) };
      }
    },
    stage: (at, files) =>
      files.length === 0
        ? Promise.resolve()
        : gitSoft({ op: "stage", ...atArgs(at), files }, undefined, () => undefined),
    commitMerge: (at) => gitOp({ op: "commit_merge", ...atArgs(at) }),
    conflictProbe: (at, base) =>
      soft("conflict_probe", async () => {
        const f = await fetchMain(at);
        return f.code !== 0 || f.timedOut
          ? []
          : (await wgit({ op: "conflict_probe", ...atArgs(at), base })).files;
      }, []),
    install: async (at, runKey, argv) => {
      const own = argv !== undefined && argv.join(" ") !== "bun install";
      if (own && client.capabilities.worktreeExecPrograms !== true)
        return fail(V.TOO_OLD_TO_INSTALL);
      try {
        const r = await wgit({
          op: "install",
          ...atArgs(at),
          ...(runKey ? { runKey } : {}),
          ...(own ? { argv: argv as [string, ...string[]] } : {}),
        });
        return r.ok ? OK : fail(r.error);
      } catch (err) {
        throwIfDisconnected("install", err);
        return fail(own && isNotAllowed(err) ? V.notAllowedText(argv[0] ?? "") : errMsg(err));
      }
    },
    nodeModulesDirs: (at) =>
      gitSoft(
        { op: "node_modules_dirs", ...atArgs(at) },
        { ok: false as const, reason: "status_failed" as const },
        (r) =>
          r.ok ? { ok: true as const, dirs: r.dirs } : { ok: false as const, reason: r.reason },
      ),
    releaseNodeModules: (at, dirs) =>
      dirs.length === 0
        ? Promise.resolve(OK)
        : gitOp({ op: "release_node_modules", ...atArgs(at), dirs }),
    freeKb: (at) =>
      wgit({ op: "free_kb", ...atArgs(at) }).then(
        (r) => r.freeKb ?? undefined,
        () => undefined,
      ),
    remove: async (at, worktree, branches, options) => {
      try {
        const opts = {
          ...(options?.force === true ? { force: true } : {}),
          ...(options?.runKey !== undefined ? { runKey: options.runKey } : {}),
          ...(options?.contextScope !== undefined ? { contextScope: options.contextScope } : {}),
        };
        const keep = branches.filter((b) => b.startsWith("worktree-"));
        return (
          await wgit({
            op: "remove",
            repoRoot,
            worktree,
            branches: keep,
            ...opts,
            timeoutMs: at.timeoutMs,
          })
        ).status;
      } catch (err) {
        throwIfDisconnected("remove", err);
        return "failed";
      }
    },
    configClean: async () => checkDeliveryConfig(),
    verify: (at, runKey, argv) =>
      client.worktreeVerify({ ...atArgs(at), runKey, argv }).catch((err) => ({
        code: 1,
        output: errMsg(err),
        timedOut: false,
        ...(isDisconnectError(err) ? { disconnected: true } : {}),
        ...(isNotAllowed(err) ? { notAllowed: argv[0] } : {}),
      })),
    stageContext: (scope, files) =>
      ctxCall("stage_context", async () => (await wctx({ op: "stage", scope, files })).dir),
    cleanContext: (scope) =>
      ctxCall("clean_context", async () => void (await wctx({ op: "clean", scope }))),
    readText: (cwd, relPath) =>
      ctxCall("read_text", async () => {
        const r = await wctx({ op: "read_text", cwd, path: relPath });
        if (r.truncated) throw new Error(`文件过大已被截断，无法完整读取：${relPath}`);
        return r.content;
      }),
    checkPaths: (cwd, paths) =>
      ctxCall("check_paths", async () => {
        const out: Record<string, boolean> = {};
        const [reqs, uniqueWire, seen] = [
          [] as { original: string; wire: string }[],
          [] as string[],
          new Set<string>(),
        ];
        for (const path of paths) {
          if (!isSafeCheckPath(path)) {
            out[path] = false;
            continue;
          }
          const wire = isWorktreeRootPath(path) ? "." : path;
          reqs.push({ original: path, wire });
          if (!seen.has(wire)) {
            seen.add(wire);
            uniqueWire.push(wire);
          }
        }
        const checked: Record<string, boolean> = {};
        for (let i = 0; i < uniqueWire.length; i += 256) {
          const batch = await wctx({ op: "check_paths", cwd, paths: uniqueWire.slice(i, i + 256) });
          Object.assign(checked, batch.exists);
        }
        for (const { original, wire } of reqs) out[original] = checked[wire] === true;
        return out;
      }),
  };
};
