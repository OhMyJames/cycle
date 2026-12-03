import { z } from "zod";
import { cycleMethod } from "./method.ts";
import { fields, words, zEnum } from "./shape.ts";

export const CycleErrorCode = {
  SessionBusy: -32010,
  AgentUnavailable: -32011,
  AgentExited: -32012,
  ResumeFailed: -32013,
  InvalidConfig: -32014,
  LogUnavailable: -32015,
  NotQueued: -32016,
  ConnectorFailed: -32017,
  DaemonStopped: -32018,
  TerminalLimit: -32019,
  PluginFailed: -32020,
  AgentAuthFailed: -32021,
} as const;
export type CycleErrorCode = (typeof CycleErrorCode)[keyof typeof CycleErrorCode];
export const ACP_ERROR_CODES = [
  -32700, -32600, -32601, -32602, -32603, -32800, -32000, -32002, -32022,
] as const;

export const SESSION_URI_PREFIX = "cycle://session/";
export const sessionUri = (sessionId: string): string =>
  `${SESSION_URI_PREFIX}${encodeURIComponent(sessionId)}`;
export const sessionIdOfUri = (uri: unknown): string | undefined => {
  if (typeof uri !== "string" || !uri.startsWith(SESSION_URI_PREFIX)) return undefined;
  try {
    return decodeURIComponent(uri.slice(SESSION_URI_PREFIX.length)) || undefined;
  } catch {
    return undefined;
  }
};
export const SESSION_MENTION_LIMITS = { messageChars: 4_000, chars: 40_000 } as const;

const S = z.string();
const N0 = z.number().int().nonnegative();

export const PROMPT_SUGGESTION_UPDATE = "_cycle/prompt_suggestion";
export const PromptSuggestionUpdateSchema = z.object({
  sessionUpdate: z.literal(PROMPT_SUGGESTION_UPDATE),
  suggestion: S.trim().min(1),
});
export type PromptSuggestionUpdate = z.infer<typeof PromptSuggestionUpdateSchema>;

export const PLAN_USAGE_UPDATE = "_cycle/plan_usage";
export const PlanWindowSchema = z.object({
  kind: S.min(1).max(64),
  utilization: z.number().min(0).max(100),
  resetsAt: N0,
  status: zEnum("allowed allowed_warning rejected").optional(),
});
export type PlanWindow = z.infer<typeof PlanWindowSchema>;
export const PlanUsageSchema = z.object({ windows: z.array(PlanWindowSchema).max(16), at: N0 });
export type PlanUsage = z.infer<typeof PlanUsageSchema>;
export const planUsageRead = cycleMethod(
  "_cycle/plan_usage/read",
  z.object({}),
  z.object({ agents: z.record(S, PlanUsageSchema) }),
);
export const PLAN_USAGE_CHANGED = "_cycle/plan_usage_changed";
export const PlanUsageChangedSchema = z.object({ agent: S, usage: PlanUsageSchema });

export const WorktreeRequestSchema = z.object({
  base: S.min(1).max(256).optional(),
  name: S.min(1).max(64).optional(),
  detach: z.boolean().optional(),
});
export type WorktreeRequest = z.infer<typeof WorktreeRequestSchema>;
export const WorktreeResultSchema = z.object({ path: S.min(1), branch: S.min(1).optional() });
export type WorktreeResult = z.infer<typeof WorktreeResultSchema>;
export const WorktreeSummarySchema = z.object({
  ...fields("root path", S),
  ...fields("branch setupFailed", S.optional()),
  managed: z.boolean(),
});
export type WorktreeSummary = z.infer<typeof WorktreeSummarySchema>;
export const WORKTREE_REASONS = words(
  "not_a_repository invalid_name invalid_base not_a_worktree unsaved_changes",
);
export type WorktreeReason = (typeof WORKTREE_REASONS)[number];
export const WORKTREE_EXEC_REASONS = words(
  "not_a_repository not_a_worktree invalid_path invalid_run_key invalid_scope command_not_allowed env_not_allowed bundle_too_large invalid_bundle config_tampered not_found too_large",
);
export type WorktreeExecReason = (typeof WORKTREE_EXEC_REASONS)[number];

export const TASK_UPDATE = "_cycle/task_update";
export const TaskKindSchema = zEnum("shell monitor workflow mcp other");
export type TaskKind = z.infer<typeof TaskKindSchema>;
export const TaskStateSchema = zEnum("running completed failed stopped unknown");
export type TaskState = z.infer<typeof TaskStateSchema>;
export const TaskUpdateSchema = z.object({
  sessionUpdate: z.literal(TASK_UPDATE),
  taskId: S,
  kind: TaskKindSchema.optional(),
  ...fields("title toolCallId parentId", S.optional()),
  state: TaskStateSchema,
});
export type TaskUpdate = z.infer<typeof TaskUpdateSchema>;

export const GOAL_UPDATE = "_cycle/goal_update";
export const GoalSchema = z.object({
  condition: S,
  iterations: N0,
  setAt: z.number(),
  lastReason: S.optional(),
});
export type Goal = z.infer<typeof GoalSchema>;
export const GoalUpdateSchema = z.object({
  sessionUpdate: z.literal(GOAL_UPDATE),
  goal: GoalSchema.nullable(),
});
export type GoalUpdate = z.infer<typeof GoalUpdateSchema>;

export const CHILD_UPDATE = "_cycle/child_update";
export const CHILD_UPDATE_KINDS: ReadonlySet<string> = new Set(
  words(
    "agent_message agent_message_chunk agent_thought agent_thought_chunk tool_call_update tool_call_content_chunk",
  ),
);
export const ChildUpdateSchema = z.object({
  sessionUpdate: z.literal(CHILD_UPDATE),
  childId: S,
  update: z.looseObject({ sessionUpdate: S }),
});
export type ChildUpdate = z.infer<typeof ChildUpdateSchema>;

export const SCHEDULE_UPDATE = "_cycle/schedule_update";
export const ScheduledJobSchema = z.object({
  ...fields("id schedule prompt", S),
  kind: zEnum("cron wakeup"),
  ...fields("humanSchedule toolCallId", S.optional()),
  ...fields("recurring durable", z.boolean()),
  nextFireAt: z.number().optional(),
});
export type ScheduledJob = z.infer<typeof ScheduledJobSchema>;
export const ScheduleUpdateSchema = z.object({
  sessionUpdate: z.literal(SCHEDULE_UPDATE),
  jobs: z.array(ScheduledJobSchema),
  dormant: z.boolean().optional(),
});
export type ScheduleUpdate = z.infer<typeof ScheduleUpdateSchema>;
