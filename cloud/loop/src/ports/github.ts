import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { deliverEnv, ensureGhDirs, ghEnv } from "../env.ts";
import type { SecretKind } from "../secrets.ts";
import type { Exec, ExecResult } from "../types.ts";
import type { At, Failed, Forge } from "./forge.ts";
import * as F from "./forge.ts";

export { CI_SETTLE_WINDOW_MS, type CiSettleOptions, evaluateCiStatus } from "./forge.ts";
export const parseActionsUrl = (url: string | null): { runId?: string; jobId?: string } => {
  const m = url?.match(/\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/);
  return m ? { ...(m[1] ? { runId: m[1] } : {}), ...(m[2] ? { jobId: m[2] } : {}) } : {};
};
export const isCleanStatusError = (error: string): boolean =>
  /is in clean status/i.test(error) && error.includes("enablePullRequestAutoMerge");
type ObservedEntry = { firstSeenAt: number; lastCount: number };
type ObservedChecks = Map<string, ObservedEntry>;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/;
const PR_SEG = /^[A-Za-z0-9._-]+$/;
const PrStateSchema = z.enum(["OPEN", "CLOSED", "MERGED"]);
const PrStateView = z.object({ state: PrStateSchema });
const PrMergeView = z.object({
  state: PrStateSchema,
  mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
});
const AutoMergeView = z.object({ autoMergeRequest: z.unknown().nullable() });
const MERGE_MAP = {
  MERGEABLE: "mergeable",
  CONFLICTING: "conflicting",
  UNKNOWN: "unknown",
} as const;
const OpenPrsSchema = z.array(
  z.object({
    number: z.number().int(),
    ...F.zodFields(["headRefName", "headRefOid", "baseRefName"] as const, z.string()),
    ...F.zodFields(["isDraft", "isCrossRepository"] as const, z.boolean()),
    author: z.object({ login: z.string() }).nullable(),
    title: z.string().default(""),
    body: z.string().nullable().default(""),
  }),
);
const PrHeadSchema = z.object({
  ...F.zodFields(["headRefOid", "baseRefName"] as const, z.string().min(1)),
  state: PrStateSchema,
  isDraft: z.boolean(),
});
const recordObserved = (obs: ObservedChecks, key: string, entry: ObservedEntry) => {
  if (obs.size >= 500 && !obs.has(key)) {
    const oldest = obs.keys().next().value;
    if (oldest !== undefined) obs.delete(oldest);
  }
  obs.set(key, entry);
};
const failed = (cmd: string, d: ExecResult): Failed =>
  F.fail(d.timedOut ? `${cmd} 超时。` : `${cmd} 失败（exit ${d.code}）：${d.output.trim()}`);
const rawFailed = (cmd: string, d: Pick<ExecResult, "output" | "timedOut">): Failed =>
  F.fail(d.timedOut ? `${cmd} 超时。` : d.output);
const findUrl = (text: string) =>
  text
    .split("\n")
    .reverse()
    .find((l) => /^https:\/\/\S+$/.test(l.trim()))
    ?.trim();
const parsePrUrl = (url: string): { owner: string; repo: string; number: string } | null => {
  try {
    const p = new URL(url.trim());
    if (p.protocol !== "https:") return null;
    const [, owner, repo, number] =
      p.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/) ?? [];
    if (!owner || !repo || !number || [owner, repo].some((s) => s === "." || s === ".."))
      return null;
    return PR_SEG.test(owner) && PR_SEG.test(repo) ? { owner, repo, number } : null;
  } catch {
    return null;
  }
};
type GhRuntime = {
  exec: Exec;
  env: Record<string, string | undefined>;
  repo?: string;
  stateDir?: string;
};
type GhHooks = {
  onRedact?: (kinds: SecretKind[]) => void;
  now?: () => number;
  ciSettleWindowMs?: number;
};
export type GhDeps = GhRuntime & GhHooks;
export const githubForge = (deps: GhDeps): Forge => {
  const { exec, env, repo, stateDir, onRedact, now, ciSettleWindowMs } = deps;
  const observedChecks: ObservedChecks = new Map();
  const sanitizeText = (t: string) => F.sanitizeOutbound(t, onRedact).text;
  const run = (at: At, argv: string[]) => {
    const addRepo =
      repo !== undefined && argv[0] === "gh" && argv[1] !== "api" && !argv.includes("--repo");
    return exec(addRepo ? [...argv, "--repo", repo] : argv, {
      cwd: stateDir !== undefined && repo !== undefined ? ensureGhDirs(stateDir).cwd : at.cwd,
      env: stateDir !== undefined ? ghEnv(env, stateDir) : deliverEnv(env),
      timeoutMs: at.timeoutMs,
    });
  };
  const runOk = async (at: At, cmd: string, argv: string[], raw = false) => {
    const done = await run(at, argv);
    return done.timedOut || done.code !== 0
      ? raw
        ? rawFailed(cmd, done)
        : failed(cmd, done)
      : F.OK;
  };
  const viewJson = async <T>(at: At, argv: string[], schema: z.ZodType<T>, cmd: string) => {
    const done = await run(at, argv);
    if (done.timedOut || done.code !== 0) return failed(cmd, done);
    try {
      return { ok: true as const, value: schema.parse(JSON.parse(done.output)) };
    } catch (e) {
      return F.fail(`${cmd} 返回无法解析的 JSON：${F.errMsg(e)}`);
    }
  };
  const prView = <T>(at: At, pr: string, fields: string, schema: z.ZodType<T>) =>
    viewJson(at, ["gh", "pr", "view", pr, "--json", fields], schema, "gh pr view");
  const withTempFile = async <T>(filePath: string, text: string, fn: (p: string) => Promise<T>) => {
    writeFileSync(filePath, text, { mode: 0o600 });
    chmodSync(filePath, 0o600);
    try {
      return await fn(filePath);
    } finally {
      rmSync(filePath, { force: true });
    }
  };
  const withBodyFile = async <T>(
    bodyOrPath: string | { body: string },
    fn: (p: string) => Promise<T>,
  ) => {
    if (typeof bodyOrPath !== "string") {
      const base = stateDir !== undefined ? join(stateDir, "tmp") : tmpdir();
      mkdirSync(base, { recursive: true, mode: 0o700 });
      const tmp = join(base, `comment-${randomBytes(8).toString("hex")}.md`);
      return withTempFile(tmp, sanitizeText(bodyOrPath.body), fn);
    }
    if (!existsSync(bodyOrPath)) return fn(bodyOrPath);
    const clean = F.sanitizeOutbound(readFileSync(bodyOrPath, "utf8"), onRedact);
    return clean.redacted ? withTempFile(`${bodyOrPath}.redacted`, clean.text, fn) : fn(bodyOrPath);
  };
  const urlResult = async (at: At, cmd: string, argv: string[]) => {
    const done = await run(at, argv);
    const url = findUrl(done.output);
    return done.timedOut || done.code !== 0 || !url
      ? rawFailed(cmd, done)
      : { ok: true as const, url };
  };
  const prFor = (at: At, branch: string) =>
    urlResult(at, "gh pr view", ["gh", "pr", "view", branch, "--json", "url", "--jq", ".url"]);
  return {
    prFor,
    createPr: (at, input) =>
      withBodyFile(input.bodyPath, (path) => {
        const head = ["gh", "pr", "create", "--base", input.base, "--head", input.head];
        return urlResult(at, "gh pr create", [
          ...head,
          "--title",
          sanitizeText(input.title),
          "--body-file",
          path,
        ]);
      }),
    async editPr(at, pr, input) {
      const ref = pr.trim();
      if (!ref) return F.fail("PR 地址或引用为空，无法更新 PR。");
      let url = ref;
      if (!ref.includes("://")) {
        const found = await prFor(at, ref);
        if (!found.ok) {
          const detail = found.error.trim();
          return F.fail(
            detail ? `无法获取 PR 地址（${ref}）：${detail}` : `无法获取 PR 地址（${ref}）。`,
          );
        }
        url = found.url;
      }
      const target = parsePrUrl(url);
      if (!target) return F.fail(`无法解析 PR 地址：${url}`);
      const ep = `repos/${target.owner}/${target.repo}/pulls/${target.number}`;
      return withBodyFile(input.bodyPath, (path) => {
        const fields = ["-f", `title=${sanitizeText(input.title)}`, "-F", `body=@${path}`];
        return runOk(at, "gh api", ["gh", "api", "-X", "PATCH", ep, ...fields], true);
      });
    },
    async prState(at, pr) {
      const r = await prView(at, pr, "state", PrStateView);
      return r.ok ? { ok: true, state: r.value.state } : r;
    },
    async prMergeStatus(at, pr) {
      const r = await prView(at, pr, "state,mergeable", PrMergeView);
      if (!r.ok) return r;
      if (r.value.state === "MERGED") return { ok: true, status: "merged" };
      if (r.value.state === "CLOSED") return { ok: true, status: "closed" };
      return { ok: true, status: MERGE_MAP[r.value.mergeable] };
    },
    async ciStatus(at, pr, headSha, required, options) {
      const r = await prView(at, pr, "headRefOid,statusCheckRollup", F.PrChecksViewSchema);
      if (!r.ok) return r;
      const [req, nowMs] = [required ?? F.DEFAULT_CI_CHECKS, (now ?? Date.now)()];
      const validSince = options?.sinceMs !== undefined && Number.isFinite(options.sinceMs);
      const [sinceMs, actualHead] = [
        validSince ? options.sinceMs : undefined,
        r.value.headRefOid ?? null,
      ];
      if (headSha && actualHead !== headSha) {
        const expectedKey = `${pr}@${headSha}`;
        if (!observedChecks.has(expectedKey))
          recordObserved(observedChecks, expectedKey, {
            firstSeenAt: sinceMs ?? nowMs,
            lastCount: 0,
          });
        return { ok: true, status: F.evaluateCiStatus(r.value, req, headSha) };
      }
      const key = actualHead !== null ? `${pr}@${actualHead}` : null;
      const prev = key !== null ? observedChecks.get(key) : undefined;
      const pushedAtMs = sinceMs ?? prev?.firstSeenAt;
      const prevCount = prev !== undefined ? { previousCheckCount: prev.lastCount } : {};
      const windowMs = ciSettleWindowMs ?? F.CI_SETTLE_WINDOW_MS;
      const settle =
        pushedAtMs !== undefined ? { ...prevCount, pushedAtMs, nowMs, windowMs } : undefined;
      const status = F.evaluateCiStatus(r.value, req, headSha, settle);
      if (key !== null) {
        const lastCount = F.countDistinctChecks(r.value);
        recordObserved(observedChecks, key, { firstSeenAt: pushedAtMs ?? nowMs, lastCount });
      }
      return { ok: true, status };
    },
    failedLogs: (at, failedItems, maxLogChars) =>
      F.collectFailedLogs(failedItems, async (check) => {
        const { runId, jobId } = parseActionsUrl(check.detailsUrl);
        const tries = [
          ...(jobId !== undefined ? [["gh", "run", "view", "--job", jobId, "--log-failed"]] : []),
          ...(runId !== undefined ? [["gh", "run", "view", runId, "--log-failed"]] : []),
        ];
        if (tries.length === 0) return "（无 GitHub Actions job/run 链接，无法拉取日志）";
        let [lastCode, lastOut] = [1, ""];
        for (const argv of tries) {
          const done = await run(at, argv);
          if (!done.timedOut && done.code === 0 && done.output.trim() !== "")
            return F.formatLogFence(done.output, maxLogChars ?? F.MAX_CI_LOG_CHARS);
          lastCode = done.code;
          if (done.output.trim() !== "") lastOut = done.output.trim();
        }
        return `（获取失败日志失败：${lastOut || `exit ${lastCode}`}）`;
      }),
    rerunFailed: (at, failedItems, budget) =>
      F.runReruns(
        failedItems,
        budget,
        (url) => parseActionsUrl(url).runId,
        "失败项没有 GitHub Actions 运行链接，无法重新运行。",
        (runId) => runOk(at, `gh run rerun ${runId}`, ["gh", "run", "rerun", runId, "--failed"]),
      ),
    comment: (at, pr, bodyOrPath) =>
      withBodyFile(bodyOrPath, (path) =>
        runOk(at, "gh pr comment", ["gh", "pr", "comment", pr, "--body-file", path]),
      ),
    autoMerge: (at, pr, on) => {
      const cmd = on ? "gh pr merge --auto --squash" : "gh pr merge --disable-auto";
      const flags = on ? ["--auto", "--squash"] : ["--disable-auto"];
      return runOk(at, cmd, ["gh", "pr", "merge", pr, ...flags]);
    },
    async autoMergeOn(at, pr) {
      const r = await prView(at, pr, "autoMergeRequest", AutoMergeView);
      return r.ok ? { ok: true, enabled: r.value.autoMergeRequest != null } : r;
    },
    async changedPaths(at, pr) {
      const done = await run(at, ["gh", "pr", "diff", pr, "--name-only"]);
      return done.timedOut || done.code !== 0
        ? failed("gh pr diff", done)
        : {
            ok: true,
            paths: done.output
              .split("\n")
              .map((l) => l.trim())
              .filter(Boolean),
          };
    },
    async openPrs(at) {
      const fields =
        "number,headRefName,headRefOid,baseRefName,isDraft,isCrossRepository,author,title,body";
      const argv = ["gh", "pr", "list", "--state", "open", "--limit", "1000", "--json", fields];
      const r = await viewJson(at, argv, OpenPrsSchema, "gh pr list");
      if (!r.ok) return r;
      if (r.value.length >= 1000)
        return F.fail("gh pr list reached its limit of 1000 pull requests");
      const prs = r.value.map((p) =>
        F.openPr(
          p.number,
          p.headRefName,
          p.headRefOid,
          p.baseRefName,
          p.isDraft,
          p.isCrossRepository,
          p.author?.login ?? "",
          p.title,
          p.body ?? "",
        ),
      );
      return { ok: true, prs };
    },
    async authorPermission(at, login) {
      if (!LOGIN.test(login)) return F.fail(`不是有效的 GitHub 用户名：${login}`);
      const ep = `repos/${repo ?? "{owner}/{repo}"}/collaborators/${login}/permission`;
      const done = await run(at, ["gh", "api", ep, "--jq", ".permission"]);
      const perm = done.output.trim();
      return done.timedOut || done.code !== 0 || !perm
        ? failed("gh api permission", done)
        : { ok: true, permission: perm };
    },
    mergeAt: async (at, pr, sha) =>
      F.checkSha(sha) ??
      (await runOk(at, "gh pr merge", [
        "gh",
        "pr",
        "merge",
        pr,
        "--squash",
        "--match-head-commit",
        sha,
      ])),
    async prHead(at, pr) {
      const r = await prView(at, pr, "headRefOid,state,isDraft,baseRefName", PrHeadSchema);
      return r.ok
        ? F.okHead(r.value.headRefOid, r.value.state, r.value.isDraft, r.value.baseRefName)
        : r;
    },
    cancelPipeline: async () => F.OK,
  };
};
