// The `loop/` methods (CYC-482, docs/protocol.md §17): board, runs, Notices, approve or return, status. This is the
// only place besides the pipeline that talks to itsaplan, and it answers in the shapes `@cycle/protocol` defines. A
// failure reaches the client as a fixed word (`data.reason`), never the tracker's text, a path or a token.

import {
  LOOP_API_RUNS_LIST,
  LOOP_BOARD_GET,
  LOOP_GRAPH_ACT,
  LOOP_INTENTS_RETRY,
  LOOP_NOTICES_LIST,
  LOOP_OPERATOR_ACTIONS_LIST,
  LOOP_OPERATOR_ACTIONS_UNDO,
  LOOP_RUN_CANCEL,
  LOOP_RUN_DISMISS,
  LOOP_RUN_GET,
  LOOP_STATS_GET,
  LOOP_STATUS,
  LOOP_TICKET_GET,
  LOOP_TICKETS_ACT,
  LOOP_TIMELINE_LIST,
  LoopApiRunsListParamsSchema,
  type LoopBoard,
  type LoopCard,
  type LoopCardEligibility,
  type LoopColumn,
  type LoopGraph,
  LoopGraphActParamsSchema,
  type LoopGraphActResult,
  type LoopGraphSummary,
  LoopIntentsRetryParamsSchema,
  type LoopNotice,
  type LoopNoticeKind,
  LoopNoticesListParamsSchema,
  type LoopOperatorAction,
  LoopOperatorActionsListParamsSchema,
  type LoopOperatorActionsListResult,
  LoopOperatorActionsUndoParamsSchema,
  type LoopOperatorActionsUndoResult,
  LoopOperatorVerbSchema,
  LoopProjectParamsSchema,
  LoopRunCancelParamsSchema,
  type LoopRunCancelResult,
  type LoopRunDetail,
  LoopRunDismissParamsSchema,
  type LoopRunDismissResult,
  LoopRunGetParamsSchema,
  type LoopRunSummary,
  type LoopSessionKind,
  type LoopSessionRef,
  LoopStatsGetParamsSchema,
  type LoopStatsGetResult,
  type LoopStatusResult,
  type LoopTicketAction,
  type LoopTicketAttention,
  type LoopTicketChat,
  type LoopTicketDetail,
  LoopTicketGetParamsSchema,
  type LoopTicketResult,
  LoopTicketsActParamsSchema,
  type LoopTimelineEntry,
  LoopTimelineListParamsSchema,
  type LoopTimelineListResult,
  type LoopTimelineStep,
  type LoopTimelineStepStatus,
} from "@cycle/protocol/loop";
import { parseVerify } from "./criteria.ts";
import { SqliteStore } from "./db/store.ts";
import {
  type DeepConfig,
  deepEligibility,
  isFullFlowCard,
  structuralEligibility,
  UNKNOWN_ELIGIBILITY,
} from "./eligibility.ts";
import { parseHeartbeat } from "./engine/heartbeat.ts";
import { parseRoundWarnDedupe, roundWarnCycle } from "./flows/rounds.ts";
import type { TaskGraph } from "./graph.ts";
import { criteriaUndoable, undoOperatorAction } from "./operator/execute.ts";
import { NOTE_EVENTS, pendingNotes } from "./operator/notes.ts";
import { toIssue } from "./plan-mcp.ts";
import type { Tracker } from "./ports/tracker.ts";
import { startedColumnRole } from "./project.ts";
import { computeStats } from "./stats.ts";
import { type LoopStore, type PlanRound, prUrlOf, type RunRecord } from "./store.ts";
import type { Issue, IssueComment } from "./types.ts";
import type { Verification } from "./verify-rules.ts";

/** What the API uses of itsaplan. `PlanTracker` has all of it; tests give a fake. */
export interface ApiTracker {
  getProject(): Promise<unknown>;
  listRows(columnId: number, limit: number): Promise<unknown[]>;
  get(number: number): Promise<Issue>;
  listComments(issue: Pick<Issue, "id" | "key">): Promise<IssueComment[]>;
  moveToColumn(issue: Pick<Issue, "id">, columnId: number): Promise<void>;
  setLabelIds(issue: Pick<Issue, "id">, labelIds: number[]): Promise<void>;
  comment(issue: Issue, text: string): Promise<void>;
  /** The operator's `edit_criteria` writes the description; a tracker without it makes that action fail. */
  setDescription?(issue: Issue, description: string): Promise<void>;
  /** Only a 大档 card's eligibility reads documents; a tracker without these says `unknown` for such a card. */
  listIssueDocuments?: Tracker["listIssueDocuments"];
  getDocumentContent?: Tracker["getDocumentContent"];
}

/** One Project as the API sees it. Label names come from the config; ids are looked up in `get_project` each time. */
export type ProjectApi = {
  projectKey: string;
  tracker: ApiTracker;
  store: LoopStore;
  labels: { auto: string; pending: string; skip: string; fullProcess?: string };
  /** What the board's 「能不能交给 Loop」 checks against (CYC-557); unset: Feature and Bug, at most 8 criteria. */
  eligibility?: {
    maxCriteria: number;
    featureType: string;
    bugType: string;
    researchType?: string;
    designType?: string;
  };
  /** The Project's verification (D5): the forms a graph node's verify may take. Null or absent: the bun rules. */
  verification?: Verification | null | undefined;
  /** D23 N2: a work item's graph is read from its body; the board checks it as the run would. */
  graphFromIssueBody?: boolean | undefined;
  workers: number;
  /** Cancels an active turn for `key` (CYC-484). */
  cancelRun?: (key: string) => Promise<boolean>;
  /** Coordinates a blocked-run mutation with the engine's `#exclusive` lock and `#active` set (CYC-590). */
  runIfInactive?: <T>(
    key: string,
    fn: () => T | Promise<T>,
  ) => Promise<{ status: "ok"; value: T } | { status: "active" } | { status: "busy" }>;
};

export type LoopApi = {
  version: string;
  /** When this process started. */
  startedAt: Date;
  now: () => Date;
  /** Behaviour only: a method name and counts. */
  log: (line: string) => void;
  projects: ProjectApi[];
};

/** Whether the caller may see a Project, by its key. */
export type ProjectScope = (projectKey: string) => boolean;

export class ApiError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly reason?: string,
  ) {
    super(message);
  }
}
const invalid = (reason: string) => new ApiError(-32602, "Invalid params", reason);

export const BOARD_TTL_MS = 15_000;
/** A 大档 card's documents change without moving the issue's `updatedAt`, so its check expires. */
export const ELIGIBILITY_TTL_MS = 60_000;
/** Deep checks (one `tracker.get` each, more for a 大档 card) one board read may start, and how many run at once. */
export const ELIGIBILITY_BUDGET = 40;
const ELIGIBILITY_CONCURRENCY = 8;
const DEFAULT_ELIGIBILITY = { maxCriteria: 8, featureType: "Feature", bugType: "Bug" };
const DEFAULT_FULL_FLOW_LABEL = "完整流程";
/** Done and Canceled grow without end; the board shows the latest ones only. */
const CLOSED_COLUMN_LIMIT = 30;
const OPEN_COLUMN_LIMIT = 100;
/** A reason is a summary, not the comment. */
const REASON_CHARS = 140;
const REASON_LOOKUPS = 20;
/** A run the loop says it is working on but has not reported for this long is `stuck`. */
export const STALE_HEARTBEAT_MS = 15 * 60_000;
/** A permission request nobody answered for a day is no longer news. */
const PERMISSION_TTL_MS = 24 * 60 * 60_000;

const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(rec) : []);

type Column = { id: number; name: string; stateType: LoopColumn["stateType"]; position: number };
const STATE_ORDER = ["backlog", "unstarted", "started", "completed", "canceled"] as const;

type Setup = {
  columns: Column[];
  labels: Map<number, string>;
  labelIds: Map<string, number>;
  types: Map<number, string>;
};

const setupOf = (reply: unknown): Setup => {
  const body = rec(reply);
  const data = rec(body.data ?? body);
  const columns = list(data.columns)
    .map((c) => ({
      id: Number(c.id),
      name: String(c.name ?? ""),
      stateType: String(c.stateType) as Column["stateType"],
      position: Number(c.position ?? 0),
    }))
    .filter((c) => Number.isInteger(c.id) && STATE_ORDER.includes(c.stateType))
    .sort(
      (a, b) =>
        STATE_ORDER.indexOf(a.stateType) - STATE_ORDER.indexOf(b.stateType) ||
        a.position - b.position,
    );
  const labels = new Map<number, string>();
  const labelIds = new Map<string, number>();
  for (const l of list(data.labels)) {
    labels.set(Number(l.id), String(l.name));
    labelIds.set(String(l.name).toLowerCase(), Number(l.id));
  }
  const types = new Map(list(data.issueTypes).map((t) => [Number(t.id), String(t.name)]));
  if (columns.length === 0) throw new Error("no columns");
  return { columns, labels, labelIds, types };
};

/** The short key in `CYC-12`: `get_project` takes `<team>.CYC`, an issue's key does not carry the team. */
const prefixOf = (projectKey: string): string => projectKey.split(".").pop() ?? projectKey;

/**
 * Normalises a ticket key for `projectKey`: accepts both `<KEY>-N` and `<team>.<KEY>-N` (team and prefix matched
 * case-insensitively), rejecting other teams or projects.
 */
const parseTicketKey = (
  projectKey: string,
  key: string,
): { number: number; shortKey: string } | null => {
  const match = /^(.+)-(\d+)$/.exec(key);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  const given = match[1].toLowerCase();
  const short = prefixOf(projectKey);
  if (given !== projectKey.toLowerCase() && given !== short.toLowerCase()) return null;
  const number = Number(match[2]);
  return { number, shortKey: `${short}-${number}` };
};

const finished = (run: RunRecord): boolean => run.phase === "done";
type StoredNotice = ReturnType<SqliteStore["notices"]>[number];
const isActiveReviewNotice = (
  n: StoredNotice,
  latestReview: ReadonlyMap<string, number>,
  run: RunRecord | undefined,
): boolean =>
  latestReview.get(n.runKey) === n.id &&
  (run === undefined ||
    (finished(run) && run.cleanedAt === null && !(run.updatedAt > n.createdAt)));
const runState = (run: RunRecord): LoopRunSummary["state"] =>
  run.phase === "done" ? "done" : run.phase === "blocked" ? "blocked" : "active";

const summaryOf = (run: RunRecord): LoopRunSummary => ({
  key: run.key,
  title: run.title,
  kind: run.kind === "design" ? "research" : run.kind,
  phase: run.phase,
  state: runState(run),
  round: run.round,
  startedAt: run.startedAt,
  updatedAt: run.updatedAt,
});

/** A graph in short: counts by status and the node the loop is at. */
export const graphSummaryOf = (full: TaskGraph, roles?: readonly string[]): LoopGraphSummary => {
  // Counts follow what the client can see: nodes of roles it does not know are left out.
  const graph = graphOf(full, roles);
  // Progress counts Dev nodes only: a QA node that rejects is itself `passed`, and QA rounds would inflate it.
  const devNodes = graph.nodes.filter((n) => n.role !== "qa");
  const count = (status: string) => devNodes.filter((n) => n.status === status).length;
  const current = graph.nodes.find((n) => n.id === graph.currentNodeId);
  return {
    source: graph.source,
    total: devNodes.length,
    passed: count("passed"),
    failed: count("failed"),
    blocked: count("blocked"),
    running: count("running"),
    currentNodeId: graph.currentNodeId,
    currentNodeTitle: current?.title ?? null,
  };
};

/** Roles an older client does not know; it only gets nodes of these roles when it says it does. */
const NEW_ROLES: ReadonlySet<string> = new Set(["research", "design"]);

/** Summaries only carry counts and the current node's title, so they count every role. */
const SUMMARY_ROLES: readonly string[] = ["research", "design"];

/** The full graph as the API sends it: nodes in `position` order. */
const graphOf = (graph: TaskGraph, roles?: readonly string[]): LoopGraph => {
  const known = (role: string) => !NEW_ROLES.has(role) || (roles?.includes(role) ?? false);
  const dropped = new Set(graph.nodes.filter((n) => !known(n.role)).map((n) => n.id));
  const nodes = graph.nodes
    .filter((n) => !dropped.has(n.id))
    .map((n) =>
      n.dependsOn.some((d) => dropped.has(d)) || n.inputs.some((i) => dropped.has(i.fromNodeId))
        ? {
            ...n,
            dependsOn: n.dependsOn.filter((d) => !dropped.has(d)),
            inputs: n.inputs.filter((i) => !dropped.has(i.fromNodeId)),
          }
        : n,
    )
    .sort((a, b) => a.position - b.position);
  return {
    ...graph,
    currentNodeId:
      graph.currentNodeId !== null && dropped.has(graph.currentNodeId) ? null : graph.currentNodeId,
    nodes,
  };
};

/** The sessions a run holds, with the role each plays. */
export const sessionsOf = (run: RunRecord): LoopSessionRef[] => {
  const out: LoopSessionRef[] = [];
  const add = (kind: LoopSessionKind, id: string | null) => {
    if (id !== null) out.push({ kind, id });
  };
  if (run.kind === "dev") {
    add("dev", run.devSessionId);
    add("qa", run.qaSessionId);
    add("review", run.dev.reviewSessionId);
  } else {
    add("research", run.devSessionId);
    add("research_qa", run.qaSessionId);
  }
  return out;
};

/** Which session a run in this phase is waiting on: the one whose turn it is. */
const sessionOfPhase = (run: RunRecord, phase: string | null): LoopSessionRef | null => {
  const all = sessionsOf(run);
  const of = (kind: LoopSessionKind) => all.find((s) => s.kind === kind) ?? null;
  const kind: LoopSessionKind | null =
    phase === "qa"
      ? "qa"
      : phase === "review"
        ? "review"
        : phase === "research_qa"
          ? "research_qa"
          : phase === "research" || phase === "publishing"
            ? "research"
            : phase === null
              ? null
              : "dev";
  return (kind === null ? null : of(kind)) ?? all[0] ?? null;
};

/** The session of a run that has this id, for a Notice written when a session waits for a person. */
export const sessionOfId = (run: RunRecord, sessionId: string): LoopSessionRef | undefined =>
  sessionsOf(run).find((s) => s.id === sessionId);

const sqlite = (store: LoopStore): SqliteStore | null =>
  store instanceof SqliteStore ? store : null;

/** Words for what went wrong with the tracker. */
const failWord = (error: unknown): "offline" | "forbidden" | "conflict" | "refused" => {
  const text = error instanceof Error ? error.message : "";
  if (/\b40[13]\b/.test(text)) return "forbidden";
  if (/\b409\b/.test(text)) return "conflict";
  if (/timed out|timeout|fetch|network|ECONN|ENOTFOUND|\b5\d\d\b|unreachable/i.test(text))
    return "offline";
  return "refused";
};

/** What a started column is for, by Loop's convention (project.ts): the 1st is In Progress, the 2nd In Review, the 3rd Blocked. */
type Role = "progress" | "review" | "blocked";
const roleOf = (setup: Setup, column: Column): Role | undefined =>
  startedColumnRole(setup.columns, column.id) ?? undefined;

/**
 * The buttons a ticket gets: Done has none, and in Doing a ticket with `auto` is Loop's, so it has none either. The
 * exception is Blocked: Loop has stopped there and waits for a person. In Backlog, `approve` is shown only when the
 * ticket passes the structural check (allowed type and no subtasks; CYC-584).
 */
export const actionsOf = (
  stateType: string,
  auto: boolean,
  role?: Role,
  pending = false,
  approvable = true,
): LoopTicketAction[] => {
  if (stateType === "backlog")
    return [
      ...(approvable ? (["approve"] as const) : []),
      ...(pending ? (["return"] as const) : []),
    ];
  if (stateType === "unstarted") return ["to_backlog"];
  if (stateType === "started") return auto && role !== "blocked" ? [] : ["to_backlog", "to_todo"];
  return [];
};

type EligibilityTypes = {
  options: NonNullable<ProjectApi["eligibility"]>;
  featureTypeId: number;
  bugTypeId: number;
  researchIds: number[];
  designIds: number[];
  allowedTypeIds: number[];
};

const eligibilityTypesOf = (project: ProjectApi, setup: Setup): EligibilityTypes => {
  const options: NonNullable<ProjectApi["eligibility"]> =
    project.eligibility ?? DEFAULT_ELIGIBILITY;
  const typeId = (name: string | undefined): number[] => {
    if (name === undefined) return [];
    const id = [...setup.types].find(([, n]) => n.toLowerCase() === name.toLowerCase())?.[0];
    return id === undefined ? [] : [id];
  };
  const featureTypeId = typeId(options.featureType)[0] ?? -1;
  const bugTypeId = typeId(options.bugType)[0] ?? -1;
  const researchIds = typeId(options.researchType);
  const designIds = typeId(options.designType);
  const allowedTypeIds = [featureTypeId, bugTypeId, ...researchIds, ...designIds].filter(
    (id) => id >= 0,
  );
  return { options, featureTypeId, bugTypeId, researchIds, designIds, allowedTypeIds };
};

const EMPTY_PARENT_IDS: ReadonlySet<number> = new Set();

/** True when a Backlog issue passes the structural check (allowed type and no subtasks; CYC-584). */
const isApprovableIssue = (
  project: ProjectApi,
  setup: Setup,
  issue: Pick<Issue, "id" | "typeId" | "subtaskCount">,
  parentIds: ReadonlySet<number> = EMPTY_PARENT_IDS,
): boolean => {
  const { allowedTypeIds } = eligibilityTypesOf(project, setup);
  return (
    structuralEligibility(
      {
        id: issue.id,
        typeId: issue.typeId,
        subtaskCount: issue.subtaskCount,
        typeName: issue.typeId === null ? null : (setup.types.get(issue.typeId) ?? null),
      },
      { allowedTypeIds, parentIds },
    ) === undefined
  );
};

/**
 * What an agent may do with a ticket: Backlog and Todo, a new conversation; a Todo ticket with `auto` is queued for
 * Loop, so none. In Progress: only to look. The rest: nothing.
 */
export const chatOf = (stateType: string, role?: Role, auto = false): LoopTicketChat =>
  stateType === "backlog"
    ? "new"
    : stateType === "unstarted"
      ? auto
        ? "none"
        : "new"
      : stateType === "started" && role === "progress"
        ? "watch"
        : "none";

/** The `## 验收标准` (or `## Acceptance criteria`) section as its items. */
export const acceptanceOf = (body: string): string[] => {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => /^##\s+(验收标准|acceptance criteria)\s*$/i.test(l.trim()));
  if (start === -1) return [];
  const items: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    const item = /^\s*(?:\d+[.)]|[-*])\s+(.*\S)/.exec(line);
    if (item?.[1] !== undefined) items.push(item[1]);
    else if (items.length > 0 && /^\s+\S/.test(line)) items[items.length - 1] += ` ${line.trim()}`;
  }
  return items;
};

const PR_URL = /https:\/\/[^\s)<>\]"'`]+\/(?:pull|merge_requests)\/\d+/g;

/** Pull or merge request addresses: those in the ticket's development links, and in its text. https only. */
export const linksOf = (development: unknown, body: string): string[] => {
  const found = new Set<string>(body.match(PR_URL) ?? []);
  const walk = (v: unknown, depth: number) => {
    if (depth > 4) return;
    if (typeof v === "string") for (const u of v.match(PR_URL) ?? []) found.add(u);
    else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else if (typeof v === "object" && v !== null)
      for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(development, 0);
  return [...found];
};

type EligibilityCandidate = {
  card: LoopCard;
  issue: Issue;
  stateType: "backlog" | "unstarted";
};

type LoopVerb = "approve" | "return" | "to_backlog" | "to_todo";

type Cached = { board: LoopBoard; at: number };
type EligibilityEntry = {
  updatedAt: string | null;
  checkedAt: number;
  fullFlow: boolean;
  value: LoopCardEligibility;
};

/** The board cache and the write lock live as long as the server. */
export class LoopApiHandler {
  readonly #api: LoopApi;
  readonly #boards = new Map<string, Cached>();
  /** Deep check results by project, then issue key; kept only for cards still on the board. */
  readonly #eligibility = new Map<string, Map<string, EligibilityEntry>>();
  /** Bumped by every write call: a board read that started before it must not store what it found. */
  readonly #eligibilityGeneration = new Map<string, number>();
  readonly #reading = new Map<string, Promise<LoopBoard>>();
  readonly #writing = new Map<string, Promise<unknown>>();

  constructor(api: LoopApi) {
    this.#api = api;
  }

  /** The Projects a call may see: all of them, or only those `scope` lets through (CYC-610). */
  #projects(scope: ProjectScope | undefined): ProjectApi[] {
    return scope === undefined
      ? this.#api.projects
      : this.#api.projects.filter((p) => scope(p.projectKey));
  }

  /** A Project the caller may not see is answered exactly like one that does not exist. */
  #project(key: string, scope: ProjectScope | undefined): ProjectApi {
    const found = this.#projects(scope).find((p) => p.projectKey === key);
    if (found === undefined) throw invalid("unknown_project");
    return found;
  }

  /** True for a method this handler answers. */
  static handles(method: string): boolean {
    return [
      LOOP_BOARD_GET,
      LOOP_API_RUNS_LIST,
      LOOP_RUN_GET,
      LOOP_NOTICES_LIST,
      LOOP_TICKET_GET,
      LOOP_TICKETS_ACT,
      LOOP_INTENTS_RETRY,
      LOOP_GRAPH_ACT,
      LOOP_RUN_CANCEL,
      LOOP_RUN_DISMISS,
      LOOP_TIMELINE_LIST,
      LOOP_STATS_GET,
      LOOP_OPERATOR_ACTIONS_LIST,
      LOOP_OPERATOR_ACTIONS_UNDO,
      LOOP_STATUS,
    ].includes(method);
  }

  /** `scope` narrows the Projects this call may see; left out, it sees all of them. */
  async call(method: string, params: unknown, scope?: ProjectScope): Promise<unknown> {
    const result = await this.#dispatch(method, params, scope);
    this.#api.log(`loop api ${method} ${counts(method, result)}`);
    return result;
  }

  async #dispatch(
    method: string,
    params: unknown,
    scope: ProjectScope | undefined,
  ): Promise<unknown> {
    switch (method) {
      case LOOP_BOARD_GET: {
        const p = LoopProjectParamsSchema.safeParse(params);
        if (!p.success) throw invalid("invalid_params");
        return this.board(this.#project(p.data.project, scope));
      }
      case LOOP_API_RUNS_LIST: {
        const p = LoopApiRunsListParamsSchema.safeParse(params);
        if (!p.success) throw invalid("invalid_params");
        const project = this.#project(p.data.project, scope);
        const state = p.data.filter?.state;
        const runs = (await project.store.all())
          .map(summaryOf)
          .filter((r) => state === undefined || r.state === state)
          .sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }));
        return { project: project.projectKey, runs };
      }
      case LOOP_RUN_GET: {
        const p = LoopRunGetParamsSchema.safeParse(params);
        if (!p.success) throw invalid("invalid_params");
        return this.#run(this.#project(p.data.project, scope), p.data.key, p.data.roles);
      }
      case LOOP_NOTICES_LIST: {
        const p = LoopNoticesListParamsSchema.safeParse(params ?? {});
        if (!p.success) throw invalid("invalid_params");
        const projects =
          p.data.project === undefined
            ? this.#projects(scope)
            : [this.#project(p.data.project, scope)];
        const notices = (await Promise.all(projects.map((x) => this.#notices(x)))).flat();
        notices.sort((a, b) => b.at.localeCompare(a.at));
        return { notices };
      }
      case LOOP_TICKET_GET: {
        const p = LoopTicketGetParamsSchema.safeParse(params);
        if (!p.success) throw invalid("invalid_params");
        return this.#ticket(this.#project(p.data.project, scope), p.data.key, p.data.roles);
      }
      case LOOP_TICKETS_ACT:
        return this.#act(params, scope);
      case LOOP_INTENTS_RETRY:
        return this.#retry(params, scope);
      case LOOP_GRAPH_ACT:
        return this.#graphAct(params, scope);
      case LOOP_RUN_CANCEL:
        return this.#cancelRun(params, scope);
      case LOOP_RUN_DISMISS:
        return this.#dismissRun(params, scope);
      case LOOP_TIMELINE_LIST: {
        const p = LoopTimelineListParamsSchema.safeParse(params);
        if (!p.success) throw invalid("invalid_params");
        return this.#timeline(this.#project(p.data.project, scope), p.data.limit, p.data.before);
      }
      case LOOP_STATS_GET: {
        const p = LoopStatsGetParamsSchema.safeParse(params);
        if (!p.success) throw invalid("invalid_params");
        return this.#stats(this.#project(p.data.project, scope));
      }
      case LOOP_OPERATOR_ACTIONS_LIST: {
        const p = LoopOperatorActionsListParamsSchema.safeParse(params);
        if (!p.success) throw invalid("invalid_params");
        return this.#operatorActions(this.#project(p.data.project, scope), p.data.limit);
      }
      case LOOP_OPERATOR_ACTIONS_UNDO:
        return this.#operatorUndo(params, scope);
      case LOOP_STATUS:
        return this.#status(scope);
      default:
        throw new ApiError(-32601, "Method not found");
    }
  }

  // ---- board ----

  board(project: ProjectApi): Promise<LoopBoard> {
    const cached = this.#boards.get(project.projectKey);
    if (cached !== undefined && this.#api.now().getTime() - cached.at < BOARD_TTL_MS)
      return Promise.resolve(cached.board);
    // One read at a time per Project: callers that arrive during it share it.
    const reading = this.#reading.get(project.projectKey);
    if (reading !== undefined) return reading;
    const read = this.#readBoard(project)
      .then((board) => {
        this.#boards.set(project.projectKey, { board, at: this.#api.now().getTime() });
        return board;
      })
      .catch(() => {
        if (cached !== undefined) return { ...cached.board, stale: true };
        throw new ApiError(-32603, "Internal error", "tracker_unreachable");
      })
      .finally(() => this.#reading.delete(project.projectKey));
    this.#reading.set(project.projectKey, read);
    return read;
  }

  async #readBoard(project: ProjectApi): Promise<LoopBoard> {
    const setup = setupOf(await project.tracker.getProject());
    const prefix = prefixOf(project.projectKey);
    const runs = new Map((await project.store.unfinished()).map((r) => [r.key, r]));
    const pendingId = setup.labelIds.get(project.labels.pending.toLowerCase());
    let lookups = REASON_LOOKUPS;
    const columns: LoopColumn[] = [];
    const autoId = setup.labelIds.get(project.labels.auto.toLowerCase());
    const candidates: EligibilityCandidate[] = [];
    const parentIds = new Set<number>();
    for (const column of setup.columns) {
      const role = roleOf(setup, column);
      const closed = column.stateType === "completed" || column.stateType === "canceled";
      const rows = await project.tracker.listRows(
        column.id,
        closed ? CLOSED_COLUMN_LIMIT : OPEN_COLUMN_LIMIT,
      );
      const cards: LoopCard[] = [];
      for (const row of rows) {
        let issue: Issue;
        try {
          issue = toIssue(row, prefix);
        } catch {
          continue;
        }
        const run = runs.get(issue.key);
        const pending = pendingId !== undefined && issue.labelIds.includes(pendingId);
        let pendingReason: string | null = null;
        if (pending && lookups > 0) {
          lookups--;
          pendingReason = await reasonOf(project.tracker, issue);
        }
        const graph = run === undefined ? undefined : await project.store.loadGraph(run.key);
        const auto = autoId !== undefined && issue.labelIds.includes(autoId);
        if (issue.parentId !== null) parentIds.add(issue.parentId);
        const card: LoopCard = {
          key: issue.key,
          title: issue.title,
          type: issue.typeId === null ? null : (setup.types.get(issue.typeId) ?? null),
          priority: issue.priority,
          labels: issue.labelIds.flatMap((id) => setup.labels.get(id) ?? []),
          pendingReason,
          parent: issue.parent ? { key: issue.parent.key, title: issue.parent.title } : null,
          phase:
            run !== undefined && !finished(run) && column.stateType === "started"
              ? { name: run.phase, since: run.updatedAt }
              : null,
          ...(graph === undefined ? {} : { graph: graphSummaryOf(graph, SUMMARY_ROLES) }),
          actions: actionsOf(column.stateType, auto, role, pending),
          chat: chatOf(column.stateType, role, auto),
          statusSince: issue.statusSince ?? null,
        };
        cards.push(card);
        if (column.stateType === "backlog" || column.stateType === "unstarted")
          candidates.push({ card, issue, stateType: column.stateType });
      }
      columns.push({
        id: column.id,
        name: column.name,
        stateType: column.stateType,
        role: startedColumnRole(setup.columns, column.id),
        cards,
      });
    }
    await this.#fillEligibility(project, setup, candidates, parentIds);
    return {
      project: project.projectKey,
      columns,
      stale: false,
      readAt: this.#api.now().toISOString(),
    };
  }

  /** 「能不能交给 Loop」 for the Backlog and Todo cards: the structure check, then cached, budgeted deep checks. */
  async #fillEligibility(
    project: ProjectApi,
    setup: Setup,
    candidates: EligibilityCandidate[],
    parentIds: ReadonlySet<number>,
  ): Promise<void> {
    const { options, featureTypeId, bugTypeId, researchIds, designIds, allowedTypeIds } =
      eligibilityTypesOf(project, setup);
    const fullFlowId = setup.labelIds.get(
      (project.labels.fullProcess ?? DEFAULT_FULL_FLOW_LABEL).toLowerCase(),
    );
    const rest = { readRoots: [], maxFollowups: 0, backlogColumn: 0, folderId: 0 };
    const config: DeepConfig = {
      maxCriteria: options.maxCriteria,
      featureTypeId,
      bugTypeId,
      ...(researchIds[0] === undefined ? {} : { research: { typeId: researchIds[0], ...rest } }),
      ...(designIds[0] === undefined ? {} : { design: { typeId: designIds[0], ...rest } }),
      fullFlowLabelId: fullFlowId ?? null,
      verification: project.verification ?? null,
      graphFromIssueBody: project.graphFromIssueBody ?? false,
      closedColumnIds: setup.columns
        .filter((c) => c.stateType === "completed" || c.stateType === "canceled")
        .map((c) => c.id),
    };
    const kept = this.#eligibility.get(project.projectKey) ?? new Map<string, EligibilityEntry>();
    const next = new Map<string, EligibilityEntry>();
    const generation = this.#eligibilityGeneration.get(project.projectKey) ?? 0;
    const now = this.#api.now().getTime();
    const pending: EligibilityCandidate[] = [];
    for (const candidate of candidates) {
      const { card, issue } = candidate;
      const structural = structuralEligibility(
        {
          id: issue.id,
          typeId: issue.typeId,
          subtaskCount: issue.subtaskCount,
          typeName: issue.typeId === null ? null : (setup.types.get(issue.typeId) ?? null),
        },
        { allowedTypeIds, parentIds },
      );
      if (structural !== undefined) {
        card.eligibility = structural;
        continue;
      }
      const entry = kept.get(issue.key);
      const fullFlow = isFullFlowCard(issue, config);
      const updatedAt = issue.updatedAt ?? null;
      const fresh =
        entry !== undefined &&
        entry.updatedAt !== null &&
        entry.updatedAt === updatedAt &&
        entry.fullFlow === fullFlow &&
        now - entry.checkedAt < ELIGIBILITY_TTL_MS;
      if (fresh) {
        card.eligibility = entry.value;
        next.set(issue.key, entry);
      } else pending.push(candidate);
    }
    // Todo first: those are the cards the loop is about to take.
    pending.sort(
      (a, b) => Number(b.stateType === "unstarted") - Number(a.stateType === "unstarted"),
    );
    const run = pending.slice(0, ELIGIBILITY_BUDGET);
    // A card that cannot be checked now keeps its earlier answer while the card is unchanged, else says unknown.
    const keepPrior = ({ card, issue }: EligibilityCandidate) => {
      const prior = kept.get(issue.key);
      if (prior !== undefined && prior.updatedAt !== null && prior.updatedAt === issue.updatedAt) {
        card.eligibility = prior.value;
        next.set(issue.key, prior);
      } else card.eligibility = UNKNOWN_ELIGIBILITY;
    };
    for (const over of pending.slice(ELIGIBILITY_BUDGET)) keepPrior(over);
    let at = 0;
    const worker = async () => {
      while (at < run.length) {
        const candidate = run[at++] as EligibilityCandidate;
        const { card, issue } = candidate;
        try {
          const full = await project.tracker.get(issue.number);
          const value = await deepEligibility(full, config, project.tracker);
          card.eligibility = value;
          // An unknown result (no document access, a missing count) is not remembered.
          if (!value.codes.includes("unknown"))
            next.set(issue.key, {
              updatedAt: issue.updatedAt ?? null,
              checkedAt: this.#api.now().getTime(),
              fullFlow: isFullFlowCard(full, config),
              value,
            });
        } catch (error) {
          this.#api.log(
            `eligibility check failed for ${project.projectKey} ${issue.key}: ${error instanceof Error ? error.name : typeof error}`,
          );
          keepPrior(candidate);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(ELIGIBILITY_CONCURRENCY, run.length) }, worker),
    );
    // Epics, disallowed types and parents with subtasks cannot be approved (CYC-584).
    for (const { card, stateType } of candidates) {
      if (
        stateType === "backlog" &&
        card.actions !== undefined &&
        card.eligibility !== undefined &&
        (card.eligibility.codes.includes("unsupported_type") ||
          card.eligibility.codes.includes("has_subtasks"))
      ) {
        card.actions = card.actions.filter((a) => a !== "approve");
      }
    }
    // Only cards still on the board are kept, so the cache cannot outgrow it.
    // A write call that ran meanwhile cleared entries; what this read found may predate it.
    if ((this.#eligibilityGeneration.get(project.projectKey) ?? 0) === generation)
      this.#eligibility.set(project.projectKey, next);
  }

  // ---- ticket/get ----

  async #ticket(
    project: ProjectApi,
    key: string,
    roles?: readonly string[],
  ): Promise<LoopTicketDetail> {
    const parsed = parseTicketKey(project.projectKey, key);
    if (parsed === null) throw invalid("not_found");
    let setup: Setup;
    let issue: Issue;
    try {
      setup = setupOf(await project.tracker.getProject());
      issue = await project.tracker.get(parsed.number);
    } catch (error) {
      if (/not found|\b404\b/i.test(error instanceof Error ? error.message : ""))
        throw invalid("not_found");
      throw new ApiError(-32603, "Internal error", "tracker_unreachable");
    }
    const column = setup.columns.find((c) => c.id === issue.columnId);
    if (column === undefined) throw new ApiError(-32603, "Internal error", "tracker_unreachable");
    const autoId = setup.labelIds.get(project.labels.auto.toLowerCase());
    const auto = autoId !== undefined && issue.labelIds.includes(autoId);
    const pendingId = setup.labelIds.get(project.labels.pending.toLowerCase());
    const pending = pendingId !== undefined && issue.labelIds.includes(pendingId);
    const role = roleOf(setup, column);
    const approvable = column.stateType !== "backlog" || isApprovableIssue(project, setup, issue);
    const attention =
      role === "blocked" || role === "review"
        ? await this.#attention(project, issue.key, role).catch(() => undefined)
        : undefined;
    const graph = await project.store.loadGraph(issue.key).catch(() => undefined);
    return {
      identifier: issue.key,
      title: issue.title,
      priority: issue.priority,
      column: column.name,
      actions: actionsOf(column.stateType, auto, role, pending, approvable),
      chat: chatOf(column.stateType, role, auto),
      body: issue.description,
      ...(attention === undefined ? {} : { attention }),
      acceptance: acceptanceOf(issue.description),
      links: linksOf(issue.development, issue.description),
      ...(graph === undefined ? {} : { graph: graphOf(graph, roles) }),
    };
  }

  /** Why a Blocked or In Review ticket needs a person, from the Loop's own run and Notice records only. */
  async #attention(
    project: ProjectApi,
    key: string,
    role: "blocked" | "review",
  ): Promise<LoopTicketAttention | undefined> {
    const run = await project.store.load(key);
    if (role === "blocked") {
      if (run === undefined || run.phase !== "blocked") return undefined;
      return {
        kind: "blocked",
        text: run.blockedReason ?? "",
        session: sessionOfPhase(run, run.resumeFrom),
      };
    }
    const notice = (await this.#notices(project))
      .filter((n) => n.key === key && n.kind === "review")
      .sort((a, b) => b.at.localeCompare(a.at))[0];
    if (notice !== undefined) {
      return {
        kind: "review",
        text: notice.text,
        prUrl: run !== undefined && run.kind === "dev" ? run.dev.prUrl : null,
      };
    }
    if (
      run !== undefined &&
      run.kind === "dev" &&
      run.phase === "done" &&
      run.cleanedAt === null &&
      run.dev.reviewCommented !== undefined &&
      !run.dev.reviewCommented.endsWith(":merge")
    ) {
      return {
        kind: "review",
        text: "",
        prUrl: run.dev.prUrl,
      };
    }
    return undefined;
  }

  // ---- operator actions (CYC-567) ----

  /** The operator's actions, newest first, as structured fields only: the reason is trimmed and has no absolute paths. */
  async #operatorActions(
    project: ProjectApi,
    limit: number,
  ): Promise<LoopOperatorActionsListResult> {
    const db = sqlite(project.store);
    if (db === null) return { project: project.projectKey, actions: [] };
    const rows = db.actions();
    const undone = new Map<number, string>();
    for (const a of rows) {
      const of = (a.data as { of?: unknown } | null)?.of;
      if (a.kind === "operator_undo" && typeof of === "number" && !undone.has(of))
        undone.set(of, a.ts);
    }
    const noteEvents = await db.eventsOfKinds(NOTE_EVENTS);
    const deps = { store: db, project, handler: this };
    const actions: LoopOperatorAction[] = [];
    for (const a of [...rows].reverse()) {
      const verb = LoopOperatorVerbSchema.safeParse(a.kind.replace(/^operator_/, ""));
      if (!a.kind.startsWith("operator_") || !verb.success) continue;
      const data = rec(a.data);
      const undoneAt = undone.get(a.id) ?? null;
      let reversible = false;
      if (undoneAt === null && verb.data === "edit_criteria")
        reversible = await criteriaUndoable(deps, a);
      else if (undoneAt === null && verb.data === "note_dev")
        reversible = pendingNotes(noteEvents, a.runKey).some((n) => n.id === a.id);
      actions.push({
        id: a.id,
        identifier: a.runKey,
        verb: verb.data,
        at: a.ts,
        summary: reasonSummary(data.reason),
        reversible,
        undoneAt,
      });
      if (actions.length >= limit) break;
    }
    return { project: project.projectKey, actions };
  }

  /** Takes an operator action back on a person's confirmation; the reason of a refusal is a fixed word. */
  async #operatorUndo(
    raw: unknown,
    scope: ProjectScope | undefined,
  ): Promise<LoopOperatorActionsUndoResult> {
    const p = LoopOperatorActionsUndoParamsSchema.safeParse(raw);
    if (!p.success) {
      throw invalid(rec(raw).confirmed === true ? "invalid_params" : "confirmation_required");
    }
    const project = this.#project(p.data.project, scope);
    const db = sqlite(project.store);
    if (db === null) throw invalid("invalid_params");
    const done = await undoOperatorAction({ store: db, project, handler: this }, p.data.actionId, {
      actor: (p.data.actor ?? "desktop").slice(0, 100),
      actorKind: "desktop",
    });
    if (!done.ok) throw invalid(done.why);
    return { project: project.projectKey, actionId: p.data.actionId, undoActionId: done.actionId };
  }

  // ---- stats ----

  /** The `stats` CLI's numbers (CYC-391): picked field by field, so nothing else in `Stats` can leak. */
  async #stats(project: ProjectApi): Promise<LoopStatsGetResult> {
    const s = computeStats(await project.store.events());
    return {
      project: project.projectKey,
      runs: s.runs,
      delivered: s.delivered,
      autoMerged: s.autoMerged,
      autonomousCompletionRate: s.autonomousCompletionRate,
      interventionRate: s.interventionRate,
      reworkRate: s.reworkRate,
      firstPassRate: s.firstPassRate,
      durationMs: { median: s.durationMs.median, p90: s.durationMs.p90 },
      reworkByStage: s.reworkByStage,
    };
  }

  // ---- runs ----

  async #run(project: ProjectApi, key: string, roles?: readonly string[]): Promise<LoopRunDetail> {
    const run = await project.store.load(key);
    if (run === undefined) throw invalid("unknown_run");
    const db = sqlite(project.store);
    const events = db
      ? db.recentEvents(key, 50)
      : (await project.store.events())
          .filter((e) => e.run === key)
          .slice(-50)
          .map((e) => ({ ts: e.ts, kind: e.kind }));
    const beat = db?.heartbeats().find((h) => h.runKey === key);
    const graph = await project.store.loadGraph(key);
    return {
      ...summaryOf(run),
      blockedReason: run.blockedReason,
      sessions: sessionsOf(run),
      prUrl: run.kind === "dev" ? run.dev.prUrl : null,
      events,
      heartbeat: beat === undefined ? null : { at: beat.at, detail: beat.detail },
      ...(graph === undefined ? {} : { graph: graphOf(graph, roles) }),
    };
  }

  // ---- notices ----

  async #notices(project: ProjectApi): Promise<LoopNotice[]> {
    const id = project.projectKey;
    const out: LoopNotice[] = [];
    const runs = new Map((await project.store.all()).map((r) => [r.key, r]));
    const now = this.#api.now().getTime();
    for (const run of runs.values()) {
      if (run.phase !== "blocked") continue;
      out.push({
        id: `${id}:blocked:${run.key}`,
        project: id,
        kind: "blocked",
        key: run.key,
        session: sessionOfPhase(run, run.resumeFrom),
        text: run.blockedReason ?? "blocked",
        at: run.updatedAt,
      });
    }
    const db = sqlite(project.store);
    if (db === null) return out;
    // A stored Notice lasts until its run is finished or has moved on since (its record changed after the Notice),
    // except `review` Notices: those are written when a run finishes by escalating to In Review, so they last while
    // the run is finished, not yet cleaned up, and not updated since (e.g. put back to Todo).
    // A permission request nobody answered for a day is dropped as well.
    const latestPermission = new Map<string, number>();
    const latestReview = new Map<string, number>();
    const latestRoundWarn = new Map<string, number>();
    const roundWarnScopeKey = (
      runKey: string,
      parsed: NonNullable<ReturnType<typeof parseRoundWarnDedupe>>,
    ) => (parsed.scope === "run" ? `${runKey}:run` : `${runKey}:node:${parsed.nodeId}`);
    const stored = db.notices();
    for (const n of stored) {
      if (n.kind === "permission") latestPermission.set(n.runKey, n.id);
      if (n.kind === "review") latestReview.set(n.runKey, n.id);
      const parsedWarn = parseRoundWarnDedupe(n.dedupe);
      if (parsedWarn !== undefined)
        latestRoundWarn.set(roundWarnScopeKey(n.runKey, parsedWarn), n.id);
    }
    for (const n of stored) {
      const run = runs.get(n.runKey);
      const roundWarn = parseRoundWarnDedupe(n.dedupe);
      if (roundWarn !== undefined) {
        if (latestRoundWarn.get(roundWarnScopeKey(n.runKey, roundWarn)) !== n.id) continue;
        // A fix-round warning lasts while its run is active (not done, not blocked), in the same claim/resume cycle,
        // and its fix-round counter has not been reset to 0.
        if (run === undefined || run.phase === "done" || run.phase === "blocked") continue;
        if (db.transaction((tx) => roundWarnCycle(tx, run.key)) !== roundWarn.cycle) continue;
        if (roundWarn.scope === "run") {
          if (run.round === 0 || run.round < roundWarn.round) continue;
        } else {
          const graph = await project.store.loadGraph(run.key);
          const node = graph?.nodes.find((g) => g.id === roundWarn.nodeId);
          if (
            node === undefined ||
            node.rounds === 0 ||
            node.rounds < roundWarn.round ||
            node.status === "passed" ||
            node.status === "skipped" ||
            node.status === "blocked"
          ) {
            continue;
          }
        }
      } else if (n.kind === "review") {
        if (!isActiveReviewNotice(n, latestReview, run)) continue;
      } else if (run !== undefined && (finished(run) || run.updatedAt > n.createdAt)) {
        continue;
      }
      if (n.kind === "permission") {
        if (latestPermission.get(n.runKey) !== n.id) continue;
        if (now - Date.parse(n.createdAt) > PERMISSION_TTL_MS) continue;
      }
      const kind = kindOf(n.kind);
      // A stuck intent is told below, from `intents`; a row written by an older version would be a second one.
      if (kind === null || kind === "blocked" || kind === "intent_stuck") continue;
      const session = sessionKindOf(n.sessionKind);
      out.push({
        id: `${id}:notice:${n.id}`,
        project: id,
        kind,
        // A supervisor Notice is about the Project: its `run_key` is the project key, not a work item.
        key: kind === "supervisor" || (kind === "operator" && n.runKey === id) ? null : n.runKey,
        session:
          session !== null && n.sessionId !== null ? { kind: session, id: n.sessionId } : null,
        text: n.text,
        at: n.createdAt,
      });
    }
    for (const intent of db.stuckIntents()) {
      out.push({
        id: `${id}:intent_stuck:${intent.id}`,
        project: id,
        kind: "intent_stuck",
        key: intent.runKey,
        session: null,
        text: `写给 tracker 的${intent.kind}已停止重试（${intent.lastError ?? "error"}）`,
        at: intent.updatedAt,
      });
    }
    for (const beat of db.heartbeats()) {
      const run = runs.get(beat.runKey);
      if (run === undefined || run.phase === "done" || run.phase === "blocked") continue;
      const parsed = parseHeartbeat(beat.detail);
      if (parsed !== null && (parsed.waitingOn === "person" || parsed.waitingOn === "idle"))
        continue;
      if (now - Date.parse(beat.at) < STALE_HEARTBEAT_MS) continue;
      out.push({
        id: `${id}:stuck:${run.key}`,
        project: id,
        kind: "stuck",
        key: run.key,
        session: sessionOfPhase(run, run.phase),
        text: `no sign of life since ${beat.at}`,
        at: beat.at,
      });
    }
    return out;
  }

  // ---- intents/retry ----

  #retry(raw: unknown, scope: ProjectScope | undefined): { retried: number } {
    const p = LoopIntentsRetryParamsSchema.safeParse(raw);
    if (!p.success) {
      const given = rec(raw);
      const missing =
        typeof given.actor !== "string" ||
        given.actor === "" ||
        (given.actorKind !== "desktop" && given.actorKind !== "operator");
      throw invalid(missing ? "actor_required" : "invalid_params");
    }
    const { id, key, actor, actorKind } = p.data;
    const project = this.#project(p.data.project, scope);
    const db = sqlite(project.store);
    if (db === null) throw invalid("invalid_params");
    const retried = db.transaction((tx) => {
      const stuck = tx.stuckIntents();
      if (id !== undefined && !tx.intentExists(id)) throw invalid("not_found");
      const target = key === undefined ? null : parseTicketKey(project.projectKey, key);
      const mine = stuck.filter((i) => {
        if (id !== undefined) return i.id === id;
        if (i.runKey === key) return true;
        if (target === null) return false;
        const runParsed = parseTicketKey(project.projectKey, i.runKey);
        if (runParsed !== null && runParsed.number === target.number) return true;
        return String(rec(i.payload).issueNumber) === String(target.number);
      });
      const done = tx.requeueIntents(mine.map((i) => i.id));
      for (const intent of mine.filter((i) => done.includes(i.id)))
        tx.action(intent.runKey, "intent_retry", { intentId: intent.id, actor, actorKind });
      return done.length;
    });
    return { retried };
  }

  // ---- graph/act ----

  /** `retry_node`, `skip_node`, `edit_node`: checked and written in one transaction, with its audit row. */
  #graphAct(raw: unknown, scope: ProjectScope | undefined): LoopGraphActResult {
    const p = LoopGraphActParamsSchema.safeParse(raw);
    if (!p.success) {
      const given = rec(raw);
      const missing =
        typeof given.actor !== "string" ||
        given.actor === "" ||
        (given.actorKind !== "desktop" && given.actorKind !== "operator");
      throw invalid(missing ? "actor_required" : "invalid_params");
    }
    const { key, nodeId, action, actor, actorKind } = p.data;
    const project = this.#project(p.data.project, scope);
    const db = sqlite(project.store);
    if (db === null) throw invalid("invalid_params");
    if (p.data.verify?.some((c) => parseVerify(c, project.verification) === undefined))
      throw invalid("invalid_verify");
    const result = db.transaction((tx) => {
      const run = tx.load(key);
      if (run === undefined) throw invalid("unknown_run");
      const graph = tx.loadGraph(key);
      if (graph === undefined) throw invalid("no_graph");
      const node = graph.nodes.find((n) => n.id === nodeId);
      if (node === undefined) throw invalid("node_not_found");
      const allowed =
        action === "edit_node" ? ["pending", "blocked", "failed"] : ["blocked", "failed"];
      if (!allowed.includes(node.status)) throw invalid("node_not_allowed");
      const fields: string[] = [];
      let next = node;
      if (action === "retry_node")
        next = { ...node, status: "pending", rounds: 0, lastError: null, sessionId: null };
      else if (action === "skip_node") next = { ...node, status: "skipped" };
      else {
        next = { ...node };
        if (p.data.title !== undefined) {
          next.title = p.data.title;
          fields.push("title");
        }
        if (p.data.goal !== undefined) {
          next.goal = p.data.goal;
          fields.push("goal");
        }
        if (p.data.verify !== undefined) {
          next.verify = p.data.verify;
          fields.push("verify");
        }
      }
      const saved = tx.saveGraph({
        ...graph,
        revision: graph.revision + 1,
        nodes: graph.nodes.map((n) => (n.id === nodeId ? next : n)),
      });
      let phase: string = run.phase;
      if (run.phase === "blocked") {
        // Only dev runs have a graph_plan phase; research and design runs resume at the node's phase.
        const resumed =
          run.kind === "dev" ? "graph_plan" : node.role === "qa" ? "research_qa" : "research";
        phase = resumed;
        tx.save({ ...run, phase: resumed, blockedReason: null, resumeFrom: null });
      }
      tx.action(key, `graph_${action}`, {
        nodeId,
        actor,
        actorKind,
        ...(fields.length > 0 ? { fields } : {}),
      });
      return { key, nodeId, action, phase, graph: graphOf(saved, p.data.roles) };
    });
    this.#boards.delete(project.projectKey);
    return result;
  }

  // ---- tickets/act ----

  async #act(
    raw: unknown,
    scope: ProjectScope | undefined,
  ): Promise<{ results: LoopTicketResult[] }> {
    const p = LoopTicketsActParamsSchema.safeParse(raw);
    if (!p.success) {
      const given = rec(raw);
      const missing =
        typeof given.actor !== "string" ||
        given.actor === "" ||
        (given.actorKind !== "desktop" && given.actorKind !== "operator");
      throw invalid(missing ? "actor_required" : "invalid_params");
    }
    const { verb, keys, reason, confirmed, actor, actorKind } = p.data;
    const project = this.#project(p.data.project, scope);
    if (verb === "approve" && actorKind !== "desktop") throw invalid("desktop_only");
    if (verb === "approve" && !confirmed) throw invalid("unconfirmed");
    // One write call at a time per Project: two clients approving the same card must not both write.
    const before = this.#writing.get(project.projectKey) ?? Promise.resolve();
    const run = before.then(() => this.#actAll(project, verb, keys, reason, actor, actorKind));
    this.#writing.set(
      project.projectKey,
      run.catch(() => {}),
    );
    this.#boards.delete(project.projectKey);
    const results = await run;
    // The writes may have changed what the cards say: check them again on the next read.
    const kept = this.#eligibility.get(project.projectKey);
    for (const key of keys) {
      kept?.delete(key);
      const parsed = parseTicketKey(project.projectKey, key);
      if (parsed !== null) kept?.delete(parsed.shortKey);
    }
    this.#eligibilityGeneration.set(
      project.projectKey,
      (this.#eligibilityGeneration.get(project.projectKey) ?? 0) + 1,
    );
    this.#boards.delete(project.projectKey);
    return { results };
  }

  async #actAll(
    project: ProjectApi,
    verb: LoopVerb,
    keys: string[],
    reason: string | undefined,
    actor: string,
    actorKind: string,
  ): Promise<LoopTicketResult[]> {
    const db = sqlite(project.store);
    const record = (key: string, result: LoopTicketResult) =>
      db?.action(key, `ticket_${verb}`, {
        actor,
        actorKind,
        status: result.status,
        ...("reason" in result ? { reason: result.reason } : {}),
      });
    // Label and column ids are read from the tracker for every call: a renamed label or moved column still works.
    let setup: Setup | null = null;
    let setupFailure: "offline" | "forbidden" | "conflict" | "refused" = "offline";
    try {
      setup = setupOf(await project.tracker.getProject());
    } catch (error) {
      setupFailure = failWord(error);
    }
    const results: LoopTicketResult[] = [];
    for (const key of [...new Set(keys)]) {
      let result: LoopTicketResult;
      try {
        result =
          setup === null
            ? { key, status: "failed", reason: setupFailure }
            : await this.#actOne(project, setup, verb, key, reason, actor, actorKind);
      } catch (error) {
        result = { key, status: "failed", reason: failWord(error) };
      }
      record(key, result);
      results.push(result);
    }
    return results;
  }

  async #actOne(
    project: ProjectApi,
    setup: Setup,
    verb: LoopVerb,
    key: string,
    reason: string | undefined,
    actor: string,
    actorKind: string,
  ): Promise<LoopTicketResult> {
    const parsed = parseTicketKey(project.projectKey, key);
    if (parsed === null) return { key, status: "skipped", reason: "not_found" };
    if (verb === "to_backlog" || verb === "to_todo")
      return this.#moveOne(project, setup, verb, key, parsed.number, reason, actor, actorKind);
    const backlog = setup.columns.find((c) => c.stateType === "backlog");
    const todo = setup.columns.find((c) => c.stateType === "unstarted");
    const label = (name: string) => setup.labelIds.get(name.toLowerCase());
    const pending = label(project.labels.pending);
    const auto = label(project.labels.auto);
    const skip = label(project.labels.skip);
    if (
      backlog === undefined ||
      (verb === "approve"
        ? todo === undefined || auto === undefined
        : pending === undefined || skip === undefined)
    )
      return { key, status: "failed", reason: "label_missing" };
    // Read again just before writing: a person may have moved it since the board was read.
    let issue: Issue;
    try {
      issue = await project.tracker.get(parsed.number);
    } catch (error) {
      if (/not found|\b404\b/i.test(error instanceof Error ? error.message : ""))
        return { key, status: "skipped", reason: "not_found" };
      throw error;
    }
    const column = setup.columns.find((c) => c.id === issue.columnId);
    if (column?.stateType !== "backlog")
      return { key, status: "skipped", reason: "not_in_backlog" };
    if (verb === "approve") {
      if (!isApprovableIssue(project, setup, issue))
        return { key, status: "skipped", reason: "not_allowed" };
    } else if (!issue.labelIds.includes(pending as number)) {
      return { key, status: "skipped", reason: "not_pending" };
    }
    const without =
      pending === undefined ? issue.labelIds : issue.labelIds.filter((id) => id !== pending);
    const wanted = verb === "approve" ? (auto as number) : (skip as number);
    const next = without.includes(wanted) ? without : [...without, wanted];
    // Labels first, while the card is still in Backlog: a failed move leaves a card the loop does not take.
    await project.tracker.setLabelIds(issue, next);
    if (verb === "approve") {
      try {
        await project.tracker.moveToColumn(issue, (todo as Column).id);
      } catch (error) {
        await project.tracker.setLabelIds(issue, issue.labelIds).catch(() => {});
        throw error;
      }
    }
    const who = actor.replace(/\s+/g, " ").trim();
    const via = actorKind === "desktop" ? "在桌面端" : "经运营 agent";
    const word = verb === "approve" ? "批准" : "退回";
    const text =
      verb === "approve"
        ? `${reason !== undefined && reason !== "" ? `${reason}\n\n` : ""}由 ${who} ${via}${word}`
        : reason !== undefined && reason !== ""
          ? `${reason}\n\n由 ${who} ${via}${word}`
          : null;
    // The write has happened; a comment that fails does not undo it.
    if (text !== null) await project.tracker.comment(issue, text).catch(() => {});
    return { key, status: "ok" };
  }

  /** `to_backlog` / `to_todo`: read again, write only when the ticket still has that button. */
  async #moveOne(
    project: ProjectApi,
    setup: Setup,
    verb: "to_backlog" | "to_todo",
    key: string,
    number: number,
    reason: string | undefined,
    actor: string,
    actorKind: string,
  ): Promise<LoopTicketResult> {
    let issue: Issue;
    try {
      issue = await project.tracker.get(number);
    } catch (error) {
      if (/not found|\b404\b/i.test(error instanceof Error ? error.message : ""))
        return { key, status: "skipped", reason: "not_found" };
      throw error;
    }
    const column = setup.columns.find((c) => c.id === issue.columnId);
    const autoId = setup.labelIds.get(project.labels.auto.toLowerCase());
    const auto = autoId !== undefined && issue.labelIds.includes(autoId);
    if (
      column === undefined ||
      !actionsOf(column.stateType, auto, roleOf(setup, column)).includes(verb)
    )
      return { key, status: "skipped", reason: "not_allowed" };
    // The first column of the kind in board order (`setup.columns` is sorted so): Paused is unstarted but not Todo.
    const target = setup.columns.find(
      (c) => c.stateType === (verb === "to_backlog" ? "backlog" : "unstarted"),
    );
    if (target === undefined) return { key, status: "failed", reason: "refused" };
    const dropAuto = verb === "to_backlog" && autoId !== undefined && auto;
    // Labels first: back in Backlog it must not be approved any more, even if the move then fails.
    if (dropAuto)
      await project.tracker.setLabelIds(
        issue,
        issue.labelIds.filter((id) => id !== autoId),
      );
    try {
      await project.tracker.moveToColumn(issue, target.id);
    } catch (error) {
      if (dropAuto) await project.tracker.setLabelIds(issue, issue.labelIds).catch(() => {});
      throw error;
    }
    if (reason !== undefined && reason !== "") {
      const who = actor.replace(/\s+/g, " ").trim();
      const via = actorKind === "desktop" ? "在桌面端" : "经运营 agent";
      const word = verb === "to_backlog" ? "退回 Backlog" : "放回 Todo";
      await project.tracker.comment(issue, `${reason}\n\n由 ${who} ${via}${word}`).catch(() => {});
    }
    return { key, status: "ok" };
  }

  #missingRunActor(params: unknown): boolean {
    const given = rec(params);
    return (
      typeof given.actor !== "string" ||
      given.actor === "" ||
      (given.actorKind !== "desktop" &&
        given.actorKind !== "operator" &&
        given.actorKind !== "supervisor")
    );
  }

  async #endBlockedRun(
    project: ProjectApi,
    key: string,
    actor: string,
    actorKind: "desktop" | "operator" | "supervisor",
  ): Promise<boolean> {
    const db = sqlite(project.store);
    const finishBlocked = async (): Promise<boolean> => {
      if (db !== null) {
        return db.transaction((tx) => {
          const run = tx.load(key);
          if (run === undefined || run.phase !== "blocked") {
            tx.action(key, "run_cancel", { actor, actorKind, cancelled: false });
            return false;
          }
          tx.save({ ...run, phase: "done", blockedReason: null, resumeFrom: null });
          tx.action(key, "run_cancel", {
            actor,
            actorKind,
            cancelled: true,
            fromPhase: "blocked",
          });
          tx.event(key, "run_cancelled", { actor, actorKind, fromPhase: "blocked" });
          return true;
        });
      }
      // Non-SQLite fallback (dry-run/test store only): no `actions` table or SQLite transaction.
      const run = await project.store.load(key);
      if (run !== undefined && run.phase === "blocked") {
        await project.store.save({ ...run, phase: "done", blockedReason: null, resumeFrom: null });
        await project.store.event(key, "run_cancelled", {
          actor,
          actorKind,
          fromPhase: "blocked",
        });
        return true;
      }
      return false;
    };
    let endedBlocked: boolean;
    if (project.runIfInactive !== undefined) {
      const guarded = await project.runIfInactive(key, finishBlocked);
      if (guarded.status === "active") throw invalid("conflict");
      if (guarded.status === "busy") throw invalid("busy");
      endedBlocked = guarded.value;
    } else {
      endedBlocked = await finishBlocked();
    }
    if (endedBlocked) this.#boards.delete(project.projectKey);
    return endedBlocked;
  }

  async #cancelRun(params: unknown, scope: ProjectScope | undefined): Promise<LoopRunCancelResult> {
    const p = LoopRunCancelParamsSchema.safeParse(params);
    if (!p.success)
      throw invalid(this.#missingRunActor(params) ? "actor_required" : "invalid_params");
    const { key, actor, actorKind } = p.data;
    const expect = p.data.expect ?? "active";
    const project = this.#project(p.data.project, scope);
    if (expect === "active") {
      const db = sqlite(project.store);
      const activeCancelled = (await project.cancelRun?.(key)) ?? false;
      db?.action(key, "run_cancel", { actor, actorKind, cancelled: activeCancelled });
      return activeCancelled ? { cancelled: true, fromPhase: "active" } : { cancelled: false };
    }
    const endedBlocked = await this.#endBlockedRun(project, key, actor, actorKind);
    return endedBlocked
      ? { cancelled: true, fromPhase: "blocked" }
      : { cancelled: false, reason: "not_blocked" };
  }

  async #dismissRun(
    params: unknown,
    scope: ProjectScope | undefined,
  ): Promise<LoopRunDismissResult> {
    const p = LoopRunDismissParamsSchema.safeParse(params);
    if (!p.success)
      throw invalid(this.#missingRunActor(params) ? "actor_required" : "invalid_params");
    const { key, actor, actorKind } = p.data;
    const project = this.#project(p.data.project, scope);
    const dismissed = await this.#endBlockedRun(project, key, actor, actorKind);
    return dismissed ? { dismissed: true } : { dismissed: false, reason: "not_blocked" };
  }

  // ---- timeline (CYC-534) ----

  async #timeline(
    project: ProjectApi,
    limit: number,
    before: string | undefined,
  ): Promise<LoopTimelineListResult> {
    const [runs, plans] = await Promise.all([project.store.all(), project.store.plans()]);
    const known = new Set<string>();
    const addKnown = (id: string | null | undefined) => {
      if (id !== null && id !== undefined && id !== "") known.add(id);
    };
    const db = sqlite(project.store);
    const activeReviewNotice = new Map<string, StoredNotice>();
    if (db !== null) {
      const runsByKey = new Map(runs.map((r) => [r.key, r]));
      const stored = db.notices();
      const latestReview = new Map<string, number>();
      for (const notice of stored) {
        addKnown(notice.sessionId);
        if (notice.kind === "review") latestReview.set(notice.runKey, notice.id);
      }
      for (const notice of stored) {
        if (notice.kind !== "review") continue;
        const run = runsByKey.get(notice.runKey);
        if (run !== undefined && isActiveReviewNotice(notice, latestReview, run)) {
          activeReviewNotice.set(notice.runKey, notice);
        }
      }
    }

    const entries: LoopTimelineEntry[] = [];
    for (const run of runs) {
      for (const replaced of run.replacedSessions) addKnown(replaced);
      const graph = await project.store.loadGraph(run.key);
      const steps: LoopTimelineStep[] = [];
      const seenSessions = new Set<string>();
      if (graph !== undefined) {
        const ordered = [...graph.nodes].sort((a, b) => a.position - b.position);
        for (const node of ordered) {
          addKnown(node.sessionId);
          if (node.sessionId !== null) seenSessions.add(node.sessionId);
          steps.push({
            id: `node:${node.id}`,
            label: node.title,
            role: node.role === "design" ? "research" : node.role, // the timeline has no design role
            nodeRole: node.role,
            ...(node.verdict !== null ? { verdict: node.verdict } : {}),
            ...(node.verdictRef !== null ? { verdictRef: node.verdictRef } : {}),
            ...(node.artifacts.length > 0 ? { artifacts: node.artifacts } : {}),
            status: node.status,
            sessionId: node.sessionId,
            startedAt: node.startedAt,
            finishedAt: node.finishedAt,
            summary: node.summary,
            error: node.lastError,
            dependsOn: node.dependsOn.map((dep) => `node:${dep}`),
          });
        }
      }
      const activeSession = sessionOfPhase(
        run,
        run.phase === "blocked" ? (run.resumeFrom ?? run.phase) : run.phase,
      );
      for (const ref of sessionsOf(run)) {
        addKnown(ref.id);
        if (seenSessions.has(ref.id)) continue;
        seenSessions.add(ref.id);
        const status: LoopTimelineStepStatus =
          run.phase === "done"
            ? "passed"
            : run.phase === "blocked"
              ? activeSession?.id === ref.id
                ? "blocked"
                : "passed"
              : activeSession?.id === ref.id
                ? "running"
                : "passed";
        steps.push({
          id: `session:${ref.kind}:${ref.id}`,
          label: ref.kind,
          role: ref.kind,
          status,
          sessionId: ref.id,
          startedAt: null,
          finishedAt: null,
          summary: null,
          error: null,
          dependsOn: [],
        });
      }
      const reviewNotice = activeReviewNotice.get(run.key);
      entries.push({
        entryKind: "run",
        id: `run:${run.key}`,
        key: run.key,
        title: run.title,
        kind: run.kind === "design" ? "research" : run.kind,
        phase: run.phase,
        state: runState(run),
        round: run.round,
        startedAt: run.startedAt,
        updatedAt: run.updatedAt,
        prUrl: prUrlOf(run),
        blockedReason: run.blockedReason,
        awaitingReview: reviewNotice !== undefined,
        reviewReason:
          reviewNotice !== undefined && reviewNotice.text.trim() !== "" ? reviewNotice.text : null,
        graph: graph === undefined ? null : graphSummaryOf(graph, SUMMARY_ROLES),
        steps,
      });
    }

    for (const plan of plans) {
      addKnown(plan.triageSessionId);
      for (const item of plan.queue) {
        addKnown(item.shapeSessionId);
        addKnown(item.qaSessionId);
      }
      entries.push(planTimelineEntry(plan));
    }

    entries.sort((a, b) =>
      b.updatedAt > a.updatedAt
        ? 1
        : b.updatedAt < a.updatedAt
          ? -1
          : b.id > a.id
            ? 1
            : b.id < a.id
              ? -1
              : 0,
    );

    let filtered = entries;
    if (before !== undefined) {
      const sep = before.indexOf("|");
      const cursorTs = sep === -1 ? before : before.slice(0, sep);
      const cursorId = sep === -1 ? "" : before.slice(sep + 1);
      filtered = entries.filter(
        (e) =>
          e.updatedAt < cursorTs ||
          (e.updatedAt === cursorTs && cursorId !== "" && e.id < cursorId),
      );
    }

    const page = filtered.slice(0, limit);
    const hasMore = filtered.length > limit;
    const last = page[page.length - 1];
    return {
      project: project.projectKey,
      entries: page,
      hasMore,
      nextBefore: hasMore && last !== undefined ? `${last.updatedAt}|${last.id}` : null,
      knownSessionIds: [...known],
    };
  }

  // ---- status ----

  async #status(scope: ProjectScope | undefined): Promise<LoopStatusResult> {
    const projects = await Promise.all(
      this.#projects(scope).map(async (p) => ({
        project: p.projectKey,
        workers: p.workers,
        working: (await p.store.unfinished())
          .filter((r) => r.phase !== "blocked" && r.phase !== "done")
          .map((r) => ({
            key: r.key,
            kind: r.kind === "design" ? "research" : r.kind,
            phase: r.phase,
          })),
      })),
    );
    return {
      version: this.#api.version,
      restartedAt: this.#api.startedAt.toISOString(),
      projects,
    };
  }
}

/** A short summary of why a card waits for approval: the first line of the latest comment. */
const reasonOf = async (tracker: ApiTracker, issue: Issue): Promise<string | null> => {
  try {
    const comments = await tracker.listComments(issue);
    const last = comments[comments.length - 1];
    const line = last?.body
      .split("\n")
      .map((l) => l.replace(/^[#>\s*-]+/, "").trim())
      .find((l) => l !== "");
    return line === undefined ? null : line.slice(0, REASON_CHARS);
  } catch {
    return null;
  }
};

const NOTICE_KINDS: LoopNoticeKind[] = [
  "permission",
  "blocked",
  "review",
  "stuck",
  "intent_stuck",
  "supervisor",
  "operator",
];
const kindOf = (kind: string): LoopNoticeKind | null =>
  (NOTICE_KINDS as string[]).includes(kind) ? (kind as LoopNoticeKind) : null;
// `operator` (and `graph_planner`) sessions are not linked here yet: how the desktop shows operator Notices is
// decided by CYC-554, so their Notices carry `session: null` for now.
const SESSION_KINDS = [
  "dev",
  "qa",
  "review",
  "research",
  "research_qa",
  "triage",
  "shape",
  "shape_qa",
];
const sessionKindOf = (kind: string | null): LoopSessionKind | null =>
  kind !== null && SESSION_KINDS.includes(kind) ? (kind as LoopSessionKind) : null;

const planTimelineEntry = (plan: PlanRound): Extract<LoopTimelineEntry, { entryKind: "plan" }> => ({
  entryKind: "plan",
  id: `plan:${plan.id}`,
  planId: plan.id,
  phase: plan.phase,
  state: plan.phase === "finished" || plan.phase === "abandoned" ? "done" : "active",
  startedAt: plan.startedAt,
  updatedAt: plan.updatedAt,
  endedAt: plan.endedAt,
  candidateCount: plan.candidates.length,
  stoppedReason: plan.stoppedReason,
  triageSessionId: plan.triageSessionId,
  items: plan.queue.map((item) => ({
    key: item.key,
    state: item.state,
    round: item.round,
    resultKind: item.output?.kind ?? null,
    splitCount: item.created.length,
    stoppedReason: item.stoppedReason,
    shapeSessionId: item.shapeSessionId,
    qaSessionId: item.qaSessionId,
  })),
});

/** The operator's reason as a one-line summary: whitespace folded, absolute paths dropped, at most 200 characters. */
const reasonSummary = (reason: unknown): string => {
  if (typeof reason !== "string") return "";
  const text = reason
    .replace(/file:\/\/[^\s"'`)\]>]*/gi, "[path]")
    .replace(/(^|[^\w.:/\\-])(?:~|[A-Za-z]:)?[\\/][^\s"'`)\]>,;]*/g, "$1[path]")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
};

/** The counts a call reports, and nothing of what is in it. */
const counts = (method: string, result: unknown): string => {
  const r = rec(result);
  if (method === LOOP_TICKETS_ACT) {
    const results = list(r.results);
    const n = (s: string) => results.filter((x) => x.status === s).length;
    return `ok=${n("ok")} skipped=${n("skipped")} failed=${n("failed")}`;
  }
  if (method === LOOP_INTENTS_RETRY) return `retried=${r.retried}`;
  if (method === LOOP_OPERATOR_ACTIONS_LIST) return `actions=${list(r.actions).length}`;
  if (method === LOOP_NOTICES_LIST) return `notices=${list(r.notices).length}`;
  if (method === LOOP_TICKET_GET || method === LOOP_GRAPH_ACT) return "ok";
  if (method === LOOP_API_RUNS_LIST) return `runs=${list(r.runs).length}`;
  if (method === LOOP_TIMELINE_LIST)
    return `entries=${list(r.entries).length} hasMore=${r.hasMore === true}`;
  if (method === LOOP_BOARD_GET)
    return `cards=${list(r.columns).reduce((n, c) => n + list(c.cards).length, 0)} stale=${r.stale === true}`;
  return "ok";
};
