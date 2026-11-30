import type { StoreOps } from "../db/store.ts";
// What a kind of run does, as against what every run shares (CYC-322).
//
// `Engine` holds what is the same for every run: the lock and the runs under way, the workers, the sessions, the
// events, the phase field, the network retries and the loop that drives a run from phase to phase. A `Flow` holds
// what one kind of run does differently: its phases, how it starts again, how it stops, when its worktree can go.
// An `Intake` is where new runs come from. A new kind is a new flow (and, when its work comes from somewhere else,
// a new intake), not another branch in the pipeline.
//
// A `Flow` is one work item's run: a `RunRecord`, phases the pipeline drives, Blocked when it cannot go on. A run that
// is not one work item's (the planning round, CYC-322) is an `OwnRun` its intake hands over: the pipeline holds its
// key and calls it, and the run keeps its own record and drives itself (operator/plan/index.ts).

import type { Tuning } from "../config-file.ts";
import type { CriteriaBook } from "../criteria.ts";
import type { TaskGraph } from "../graph.ts";
import type { Forge } from "../ports/forge.ts";
import type { Tracker } from "../ports/tracker.ts";
import type { Workspace } from "../ports/workspace.ts";
import type { Preflight } from "../preflight.ts";
import type { DevState, LoopStore, ResearchState, RunPatch, RunRecord } from "../store.ts";
import type {
  Clock,
  Config,
  Exec,
  ExecResult,
  Issue,
  Logger,
  LoopPhase,
  SessionRole,
  Sessions,
  TurnResult,
} from "../types.ts";
import { type Reconciler, writeIntent } from "./reconcile.ts";

export type StepResult =
  | { status: "idle" }
  | { status: "rejected"; key: string; reasons: string[] }
  | { status: "would-take"; key: string; criteria: number }
  | { status: "would-take"; key: string; kind: "research" | "design"; questions: number }
  | { status: "delivered"; key: string; prUrl: string; autoMerge: boolean }
  /** A research work item is published and Done (CYC-447): its report, and the follow-ups made in Backlog. */
  | { status: "researched"; key: string; docId: number; followups: string[] }
  | { status: "blocked"; key: string; reason: string }
  /** The run registered a wait and its step ended (CYC-550): the worker is free; a signal or the recheck time wakes it. */
  | { status: "waiting"; key: string; on: string }
  /** GitHub could not be reached after the retries: the run stays where it was and the loop waits (CYC-444). */
  | { status: "network_wait"; key: string; command: string }
  /** A planning round ended (CYC-322): how many work items it shaped, asked about, stopped on and left alone. */
  | {
      status: "planned";
      key: string;
      shaped: number;
      asked: number;
      stopped: number;
      abandoned: number;
    }
  /** A planning round stopped before shaping (triage could not be used): nothing was written. */
  | { status: "plan_stopped"; key: string; reason: string }
  | { status: "would-plan"; key: string }
  /** One step on a pull request a person opened (CYC-540): what came of it (a conclusion, a wait, a merge). */
  | { status: "pr_step"; key: string; outcome: string };

export type Deps = {
  config: Config;
  tracker: Tracker;
  sessions: Sessions;
  exec: Exec;
  /** Pull requests, CI, merging and PR comments: every `gh` the loop runs (CYC-477). */
  forge: Forge;
  /** git, worktrees and dependency install: every `git` the loop runs (CYC-477). */
  workspace: Workspace;
  store: LoopStore;
  clock: Clock;
  log: Logger;
  /** The loop's own environment; only the allowlisted parts of it go to the commands it runs. */
  env: Record<string, string | undefined>;
  /** Waits between CI status polls. Defaults to `Bun.sleep`. */
  sleep?: (ms: number) => Promise<void>;
  /** True once the loop has been asked to stop: no new work item is taken, runs already under way go on. */
  stopped?: () => boolean;
  /** How long delivery and Blocked wait for the last phase write to land before going on. Defaults to 10 s. */
  mirrorCapMs?: number;
  /**
   * Whether `step` itself asks the planning node after `Todo` (the old Work-loop intake). The assembled loop sets it
   * false: planning is the operator agent's, started by `planStep` when Todo has nothing to claim (CYC-488).
   */
  planInIntake?: boolean;
  /**
   * The Project's `tuning` (CYC-441): what it is at start, and how to read it again. `step()` reads before it takes
   * anything; a read that throws keeps the last good value. Without it, `config` is used as it is.
   */
  tuning?: { initial: Tuning; reload: () => Promise<Tuning> };
};

/** A GitHub command still fails with a network error after its retries: the run waits where it is, nothing is blocked. */
export class NetworkWait extends Error {
  constructor(readonly command: string) {
    super(`network down: ${command}`);
  }
}

/** A turn that did not end by itself blocks the run: it timed out or stopped for another reason. */
export const mustHaveEnded = (who: string, result: TurnResult): void => {
  if (result.timedOut) throw new Blocked(`${who} 会话单回合超时被取消。`);
  if (result.stopReason !== "end_turn")
    throw new Blocked(`${who} 会话回合异常结束（${result.stopReason}）。`);
};

export type RunKind = RunRecord["kind"];
export type Phase = RunRecord["phase"];
/**
 * Saves a patch of the run. With `also`, what it writes (intents, events) goes in the same transaction as the patch,
 * and the reconciler is flushed after it: a move that fails leaves the intent pending, not a step half done.
 */
export type Save = (patch: RunPatch, also?: (tx: StoreOps) => void) => Promise<void>;
export type EventData = Record<string, string | number | boolean>;

/**
 * A run cannot go on without a person. The message is what the person is told. `resumeFrom` is where to go on once
 * they put it back, when that is not the phase it stopped in.
 */
export type Asked = { comment: string; notice: string; session: { kind: string; id: string } };

export class Blocked extends Error {
  constructor(
    message: string,
    readonly resumeFrom?: Phase,
    /** A session asked a person to decide (CYC-494): the comment says so in its own words, and a Notice is written. */
    readonly asked?: Asked,
  ) {
    super(message);
  }
}

export const branchOf = (number: number) => `auto/cyc-${number}`;

export const tail = (text: string, max = 800): string =>
  text.length <= max ? text.trim() : `…${text.slice(text.length - max).trim()}`;

/** Keeps the start of a text (e.g. severity-ordered findings) and notes at the end when the rest is omitted. */
export const head = (text: string, max = 800): string => {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  let end = Math.max(0, max);
  if (end > 0 && end < trimmed.length) {
    const prev = trimmed.charCodeAt(end - 1);
    const next = trimmed.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
  }
  const kept = trimmed.slice(0, end).trimEnd();
  const omitted = [...trimmed.slice(end).trimStart()].length;
  return omitted > 0 ? `${kept}\n…（后略，共省略 ${omitted} 字符）` : kept;
};

/** Keeps a command/criterion header line and the tail of its output when a single failure exceeds `max`. */
const clipCommandEntry = (entry: string, max: number): string => {
  const trimmed = entry.trim();
  if (trimmed.length <= max) return trimmed;
  const nl = trimmed.indexOf("\n");
  if (nl > 0 && nl <= max - 40) {
    const header = trimmed.slice(0, nl).trimEnd();
    const body = trimmed.slice(nl + 1).trim();
    const budget = max - header.length - 2;
    return body.length <= budget + 1 ? `${header}\n${body}` : `${header}\n${tail(body, budget)}`;
  }
  return tail(trimmed, Math.max(1, max - 1));
};

/**
 * Truncates verification failure entries for tracker comments and Notices: a single command output keeps its header
 * and trailing error, while multiple failure entries preserve leading entries in order after clipping any oversized
 * entry from its end.
 */
export const clipFailureEntries = (entries: readonly string[], max = 1500): string => {
  if (entries.length === 0) return "";
  if (entries.length === 1) return clipCommandEntry(entries[0] ?? "", max);
  return head(entries.map((e) => clipCommandEntry(e, max)).join("\n\n"), max);
};

/** Prefix of dedupe keys for fix-round warning comments and `stuck` Notices (CYC-598). */
export const ROUND_WARN_NOTICE_PREFIX = "round_warn:";

/** Identifies one claim + human-resume cycle so re-claiming a done ticket gets fresh warning dedupe keys. */
export const roundWarnCycle = (tx: StoreOps, runKey: string): string =>
  `${tx.countEvents(runKey, "claimed")}-${tx.countEvents(runKey, "resumed")}`;

type FixRoundDecision =
  | { action: "block" }
  | { action: "continue"; nextRound: number; warn: boolean };

/**
 * Shared fix-round judgment (CYC-598): decides whether a failure has reached `maxFixRounds` or advances to
 * `nextRound = round + 1`, and whether entering `nextRound` triggers the non-blocking `warnFixRounds` warning.
 * `limitMode: "exclusive"` is for 0-based per-node counters (`node.rounds`) where `nextRound >= maxFixRounds` blocks.
 */
export const judgeFixRound = (
  round: number,
  config: Pick<Config, "maxFixRounds" | "warnFixRounds">,
  limitMode: "inclusive" | "exclusive" = "inclusive",
): FixRoundDecision => {
  const limit = limitMode === "exclusive" ? Math.max(1, config.maxFixRounds) : config.maxFixRounds;
  const nextRound = round + 1;
  const reachedLimit = limitMode === "exclusive" ? nextRound >= limit : round >= limit;
  if (reachedLimit) return { action: "block" };
  const warn =
    config.warnFixRounds > 0 && config.warnFixRounds < limit && nextRound === config.warnFixRounds;
  return { action: "continue", nextRound, warn };
};

type ParsedRoundWarn =
  | { scope: "run"; cycle: string; round: number }
  | { scope: "node"; cycle: string; nodeId: string; round: number };

const VALID_CYCLE = /^\d+-\d+$/;

/** Parses a `round_warn:` dedupe key so `loop/notices/list` knows which round/cycle keeps the Notice alive. */
export const parseRoundWarnDedupe = (dedupe: string): ParsedRoundWarn | undefined => {
  if (!dedupe.startsWith(ROUND_WARN_NOTICE_PREFIX)) return undefined;
  const parts = dedupe.slice(ROUND_WARN_NOTICE_PREFIX.length).split(":");
  if (parts.length === 3) {
    const cycle = parts[1] ?? "";
    const round = Number(parts[2]);
    if (VALID_CYCLE.test(cycle) && Number.isInteger(round) && round >= 1) {
      return { scope: "run", cycle, round };
    }
    return undefined;
  }
  if (parts.length === 5 && parts[2] === "node" && parts[3] !== "") {
    const cycle = parts[1] ?? "";
    const round = Number(parts[4]);
    if (VALID_CYCLE.test(cycle) && Number.isInteger(round) && round >= 1) {
      return { scope: "node", cycle, nodeId: parts[3] as string, round };
    }
    return undefined;
  }
  return undefined;
};

/** Formats the tracker warning comment posted when a run (or graph node) enters `warnFixRounds`. */
const formatRoundWarnComment = (args: {
  nextRound: number;
  maxFixRounds: number;
  summary: string;
  node?: { id: string; title: string };
}): string => {
  const lead =
    args.node !== undefined
      ? `提醒：节点 \`${args.node.id}\`（${args.node.title}）已连续失败 ${args.nextRound} 次（第 ${args.maxFixRounds} 次失败将停止自动修复并交给人处理），Loop 会继续自动修复，无需立刻介入。`
      : `提醒：当前任务已进入第 ${args.nextRound} 轮修复（上限 ${args.maxFixRounds} 轮，达到上限仍未通过将停止自动修复并交给人处理），Loop 会继续自动修复，无需立刻介入。`;
  return `${lead}\n\n当前核心问题：\n${args.summary}`;
};

type RoundWarnArgs = {
  run: Pick<RunRecord, "key">;
  issue: Pick<Issue, "id" | "number">;
  nextRound: number;
  maxFixRounds: number;
  /** Ordered findings text (head-truncated) or command/verify failure entries (each clipped from its tail). */
  findings: string | readonly string[];
  node?: { id: string; title: string };
  stage?: string;
  redact?: (text: string) => string;
  session?: { kind: string; id: string };
};

/**
 * Records a deduplicated fix-round warning in the current SQLite transaction: one tracker comment intent, one
 * active `stuck` Notice, and one `round_warned` event. Retrying the same round in the same claim/resume cycle is a no-op.
 */
export const recordRoundWarn = (tx: StoreOps, args: RoundWarnArgs): boolean => {
  const cycle = roundWarnCycle(tx, args.run.key);
  const dedupe =
    args.node !== undefined
      ? `${ROUND_WARN_NOTICE_PREFIX}${args.run.key}:${cycle}:node:${args.node.id}:${args.nextRound}`
      : `${ROUND_WARN_NOTICE_PREFIX}${args.run.key}:${cycle}:${args.nextRound}`;
  const redact = args.redact ?? ((text: string) => text);
  const summarize = (max: number): string =>
    typeof args.findings === "string"
      ? head(redact(args.findings), max)
      : clipFailureEntries(args.findings.map(redact), max);
  const body = formatRoundWarnComment({
    nextRound: args.nextRound,
    maxFixRounds: args.maxFixRounds,
    summary: summarize(1500),
    ...(args.node !== undefined ? { node: args.node } : {}),
  });
  const prefix =
    args.node !== undefined
      ? `节点 ${args.node.id} 已连续失败 ${args.nextRound}/${args.maxFixRounds} 次（仍在自动运行）`
      : `已进入第 ${args.nextRound}/${args.maxFixRounds} 轮修复（仍在自动运行）`;
  const noticeText = `${prefix}：${summarize(300)}`;

  const commentCreated = writeIntent(tx, {
    run: args.run.key,
    issue: args.issue,
    kind: "comment",
    dedupe,
    payload: { body },
  });
  const noticeCreated = tx.notice(args.run.key, "stuck", noticeText, dedupe, args.session);
  if (commentCreated || noticeCreated) {
    tx.event(args.run.key, "round_warned", {
      round: args.nextRound,
      maxFixRounds: args.maxFixRounds,
      ...(args.stage !== undefined ? { stage: args.stage } : {}),
      ...(args.node !== undefined ? { nodeId: args.node.id } : {}),
    });
    return true;
  }
  return false;
};

/** The phases as a person reads them, in the comment that says where a run stopped. */
export const PHASE_NAMES: Record<string, string> = {
  claimed: "领单",
  graph_plan: "规划执行图",
  dev: "开发",
  verify: "验证",
  qa: "独立审查",
  delivering: "交付",
  ci: "CI 检查",
  review: "PR 评审",
  research: "调研",
  research_qa: "调研 QA",
  publishing: "发布",
};

/** What a phase is handed: the run as it is now, and how to move it on. */
export type PhaseContext = {
  run: RunRecord;
  issue: Issue;
  book: CriteriaBook;
  /** True for the first session turn after a person put the work item back. */
  announce: boolean;
  save: Save;
};

export type PhaseDef = {
  /** What the work item's phase field shows while the run is in this phase. */
  field: LoopPhase;
  /** One go at the phase: it saves the next phase and returns nothing, or it ends the step with a result. */
  step: (ctx: PhaseContext) => Promise<StepResult | undefined> | Promise<void>;
  /** A session turn that tells a put-back run so: done once, then later turns in the same step do not. */
  announces?: true;
};

/** A ticket preflight that passed: which kind of run it is for, and what that kind needs to start. */
export type Accepted = Extract<Preflight, { ok: true }>;

/** What a new run of a kind starts with, besides what every run starts with. */
export type Opening = {
  /** The criteria the run is checked against; empty for a kind that has none. */
  specs: Parameters<typeof CriteriaBook.fromSpecs>[0];
  /** The kind's own state at the start: for a 大档 dev run, the documents and versions it starts on (CYC-328). */
  state: { kind: "dev"; dev: DevState } | { kind: "research" | "design"; research: ResearchState };
  /** The data of the `claimed` event. */
  claimed: EventData;
  /** CYC-508: optional Level-2 Task Graph parsed at preflight, persisted in the same transaction as the run. */
  graph?: TaskGraph;
};

/** The parts of `Engine` a flow may use. `d` is read at each use: it carries the config of the step under way. */
export type FlowHost = {
  readonly d: Deps;
  need<T>(value: T | undefined): T;
  /** Runs a GitHub command, again after a growing wait on a network error; out of retries it throws `NetworkWait`. */
  net<T>(
    key: string,
    command: string,
    fn: () => Promise<T>,
    failure: (result: T) => string | undefined,
  ): Promise<T>;
  netExec(key: string, command: string, fn: () => Promise<ExecResult>): Promise<ExecResult>;
  turn(
    key: string,
    sessionId: string,
    prompt: string,
    context: { role: SessionRole; worktree: string; timeoutMs: number; readRoots?: string[] },
  ): Promise<TurnResult>;
  mustHaveEnded(who: string, result: TurnResult): void;
  snapshot(worktree: string): Promise<string>;
  /** Does what is written down for the tracker (CYC-480). */
  readonly reconcile: Reconciler;
  clear(run: RunRecord, issue: Issue): Promise<void>;
  /**
   * The phase field of a work item a run that is not its own is on (a planning round shaping it): written in the
   * background as for any run, by the work item's key; `clearPhase` clears it and waits a short while for it to land.
   */
  mirror(key: string, issue: Issue, phase: LoopPhase | null): void;
  clearPhase(key: string, issue: Issue): Promise<void>;
};

/** How a run that cannot go on is stopped. */
export type BlockArgs = {
  run: RunRecord;
  issue: Issue;
  said: string;
  save: Save;
  resumeFrom: Phase | undefined;
  asked?: Asked | undefined;
};

export interface Flow {
  readonly kind: RunKind;
  /** The phases this kind goes through. `blocked` and `done` are not phases of any flow: a run there has stopped. */
  readonly phases: Partial<Record<Phase, PhaseDef>>;
  /** Where a put-back run starts again when it does not say, and the phase a block outside any phase is put in. */
  readonly firstPhase: Phase;
  /** The independent QA session of this kind. */
  readonly qa: {
    role: SessionRole;
    title: (key: string) => string;
    /** What QA's verdict is about, in a system-fault message: not a fault of 代码, or of 调研内容. */
    subject: string;
    /** Folders outside the worktree QA may read; undefined when none. */
    readRoots: (config: Config) => string[] | undefined;
  };
  /** Whether runs of this kind are taken up now. A run of a kind that is off waits in the state directory. */
  enabled(config: Config): boolean;
  /** The kind's part of a new run, from the preflight that accepted it. */
  open(accepted: Accepted, issue: Issue): Opening;
  /** `--dry-run`: what would be taken, said and returned. */
  wouldTake(issue: Issue, accepted: Accepted): StepResult;
  /**
   * On restart, a run no step holds: the work item to carry on with, and whether a person put it back; undefined
   * leaves it where it is.
   */
  stillWanted(run: RunRecord): Promise<{ issue: Issue; byPerson: boolean } | undefined>;
  /**
   * Before each phase: is the work item still where a person left it for the loop (Todo or In Progress, with `auto`)?
   * True, or the state type of the column it was moved to. A tracker out of reach throws `NetworkWait`.
   */
  stillMine(run: RunRecord): Promise<true | { stateType: string }>;
  /** On resume, a phase to go back to before going on (checks to run again), or undefined to go on where it is. */
  recheck(run: RunRecord, byPerson: boolean): Phase | undefined;
  /**
   * Before each phase of a run that is under way: a check particular to the kind. It may throw `Blocked`, or settle the
   * run by returning a result. `rebase` is true for the first check after a person put the run back.
   */
  beforePhase?(ctx: PhaseContext & { rebase: boolean }): Promise<StepResult | undefined>;
  /**
   * A person put a blocked run back: the kind's part of what starts again (the budgets of rounds, a merge left open).
   * Gets the run with the common part already reset, and returns it with its own part reset.
   */
  putBack(run: RunRecord): Promise<RunRecord>;
  /**
   * A person put a blocked run back (CYC-467): reads the work item again. When its body changed since the run last
   * read it, the criteria are read from the new body and the run says so to the next session turn. `undefined` when
   * nothing changed; `rejected` when the new body no longer passes the preflight (the work item is sent back).
   */
  reread?(
    run: RunRecord,
    issue: Issue,
  ): Promise<{ run: RunRecord; book?: CriteriaBook } | { rejected: string[] } | undefined>;
  /** The kind's part of a run whose worktree was removed while it was blocked: what no longer points at anything. */
  afterRemoved?(): RunPatch;
  /** A run ended or stopped: what the flow held in memory for it can go. */
  forget?(key: string): void;
  /**
   * Looks at what the runs waiting on the outside wait for, and signals the ones that can go on (CYC-550). Read-only
   * towards the runs; failures are the engine's to log. No worker, no choice lock.
   */
  watch?(): Promise<void>;
  /** Stops a run that cannot go on without a person, and says so. */
  block(args: BlockArgs): Promise<StepResult>;
  /** A run whose work item is in Done: whether its worktree can go now, or the event to note once instead. */
  whenDone(run: RunRecord): Promise<"remove" | "keep" | { note: string }>;
}

/**
 * A run that is not one work item's (CYC-322: a planning round). It has no `RunRecord`, no phase field of its own and
 * no Blocked: it keeps its own record, drives itself to the end and decides itself what a stop means. `Pipeline` only
 * holds its key while a step is on it, as for any run.
 */
export type OwnRun = {
  /** What `#active` holds while a step is on it, and the `run` of its events. */
  key: string;
  /** Writes what says the run has started. Called while the choice is still locked, so no other step starts it too. */
  open: () => Promise<void>;
  /** Drives the run, after the choice. */
  go: () => Promise<StepResult>;
  /** An error from `go` that is not the network's: the run ends here, so the next one can begin. */
  fail?: (error: unknown) => Promise<StepResult>;
  /** `--dry-run`: what would be started, said instead of `open` and `go`. */
  would: StepResult;
};

/** Where new runs come from. `Pipeline` asks its intakes in order and takes the first that has something. */
export interface Intake {
  /**
   * The next thing to take, skipping the keys in `held`: accepted (with its kind), rejected (with the reasons), a
   * run of its own to start or go on with (`begin`), or nothing, with a line that says why for `--dry-run`.
   */
  want(
    held: ReadonlySet<string>,
  ): Promise<
    | { take: Issue; accepted: Accepted }
    | { reject: Issue; reasons: string[] }
    | { begin: OwnRun }
    | { idle: string }
  >;
  /** What is done with a work item the intake would not take. */
  reject(issue: Issue, reasons: string[]): Promise<void>;
}

/** The run, and with it whatever `also` writes (intents, events) in one transaction. */
export const saveWith = async (
  store: LoopStore,
  run: RunRecord,
  also?: (tx: StoreOps) => void,
): Promise<RunRecord> => {
  if (also === undefined) return store.save(run);
  return store.transaction((tx) => {
    const saved = tx.save(run);
    also(tx);
    return saved;
  });
};
