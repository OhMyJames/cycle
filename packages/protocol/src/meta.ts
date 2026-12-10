import { z } from "zod";
import { fields, type Split, zEnum } from "./shape.ts";

const metaStr = <K extends string>(keys: K) =>
  Object.fromEntries(keys.split(" ").map((k) => [k, `cycle/${k}`])) as {
    readonly [P in Split<K>]: `cycle/${P}`;
  };

export const META = {
  ...metaStr(
    "seq ts protocolVersion appVersion updateNotify capabilities agent config environment",
  ),
  ...metaStr("origin worktree plugins recommended danger nextTurn applyScope enabledWhen open"),
  ...metaStr("composer provider model efforts context sessionId archived state lastSeq unread"),
  ...metaStr(
    "background backgroundUnknown historyFailed hadTurn agentSessionId subagent subagentId",
  ),
  ...metaStr("toolResult stream usage artifactDir requestId pending noClient queued ackReturns"),
  ...metaStr("onlyPrompted page steer promptSuggestions steered trusted retry expandedFrom"),
};

export const CYCLE_PROTOCOL_VERSION = "0.2";

const OB = z.boolean().optional();
export const CapabilitiesSchema = z.object({
  ...fields("replay agents sessionOps", z.array(z.string())),
  ...fields("sessionListPages queue steer files folders filesInFolder fs docs diff trust", OB),
  ...fields("planUsage agentSetup agentPrewarm storage sessionMentions environments vault", OB),
  ...fields(
    "worktrees sessionPlugins selfUpdate selfUpdateDrain worktreeExec worktreeExecPrograms documents documentsRead",
    OB,
  ),
});
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

const sessionTime = z.iso
  .datetime()
  .refine((v) => !/\.\d{4}/.test(v), "Expected millisecond precision or coarser");

export const SessionOriginRoleSchema = zEnum(
  "dev qa review research research_qa triage shape shape_qa graph_planner operator",
);
export type SessionOriginRole = z.infer<typeof SessionOriginRoleSchema>;

const s100 = z.string().min(1).max(100).optional();
export const SessionOriginSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("loop"),
    project: s100,
    run: s100,
    role: SessionOriginRoleSchema.optional(),
  }),
  z.object({
    kind: z.literal("project_chat"),
    project: z.string().min(1).max(100),
  }),
  z.object({
    kind: z.literal("ticket_chat"),
    project: z.string().min(1).max(100),
    ticket: z.string().min(1).max(100),
  }),
]);
export type SessionOrigin = z.infer<typeof SessionOriginSchema>;

export const SessionPluginNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const SessionPluginsSchema = z
  .array(SessionPluginNameSchema)
  .min(1)
  .max(8)
  .refine((n) => new Set(n).size === n.length, "A plugin is named twice");

export const SessionPluginLoadSchema = z.object({
  name: SessionPluginNameSchema,
  ...fields("dir marketplace", z.string().min(1)),
});
export type SessionPluginLoad = z.infer<typeof SessionPluginLoadSchema>;

const metaField = (meta: unknown, key: string): unknown =>
  typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>)[key] : undefined;

export const sessionPluginLoadsOf = (meta: unknown): SessionPluginLoad[] => {
  const value = metaField(meta, META.plugins);
  if (value == null) return [];
  const parsed = z.array(SessionPluginLoadSchema).safeParse(value);
  if (!parsed.success) throw new Error("The session plugins are not ones this agent can read");
  return parsed.data;
};

export const SessionPageSchema = z.object({
  limit: z.number().int().min(1).max(200).default(50),
  agent: z.string().optional(),
  ...fields("createdFrom createdBefore", sessionTime.optional()),
});
export type SessionPageOptions = z.input<typeof SessionPageSchema>;

const count = z.number().int().nonnegative();
export const ReplayFromSeqSchema = z.object({ type: z.literal("_cycle.seq"), after: count });
export type ReplayFromSeq = z.infer<typeof ReplayFromSeqSchema>;

export const SessionStateSchema = zEnum("running idle requires_action stopped");
export type SessionState = z.infer<typeof SessionStateSchema>;

export const SessionUsageSchema = z.object({
  used: z.number().nonnegative(),
  size: z.number().positive(),
  cost: z.object({ amount: z.number().nonnegative(), currency: z.string() }).nullish(),
});
export type SessionUsage = z.infer<typeof SessionUsageSchema>;

export const seqOf = (meta: unknown): number | undefined => {
  const v = metaField(meta, META.seq);
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
};

export const tsOf = (meta: unknown): number | undefined => {
  const v = metaField(meta, META.ts);
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\dT/.test(v)) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
};

const T = z.literal(true).optional();
const C = count.optional();
export const ToolResultSchema = z.union([
  z.object({
    edit: z.object({ ...fields("additions deletions", count), ...fields("created staged", T) }),
  }),
  z.object({ read: z.object({ ...fields("startLine numLines", count), totalLines: C }) }),
  z.object({ search: z.object({ files: count, ...fields("matches lines", C), more: T }) }),
  z.object({
    run: z.object({
      ...fields("interrupted background", T),
      ...fields("timedOutMs exitCode durationMs", C),
    }),
  }),
  z.object({ fetch: z.object({ status: z.number().int().min(100).max(599), bytes: C }) }),
]);
export type ToolResult = z.infer<typeof ToolResultSchema>;
