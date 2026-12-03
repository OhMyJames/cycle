import { z } from "zod";
import { cycleMethod } from "./method.ts";
import { PromptCapabilitiesSchema } from "./prompt.ts";

const SessionId = z.string();

export const DoneSchema = z.object({});

export const AgentInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  available: z.boolean(),
  configSchema: z.record(z.string(), z.unknown()),
  promptCapabilities: PromptCapabilitiesSchema.optional(),
  steer: z.boolean().optional(),
});
export type AgentInfo = z.infer<typeof AgentInfoSchema>;

export const agentsList = cycleMethod(
  "_cycle/agents/list",
  z.object({}),
  z.object({ agents: z.array(AgentInfoSchema) }),
);

export const AgentConfigSchema = z.record(z.string(), z.string());

export const agentDefaultsRead = cycleMethod(
  "_cycle/agent_defaults/read",
  z.object({ agent: z.string() }),
  z.object({ config: AgentConfigSchema }),
);

export const agentDefaultsSet = cycleMethod(
  "_cycle/agent_defaults/set",
  z.object({ agent: z.string(), config: AgentConfigSchema }),
  DoneSchema,
);

export const sessionDismissBackground = cycleMethod(
  "_cycle/session/dismiss_background",
  z.object({ sessionId: SessionId, taskIds: z.array(z.string()).min(1) }),
  z.object({ dismissed: z.number().int().nonnegative() }),
);

export const sessionStopSubagent = cycleMethod(
  "_cycle/session/stop_subagent",
  z.object({ sessionId: SessionId, childId: z.string().min(1) }),
  z.object({ stopping: z.boolean() }),
);

export const sessionArchive = cycleMethod(
  "_cycle/session/archive",
  z.object({ sessionId: SessionId }),
  DoneSchema,
);

export const sessionUnarchive = cycleMethod(
  "_cycle/session/unarchive",
  z.object({ sessionId: SessionId }),
  DoneSchema,
);

export const sessionSetTitle = cycleMethod(
  "_cycle/session/set_title",
  z.object({ sessionId: SessionId, title: z.string().min(1) }),
  DoneSchema,
);

export const FileEntrySchema = z.object({ path: z.string(), kind: z.enum(["file", "folder"]) });
export type FileEntry = z.infer<typeof FileEntrySchema>;

export const filesSearch = cycleMethod(
  "_cycle/files/search",
  z
    .object({
      sessionId: SessionId.optional(),
      cwd: z.string().min(1).max(4096).optional(),
      query: z.string().max(200),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .refine((p) => (p.sessionId === undefined) !== (p.cwd === undefined), {
      message: "Give either sessionId or cwd",
    }),
  z.object({ root: z.string(), entries: z.array(FileEntrySchema), truncated: z.boolean() }),
);

export const FolderListSchema = z.object({
  path: z.string(),
  parent: z.string().nullable(),
  home: z.string(),
  folders: z.array(z.object({ name: z.string() })),
  truncated: z.boolean(),
});
export type FolderList = z.infer<typeof FolderListSchema>;

export const foldersList = cycleMethod(
  "_cycle/folders/list",
  z.object({
    path: z.string().min(1).max(4096).optional(),
    hidden: z.boolean().optional(),
  }),
  FolderListSchema,
);

export const TrustSchema = z.object({
  path: z.string(),
  trusted: z.boolean().nullable(),
  from: z.string().nullable(),
});
export type Trust = z.infer<typeof TrustSchema>;

export const trustRead = cycleMethod(
  "_cycle/trust/read",
  z.object({ path: z.string().min(1).max(4096) }),
  TrustSchema,
);

export const gitBranches = cycleMethod(
  "_cycle/git/branches",
  z.object({ cwd: z.string().min(1).max(4096) }),
  z.object({
    branches: z.array(z.string()),
    current: z.string().optional(),
    defaultBranch: z.string().optional(),
  }),
);

export const trustSet = cycleMethod(
  "_cycle/trust/set",
  z.object({ path: z.string().min(1).max(4096), trusted: z.boolean() }),
  TrustSchema,
);

export const sessionMarkRead = cycleMethod(
  "_cycle/session/mark_read",
  z.object({ sessionId: SessionId, seq: z.number().int().nonnegative() }),
  DoneSchema,
);

export const sessionListChanged = z.object({});

export const requestResolved = z.object({
  sessionId: SessionId,
  requestId: z.union([z.string(), z.number()]),
  outcome: z.unknown(),
});
export const NOTIFICATIONS = {
  sessionListChanged: "_cycle/session_list_changed",
  requestResolved: "_cycle/request_resolved",
  agentDefaultsChanged: "_cycle/agent_defaults_changed",
  providersChanged: "_cycle/providers_changed",
  teamChanged: "_cycle/team_changed",
  gatewayAuthNeeded: "_cycle/gateway_auth_needed",
  daemonUpdate: "_cycle/daemon/update",
} as const;
