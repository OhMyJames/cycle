// Cleanup of worktrees, local branches, and per-run temporary HOMEs for Done, Canceled, and stale Blocked runs
// (CYC-379, CYC-449, CYC-473). Extracted from `engine.ts` to keep the core engine concise and under the 600-line cap.

import { rm } from "node:fs/promises";
import { runHomeDir } from "../env.ts";
import { tellTicket } from "../flows/ticket.ts";
import type { PlanFlow } from "../operator/plan/index.ts";
import { applyPatch, devOf, type RunRecord } from "../store.ts";
import { branchOf, type Deps, type Flow, type RunKind } from "./flow.ts";
import type { Reconciler } from "./reconcile.ts";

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
    if (active.has(run.key)) continue;
    // D8: a merged merge request moves its work item to Done first, in this round; the cleanup follows next round.
    try {
      const moved = await movedToDone(deps, run);
      if (moved !== undefined) {
        await flush(moved.issueId);
        continue;
      }
    } catch (error) {
      log(
        `cleanup of ${run.key} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    // A run that was imported from another Loop has no workspace here (nothing to remove), only a PR that may since
    // have been merged: it is settled so that it stops reading as waiting for review.
    if (run.worktree === null && run.phase === "done") {
      try {
        await settleMerged(deps, flows[run.kind], run);
      } catch (error) {
        log(
          `cleanup of ${run.key} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      continue;
    }
    // A blocked run without a worktree still has to leave "blocked" once its ticket is Done or Canceled.
    if (run.worktree === null && run.phase !== "blocked") continue;
    try {
      await cleanupOne(deps, flows[run.kind], run, run.worktree);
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
 * A Done run with a pull request and no worktree (one imported into this Loop): once the PR is merged there is nothing
 * left to remove, so it is marked cleaned. A run without a PR (Canceled and put down) is not touched, and a PR still
 * open is waited for; one closed unmerged is noted once, as for a run that has a worktree.
 */
async function settleMerged(deps: Deps, flow: Flow, run: RunRecord): Promise<void> {
  if (run.kind !== "dev" || run.dev.prUrl === null) return;
  const done = await flow.whenDone(run);
  if (done === "keep") return;
  if (done !== "remove") {
    if (run.cleanupNote === done.note) return;
    await deps.store.event(run.key, done.note);
    await deps.store.save({ ...run, cleanupNote: done.note });
    return;
  }
  await deps.store.save({ ...run, cleanedAt: deps.clock.now().toISOString(), cleanupNote: null });
}

/**
 * D8: a work item the review handed to a person (In Review) follows its merge request (the Loop's own merges already
 * move it to Done, #537; this is for the merge a person makes later): merged, it is moved to Done
 * (the cleanup then removes the worktree, or `settleMerged` marks a run without one, as for any Done run); closed unmerged, it stays where it is. Only when
 * the Project turns it on, and only while the work item is still in In Review: anywhere else a person has moved it.
 * Looked at before the run is cleaned up either way, so a run with or without a worktree is covered. Returns the
 * work item it moved, if it did.
 */
async function movedToDone(deps: Deps, run: RunRecord): Promise<{ issueId: number } | undefined> {
  const { config, store, forge, tracker } = deps;
  if (!config.moveToDoneOnMerge || run.kind !== "dev" || run.phase !== "done") return undefined;
  const prUrl = devOf(run).prUrl;
  if (prUrl === null) return undefined;
  const issue = await tracker.get(run.issueNumber);
  if (issue.columnId !== config.columns.inReview) return undefined;
  // A state that cannot be read is looked at again next round: the run is delivered, so it is not pulled back.
  const read = await forge
    .prState({ cwd: config.repoRoot, timeoutMs: config.commandTimeoutMs }, prUrl)
    .catch(() => undefined);
  if (read === undefined || !read.ok) return undefined;
  if (read.state === "CLOSED") {
    // Once per run, as the cleanup's own notes are.
    if (run.cleanupNote !== "pr_closed_unmerged") {
      await store.event(run.key, "pr_closed_unmerged", { prUrl });
      await store.save({ ...run, cleanupNote: "pr_closed_unmerged" });
    }
    return undefined;
  }
  if (read.state !== "MERGED") return undefined;
  // The same write the review makes when the Loop merges itself (#537): a comment and a move to Done from In Review.
  store.transaction((tx) => {
    const fresh = tx.countEvents(run.key, "merged_to_done") === 0;
    tellTicket(tx, run, issue, `merged-done:${run.key}:${prUrl}`, {
      body: `MR 已合并：${prUrl}`,
      to: "done",
    });
    if (fresh) tx.event(run.key, "merged_to_done", { prUrl });
  });
  return { issueId: issue.id };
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
  const fallbackBranch =
    config.workspaceMode === "daemon"
      ? `worktree-${branchOf(run.issueNumber)}`
      : branchOf(run.issueNumber);
  const branches = [...new Set([run.localBranch, fallbackBranch])].filter(
    (b): b is string =>
      b !== null && (config.workspaceMode !== "daemon" || b.startsWith("worktree-")),
  );
  const removal = await workspace.remove(
    { cwd: config.repoRoot, timeoutMs: config.commandTimeoutMs },
    worktree,
    branches,
    { runKey: run.key },
  );
  if (removal === "failed") return note("cleanup_failed");
  if (removal === "dirty") return note("cleanup_skipped_dirty");
  if (config.workspaceMode !== "daemon") {
    await rm(runHomeDir(config.stateDir, run.key), { recursive: true, force: true });
  }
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
