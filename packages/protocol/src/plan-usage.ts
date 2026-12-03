import { z } from "zod";
import { cycleMethod } from "./method.ts";

export const PLAN_USAGE_UPDATE = "_cycle/plan_usage";

export const PlanWindowSchema = z.object({
  kind: z.string().min(1).max(64),
  utilization: z.number().min(0).max(100),
  resetsAt: z.number().int().nonnegative(),
  status: z.enum(["allowed", "allowed_warning", "rejected"]).optional(),
});
export type PlanWindow = z.infer<typeof PlanWindowSchema>;

export const PlanUsageSchema = z.object({
  windows: z.array(PlanWindowSchema).max(16),
  at: z.number().int().nonnegative(),
});
export type PlanUsage = z.infer<typeof PlanUsageSchema>;

export const planUsageRead = cycleMethod(
  "_cycle/plan_usage/read",
  z.object({}),
  z.object({ agents: z.record(z.string(), PlanUsageSchema) }),
);

export const PLAN_USAGE_CHANGED = "_cycle/plan_usage_changed";
export const PlanUsageChangedSchema = z.object({ agent: z.string(), usage: PlanUsageSchema });
