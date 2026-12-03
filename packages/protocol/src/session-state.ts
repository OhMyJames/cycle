import { z } from "zod";

export const TASK_UPDATE = "_cycle/task_update";

export const TaskKindSchema = z.enum(["shell", "monitor", "workflow", "mcp", "other"]);
export type TaskKind = z.infer<typeof TaskKindSchema>;

export const TaskStateSchema = z.enum(["running", "completed", "failed", "stopped", "unknown"]);
export type TaskState = z.infer<typeof TaskStateSchema>;

export const TaskUpdateSchema = z.object({
  sessionUpdate: z.literal(TASK_UPDATE),
  taskId: z.string(),
  kind: TaskKindSchema.optional(),
  title: z.string().optional(),
  toolCallId: z.string().optional(),
  parentId: z.string().optional(),
  state: TaskStateSchema,
});
export type TaskUpdate = z.infer<typeof TaskUpdateSchema>;

export const GOAL_UPDATE = "_cycle/goal_update";

export const GoalSchema = z.object({
  condition: z.string(),
  iterations: z.number().int().nonnegative(),
  setAt: z.number(),
  lastReason: z.string().optional(),
});
export type Goal = z.infer<typeof GoalSchema>;

export const GoalUpdateSchema = z.object({
  sessionUpdate: z.literal(GOAL_UPDATE),
  goal: GoalSchema.nullable(),
});
export type GoalUpdate = z.infer<typeof GoalUpdateSchema>;

export const CHILD_UPDATE = "_cycle/child_update";

export const CHILD_UPDATE_KINDS: ReadonlySet<string> = new Set([
  "agent_message",
  "agent_message_chunk",
  "agent_thought",
  "agent_thought_chunk",
  "tool_call_update",
  "tool_call_content_chunk",
]);

export const ChildUpdateSchema = z.object({
  sessionUpdate: z.literal(CHILD_UPDATE),
  childId: z.string(),
  update: z.looseObject({ sessionUpdate: z.string() }),
});
export type ChildUpdate = z.infer<typeof ChildUpdateSchema>;

export const SCHEDULE_UPDATE = "_cycle/schedule_update";

export const ScheduledJobSchema = z.object({
  id: z.string(),
  kind: z.enum(["cron", "wakeup"]),
  schedule: z.string(),
  humanSchedule: z.string().optional(),
  recurring: z.boolean(),
  durable: z.boolean(),
  prompt: z.string(),
  nextFireAt: z.number().optional(),
  toolCallId: z.string().optional(),
});
export type ScheduledJob = z.infer<typeof ScheduledJobSchema>;

export const ScheduleUpdateSchema = z.object({
  sessionUpdate: z.literal(SCHEDULE_UPDATE),
  jobs: z.array(ScheduledJobSchema),
  dormant: z.boolean().optional(),
});
export type ScheduleUpdate = z.infer<typeof ScheduleUpdateSchema>;
