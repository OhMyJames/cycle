import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReviewTask } from "../../db/store.ts";
import * as F from "../../engine/flow.ts";
import type { At } from "../../ports/forge.ts";
import { countedCiChecks, renderReviewComment } from "../../pr.ts";
import type { ReviewContext, ReviewVerdict } from "../../prompts/index.ts";
import * as P from "../../prompts/index.ts";
import { sessionAgent } from "../../roles.ts";

export type RenderInput = {
  verdict?: ReviewVerdict;
  systemError?: { reason: string; attempts: number };
  sessionId: string | null;
  ciChecks: readonly string[];
};
export type ReviewInput = {
  repo: string;
  pr: number;
  headSha: string;
  prRef: string;
  key: string;
  origin: string;
  worktree?: string;
  branch?: string;
  context: ReviewContext;
  render?: (what: RenderInput) => string;
  comment?: boolean;
  ciKnownGreen?: boolean;
  ciChecks?: readonly string[];
};
export type ReviewConclusion = {
  decision: "merge" | "reject" | "escalate" | "system_error";
  verdict: ReviewVerdict | null;
  reason: string | null;
  sessions: string[];
  attempts: number;
  commented: boolean;
  commentError: string | null;
};
export type ReviewResult =
  | {
      kind: "concluded";
      headSha: string;
      conclusion: ReviewConclusion;
      ciReadGreen: boolean;
      ciChecks: string[];
    }
  | { kind: "ci_not_green"; reason: string; state: string }
  | { kind: "unavailable"; reason: string }
  | { kind: "busy" };

type Target = Pick<ReviewInput, "repo" | "pr" | "headSha" | "prRef" | "key">;
const at = (h: F.FlowHost, cwd: string): At => ({ cwd, timeoutMs: h.d.config.commandTimeoutMs });
function net<R extends { ok: boolean }>(
  h: F.FlowHost,
  key: string,
  cmd: string,
  fn: () => Promise<R>,
) {
  return h.net(key, cmd, fn, (r) =>
    r.ok ? undefined : String((r as { error?: unknown }).error ?? ""),
  );
}

export async function commentOnce(
  h: F.FlowHost,
  t: Target,
  cwd: string,
  what: string,
  body: string,
) {
  const { store, config, forge } = h.d;
  const entry = `${t.headSha}:${what}`;
  const task = store.transaction((tx) => tx.findReviewTask(t.repo, t.pr, t.headSha));
  if (!task || task.commented.includes(entry)) return { ok: true as const };
  try {
    const dir = join(config.stateDir, "runs", t.key.replace(/[^A-Za-z0-9._-]/g, "_"));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "review-comment.md");
    await writeFile(path, body, { mode: 0o600 });
    const posted = await net(h, t.key, "gh pr comment", () =>
      forge.comment(at(h, cwd), t.prRef, path),
    );
    if (!posted.ok) return { ok: false as const, error: posted.error };
    store.transaction((tx) => tx.markReviewCommented(task.id, entry));
    return { ok: true as const };
  } catch (err) {
    if (err instanceof F.NetworkWait) throw err;
    return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function reviewTask(h: F.FlowHost, input: ReviewInput): Promise<ReviewResult> {
  const { config, store, workspace, forge, sessions } = h.d;
  const { repo, pr, headSha, key } = input;
  let task = store.transaction((tx) => tx.reviewTask(repo, pr, headSha, input.origin));
  const lastRev = store.eventsOfKinds(["review_decided", "review_done"], key).at(-1)?.kind;
  if (
    task.status === "done" &&
    task.decision === "escalate" &&
    input.origin.startsWith("dev:") &&
    lastRev === "review_done"
  ) {
    const id = task.id;
    task = store.transaction((tx) => {
      tx.reopenReviewTask(id);
      return tx.reviewTask(repo, pr, headSha, input.origin);
    });
  }
  const [cwd, issueKey] = [
    input.worktree ?? config.repoRoot,
    input.context.kind === "ticket" ? input.context.issue.key : `PR #${pr}`,
  ];
  const render =
    input.render ??
    ((r: RenderInput) =>
      renderReviewComment({ issueKey, ciGreen: true, ...r, systemError: r.systemError ?? null }));
  let [ciReadGreen, countedChecks] = [
    false,
    input.ciChecks?.length ? [...input.ciChecks] : [...config.ciChecks],
  ];
  async function finish(
    t: ReviewTask,
    sys?: { reason: string; attempts: number },
  ): Promise<ReviewResult> {
    const decision = (
      sys ? "system_error" : (t.decision ?? "system_error")
    ) as ReviewConclusion["decision"];
    const stored = (t.verdict ?? null) as (ReviewVerdict & { systemError?: string }) | null;
    const isErr = decision === "system_error";
    const [verdict, attempts] = [isErr ? null : stored, sys?.attempts ?? t.sessions.length];
    const reason = sys?.reason ?? (isErr ? (stored?.systemError ?? null) : null);
    const rIn: RenderInput = { sessionId: t.sessions.at(-1) ?? null, ciChecks: countedChecks };
    if (verdict) rIn.verdict = verdict;
    if (isErr) rIn.systemError = { reason: reason ?? "评审会话未给出有效结论。", attempts };
    const p =
      input.comment === false
        ? { ok: true as const }
        : await commentOnce(h, input, cwd, decision, render(rIn));
    const conclusion: ReviewConclusion = {
      decision,
      verdict,
      reason,
      sessions: t.sessions,
      attempts,
      commented: p.ok,
      commentError: p.ok ? null : p.error,
    };
    return { kind: "concluded", headSha, ciReadGreen, ciChecks: countedChecks, conclusion };
  }
  const unavail = (msg: string, raw: string): ReviewResult => ({
    kind: "unavailable",
    reason: `${msg}：${F.tail(raw)}`,
  });
  if (task.status === "done") return finish(task);
  if (input.ciKnownGreen !== true) {
    const read = await net(h, key, "gh pr view", () =>
      forge.ciStatus(at(h, cwd), input.prRef, headSha, config.ciChecks),
    );
    if (!read.ok) return unavail("读取 CI 状态失败", read.error);
    if (read.status.state !== "passed")
      return {
        kind: "ci_not_green",
        reason: `CI 状态未全绿（当前为 ${read.status.state}）。`,
        state: read.status.state,
      };
    [ciReadGreen, countedChecks] = [true, countedCiChecks(read.status, config.ciChecks)];
  }
  if (
    !store.transaction((tx) =>
      tx.claimReviewTask(task.id, config.turnTimeoutMs + 4 * config.commandTimeoutMs),
    )
  )
    return { kind: "busy" };
  let concluded = false;
  try {
    if (input.worktree === undefined) {
      if (input.branch === undefined)
        throw new Error("a pull request review needs its head branch");
      const rootAt = at(h, config.repoRoot);
      const fetched = await workspace.fetchPrBranch(rootAt, input.branch, `loop-pr/${pr}`, headSha);
      if (fetched.code !== 0 || fetched.timedOut)
        return unavail("拉取 PR 分支失败", fetched.output);
      const main = await workspace.fetchMain(rootAt);
      if (main.code !== 0 || main.timedOut) return unavail("刷新基线分支失败", main.output);
    }
    const maxAttempts = Math.max(1, config.maxReviewRetries + 1);
    const wtName =
      input.context.kind === "ticket"
        ? F.branchOf(input.context.issue.number)
        : `loop-pr/${pr}-${headSha.slice(0, 12)}`;
    const worktree = {
      base: input.worktree === undefined ? headSha : config.baseRef,
      name: wtName,
    };
    const [agent, { instructions }] = [sessionAgent(config, "review"), config.roles.review];
    const storedRun =
      input.context.kind === "ticket" && input.context.resultDoc === undefined
        ? store.load(key)
        : undefined;
    const storedResultDoc =
      storedRun?.kind === "dev" ? storedRun.dev.resultDoc?.content : undefined;
    const reviewContext: ReviewContext =
      input.context.kind === "ticket" && input.context.resultDoc === undefined && storedResultDoc
        ? { ...input.context, resultDoc: storedResultDoc }
        : input.context;
    let [tried, lastFailure, diff] = [0, null as string | null, undefined as string | undefined];
    const runAttempt = async (
      attempt: number,
    ): Promise<ReviewVerdict | { fail: string; abort?: boolean }> => {
      try {
        const created = await sessions.create({
          role: "review",
          run: key,
          ...agent,
          title: `[${key}] Review`,
          cwd: config.repoRoot,
          worktree,
        });
        store.transaction((tx) => tx.addReviewSession(task.id, created.sessionId));
        const [wt, atWt] = [input.worktree ?? created.cwd, at(h, input.worktree ?? created.cwd)];
        const head = await workspace.head(atWt);
        if (!head.ok || head.sha !== headSha)
          throw new Error(
            `评审工作区不在待审提交 ${headSha.slice(0, 12)} 上（${head.ok ? head.sha.slice(0, 12) : F.tail(head.error)}）。`,
          );
        diff ??= await workspace.diff(atWt, config.baseRef);
        const before = await h.snapshot(wt);
        const retryNote =
          attempt > 0 && lastFailure !== null
            ? `Previous review attempt #${attempt} failed (${lastFailure}). Make sure to include a "What I checked" list and end with a valid <review> JSON block choosing "merge", "reject", or "escalate".`
            : undefined;
        const prompt = P.reviewContextBrief(
          instructions,
          reviewContext,
          input.prRef,
          diff,
          countedChecks,
          retryNote,
        );
        const res = await h.turn(key, created.sessionId, prompt, {
          role: "review",
          worktree: wt,
          timeoutMs: config.turnTimeoutMs,
        });
        store.event(key, "review_turn", { attempt, stop: res.stopReason });
        if (before !== (await h.snapshot(wt)))
          return { fail: "评审会话修改了工作区，自动化不信任这次评审结果。", abort: true };
        if (res.timedOut) return { fail: "评审会话单回合超时被取消。" };
        if (res.stopReason !== "end_turn")
          return { fail: `评审会话异常结束（${res.stopReason}）。` };
        const parsed = P.parseReviewVerdict(res.text);
        if (!parsed) return { fail: "评审会话未给出可解析的结构化结论。" };
        if (parsed.decision === "merge" && !P.listsWhatWasChecked(res.text))
          return { fail: "评审结论为合并（merge）但未列出检查内容，不接受无依据的通过。" };
        return parsed;
      } catch (err) {
        if (err instanceof F.NetworkWait) throw err;
        return { fail: `评审会话执行失败：${err instanceof Error ? err.message : String(err)}` };
      }
    };
    let verdict: ReviewVerdict | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      tried = attempt + 1;
      const out = await runAttempt(attempt);
      if (!("fail" in out)) {
        verdict = out;
        break;
      }
      lastFailure = out.fail;
      if (out.abort) break;
      if (attempt + 1 < maxAttempts) store.event(key, "review_retry", { attempt: attempt + 1 });
    }
    if (!verdict) {
      store.event(key, "review_decided", { decision: "system_error" });
      const cur = store.transaction((tx) => tx.findReviewTask(repo, pr, headSha)) as ReviewTask;
      return await finish(cur, {
        reason: lastFailure ?? "评审会话未给出有效结论。",
        attempts: tried,
      });
    }
    const done = store.transaction((tx) => {
      tx.finishReviewTask(task.id, verdict.decision, verdict);
      return tx.findReviewTask(repo, pr, headSha) as ReviewTask;
    });
    concluded = true;
    store.event(key, "review_decided", { decision: verdict.decision });
    return await finish(done);
  } finally {
    if (!concluded) store.transaction((tx) => tx.releaseReviewTask(task.id));
  }
}
