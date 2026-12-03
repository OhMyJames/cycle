import { z } from "zod";

export const META = {
  seq: "cycle/seq",
  ts: "cycle/ts",
  protocolVersion: "cycle/protocolVersion",
  appVersion: "cycle/appVersion",
  updateNotify: "cycle/updateNotify",
  capabilities: "cycle/capabilities",
  agent: "cycle/agent",
  config: "cycle/config",
  environment: "cycle/environment",
  origin: "cycle/origin",
  worktree: "cycle/worktree",
  plugins: "cycle/plugins",
  recommended: "cycle/recommended",
  danger: "cycle/danger",
  nextTurn: "cycle/nextTurn",
  applyScope: "cycle/applyScope",
  enabledWhen: "cycle/enabledWhen",
  open: "cycle/open",
  composer: "cycle/composer",
  provider: "cycle/provider",
  model: "cycle/model",
  efforts: "cycle/efforts",
  context: "cycle/context",
  sessionId: "cycle/sessionId",
  archived: "cycle/archived",
  state: "cycle/state",
  lastSeq: "cycle/lastSeq",
  unread: "cycle/unread",
  background: "cycle/background",
  backgroundUnknown: "cycle/backgroundUnknown",
  historyFailed: "cycle/historyFailed",
  hadTurn: "cycle/hadTurn",
  agentSessionId: "cycle/agentSessionId",
  subagent: "cycle/subagent",
  subagentId: "cycle/subagentId",
  toolResult: "cycle/toolResult",
  stream: "cycle/stream",
  usage: "cycle/usage",
  artifactDir: "cycle/artifactDir",
  requestId: "cycle/requestId",
  pending: "cycle/pending",
  noClient: "cycle/noClient",
  queued: "cycle/queued",
  ackReturns: "cycle/ackReturns",
  onlyPrompted: "cycle/onlyPrompted",
  page: "cycle/page",
  steer: "cycle/steer",
  promptSuggestions: "cycle/promptSuggestions",
  steered: "cycle/steered",
  trusted: "cycle/trusted",
  retry: "cycle/retry",
  expandedFrom: "cycle/expandedFrom",
} as const;

export const CYCLE_PROTOCOL_VERSION = "0.2";

export const CapabilitiesSchema = z.object({
  replay: z.array(z.string()),
  agents: z.array(z.string()),
  sessionOps: z.array(z.string()),
  sessionListPages: z.boolean().optional(),
  queue: z.boolean().optional(),
  steer: z.boolean().optional(),
  files: z.boolean().optional(),
  folders: z.boolean().optional(),
  filesInFolder: z.boolean().optional(),
  fs: z.boolean().optional(),
  docs: z.boolean().optional(),
  diff: z.boolean().optional(),
  trust: z.boolean().optional(),
  planUsage: z.boolean().optional(),
  agentSetup: z.boolean().optional(),
  agentPrewarm: z.boolean().optional(),
  storage: z.boolean().optional(),
  sessionMentions: z.boolean().optional(),
  environments: z.boolean().optional(),
  vault: z.boolean().optional(),
  worktrees: z.boolean().optional(),
  sessionPlugins: z.boolean().optional(),
  selfUpdate: z.boolean().optional(),
  selfUpdateDrain: z.boolean().optional(),
  worktreeExec: z.boolean().optional(),
});
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

const sessionTime = z.iso
  .datetime()
  .refine((value) => !/\.\d{4}/.test(value), "Expected millisecond precision or coarser");

export const SessionOriginRoleSchema = z.enum([
  "dev",
  "qa",
  "review",
  "research",
  "research_qa",
  "triage",
  "shape",
  "shape_qa",
  "graph_planner",
  "operator",
]);
export type SessionOriginRole = z.infer<typeof SessionOriginRoleSchema>;

export const SessionOriginSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("loop"),
    project: z.string().min(1).max(100).optional(),
    run: z.string().min(1).max(100).optional(),
    role: SessionOriginRoleSchema.optional(),
  }),
]);
export type SessionOrigin = z.infer<typeof SessionOriginSchema>;

export const SessionPluginNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);

export const SessionPluginsSchema = z
  .array(SessionPluginNameSchema)
  .min(1)
  .max(8)
  .refine((names) => new Set(names).size === names.length, "A plugin is named twice");

export const SessionPluginLoadSchema = z.object({
  name: SessionPluginNameSchema,
  dir: z.string().min(1),
  marketplace: z.string().min(1),
});
export type SessionPluginLoad = z.infer<typeof SessionPluginLoadSchema>;

export const sessionPluginLoadsOf = (meta: unknown): SessionPluginLoad[] => {
  const value =
    typeof meta === "object" && meta !== null
      ? (meta as Record<string, unknown>)[META.plugins]
      : undefined;
  if (value === undefined || value === null) return [];
  const parsed = z.array(SessionPluginLoadSchema).safeParse(value);
  if (!parsed.success) throw new Error("The session plugins are not ones this agent can read");
  return parsed.data;
};

export const SessionPageSchema = z.object({
  limit: z.number().int().min(1).max(200).default(50),
  agent: z.string().optional(),
  createdFrom: sessionTime.optional(),
  createdBefore: sessionTime.optional(),
});
export type SessionPageOptions = z.input<typeof SessionPageSchema>;

export const ReplayFromSeqSchema = z.object({
  type: z.literal("_cycle.seq"),
  after: z.number().int().nonnegative(),
});
export type ReplayFromSeq = z.infer<typeof ReplayFromSeqSchema>;

export const SessionStateSchema = z.enum(["running", "idle", "requires_action", "stopped"]);
export type SessionState = z.infer<typeof SessionStateSchema>;

export const SessionUsageSchema = z.object({
  used: z.number().nonnegative(),
  size: z.number().positive(),
  cost: z.object({ amount: z.number().nonnegative(), currency: z.string() }).nullish(),
});
export type SessionUsage = z.infer<typeof SessionUsageSchema>;

export const seqOf = (meta: unknown): number | undefined => {
  if (typeof meta !== "object" || meta === null) return undefined;
  const value = (meta as Record<string, unknown>)[META.seq];
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
};

export const tsOf = (meta: unknown): number | undefined => {
  if (typeof meta !== "object" || meta === null) return undefined;
  const value = (meta as Record<string, unknown>)[META.ts];
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT/.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
};

const count = z.number().int().nonnegative();
export const ToolResultSchema = z.union([
  z.object({
    edit: z.object({
      additions: count,
      deletions: count,
      created: z.literal(true).optional(),
      staged: z.literal(true).optional(),
    }),
  }),
  z.object({
    read: z.object({ startLine: count, numLines: count, totalLines: count.optional() }),
  }),
  z.object({
    search: z.object({
      files: count,
      matches: count.optional(),
      lines: count.optional(),
      more: z.literal(true).optional(),
    }),
  }),
  z.object({
    run: z.object({
      interrupted: z.literal(true).optional(),
      timedOutMs: count.optional(),
      background: z.literal(true).optional(),
      exitCode: count.optional(),
      durationMs: count.optional(),
    }),
  }),
  z.object({
    fetch: z.object({ status: z.number().int().min(100).max(599), bytes: count.optional() }),
  }),
]);
export type ToolResult = z.infer<typeof ToolResultSchema>;
