import { z } from "zod";
import { cycleMethod } from "./method.ts";

export const TEAM_STATES = ["disconnected", "connecting", "connected", "error"] as const;
export type TeamState = (typeof TEAM_STATES)[number];

export const TEAM_REASONS = [
  "unauthorized",
  "account_disabled",
  "unreachable",
  "rate_limited",
  "budget_exceeded",
  "not_configured",
  "gateway_error",
  "empty_catalog",
  "renewal_throttled",
  "other",
] as const;
export type TeamReason = (typeof TEAM_REASONS)[number];

export const GATEWAY_AUTH_NEEDED_REASONS = ["unauthorized", "account_disabled"] as const;
export type GatewayAuthNeededReason = (typeof GATEWAY_AUTH_NEEDED_REASONS)[number];

export const GATEWAY_AUTH_NEEDED_SOURCES = ["refresh", "inference"] as const;
export type GatewayAuthNeededSource = (typeof GATEWAY_AUTH_NEEDED_SOURCES)[number];

export const GatewayAuthNeededSchema = z.object({
  reason: z.enum(GATEWAY_AUTH_NEEDED_REASONS),
  source: z.enum(GATEWAY_AUTH_NEEDED_SOURCES),
});
export type GatewayAuthNeeded = z.infer<typeof GatewayAuthNeededSchema>;

export const TeamModelSummarySchema = z.object({
  id: z.string(),
  ref: z.string(),
  name: z.string(),
  vendor: z.string(),
  vendorName: z.string(),
  contextWindow: z.number().int().positive(),
  efforts: z.array(z.string()),
});
export type TeamModelSummary = z.infer<typeof TeamModelSummarySchema>;

export const TeamStatusSchema = z.object({
  state: z.enum(TEAM_STATES),
  sub: z.string().nullable(),
  tokenId: z.number().int().positive().nullable(),
  label: z.string().nullable(),
  reason: z.enum(TEAM_REASONS).nullable(),
  syncedAt: z.string().nullable(),
  models: z.array(TeamModelSummarySchema),
});
export type TeamStatus = z.infer<typeof TeamStatusSchema>;

export const teamStatus = cycleMethod("_cycle/team/status", z.object({}), TeamStatusSchema);

export const teamRefresh = cycleMethod(
  "_cycle/team/refresh",
  z.object({ force: z.boolean().optional() }),
  TeamStatusSchema,
);
