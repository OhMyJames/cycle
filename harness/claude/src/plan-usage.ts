export const PLAN_USAGE_UPDATE = "_cycle/plan_usage";

export type PlanWindow = {
  kind: string;
  utilization: number;
  resetsAt: number;
  status?: PlanStatus;
};

type PlanStatus = "allowed" | "allowed_warning" | "rejected";
const STATUSES: readonly string[] = ["allowed", "allowed_warning", "rejected"];

const windowOf = (kind: string, value: unknown): PlanWindow[] => {
  if (kind === "" || typeof value !== "object" || value === null) return [];
  const { utilization, resetsAt, status } = value as Record<string, unknown>;
  if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0)
    return [];
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) return [];
  return [
    {
      kind: kind.slice(0, 64),
      utilization: Math.min(utilization, 100),
      resetsAt: Math.round(resetsAt * 1000),
      ...(typeof status === "string" && STATUSES.includes(status)
        ? { status: status as PlanStatus }
        : {}),
    },
  ];
};

export const planWindowsOf = (info: unknown): PlanWindow[] => {
  if (typeof info !== "object" || info === null) return [];
  const i = info as Record<string, unknown>;
  const all = i.unifiedWindows;
  if (typeof all === "object" && all !== null && !Array.isArray(all)) {
    const windows = Object.entries(all).flatMap(([kind, w]) => windowOf(kind, w));
    if (windows.length > 0) return windows.slice(0, 16);
  }
  return typeof i.rateLimitType === "string" ? windowOf(i.rateLimitType, i) : [];
};
