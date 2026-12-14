import * as P from "@cycle/protocol/loop";
import type { z } from "zod";
import { parseCriteria, parseVerify } from "./criteria.ts";
import type { Notice as StoredNotice } from "./db/store.ts";
import { parseHeartbeat } from "./engine/waiting.ts";
import { moveIntent, parseRoundWarnDedupe, roundWarnCycle } from "./flows/ticket.ts";
import { parseGraphNodes, type TaskGraph, validateGraphSpecs } from "./graph.ts";
import {
  criteriaUndoable,
  NOTE_EVENTS,
  pendingNotes,
  undoOperatorAction,
} from "./operator/index.ts";
import { toIssue } from "./plan-mcp.ts";
import type { TicketDocumentsPort } from "./ports/documents.ts";
import type { Tracker } from "./ports/tracker.ts";
import * as El from "./preflight.ts";
import { startedColumnRole } from "./project.ts";
import * as S from "./store.ts";
import * as T from "./types.ts";
import type { Verification } from "./verify-rules.ts";

export type ApiTracker = Pick<Tracker, "get" | "listComments" | "comment"> & {
  getProject(): Promise<unknown>;
  listRows(columnId: number, limit: number): Promise<unknown[]>;
  moveToColumn(issue: Pick<T.Issue, "id">, columnId: number): Promise<void>;
  setLabelIds(issue: Pick<T.Issue, "id">, labelIds: number[]): Promise<void>;
  setDescription?(issue: T.Issue, description: string): Promise<void>;
  setTitle?(issue: T.Issue, title: string): Promise<void>;
  setPriority?(issue: T.Issue, priority: T.Priority | null): Promise<void>;
  createIssue?: Tracker["createIssue"];
  updateIssue?(
    issue: Pick<T.Issue, "id">,
    patch: { title?: string; description?: string; priority?: T.Priority | null },
  ): Promise<void>;
  listIssueDocuments?: Tracker["listIssueDocuments"];
  getDocumentContent?: Tracker["getDocumentContent"];
};
type InactiveRes<V> = { status: "ok"; value: V } | { status: "active" | "busy" };
type EligibilityCfg = {
  maxCriteria: number;
  featureType: string;
  bugType: string;
  researchType?: string;
  designType?: string;
};
export type ProjectApi = {
  projectKey: string;
  tracker: ApiTracker;
  store: S.LoopStore;
  workers: number;
  labels: { auto: string; pending: string; skip: string; fullProcess?: string };
  eligibility?: EligibilityCfg;
  verification?: Verification | null;
  graphFromIssueBody?: boolean;
  cancelRun?: (key: string) => Promise<boolean>;
  runIfInactive?: <V>(key: string, fn: () => V | Promise<V>) => Promise<InactiveRes<V>>;
  ticketDocuments?: TicketDocumentsPort;
  readSession?: (sessionId: string, opts?: { limit?: number }) => Promise<P.LoopSessionGetResult>;
  answerPermission?: (
    sessionId: string,
    requestId: string,
    decision: P.LoopPermissionDecision,
    actor?: string,
  ) => Promise<P.LoopSessionPermissionAnswerResult>;
  hasSession?: (sessionId: string) => boolean;
};
export type LoopAgentProbe = { id: string; name: string; available: boolean };
export type LoopApi = {
  version: string;
  startedAt: Date;
  now: () => Date;
  log: (line: string) => void;
  projects: ProjectApi[];
  listAgents?: () => Promise<readonly LoopAgentProbe[]>;
  ticketDocuments?: TicketDocumentsPort;
};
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
const must = <V>(v: V | null | undefined, reason: string): V => {
  if (v == null) throw invalid(reason);
  return v;
};
const [
  BOARD_TTL_MS,
  ELIGIBILITY_TTL_MS,
  ELIGIBILITY_BUDGET,
  PERMISSION_TTL_MS,
  CREATE_IDEMPOTENCY_TTL_MS,
] = [15_000, 60_000, 40, 86_400_000, 600_000];
export const STALE_HEARTBEAT_MS = 15 * 60_000;
const DEFAULT_ELIGIBILITY: EligibilityCfg = {
  maxCriteria: 8,
  featureType: "Feature",
  bugType: "Bug",
};
const STATE_ORDER = ["backlog", "unstarted", "started", "completed", "canceled"] as const;
const NEW_ROLES = new Set(["research", "design"]);
const SUMMARY_ROLES = ["research", "design"] as const;
const PR_URL = /https:\/\/[^\s)<>\]"'`]+\/(?:pull|merge_requests)\/\d+/g;
const NOTICE_KINDS = new Set(
  "permission blocked review stuck intent_stuck supervisor operator".split(" "),
);
const SESSION_KINDS = new Set(
  "dev qa review research research_qa triage shape shape_qa".split(" "),
);
const PHASE_SESSION: Record<string, P.LoopSessionKind> = {
  qa: "qa",
  result_doc: "qa",
  review: "review",
  research_qa: "research_qa",
  research: "research",
  publishing: "research",
};
const HANDLED = new Set<string>([
  P.LOOP_BOARD_GET,
  P.LOOP_API_RUNS_LIST,
  P.LOOP_RUN_GET,
  P.LOOP_NOTICES_LIST,
  P.LOOP_NOTICES_DISMISS,
  P.LOOP_TICKET_GET,
  P.LOOP_TICKETS_ACT,
  P.LOOP_TICKETS_CREATE,
  P.LOOP_TICKETS_UPDATE,
  P.LOOP_TICKET_AGENT_SET,
  P.LOOP_INTENTS_RETRY,
  P.LOOP_GRAPH_ACT,
  P.LOOP_GRAPH_VALIDATE,
  P.LOOP_RUN_CANCEL,
  P.LOOP_RUN_DISMISS,
  P.LOOP_TIMELINE_LIST,
  P.LOOP_STATS_GET,
  P.LOOP_OPERATOR_ACTIONS_LIST,
  P.LOOP_OPERATOR_ACTIONS_UNDO,
  P.LOOP_STATUS,
]);

export const compareRunKeys = (a: string, b: string): number => {
  const [da, db] = [a.lastIndexOf("-"), b.lastIndexOf("-")];
  if (da > 0 && db > 0 && a.slice(0, da) === b.slice(0, db)) {
    const [na, nb] = [Number(a.slice(da + 1)), Number(b.slice(db + 1))];
    if (Number.isInteger(na) && Number.isInteger(nb) && na !== nb) return na - nb;
  }
  return a < b ? -1 : a > b ? 1 : 0;
};
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const list = (v: unknown) => (Array.isArray(v) ? v.map(rec) : []);
const stateOf = (phase: string): "done" | "blocked" | "active" =>
  phase === "done" ? "done" : phase === "blocked" ? "blocked" : "active";
const publicKind = (k: string): "dev" | "research" =>
  k === "design" ? "research" : (k as "dev" | "research");

type Column = { id: number; name: string; stateType: P.LoopColumn["stateType"]; position: number };
type Role = "progress" | "review" | "blocked";
type Setup = {
  columns: Column[];
  labels: Map<number, string>;
  labelIds: Map<string, number>;
  types: Map<number, string>;
};

const setupOf = (reply: unknown): Setup => {
  const raw = rec(reply);
  const data = rec(raw.data ?? raw);
  const rank = (s: Column["stateType"]) => STATE_ORDER.indexOf(s);
  const columns = list(data.columns)
    .map((c) => ({
      id: Number(c.id),
      name: String(c.name ?? ""),
      stateType: String(c.stateType) as Column["stateType"],
      position: Number(c.position ?? 0),
    }))
    .filter((c) => Number.isInteger(c.id) && STATE_ORDER.includes(c.stateType))
    .sort((a, d) => rank(a.stateType) - rank(d.stateType) || a.position - d.position);
  if (!columns.length) throw new Error("no columns");
  const labels = new Map<number, string>();
  const labelIds = new Map<string, number>();
  for (const l of list(data.labels)) {
    labels.set(Number(l.id), String(l.name));
    labelIds.set(String(l.name).toLowerCase(), Number(l.id));
  }
  return {
    columns,
    labels,
    labelIds,
    types: new Map(list(data.issueTypes).map((t) => [Number(t.id), String(t.name)])),
  };
};

const labelIdOf = (s: Setup, name: string) => s.labelIds.get(name.toLowerCase());
const hasLabel = (s: Setup, issue: Pick<T.Issue, "labelIds">, name: string) => {
  const id = labelIdOf(s, name);
  return id !== undefined && issue.labelIds.includes(id);
};
const runFinder = (runs: readonly S.RunRecord[], pk: string) => {
  const byKey = new Map(runs.map((r) => [r.key, r]));
  const byNum = new Map(runs.map((r) => [r.issueNumber, r]));
  return (rk: string, num?: number) =>
    byKey.get(rk) ?? byNum.get(num ?? T.resolveProjectIssueKey(pk, rk)?.number ?? -1);
};
const keyForms = (pk: string, rawKey: string): string[] => {
  const p = T.resolveProjectIssueKey(pk, rawKey);
  return p ? [...new Set([rawKey, p.fullKey, p.shortKey])] : [rawKey];
};
const docTicketKey = (pk: string, rawKey: string): string =>
  T.resolveProjectIssueKey(pk, rawKey)?.fullKey ?? rawKey;
const isActiveReview = (
  n: StoredNotice,
  latest: ReadonlyMap<string, number>,
  r?: S.RunRecord,
  inReview = true,
) =>
  inReview &&
  latest.get(n.runKey) === n.id &&
  (!r || (r.phase === "done" && r.cleanedAt === null && !(r.updatedAt > n.createdAt)));
const activeReviews = (
  stored: readonly StoredNotice[],
  findRun: (rk: string) => S.RunRecord | undefined,
  inReview: (rk: string) => boolean = () => true,
) => {
  const latest = new Map<string, number>();
  for (const n of stored) if (n.kind === "review") latest.set(n.runKey, n.id);
  return stored.filter(
    (n) => n.kind === "review" && isActiveReview(n, latest, findRun(n.runKey), inReview(n.runKey)),
  );
};

const summaryOf = (
  r: Pick<S.RunRecord, "key" | "title" | "kind" | "phase" | "round" | "startedAt" | "updatedAt">,
): P.LoopRunSummary => ({
  key: r.key,
  title: r.title,
  kind: publicKind(r.kind),
  phase: r.phase,
  state: stateOf(r.phase),
  round: r.round,
  startedAt: r.startedAt,
  updatedAt: r.updatedAt,
});

const graphOf = (g: TaskGraph, roles?: readonly string[]): P.LoopGraph => {
  const drop = new Set(
    g.nodes.filter((n) => NEW_ROLES.has(n.role) && !roles?.includes(n.role)).map((n) => n.id),
  );
  const nodes = g.nodes
    .filter((n) => !drop.has(n.id))
    .map((n) =>
      n.dependsOn.some((d) => drop.has(d)) || n.inputs.some((i) => drop.has(i.fromNodeId))
        ? {
            ...n,
            dependsOn: n.dependsOn.filter((d) => !drop.has(d)),
            inputs: n.inputs.filter((i) => !drop.has(i.fromNodeId)),
          }
        : n,
    )
    .sort((a, b) => a.position - b.position);
  return {
    ...g,
    source: g.source === "issue_body" ? "plan_doc" : g.source,
    currentNodeId: g.currentNodeId !== null && drop.has(g.currentNodeId) ? null : g.currentNodeId,
    nodes,
  };
};

const graphSummaryOf = (full: TaskGraph, roles?: readonly string[]): P.LoopGraphSummary => {
  const g = graphOf(full, roles);
  const dev = g.nodes.filter((n) => n.role !== "qa");
  const c = (st: string) => dev.filter((n) => n.status === st).length;
  const counts = {
    total: dev.length,
    passed: c("passed"),
    failed: c("failed"),
    blocked: c("blocked"),
    running: c("running"),
  };
  return {
    source: g.source,
    ...counts,
    currentNodeId: g.currentNodeId,
    currentNodeTitle: g.nodes.find((n) => n.id === g.currentNodeId)?.title ?? null,
  };
};

const sessionsOf = (r: S.RunRecord): P.LoopSessionRef[] => {
  const pairs: [P.LoopSessionKind, string | null][] =
    r.kind === "dev"
      ? [
          ["dev", r.devSessionId],
          ["qa", r.qaSessionId],
          ["qa", r.dev.resultDocSessionId ?? null],
          ["review", r.dev.reviewSessionId],
        ]
      : [
          ["research", r.devSessionId],
          ["research_qa", r.qaSessionId],
        ];
  return pairs.flatMap(([kind, id]) => (id === null ? [] : [{ kind, id }]));
};
const sessionOfPhase = (r: S.RunRecord, phase: string | null): P.LoopSessionRef | null => {
  if (phase === "result_doc" && r.kind === "dev" && r.dev.resultDocSessionId)
    return { kind: "qa", id: r.dev.resultDocSessionId };
  const all = sessionsOf(r);
  const kind = phase === null ? null : (PHASE_SESSION[phase] ?? "dev");
  return (kind === null ? null : all.find((s) => s.kind === kind)) ?? all[0] ?? null;
};
export const sessionOfId = (r: S.RunRecord, sid: string) => sessionsOf(r).find((s) => s.id === sid);

const failWord = (e: unknown): "offline" | "forbidden" | "conflict" | "refused" => {
  const t = e instanceof Error ? e.message : "";
  if (/\b40[13]\b/.test(t)) return "forbidden";
  if (/\b409\b/.test(t)) return "conflict";
  return /timed out|timeout|fetch|network|ECONN|ENOTFOUND|\b5\d\d\b|unreachable/i.test(t)
    ? "offline"
    : "refused";
};
const roleOf = (s: Setup, col: Column): Role | undefined =>
  startedColumnRole(s.columns, col.id) ?? undefined;
const actionsOf = (
  st: string,
  auto: boolean,
  role?: Role,
  pending = false,
  ok = true,
): P.LoopTicketAction[] =>
  st === "backlog"
    ? [...(ok ? (["approve"] as const) : []), ...(pending ? (["return"] as const) : [])]
    : st === "unstarted"
      ? ["to_backlog"]
      : st === "started" && (!auto || role === "blocked")
        ? ["to_backlog", "to_todo"]
        : [];
const chatOf = (st: string, role?: Role, auto = false): P.LoopTicketChat =>
  st === "backlog" || (st === "unstarted" && !auto)
    ? "new"
    : st === "started" && role === "progress"
      ? "watch"
      : "none";

const eligibilityTypesOf = (p: ProjectApi, s: Setup) => {
  const opts = p.eligibility ?? DEFAULT_ELIGIBILITY;
  const tid = (name?: string): number[] => {
    const lo = name?.toLowerCase();
    const id = lo ? [...s.types].find(([, n]) => n.toLowerCase() === lo)?.[0] : undefined;
    return id === undefined ? [] : [id];
  };
  const [featureTypeId = -1] = tid(opts.featureType);
  const [bugTypeId = -1] = tid(opts.bugType);
  const researchIds = tid(opts.researchType);
  const designIds = tid(opts.designType);
  const allowedTypeIds = [featureTypeId, bugTypeId, ...researchIds, ...designIds].filter(
    (i) => i >= 0,
  );
  return { options: opts, featureTypeId, bugTypeId, researchIds, designIds, allowedTypeIds };
};
const isApprovableIssue = (
  p: ProjectApi,
  s: Setup,
  i: Pick<T.Issue, "id" | "typeId" | "subtaskCount">,
  parentIds: ReadonlySet<number> = new Set(),
) =>
  El.structuralEligibility(
    { ...i, typeName: i.typeId === null ? null : (s.types.get(i.typeId) ?? null) },
    { allowedTypeIds: eligibilityTypesOf(p, s).allowedTypeIds, parentIds },
  ) === undefined;

const acceptanceOf = (body: string): string[] => parseCriteria(body).map((c) => c.text);
const approveReadinessOf = (
  priority: T.Priority | null,
  criteriaCount: number,
): P.LoopApproveReadiness => {
  const missing: P.LoopApproveReadinessReason[] = [];
  if (priority === null) missing.push("missing_priority");
  if (criteriaCount === 0) missing.push("missing_criteria");
  return { ok: missing.length === 0, missing };
};
const formatMissingReadiness = (missing: readonly P.LoopApproveReadinessReason[]): string => {
  const names = missing.map((m) => (m === "missing_priority" ? "优先级" : "验收标准"));
  return `缺少${names.join("和")}`;
};
const errorMessageOf = (e: unknown): string | undefined => {
  const raw = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 500) : undefined;
};
const mergeTicketDocuments = (
  docs: readonly P.LoopTicketDocument[],
  pins: readonly P.LoopTicketDocumentPin[],
): P.LoopTicketDocument[] => {
  const pinByDoc = new Map(pins.map((pin) => [pin.documentId, pin]));
  return docs.map((doc) => {
    const pin = pinByDoc.get(doc.id);
    return pin
      ? { ...doc, pinnedVersion: pin.pinnedVersion, updatedAfterPin: pin.updatedAfterPin }
      : { ...doc, pinnedVersion: null, updatedAfterPin: false };
  });
};
export const linksOf = (dev: unknown, body: string): string[] => {
  const found = new Set<string>(body.match(PR_URL) ?? []);
  const walk = (v: unknown, d: number) => {
    if (d > 4) return;
    if (typeof v === "string") for (const u of v.match(PR_URL) ?? []) found.add(u);
    else if (Array.isArray(v)) for (const x of v) walk(x, d + 1);
    else if (typeof v === "object" && v !== null) for (const x of Object.values(v)) walk(x, d + 1);
  };
  walk(dev, 0);
  return [...found];
};

type Candidate = { card: P.LoopCard; issue: T.Issue; stateType: "backlog" | "unstarted" };
type LoopVerb = "approve" | "return" | "to_backlog" | "to_todo";
type EligibilityEntry = {
  updatedAt: string | null;
  checkedAt: number;
  fullFlow: boolean;
  criteriaCount: number;
  value: P.LoopCardEligibility;
};

const parseParams = <V>(schema: z.ZodType<V>, raw: unknown): V => {
  const p = schema.safeParse(raw);
  if (!p.success) throw invalid("invalid_params");
  return p.data;
};
const parseActorParams = <V>(schema: z.ZodType<V>, raw: unknown, allowSup = false): V => {
  const p = schema.safeParse(raw);
  if (p.success) return p.data;
  const g = rec(raw);
  const ok =
    g.actorKind === "desktop" ||
    g.actorKind === "operator" ||
    (allowSup && g.actorKind === "supervisor");
  throw invalid(
    typeof g.actor !== "string" || !g.actor || !ok ? "actor_required" : "invalid_params",
  );
};

const buildRunTimelineEntry = (
  r: S.RunRecord,
  graph?: TaskGraph,
  rev?: StoredNotice,
): P.LoopTimelineEntry => {
  const seen = new Set<string>();
  const steps: P.LoopTimelineStep[] = (
    graph ? [...graph.nodes].sort((a, b) => a.position - b.position) : []
  ).map((n) => {
    if (n.sessionId !== null) seen.add(n.sessionId);
    const extras = {
      ...(n.verdict !== null ? { verdict: n.verdict } : {}),
      ...(n.verdictRef !== null ? { verdictRef: n.verdictRef } : {}),
      ...(n.artifacts.length ? { artifacts: n.artifacts } : {}),
    };
    const times = {
      startedAt: n.startedAt,
      finishedAt: n.finishedAt,
      summary: n.summary,
      error: n.lastError,
    };
    return {
      id: `node:${n.id}`,
      label: n.title,
      role: n.role === "design" ? "research" : n.role,
      nodeRole: n.role,
      status: n.status,
      sessionId: n.sessionId,
      dependsOn: n.dependsOn.map((dep) => `node:${dep}`),
      ...times,
      ...extras,
    };
  });
  const active = sessionOfPhase(r, r.phase === "blocked" ? (r.resumeFrom ?? r.phase) : r.phase);
  for (const ref of sessionsOf(r)) {
    if (seen.has(ref.id)) continue;
    seen.add(ref.id);
    const status =
      r.phase !== "done" && active?.id === ref.id
        ? r.phase === "blocked"
          ? "blocked"
          : "running"
        : "passed";
    const blank = {
      startedAt: null,
      finishedAt: null,
      summary: null,
      error: null,
      dependsOn: [] as string[],
    };
    steps.push({
      id: `session:${ref.kind}:${ref.id}`,
      label: ref.kind,
      role: ref.kind,
      status,
      sessionId: ref.id,
      ...blank,
    });
  }
  const revFields = {
    awaitingReview: rev !== undefined,
    reviewReason: rev?.text.trim() ? rev.text : null,
  };
  return {
    ...summaryOf(r),
    entryKind: "run",
    id: `run:${r.key}`,
    prUrl: S.prUrlOf(r),
    blockedReason: r.blockedReason,
    ...revFields,
    graph: graph ? graphSummaryOf(graph, SUMMARY_ROLES) : null,
    steps,
  };
};

type ActCtx = {
  project: ProjectApi;
  setup: Setup;
  verb: LoopVerb;
  reason?: string | undefined;
  actor: string;
  actorKind: string;
};
const moveWithLabels = async (
  tr: ApiTracker,
  issue: T.Issue,
  nextLabels: number[] | null,
  colId: number | null,
) => {
  if (nextLabels !== null) await tr.setLabelIds(issue, nextLabels);
  if (colId === null) return;
  try {
    await tr.moveToColumn(issue, colId);
  } catch (e) {
    if (nextLabels !== null) await tr.setLabelIds(issue, issue.labelIds).catch(() => {});
    throw e;
  }
};

export class LoopApiHandler {
  readonly #api: LoopApi;
  readonly #boards = new Map<string, { board: P.LoopBoard; at: number }>();
  readonly #boardGen = new Map<string, number>();
  readonly #eligibility = new Map<string, Map<string, EligibilityEntry>>();
  readonly #eligibilityGen = new Map<string, number>();
  readonly #reading = new Map<string, Promise<P.LoopBoard>>();
  readonly #writing = new Map<string, Promise<unknown>>();
  readonly #createKeys = new Map<string, { key: string; at: number }>();

  constructor(api: LoopApi) {
    this.#api = api;
  }
  #projects = (scope?: ProjectScope) =>
    scope ? this.#api.projects.filter((p) => scope(p.projectKey)) : this.#api.projects;
  #project = (key: string, scope?: ProjectScope): ProjectApi =>
    must(
      this.#projects(scope).find((p) => p.projectKey === key),
      "unknown_project",
    );
  #docsPort = (p: ProjectApi): TicketDocumentsPort | undefined =>
    p.ticketDocuments ?? this.#api.ticketDocuments;
  #forgetBoard(pk: string): void {
    this.#boardGen.set(pk, (this.#boardGen.get(pk) ?? 0) + 1);
    this.#boards.delete(pk);
    this.#reading.delete(pk);
  }
  async #withInactive<V>(p: ProjectApi, key: string, fn: () => V | Promise<V>): Promise<V> {
    if (!p.runIfInactive) return fn();
    const res = await p.runIfInactive(key, fn);
    if (res.status !== "ok") throw invalid(res.status === "active" ? "conflict" : "busy");
    return res.value;
  }
  static handles = (method: string): boolean => HANDLED.has(method);
  async call(method: string, params: unknown, scope?: ProjectScope): Promise<unknown> {
    const res = await this.#dispatch(method, params, scope);
    this.#api.log(`loop api ${method} ${counts(method, res)}`);
    return res;
  }

  async #dispatch(m: string, params: unknown, scope?: ProjectScope): Promise<unknown> {
    const proj = <V extends { project: string }>(schema: z.ZodType<V>): [ProjectApi, V] => {
      const d = parseParams(schema, params);
      return [this.#project(d.project, scope), d];
    };
    if (m === P.LOOP_BOARD_GET) return this.board(proj(P.LoopProjectParamsSchema)[0]);
    if (m === P.LOOP_API_RUNS_LIST) {
      const [p, d] = proj(P.LoopApiRunsListParamsSchema);
      const source = (
        typeof p.store.runListRows === "function" ? p.store.runListRows() : await p.store.all()
      ).map(summaryOf);
      const runs = d.filter?.state ? source.filter((r) => r.state === d.filter?.state) : source;
      return { project: p.projectKey, runs: runs.sort((a, b) => compareRunKeys(a.key, b.key)) };
    }
    if (m === P.LOOP_RUN_GET) {
      const [p, d] = proj(P.LoopRunGetParamsSchema);
      return this.#run(p, d.key, d.roles);
    }
    if (m === P.LOOP_NOTICES_LIST) {
      const d = parseParams(P.LoopNoticesListParamsSchema, params ?? {});
      const ps =
        d.project === undefined ? this.#projects(scope) : [this.#project(d.project, scope)];
      return {
        notices: (await Promise.all(ps.map((x) => this.#notices(x))))
          .flat()
          .sort((a, b) => b.at.localeCompare(a.at)),
      };
    }
    if (m === P.LOOP_NOTICES_DISMISS) return this.#dismissNotices(params, scope);
    if (m === P.LOOP_TICKET_GET) {
      const [p, d] = proj(P.LoopTicketGetParamsSchema);
      return this.#ticket(p, d.key, d.roles);
    }
    if (m === P.LOOP_TICKETS_ACT) return this.#act(params, scope);
    if (m === P.LOOP_TICKETS_CREATE) return this.#createTicket(params, scope);
    if (m === P.LOOP_TICKETS_UPDATE) return this.#updateTicket(params, scope);
    if (m === P.LOOP_TICKET_AGENT_SET) return this.#setTicketAgent(params, scope);
    if (m === P.LOOP_INTENTS_RETRY) return this.#retry(params, scope);
    if (m === P.LOOP_GRAPH_ACT) return this.#graphAct(params, scope);
    if (m === P.LOOP_GRAPH_VALIDATE) {
      const [p, d] = proj(P.LoopGraphValidateParamsSchema);
      return this.#graphValidate(p, d);
    }
    if (m === P.LOOP_RUN_CANCEL) return this.#cancelRun(params, scope);
    if (m === P.LOOP_RUN_DISMISS) return this.#dismissRun(params, scope);
    if (m === P.LOOP_TIMELINE_LIST) {
      const [p, d] = proj(P.LoopTimelineListParamsSchema);
      return this.#timeline(p, d.limit, d.before);
    }
    if (m === P.LOOP_STATS_GET) {
      const [p] = proj(P.LoopStatsGetParamsSchema);
      const s = p.store.stats();
      const rates = {
        autonomousCompletionRate: s.autonomousCompletionRate,
        interventionRate: s.interventionRate,
        reworkRate: s.reworkRate,
        firstPassRate: s.firstPassRate,
      };
      return {
        project: p.projectKey,
        runs: s.runs,
        delivered: s.delivered,
        autoMerged: s.autoMerged,
        ...rates,
        durationMs: { median: s.durationMs.median, p90: s.durationMs.p90 },
        reworkByStage: s.reworkByStage,
      };
    }
    if (m === P.LOOP_OPERATOR_ACTIONS_LIST) {
      const [p, d] = proj(P.LoopOperatorActionsListParamsSchema);
      return this.#operatorActions(p, d.limit);
    }
    if (m === P.LOOP_OPERATOR_ACTIONS_UNDO) return this.#operatorUndo(params, scope);
    if (m === P.LOOP_STATUS) return this.#status(scope);
    throw new ApiError(-32601, "Method not found");
  }

  board(p: ProjectApi): Promise<P.LoopBoard> {
    const k = p.projectKey;
    const cached = this.#boards.get(k);
    if (cached && this.#api.now().getTime() - cached.at < BOARD_TTL_MS)
      return Promise.resolve(cached.board);
    const existing = this.#reading.get(k);
    if (existing) return existing;
    const gen = this.#boardGen.get(k) ?? 0;
    const read = this.#readBoard(p)
      .then((board) => {
        if ((this.#boardGen.get(k) ?? 0) === gen)
          this.#boards.set(k, { board, at: this.#api.now().getTime() });
        return board;
      })
      .catch(() => {
        if (cached) return { ...cached.board, stale: true };
        throw new ApiError(-32603, "Internal error", "tracker_unreachable");
      })
      .finally(() => {
        if (this.#reading.get(k) === read) this.#reading.delete(k);
      });
    this.#reading.set(k, read);
    return read;
  }

  async #readBoard(p: ProjectApi): Promise<P.LoopBoard> {
    const { projectKey: pk, tracker: tr, store: db } = p;
    const setup = setupOf(await tr.getProject());
    const prefix = T.shortProjectKey(pk);
    const unfinished = await db.unfinished();
    const findRun = runFinder(unfinished, pk);
    const graphs = db.loadGraphs(unfinished.map((r) => r.key));
    const ticketAgents =
      typeof db.ticketAgents === "function" ? db.ticketAgents() : new Map<number, string>();
    const colRows = await Promise.all(
      setup.columns.map((c) =>
        tr.listRows(c.id, c.stateType === "completed" || c.stateType === "canceled" ? 30 : 100),
      ),
    );
    const reasonJobs: { card: P.LoopCard; issue: T.Issue }[] = [];
    const candidates: Candidate[] = [];
    const allCards: P.LoopCard[] = [];
    const parentIds = new Set<number>();
    const columns: P.LoopColumn[] = setup.columns.map((col, idx) => {
      const role = roleOf(setup, col);
      const cards: P.LoopCard[] = [];
      for (const row of colRows[idx] ?? []) {
        let issue: T.Issue;
        try {
          issue = toIssue(row, prefix);
        } catch {
          continue;
        }
        const run = findRun(issue.key, issue.number);
        const pending = hasLabel(setup, issue, p.labels.pending);
        const auto = hasLabel(setup, issue, p.labels.auto);
        const graph = run ? graphs.get(run.key) : undefined;
        if (issue.parentId !== null) parentIds.add(issue.parentId);
        const criteriaCount =
          issue.description.trim() !== "" ? acceptanceOf(issue.description).length : undefined;
        const card: P.LoopCard = {
          key: issue.key,
          title: issue.title,
          type: issue.typeId === null ? null : (setup.types.get(issue.typeId) ?? null),
          priority: issue.priority,
          labels: issue.labelIds.flatMap((id) => setup.labels.get(id) ?? []),
          pendingReason: null,
          parent: issue.parent ? { key: issue.parent.key, title: issue.parent.title } : null,
          phase:
            run && run.phase !== "done" && col.stateType === "started"
              ? { name: run.phase, since: run.updatedAt }
              : null,
          ...(graph ? { graph: graphSummaryOf(graph, SUMMARY_ROLES) } : {}),
          actions: actionsOf(col.stateType, auto, role, pending),
          chat: chatOf(col.stateType, role, auto),
          statusSince: issue.statusSince ?? null,
          agent: ticketAgents.get(issue.number) ?? null,
          ...(criteriaCount !== undefined
            ? { criteriaCount, readiness: approveReadinessOf(issue.priority, criteriaCount) }
            : {}),
        };
        if (pending && reasonJobs.length < 20) reasonJobs.push({ card, issue });
        cards.push(card);
        allCards.push(card);
        if (col.stateType === "backlog" || col.stateType === "unstarted")
          candidates.push({ card, issue, stateType: col.stateType });
      }
      return {
        id: col.id,
        name: col.name,
        stateType: col.stateType,
        role: startedColumnRole(setup.columns, col.id),
        cards,
      };
    });
    await Promise.all([
      T.mapLimit(reasonJobs, 6, async ({ card, issue }) => {
        card.pendingReason = await reasonOf(tr, issue);
      }),
      this.#fillEligibility(p, setup, candidates, parentIds),
      this.#fillCardDocuments(p, allCards),
    ]);
    return { project: pk, columns, stale: false, readAt: this.#api.now().toISOString() };
  }

  async #fillCardDocuments(p: ProjectApi, cards: readonly P.LoopCard[]) {
    const docsPort = this.#docsPort(p);
    if (!docsPort || cards.length === 0) return;
    await T.mapLimit([...cards], 8, async (card) => {
      const ticketKey = docTicketKey(p.projectKey, card.key);
      try {
        const [docs, pins] = await Promise.all([
          docsPort.listTicketDocuments(p.projectKey, ticketKey),
          docsPort.listTicketDocumentPins(p.projectKey, ticketKey),
        ]);
        card.documents = mergeTicketDocuments(docs, pins);
        card.docUpdatedAfterPin = pins.some((pin) => pin.updatedAfterPin);
      } catch (e) {
        this.#api.log(
          `ticket documents read failed for ${p.projectKey} ${ticketKey}: ${e instanceof Error ? e.name : typeof e}`,
        );
      }
    });
  }

  async #fillEligibility(
    p: ProjectApi,
    setup: Setup,
    candidates: Candidate[],
    parentIds: ReadonlySet<number>,
  ) {
    const { projectKey: pk, tracker: tr } = p;
    const { options, featureTypeId, bugTypeId, researchIds, designIds, allowedTypeIds } =
      eligibilityTypesOf(p, setup);
    const rest = { readRoots: [], maxFollowups: 0, backlogColumn: 0, folderId: 0 };
    const cfg: El.DeepConfig = {
      maxCriteria: options.maxCriteria,
      featureTypeId,
      bugTypeId,
      fullFlowLabelId: labelIdOf(setup, p.labels.fullProcess ?? "完整流程") ?? null,
      verification: p.verification ?? null,
      graphFromIssueBody: p.graphFromIssueBody ?? false,
      closedColumnIds: setup.columns
        .filter((c) => c.stateType === "completed" || c.stateType === "canceled")
        .map((c) => c.id),
      ...(researchIds[0] !== undefined ? { research: { typeId: researchIds[0], ...rest } } : {}),
      ...(designIds[0] !== undefined ? { design: { typeId: designIds[0], ...rest } } : {}),
    };
    const kept = this.#eligibility.get(pk) ?? new Map<string, EligibilityEntry>();
    const next = new Map<string, EligibilityEntry>();
    const gen = this.#eligibilityGen.get(pk) ?? 0;
    const now = this.#api.now().getTime();
    const pending: Candidate[] = [];
    for (const c of candidates) {
      const typeName = c.issue.typeId === null ? null : (setup.types.get(c.issue.typeId) ?? null);
      const structural = El.structuralEligibility(
        { ...c.issue, typeName },
        { allowedTypeIds, parentIds },
      );
      if (structural) {
        c.card.eligibility = structural;
        continue;
      }
      const e = kept.get(c.issue.key);
      if (
        e &&
        e.updatedAt !== null &&
        e.updatedAt === (c.issue.updatedAt ?? null) &&
        e.fullFlow === El.isFullFlowCard(c.issue, cfg) &&
        now - e.checkedAt < ELIGIBILITY_TTL_MS
      ) {
        c.card.eligibility = e.value;
        c.card.criteriaCount = e.criteriaCount;
        c.card.readiness = approveReadinessOf(c.issue.priority, e.criteriaCount);
        next.set(c.issue.key, e);
      } else pending.push(c);
    }
    pending.sort(
      (a, b) => Number(b.stateType === "unstarted") - Number(a.stateType === "unstarted"),
    );
    const keepPrior = ({ card, issue }: Candidate) => {
      const prior = kept.get(issue.key);
      if (prior && prior.updatedAt !== null && prior.updatedAt === issue.updatedAt) {
        card.eligibility = prior.value;
        card.criteriaCount = prior.criteriaCount;
        card.readiness = approveReadinessOf(issue.priority, prior.criteriaCount);
        next.set(issue.key, prior);
      } else card.eligibility = El.UNKNOWN_ELIGIBILITY;
    };
    for (const over of pending.slice(ELIGIBILITY_BUDGET)) keepPrior(over);
    await T.mapLimit(pending.slice(0, ELIGIBILITY_BUDGET), 8, async (c) => {
      try {
        const full = await tr.get(c.issue.number);
        const criteriaCount = acceptanceOf(full.description).length;
        c.card.criteriaCount = criteriaCount;
        c.card.readiness = approveReadinessOf(full.priority, criteriaCount);
        const value = await El.deepEligibility(full, cfg, tr);
        c.card.eligibility = value;
        if (!value.codes.includes("unknown"))
          next.set(c.issue.key, {
            updatedAt: c.issue.updatedAt ?? null,
            checkedAt: this.#api.now().getTime(),
            fullFlow: El.isFullFlowCard(full, cfg),
            criteriaCount,
            value,
          });
      } catch (e) {
        this.#api.log(
          `eligibility check failed for ${pk} ${c.issue.key}: ${e instanceof Error ? e.name : typeof e}`,
        );
        keepPrior(c);
      }
    });
    for (const { card, stateType } of candidates) {
      const codes = card.eligibility?.codes;
      if (
        stateType === "backlog" &&
        card.actions &&
        (codes?.includes("unsupported_type") || codes?.includes("has_subtasks"))
      )
        card.actions = card.actions.filter((a) => a !== "approve");
    }
    if ((this.#eligibilityGen.get(pk) ?? 0) === gen) this.#eligibility.set(pk, next);
  }

  async #ticket(
    p: ProjectApi,
    key: string,
    roles?: readonly string[],
  ): Promise<P.LoopTicketDetail> {
    const { projectKey: pk, tracker: tr, store: db } = p;
    const parsed = must(T.resolveProjectIssueKey(pk, key), "not_found");
    let setup: Setup;
    let issue: T.Issue;
    try {
      const [rawProject, rawIssue] = await Promise.all([tr.getProject(), tr.get(parsed.number)]);
      [setup, issue] = [setupOf(rawProject), rawIssue];
    } catch (e) {
      if (/not found|\b404\b/i.test(e instanceof Error ? e.message : ""))
        throw invalid("not_found");
      throw new ApiError(-32603, "Internal error", "tracker_unreachable");
    }
    const column = setup.columns.find((c) => c.id === issue.columnId);
    if (!column) throw new ApiError(-32603, "Internal error", "tracker_unreachable");
    const auto = hasLabel(setup, issue, p.labels.auto);
    const pending = hasLabel(setup, issue, p.labels.pending);
    const role = roleOf(setup, column);
    const approvable = column.stateType !== "backlog" || isApprovableIssue(p, setup, issue);
    const run = db.findRun(pk, key);
    const keys = [
      ...new Set([...(run ? [run.key] : []), issue.key, parsed.fullKey, parsed.shortKey]),
    ];
    const attention =
      role === "blocked" || role === "review" ? this.#attention(p, keys, role, run) : undefined;
    let graph: TaskGraph | undefined;
    for (const k of keys) {
      try {
        graph = db.loadGraph(k);
      } catch {}
      if (graph) break;
    }
    let legacyDocuments: P.LoopLegacyDocument[] | undefined;
    if (tr.listIssueDocuments) {
      try {
        const docs = await tr.listIssueDocuments(issue);
        if (docs.length > 0) {
          legacyDocuments = docs.map((d) => ({
            id: d.id,
            title: d.title,
            version: d.version,
            locked: d.locked,
            archived: d.archived,
          }));
        }
      } catch {}
    }
    const acceptance = acceptanceOf(issue.description);
    const readiness = approveReadinessOf(issue.priority, acceptance.length);
    const docsPort = this.#docsPort(p);
    let documents: P.LoopTicketDocument[] | undefined;
    let documentPins: P.LoopTicketDocumentPin[] | undefined;
    let docUpdatedAfterPin: boolean | undefined;
    if (docsPort) {
      const ticketKey = docTicketKey(pk, issue.key);
      try {
        const [docs, pins] = await Promise.all([
          docsPort.listTicketDocuments(pk, ticketKey),
          docsPort.listTicketDocumentPins(pk, ticketKey),
        ]);
        documents = mergeTicketDocuments(docs, pins);
        documentPins = pins;
        docUpdatedAfterPin = pins.some((pin) => pin.updatedAfterPin);
      } catch {}
    }
    return {
      identifier: issue.key,
      title: issue.title,
      priority: issue.priority,
      column: column.name,
      actions: actionsOf(column.stateType, auto, role, pending, approvable),
      chat: chatOf(column.stateType, role, auto),
      body: issue.description,
      ...(attention ? { attention } : {}),
      acceptance,
      links: linksOf(issue.development, issue.description),
      ...(graph ? { graph: graphOf(graph, roles) } : {}),
      updatedAt: issue.updatedAt ?? null,
      ...(legacyDocuments ? { legacyDocuments } : {}),
      agent: typeof db.ticketAgent === "function" ? db.ticketAgent(parsed.number) : null,
      availableAgents: await this.#runnableAgents(),
      ...(documents !== undefined ? { documents } : {}),
      ...(documentPins !== undefined ? { documentPins } : {}),
      ...(docUpdatedAfterPin !== undefined ? { docUpdatedAfterPin } : {}),
      readiness,
    };
  }

  async #probeAgents(): Promise<readonly LoopAgentProbe[] | null> {
    if (!this.#api.listAgents) return null;
    try {
      return await this.#api.listAgents();
    } catch {
      return null;
    }
  }

  async #runnableAgents(): Promise<P.LoopAgentOption[]> {
    const probed = await this.#probeAgents();
    if (!probed) return [];
    return probed.filter((a) => a.available).map(({ id, name }) => ({ id, name }));
  }

  #attention(
    p: ProjectApi,
    keys: readonly string[],
    role: "blocked" | "review",
    run?: S.RunRecord,
  ): P.LoopTicketAttention | undefined {
    if (role === "blocked")
      return run?.phase === "blocked"
        ? {
            kind: "blocked",
            text: run.blockedReason ?? "",
            session: sessionOfPhase(run, run.resumeFrom),
          }
        : undefined;
    const active = activeReviews(
      p.store.noticesFor(keys, "review"),
      (rk) => run ?? p.store.findRun(p.projectKey, rk),
      () => role === "review",
    ).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (active)
      return {
        kind: "review",
        text: active.text,
        prUrl: run?.kind === "dev" ? run.dev.prUrl : null,
      };
    return run?.kind === "dev" &&
      run.phase === "done" &&
      run.cleanedAt === null &&
      run.dev.reviewCommented &&
      !run.dev.reviewCommented.endsWith(":merge")
      ? { kind: "review", text: "", prUrl: run.dev.prUrl }
      : undefined;
  }

  async #operatorActions(p: ProjectApi, limit: number): Promise<P.LoopOperatorActionsListResult> {
    const db = p.store;
    const undone = new Map<number, string>();
    const rows = db.actions();
    for (const a of rows) {
      const of = (a.data as { of?: unknown } | null)?.of;
      if (a.kind === "operator_undo" && typeof of === "number" && !undone.has(of))
        undone.set(of, a.ts);
    }
    const noteEvents = db.eventsOfKinds(NOTE_EVENTS);
    const deps = { store: db, project: p, handler: this };
    const actions: P.LoopOperatorAction[] = [];
    for (const a of [...rows].reverse()) {
      const verb = P.LoopOperatorVerbSchema.safeParse(a.kind.replace(/^operator_/, ""));
      if (!a.kind.startsWith("operator_") || !verb.success) continue;
      const undoneAt = undone.get(a.id) ?? null;
      const reversible =
        undoneAt === null &&
        (verb.data === "edit_criteria"
          ? await criteriaUndoable(deps, a)
          : verb.data === "note_dev" &&
            pendingNotes(noteEvents, a.runKey).some((n) => n.id === a.id));
      actions.push({
        id: a.id,
        identifier: a.runKey,
        verb: verb.data,
        at: a.ts,
        summary: reasonSummary(rec(a.data).reason),
        reversible,
        undoneAt,
      });
      if (actions.length >= limit) break;
    }
    return { project: p.projectKey, actions };
  }

  async #operatorUndo(
    raw: unknown,
    scope?: ProjectScope,
  ): Promise<P.LoopOperatorActionsUndoResult> {
    const parsed = P.LoopOperatorActionsUndoParamsSchema.safeParse(raw);
    if (!parsed.success)
      throw invalid(rec(raw).confirmed === true ? "invalid_params" : "confirmation_required");
    const p = this.#project(parsed.data.project, scope);
    const by = {
      actor: (parsed.data.actor ?? "desktop").slice(0, 100),
      actorKind: "desktop" as const,
    };
    const done = await undoOperatorAction(
      { store: p.store, project: p, handler: this },
      parsed.data.actionId,
      by,
    );
    if (!done.ok) throw invalid(done.why);
    this.#forgetBoard(p.projectKey);
    return { project: p.projectKey, actionId: parsed.data.actionId, undoActionId: done.actionId };
  }

  #run(p: ProjectApi, key: string, roles?: readonly string[]): P.LoopRunDetail {
    must(T.resolveProjectIssueKey(p.projectKey, key), "unknown_run");
    const run = must(p.store.findRun(p.projectKey, key), "unknown_run");
    const beat = p.store.heartbeats().find((h) => h.runKey === run.key);
    const graph = p.store.loadGraph(run.key);
    return {
      ...summaryOf(run),
      blockedReason: run.blockedReason,
      sessions: sessionsOf(run),
      prUrl: S.prUrlOf(run),
      events: p.store.recentEvents(run.key, 50),
      heartbeat: beat ? { at: beat.at, detail: beat.detail } : null,
      ...(graph ? { graph: graphOf(graph, roles) } : {}),
    };
  }

  async #reviewStatus(
    p: ProjectApi,
    runKeys: readonly string[],
  ): Promise<ReadonlyMap<string, boolean>> {
    const unique = [...new Set(runKeys)];
    if (!unique.length) return new Map();
    let setup: Setup;
    try {
      setup = setupOf(await p.tracker.getProject());
    } catch {
      return new Map();
    }
    if (!setup.columns.some((c) => roleOf(setup, c) === "review")) return new Map();
    const out = new Map<string, boolean>();
    await T.mapLimit(unique, 6, async (rk) => {
      const parsed = T.resolveProjectIssueKey(p.projectKey, rk);
      if (!parsed) {
        out.set(rk, false);
        return;
      }
      try {
        const issue = await p.tracker.get(parsed.number);
        const col = setup.columns.find((c) => c.id === issue.columnId);
        out.set(rk, col !== undefined && roleOf(setup, col) === "review");
      } catch (e) {
        if (/not found|\b404\b/i.test(e instanceof Error ? e.message : "")) out.set(rk, false);
      }
    });
    return out;
  }

  async notices(p: ProjectApi, opts?: { includeDismissed?: boolean }): Promise<P.LoopNotice[]> {
    return (await this.#notices(p, opts)).sort((a, b) => b.at.localeCompare(a.at));
  }

  async #notices(p: ProjectApi, opts?: { includeDismissed?: boolean }): Promise<P.LoopNotice[]> {
    const id = p.projectKey;
    const db = p.store;
    const out: P.LoopNotice[] = [];
    const now = this.#api.now().getTime();
    const allRuns = db.all();
    const findRun = runFinder(allRuns, id);
    const push = (
      nid: string,
      kind: P.LoopNoticeKind,
      key: string | null,
      session: P.LoopSessionRef | null,
      text: string,
      at: string,
    ) => out.push({ id: nid, project: id, kind, key, session, text, at });
    for (const r of allRuns)
      if (r.phase === "blocked")
        push(
          `${id}:blocked:${r.key}`,
          "blocked",
          r.key,
          sessionOfPhase(r, r.resumeFrom),
          r.blockedReason ?? "blocked",
          r.updatedAt,
        );
    const latestPerm = new Map<string, number>();
    const latestReview = new Map<string, number>();
    const latestWarn = new Map<string, number>();
    const warnScope = (rk: string, w: NonNullable<ReturnType<typeof parseRoundWarnDedupe>>) =>
      w.scope === "run" ? `${rk}:run` : `${rk}:node:${w.nodeId}`;
    const stored = db.notices();
    const warnNodeKeys = new Set<string>();
    for (const n of stored) {
      if (n.kind === "permission") latestPerm.set(n.runKey, n.id);
      if (n.kind === "review") latestReview.set(n.runKey, n.id);
      const w = parseRoundWarnDedupe(n.dedupe);
      if (w) {
        latestWarn.set(warnScope(n.runKey, w), n.id);
        if (w.scope === "node") warnNodeKeys.add(findRun(n.runKey)?.key ?? n.runKey);
      }
    }
    const warnGraphs = warnNodeKeys.size ? db.loadGraphs([...warnNodeKeys]) : undefined;
    const warnCycles = new Map<string, string>();
    const cycleOf = (rk: string) => {
      let c = warnCycles.get(rk);
      if (c === undefined) {
        c = db.transaction((tx) => roundWarnCycle(tx, rk));
        warnCycles.set(rk, c);
      }
      return c;
    };
    const reviewStatus = await this.#reviewStatus(
      p,
      stored
        .filter(
          (n) =>
            (opts?.includeDismissed || n.dismissedAt === null) &&
            n.kind === "review" &&
            !parseRoundWarnDedupe(n.dedupe) &&
            isActiveReview(n, latestReview, findRun(n.runKey)),
        )
        .map((n) => n.runKey),
    );
    for (const n of stored) {
      if (!opts?.includeDismissed && n.dismissedAt !== null) continue;
      const run = findRun(n.runKey);
      const rw = parseRoundWarnDedupe(n.dedupe);
      if (rw) {
        if (
          latestWarn.get(warnScope(n.runKey, rw)) !== n.id ||
          !run ||
          run.phase === "done" ||
          run.phase === "blocked" ||
          cycleOf(run.key) !== rw.cycle
        )
          continue;
        if (rw.scope === "run") {
          if (run.round === 0 || run.round < rw.round) continue;
        } else {
          const node = warnGraphs?.get(run.key)?.nodes.find((g) => g.id === rw.nodeId);
          if (
            !node ||
            node.rounds === 0 ||
            node.rounds < rw.round ||
            ["passed", "skipped", "blocked"].includes(node.status)
          )
            continue;
        }
      } else if (n.kind === "review") {
        if (!isActiveReview(n, latestReview, run, reviewStatus.get(n.runKey) ?? true)) continue;
      } else if (run && (run.phase === "done" || run.updatedAt > n.createdAt)) continue;
      if (
        n.kind === "permission" &&
        (latestPerm.get(n.runKey) !== n.id || now - Date.parse(n.createdAt) > PERMISSION_TTL_MS)
      )
        continue;
      const kind = NOTICE_KINDS.has(n.kind) ? (n.kind as P.LoopNoticeKind) : null;
      if (!kind || kind === "blocked" || kind === "intent_stuck") continue;
      const sk =
        n.sessionKind !== null && SESSION_KINDS.has(n.sessionKind)
          ? (n.sessionKind as P.LoopSessionKind)
          : null;
      const key =
        kind === "supervisor" || (kind === "operator" && n.runKey === id) ? null : n.runKey;
      push(
        `${id}:notice:${n.id}`,
        kind,
        key,
        sk && n.sessionId !== null ? { kind: sk, id: n.sessionId } : null,
        n.text,
        n.createdAt,
      );
    }
    for (const i of db.stuckIntents())
      push(
        `${id}:intent_stuck:${i.id}`,
        "intent_stuck",
        i.runKey,
        null,
        `写给 tracker 的${i.kind}已停止重试（${i.lastError ?? "error"}）`,
        i.updatedAt,
      );
    for (const beat of db.heartbeats()) {
      const r = findRun(beat.runKey);
      if (!r || r.phase === "done" || r.phase === "blocked") continue;
      const parsed = parseHeartbeat(beat.detail);
      if (parsed && (parsed.waitingOn === "person" || parsed.waitingOn === "idle")) continue;
      if (now - Date.parse(beat.at) >= STALE_HEARTBEAT_MS)
        push(
          `${id}:stuck:${r.key}`,
          "stuck",
          r.key,
          sessionOfPhase(r, r.phase),
          `no sign of life since ${beat.at}`,
          beat.at,
        );
    }
    return out;
  }

  async #dismissNotices(raw: unknown, scope?: ProjectScope): Promise<P.LoopNoticesDismissResult> {
    const d = parseActorParams(P.LoopNoticesDismissParamsSchema, raw);
    const p = this.#project(d.project, scope);
    const at = this.#api.now().toISOString();
    const target =
      d.kind !== undefined
        ? {
            ids: (await this.#notices(p))
              .filter((n) => n.kind === d.kind)
              .map((n) => parseNoticeId(p.projectKey, n.id))
              .filter((id): id is number => id !== null),
          }
        : {
            ids: (d.ids ?? [])
              .map((id) => parseNoticeId(p.projectKey, id))
              .filter((id): id is number => id !== null),
          };
    const dismissed = p.store.transaction((tx) => {
      const rows = tx.dismissNotices(target, d.actor, at);
      for (const n of rows)
        tx.action(n.runKey, "notice_dismiss", {
          noticeId: n.id,
          kind: n.kind,
          actor: d.actor,
          actorKind: d.actorKind,
          at,
        });
      return rows.length;
    });
    return { dismissed };
  }

  #retry(raw: unknown, scope?: ProjectScope): { retried: number } {
    const d = parseActorParams(P.LoopIntentsRetryParamsSchema, raw);
    const p = this.#project(d.project, scope);
    const target = d.key === undefined ? null : T.resolveProjectIssueKey(p.projectKey, d.key);
    const retried = p.store.transaction((tx) => {
      if (d.id !== undefined && !tx.intentExists(d.id)) throw invalid("not_found");
      const mine = tx.stuckIntents().filter((i) => {
        if (d.id !== undefined) return i.id === d.id;
        if (i.runKey === d.key) return true;
        if (!target) return false;
        const rp = T.resolveProjectIssueKey(p.projectKey, i.runKey);
        return (
          rp?.number === target.number ||
          String(rec(i.payload).issueNumber) === String(target.number)
        );
      });
      const done = tx.requeueIntents(mine.map((i) => i.id));
      for (const i of mine.filter((x) => done.includes(x.id)))
        tx.action(i.runKey, "intent_retry", {
          intentId: i.id,
          actor: d.actor,
          actorKind: d.actorKind,
        });
      return done.length;
    });
    return { retried };
  }

  #graphValidate(p: ProjectApi, d: P.LoopGraphValidateParams): P.LoopGraphValidateResult {
    let rawNodes: unknown;
    if (d.json !== undefined) {
      const parsed = parseGraphNodes(d.json, "The Task Graph JSON is not valid JSON");
      if (!parsed.ok) return { ok: false, reasons: parsed.reasons };
      rawNodes = parsed.nodes;
    } else {
      rawNodes = d.nodes;
    }
    const checked = validateGraphSpecs(rawNodes, { verification: p.verification });
    return checked.ok
      ? { ok: true, nodes: checked.specs }
      : { ok: false, reasons: checked.reasons };
  }

  async #graphAct(raw: unknown, scope?: ProjectScope): Promise<P.LoopGraphActResult> {
    const d = parseActorParams(P.LoopGraphActParamsSchema, raw);
    const { nodeId, action, actor, actorKind } = d;
    const p = this.#project(d.project, scope);
    must(T.resolveProjectIssueKey(p.projectKey, d.key), "unknown_run");
    if (d.verify?.some((c) => parseVerify(c, p.verification) === undefined))
      throw invalid("invalid_verify");
    const preRun = must(p.store.findRun(p.projectKey, d.key), "unknown_run");
    const res = await this.#withInactive(p, preRun.key, () =>
      p.store.transaction((tx) => {
        const run = must(tx.findRun(p.projectKey, d.key), "unknown_run");
        const graph = must(tx.loadGraph(run.key), "no_graph");
        const node = must(
          graph.nodes.find((n) => n.id === nodeId),
          "node_not_found",
        );
        if (
          !(
            action === "edit_node" ? ["pending", "blocked", "failed"] : ["blocked", "failed"]
          ).includes(node.status)
        )
          throw invalid("node_not_allowed");
        const fields: string[] = [];
        let next = node;
        if (action === "retry_node")
          next = { ...node, status: "pending", rounds: 0, lastError: null, sessionId: null };
        else if (action === "skip_node") next = { ...node, status: "skipped" };
        else {
          next = { ...node };
          for (const f of ["title", "goal", "verify"] as const)
            if (d[f] !== undefined) {
              (next as Record<string, unknown>)[f] = d[f];
              fields.push(f);
            }
        }
        const saved = tx.saveGraph({
          ...graph,
          revision: graph.revision + 1,
          nodes: graph.nodes.map((n) => (n.id === nodeId ? next : n)),
        });
        let phase: string = run.phase;
        if (run.phase === "blocked") {
          phase =
            run.kind === "dev" ? "graph_plan" : node.role === "qa" ? "research_qa" : "research";
          tx.save({
            ...run,
            phase: phase as typeof run.phase,
            blockedReason: null,
            resumeFrom: null,
          });
          moveIntent(
            tx,
            run.key,
            { id: run.issueId, number: run.issueNumber },
            `move:${run.key}:graph:${saved.revision}`,
            "inProgress",
            ["blocked", "todo"],
          );
        }
        tx.action(run.key, `graph_${action}`, {
          nodeId,
          actor,
          actorKind,
          ...(fields.length ? { fields } : {}),
        });
        return { key: run.key, nodeId, action, phase, graph: graphOf(saved, d.roles) };
      }),
    );
    this.#forgetBoard(p.projectKey);
    return res;
  }

  #enqueueWrite<V>(pk: string, fn: () => Promise<V>): Promise<V> {
    const run = (this.#writing.get(pk) ?? Promise.resolve()).then(fn);
    this.#writing.set(
      pk,
      run.catch(() => {}),
    );
    this.#forgetBoard(pk);
    return run;
  }

  async #act(raw: unknown, scope?: ProjectScope): Promise<{ results: P.LoopTicketResult[] }> {
    const d = parseActorParams(P.LoopTicketsActParamsSchema, raw);
    const p = this.#project(d.project, scope);
    const pk = d.project;
    if (d.verb === "approve" && d.actorKind !== "desktop") throw invalid("desktop_only");
    if (d.verb === "approve" && !d.confirmed) throw invalid("unconfirmed");
    const ctx: ActCtx = {
      project: p,
      setup: null as never,
      verb: d.verb,
      reason: d.reason,
      actor: d.actor,
      actorKind: d.actorKind,
    };
    const results = await this.#enqueueWrite(pk, () => this.#actAll(ctx, d.keys));
    const kept = this.#eligibility.get(pk);
    for (const key of d.keys) for (const k of keyForms(pk, key)) kept?.delete(k);
    this.#eligibilityGen.set(pk, (this.#eligibilityGen.get(pk) ?? 0) + 1);
    this.#forgetBoard(pk);
    return { results };
  }

  async #createTicket(raw: unknown, scope?: ProjectScope): Promise<P.LoopTicketsCreateResult> {
    const d = parseActorParams(P.LoopTicketsCreateParamsSchema, raw);
    const p = this.#project(d.project, scope);
    const pk = d.project;
    const res = await this.#enqueueWrite(pk, async (): Promise<P.LoopTicketsCreateResult> => {
      let out: P.LoopTicketsCreateResult;
      try {
        out = await this.#createOne(p, d);
      } catch (e) {
        out = { status: "failed", reason: failWord(e) };
      }
      const extra = out.status === "failed" ? { reason: out.reason } : {};
      p.store.action(out.status === "ok" ? out.key : "ticket:create", "ticket_create", {
        actor: d.actor,
        actorKind: d.actorKind,
        status: out.status,
        ...extra,
      });
      return out;
    });
    this.#eligibilityGen.set(pk, (this.#eligibilityGen.get(pk) ?? 0) + 1);
    this.#forgetBoard(pk);
    return res;
  }

  async #createOne(
    p: ProjectApi,
    d: z.infer<typeof P.LoopTicketsCreateParamsSchema>,
  ): Promise<P.LoopTicketsCreateResult> {
    if (!p.tracker.createIssue) return { status: "failed", reason: "refused" };
    const nowMs = this.#api.now().getTime();
    const idemKey = d.idempotencyKey ? `${p.projectKey}:${d.idempotencyKey}` : undefined;
    if (idemKey !== undefined) {
      for (const [k, v] of this.#createKeys)
        if (nowMs - v.at >= CREATE_IDEMPOTENCY_TTL_MS) this.#createKeys.delete(k);
      const hit = this.#createKeys.get(idemKey);
      if (hit !== undefined) return { status: "ok", key: hit.key };
    }
    const setup = setupOf(await p.tracker.getProject());
    const backlog = setup.columns.find((c) => c.stateType === "backlog");
    const typeId = resolveTypeId(p, setup, d.type);
    if (!backlog || typeId === undefined) return { status: "failed", reason: "refused" };
    const created = await p.tracker.createIssue({
      typeId,
      title: d.title,
      description: d.body,
      columnId: backlog.id,
      parentId: null,
      ...(d.priority ? { priority: d.priority } : {}),
    });
    const key = `${T.shortProjectKey(p.projectKey)}-${created.number}`;
    if (idemKey !== undefined) this.#createKeys.set(idemKey, { key, at: nowMs });
    return { status: "ok", key };
  }

  async #updateTicket(raw: unknown, scope?: ProjectScope): Promise<P.LoopTicketsUpdateResult> {
    const d = parseActorParams(P.LoopTicketsUpdateParamsSchema, raw);
    const p = this.#project(d.project, scope);
    const pk = d.project;
    const res = await this.#enqueueWrite(pk, async (): Promise<P.LoopTicketsUpdateResult> => {
      let out: P.LoopTicketsUpdateResult;
      try {
        out = await this.#updateOne(p, d);
      } catch (e) {
        out = { status: "failed", reason: failWord(e) };
      }
      const extra = out.status === "failed" ? { reason: out.reason } : {};
      p.store.action(d.key, "ticket_update", {
        actor: d.actor,
        actorKind: d.actorKind,
        status: out.status,
        ...extra,
      });
      return out;
    });
    const kept = this.#eligibility.get(pk);
    for (const k of keyForms(pk, d.key)) kept?.delete(k);
    this.#eligibilityGen.set(pk, (this.#eligibilityGen.get(pk) ?? 0) + 1);
    this.#forgetBoard(pk);
    return res;
  }

  async #updateOne(
    p: ProjectApi,
    d: P.LoopTicketsUpdateParams,
  ): Promise<P.LoopTicketsUpdateResult> {
    const parsed = T.resolveProjectIssueKey(p.projectKey, d.key);
    if (!parsed) return { status: "failed", reason: "not_found" };
    const runKey = p.store.findRun(p.projectKey, d.key)?.key ?? parsed.shortKey;
    const write = async (): Promise<P.LoopTicketsUpdateResult> => {
      const [rawProject, issue] = await Promise.all([
        p.tracker.getProject(),
        this.#getOrNotFound(p, parsed.number),
      ]);
      const setup = setupOf(rawProject);
      if (!issue) return { status: "failed", reason: "not_found" };
      if (setup.columns.find((c) => c.id === issue.columnId)?.stateType !== "backlog")
        return { status: "failed", reason: "not_allowed" };
      if (
        p.store.pendingIntents().some((i) => {
          const rp = T.resolveProjectIssueKey(p.projectKey, i.runKey);
          return rp?.number === parsed.number;
        })
      )
        return { status: "failed", reason: "conflict" };
      if (!issue.updatedAt || !d.expectedUpdatedAt || issue.updatedAt !== d.expectedUpdatedAt)
        return { status: "failed", reason: "conflict" };
      const patch: { title?: string; description?: string; priority?: T.Priority | null } = {
        ...(d.title !== undefined ? { title: d.title } : {}),
        ...(d.body !== undefined ? { description: d.body } : {}),
        ...(d.priority !== undefined ? { priority: d.priority } : {}),
      };
      if (!(await writeIssuePatch(p.tracker, issue, patch)))
        return { status: "failed", reason: "refused" };
      const fresh = await this.#getOrNotFound(p, parsed.number).catch(() => null);
      return { status: "ok", key: issue.key, updatedAt: fresh?.updatedAt ?? null };
    };
    if (!p.runIfInactive) return write();
    const guarded = await p.runIfInactive(runKey, write);
    if (guarded.status !== "ok") return { status: "failed", reason: "conflict" };
    return guarded.value;
  }

  async #setTicketAgent(raw: unknown, scope?: ProjectScope): Promise<P.LoopTicketAgentSetResult> {
    const d = parseActorParams(P.LoopTicketAgentSetParamsSchema, raw);
    const p = this.#project(d.project, scope);
    const pk = d.project;
    const res = await this.#enqueueWrite(pk, async (): Promise<P.LoopTicketAgentSetResult> => {
      try {
        return await this.#setTicketAgentOne(p, d);
      } catch (e) {
        return { status: "failed", reason: failWord(e) };
      }
    });
    this.#forgetBoard(pk);
    return res;
  }

  async #setTicketAgentOne(
    p: ProjectApi,
    d: P.LoopTicketAgentSetParams,
  ): Promise<P.LoopTicketAgentSetResult> {
    const parsed = T.resolveProjectIssueKey(p.projectKey, d.key);
    if (!parsed) return { status: "failed", reason: "not_found" };
    const runKey = p.store.findRun(p.projectKey, d.key)?.key ?? parsed.shortKey;
    const write = async (): Promise<P.LoopTicketAgentSetResult> => {
      const [rawProject, issue] = await Promise.all([
        p.tracker.getProject(),
        this.#getOrNotFound(p, parsed.number),
      ]);
      const setup = setupOf(rawProject);
      if (!issue) return { status: "failed", reason: "not_found" };
      const stateType = setup.columns.find((c) => c.id === issue.columnId)?.stateType;
      if (stateType !== "backlog" && stateType !== "unstarted")
        return {
          status: "failed",
          reason: "not_allowed",
          message: "只有在 Backlog 或 Todo 中的工单可以更改 Agent",
        };
      if (d.agent !== null) {
        const agents = await this.#probeAgents();
        if (agents === null)
          return {
            status: "failed",
            reason: "agent_unavailable",
            message: "无法获取当前 Loop 可用的 Agent 列表",
          };
        const found = agents.find((a) => a.id === d.agent);
        if (!found)
          return {
            status: "failed",
            reason: "agent_unavailable",
            message: `当前 Loop 不支持 Agent「${d.agent}」`,
          };
        if (!found.available)
          return {
            status: "failed",
            reason: "agent_unavailable",
            message: `当前 Loop 无法运行 Agent「${found.name}」`,
          };
      }
      p.store.setTicketAgent(
        parsed.number,
        d.agent,
        { actor: d.actor, actorKind: d.actorKind },
        issue.key,
      );
      return { status: "ok", key: issue.key, agent: d.agent };
    };
    if (!p.runIfInactive) return write();
    const guarded = await p.runIfInactive(runKey, write);
    if (guarded.status !== "ok") return { status: "failed", reason: "conflict" };
    return guarded.value;
  }

  async #actAll(ctx: ActCtx, keys: string[]): Promise<P.LoopTicketResult[]> {
    let setup: Setup | null = null;
    let setupFail: "offline" | "forbidden" | "conflict" | "refused" = "offline";
    try {
      setup = setupOf(await ctx.project.tracker.getProject());
    } catch (e) {
      setupFail = failWord(e);
    }
    const results: P.LoopTicketResult[] = [];
    for (const key of [...new Set(keys)]) {
      let res: P.LoopTicketResult;
      try {
        res = !setup
          ? { key, status: "failed", reason: setupFail }
          : await this.#actOne({ ...ctx, setup }, key);
      } catch (e) {
        const message = errorMessageOf(e);
        res = { key, status: "failed", reason: failWord(e), ...(message ? { message } : {}) };
      }
      const extra = "reason" in res ? { reason: res.reason } : {};
      ctx.project.store.action(key, `ticket_${ctx.verb}`, {
        actor: ctx.actor,
        actorKind: ctx.actorKind,
        status: res.status,
        ...extra,
      });
      results.push(res);
    }
    return results;
  }

  async #getOrNotFound(p: ProjectApi, num: number): Promise<T.Issue | null> {
    try {
      return await p.tracker.get(num);
    } catch (e) {
      if (/not found|\b404\b/i.test(e instanceof Error ? e.message : "")) return null;
      throw e;
    }
  }
  async #commentAction(ctx: ActCtx, issue: T.Issue, word: string, always = false): Promise<void> {
    if (!always && !ctx.reason) return;
    const who = ctx.actor.replace(/\s+/g, " ").trim();
    const via = ctx.actorKind === "desktop" ? "在桌面端" : "经运营 agent";
    await ctx.project.tracker
      .comment(issue, `${ctx.reason ? `${ctx.reason}\n\n` : ""}由 ${who} ${via}${word}`)
      .catch(() => {});
  }

  async #actOne(ctx: ActCtx, key: string): Promise<P.LoopTicketResult> {
    const { project: p, setup, verb } = ctx;
    const parsed = T.resolveProjectIssueKey(p.projectKey, key);
    if (!parsed) return { key, status: "skipped", reason: "not_found" };
    const ticketKey = parsed.fullKey;
    const pending = labelIdOf(setup, p.labels.pending);
    const auto = labelIdOf(setup, p.labels.auto);
    const skip = labelIdOf(setup, p.labels.skip);
    const docsPort = this.#docsPort(p);
    if (verb === "to_backlog" || verb === "to_todo") {
      const issue = await this.#getOrNotFound(p, parsed.number);
      if (!issue) return { key, status: "skipped", reason: "not_found" };
      const col = setup.columns.find((c) => c.id === issue.columnId);
      const isAuto = auto !== undefined && issue.labelIds.includes(auto);
      if (!col || !actionsOf(col.stateType, isAuto, roleOf(setup, col)).includes(verb))
        return { key, status: "skipped", reason: "not_allowed" };
      const target = setup.columns.find(
        (c) => c.stateType === (verb === "to_backlog" ? "backlog" : "unstarted"),
      );
      if (!target) return { key, status: "failed", reason: "refused" };
      const nextLabels =
        verb === "to_backlog" && auto !== undefined && isAuto
          ? issue.labelIds.filter((id) => id !== auto)
          : null;
      await moveWithLabels(p.tracker, issue, nextLabels, target.id);
      if (verb === "to_backlog" && docsPort) {
        try {
          await docsPort.releaseTicketDocumentPins(p.projectKey, ticketKey);
        } catch (e) {
          await moveWithLabels(
            p.tracker,
            issue,
            nextLabels === null ? null : issue.labelIds,
            issue.columnId,
          ).catch((rollbackErr) => {
            this.#api.log(
              `ticket to_backlog rollback failed for ${p.projectKey} ${ticketKey}: ${failWord(rollbackErr)}`,
            );
          });
          const message = errorMessageOf(e);
          return { key, status: "failed", reason: "pin_failed", ...(message ? { message } : {}) };
        }
      }
      await this.#commentAction(ctx, issue, verb === "to_backlog" ? "退回 Backlog" : "放回 Todo");
      return { key, status: "ok" };
    }
    const backlog = setup.columns.find((c) => c.stateType === "backlog");
    const todo = setup.columns.find((c) => c.stateType === "unstarted");
    if (
      !backlog ||
      (verb === "approve"
        ? !todo || auto === undefined
        : pending === undefined || skip === undefined)
    )
      return { key, status: "failed", reason: "label_missing" };
    const issue = await this.#getOrNotFound(p, parsed.number);
    if (!issue) return { key, status: "skipped", reason: "not_found" };
    if (setup.columns.find((c) => c.id === issue.columnId)?.stateType !== "backlog")
      return { key, status: "skipped", reason: "not_in_backlog" };
    if (verb === "approve" && !isApprovableIssue(p, setup, issue))
      return { key, status: "skipped", reason: "not_allowed" };
    if (verb === "return" && !issue.labelIds.includes(pending as number))
      return { key, status: "skipped", reason: "not_pending" };
    const without =
      pending === undefined ? issue.labelIds : issue.labelIds.filter((id) => id !== pending);
    const wanted = verb === "approve" ? (auto as number) : (skip as number);
    const nextLabels = without.includes(wanted) ? without : [...without, wanted];
    if (verb === "approve") {
      const readiness = approveReadinessOf(issue.priority, acceptanceOf(issue.description).length);
      if (!readiness.ok) {
        const firstReason = readiness.missing[0] ?? "missing_criteria";
        return {
          key,
          status: "failed",
          reason: firstReason,
          missing: readiness.missing,
          message: formatMissingReadiness(readiness.missing),
        };
      }
      let pinnedAny = false;
      if (docsPort) {
        try {
          const pinned = await docsPort.pinTicketDocuments(
            p.projectKey,
            ticketKey,
            undefined,
            ctx.actor,
          );
          pinnedAny = pinned.length > 0;
        } catch (e) {
          await docsPort.releaseTicketDocumentPins(p.projectKey, ticketKey).catch((rollbackErr) => {
            this.#api.log(
              `ticket approve pin_rollback failed for ${p.projectKey} ${ticketKey}: ${failWord(rollbackErr)}`,
            );
          });
          const message = errorMessageOf(e);
          return {
            key,
            status: "failed",
            reason: "pin_failed",
            ...(message ? { message } : {}),
          };
        }
      }
      try {
        await moveWithLabels(p.tracker, issue, nextLabels, (todo as Column).id);
      } catch (e) {
        if (pinnedAny && docsPort) {
          await docsPort.releaseTicketDocumentPins(p.projectKey, ticketKey).catch((rollbackErr) => {
            this.#api.log(
              `ticket approve move_rollback failed for ${p.projectKey} ${ticketKey}: ${failWord(rollbackErr)}`,
            );
          });
        }
        const message = errorMessageOf(e);
        return { key, status: "failed", reason: failWord(e), ...(message ? { message } : {}) };
      }
      await this.#commentAction(ctx, issue, "批准", true);
      return { key, status: "ok" };
    }
    await moveWithLabels(p.tracker, issue, nextLabels, null);
    if (docsPort) {
      await docsPort.releaseTicketDocumentPins(p.projectKey, ticketKey).catch((releaseErr) => {
        this.#api.log(
          `ticket return pin_release failed for ${p.projectKey} ${ticketKey}: ${failWord(releaseErr)}`,
        );
      });
    }
    await this.#commentAction(ctx, issue, "退回", false);
    return { key, status: "ok" };
  }

  async #endBlockedRun(
    p: ProjectApi,
    key: string,
    actor: string,
    actorKind: "desktop" | "operator" | "supervisor",
  ): Promise<boolean> {
    must(T.resolveProjectIssueKey(p.projectKey, key), "invalid_params");
    const actualKey = p.store.findRun(p.projectKey, key)?.key ?? key;
    const ended = await this.#withInactive(p, actualKey, () =>
      p.store.transaction((tx) => {
        const run = tx.findRun(p.projectKey, key);
        const rk = run?.key ?? actualKey;
        if (run?.phase !== "blocked") {
          tx.action(rk, "run_cancel", { actor, actorKind, cancelled: false });
          return false;
        }
        tx.save({ ...run, phase: "done", blockedReason: null, resumeFrom: null });
        tx.deleteGraph(rk);
        tx.action(rk, "run_cancel", { actor, actorKind, cancelled: true, fromPhase: "blocked" });
        tx.event(rk, "run_cancelled", { actor, actorKind, fromPhase: "blocked" });
        return true;
      }),
    );
    if (ended) this.#forgetBoard(p.projectKey);
    return ended;
  }

  async #cancelRun(params: unknown, scope?: ProjectScope): Promise<P.LoopRunCancelResult> {
    const d = parseActorParams(P.LoopRunCancelParamsSchema, params, true);
    const p = this.#project(d.project, scope);
    must(T.resolveProjectIssueKey(p.projectKey, d.key), "invalid_params");
    if ((d.expect ?? "active") === "active") {
      const actualKey = p.store.findRun(p.projectKey, d.key)?.key ?? d.key;
      let cancelled = false;
      for (const k of new Set([actualKey, ...keyForms(p.projectKey, d.key)]))
        if (await p.cancelRun?.(k)) {
          cancelled = true;
          break;
        }
      p.store.action(actualKey, "run_cancel", {
        actor: d.actor,
        actorKind: d.actorKind,
        cancelled,
      });
      if (cancelled) this.#forgetBoard(p.projectKey);
      return cancelled ? { cancelled: true, fromPhase: "active" } : { cancelled: false };
    }
    return (await this.#endBlockedRun(p, d.key, d.actor, d.actorKind))
      ? { cancelled: true, fromPhase: "blocked" }
      : { cancelled: false, reason: "not_blocked" };
  }

  async #dismissRun(params: unknown, scope?: ProjectScope): Promise<P.LoopRunDismissResult> {
    const d = parseActorParams(P.LoopRunDismissParamsSchema, params, true);
    return (await this.#endBlockedRun(this.#project(d.project, scope), d.key, d.actor, d.actorKind))
      ? { dismissed: true }
      : { dismissed: false, reason: "not_blocked" };
  }

  async #timeline(
    p: ProjectApi,
    limit: number,
    before?: string,
  ): Promise<P.LoopTimelineListResult> {
    const db = p.store;
    const sep = before === undefined ? -1 : before.indexOf("|");
    const pb =
      before === undefined
        ? undefined
        : {
            ts: sep === -1 ? before : before.slice(0, sep),
            id: sep === -1 ? "" : before.slice(sep + 1),
          };
    const paged = db.timelinePage(limit, pb);
    const runsByKey = new Map(paged.runs.map((r) => [r.key, r]));
    const rKeys = [...runsByKey.keys()];
    const graphs = db.loadGraphs(rKeys);
    const candidateRev = rKeys.length
      ? activeReviews(db.noticesFor(rKeys, "review"), (rk) => runsByKey.get(rk))
      : [];
    const reviewStatus = await this.#reviewStatus(
      p,
      candidateRev.map((n) => n.runKey),
    );
    const revRows = candidateRev.filter((n) => reviewStatus.get(n.runKey) ?? true);
    const reviews = new Map(revRows.map((n) => [n.runKey, n]));
    const entries = [
      ...paged.runs.map((r) => buildRunTimelineEntry(r, graphs.get(r.key), reviews.get(r.key))),
      ...paged.plans.map(planTimelineEntry),
    ].sort((a, b) =>
      b.updatedAt !== a.updatedAt ? (b.updatedAt > a.updatedAt ? 1 : -1) : b.id > a.id ? 1 : -1,
    );
    const last = entries.at(-1);
    const nextBefore = paged.hasMore && last ? `${last.updatedAt}|${last.id}` : null;
    return {
      project: p.projectKey,
      entries,
      hasMore: paged.hasMore,
      nextBefore,
      knownSessionIds: db.knownSessionIds(),
    };
  }

  async #status(scope?: ProjectScope): Promise<P.LoopStatusResult> {
    const projects = await Promise.all(
      this.#projects(scope).map(async (p) => ({
        project: p.projectKey,
        workers: p.workers,
        working: (await p.store.unfinished())
          .filter((r) => r.phase !== "blocked" && r.phase !== "done")
          .map((r) => ({ key: r.key, kind: publicKind(r.kind), phase: r.phase })),
      })),
    );
    return { version: this.#api.version, restartedAt: this.#api.startedAt.toISOString(), projects };
  }
}

const parseNoticeId = (projectKey: string, raw: string): number | null => {
  const prefix = `${projectKey}:notice:`;
  if (!raw.startsWith(prefix)) return null;
  const tail = raw.slice(prefix.length);
  if (!/^[1-9]\d*$/.test(tail)) return null;
  const n = Number(tail);
  return Number.isSafeInteger(n) ? n : null;
};

const reasonOf = async (tr: ApiTracker, issue: T.Issue): Promise<string | null> => {
  try {
    const line = (await tr.listComments(issue))
      .at(-1)
      ?.body.split("\n")
      .map((l) => l.replace(/^[#>\s*-]+/, "").trim())
      .find(Boolean);
    return line === undefined ? null : line.slice(0, 140);
  } catch {
    return null;
  }
};

const planTimelineEntry = (
  p: S.PlanRound,
): Extract<P.LoopTimelineEntry, { entryKind: "plan" }> => ({
  entryKind: "plan",
  id: `plan:${p.id}`,
  planId: p.id,
  phase: p.phase,
  state: p.phase === "finished" || p.phase === "abandoned" ? "done" : "active",
  startedAt: p.startedAt,
  updatedAt: p.updatedAt,
  endedAt: p.endedAt,
  candidateCount: p.candidates.length,
  stoppedReason: p.stoppedReason,
  triageSessionId: p.triageSessionId,
  items: p.queue.map((i) => ({
    key: i.key,
    state: i.state,
    round: i.round,
    resultKind: i.output?.kind ?? null,
    splitCount: i.created.length,
    stoppedReason: i.stoppedReason,
    shapeSessionId: i.shapeSessionId,
    qaSessionId: i.qaSessionId,
  })),
});

const reasonSummary = (reason: unknown): string => {
  if (typeof reason !== "string") return "";
  const text = reason
    .replace(/file:\/\/[^\s"'`)\]>]*/gi, "[path]")
    .replace(/(^|[^\w.:/\\-])(?:~|[A-Za-z]:)?[\\/][^\s"'`)\]>,;]*/g, "$1[path]")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
};

const resolveTypeId = (p: ProjectApi, s: Setup, type: P.LoopTicketType): number | undefined => {
  const opts = p.eligibility ?? DEFAULT_ELIGIBILITY;
  const preferred =
    type === "Feature"
      ? opts.featureType
      : type === "Bug"
        ? opts.bugType
        : type === "Design"
          ? opts.designType
          : opts.researchType;
  for (const candidate of [preferred, type]) {
    if (!candidate) continue;
    const lo = candidate.toLowerCase();
    const hit = [...s.types].find(([, n]) => n.toLowerCase() === lo)?.[0];
    if (hit !== undefined) return hit;
  }
  return undefined;
};

const writeIssuePatch = async (
  tr: ApiTracker,
  issue: T.Issue,
  patch: { title?: string; description?: string; priority?: T.Priority | null },
): Promise<boolean> => {
  if (tr.updateIssue) {
    await tr.updateIssue(issue, patch);
    return true;
  }
  if (
    (patch.title !== undefined && !tr.setTitle) ||
    (patch.description !== undefined && !tr.setDescription) ||
    (patch.priority !== undefined && !tr.setPriority)
  )
    return false;
  if (patch.title !== undefined) await tr.setTitle?.(issue, patch.title);
  if (patch.description !== undefined) await tr.setDescription?.(issue, patch.description);
  if (patch.priority !== undefined) await tr.setPriority?.(issue, patch.priority);
  return true;
};

const counts = (method: string, result: unknown): string => {
  const r = rec(result);
  if (method === P.LOOP_TICKETS_ACT) {
    const res = list(r.results);
    const n = (s: string) => res.filter((x) => x.status === s).length;
    return `ok=${n("ok")} skipped=${n("skipped")} failed=${n("failed")}`;
  }
  if (method === P.LOOP_TICKETS_CREATE || method === P.LOOP_TICKETS_UPDATE)
    return r.status === "ok" ? `ok key=${r.key}` : `failed reason=${r.reason}`;
  if (method === P.LOOP_TICKET_AGENT_SET)
    return r.status === "ok"
      ? `ok key=${r.key} agent=${r.agent ?? "default"}`
      : `failed reason=${r.reason}`;
  if (method === P.LOOP_INTENTS_RETRY) return `retried=${r.retried}`;
  if (method === P.LOOP_OPERATOR_ACTIONS_LIST) return `actions=${list(r.actions).length}`;
  if (method === P.LOOP_NOTICES_LIST) return `notices=${list(r.notices).length}`;
  if (method === P.LOOP_NOTICES_DISMISS) return `dismissed=${r.dismissed}`;
  if (method === P.LOOP_API_RUNS_LIST) return `runs=${list(r.runs).length}`;
  if (method === P.LOOP_TIMELINE_LIST)
    return `entries=${list(r.entries).length} hasMore=${r.hasMore === true}`;
  if (method === P.LOOP_GRAPH_VALIDATE)
    return r.ok === true
      ? `ok nodes=${list(r.nodes).length}`
      : `invalid reasons=${list(r.reasons).length}`;
  if (method === P.LOOP_BOARD_GET)
    return `cards=${list(r.columns).reduce((n, c) => n + list(c.cards).length, 0)} stale=${r.stale === true}`;
  return "ok";
};
