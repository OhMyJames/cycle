import type { RateLimitSnapshot, RateLimitWindow } from "./wire.generated.ts";

export const PLAN_USAGE_UPDATE = "_cycle/plan_usage";
export type PlanWindow = {
  kind: string;
  utilization: number;
  resetsAt: number;
  status?: "allowed" | "rejected";
};
const KINDS: Record<number, string> = { 300: "five_hour", 10080: "seven_day" };

const windowOf = (w: RateLimitWindow | null): PlanWindow[] =>
  !w ||
  w.windowDurationMins === null ||
  w.resetsAt === null ||
  !Number.isFinite(w.usedPercent) ||
  w.usedPercent < 0 ||
  !Number.isFinite(w.resetsAt)
    ? []
    : [
        {
          kind: KINDS[w.windowDurationMins] ?? `window_${w.windowDurationMins}m`,
          utilization: w.usedPercent / 100,
          resetsAt: Math.round(w.resetsAt * 1000),
          status: w.usedPercent >= 100 ? "rejected" : "allowed",
        },
      ];

export const planWindowsOf = (snapshot: RateLimitSnapshot | null | undefined): PlanWindow[] =>
  !snapshot || (snapshot.limitId !== null && snapshot.limitId !== "codex")
    ? []
    : [...windowOf(snapshot.primary), ...windowOf(snapshot.secondary)];
