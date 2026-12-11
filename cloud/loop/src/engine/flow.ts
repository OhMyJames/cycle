import type { Tuning } from "../config-file.ts";
import type { CriteriaBook } from "../criteria.ts";
import type { StoreOps } from "../db/store.ts";
import type { TaskGraph } from "../graph.ts";
import type { TicketDocumentsPort } from "../ports/documents.ts";
import type { Forge } from "../ports/forge.ts";
import type { Tracker } from "../ports/tracker.ts";
import type { Workspace } from "../ports/workspace.ts";
import type { Preflight } from "../preflight.ts";
import type { DevState, LoopStore, ResearchState, RunPatch, RunRecord } from "../store.ts";
import type * as T from "../types.ts";
import type { Reconciler } from "./reconcile.ts";

export type StepResult =
  | { status: "idle" }
  | { status: "rejected"; key: string; reasons: string[] }
  | { status: "would-take"; key: string; criteria: number }
  | { status: "would-take"; key: string; kind: "research" | "design"; questions: number }
  | { status: "delivered"; key: string; prUrl: string; autoMerge: boolean }
  | { status: "researched"; key: string; docId: number; followups: string[] }
  | { status: "blocked"; key: string; reason: string }
  | { status: "waiting"; key: string; on: string }
  | { status: "network_wait"; key: string; command: string }
  | {
      status: "planned";
      key: string;
      shaped: number;
      asked: number;
      stopped: number;
      abandoned: number;
    }
  | { status: "plan_stopped"; key: string; reason: string }
  | { status: "would-plan"; key: string }
  | { status: "pr_step"; key: string; outcome: string };

export type Deps = {
  config: T.Config;
  tracker: Tracker;
  sessions: T.Sessions;
  exec: T.Exec;
  forge: Forge;
  workspace: Workspace;
  store: LoopStore;
  clock: T.Clock;
  log: T.Logger;
  env: Record<string, string | undefined>;
  sleep?: (ms: number) => Promise<void>;
  stopped?: () => boolean;
  mirrorCapMs?: number;
  planInIntake?: boolean;
  tuning?: { initial: Tuning; reload: () => Promise<Tuning> };
  ticketDocuments?: TicketDocumentsPort;
};

export class NetworkWait extends Error {
  constructor(readonly command: string) {
    super(`network down: ${command}`);
  }
}

export const mustHaveEnded = (who: string, res: T.TurnResult): void => {
  if (res.timedOut) throw new Blocked(`${who} 会话单回合超时被取消。`);
  if (res.stopReason !== "end_turn")
    throw new Blocked(`${who} 会话回合异常结束（${res.stopReason}）。`);
};

export type RunKind = RunRecord["kind"];
export type Phase = RunRecord["phase"];
export type Save = (patch: RunPatch, also?: (tx: StoreOps) => void) => Promise<void>;
export type EventData = Record<string, string | number | boolean>;
export type Asked = { comment: string; notice: string; session: { kind: string; id: string } };

export class Blocked extends Error {
  constructor(
    message: string,
    readonly resumeFrom?: Phase,
    readonly asked?: Asked,
  ) {
    super(message);
  }
}

export const branchOf = (n: number) => `auto/cyc-${n}`;
export const tail = (t: string, max = 800): string =>
  t.length <= max ? t.trim() : `…${t.slice(t.length - max).trim()}`;
export const head = (text: string, max = 800): string => {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  let end = Math.max(0, max);
  if (end > 0 && end < trimmed.length) {
    const [prev, next] = [trimmed.charCodeAt(end - 1), trimmed.charCodeAt(end)];
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
  }
  const kept = trimmed.slice(0, end).trimEnd();
  const omitted = [...trimmed.slice(end).trimStart()].length;
  return omitted > 0 ? `${kept}\n…（后略，共省略 ${omitted} 字符）` : kept;
};

export const judgeFixRound = (
  round: number,
  cfg: Pick<T.Config, "maxFixRounds" | "warnFixRounds">,
  mode: "inclusive" | "exclusive" = "inclusive",
): { action: "block" } | { action: "continue"; nextRound: number; warn: boolean } => {
  const limit = mode === "exclusive" ? Math.max(1, cfg.maxFixRounds) : cfg.maxFixRounds;
  const nextRound = round + 1;
  if (mode === "exclusive" ? nextRound >= limit : round >= limit) return { action: "block" };
  return {
    action: "continue",
    nextRound,
    warn: cfg.warnFixRounds > 0 && cfg.warnFixRounds < limit && nextRound === cfg.warnFixRounds,
  };
};

export const PHASE_NAMES: Record<string, string> = {
  claimed: "领单",
  graph_plan: "规划执行图",
  dev: "开发",
  verify: "验证",
  qa: "独立审查",
  result_doc: "结果文档",
  delivering: "交付",
  ci: "CI 检查",
  review: "PR 评审",
  research: "调研",
  research_qa: "调研 QA",
  publishing: "发布",
};

export type PhaseContext = {
  run: RunRecord;
  issue: T.Issue;
  book: CriteriaBook;
  announce: boolean;
  save: Save;
};
export type PhaseDef = {
  field: T.LoopPhase;
  step: (ctx: PhaseContext) => Promise<StepResult | undefined> | Promise<void>;
  announces?: true;
};
export type Accepted = Extract<Preflight, { ok: true }>;
type OpeningState =
  | { kind: "dev"; dev: DevState }
  | { kind: "research" | "design"; research: ResearchState };
export type Opening = {
  specs: Parameters<typeof CriteriaBook.fromSpecs>[0];
  state: OpeningState;
  claimed: EventData;
  events?: { kind: string; data: EventData }[];
  graph?: TaskGraph;
};
type TurnCtx = { role: T.SessionRole; worktree: string; timeoutMs: number; readRoots?: string[] };
export type FlowHost = {
  readonly d: Deps;
  need<V>(value: V | undefined): V;
  net<V>(
    key: string,
    cmd: string,
    fn: () => Promise<V>,
    fail: (r: V) => string | undefined,
  ): Promise<V>;
  netExec(key: string, cmd: string, fn: () => Promise<T.ExecResult>): Promise<T.ExecResult>;
  turn(key: string, sid: string, prompt: string, ctx: TurnCtx): Promise<T.TurnResult>;
  mustHaveEnded(who: string, res: T.TurnResult): void;
  snapshot(worktree: string): Promise<string>;
  readonly reconcile: Reconciler;
  clear(run: RunRecord, issue: T.Issue): Promise<void>;
  mirror(key: string, issue: T.Issue, phase: T.LoopPhase | null): void;
  clearPhase(key: string, issue: T.Issue): Promise<void>;
};
export type BlockArgs = {
  run: RunRecord;
  issue: T.Issue;
  said: string;
  save: Save;
  resumeFrom: Phase | undefined;
  asked?: Asked | undefined;
};
type QaSpec = {
  role: T.SessionRole;
  title: (k: string) => string;
  subject: string;
  readRoots: (c: T.Config) => string[] | undefined;
};
type RereadRes = { run: RunRecord; book?: CriteriaBook } | { rejected: string[] } | undefined;
export type Flow = {
  readonly kind: RunKind;
  readonly phases: Partial<Record<Phase, PhaseDef>>;
  readonly firstPhase: Phase;
  readonly qa: QaSpec;
  enabled(config: T.Config): boolean;
  open(accepted: Accepted, issue: T.Issue): Opening;
  stillWanted(run: RunRecord): Promise<{ issue: T.Issue; byPerson: boolean } | undefined>;
  stillMine(run: RunRecord): Promise<true | { stateType: string }>;
  recheck(run: RunRecord, byPerson: boolean): Phase | undefined;
  beforePhase?(ctx: PhaseContext & { rebase: boolean }): Promise<StepResult | undefined>;
  putBack(run: RunRecord): Promise<RunRecord>;
  reread?(run: RunRecord, issue: T.Issue): Promise<RereadRes>;
  afterRemoved?(): RunPatch;
  forget?(key: string): void;
  watch?(): Promise<void>;
  block(args: BlockArgs): Promise<StepResult>;
  whenDone(run: RunRecord): Promise<"remove" | "keep" | { note: string }>;
};
export type OwnRun = {
  key: string;
  open: () => Promise<void>;
  go: () => Promise<StepResult>;
  fail?: (e: unknown) => Promise<StepResult>;
};
type WantRes =
  | { take: T.Issue; accepted: Accepted }
  | { reject: T.Issue; reasons: string[] }
  | { begin: OwnRun }
  | { idle: string };
export interface Intake {
  want(held: ReadonlySet<string>): Promise<WantRes>;
  reject(issue: T.Issue, reasons: string[]): Promise<void>;
}
export const saveWith = async (
  store: LoopStore,
  run: RunRecord,
  also?: (tx: StoreOps) => void,
): Promise<RunRecord> =>
  also === undefined
    ? store.save(run)
    : store.transaction((tx) => {
        also(tx);
        return tx.save(run);
      });
