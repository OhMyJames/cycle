// The forge over `gh` (CYC-477, CYC-478). When `stateDir` and `repo` are configured, every `gh` runs in an empty
// `<stateDir>/gh-cwd` directory with minimal `ghEnv` and explicit `--repo <owner/name>`. Outbound PR bodies and
// comments pass through `redactSecrets`.
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { deliverEnv, ensureGhDirs, ghEnv } from "../env.ts";
import { redactSecrets, type SecretKind } from "../secrets.ts";
import type { Exec } from "../types.ts";
import {
  type At,
  type CiCheckItem,
  type CiCheckStatus,
  type CiStatus,
  DEFAULT_CI_CHECKS,
  type Failed,
  type Forge,
  type OpenPr,
  type ReadAutoMergeResult,
  type ReadCiStatusResult,
  type ReadPrMergeStatusResult,
  type ReadPrStateResult,
} from "./forge.ts";

const RollupEntrySchema = z.object({
  __typename: z.string().optional(),
  name: z.string().optional(),
  status: z.string().optional(),
  conclusion: z.string().nullable().optional(),
  detailsUrl: z.string().nullable().optional(),
  startedAt: z.string().nullable().optional(),
  completedAt: z.string().nullable().optional(),
  context: z.string().optional(),
  state: z.string().optional(),
  targetUrl: z.string().nullable().optional(),
});

const PrChecksViewSchema = z.object({
  headRefOid: z.string().nullable().optional(),
  statusCheckRollup: z.array(RollupEntrySchema).nullable().optional(),
});

type RollupEntry = z.infer<typeof RollupEntrySchema>;

const classifyEntry = (
  name: string,
  entry: RollupEntry,
  options: { allowSkippedOrNeutral?: boolean } = {},
): CiCheckItem => {
  const detailsUrl = entry.detailsUrl ?? entry.targetUrl ?? null;
  const isStatusContext =
    entry.__typename === "StatusContext" ||
    (entry.state !== undefined && entry.status === undefined);
  if (isStatusContext) {
    const state = (entry.state ?? "").toUpperCase();
    if (state === "SUCCESS") return { name, status: "passed", rawState: state, detailsUrl };
    if (state === "PENDING" || state === "EXPECTED" || state === "")
      return { name, status: "pending", rawState: state || "PENDING", detailsUrl };
    return { name, status: "failed", rawState: state, detailsUrl };
  }
  const status = (entry.status ?? "").toUpperCase();
  const conclusion = (entry.conclusion ?? "").toUpperCase();
  if (status !== "COMPLETED") {
    return { name, status: "pending", rawState: status || "PENDING", detailsUrl };
  }
  if (
    conclusion === "SUCCESS" ||
    (options.allowSkippedOrNeutral === true &&
      (conclusion === "SKIPPED" || conclusion === "NEUTRAL"))
  ) {
    return { name, status: "passed", rawState: conclusion, detailsUrl };
  }
  return { name, status: "failed", rawState: conclusion || "UNKNOWN", detailsUrl };
};

/** How long after a push (or first observation of a head) a changing check count keeps CI pending. */
export const CI_SETTLE_WINDOW_MS = 30_000;

export type CiSettleOptions = {
  /** Number of distinct checks seen on the previous poll for this head commit. */
  previousCheckCount?: number | undefined;
  /** Epoch ms when the commit was pushed (or first observed). */
  pushedAtMs?: number | undefined;
  /** Current epoch ms (defaults to Date.now()). */
  nowMs?: number | undefined;
  /** Window after `pushedAtMs` during which an unstable check count stays pending. */
  windowMs?: number | undefined;
};

const isCheckCountSettling = (
  currentCheckCount: number,
  settle: CiSettleOptions | undefined,
): boolean => {
  if (settle === undefined) return false;
  const windowMs = settle.windowMs ?? CI_SETTLE_WINDOW_MS;
  if (windowMs <= 0) return false;
  const nowMs = settle.nowMs ?? Date.now();
  const inWindow =
    settle.pushedAtMs === undefined ||
    (nowMs >= settle.pushedAtMs && nowMs - settle.pushedAtMs < windowMs);
  if (!inWindow) return false;
  if (settle.previousCheckCount !== undefined) {
    return settle.previousCheckCount !== currentCheckCount;
  }
  return settle.pushedAtMs !== undefined;
};

const countDistinctChecks = (view: z.infer<typeof PrChecksViewSchema>): number => {
  const names = new Set<string>();
  for (const entry of view.statusCheckRollup ?? []) {
    const name = entry.name ?? entry.context;
    if (name !== undefined && name !== "") names.add(name);
  }
  return names.size;
};

const isNewerEntry = (candidate: RollupEntry, current: RollupEntry): boolean => {
  const cStart = candidate.startedAt ?? "";
  const curStart = current.startedAt ?? "";
  if (cStart !== "" && curStart !== "") {
    if (cStart !== curStart) return cStart > curStart;
    const cEnd = candidate.completedAt ?? "";
    const curEnd = current.completedAt ?? "";
    if (cEnd !== curEnd) return cEnd > curEnd;
    return true;
  }
  if (cStart === "" && curStart !== "") {
    // A queued re-run has no startedAt yet and is newer than an already-completed older attempt.
    return (candidate.status ?? "").toUpperCase() !== "COMPLETED";
  }
  if (cStart !== "" && curStart === "") {
    return (current.status ?? "").toUpperCase() === "COMPLETED";
  }
  return true;
};

/** Evaluates `gh pr view --json headRefOid,statusCheckRollup` output against required and head-reported CI checks. */
export const evaluateCiStatus = (
  view: z.infer<typeof PrChecksViewSchema>,
  requiredChecks: readonly string[] = DEFAULT_CI_CHECKS,
  expectedHeadSha?: string,
  settle?: CiSettleOptions,
): CiStatus => {
  const headSha = view.headRefOid ?? null;
  if (expectedHeadSha !== undefined && expectedHeadSha !== "" && headSha !== expectedHeadSha) {
    const checks: CiCheckItem[] = requiredChecks.map((name) => ({
      name,
      status: "pending",
      rawState: "STALE_HEAD",
      detailsUrl: null,
    }));
    return { state: "pending", headSha, checks, failed: [], pending: checks };
  }

  const latestByName = new Map<string, RollupEntry>();
  for (const entry of view.statusCheckRollup ?? []) {
    const name = entry.name ?? entry.context;
    if (name === undefined || name === "") continue;
    const existing = latestByName.get(name);
    if (existing === undefined || isNewerEntry(entry, existing)) {
      latestByName.set(name, entry);
    }
  }

  const checks: CiCheckItem[] = requiredChecks.map((name) => {
    const entry = latestByName.get(name);
    if (entry === undefined) {
      return { name, status: "pending", rawState: "MISSING", detailsUrl: null };
    }
    return classifyEntry(name, entry);
  });

  // Any other check reported on this head also counts (e.g. path-filtered `build`): an absent one never waits,
  // SUCCESS / SKIPPED / NEUTRAL pass, an unfinished one waits, and a failure fails.
  const required = new Set(requiredChecks);
  for (const [name, entry] of latestByName) {
    if (required.has(name)) continue;
    checks.push(classifyEntry(name, entry, { allowSkippedOrNeutral: true }));
  }

  const pending = checks.filter((c) => c.status === "pending");
  const failed = checks.filter((c) => c.status === "failed");
  const settling = isCheckCountSettling(latestByName.size, settle);
  const state: CiCheckStatus =
    pending.length > 0 || settling ? "pending" : failed.length > 0 ? "failed" : "passed";
  return { state, headSha, checks, failed, pending };
};

/** Extracts numeric GitHub Actions workflow run and job ids from a check run's detailsUrl. */
export const parseActionsUrl = (url: string | null): { runId?: string; jobId?: string } => {
  if (url === null) return {};
  const match = url.match(/\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/);
  if (match === null) return {};
  const [, runId, jobId] = match;
  return {
    ...(runId !== undefined ? { runId } : {}),
    ...(jobId !== undefined ? { jobId } : {}),
  };
};

type ObservedChecks = Map<string, { firstSeenAt: number; lastCount: number }>;

/**
 * In-memory LRU-like cap for per-head check counts used to detect late-starting workflows inside the settle window.
 * Because this map is process-local and bounded, callers with a persisted wait timestamp (such as `ciWait.since`)
 * should pass `sinceMs` so restarts or eviction still honor the post-push settle window.
 */
const MAX_OBSERVED_HEADS = 500;

const recordObserved = (
  observed: ObservedChecks,
  key: string,
  entry: { firstSeenAt: number; lastCount: number },
): void => {
  if (observed.size >= MAX_OBSERVED_HEADS && !observed.has(key)) {
    const oldest = observed.keys().next().value;
    if (oldest !== undefined) observed.delete(oldest);
  }
  observed.set(key, entry);
};

/**
 * Reads CI status for a pull request using `gh pr view` with `deliverEnv` (only allowlisted GitHub/git credentials).
 */
const readCiStatus = async (input: {
  prRef: string;
  requiredChecks?: readonly string[] | undefined;
  expectedHeadSha?: string | undefined;
  sinceMs?: number | undefined;
  exec: Exec;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
  observedChecks: ObservedChecks;
  now?: () => number;
  settleWindowMs?: number;
}): Promise<ReadCiStatusResult> => {
  const done = await input.exec(
    ["gh", "pr", "view", input.prRef, "--json", "headRefOid,statusCheckRollup"],
    {
      cwd: input.cwd,
      env: deliverEnv(input.env),
      timeoutMs: input.timeoutMs,
    },
  );
  if (done.timedOut) return { ok: false, error: "gh pr view 超时。" };
  if (done.code !== 0) {
    return { ok: false, error: `gh pr view 失败（exit ${done.code}）：${done.output.trim()}` };
  }
  let parsed: z.infer<typeof PrChecksViewSchema>;
  try {
    parsed = PrChecksViewSchema.parse(JSON.parse(done.output));
  } catch (error) {
    return {
      ok: false,
      error: `gh pr view 返回无法解析的 JSON：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const required = input.requiredChecks ?? DEFAULT_CI_CHECKS;
  const observed = input.observedChecks;
  const nowMs = (input.now ?? Date.now)();
  const sinceMs =
    input.sinceMs !== undefined && Number.isFinite(input.sinceMs) ? input.sinceMs : undefined;
  const headSha = parsed.headRefOid ?? null;
  if (
    input.expectedHeadSha !== undefined &&
    input.expectedHeadSha !== "" &&
    headSha !== input.expectedHeadSha
  ) {
    const expectedKey = `${input.prRef}@${input.expectedHeadSha}`;
    if (!observed.has(expectedKey)) {
      recordObserved(observed, expectedKey, { firstSeenAt: sinceMs ?? nowMs, lastCount: 0 });
    }
    return {
      ok: true,
      status: evaluateCiStatus(parsed, required, input.expectedHeadSha),
    };
  }
  const key = headSha !== null ? `${input.prRef}@${headSha}` : null;
  const prev = key !== null ? observed.get(key) : undefined;
  const pushedAtMs = sinceMs ?? prev?.firstSeenAt;
  const status = evaluateCiStatus(
    parsed,
    required,
    input.expectedHeadSha,
    pushedAtMs !== undefined
      ? {
          ...(prev !== undefined ? { previousCheckCount: prev.lastCount } : {}),
          pushedAtMs,
          nowMs,
          windowMs: input.settleWindowMs ?? CI_SETTLE_WINDOW_MS,
        }
      : undefined,
  );
  if (key !== null) {
    recordObserved(observed, key, {
      firstSeenAt: pushedAtMs ?? nowMs,
      lastCount: countDistinctChecks(parsed),
    });
  }
  return { ok: true, status };
};

const PrStateViewSchema = z.object({ state: z.enum(["OPEN", "CLOSED", "MERGED"]) });

/**
 * Reads whether a pull request is open, closed without merging, or merged, via `gh pr view --json state` using
 * `deliverEnv`. A failed or unreadable read is an error, never taken as OPEN.
 */
const readPrState = async (input: {
  prRef: string;
  exec: Exec;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<ReadPrStateResult> => {
  const done = await input.exec(["gh", "pr", "view", input.prRef, "--json", "state"], {
    cwd: input.cwd,
    env: deliverEnv(input.env),
    timeoutMs: input.timeoutMs,
  });
  if (done.timedOut) return { ok: false, error: "gh pr view 超时。" };
  if (done.code !== 0) {
    return { ok: false, error: `gh pr view 失败（exit ${done.code}）：${done.output.trim()}` };
  }
  try {
    return { ok: true, state: PrStateViewSchema.parse(JSON.parse(done.output)).state };
  } catch (error) {
    return {
      ok: false,
      error: `gh pr view 返回无法解析的 JSON：${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

const PrMergeViewSchema = z.object({
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
});

/**
 * Reads whether a pull request has merged, can merge, conflicts with its base, or is not yet known (GitHub computes
 * mergeability lazily), via `gh pr view --json state,mergeable` using `deliverEnv`. A failed or unreadable read is an
 * error, never taken as mergeable.
 */
const readPrMergeStatus = async (input: {
  prRef: string;
  exec: Exec;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<ReadPrMergeStatusResult> => {
  const done = await input.exec(["gh", "pr", "view", input.prRef, "--json", "state,mergeable"], {
    cwd: input.cwd,
    env: deliverEnv(input.env),
    timeoutMs: input.timeoutMs,
  });
  if (done.timedOut) return { ok: false, error: "gh pr view 超时。" };
  if (done.code !== 0) {
    return { ok: false, error: `gh pr view 失败（exit ${done.code}）：${done.output.trim()}` };
  }
  try {
    const view = PrMergeViewSchema.parse(JSON.parse(done.output));
    if (view.state === "MERGED") return { ok: true, status: "merged" };
    if (view.state === "CLOSED") return { ok: true, status: "closed" };
    const status = {
      MERGEABLE: "mergeable",
      CONFLICTING: "conflicting",
      UNKNOWN: "unknown",
    } as const;
    return { ok: true, status: status[view.mergeable] };
  } catch (error) {
    return {
      ok: false,
      error: `gh pr view 返回无法解析的 JSON：${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

const MAX_CI_LOG_PER_CHECK = 4000;

const tailLog = (text: string, max = MAX_CI_LOG_PER_CHECK): string => {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `…\n${trimmed.slice(trimmed.length - max).trim()}`;
};

/**
 * Fetches failed step logs for each red CI check via `gh run view --log-failed` using `deliverEnv`.
 */
const readCiFailureLogs = async (input: {
  failed: readonly CiCheckItem[];
  exec: Exec;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
  maxLogChars?: number | undefined;
}): Promise<string> => {
  const env = deliverEnv(input.env);
  const maxChars = input.maxLogChars ?? MAX_CI_LOG_PER_CHECK;
  const sections: string[] = [];

  for (const check of input.failed) {
    const { runId, jobId } = parseActionsUrl(check.detailsUrl);
    let logText = "";
    let note = "";

    if (jobId !== undefined) {
      const done = await input.exec(["gh", "run", "view", "--job", jobId, "--log-failed"], {
        cwd: input.cwd,
        env,
        timeoutMs: input.timeoutMs,
      });
      if (!done.timedOut && done.code === 0 && done.output.trim() !== "") {
        logText = done.output;
      } else if (runId !== undefined) {
        const fallback = await input.exec(["gh", "run", "view", runId, "--log-failed"], {
          cwd: input.cwd,
          env,
          timeoutMs: input.timeoutMs,
        });
        if (!fallback.timedOut && fallback.code === 0 && fallback.output.trim() !== "") {
          logText = fallback.output;
        } else {
          const detail = (fallback.output || done.output).trim();
          note = `（获取失败日志失败：${detail !== "" ? detail : `exit ${fallback.code}`}）`;
        }
      } else {
        const detail = done.output.trim();
        note = `（获取失败日志失败：${detail !== "" ? detail : `exit ${done.code}`}）`;
      }
    } else if (runId !== undefined) {
      const done = await input.exec(["gh", "run", "view", runId, "--log-failed"], {
        cwd: input.cwd,
        env,
        timeoutMs: input.timeoutMs,
      });
      if (!done.timedOut && done.code === 0 && done.output.trim() !== "") {
        logText = done.output;
      } else {
        const detail = done.output.trim();
        note = `（获取失败日志失败：${detail !== "" ? detail : `exit ${done.code}`}）`;
      }
    } else {
      note = "（无 GitHub Actions job/run 链接，无法拉取日志）";
    }

    const urlLine = check.detailsUrl !== null ? `\nURL: ${check.detailsUrl}` : "";
    const header = `### CI check \`${check.name}\` failed (${check.rawState})${urlLine}`;
    const body = logText !== "" ? `\`\`\`\n${tailLog(logText, maxChars)}\n\`\`\`` : note;
    sections.push(`${header}\n${body}`);
  }

  return sections.join("\n\n");
};

/**
 * Reruns the failed jobs of the workflow runs behind red checks (`gh run rerun <id> --failed`) using `deliverEnv`.
 * Refused once `ciRound` is past `maxCiRetries`, so reruns never outlive the retry budget.
 */
const rerunFailedCi = async (input: {
  failed: readonly CiCheckItem[];
  ciRound: number;
  maxCiRetries: number;
  exec: Exec;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<{ ok: true; runIds: string[] } | { ok: false; error: string }> => {
  if (input.ciRound > input.maxCiRetries) {
    return { ok: false, error: `已达重试上限（${input.maxCiRetries}），不再重新运行 CI。` };
  }
  const runIds = [
    ...new Set(
      input.failed.flatMap((c) => {
        const { runId } = parseActionsUrl(c.detailsUrl);
        return runId === undefined ? [] : [runId];
      }),
    ),
  ];
  if (runIds.length === 0) {
    return { ok: false, error: "失败项没有 GitHub Actions 运行链接，无法重新运行。" };
  }
  const env = deliverEnv(input.env);
  for (const runId of runIds) {
    const done = await input.exec(["gh", "run", "rerun", runId, "--failed"], {
      cwd: input.cwd,
      env,
      timeoutMs: input.timeoutMs,
    });
    if (done.timedOut) return { ok: false, error: `gh run rerun ${runId} 超时。` };
    if (done.code !== 0) {
      return {
        ok: false,
        error: `gh run rerun ${runId} 失败（exit ${done.code}）：${done.output.trim()}`,
      };
    }
  }
  return { ok: true, runIds };
};

/** Posts a comment on a pull request via `gh pr comment --body-file` using `deliverEnv`. */
const postPrComment = async (input: {
  prRef: string;
  bodyPath: string;
  exec: Exec;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<{ ok: true } | { ok: false; error: string }> => {
  const done = await input.exec(
    ["gh", "pr", "comment", input.prRef, "--body-file", input.bodyPath],
    {
      cwd: input.cwd,
      env: deliverEnv(input.env),
      timeoutMs: input.timeoutMs,
    },
  );
  if (done.timedOut) return { ok: false, error: "gh pr comment 超时。" };
  if (done.code !== 0) {
    return {
      ok: false,
      error: `gh pr comment 失败（exit ${done.code}）：${done.output.trim()}`,
    };
  }
  return { ok: true };
};

/** Enables GitHub auto-merge (squash) on a pull request via `gh pr merge --auto --squash` using `deliverEnv`. */
const enableAutoMerge = async (input: {
  prRef: string;
  exec: Exec;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<{ ok: true } | { ok: false; error: string }> => {
  const done = await input.exec(["gh", "pr", "merge", input.prRef, "--auto", "--squash"], {
    cwd: input.cwd,
    env: deliverEnv(input.env),
    timeoutMs: input.timeoutMs,
  });
  if (done.timedOut) return { ok: false, error: "gh pr merge --auto --squash 超时。" };
  if (done.code !== 0) {
    return {
      ok: false,
      error: `gh pr merge --auto --squash 失败（exit ${done.code}）：${done.output.trim()}`,
    };
  }
  return { ok: true };
};

/**
 * True when `error` (from `autoMerge(.., true)`) is GitHub refusing auto-merge because the pull request can already be
 * merged now (`mergeStateStatus` CLEAN). Any other failure is false.
 */
export const isCleanStatusError = (error: string): boolean =>
  /is in clean status/i.test(error) && error.includes("enablePullRequestAutoMerge");

const AutoMergeViewSchema = z.object({ autoMergeRequest: z.unknown().nullable() });

/**
 * Reads whether auto-merge is on for a pull request (`gh pr view --json autoMergeRequest`) using `deliverEnv`. A failed
 * or unreadable read is an error, never taken as off.
 */
const readAutoMerge = async (input: {
  prRef: string;
  exec: Exec;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<ReadAutoMergeResult> => {
  const done = await input.exec(["gh", "pr", "view", input.prRef, "--json", "autoMergeRequest"], {
    cwd: input.cwd,
    env: deliverEnv(input.env),
    timeoutMs: input.timeoutMs,
  });
  if (done.timedOut) return { ok: false, error: "gh pr view 超时。" };
  if (done.code !== 0) {
    return { ok: false, error: `gh pr view 失败（exit ${done.code}）：${done.output.trim()}` };
  }
  try {
    const view = AutoMergeViewSchema.parse(JSON.parse(done.output));
    return { ok: true, enabled: view.autoMergeRequest != null };
  } catch (error) {
    return {
      ok: false,
      error: `gh pr view 返回无法解析的 JSON：${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

/** Turns auto-merge off (`gh pr merge <pr> --disable-auto`) using `deliverEnv`. */
const disableAutoMerge = async (input: {
  prRef: string;
  exec: Exec;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<{ ok: true } | { ok: false; error: string }> => {
  const done = await input.exec(["gh", "pr", "merge", input.prRef, "--disable-auto"], {
    cwd: input.cwd,
    env: deliverEnv(input.env),
    timeoutMs: input.timeoutMs,
  });
  if (done.timedOut) return { ok: false, error: "gh pr merge --disable-auto 超时。" };
  if (done.code !== 0) {
    return {
      ok: false,
      error: `gh pr merge --disable-auto 失败（exit ${done.code}）：${done.output.trim()}`,
    };
  }
  return { ok: true };
};

const OpenPrsSchema = z.array(
  z.object({
    number: z.number().int(),
    headRefName: z.string(),
    headRefOid: z.string(),
    baseRefName: z.string(),
    isDraft: z.boolean(),
    isCrossRepository: z.boolean(),
    author: z.object({ login: z.string() }).nullable(),
    title: z.string().default(""),
    body: z.string().nullable().default(""),
  }),
);

const PrHeadSchema = z.object({
  headRefOid: z.string().min(1),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  baseRefName: z.string().min(1),
});

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/;
const SHA = /^[0-9a-f]{40,64}$/i;

const parseJson = <T>(text: string, parse: (v: unknown) => T, command: string) => {
  try {
    return { ok: true, value: parse(JSON.parse(text)) } as const;
  } catch (error) {
    return {
      ok: false,
      error: `${command} 返回无法解析的 JSON：${error instanceof Error ? error.message : String(error)}`,
    } as const;
  }
};

const timedOutOrFailed = (
  command: string,
  done: { code: number; output: string; timedOut: boolean },
): Failed => ({
  ok: false,
  error: done.timedOut
    ? `${command} 超时。`
    : `${command} 失败（exit ${done.code}）：${done.output.trim()}`,
});

/** The command's own output, so a network error in it is told as before; a timeout is named. */
const rawFailed = (command: string, done: { output: string; timedOut: boolean }): Failed => ({
  ok: false,
  error: done.timedOut ? `${command} 超时。` : done.output,
});

const findUrl = (text: string): string | undefined =>
  text
    .split("\n")
    .reverse()
    .find((line) => /^https:\/\/\S+$/.test(line.trim()))
    ?.trim();

const PR_URL_SEGMENT = /^[A-Za-z0-9._-]+$/;

const parsePrUrl = (url: string): { owner: string; repo: string; number: string } | null => {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/);
  if (match === null) return null;
  const [, owner, repo, number] = match;
  if (
    owner === undefined ||
    repo === undefined ||
    number === undefined ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    !PR_URL_SEGMENT.test(owner) ||
    !PR_URL_SEGMENT.test(repo)
  ) {
    return null;
  }
  return { owner, repo, number };
};

const OPEN_PR_LIMIT = 1000;

/** The forge over `gh`: isolated cwd/env and `--repo` when configured, with outbound secret redaction (CYC-478). */
export const githubForge = (deps: {
  exec: Exec;
  env: Record<string, string | undefined>;
  repo?: string;
  stateDir?: string;
  onRedact?: (kinds: SecretKind[]) => void;
  now?: () => number;
  ciSettleWindowMs?: number;
}): Forge => {
  const { exec, env, repo, stateDir, onRedact, now, ciSettleWindowMs } = deps;
  const observedChecks: ObservedChecks = new Map();
  const ghExec: Exec = (argv, options) => {
    // `gh api` takes no `--repo`; its callers put the repository in the path.
    const withRepo =
      repo !== undefined && argv[0] === "gh" && argv[1] !== "api" && !argv.includes("--repo")
        ? [...argv, "--repo", repo]
        : argv;
    // Only move `gh` out of the repo cwd when `--repo` is known; otherwise `gh` cannot resolve the repository.
    const cwd =
      stateDir !== undefined && repo !== undefined ? ensureGhDirs(stateDir).cwd : options.cwd;
    const cmdEnv = stateDir !== undefined ? ghEnv(env, stateDir) : options.env;
    return exec(withRepo, { cwd, env: cmdEnv, timeoutMs: options.timeoutMs });
  };
  const run = (at: At, argv: string[]) =>
    ghExec(argv, { cwd: at.cwd, env: deliverEnv(env), timeoutMs: at.timeoutMs });
  const base = (at: At) => ({ cwd: at.cwd, env, timeoutMs: at.timeoutMs });
  const sanitizeFile = (bodyPath: string): { path: string; temp: string | null } => {
    if (!existsSync(bodyPath)) return { path: bodyPath, temp: null };
    const raw = readFileSync(bodyPath, "utf8");
    const redacted = redactSecrets(raw);
    if (redacted.kinds.length === 0) return { path: bodyPath, temp: null };
    onRedact?.(redacted.kinds);
    const outPath = `${bodyPath}.redacted`;
    writeFileSync(outPath, redacted.text, { mode: 0o600 });
    chmodSync(outPath, 0o600);
    return { path: outPath, temp: outPath };
  };
  const sanitizeText = (text: string): string => {
    const redacted = redactSecrets(text);
    if (redacted.kinds.length === 0) return text;
    onRedact?.(redacted.kinds);
    return redacted.text;
  };
  const prFor = async (at: At, branch: string): Promise<{ ok: true; url: string } | Failed> => {
    const done = await run(at, ["gh", "pr", "view", branch, "--json", "url", "--jq", ".url"]);
    const url = findUrl(done.output);
    if (done.timedOut || done.code !== 0 || url === undefined) {
      return rawFailed("gh pr view", done);
    }
    return { ok: true, url };
  };
  return {
    prFor,
    async createPr(at, input) {
      const body = sanitizeFile(input.bodyPath);
      const title = sanitizeText(input.title);
      try {
        const done = await run(at, [
          "gh",
          "pr",
          "create",
          "--base",
          input.base,
          "--head",
          input.head,
          "--title",
          title,
          "--body-file",
          body.path,
        ]);
        const url = findUrl(done.output);
        if (done.timedOut || done.code !== 0 || url === undefined) {
          return rawFailed("gh pr create", done);
        }
        return { ok: true, url };
      } finally {
        if (body.temp !== null) rmSync(body.temp, { force: true });
      }
    },
    async editPr(at, pr, input) {
      const ref = pr.trim();
      if (ref === "") return { ok: false, error: "PR 地址或引用为空，无法更新 PR。" };
      let url = ref;
      if (!ref.includes("://")) {
        const found = await prFor(at, ref);
        if (!found.ok) {
          const detail = found.error.trim();
          return {
            ok: false,
            error:
              detail !== ""
                ? `无法获取 PR 地址（${ref}）：${detail}`
                : `无法获取 PR 地址（${ref}）。`,
          };
        }
        url = found.url;
      }
      const target = parsePrUrl(url);
      if (target === null) return { ok: false, error: `无法解析 PR 地址：${url}` };
      const body = sanitizeFile(input.bodyPath);
      const title = sanitizeText(input.title);
      try {
        const done = await run(at, [
          "gh",
          "api",
          "-X",
          "PATCH",
          `repos/${target.owner}/${target.repo}/pulls/${target.number}`,
          "-f",
          `title=${title}`,
          "-F",
          `body=@${body.path}`,
        ]);
        return done.timedOut || done.code !== 0 ? rawFailed("gh api", done) : { ok: true };
      } finally {
        if (body.temp !== null) rmSync(body.temp, { force: true });
      }
    },
    prState: (at, pr) => readPrState({ prRef: pr, exec: ghExec, ...base(at) }),
    prMergeStatus: (at, pr) => readPrMergeStatus({ prRef: pr, exec: ghExec, ...base(at) }),
    ciStatus: (at, pr, headSha, required, options) =>
      readCiStatus({
        prRef: pr,
        requiredChecks: required,
        expectedHeadSha: headSha,
        sinceMs: options?.sinceMs,
        exec: ghExec,
        observedChecks,
        ...(now !== undefined ? { now } : {}),
        ...(ciSettleWindowMs !== undefined ? { settleWindowMs: ciSettleWindowMs } : {}),
        ...base(at),
      }),
    failedLogs: (at, failed, maxLogChars) =>
      readCiFailureLogs({ failed, exec: ghExec, maxLogChars, ...base(at) }),
    rerunFailed: (at, failed, budget) =>
      rerunFailedCi({ failed, ...budget, exec: ghExec, ...base(at) }),
    comment: async (at, pr, bodyPath) => {
      const body = sanitizeFile(bodyPath);
      try {
        return await postPrComment({ prRef: pr, bodyPath: body.path, exec: ghExec, ...base(at) });
      } finally {
        if (body.temp !== null) rmSync(body.temp, { force: true });
      }
    },
    autoMerge: (at, pr, on) =>
      on
        ? enableAutoMerge({ prRef: pr, exec: ghExec, ...base(at) })
        : disableAutoMerge({ prRef: pr, exec: ghExec, ...base(at) }),
    autoMergeOn: (at, pr) => readAutoMerge({ prRef: pr, exec: ghExec, ...base(at) }),
    async changedPaths(at, pr) {
      const done = await run(at, ["gh", "pr", "diff", pr, "--name-only"]);
      if (done.timedOut || done.code !== 0) return timedOutOrFailed("gh pr diff", done);
      return {
        ok: true,
        paths: done.output
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l !== ""),
      };
    },
    async openPrs(at) {
      const done = await run(at, [
        "gh",
        "pr",
        "list",
        "--state",
        "open",
        "--limit",
        String(OPEN_PR_LIMIT),
        "--json",
        "number,headRefName,headRefOid,baseRefName,isDraft,isCrossRepository,author,title,body",
      ]);
      if (done.timedOut || done.code !== 0) return timedOutOrFailed("gh pr list", done);
      const parsed = parseJson(done.output, (v) => OpenPrsSchema.parse(v), "gh pr list");
      if (!parsed.ok) return parsed;
      // `gh pr list` stops at the limit: a list that may be cut is not trusted (waits would be cleared as "gone").
      if (parsed.value.length >= OPEN_PR_LIMIT)
        return {
          ok: false,
          error: `gh pr list reached its limit of ${OPEN_PR_LIMIT} pull requests`,
        };
      const prs: OpenPr[] = parsed.value.map((p) => ({
        number: p.number,
        headBranch: p.headRefName,
        headSha: p.headRefOid,
        baseBranch: p.baseRefName,
        isDraft: p.isDraft,
        crossRepository: p.isCrossRepository,
        author: p.author?.login ?? "",
        title: p.title,
        body: p.body ?? "",
      }));
      return { ok: true, prs };
    },
    async authorPermission(at, login) {
      if (!LOGIN.test(login)) return { ok: false, error: `不是有效的 GitHub 用户名：${login}` };
      const slug = repo ?? "{owner}/{repo}";
      const done = await run(at, [
        "gh",
        "api",
        `repos/${slug}/collaborators/${login}/permission`,
        "--jq",
        ".permission",
      ]);
      const permission = done.output.trim();
      if (done.timedOut || done.code !== 0 || permission === "") {
        return timedOutOrFailed("gh api permission", done);
      }
      return { ok: true, permission };
    },
    async mergeAt(at, pr, sha) {
      if (!SHA.test(sha)) return { ok: false, error: `不是有效的提交：${sha}` };
      const done = await run(at, ["gh", "pr", "merge", pr, "--squash", "--match-head-commit", sha]);
      return done.timedOut || done.code !== 0
        ? timedOutOrFailed("gh pr merge", done)
        : { ok: true };
    },
    async prHead(at, pr) {
      const done = await run(at, [
        "gh",
        "pr",
        "view",
        pr,
        "--json",
        "headRefOid,state,isDraft,baseRefName",
      ]);
      if (done.timedOut || done.code !== 0) return timedOutOrFailed("gh pr view", done);
      const parsed = parseJson(done.output, (v) => PrHeadSchema.parse(v), "gh pr view");
      if (!parsed.ok) return parsed;
      return {
        ok: true,
        sha: parsed.value.headRefOid,
        state: parsed.value.state,
        isDraft: parsed.value.isDraft,
        baseBranch: parsed.value.baseRefName,
      };
    },
    // Closing a pull request on GitHub does not leave CI to cancel; nothing to do (CYC-397).
    async cancelPipeline() {
      return { ok: true };
    },
  };
};
