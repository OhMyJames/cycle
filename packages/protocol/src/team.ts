import { z } from "zod";
import { cycleMethod } from "./method.ts";

/** Where the team models of an environment stand. */
export const TEAM_STATES = ["disconnected", "connecting", "connected", "error"] as const;
export type TeamState = (typeof TEAM_STATES)[number];

/** Why they are not connected: a fixed word, never an error's text. */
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

/** Why the daemon asked the client for fresh gateway auth: fixed words only, never error text. */
export const GATEWAY_AUTH_NEEDED_REASONS = ["unauthorized", "account_disabled"] as const;
export type GatewayAuthNeededReason = (typeof GATEWAY_AUTH_NEEDED_REASONS)[number];

/** Which daemon call met the auth failure. */
export const GATEWAY_AUTH_NEEDED_SOURCES = ["refresh", "inference"] as const;
export type GatewayAuthNeededSource = (typeof GATEWAY_AUTH_NEEDED_SOURCES)[number];

/**
 * Params of `_cycle/gateway_auth_needed` (docs/protocol.md §10 / §18). Never holds a token, URL, or error message.
 */
export const GatewayAuthNeededSchema = z.object({
  reason: z.enum(GATEWAY_AUTH_NEEDED_REASONS),
  source: z.enum(GATEWAY_AUTH_NEEDED_SOURCES),
});
export type GatewayAuthNeeded = z.infer<typeof GatewayAuthNeededSchema>;

export const TeamModelSummarySchema = z.object({
  /** The gateway's own id, such as `magpie/gpt-6.1-sol`. */
  id: z.string(),
  /** The reference a session uses, such as `team/magpie/gpt-6.1-sol`. */
  ref: z.string(),
  name: z.string(),
  /** The maker: `openai`, `anthropic`, `deepseek`, `zai`. */
  vendor: z.string(),
  /** What the maker is called: `OpenAI`, `Anthropic`, `DeepSeek`, `Z.AI`. */
  vendorName: z.string(),
  contextWindow: z.number().int().positive(),
  efforts: z.array(z.string()),
});
export type TeamModelSummary = z.infer<typeof TeamModelSummarySchema>;

/** The state of the team models. It never holds the token. */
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

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Only `https:`, or `http:` to a loopback host; no user name or password. */
export const isTeamGatewayUrl = (value: string): boolean => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
};

/** What the main process hands the daemon: the personal Virtual Key minted for this environment. */
export const TeamCredentialsSchema = z.object({
  sub: z.string().min(1).max(500),
  tokenId: z.number().int().positive(),
  token: z.string().min(1).max(4096),
  label: z.string().min(1).max(200),
  gatewayUrl: z
    .string()
    .max(2048)
    .refine(isTeamGatewayUrl, "gatewayUrl must be https, or http on a loopback host"),
});
export type TeamCredentials = z.infer<typeof TeamCredentialsSchema>;

/** Reads the state and the models. The token is never in the answer. */
export const teamStatus = cycleMethod("_cycle/team/status", z.object({}), TeamStatusSchema);

/** Hands the daemon a key. It goes in and never comes out; the daemon keeps it (0600) and reads the catalog at once. */
export const teamSet = cycleMethod("_cycle/team/set", TeamCredentialsSchema, TeamStatusSchema);

/** Deletes the saved key and the catalog. With `revoke`, the daemon first tries once to revoke the key at the gateway. */
export const teamClear = cycleMethod(
  "_cycle/team/clear",
  z.object({ revoke: z.boolean().optional() }),
  TeamStatusSchema,
);

/** Reads the catalog again with the saved gateway credential; `force` bypasses the cloud gateway's catalog cache. */
export const teamRefresh = cycleMethod(
  "_cycle/team/refresh",
  z.object({ force: z.boolean().optional() }),
  TeamStatusSchema,
);
