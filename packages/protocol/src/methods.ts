import { z } from "zod";
import { VARIABLE_NAME } from "./environment.ts";
import { cycleMethod as cm } from "./method.ts";
import { PromptCapabilitiesSchema } from "./prompt.ts";
import { fields, words, zEnum } from "./shape.ts";

const [obj, arr, lit] = [z.object, z.array, z.literal];
const [S, B, I] = [z.string(), z.boolean(), z.number().int()];
const [SO, BO, N0, Pos] = [S.optional(), B.optional(), I.nonnegative(), I.positive()];
const [Path4k, Rel, Id64] = [S.min(1).max(4096), S.max(4096), S.min(1).max(64)];

export const DoneSchema = obj({});
const D = DoneSchema;

export const AgentInfoSchema = obj({
  ...fields("id name", S),
  available: B,
  configSchema: z.record(S, z.unknown()),
  promptCapabilities: PromptCapabilitiesSchema.optional(),
  steer: BO,
});
export type AgentInfo = z.infer<typeof AgentInfoSchema>;
export const agentsList = cm("_cycle/agents/list", D, obj({ agents: arr(AgentInfoSchema) }));
export const AgentConfigSchema = z.record(S, S);
export const agentDefaultsRead = cm(
  "_cycle/agent_defaults/read",
  obj({ agent: S }),
  obj({ config: AgentConfigSchema }),
);
export const agentDefaultsSet = cm(
  "_cycle/agent_defaults/set",
  obj({ agent: S, config: AgentConfigSchema }),
  D,
);

export const sessionDismissBackground = cm(
  "_cycle/session/dismiss_background",
  obj({ sessionId: S, taskIds: arr(S).min(1) }),
  obj({ dismissed: N0 }),
);
export const sessionStopSubagent = cm(
  "_cycle/session/stop_subagent",
  obj({ sessionId: S, childId: S.min(1) }),
  obj({ stopping: B }),
);
export const sessionArchive = cm("_cycle/session/archive", obj({ sessionId: S }), D);
export const sessionUnarchive = cm("_cycle/session/unarchive", obj({ sessionId: S }), D);
export const sessionSetTitle = cm(
  "_cycle/session/set_title",
  obj({ sessionId: S, title: S.min(1) }),
  D,
);
export const sessionMarkRead = cm("_cycle/session/mark_read", obj({ sessionId: S, seq: N0 }), D);

export const FileEntrySchema = obj({ path: S, kind: zEnum("file folder") });
export type FileEntry = z.infer<typeof FileEntrySchema>;
export const filesSearch = cm(
  "_cycle/files/search",
  obj({
    sessionId: SO,
    cwd: Path4k.optional(),
    query: S.max(200),
    limit: I.min(1).max(50).optional(),
  }).refine((p) => (p.sessionId === undefined) !== (p.cwd === undefined), {
    message: "Give either sessionId or cwd",
  }),
  obj({ root: S, entries: arr(FileEntrySchema), truncated: B }),
);

export const FolderListSchema = obj({
  ...fields("path home", S),
  parent: S.nullable(),
  folders: arr(obj({ name: S })),
  truncated: B,
});
export type FolderList = z.infer<typeof FolderListSchema>;
export const foldersList = cm(
  "_cycle/folders/list",
  obj({ path: Path4k.optional(), hidden: BO }),
  FolderListSchema,
);

export const TrustSchema = obj({ path: S, trusted: B.nullable(), from: S.nullable() });
export type Trust = z.infer<typeof TrustSchema>;
export const trustRead = cm("_cycle/trust/read", obj({ path: Path4k }), TrustSchema);
export const trustSet = cm("_cycle/trust/set", obj({ path: Path4k, trusted: B }), TrustSchema);
export const gitBranches = cm(
  "_cycle/git/branches",
  obj({ cwd: Path4k }),
  obj({ branches: arr(S), ...fields("current defaultBranch", SO) }),
);

export const sessionListChanged = D;
export const requestResolved = obj({
  sessionId: S,
  requestId: z.union([S, z.number()]),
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
  documentChanged: "_cycle/documents/changed",
  ticketChanged: "_cycle/tickets/changed",
  ticketWriteFailed: "_cycle/tickets/write_failed",
} as const;

export const DaemonUpdateStateSchema = obj({
  version: S,
  updates: zEnum("on off"),
  pending: obj({
    version: S,
    state: zEnum("waiting draining").optional(),
    ...fields("since forceAt", SO),
  }).optional(),
});
export type DaemonUpdateState = z.infer<typeof DaemonUpdateStateSchema>;
export const daemonUpdateRead = cm("_cycle/daemon/update/read", D, DaemonUpdateStateSchema);

export const DIFF_LIMITS = { files: 1_000, patch: 1024 * 1024 } as const;
export const DiffFileSchema = obj({
  path: S,
  status: zEnum("added modified deleted untracked"),
  ...fields("additions deletions", N0.optional()),
  ...fields("binary folder", BO),
});
export type DiffFile = z.infer<typeof DiffFileSchema>;
export const DiffStatusSchema = z.discriminatedUnion("state", [
  obj({ state: lit("ok"), head: S.nullable(), files: arr(DiffFileSchema), truncated: B }),
  obj({ state: lit("not_git") }),
  obj({ state: lit("untrusted"), repository: S }),
]);
export type DiffStatus = z.infer<typeof DiffStatusSchema>;
export const diffStatus = cm("_cycle/diff/status", obj({ sessionId: S }), DiffStatusSchema);
export const DiffPatchSchema = obj({
  ...fields("path patch", S),
  ...fields("truncated binary", B),
});
export type DiffPatch = z.infer<typeof DiffPatchSchema>;
export const diffFile = cm("_cycle/diff/file", obj({ sessionId: S, path: Rel }), DiffPatchSchema);

export const DOC_LIMITS = { bytes: 1024 * 1024, text: 4_000, quote: 2_000 } as const;
export const DocErrorReasonSchema = zEnum(
  "outside invalid_path not_markdown too_large stale conflict_markers no_session",
);
export type DocErrorReason = z.infer<typeof DocErrorReasonSchema>;
export const DocIntentSchema = zEnum("ask edit");
export type DocIntent = z.infer<typeof DocIntentSchema>;
export const DocAnchorSchema = obj({
  ...fields("startLine endLine", I.min(1)),
  ...fields("startColumn endColumn", I.min(0)),
  quote: S.max(DOC_LIMITS.quote),
});
export type DocAnchor = z.infer<typeof DocAnchorSchema>;
export const DocCommentSchema = obj({
  ...fields("id author text timestamp", S),
  authorKind: zEnum("human agent"),
  intent: DocIntentSchema.optional(),
});
export type DocComment = z.infer<typeof DocCommentSchema>;
export const DocThreadSchema = obj({
  id: S,
  resolved: B,
  anchor: DocAnchorSchema.extend({ lost: B }),
  comments: arr(DocCommentSchema),
});
export type DocThread = z.infer<typeof DocThreadSchema>;
const DocId = S.min(1).max(256);
export const DocReadSchema = obj({
  ...fields("path text version", S),
  threads: arr(DocThreadSchema),
  documentId: DocId.optional(),
  documentVersion: Pos.optional(),
  latestVersion: Pos.optional(),
});
export type DocRead = z.infer<typeof DocReadSchema>;
export const docRead = cm(
  "_cycle/doc/read",
  z.union([
    obj({ sessionId: S, path: Rel }).strict(),
    obj({ documentId: DocId, version: Pos.optional() }).strict(),
  ]),
  DocReadSchema,
);
const DocCommentBody = {
  anchor: DocAnchorSchema,
  intent: DocIntentSchema,
  text: S.min(1).max(DOC_LIMITS.text),
  threadId: S.min(1).optional(),
};
export const docComment = cm(
  "_cycle/doc/comment",
  z.union([
    obj({ ...fields("sessionId version", S), path: Rel, ...DocCommentBody }).strict(),
    obj({ documentId: DocId, version: Pos, sessionId: SO, ...DocCommentBody }).strict(),
  ]),
  obj({ commentId: S }),
);
export const DocOutcomeSchema = zEnum("answered edited failed cancelled");
export type DocOutcome = z.infer<typeof DocOutcomeSchema>;
export const DOC_CHANGED = "_cycle/doc/changed";
const DocChangedCommentSchema = obj({ commentId: S, outcome: DocOutcomeSchema });
export const DocChangedSchema = z.union([
  obj({
    ...fields("sessionId path version", S),
    comment: DocChangedCommentSchema.optional(),
  }).strict(),
  obj({
    documentId: DocId,
    version: Pos,
    comment: DocChangedCommentSchema.optional(),
  }).strict(),
]);
export type DocChanged = z.infer<typeof DocChangedSchema>;
export const DocJobSchema = obj({
  ...fields("path commentId", S),
  intent: DocIntentSchema,
  documentId: DocId.optional(),
  version: Pos.optional(),
});
export type DocJob = z.infer<typeof DocJobSchema>;

export const DocumentChangeKindSchema = zEnum("created updated");
export type DocumentChangeKind = z.infer<typeof DocumentChangeKindSchema>;
export const DOCUMENT_CHANGED = NOTIFICATIONS.documentChanged;
export const DocumentChangedSchema = obj({
  ...fields("sessionId documentId", S.min(1)),
  title: S.min(1).max(255),
  version: Pos,
  kind: DocumentChangeKindSchema,
});
export type DocumentChanged = z.infer<typeof DocumentChangedSchema>;
export const TICKET_CHANGED = NOTIFICATIONS.ticketChanged;
export const TicketChangedSchema = obj({
  sessionId: S.min(1),
  kind: zEnum("created updated"),
  ...fields("project key", S.min(1)),
  title: S,
  previousTitle: S.optional(),
  changedFields: arr(zEnum("title body priority type")),
  type: zEnum("Feature Bug Design Research").optional(),
  priority: zEnum("urgent high medium low").nullable().optional(),
  previousPriority: zEnum("urgent high medium low").nullable().optional(),
  updatedAt: S.min(1).nullable().optional(),
});
export type TicketChanged = z.infer<typeof TicketChangedSchema>;
export const TICKET_WRITE_FAILED = NOTIFICATIONS.ticketWriteFailed;
export const TicketWriteFailedSchema = obj({
  sessionId: S.min(1),
  action: zEnum("create update"),
});
export type TicketWriteFailed = z.infer<typeof TicketWriteFailedSchema>;
export const DocumentErrorReasonSchema = zEnum(
  "not_found forbidden not_configured unauthenticated unavailable",
);
export type DocumentErrorReason = z.infer<typeof DocumentErrorReasonSchema>;
export const DocumentErrorDataSchema = obj({ reason: DocumentErrorReasonSchema });
export type DocumentErrorData = z.infer<typeof DocumentErrorDataSchema>;
export const DocumentVersionSchema = obj({ version: Pos, createdAt: S.min(1) });
export type DocumentVersion = z.infer<typeof DocumentVersionSchema>;
export const DocumentReadResultSchema = obj({
  documentId: S.min(1),
  title: S.min(1).max(255),
  path: Path4k,
  version: Pos,
  latestVersion: Pos,
  content: S,
  updatedAt: S.min(1),
  versions: arr(DocumentVersionSchema).optional(),
});
export type DocumentReadResult = z.infer<typeof DocumentReadResultSchema>;
export const documentsRead = cm(
  "_cycle/documents/read",
  obj({ documentId: S.min(1).max(256), version: Pos.optional() }),
  DocumentReadResultSchema,
);
export const DocumentListItemSchema = obj({
  documentId: S.min(1),
  title: S.min(1).max(255),
  path: Path4k,
  latestVersion: Pos,
  updatedAt: S.min(1),
});
export type DocumentListItem = z.infer<typeof DocumentListItemSchema>;
export const DocumentListResultSchema = obj({ documents: arr(DocumentListItemSchema) });
export type DocumentListResult = z.infer<typeof DocumentListResultSchema>;
export const documentsList = cm(
  "_cycle/documents/list",
  obj({ projectKey: S.min(1).max(256) }),
  DocumentListResultSchema,
);

export const FS_LIMITS = {
  examined: 20_000,
  entries: 5_000,
  textChunk: 1024 * 1024,
  sniff: 8 * 1024,
  image: 10 * 1024 * 1024,
} as const;
export const FsEntrySchema = obj({
  name: S,
  kind: zEnum("file folder other"),
  ...fields("link ignored", BO),
  size: N0.optional(),
});
export type FsEntry = z.infer<typeof FsEntrySchema>;
export const FsListSchema = obj({
  ...fields("root path", S),
  entries: arr(FsEntrySchema),
  truncated: B,
});
export type FsList = z.infer<typeof FsListSchema>;
export const fsList = cm("_cycle/fs/list", obj({ sessionId: S, path: Rel }), FsListSchema);
const FsHead = { path: S, size: N0, mtimeMs: z.number() };
export const FsReadSchema = z.discriminatedUnion("kind", [
  obj({ ...FsHead, kind: lit("text"), text: S, offset: N0, next: N0.nullable() }),
  obj({ ...FsHead, kind: lit("image"), mimeType: S, data: SO, tooLarge: BO }),
  obj({ ...FsHead, kind: lit("binary") }),
]);
export type FsRead = z.infer<typeof FsReadSchema>;
export const FsReadScopeSchema = zEnum("cwd artifact");
export type FsReadScope = z.infer<typeof FsReadScopeSchema>;
export const fsRead = cm(
  "_cycle/fs/read",
  obj({ sessionId: S, path: Rel, offset: N0.optional(), scope: FsReadScopeSchema.optional() }),
  FsReadSchema,
);

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const GatewayBaseUrlSchema = S.min(1)
  .max(2048)
  .refine((v) => {
    try {
      const u = new URL(v);
      return (
        !u.search &&
        !u.hash &&
        !v.includes("?") &&
        !v.includes("#") &&
        !u.username &&
        !u.password &&
        (u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.has(u.hostname)))
      );
    } catch {
      return false;
    }
  }, "A gateway URL is https, or http to a loopback address, without query or fragment")
  .transform((v) => v.replace(/\/+$/, ""));
export const GATEWAY_TOKEN_PREFIX = "cyc_gw_";
export const GatewayTokenSchema = S.min(8)
  .max(512)
  .refine((v) => v.startsWith(GATEWAY_TOKEN_PREFIX) && !/[\n\r\0]/.test(v), "Not a gateway token");
export const GatewaySetParamsSchema = obj({
  baseUrl: GatewayBaseUrlSchema,
  token: GatewayTokenSchema,
  userId: S.min(1).max(128),
  email: S.max(254).optional(),
  label: S.min(1).max(100),
});
export type GatewaySetParams = z.infer<typeof GatewaySetParamsSchema>;
export const GatewayStatusResultSchema = obj({
  configured: B,
  ...fields("baseUrl userId email label updatedAt", SO),
});
export type GatewayStatus = z.infer<typeof GatewayStatusResultSchema>;
export const gatewayStatus = cm("_cycle/gateway/status", D, GatewayStatusResultSchema);
export const gatewaySet = cm("_cycle/gateway/set", GatewaySetParamsSchema, D);
export const gatewayClear = cm("_cycle/gateway/clear", D, D);

export const QUEUE_LIMIT = 8;
export const QUEUE_UPDATE = "_cycle/queue_update";
const Hold = lit("update").optional();
export const QueueEntrySchema = obj({
  queueId: S,
  prompt: arr(z.unknown()),
  hold: Hold,
  doc: DocJobSchema.optional(),
});
export type QueueEntry = z.infer<typeof QueueEntrySchema>;
export const QueueReasonSchema = zEnum("cancelled error closed interrupted");
export type QueueReason = z.infer<typeof QueueReasonSchema>;
export const QueueUpdateSchema = obj({
  sessionUpdate: lit(QUEUE_UPDATE),
  entries: arr(QueueEntrySchema),
  dispatching: QueueEntrySchema.optional(),
  returnId: SO,
  returned: arr(QueueEntrySchema).optional(),
  reason: QueueReasonSchema.optional(),
  hold: Hold,
});
export type QueueUpdate = z.infer<typeof QueueUpdateSchema>;
export const promptDequeue = cm(
  "_cycle/prompt/dequeue",
  obj(fields("sessionId queueId", S)),
  obj({ prompt: arr(z.unknown()) }),
);
export const promptAckReturn = cm(
  "_cycle/prompt/ack_return",
  obj(fields("sessionId returnId", S)),
  obj({ acknowledged: B }),
);

export const StorageItemSchema = obj({ id: Id64, kind: zEnum("cache history"), bytes: N0 });
export type StorageItem = z.infer<typeof StorageItemSchema>;
export const StorageAgentSchema = obj({
  agent: Id64,
  name: S.max(128),
  managed: B,
  items: arr(StorageItemSchema).max(32),
});
export type StorageAgent = z.infer<typeof StorageAgentSchema>;
export const storageRead = cm(
  "_cycle/storage/read",
  D,
  obj({ agents: arr(StorageAgentSchema).max(32) }),
);
export const StorageCleanProblemSchema = zEnum("busy unmanaged unknown_agent failed");
export type StorageCleanProblem = z.infer<typeof StorageCleanProblemSchema>;
export const storageClean = cm(
  "_cycle/storage/clean",
  obj({ agent: Id64 }),
  z.union([
    obj({ cleaned: lit(true), freedBytes: N0 }),
    obj({ cleaned: lit(false), problem: StorageCleanProblemSchema, message: S.max(500) }),
  ]),
);

export const TEAM_STATES = words("disconnected connecting connected error");
export type TeamState = (typeof TEAM_STATES)[number];
export const TEAM_REASONS = words(
  "unauthorized account_disabled unreachable rate_limited budget_exceeded not_configured gateway_error empty_catalog renewal_throttled other",
);
export type TeamReason = (typeof TEAM_REASONS)[number];
export const GATEWAY_AUTH_NEEDED_REASONS = words("unauthorized account_disabled");
export type GatewayAuthNeededReason = (typeof GATEWAY_AUTH_NEEDED_REASONS)[number];
export const GATEWAY_AUTH_NEEDED_SOURCES = words("refresh inference");
export type GatewayAuthNeededSource = (typeof GATEWAY_AUTH_NEEDED_SOURCES)[number];
export const GatewayAuthNeededSchema = obj({
  reason: z.enum(GATEWAY_AUTH_NEEDED_REASONS),
  source: z.enum(GATEWAY_AUTH_NEEDED_SOURCES),
});
export type GatewayAuthNeeded = z.infer<typeof GatewayAuthNeededSchema>;
export const TeamModelSummarySchema = obj({
  ...fields("id ref name vendor vendorName", S),
  contextWindow: Pos,
  efforts: arr(S),
});
export type TeamModelSummary = z.infer<typeof TeamModelSummarySchema>;
export const TeamStatusSchema = obj({
  state: z.enum(TEAM_STATES),
  ...fields("sub label syncedAt", S.nullable()),
  tokenId: Pos.nullable(),
  reason: z.enum(TEAM_REASONS).nullable(),
  models: arr(TeamModelSummarySchema),
});
export type TeamStatus = z.infer<typeof TeamStatusSchema>;
export const teamStatus = cm("_cycle/team/status", D, TeamStatusSchema);
export const teamRefresh = cm("_cycle/team/refresh", obj({ force: BO }), TeamStatusSchema);

export const TERMINAL_LIMITS = {
  input: 64 * 1024,
  cols: { min: 2, max: 1000 },
  rows: { min: 1, max: 500 },
} as const;
const [TermId, Cols, Rows] = [S.min(1).max(200), I.min(2).max(1000), I.min(1).max(500)];
export const TerminalInfoSchema = obj({
  ...fields("terminalId sessionId title", S),
  ...fields("cols rows", I),
  status: zEnum("running exited"),
  exitCode: I.nullable().optional(),
});
export type TerminalInfo = z.infer<typeof TerminalInfoSchema>;
export const TerminalAttachedSchema = obj({ terminal: TerminalInfoSchema, screen: S, seq: N0 });
export type TerminalAttached = z.infer<typeof TerminalAttachedSchema>;
export const terminalCreate = cm(
  "_cycle/terminal/create",
  obj({ sessionId: S, cols: Cols, rows: Rows, actionId: SO }),
  TerminalAttachedSchema,
);
export const terminalList = cm(
  "_cycle/terminal/list",
  obj({ sessionId: S }),
  obj({ terminals: arr(TerminalInfoSchema) }),
);
export const terminalAttach = cm(
  "_cycle/terminal/attach",
  obj({ terminalId: TermId }),
  TerminalAttachedSchema,
);
export const terminalDetach = cm("_cycle/terminal/detach", obj({ terminalId: TermId }), D);
export const terminalInput = cm(
  "_cycle/terminal/input",
  obj({ terminalId: TermId, data: S.max(TERMINAL_LIMITS.input) }),
  D,
);
export const terminalResize = cm(
  "_cycle/terminal/resize",
  obj({ terminalId: TermId, cols: Cols, rows: Rows }),
  D,
);
export const terminalClose = cm("_cycle/terminal/close", obj({ terminalId: TermId }), D);
export const TERMINAL_NOTIFICATIONS = {
  output: "_cycle/terminal/output",
  reset: "_cycle/terminal/reset",
  changed: "_cycle/terminal/changed",
} as const;
export const TerminalOutputSchema = obj({ terminalId: S, seq: Pos, data: S });
export type TerminalOutput = z.infer<typeof TerminalOutputSchema>;
export const TerminalResetSchema = obj({
  ...fields("terminalId screen", S),
  seq: N0,
  ...fields("cols rows", I),
});
export type TerminalReset = z.infer<typeof TerminalResetSchema>;
export const TerminalChangedSchema = obj({ sessionId: S, terminals: arr(TerminalInfoSchema) });
export type TerminalChanged = z.infer<typeof TerminalChangedSchema>;

export const VaultKeySchema = S.max(128).regex(VARIABLE_NAME);
export const VAULT_VALUE_MAX = 8192;
export const VaultValueSchema = S.max(VAULT_VALUE_MAX).refine(
  (v) => !/[\n\r\0]/.test(v),
  "A value is one line",
);
export const vaultList = cm("_cycle/vault/list", D, obj({ items: arr(obj({ key: S })) }));
export const vaultSet = cm(
  "_cycle/vault/set",
  obj({ key: VaultKeySchema, value: VaultValueSchema }),
  D,
);
export const vaultRemove = cm("_cycle/vault/remove", obj({ key: VaultKeySchema }), D);

const SecretName = S.min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
export const ConnectorNameSchema = S.regex(/^[a-z0-9_-]{1,32}$/);
export const ConnectorTransportSchema = z.discriminatedUnion("type", [
  obj({ type: lit("http"), url: S.min(1).max(2048) }),
  obj({ type: lit("stdio"), command: Path4k, args: arr(Rel).max(64), cwd: Path4k.optional() }),
]);
export type ConnectorTransport = z.infer<typeof ConnectorTransportSchema>;
export const ConnectorAuthSchema = z.discriminatedUnion("type", [
  obj({ type: lit("none") }),
  obj({
    type: lit("oauth"),
    clientId: S.min(1).max(512).optional(),
    scopes: arr(S.min(1).max(256)).max(32).optional(),
  }),
]);
export type ConnectorAuth = z.infer<typeof ConnectorAuthSchema>;
export const ConnectorErrorReasonSchema = zEnum("unreachable auth_failed spawn_failed protocol");
export type ConnectorErrorReason = z.infer<typeof ConnectorErrorReasonSchema>;
export const ConnectorStatusSchema = obj({
  state: zEnum("ready needs_auth disabled error"),
  reason: ConnectorErrorReasonSchema.optional(),
});
export type ConnectorStatus = z.infer<typeof ConnectorStatusSchema>;
export const ConnectorOriginSchema = obj({
  type: lit("plugin"),
  ...fields("agentId pluginId server", S),
  pluginName: SO,
});
export type ConnectorOrigin = z.infer<typeof ConnectorOriginSchema>;
export const ConnectorSchema = obj({
  id: S,
  name: ConnectorNameSchema,
  ...fields("enabled authorized", B),
  transport: ConnectorTransportSchema,
  auth: ConnectorAuthSchema,
  secrets: obj(fields("headers env", arr(S))),
  status: ConnectorStatusSchema,
  origin: ConnectorOriginSchema.optional(),
  requires: arr(S).optional(),
});
export type Connector = z.infer<typeof ConnectorSchema>;
export const ConnectorSecretsSchema = obj(
  fields("headers env", z.record(SecretName, S.max(8192).nullable()).optional()),
);
export type ConnectorSecrets = z.infer<typeof ConnectorSecretsSchema>;
const OneConn = obj({ connector: ConnectorSchema });
export const connectorsList = cm(
  "_cycle/connectors/list",
  D,
  obj({ connectors: arr(ConnectorSchema) }),
);
export const connectorsAdd = cm(
  "_cycle/connectors/add",
  obj({
    name: ConnectorNameSchema,
    enabled: BO,
    transport: ConnectorTransportSchema,
    auth: ConnectorAuthSchema,
    secrets: ConnectorSecretsSchema.optional(),
  }),
  OneConn,
);
export const connectorsUpdate = cm(
  "_cycle/connectors/update",
  obj({
    id: Id64,
    name: ConnectorNameSchema.optional(),
    enabled: BO,
    transport: ConnectorTransportSchema.optional(),
    auth: ConnectorAuthSchema.optional(),
    secrets: ConnectorSecretsSchema.optional(),
  }),
  OneConn,
);
export const connectorsRemove = cm("_cycle/connectors/remove", obj({ id: Id64 }), D);
export const connectorsAuthStart = cm(
  "_cycle/connectors/auth/start",
  obj({ id: Id64, redirectUri: S.min(1).max(2048) }),
  obj(fields("flowId authorizationUrl", S)),
);
export const connectorsAuthFinish = cm(
  "_cycle/connectors/auth/finish",
  obj({
    flowId: Id64,
    code: Path4k.optional(),
    state: S.min(1).max(512).optional(),
    error: S.min(1).max(256).optional(),
  }),
  OneConn,
);
export const connectorsAuthClear = cm("_cycle/connectors/auth/clear", obj({ id: Id64 }), OneConn);
export const CONNECTORS_CHANGED = "_cycle/connectors_changed";

const [PluginId, SourceId, Ack] = [S.min(1).max(512), S.min(1).max(256), lit(true)];
export const PluginSourceKindSchema = zEnum("builtin git directory url other");
export type PluginSourceKind = z.infer<typeof PluginSourceKindSchema>;
export const PluginSourceSchema = obj({
  ...fields("agentId id name", S),
  kind: PluginSourceKindSchema,
  location: SO,
  removable: B,
});
export type PluginSource = z.infer<typeof PluginSourceSchema>;
export const PluginContentsSchema = obj(fields("skills commands agents hooks mcpServers", N0));
export type PluginContents = z.infer<typeof PluginContentsSchema>;
export const PluginServerSchema = obj({ name: S, by: zEnum("cycle agent"), connectorId: SO });
export type PluginServer = z.infer<typeof PluginServerSchema>;
export const PluginScopeSchema = zEnum("user project");
export type PluginScope = z.infer<typeof PluginScopeSchema>;
export const PluginSchema = obj({
  ...fields("agentId id name sourceId", S),
  ...fields("description version", SO),
  installed: B,
  ...fields("enabled builtin", BO),
  scope: PluginScopeSchema.optional(),
  contents: PluginContentsSchema.optional(),
  servers: arr(PluginServerSchema).optional(),
  icon: S.max(100_000).startsWith("data:image/").optional(),
});
export type Plugin = z.infer<typeof PluginSchema>;
export const PluginFailureReasonSchema = zEnum(
  "not_found needs_command unavailable timeout failed",
);
export type PluginFailureReason = z.infer<typeof PluginFailureReasonSchema>;
const OnePlug = obj({ plugin: PluginSchema });
export const PLUGINS_PAGE_DEFAULT = 50;
export const PLUGINS_PAGE_MAX = 200;
export const pluginsList = cm(
  "_cycle/plugins/list",
  obj({ agentId: Id64 }),
  obj({ sources: arr(PluginSourceSchema), plugins: arr(PluginSchema) }),
);
export const pluginsAvailable = cm(
  "_cycle/plugins/available",
  obj({
    agentId: Id64,
    sourceId: SourceId.optional(),
    query: S.max(256).optional(),
    cursor: S.max(64).optional(),
    limit: I.min(1).max(PLUGINS_PAGE_MAX).optional(),
  }),
  obj({ plugins: arr(PluginSchema), nextCursor: SO, total: N0 }),
);
export const pluginsInstall = cm(
  "_cycle/plugins/install",
  obj({ agentId: Id64, id: PluginId, acknowledged: Ack }),
  OnePlug,
);
export const pluginsUninstall = cm(
  "_cycle/plugins/uninstall",
  obj({ agentId: Id64, id: PluginId }),
  D,
);
export const pluginsUpdate = cm(
  "_cycle/plugins/update",
  obj({ agentId: Id64, id: PluginId }),
  obj({ plugin: PluginSchema, updated: B }),
);
export const pluginsSetEnabled = cm(
  "_cycle/plugins/set_enabled",
  obj({ agentId: Id64, id: PluginId, enabled: B }),
  OnePlug,
);
export const pluginSourcesAdd = cm(
  "_cycle/plugins/sources/add",
  obj({ agentId: Id64, location: S.min(1).max(2048), acknowledged: Ack }),
  obj({ source: PluginSourceSchema }),
);
export const pluginSourcesRemove = cm(
  "_cycle/plugins/sources/remove",
  obj({ agentId: Id64, id: SourceId }),
  D,
);
export const pluginSourcesRefresh = cm(
  "_cycle/plugins/sources/refresh",
  obj({ agentId: Id64, id: SourceId.optional() }),
  D,
);
export const PLUGINS_CHANGED = "_cycle/plugins_changed";
export const PluginsChangedSchema = obj({ agentId: S });

export const PROVIDER_APIS = words("openai-completions openai-responses anthropic-messages");
export type ProviderApi = (typeof PROVIDER_APIS)[number];
export const CUSTOM_PROVIDER_KIND = "custom";
export const ProviderApiSchema = z.enum(PROVIDER_APIS);
export const ProviderModelSchema = obj({
  id: S.min(1).max(200),
  name: S.max(200),
  ...fields("reasoning images", B),
  ...fields("contextWindow maxTokens", Pos),
});
export type ProviderModel = z.infer<typeof ProviderModelSchema>;
export type ProviderKind = { id: string; name: string };
export const ModelProviderSchema = obj({
  ...fields("id name kind", S),
  api: ProviderApiSchema.nullable(),
  baseUrl: S.nullable(),
  hasKey: B,
  models: arr(ProviderModelSchema),
});
export type ModelProvider = z.infer<typeof ModelProviderSchema>;
export const ModelProviderDraftSchema = obj({
  id: SO,
  name: S.max(200),
  kind: S.min(1).max(100),
  api: ProviderApiSchema.nullable(),
  baseUrl: S.max(2048).nullable(),
  apiKey: Rel.optional(),
  models: arr(ProviderModelSchema).max(200),
});
export type ModelProviderDraft = z.input<typeof ModelProviderDraftSchema>;
export const providersList = cm(
  "_cycle/providers/list",
  D,
  obj({ providers: arr(ModelProviderSchema), kinds: arr(obj(fields("id name", S))) }),
);
export const providersCatalog = cm(
  "_cycle/providers/catalog",
  obj({ kind: S.min(1).max(100) }),
  obj({ models: arr(ProviderModelSchema) }),
);
export const providersSave = cm(
  "_cycle/providers/save",
  obj({ provider: ModelProviderDraftSchema }),
  obj({ provider: ModelProviderSchema }),
);
export const providersRemove = cm("_cycle/providers/remove", obj({ id: S.min(1) }), D);
