import { z } from "zod";
import { cycleMethod } from "./method.ts";
import { DoneSchema } from "./methods.ts";

const AgentId = z.string().min(1).max(64);
const PluginId = z.string().min(1).max(512);
const SourceId = z.string().min(1).max(256);

export const PluginSourceKindSchema = z.enum(["builtin", "git", "directory", "url", "other"]);
export type PluginSourceKind = z.infer<typeof PluginSourceKindSchema>;

export const PluginSourceSchema = z.object({
  agentId: z.string(),
  id: z.string(),
  name: z.string(),
  kind: PluginSourceKindSchema,
  location: z.string().optional(),
  removable: z.boolean(),
});
export type PluginSource = z.infer<typeof PluginSourceSchema>;

export const PluginContentsSchema = z.object({
  skills: z.number().int().nonnegative(),
  commands: z.number().int().nonnegative(),
  agents: z.number().int().nonnegative(),
  hooks: z.number().int().nonnegative(),
  mcpServers: z.number().int().nonnegative(),
});
export type PluginContents = z.infer<typeof PluginContentsSchema>;

export const PluginServerSchema = z.object({
  name: z.string(),
  by: z.enum(["cycle", "agent"]),
  connectorId: z.string().optional(),
});
export type PluginServer = z.infer<typeof PluginServerSchema>;

export const PluginScopeSchema = z.enum(["user", "project"]);
export type PluginScope = z.infer<typeof PluginScopeSchema>;

export const PluginSchema = z.object({
  agentId: z.string(),
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  version: z.string().optional(),
  sourceId: z.string(),
  installed: z.boolean(),
  enabled: z.boolean().optional(),
  scope: PluginScopeSchema.optional(),
  contents: PluginContentsSchema.optional(),
  servers: z.array(PluginServerSchema).optional(),
  builtin: z.boolean().optional(),
  icon: z.string().max(100_000).startsWith("data:image/").optional(),
});
export type Plugin = z.infer<typeof PluginSchema>;

export const PluginFailureReasonSchema = z.enum([
  "not_found",
  "needs_command",
  "unavailable",
  "timeout",
  "failed",
]);
export type PluginFailureReason = z.infer<typeof PluginFailureReasonSchema>;

const Acknowledged = z.literal(true);

export const pluginsList = cycleMethod(
  "_cycle/plugins/list",
  z.object({ agentId: AgentId }),
  z.object({ sources: z.array(PluginSourceSchema), plugins: z.array(PluginSchema) }),
);

export const PLUGINS_PAGE_DEFAULT = 50;
export const PLUGINS_PAGE_MAX = 200;

export const pluginsAvailable = cycleMethod(
  "_cycle/plugins/available",
  z.object({
    agentId: AgentId,
    sourceId: SourceId.optional(),
    query: z.string().max(256).optional(),
    cursor: z.string().max(64).optional(),
    limit: z.number().int().min(1).max(PLUGINS_PAGE_MAX).optional(),
  }),
  z.object({
    plugins: z.array(PluginSchema),
    nextCursor: z.string().optional(),
    total: z.number().int().nonnegative(),
  }),
);

export const pluginsInstall = cycleMethod(
  "_cycle/plugins/install",
  z.object({ agentId: AgentId, id: PluginId, acknowledged: Acknowledged }),
  z.object({ plugin: PluginSchema }),
);

export const pluginsUninstall = cycleMethod(
  "_cycle/plugins/uninstall",
  z.object({ agentId: AgentId, id: PluginId }),
  DoneSchema,
);

export const pluginsUpdate = cycleMethod(
  "_cycle/plugins/update",
  z.object({ agentId: AgentId, id: PluginId }),
  z.object({ plugin: PluginSchema, updated: z.boolean() }),
);

export const pluginsSetEnabled = cycleMethod(
  "_cycle/plugins/set_enabled",
  z.object({ agentId: AgentId, id: PluginId, enabled: z.boolean() }),
  z.object({ plugin: PluginSchema }),
);

export const pluginSourcesAdd = cycleMethod(
  "_cycle/plugins/sources/add",
  z.object({ agentId: AgentId, location: z.string().min(1).max(2048), acknowledged: Acknowledged }),
  z.object({ source: PluginSourceSchema }),
);

export const pluginSourcesRemove = cycleMethod(
  "_cycle/plugins/sources/remove",
  z.object({ agentId: AgentId, id: SourceId }),
  DoneSchema,
);

export const pluginSourcesRefresh = cycleMethod(
  "_cycle/plugins/sources/refresh",
  z.object({ agentId: AgentId, id: SourceId.optional() }),
  DoneSchema,
);

export const PLUGINS_CHANGED = "_cycle/plugins_changed";
export const PluginsChangedSchema = z.object({ agentId: z.string() });
