import { type AgentOverrides, loadRoles, type Roles } from "./roles.ts";
import type { Verification } from "./verify-rules.ts";

const WORK_ITEM_KEY = /(?:[a-z0-9][a-z0-9-]*\.)?[A-Za-z][A-Za-z0-9]*-\d+/g;
export const workItemKeysIn = (t: string): string[] =>
  Array.from(t.matchAll(WORK_ITEM_KEY), (m) => m[0]);
export const shortProjectKey = (pk: string): string => pk.split(".").pop() ?? pk;

export const resolveProjectIssueKey = (pk: string, rawKey: string) => {
  if (!pk || !rawKey) return null;
  const short = shortProjectKey(pk);
  for (const pfx of [pk, short]) {
    if (
      rawKey.length > pfx.length + 1 &&
      rawKey[pfx.length] === "-" &&
      rawKey.slice(0, pfx.length).toLowerCase() === pfx.toLowerCase()
    ) {
      const rest = rawKey.slice(pfx.length + 1);
      const n = /^[1-9]\d*$/.test(rest) ? Number(rest) : 0;
      if (n > 0 && Number.isSafeInteger(n))
        return { number: n, shortKey: `${short}-${n}`, fullKey: `${pk}-${n}` };
    }
  }
  return null;
};
export const parseProjectIssueKey = resolveProjectIssueKey;

export const mapLimit = async <X, R>(
  items: readonly X[],
  limit: number,
  fn: (x: X, i: number) => Promise<R>,
): Promise<R[]> => {
  const out = new Array<R>(items.length);
  let [next, failed] = [0, false];
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i] as X, i);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
};

export type Priority = "urgent" | "high" | "medium" | "low";
export type Stage = "todo" | "inProgress" | "inReview" | "blocked" | "done";
export type LoopPhase =
  | "dev"
  | "verify"
  | "qa"
  | "ci"
  | "review"
  | "merge"
  | "research"
  | "researchQa"
  | "plan"
  | "planQa";
export type DocumentEntry = { id: number; title: string; parentId: number | null };
export type NewIssue = {
  typeId: number;
  title: string;
  description: string;
  columnId: number;
  parentId: number | null;
  priority?: Priority;
};
export type IssueComment = {
  id: number;
  replyToId: number | null;
  authorId: string;
  authorName: string;
  body: string;
  createdAt: string;
};
export type IssueDocument = {
  id: number;
  title: string;
  version: number;
  locked: boolean;
  archived: boolean;
};
export type PlannedIssue = {
  kind: "Feature" | "Bug";
  title: string;
  description: string;
  parentId: number | null;
  priority: Priority;
};
export type BacklogRow = {
  id: number;
  key: string;
  number: number;
  title: string;
  typeId: number | null;
  labelIds: number[];
  columnId: number;
  updatedAt: string;
};
type IssueRefs = {
  parent?: { number: number; key: string; title: string };
  links?: { kind: string; direction: string; key: string; title: string }[];
};
type IssueMeta = { statusSince?: string | null; updatedAt?: string | null; development?: unknown };
export type Issue = IssueRefs &
  IssueMeta & {
    id: number;
    number: number;
    key: string;
    title: string;
    description: string;
    priority: Priority | null;
    createdAt: string;
    columnId: number;
    labelIds: number[];
    typeId: number | null;
    subtaskCount: number | null;
    blockerColumnIds: number[] | null;
    parentId: number | null;
  };
export type PlanningTracker = {
  get(n: number): Promise<Issue>;
  listBacklog(): Promise<Issue[]>;
  listTodo(): Promise<Issue[]>;
  listInProgress(): Promise<Issue[]>;
  listBacklogRows(): Promise<BacklogRow[]>;
  listComments(i: Pick<Issue, "id" | "key">): Promise<IssueComment[]>;
  comment(i: Issue, t: string): Promise<void>;
  setTitle(i: Issue, t: string): Promise<void>;
  setDescription(i: Issue, d: string): Promise<void>;
  makeEpic(i: Issue): Promise<void>;
  setPriority(i: Issue, p: Priority): Promise<void>;
  createIssue(i: PlannedIssue): Promise<{ id: number; number: number }>;
  linkBlocks(from: Issue, toId: number): Promise<void>;
  markPending(i: Issue): Promise<void>;
  unmarkPending(i: Issue): Promise<void>;
  markAwaitingAnswer(i: Issue): Promise<void>;
  unmarkAwaitingAnswer(i: Issue): Promise<void>;
};
export type ExecResult = {
  code: number;
  output: string;
  timedOut: boolean;
  disconnected?: boolean;
  notAllowed?: string;
};
export type Exec = (
  argv: string[],
  o: { cwd: string; env: Record<string, string>; timeoutMs: number },
) => Promise<ExecResult>;
export interface Clock {
  now(): Date;
}
export type Logger = (line: string) => void;
type DocFlowConfig = {
  typeId: number;
  backlogColumn: number;
  folderId: number;
  readRoots: string[];
  maxFollowups: number;
};
type PlanLabels = {
  pending: number;
  awaitingAnswer: number;
  skip: number;
  fullProcess: number | null;
};
export type PlanningConfig = {
  labels: PlanLabels;
  backlogColumn: number;
  epicTypeId: number;
  templates: { feature: string; bug: string };
  maxPending: number;
  intervalMinutes: number;
  maxSplit: number;
  checkMinutes?: number;
  maxAsk?: number;
};
type ConfigSeed = {
  repoRoot: string;
  stateDir: string;
  columns: Record<Stage | "canceled", number>;
  autoLabelId: number;
  allowedTypeIds: number[];
  featureTypeId: number;
  bugTypeId: number;
};
const SCALAR_DEFAULTS = {
  workspaceMode: "daemon" as const,
  remote: "origin",
  baseRef: "origin/main",
  baseBranch: "main",
  maxCriteria: 12,
  maxFixRounds: 5,
  warnFixRounds: 3,
  releaseNodeModules: false,
  maxCiRetries: 2,
  maxConflictRounds: 1,
  maxReviewRetries: 2,
  maxInterruptRetries: 3,
  maxQaRetries: 2,
  maxVerifyRetries: 1,
  blockedReminderDays: 7,
  daemonUpdateHoldMinutes: 10,
  maxNetworkRetries: 3,
  ciPollIntervalMs: 30_000,
  ciTimeoutMs: 30 * 60_000,
  mergePollIntervalMs: 30_000,
  mergeTimeoutMs: 10 * 60_000,
  turnTimeoutMs: 30 * 60_000,
  commandTimeoutMs: 20 * 60_000,
};
export type Config = AgentOverrides &
  ConfigSeed &
  typeof SCALAR_DEFAULTS & {
    ciChecks: string[];
    networkRetryDelaysMs: number[];
    roles: Roles;
    fullFlowLabelId: number | null;
    docsBase: string | null;
    research: DocFlowConfig | null;
    design: DocFlowConfig | null;
    planning: PlanningConfig | null;
    prReview: { maxReviewsPerPr: number } | null;
    operator: { blockedThreshold: number; inspectIntervalMinutes: number };
    projectKey: string | null;
    repoSlug: string | null;
    verification: Verification | null;
    autoMerge: boolean;
    moveToDoneOnMerge: boolean;
    graphFromIssueBody: boolean;
  };
export const DEFAULT_CHECK_MINUTES = 5;
export const DEFAULT_MAX_ASK = 3;
export const MAX_QUESTIONS = 2;
export const OPERATOR_VERBS = [
  "cancel_turn",
  "restart_run",
  "note_dev",
  "edit_criteria",
  "resolve_conflict",
] as const;
export type OperatorVerb = (typeof OPERATOR_VERBS)[number];

export const defaultConfig = (partial: ConfigSeed): Config => ({
  ...SCALAR_DEFAULTS,
  ciChecks: ["check", "browser", "integration"],
  networkRetryDelaysMs: [10_000, 30_000, 60_000],
  roles: loadRoles(),
  fullFlowLabelId: null,
  docsBase: null,
  research: null,
  design: null,
  planning: null,
  prReview: null,
  operator: { blockedThreshold: 3, inspectIntervalMinutes: 60 },
  projectKey: null,
  repoSlug: null,
  verification: null,
  autoMerge: true,
  moveToDoneOnMerge: false,
  graphFromIssueBody: false,
  ...partial,
});

export type SessionRole =
  | "dev"
  | "qa"
  | "result_doc"
  | "review"
  | "research"
  | "research_qa"
  | "triage"
  | "shape"
  | "shape_qa"
  | "graph_planner"
  | "operator";
export type TurnResult = {
  stopReason: string;
  text: string;
  timedOut: boolean;
  interrupted?: boolean;
};
export class SessionLost extends Error {}
type WtSpec = { base: string; name: string; detach?: boolean };
export type SessionInput = {
  role: SessionRole;
  agent: string;
  model?: string;
  effort?: string;
  title: string;
  cwd: string;
  run?: string;
  worktree?: WtSpec;
  plugins?: string[];
};
export type TurnContext = {
  run: string;
  role: SessionRole;
  worktree: string;
  timeoutMs: number;
  readRoots?: string[];
  onActivity?: () => void;
};
export type Sessions = {
  create(input: SessionInput): Promise<{ sessionId: string; cwd: string; branch: string | null }>;
  turn(sessionId: string, prompt: string, context: TurnContext): Promise<TurnResult>;
  cancel?(sessionId: string): Promise<boolean>;
  delete?(sessionId: string): Promise<void>;
  updatePending?(): Promise<string | null>;
};
