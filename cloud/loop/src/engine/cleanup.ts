// Cleanup of worktrees, local branches, and per-run temporary HOMEs for Done, Canceled, and stale Blocked runs
// (CYC-379, CYC-449, CYC-473). Extracted from `engine.ts` to keep the core engine concise and under the 600-line cap.

import { rm } from "node:fs/promises";
import { runHomeDir } from "../env.ts";
import type { PlanFlow } from "../operator/plan/index.ts";
import { applyPatch, devOf, type RunRecord } from "../store.ts";
import { branchOf, type Deps, type Flow, type RunKind } from "./flow.ts";
import { type Reconciler, writeIntent } from "./reconcile.ts";

export async function runCleanup(input: {
  deps: Deps;
  flows: Record<RunKind, Flow>;
  plan: PlanFlow;
  active: ReadonlySet<string>;
  /** Writes a work item's pending intents to the tracker now (D8: the move to Done goes out in the round it is seen). */
  reconcile?: Pick<Reconciler, "flush">;
}): Promise<void> {
  const { deps, flows, plan, active, reconcile } = input;
  const flush = (issueId: number) =>
    reconcile?.flush(issueId, { capMs: deps.mirrorCapMs ?? 10_000 }) ?? Promise.resolve();
  const { config, store, log } = deps;
  if (config.planning !== null) {
    try {
      await plan.cleanup(active);
    } catch (error) {
      log(
        `cleanup of planning worktrees failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  for (const run of await store.all()) {
    if (run.cleanedAt !== null) continue;
    if (run.phase !== "done" && run.phase !== "blocked") continue;
    // A blocked run without a worktree still has to leave "blocked" once its ticket is Done or Canceled.
    if (run.worktree === null && run.phase !== "blocked") continue;
    if (active.has(run.key)) continue;
    try {
      await cleanupOne(deps, flows[run.kind], run, run.worktree, flush);
    } catch (error) {
      log(
        `cleanup of ${run.key} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

async function cleanupOne(
  deps: Deps,
  flow: Flow,
  run: RunRecord,
  worktree: string | null,
  flush: (issueId: number) => Promise<unknown>,
): Promise<void> {
  const { config, tracker, store } = deps;
  const note = async (kind: string, data: Record<string, string | number | boolean> = {}) => {
    if (run.cleanupNote === kind) return;
    await store.event(run.key, kind, data);
    await store.save({ ...run, cleanupNote: kind });
  };
  const own = `/${branchOf(run.issueNumber)}`;
  if (worktree !== null && !worktree.replace(/\/+$/, "").endsWith(own)) return;

  const issue = await tracker.get(run.issueNumber);
  if (await movedToDone(deps, run, issue, note)) {
    await flush(issue.id);
    return;
  }
  if (issue.columnId === config.columns.canceled) {
    if (worktree === null) return finishBlocked(deps, run);
    return removeWorktree(deps, flow, run, worktree, note);
  }

  if (run.phase === "blocked" && issue.columnId === config.columns.done) {
    // A person took over and merged: only a PR closed without merging (or still open) keeps the run blocked.
    if (run.kind === "dev" && run.dev.prUrl !== null) {
      const done = await flow.whenDone(run);
      if (done === "keep") return;
      if (done !== "remove") return note(done.note);
    }
    if (worktree === null) return finishBlocked(deps, run);
    return removeWorktree(deps, flow, run, worktree, note, true);
  }

  if (run.phase === "blocked") {
    const days = config.blockedReminderDays;
    if (days <= 0) return;
    const since = Date.parse(run.updatedAt);
    const waited = Math.floor((deps.clock.now().getTime() - since) / 86_400_000);
    if (Number.isNaN(since) || waited < days) return;
    return note("blocked_stale", { days: waited });
  }

  if (worktree === null || issue.columnId !== config.columns.done) return;
  const done = await flow.whenDone(run);
  if (done === "keep") return;
  if (done !== "remove") return note(done.note);
  return removeWorktree(deps, flow, run, worktree, note);
}

/**
 * D8: a work item the review handed to a person (In Review) follows its merge request: merged, it is moved to Done
 * (the cleanup below then removes the worktree as for any Done run); closed unmerged, it stays where it is. Only when
 * the Project turns it on, and only while the work item is still in In Review: anywhere else a person has moved it.
 * Returns whether it moved it.
 */
async function movedToDone(
  deps: Deps,
  run: RunRecord,
  issue: { id: number; number: number; columnId: number },
  note: (kind: string, data?: Record<string, string | number | boolean>) => Promise<void>,
): Promise<boolean> {
  const { config, store, forge } = deps;
  if (!config.moveToDoneOnMerge || run.kind !== "dev" || run.phase !== "done") return false;
  if (issue.columnId !== config.columns.inReview) return false;
  const prUrl = devOf(run).prUrl;
  if (prUrl === null) return false;
  // A state that cannot be read is looked at again next round: the run is delivered, so it is not pulled back.
  const read = await forge
    .prState({ cwd: config.repoRoot, timeoutMs: config.commandTimeoutMs }, prUrl)
    .catch(() => undefined);
  if (read === undefined || !read.ok) return false;
  if (read.state === "CLOSED") {
    await note("pr_closed_unmerged", { prUrl });
    return false;
  }
  if (read.state !== "MERGED") return false;
  store.transaction((tx) => {
    const dedupe = `merged-done:${run.key}:${prUrl}`;
    const fresh = writeIntent(tx, {
      run: run.key,
      issue,
      kind: "move",
      dedupe,
      payload: { to: "done", from: "inReview" },
    });
    writeIntent(tx, {
      run: run.key,
      issue,
      kind: "comment",
      dedupe: `${dedupe}:comment`,
      payload: { body: `MR 已合并：${prUrl}` },
    });
    if (fresh) tx.event(run.key, "merged_to_done", { prUrl });
  });
  return true;
}

/** A blocked run with no worktree left: only its phase needs to follow the ticket. */
async function finishBlocked(deps: Deps, run: RunRecord): Promise<void> {
  await deps.store.save({
    ...run,
    phase: "done",
    blockedReason: null,
    resumeFrom: null,
    cleanedAt: deps.clock.now().toISOString(),
    cleanupNote: null,
  });
}

async function removeWorktree(
  deps: Deps,
  flow: Flow,
  run: RunRecord,
  worktree: string,
  note: (kind: string) => Promise<void>,
  merged = false,
): Promise<void> {
  const { config, store, clock, workspace } = deps;
  const branches = [...new Set([run.localBranch, branchOf(run.issueNumber)])].filter(
    (b): b is string => b !== null,
  );
  const removal = await workspace.remove(
    { cwd: config.repoRoot, timeoutMs: config.commandTimeoutMs },
    worktree,
    branches,
  );
  if (removal === "failed") return note("cleanup_failed");
  if (removal === "dirty") return note("cleanup_skipped_dirty");
  await rm(runHomeDir(config.stateDir, run.key), { recursive: true, force: true });
  await store.event(run.key, "cleaned");
  if (run.phase !== "done" && !merged) {
    const wasBlocked = run.phase === "blocked";
    await store.save(
      applyPatch(run, {
        ...(wasBlocked ? { phase: "done" as const, blockedReason: null } : {}),
        worktree: null,
        localBranch: null,
        devSessionId: null,
        qaSessionId: null,
        findings: null,
        resumeFrom: wasBlocked ? null : "claimed",
        cleanedAt: null,
        cleanupNote: null,
        ...flow.afterRemoved?.(),
      }),
    );
    return;
  }
  await store.save({
    ...run,
    ...(run.phase === "blocked"
      ? { phase: "done" as const, blockedReason: null, resumeFrom: null }
      : {}),
    cleanedAt: clock.now().toISOString(),
    cleanupNote: null,
  });
}
