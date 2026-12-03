import type { CriteriaBook } from "../criteria.ts";
import { SqliteStore } from "../db/store.ts";
import { isNetworkError } from "../network.ts";
import type { PlanFlow } from "../operator/plan/index.ts";
import { applyPatch, type LoopStore, type RunRecord } from "../store.ts";
import type { Config, Issue } from "../types.ts";
import type { Deps, Flow, OwnRun, RunKind, Save, StepResult } from "./flow.ts";
import { branchOf, NetworkWait } from "./flow.ts";
import { writeIntent } from "./reconcile.ts";

export type WaitState = "none" | "waiting" | "due";
export const waitStateOf = (store: LoopStore, key: string): WaitState =>
  store.transaction((tx) =>
    tx.waits(key).length === 0
      ? "none"
      : tx.dueWaits().some((w) => w.owner === key)
        ? "due"
        : "waiting",
  );

export const wake = async (store: LoopStore, key: string, phase: string): Promise<void> => {
  const subjects = store.transaction((tx) => {
    const list = tx.waits(key).map((w) => w.subject);
    tx.clearWaits(key);
    return list;
  });
  await store.event(key, "woken", { phase, on: subjects.join(",") });
};

export const runWhenIdle = async <T>(
  busyLock: () => Promise<void> | undefined,
  active: () => boolean,
  exclusive: <R>(run: () => Promise<R>) => Promise<R>,
  waitMs: number,
  fn: () => T | Promise<T>,
): Promise<{ status: "ok"; value: T } | { status: "active" } | { status: "busy" }> => {
  const deadline = Date.now() + waitMs;
  for (let lock = busyLock(); lock !== undefined; lock = busyLock()) {
    if (active()) return { status: "active" };
    const left = deadline - Date.now();
    if (left <= 0) return { status: "busy" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      lock,
      new Promise<void>((r) => {
        timer = setTimeout(r, left);
      }),
    ]);
    clearTimeout(timer);
  }
  if (active()) return { status: "active" };
  return exclusive(async () =>
    active() ? { status: "active" as const } : { status: "ok" as const, value: await fn() },
  );
};

export class DaemonUpdateHold {
  #state: { version: string; since: number; announced: boolean; released: boolean } | null = null;
  holds(
    version: string | null | undefined,
    config: Config,
    d: { clock: { now(): Date }; log(line: string): void },
  ): boolean {
    const state = this.#state;
    if (version == null) {
      if (state?.announced) d.log("daemon update done: taking new work items again");
      this.#state = null;
      return false;
    }
    const [now, minutes] = [d.clock.now().getTime(), config.daemonUpdateHoldMinutes];
    if (minutes <= 0) {
      if (state?.announced) d.log("daemon update done: taking new work items again");
      this.#state = { version, since: now, announced: false, released: true };
      return false;
    }
    let current = state;
    if (!current || current.version !== version || !current.announced) {
      current = {
        version,
        since: state?.version === version ? state.since : now,
        announced: true,
        released: false,
      };
      this.#state = current;
      d.log("daemon update waiting: not taking new work items until it has switched");
    }
    if (current.released) return false;
    const waited = now - current.since;
    if (waited < minutes * 60_000) return true;
    current.released = true;
    d.log(
      `daemon update waited ${Math.floor(waited / 60_000)} min: taking new work items; it switches when idle`,
    );
    return false;
  }
}

export async function openOwn(active: Set<string>, own: OwnRun): Promise<void> {
  active.add(own.key);
  try {
    await own.open();
  } catch (error) {
    active.delete(own.key);
    throw error;
  }
}

export async function goOwn(d: Deps, own: OwnRun): Promise<StepResult> {
  try {
    return await own.go();
  } catch (error) {
    const netCmd =
      error instanceof NetworkWait
        ? error.command
        : error instanceof Error && isNetworkError(error.message)
          ? "tracker"
          : null;
    if (netCmd !== null) {
      await d.store.event(own.key, "network_down", { command: netCmd });
      return { status: "network_wait", key: own.key, command: netCmd };
    }
    if (!own.fail) throw error;
    return own.fail(error);
  }
}

export const waitingForBlockers = async (
  { config, store }: Deps,
  run: RunRecord,
  issue: Issue,
): Promise<boolean> => {
  const columns = issue.blockerColumnIds;
  if (
    columns !== null &&
    !columns.some((c) => c !== config.columns.done && c !== config.columns.canceled)
  )
    return false;
  const keys = (issue.links ?? [])
    .filter((l) => l.kind === "blocks" && l.direction === "inward")
    .map((l) => l.key);
  const set = (keys.length > 0 ? keys : (columns ?? []).map(String)).sort().join(",");
  if (store.latestEvent(run.key, "resume_waiting_blockers")?.blockers !== set)
    store.event(run.key, "resume_waiting_blockers", { blockers: set });
  return true;
};

export const stopIfMoved = async (
  { store }: Deps,
  flow: Flow,
  run: RunRecord,
  save: Save,
): Promise<boolean> => {
  if (run.phase === "blocked" || run.phase === "done") return false;
  const mine = await flow.stillMine(run);
  if (mine === true) return false;
  await save({
    phase: "blocked",
    resumeFrom: run.phase,
    blockedReason: "人把工单移出了 Todo/In Progress",
  });
  store.event(run.key, "stopped_by_person", { stateType: mine.stateType });
  return true;
};

export const putBackRun = async (
  d: Deps,
  flow: Flow,
  run: RunRecord,
  issue: Issue,
  book: CriteriaBook,
  flush: () => Promise<void>,
): Promise<{ run: RunRecord; book: CriteriaBook } | { rejected: string[] }> => {
  const again = await flow.reread?.(run, issue);
  if (again && "rejected" in again) return again;
  const [current, criteria] = [again?.run ?? run, again?.book ?? book];
  const putBack = await flow.putBack({
    ...current,
    phase: current.resumeFrom ?? flow.firstPhase,
    round: 0,
    blockedReason: null,
    resumeFrom: null,
    cleanupNote: null,
  });
  const saved = d.store.transaction((tx) => {
    const s = tx.save(putBack);
    if (again?.book !== undefined) tx.saveCriteria(run.key, criteria);
    writeIntent(tx, {
      run: run.key,
      issue,
      kind: "move",
      dedupe: `move:${run.key}:resumed:${tx.countEvents(run.key, "resumed") + 1}`,
      payload: { to: "inProgress", from: "todo" },
    });
    tx.event(run.key, "resumed", { phase: s.phase, reread: again !== undefined });
    return s;
  });
  await flush();
  return { run: saved, book: criteria };
};

export type WaitingOn = "session" | "ci" | "merge" | "person" | "tracker" | "command" | "idle";
export type HeartbeatPayload = {
  worker?: string;
  phase: string;
  waitingOn: WaitingOn;
  deadline: string | null;
  pid?: number;
};
export const WORKER_BEAT_KEY = "__worker__";
const MINUTE = 60_000;
export const HEARTBEAT_RENEW_INTERVAL_MS = MINUTE;

export const deadlineFor = (
  waitingOn: WaitingOn,
  now: Date,
  config: Pick<Config, "turnTimeoutMs" | "commandTimeoutMs" | "ciTimeoutMs" | "mergeTimeoutMs">,
): string | null => {
  const extra =
    waitingOn === "session"
      ? config.turnTimeoutMs + 5 * MINUTE
      : waitingOn === "command"
        ? config.commandTimeoutMs + 2 * MINUTE
        : waitingOn === "ci"
          ? config.ciTimeoutMs + 5 * MINUTE
          : waitingOn === "merge"
            ? config.mergeTimeoutMs + 5 * MINUTE
            : null;
  return extra === null ? null : new Date(now.getTime() + extra).toISOString();
};

export const recordHeartbeat = (
  store: LoopStore,
  runKey: string,
  payload: HeartbeatPayload,
): void => {
  if (store instanceof SqliteStore)
    store.beat(runKey, JSON.stringify({ ...payload, pid: payload.pid ?? process.pid }));
};

export const startTurnHeartbeat = (
  store: LoopStore,
  runKey: string,
  payload: HeartbeatPayload,
  clock: { now(): Date },
  intervalMs = HEARTBEAT_RENEW_INTERVAL_MS,
): (() => void) => {
  recordHeartbeat(store, runKey, payload);
  let lastBeatMs = clock.now().getTime();
  return () => {
    if (!(store instanceof SqliteStore)) return;
    const nowMs = clock.now().getTime();
    if (nowMs - lastBeatMs < intervalMs) return;
    const current = store.heartbeats().find((h) => h.runKey === runKey);
    const parsed = parseHeartbeat(current?.detail ?? null);
    if (parsed && (parsed.waitingOn === "person" || parsed.waitingOn === "idle")) return;
    lastBeatMs = nowMs;
    if (current?.detail) store.beat(runKey, current.detail);
    else recordHeartbeat(store, runKey, payload);
  };
};

export const parseHeartbeat = (detail: string | null): HeartbeatPayload | null => {
  if (!detail?.startsWith("{")) return null;
  try {
    const raw = JSON.parse(detail) as Record<string, unknown>;
    if (typeof raw.phase !== "string" || typeof raw.waitingOn !== "string") return null;
    return {
      ...(typeof raw.worker === "string" ? { worker: raw.worker } : {}),
      phase: raw.phase,
      waitingOn: raw.waitingOn as WaitingOn,
      deadline: typeof raw.deadline === "string" ? raw.deadline : null,
      ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
    };
  } catch {
    return null;
  }
};

export async function runCleanup(input: {
  deps: Deps;
  flows: Record<RunKind, Flow>;
  plan: PlanFlow;
  active: ReadonlySet<string>;
  flush?: (issueId: number) => Promise<unknown>;
}): Promise<void> {
  const { deps, flows, plan, active } = input;
  const { config, store, log } = deps;
  if (config.planning !== null)
    await plan
      .cleanup(active)
      .catch((e) =>
        log(`cleanup of planning worktrees failed: ${e instanceof Error ? e.message : String(e)}`),
      );
  for (const run of store.uncleanedTerminal()) {
    if (active.has(run.key)) continue;
    const moved = await movedToDone(deps, run).catch((e) => {
      log(`cleanup of ${run.key} failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    });
    if (moved === null) continue;
    if (moved !== undefined) {
      await input.flush?.(moved);
      continue;
    }
    const task =
      run.worktree === null && run.phase === "done"
        ? settleMerged(deps, flows[run.kind], run)
        : run.worktree !== null || run.phase === "blocked"
          ? cleanupOne(deps, flows[run.kind], run, run.worktree)
          : undefined;
    if (task)
      await task.catch((e) =>
        log(`cleanup of ${run.key} failed: ${e instanceof Error ? e.message : String(e)}`),
      );
  }
}

async function movedToDone(deps: Deps, run: RunRecord): Promise<number | undefined> {
  const { config, store, forge, tracker } = deps;
  if (!config.moveToDoneOnMerge || run.kind !== "dev" || run.phase !== "done") return undefined;
  const prUrl = run.dev.prUrl;
  if (prUrl === null) return undefined;
  const issue = await tracker.get(run.issueNumber);
  if (issue.columnId !== config.columns.inReview) return undefined;
  const read = await forge
    .prState({ cwd: config.repoRoot, timeoutMs: config.commandTimeoutMs }, prUrl)
    .catch(() => undefined);
  if (!read?.ok) return undefined;
  if (read.state === "CLOSED") {
    if (!store.latestEvent(run.key, "pr_closed_unmerged"))
      store.event(run.key, "pr_closed_unmerged", { prUrl });
    return undefined;
  }
  if (read.state !== "MERGED") return undefined;
  const dedupe = `merged-done:${run.key}:${prUrl}`;
  store.transaction((tx) => {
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
  return issue.id;
}

const saveNote = (
  deps: Deps,
  run: RunRecord,
  kind: string,
  data: Record<string, string | number | boolean> = {},
): void => {
  if (run.cleanupNote === kind) return;
  deps.store.event(run.key, kind, data);
  deps.store.save({ ...run, cleanupNote: kind });
};

async function checkDoneOrKeep(deps: Deps, flow: Flow, run: RunRecord): Promise<boolean> {
  const done = await flow.whenDone(run);
  if (done === "keep") return false;
  if (done !== "remove") {
    saveNote(deps, run, done.note);
    return false;
  }
  return true;
}

async function cleanupOne(
  deps: Deps,
  flow: Flow,
  run: RunRecord,
  worktree: string | null,
): Promise<void> {
  const { config, tracker, store, clock } = deps;
  if (worktree !== null && !worktree.replace(/\/+$/, "").endsWith(`/${branchOf(run.issueNumber)}`))
    return;
  const issue = await tracker.get(run.issueNumber);
  const finish = () =>
    store.save({
      ...run,
      phase: "done",
      blockedReason: null,
      resumeFrom: null,
      cleanedAt: clock.now().toISOString(),
      cleanupNote: null,
    });
  if (issue.columnId === config.columns.canceled)
    return worktree === null ? void finish() : removeWorktree(deps, flow, run, worktree);
  if (run.phase === "blocked" && issue.columnId === config.columns.done) {
    if (run.kind === "dev" && run.dev.prUrl !== null && !(await checkDoneOrKeep(deps, flow, run)))
      return;
    return worktree === null ? void finish() : removeWorktree(deps, flow, run, worktree, true);
  }
  if (run.phase === "blocked") {
    const since = Date.parse(run.updatedAt);
    const waited = Math.floor((clock.now().getTime() - since) / 86_400_000);
    if (
      config.blockedReminderDays > 0 &&
      !Number.isNaN(since) &&
      waited >= config.blockedReminderDays
    )
      saveNote(deps, run, "blocked_stale", { days: waited });
    return;
  }
  if (
    worktree !== null &&
    issue.columnId === config.columns.done &&
    (await checkDoneOrKeep(deps, flow, run))
  )
    await removeWorktree(deps, flow, run, worktree);
}

async function settleMerged(deps: Deps, flow: Flow, run: RunRecord): Promise<void> {
  if (run.kind === "dev" && run.dev.prUrl !== null && (await checkDoneOrKeep(deps, flow, run)))
    deps.store.save({ ...run, cleanedAt: deps.clock.now().toISOString(), cleanupNote: null });
}

async function removeWorktree(
  deps: Deps,
  flow: Flow,
  run: RunRecord,
  worktree: string,
  merged = false,
): Promise<void> {
  const [{ config, store, clock, workspace }, branch] = [deps, branchOf(run.issueNumber)];
  const branches = [...new Set([run.localBranch, `worktree-${branch}`, branch])].filter(
    (b): b is string => b !== null,
  );
  const removal = await workspace.remove(
    { cwd: config.repoRoot, timeoutMs: config.commandTimeoutMs },
    worktree,
    branches,
    { runKey: run.key },
  );
  if (removal === "failed" || removal === "dirty")
    return saveNote(deps, run, removal === "failed" ? "cleanup_failed" : "cleanup_skipped_dirty");
  store.event(run.key, "cleaned");
  if (run.phase !== "done" && !merged) {
    const wasBlocked = run.phase === "blocked";
    store.save(
      applyPatch(run, {
        ...(wasBlocked ? { phase: "done", blockedReason: null } : {}),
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
  store.save({
    ...run,
    ...(run.phase === "blocked" ? { phase: "done", blockedReason: null, resumeFrom: null } : {}),
    cleanedAt: clock.now().toISOString(),
    cleanupNote: null,
  });
}
