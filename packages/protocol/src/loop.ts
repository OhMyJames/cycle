import { z } from "zod";
import { SessionOriginRoleSchema } from "./meta.ts";
import { fields, zEnum } from "./shape.ts";

const [obj, arr, lit] = [z.object, z.array, z.literal];
const [S, B, N0, N1] = [z.string(), z.boolean(), z.number().int().min(0), z.number().int().min(1)];
const [S1, SN] = [S.min(1), S.nullable()];
const S1N = S1.nullable();
const DevRes = zEnum("dev research");
const PassFail = zEnum("pass fail").nullable().optional();

export const LOOP_PROJECTS_LIST = "projects/list";
export const LOOP_RUNS_LIST = "runs/list";
export const LOOP_EVENTS_LIST = "events/list";
export const LOOP_API_PROJECTS_LIST = "loop/projects/list";
export const LOOP_BOARD_GET = "loop/board/get";
export const LOOP_API_RUNS_LIST = "loop/runs/list";
export const LOOP_RUN_GET = "loop/run/get";
export const LOOP_NOTICES_LIST = "loop/notices/list";
export const LOOP_NOTICES_DISMISS = "loop/notices/dismiss";
export const LOOP_TICKET_GET = "loop/ticket/get";
export const LOOP_TICKETS_ACT = "loop/tickets/act";
export const LOOP_TICKETS_CREATE = "loop/tickets/create";
export const LOOP_TICKETS_UPDATE = "loop/tickets/update";
export const LOOP_TICKET_AGENT_SET = "loop/ticket/agent/set";
export const LOOP_INTENTS_RETRY = "loop/intents/retry";
export const LOOP_STATUS = "loop/status";
export const LOOP_GRAPH_ACT = "loop/graph/act";
export const LOOP_GRAPH_VALIDATE = "loop/graph/validate";
export const LOOP_RUN_CANCEL = "loop/run/cancel";
export const LOOP_RUN_DISMISS = "loop/run/dismiss";
export const LOOP_TIMELINE_LIST = "loop/timeline/list";
export const LOOP_STATS_GET = "loop/stats/get";
export const LOOP_OPERATOR_ACTIONS_LIST = "loop/operator/actions/list";
export const LOOP_OPERATOR_ACTIONS_UNDO = "loop/operator/actions/undo";
export const LOOP_TICKET_DOCUMENTS_LIST = "loop/ticket/documents/list";
export const LOOP_TICKET_DOCUMENTS_ATTACH = "loop/ticket/documents/attach";
export const LOOP_TICKET_DOCUMENTS_DETACH = "loop/ticket/documents/detach";
export const LOOP_DOCUMENT_TICKETS_LIST = "loop/document/tickets/list";
export const LOOP_TICKET_DOCUMENTS_CREATE = "loop/ticket/documents/create";
export const LOOP_SESSION_GET = "loop/session/get";
export const LOOP_SESSION_PERMISSION_ANSWER = "loop/session/permission/answer";

export const LoopForgeSchema = zEnum("github gitlab");
export type LoopForge = z.infer<typeof LoopForgeSchema>;
export const LoopProjectSchema = obj({
  ...fields("name projectKey", S1),
  repo: obj({ displayName: S1, forge: LoopForgeSchema }),
});
export type LoopProject = z.infer<typeof LoopProjectSchema>;
export const LoopProjectsListResultSchema = obj({ projects: arr(LoopProjectSchema) });
export type LoopProjectsListResult = z.infer<typeof LoopProjectsListResultSchema>;

export const LoopRunStateSchema = zEnum("active blocked done");
export type LoopRunState = z.infer<typeof LoopRunStateSchema>;
export const LoopRunSchema = obj({
  key: S1,
  kind: DevRes,
  state: LoopRunStateSchema,
  ...fields("startedAt updatedAt", S1),
});
export type LoopRun = z.infer<typeof LoopRunSchema>;
export const LoopProjectRunsSchema = obj({ projectKey: S1, runs: arr(LoopRunSchema) });
export type LoopProjectRuns = z.infer<typeof LoopProjectRunsSchema>;
export const LoopRunsListResultSchema = obj({ projects: arr(LoopProjectRunsSchema) });
export type LoopRunsListResult = z.infer<typeof LoopRunsListResultSchema>;

export const LoopEventSchema = obj({ seq: N1, ...fields("ts run kind", S1) });
export type LoopEvent = z.infer<typeof LoopEventSchema>;
export const LoopEventsListParamsSchema = obj({
  projectKey: S1,
  afterSeq: N0.default(0),
  limit: N1.max(1000).default(500),
});
export type LoopEventsListParams = z.input<typeof LoopEventsListParamsSchema>;
export const LoopEventsListResultSchema = obj({
  projectKey: S1,
  events: arr(LoopEventSchema),
  lastSeq: N0,
  hasMore: B,
});
export type LoopEventsListResult = z.infer<typeof LoopEventsListResultSchema>;

export const LoopSessionKindSchema = zEnum(
  "dev qa review research research_qa triage shape shape_qa",
);
export type LoopSessionKind = z.infer<typeof LoopSessionKindSchema>;
export const LoopSessionRefSchema = obj({ kind: LoopSessionKindSchema, id: S1 });
export type LoopSessionRef = z.infer<typeof LoopSessionRefSchema>;
export const LoopProjectParamsSchema = obj({ project: S1 });
export type LoopProjectParams = z.infer<typeof LoopProjectParamsSchema>;
export const LoopActorKindSchema = zEnum("desktop operator");
export type LoopActorKind = z.infer<typeof LoopActorKindSchema>;

export const LoopGraphSourceSchema = zEnum("single plan_doc auto_plan auto_planner edited");
export const LoopGraphNodeStatusSchema = zEnum("pending running passed failed blocked skipped");
export type LoopGraphNodeStatus = z.infer<typeof LoopGraphNodeStatusSchema>;
export const LoopGraphSummarySchema = obj({
  source: LoopGraphSourceSchema,
  ...fields("total passed failed blocked running", N0),
  ...fields("currentNodeId currentNodeTitle", SN),
});
export type LoopGraphSummary = z.infer<typeof LoopGraphSummarySchema>;

export const LoopGraphNodeRoleSchema = zEnum("dev qa research design");
export type LoopGraphNodeRole = z.infer<typeof LoopGraphNodeRoleSchema>;
export const LoopGraphArtifactKindSchema = zEnum("commit report document pr");
export type LoopGraphArtifactKind = z.infer<typeof LoopGraphArtifactKindSchema>;
export const LoopGraphArtifactSchema = obj({
  kind: LoopGraphArtifactKindSchema,
  label: S1,
  ref: S1.optional(),
});
export type LoopGraphArtifact = z.infer<typeof LoopGraphArtifactSchema>;
export const LoopGraphInputSchema = obj({
  ...fields("fromNodeId label", S1),
  kind: LoopGraphArtifactKindSchema,
});
export type LoopGraphInput = z.infer<typeof LoopGraphInputSchema>;

export const LoopGraphNodeSchema = obj({
  ...fields("id title goal", S1),
  ...fields("position rounds", N0),
  origin: zEnum("planned fix"),
  role: LoopGraphNodeRoleSchema.optional(),
  ...fields("dependsOn verify", arr(S1)),
  filesHint: arr(S),
  status: LoopGraphNodeStatusSchema,
  ...fields("sessionId commitSha lastError summary startedAt finishedAt", SN),
  verdict: PassFail,
  report: SN.optional(),
  inputs: arr(LoopGraphInputSchema).optional(),
  artifacts: arr(LoopGraphArtifactSchema).optional(),
  verdictRef: S1N.optional(),
});
export type LoopGraphNode = z.infer<typeof LoopGraphNodeSchema>;

export const LoopGraphSchema = obj({
  ...fields("runKey createdAt updatedAt", S1),
  source: LoopGraphSourceSchema,
  revision: N1,
  currentNodeId: SN,
  nodes: arr(LoopGraphNodeSchema).min(1),
});
export type LoopGraph = z.infer<typeof LoopGraphSchema>;

export const LoopGraphActionSchema = zEnum("retry_node skip_node edit_node");
export type LoopGraphAction = z.infer<typeof LoopGraphActionSchema>;
export const LoopGraphActParamsSchema = obj({
  ...fields("project key nodeId", S1),
  action: LoopGraphActionSchema,
  title: S.trim().min(1).max(200).optional(),
  goal: S.trim().min(1).max(4000).optional(),
  verify: arr(S.trim().min(1).max(500)).min(1).max(20).optional(),
  actor: S1.max(100),
  actorKind: LoopActorKindSchema,
  roles: arr(S).optional(),
}).refine((p) => (p.action === "edit_node") === ((p.title ?? p.goal ?? p.verify) !== undefined));
export type LoopGraphActParams = z.infer<typeof LoopGraphActParamsSchema>;
export const LoopGraphActResultSchema = obj({
  ...fields("key nodeId phase", S1),
  action: LoopGraphActionSchema,
  graph: LoopGraphSchema,
});
export type LoopGraphActResult = z.infer<typeof LoopGraphActResultSchema>;

export const LoopGraphNodeSpecSchema = obj({
  ...fields("id title goal", S.trim().min(1)),
  dependsOn: arr(S.trim().min(1)).default([]),
  filesHint: arr(S.trim().min(1)).default([]),
  role: LoopGraphNodeRoleSchema.optional(),
  verify: arr(S.trim().min(1)).default([]),
});
export type LoopGraphNodeSpec = z.infer<typeof LoopGraphNodeSpecSchema>;
export const LoopGraphValidateParamsSchema = obj({
  project: S1,
  json: S.optional(),
  nodes: arr(z.unknown()).optional(),
}).refine((p) => (p.json === undefined) !== (p.nodes === undefined));
export type LoopGraphValidateParams = z.infer<typeof LoopGraphValidateParamsSchema>;
export const LoopGraphValidateResultSchema = z.discriminatedUnion("ok", [
  obj({ ok: lit(true), nodes: arr(LoopGraphNodeSpecSchema).min(1) }),
  obj({ ok: lit(false), reasons: arr(S1).min(1) }),
]);
export type LoopGraphValidateResult = z.infer<typeof LoopGraphValidateResultSchema>;

export const LoopTicketActionSchema = zEnum("approve return to_backlog to_todo");
export type LoopTicketAction = z.infer<typeof LoopTicketActionSchema>;
export const LoopTicketChatSchema = zEnum("new watch none");
export type LoopTicketChat = z.infer<typeof LoopTicketChatSchema>;
export const LoopColumnRoleSchema = zEnum("progress review blocked");
export type LoopColumnRole = z.infer<typeof LoopColumnRoleSchema>;
export const LoopEligibilityReasonCodeSchema = zEnum(
  "unsupported_type has_subtasks blocked_by_issue missing_description missing_sections missing_criteria too_many_criteria invalid_verify conclusion_written full_flow_docs unknown",
);
export type LoopEligibilityReasonCode = z.infer<typeof LoopEligibilityReasonCodeSchema>;
export const LoopCardEligibilitySchema = obj({
  ok: B,
  codes: arr(LoopEligibilityReasonCodeSchema),
  summary: S.max(140).nullable(),
});
export type LoopCardEligibility = z.infer<typeof LoopCardEligibilitySchema>;

export const LoopAgentOptionSchema = obj({
  id: S1,
  name: S1,
});
export type LoopAgentOption = z.infer<typeof LoopAgentOptionSchema>;

export const LoopApproveReadinessReasonSchema = zEnum("missing_priority missing_criteria");
export type LoopApproveReadinessReason = z.infer<typeof LoopApproveReadinessReasonSchema>;
export const LoopApproveReadinessSchema = obj({
  ok: B,
  missing: arr(LoopApproveReadinessReasonSchema),
});
export type LoopApproveReadiness = z.infer<typeof LoopApproveReadinessSchema>;

export const LoopDocumentRecordSchema = obj({
  ...fields("id projectKey path createdBy createdAt", S1),
  latestVersion: N1,
});
export type LoopDocumentRecord = z.infer<typeof LoopDocumentRecordSchema>;
export const LoopTicketDocumentSchema = LoopDocumentRecordSchema.extend({
  ...fields("linkedBy linkedAt", S1),
  pinnedVersion: N1.nullable().optional(),
  updatedAfterPin: B.optional(),
});
export type LoopTicketDocument = z.infer<typeof LoopTicketDocumentSchema>;

export const LoopCardSchema = obj({
  key: S1,
  title: S,
  ...fields("type priority pendingReason", SN),
  labels: arr(S),
  parent: obj({ key: S1, title: S }).nullable().optional(),
  phase: obj(fields("name since", S1)).nullable(),
  graph: LoopGraphSummarySchema.optional(),
  actions: arr(LoopTicketActionSchema).optional(),
  chat: LoopTicketChatSchema.optional(),
  statusSince: S1N.optional(),
  eligibility: LoopCardEligibilitySchema.optional(),
  agent: S1N.optional(),
  documents: arr(LoopTicketDocumentSchema).optional(),
  criteriaCount: N0.optional(),
  readiness: LoopApproveReadinessSchema.optional(),
  docUpdatedAfterPin: B.optional(),
});
export type LoopCard = z.infer<typeof LoopCardSchema>;

export const LoopColumnSchema = obj({
  id: z.number().int(),
  name: S,
  stateType: zEnum("backlog unstarted started completed canceled"),
  role: LoopColumnRoleSchema.nullable().optional(),
  cards: arr(LoopCardSchema),
});
export type LoopColumn = z.infer<typeof LoopColumnSchema>;
export const LoopBoardSchema = obj({
  ...fields("project readAt", S1),
  columns: arr(LoopColumnSchema),
  stale: B,
});
export type LoopBoard = z.infer<typeof LoopBoardSchema>;

export const LoopRunFilterSchema = obj({ state: LoopRunStateSchema.optional() });
export const LoopApiRunsListParamsSchema = obj({
  project: S1,
  filter: LoopRunFilterSchema.optional(),
});
export type LoopApiRunsListParams = z.infer<typeof LoopApiRunsListParamsSchema>;
export const LoopRunSummarySchema = LoopRunSchema.extend({ title: S, phase: S1, round: N0 });
export type LoopRunSummary = z.infer<typeof LoopRunSummarySchema>;
export const LoopApiRunsListResultSchema = obj({ project: S1, runs: arr(LoopRunSummarySchema) });
export type LoopApiRunsListResult = z.infer<typeof LoopApiRunsListResultSchema>;

const ProjKeyRoles = obj({ ...fields("project key", S1), roles: arr(S).optional() });
export const LoopRunGetParamsSchema = ProjKeyRoles;
export type LoopRunGetParams = z.infer<typeof LoopRunGetParamsSchema>;
export const LoopRunDetailSchema = LoopRunSummarySchema.extend({
  ...fields("blockedReason prUrl", SN),
  sessions: arr(LoopSessionRefSchema),
  events: arr(obj(fields("ts kind", S1))).max(50),
  heartbeat: obj({ at: S1, detail: SN }).nullable(),
  graph: LoopGraphSchema.optional(),
});
export type LoopRunDetail = z.infer<typeof LoopRunDetailSchema>;

export const LoopNoticeKindSchema = zEnum(
  "permission blocked review stuck intent_stuck supervisor operator",
);
export type LoopNoticeKind = z.infer<typeof LoopNoticeKindSchema>;
export const LoopNoticeSchema = obj({
  ...fields("id project at", S1),
  kind: LoopNoticeKindSchema,
  key: S1N,
  session: LoopSessionRefSchema.nullable(),
  text: S,
});
export type LoopNotice = z.infer<typeof LoopNoticeSchema>;
export const LoopNoticesListParamsSchema = obj({ project: S1.optional() });
export const LoopNoticesListResultSchema = obj({ notices: arr(LoopNoticeSchema) });
export type LoopNoticesListResult = z.infer<typeof LoopNoticesListResultSchema>;
export const LoopNoticesDismissParamsSchema = obj({
  project: S1,
  ids: arr(S1).min(1).max(200).optional(),
  kind: lit("operator").optional(),
  actor: S1.max(100),
  actorKind: LoopActorKindSchema,
}).refine((p) => (p.ids === undefined) !== (p.kind === undefined));
export type LoopNoticesDismissParams = z.infer<typeof LoopNoticesDismissParamsSchema>;
export const LoopNoticesDismissResultSchema = obj({ dismissed: N0 });
export type LoopNoticesDismissResult = z.infer<typeof LoopNoticesDismissResultSchema>;

export const LoopTicketsActParamsSchema = obj({
  project: S1,
  verb: LoopTicketActionSchema,
  keys: arr(S1).min(1).max(50),
  reason: S.max(2000).optional(),
  confirmed: B,
  actor: S1.max(100),
  actorKind: LoopActorKindSchema,
});
export type LoopTicketsActParams = z.infer<typeof LoopTicketsActParamsSchema>;
export const LoopSkipReasonSchema = zEnum("not_found not_in_backlog not_pending not_allowed");
export const LoopFailReasonSchema = zEnum(
  "offline forbidden conflict label_missing refused missing_priority missing_criteria pin_failed",
);
export const LoopTicketResultSchema = z.discriminatedUnion("status", [
  obj({ key: S, status: lit("ok") }),
  obj({ key: S, status: lit("skipped"), reason: LoopSkipReasonSchema }),
  obj({
    key: S,
    status: lit("failed"),
    reason: LoopFailReasonSchema,
    missing: arr(LoopApproveReadinessReasonSchema).optional(),
    message: S.max(500).optional(),
  }),
]);
export type LoopTicketResult = z.infer<typeof LoopTicketResultSchema>;
export const LoopTicketsActResultSchema = obj({ results: arr(LoopTicketResultSchema) });
export type LoopTicketsActResult = z.infer<typeof LoopTicketsActResultSchema>;

export const LoopTicketTypeSchema = zEnum("Feature Bug Design Research");
export type LoopTicketType = z.infer<typeof LoopTicketTypeSchema>;
export const LoopTicketPrioritySchema = zEnum("urgent high medium low");
export type LoopTicketPriority = z.infer<typeof LoopTicketPrioritySchema>;
export const LoopTicketWriteFailReasonSchema = zEnum(
  "offline forbidden conflict refused not_found not_allowed",
);
export type LoopTicketWriteFailReason = z.infer<typeof LoopTicketWriteFailReasonSchema>;

export const LoopTicketsCreateParamsSchema = obj({
  project: S1,
  title: S.trim().min(1).max(300),
  body: S.default(""),
  type: LoopTicketTypeSchema.default("Feature"),
  priority: LoopTicketPrioritySchema.nullable().optional(),
  idempotencyKey: S1.max(128).optional(),
  actor: S1.max(100),
  actorKind: LoopActorKindSchema,
});
export type LoopTicketsCreateParams = z.input<typeof LoopTicketsCreateParamsSchema>;
export const LoopTicketsCreateResultSchema = z.discriminatedUnion("status", [
  obj({ status: lit("ok"), key: S1 }),
  obj({ status: lit("failed"), reason: LoopTicketWriteFailReasonSchema }),
]);
export type LoopTicketsCreateResult = z.infer<typeof LoopTicketsCreateResultSchema>;

export const LoopTicketsUpdateParamsSchema = obj({
  project: S1,
  key: S1,
  title: S.trim().min(1).max(300).optional(),
  body: S.optional(),
  priority: LoopTicketPrioritySchema.nullable().optional(),
  expectedUpdatedAt: S1N,
  actor: S1.max(100),
  actorKind: LoopActorKindSchema,
}).refine((p) => p.title !== undefined || p.body !== undefined || p.priority !== undefined);
export type LoopTicketsUpdateParams = z.infer<typeof LoopTicketsUpdateParamsSchema>;
export const LoopTicketsUpdateResultSchema = z.discriminatedUnion("status", [
  obj({ status: lit("ok"), key: S1, updatedAt: S1N.optional() }),
  obj({ status: lit("failed"), reason: LoopTicketWriteFailReasonSchema }),
]);
export type LoopTicketsUpdateResult = z.infer<typeof LoopTicketsUpdateResultSchema>;

export const LoopTicketChangeFieldSchema = zEnum("title body priority type");
export type LoopTicketChangeField = z.infer<typeof LoopTicketChangeFieldSchema>;
export const LoopTicketChangeRecordSchema = obj({
  kind: zEnum("created updated"),
  ...fields("project key", S1),
  title: S,
  previousTitle: S.optional(),
  changedFields: arr(LoopTicketChangeFieldSchema),
  type: LoopTicketTypeSchema.optional(),
  priority: LoopTicketPrioritySchema.nullable().optional(),
  previousPriority: LoopTicketPrioritySchema.nullable().optional(),
  updatedAt: S1N.optional(),
});
export type LoopTicketChangeRecord = z.infer<typeof LoopTicketChangeRecordSchema>;

export const LoopTicketAgentFailReasonSchema = zEnum(
  "offline forbidden conflict refused not_found not_allowed agent_unavailable",
);
export type LoopTicketAgentFailReason = z.infer<typeof LoopTicketAgentFailReasonSchema>;

export const LoopTicketAgentSetParamsSchema = obj({
  project: S1,
  key: S1,
  agent: S.trim().min(1).max(100).nullable(),
  actor: S1.max(100),
  actorKind: LoopActorKindSchema,
});
export type LoopTicketAgentSetParams = z.infer<typeof LoopTicketAgentSetParamsSchema>;

export const LoopTicketAgentSetResultSchema = z.discriminatedUnion("status", [
  obj({ status: lit("ok"), key: S1, agent: S1N }),
  obj({
    status: lit("failed"),
    reason: LoopTicketAgentFailReasonSchema,
    message: S.max(300).optional(),
  }),
]);
export type LoopTicketAgentSetResult = z.infer<typeof LoopTicketAgentSetResultSchema>;

export const LoopIntentsRetryParamsSchema = obj({
  project: S1,
  id: N1.optional(),
  key: S1.optional(),
  actor: S1.max(100),
  actorKind: LoopActorKindSchema,
}).refine((p) => (p.id === undefined) !== (p.key === undefined));
export type LoopIntentsRetryParams = z.infer<typeof LoopIntentsRetryParamsSchema>;
export const LoopIntentsRetryResultSchema = obj({ retried: N0 });
export type LoopIntentsRetryResult = z.infer<typeof LoopIntentsRetryResultSchema>;

export const LoopTicketGetParamsSchema = ProjKeyRoles;
export type LoopTicketGetParams = z.infer<typeof LoopTicketGetParamsSchema>;
export const LoopTicketAttentionSchema = z.discriminatedUnion("kind", [
  obj({ kind: lit("blocked"), text: S, session: LoopSessionRefSchema.nullable() }),
  obj({ kind: lit("review"), text: S, prUrl: SN }),
]);
export type LoopTicketAttention = z.infer<typeof LoopTicketAttentionSchema>;
export const LoopLegacyDocumentSchema = obj({
  id: N1,
  title: S,
  version: N0,
  locked: B,
  archived: B,
});
export type LoopLegacyDocument = z.infer<typeof LoopLegacyDocumentSchema>;
export const LoopTicketDocumentPinSchema = obj({
  ...fields("projectKey ticketKey documentId path pinnedBy pinnedAt", S1),
  ...fields("pinnedVersion latestVersion", N1),
  updatedAfterPin: B,
});
export type LoopTicketDocumentPin = z.infer<typeof LoopTicketDocumentPinSchema>;
export const LoopTicketDetailSchema = obj({
  identifier: S1,
  ...fields("title column body", S),
  priority: SN,
  actions: arr(LoopTicketActionSchema),
  chat: LoopTicketChatSchema,
  attention: LoopTicketAttentionSchema.optional(),
  ...fields("acceptance links", arr(S)),
  graph: LoopGraphSchema.optional(),
  updatedAt: S1N.optional(),
  legacyDocuments: arr(LoopLegacyDocumentSchema).optional(),
  agent: S1N.optional(),
  availableAgents: arr(LoopAgentOptionSchema).optional(),
  documents: arr(LoopTicketDocumentSchema).optional(),
  documentPins: arr(LoopTicketDocumentPinSchema).optional(),
  docUpdatedAfterPin: B.optional(),
  readiness: LoopApproveReadinessSchema.optional(),
});
export type LoopTicketDetail = z.infer<typeof LoopTicketDetailSchema>;

const SupBase = {
  ...fields("project key", S1),
  actor: S1.max(100),
  actorKind: zEnum("desktop operator supervisor"),
};
const NotBlocked = zEnum("not_blocked").optional();
export const LoopRunCancelExpectSchema = zEnum("active blocked");
export type LoopRunCancelExpect = z.infer<typeof LoopRunCancelExpectSchema>;
export const LoopRunCancelParamsSchema = obj({
  ...SupBase,
  expect: LoopRunCancelExpectSchema.optional(),
});
export type LoopRunCancelParams = z.infer<typeof LoopRunCancelParamsSchema>;
export const LoopRunCancelResultSchema = obj({
  cancelled: B,
  fromPhase: LoopRunCancelExpectSchema.optional(),
  reason: NotBlocked,
});
export type LoopRunCancelResult = z.infer<typeof LoopRunCancelResultSchema>;
export const LoopRunDismissParamsSchema = obj(SupBase);
export type LoopRunDismissParams = z.infer<typeof LoopRunDismissParamsSchema>;
export const LoopRunDismissResultSchema = obj({ dismissed: B, reason: NotBlocked });
export type LoopRunDismissResult = z.infer<typeof LoopRunDismissResultSchema>;

export const LoopStatusResultSchema = obj({
  ...fields("version restartedAt", S1),
  projects: arr(
    obj({
      project: S1,
      workers: N0,
      working: arr(obj({ ...fields("key phase", S1), kind: DevRes })),
    }),
  ),
});
export type LoopStatusResult = z.infer<typeof LoopStatusResultSchema>;

export const LoopTimelineListParamsSchema = obj({
  project: S1,
  limit: N1.max(100).default(30),
  before: S1.optional(),
});
export type LoopTimelineListParams = z.input<typeof LoopTimelineListParamsSchema>;
export const LoopTimelineStepStatusSchema = LoopGraphNodeStatusSchema;
export type LoopTimelineStepStatus = LoopGraphNodeStatus;
export const LoopTimelineStepSchema = obj({
  ...fields("id label", S1),
  role: SessionOriginRoleSchema,
  status: LoopTimelineStepStatusSchema,
  ...fields("sessionId startedAt finishedAt", S1N),
  ...fields("summary error", SN),
  dependsOn: arr(S1).default([]),
  nodeRole: LoopGraphNodeRoleSchema.optional(),
  verdict: PassFail,
  verdictRef: S1N.optional(),
  artifacts: arr(LoopGraphArtifactSchema).optional(),
});
export type LoopTimelineStep = z.infer<typeof LoopTimelineStepSchema>;

export const LoopTimelineRunEntrySchema = LoopRunSummarySchema.extend({
  entryKind: lit("run"),
  id: S1,
  ...fields("prUrl blockedReason", SN),
  awaitingReview: B.optional(),
  reviewReason: SN.optional(),
  graph: LoopGraphSummarySchema.nullable(),
  steps: arr(LoopTimelineStepSchema),
});
export type LoopTimelineRunEntry = z.infer<typeof LoopTimelineRunEntrySchema>;

export const LoopTimelinePlanItemSchema = obj({
  key: S1,
  state: zEnum("waiting shape shape_qa writing done stopped asked abandoned"),
  ...fields("round splitCount", N0),
  resultKind: zEnum("rewrite split").nullable(),
  stoppedReason: SN,
  ...fields("shapeSessionId qaSessionId", S1N),
});
export type LoopTimelinePlanItem = z.infer<typeof LoopTimelinePlanItemSchema>;

export const LoopTimelinePlanEntrySchema = obj({
  entryKind: lit("plan"),
  ...fields("id planId startedAt updatedAt", S1),
  phase: zEnum("triage shaping finished abandoned"),
  state: zEnum("active done"),
  ...fields("endedAt triageSessionId", S1N),
  candidateCount: N0,
  stoppedReason: SN,
  items: arr(LoopTimelinePlanItemSchema),
});
export type LoopTimelinePlanEntry = z.infer<typeof LoopTimelinePlanEntrySchema>;

export const LoopTimelineEntrySchema = z.discriminatedUnion("entryKind", [
  LoopTimelineRunEntrySchema,
  LoopTimelinePlanEntrySchema,
]);
export type LoopTimelineEntry = z.infer<typeof LoopTimelineEntrySchema>;
export const LoopTimelineListResultSchema = obj({
  project: S1,
  entries: arr(LoopTimelineEntrySchema),
  hasMore: B,
  nextBefore: S1N,
  knownSessionIds: arr(S1),
});
export type LoopTimelineListResult = z.infer<typeof LoopTimelineListResultSchema>;

export const LoopStatsGetParamsSchema = LoopProjectParamsSchema;
export type LoopStatsGetParams = z.infer<typeof LoopStatsGetParamsSchema>;
export const LoopReworkStageSchema = zEnum("verify qa ci review other");
export type LoopReworkStage = z.infer<typeof LoopReworkStageSchema>;
const Rate = z.number().min(0).max(1);
export const LoopStatsGetResultSchema = obj({
  project: S1,
  ...fields("runs delivered autoMerged", N0),
  ...fields("autonomousCompletionRate interventionRate reworkRate firstPassRate", Rate),
  durationMs: obj(fields("median p90", z.number().min(0).nullable())),
  reworkByStage: obj(fields("verify qa ci review other", obj(fields("events runs", N0)))),
});
export type LoopStatsGetResult = z.infer<typeof LoopStatsGetResultSchema>;

export const LoopOperatorVerbSchema = zEnum(
  "cancel_turn restart_run note_dev edit_criteria resolve_conflict",
);
export type LoopOperatorVerb = z.infer<typeof LoopOperatorVerbSchema>;
export const LoopOperatorActionsListParamsSchema = obj({
  project: S1,
  limit: N1.max(100).default(30),
});
export type LoopOperatorActionsListParams = z.input<typeof LoopOperatorActionsListParamsSchema>;
export const LoopOperatorActionSchema = obj({
  id: N1,
  ...fields("identifier at", S1),
  verb: LoopOperatorVerbSchema,
  summary: S,
  reversible: B,
  undoneAt: SN,
});
export type LoopOperatorAction = z.infer<typeof LoopOperatorActionSchema>;
export const LoopOperatorActionsListResultSchema = obj({
  project: S1,
  actions: arr(LoopOperatorActionSchema),
});
export type LoopOperatorActionsListResult = z.infer<typeof LoopOperatorActionsListResultSchema>;

export const LoopOperatorActionsUndoParamsSchema = obj({
  project: S1,
  actionId: N1,
  confirmed: lit(true),
  actor: S1.max(100).optional(),
});
export type LoopOperatorActionsUndoParams = z.infer<typeof LoopOperatorActionsUndoParamsSchema>;
export const LoopOperatorActionsUndoResultSchema = obj({
  project: S1,
  ...fields("actionId undoActionId", N1),
});
export type LoopOperatorActionsUndoResult = z.infer<typeof LoopOperatorActionsUndoResultSchema>;

const DocIdTrimmed = S.trim().min(1).max(255);
export const LoopDocumentVersionRecordSchema = obj({
  ...fields("documentId sha256 contentType createdBy createdAt via", S1),
  version: N1,
  size: N0,
  sessionId: S1N,
});
export type LoopDocumentVersionRecord = z.infer<typeof LoopDocumentVersionRecordSchema>;
export const LoopDocumentTicketLinkSchema = obj(
  fields("projectKey ticketKey documentId createdBy createdAt", S1),
);
export type LoopDocumentTicketLink = z.infer<typeof LoopDocumentTicketLinkSchema>;
export const LoopTicketDocumentPinInputSchema = obj({
  documentId: DocIdTrimmed,
  version: N1,
});
export type LoopTicketDocumentPinInput = z.infer<typeof LoopTicketDocumentPinInputSchema>;
export const LoopTicketDocumentPinsListResultSchema = obj({
  pins: arr(LoopTicketDocumentPinSchema),
});
export type LoopTicketDocumentPinsListResult = z.infer<
  typeof LoopTicketDocumentPinsListResultSchema
>;
export const LoopTicketDocumentPinsReleaseResultSchema = obj({
  released: N0,
});
export type LoopTicketDocumentPinsReleaseResult = z.infer<
  typeof LoopTicketDocumentPinsReleaseResultSchema
>;
export const LoopTicketDocumentContentResultSchema = obj({
  pin: LoopTicketDocumentPinSchema,
  document: LoopDocumentRecordSchema,
  version: LoopDocumentVersionRecordSchema,
  encoding: zEnum("utf8 base64"),
  content: S,
});
export type LoopTicketDocumentContentResult = z.infer<typeof LoopTicketDocumentContentResultSchema>;

export const LoopTicketDocumentsListParamsSchema = obj(fields("project key", S1));
export type LoopTicketDocumentsListParams = z.infer<typeof LoopTicketDocumentsListParamsSchema>;
export const LoopTicketDocumentsListResultSchema = obj({
  documents: arr(LoopTicketDocumentSchema),
});
export type LoopTicketDocumentsListResult = z.infer<typeof LoopTicketDocumentsListResultSchema>;

export const LoopTicketDocumentsAttachParamsSchema = obj({
  ...fields("project key", S1),
  documentId: DocIdTrimmed,
});
export type LoopTicketDocumentsAttachParams = z.infer<typeof LoopTicketDocumentsAttachParamsSchema>;
export const LoopTicketDocumentsAttachResultSchema = obj({
  link: LoopDocumentTicketLinkSchema,
  document: LoopDocumentRecordSchema,
});
export type LoopTicketDocumentsAttachResult = z.infer<typeof LoopTicketDocumentsAttachResultSchema>;

export const LoopTicketDocumentsDetachParamsSchema = obj({
  ...fields("project key", S1),
  documentId: DocIdTrimmed,
});
export type LoopTicketDocumentsDetachParams = z.infer<typeof LoopTicketDocumentsDetachParamsSchema>;
export const LoopTicketDocumentsDetachResultSchema = obj({ detached: B });
export type LoopTicketDocumentsDetachResult = z.infer<typeof LoopTicketDocumentsDetachResultSchema>;

export const LoopDocumentTicketsListParamsSchema = obj({
  project: S1,
  documentId: DocIdTrimmed,
});
export type LoopDocumentTicketsListParams = z.infer<typeof LoopDocumentTicketsListParamsSchema>;
export const LoopDocumentTicketsListResultSchema = obj({
  tickets: arr(LoopDocumentTicketLinkSchema),
});
export type LoopDocumentTicketsListResult = z.infer<typeof LoopDocumentTicketsListResultSchema>;

export const LoopTicketDocumentsCreateParamsSchema = obj({
  ...fields("project key", S1),
  path: S.trim().min(1).max(1024),
  content: S,
  encoding: zEnum("utf8 base64").optional(),
  contentType: S1.max(255).optional(),
});
export type LoopTicketDocumentsCreateParams = z.infer<typeof LoopTicketDocumentsCreateParamsSchema>;
export const LoopTicketDocumentsCreateResultSchema = obj({
  document: LoopDocumentRecordSchema,
  version: LoopDocumentVersionRecordSchema,
  link: LoopDocumentTicketLinkSchema,
});
export type LoopTicketDocumentsCreateResult = z.infer<typeof LoopTicketDocumentsCreateResultSchema>;

export const LoopTicketDocumentErrorSchema = obj({
  error: S1,
  message: S.optional(),
});
export type LoopTicketDocumentError = z.infer<typeof LoopTicketDocumentErrorSchema>;

export const LoopSessionStateSchema = zEnum("active waiting idle ended");
export type LoopSessionState = z.infer<typeof LoopSessionStateSchema>;

export const LoopSessionEntryKindSchema = zEnum("user assistant thought tool notice");
export type LoopSessionEntryKind = z.infer<typeof LoopSessionEntryKindSchema>;

export const LoopSessionEntrySchema = obj({
  seq: N0,
  kind: LoopSessionEntryKindSchema,
  text: S,
  title: S.optional(),
  toolKind: S.optional(),
  status: S.optional(),
  at: S1.optional(),
});
export type LoopSessionEntry = z.infer<typeof LoopSessionEntrySchema>;

export const LoopPendingPermissionSchema = obj({
  requestId: S1,
  title: S,
  tool: S1,
  command: S.optional(),
  role: S.optional(),
});
export type LoopPendingPermission = z.infer<typeof LoopPendingPermissionSchema>;

export const LoopSessionGetParamsSchema = obj({
  project: S1,
  sessionId: S1,
  limit: N1.max(200).default(100),
});
export type LoopSessionGetParams = z.input<typeof LoopSessionGetParamsSchema>;

export const LoopSessionReadFailReasonSchema = zEnum(
  "executor_offline session_not_found forbidden",
);
export type LoopSessionReadFailReason = z.infer<typeof LoopSessionReadFailReasonSchema>;

export const LoopSessionGetResultSchema = z.discriminatedUnion("status", [
  obj({
    status: lit("ok"),
    sessionId: S1,
    state: LoopSessionStateSchema,
    entries: arr(LoopSessionEntrySchema),
    truncated: B,
    pendingPermissions: arr(LoopPendingPermissionSchema),
  }),
  obj({
    status: lit("failed"),
    reason: LoopSessionReadFailReasonSchema,
    message: S.max(500).optional(),
  }),
]);
export type LoopSessionGetResult = z.infer<typeof LoopSessionGetResultSchema>;

export const LoopPermissionDecisionSchema = zEnum("approve deny");
export type LoopPermissionDecision = z.infer<typeof LoopPermissionDecisionSchema>;

export const LoopSessionPermissionAnswerParamsSchema = obj({
  project: S1,
  sessionId: S1,
  requestId: S1,
  decision: LoopPermissionDecisionSchema,
  actor: S1.max(100).optional(),
  actorKind: LoopActorKindSchema.optional(),
});
export type LoopSessionPermissionAnswerParams = z.infer<
  typeof LoopSessionPermissionAnswerParamsSchema
>;

export const LoopPermissionAnswerFailReasonSchema = zEnum(
  "already_answered session_ended executor_offline not_found forbidden",
);
export type LoopPermissionAnswerFailReason = z.infer<typeof LoopPermissionAnswerFailReasonSchema>;

export const LoopSessionPermissionAnswerResultSchema = z.discriminatedUnion("status", [
  obj({
    status: lit("ok"),
    sessionId: S1,
    requestId: S1,
    decision: LoopPermissionDecisionSchema,
  }),
  obj({
    status: lit("failed"),
    reason: LoopPermissionAnswerFailReasonSchema,
    message: S.max(500).optional(),
  }),
]);
export type LoopSessionPermissionAnswerResult = z.infer<
  typeof LoopSessionPermissionAnswerResultSchema
>;
