import {
  client as acpClient,
  type ClientContext,
  type ContentBlock,
  methods,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2";
import {
  AGENT_AUTH_COMPLETED,
  AGENT_SETUP_CHANGED,
  type AgentAuthCompleted,
  AgentAuthCompletedSchema,
  type AgentAuthMode,
  type AgentAuthStartResult,
  type AgentRuntimePatchValue,
  AgentSetupChangedSchema,
  type AgentSetupSnapshot,
  agentAuthCancel,
  agentAuthLogout,
  agentAuthStart,
  agentAuthSubmit,
  agentDefaultsRead,
  agentDefaultsSet,
  agentPrewarm,
  agentSetupRead,
  agentSetupSetRuntime,
  agentsList,
  CONNECTORS_CHANGED,
  type Connector,
  type ConnectorAuth,
  type ConnectorSecrets,
  type ConnectorTransport,
  CYCLE_PROTOCOL_VERSION,
  CycleErrorCode,
  type CycleMethod,
  connectorsAdd,
  connectorsAuthClear,
  connectorsAuthFinish,
  connectorsAuthStart,
  connectorsList,
  connectorsRemove,
  connectorsUpdate,
  type DaemonUpdateState,
  DaemonUpdateStateSchema,
  DOC_CHANGED,
  type DocChanged,
  DocChangedSchema,
  daemonUpdateRead,
  diffFile,
  diffStatus,
  docComment,
  docRead,
  type FolderList,
  type FsReadScope,
  filesSearch,
  foldersList,
  fsList,
  fsRead,
  type GatewayAuthNeeded,
  GatewayAuthNeededSchema,
  type GatewaySetParams,
  type GatewayStatus,
  gatewayClear,
  gatewaySet,
  gatewayStatus,
  gitBranches,
  META,
  type ModelProvider,
  type ModelProviderDraft,
  NOTIFICATIONS,
  type ParamsOf,
  PLAN_USAGE_CHANGED,
  PLUGINS_CHANGED,
  type PlanUsage,
  PlanUsageChangedSchema,
  type Plugin,
  type PluginSource,
  PluginsChangedSchema,
  type ProviderKind,
  type ProviderModel,
  planUsageRead,
  pluginSourcesAdd,
  pluginSourcesRefresh,
  pluginSourcesRemove,
  pluginsAvailable,
  pluginsInstall,
  pluginsList,
  pluginsSetEnabled,
  pluginsUninstall,
  pluginsUpdate,
  promptAckReturn,
  promptDequeue,
  providersCatalog,
  providersList,
  providersRemove,
  providersSave,
  type ResultOf,
  type SessionOrigin,
  type SessionPageOptions,
  type StorageAgent,
  type StorageCleanProblem,
  seqOf,
  sessionArchive,
  sessionDismissBackground,
  sessionMarkRead,
  sessionSetTitle,
  sessionStopSubagent,
  sessionUnarchive,
  storageClean,
  storageRead,
  TERMINAL_NOTIFICATIONS,
  type TeamStatus,
  type TerminalAttached,
  TerminalChangedSchema,
  type TerminalInfo,
  type TerminalOutput,
  TerminalOutputSchema,
  type TerminalReset,
  TerminalResetSchema,
  type Trust,
  teamRefresh,
  teamStatus,
  terminalAttach,
  terminalClose,
  terminalCreate,
  terminalDetach,
  terminalInput,
  terminalList,
  terminalResize,
  trustRead,
  trustSet,
  tsOf,
  vaultList,
  vaultRemove,
  vaultSet,
  type WorktreeContextParams,
  type WorktreeContextResultFor,
  type WorktreeGitParams,
  type WorktreeGitResultFor,
  type WorktreeRequest,
  type WorktreeResult,
  WorktreeResultSchema,
  type WorktreeVerifyParams,
  type WorktreeVerifyResult,
  worktreeContext,
  worktreeGit,
  worktreeVerify,
} from "@cycle/protocol";
import type { Channel } from "./transport.ts";

const RESOURCE_NOT_FOUND = -32002;

const UNSUPPORTED_VERSION = -32022;

export class ProtocolMismatchError extends Error {
  readonly code = UNSUPPORTED_VERSION;
  constructor(
    readonly supported: string[],
    readonly requested: string,
    options?: { cause?: unknown },
  ) {
    super(
      `The daemon speaks Cycle protocol ${supported.join(" or ") || "an unknown version"}; this client speaks ${requested}.`,
      options,
    );
    this.name = "ProtocolMismatchError";
  }
}

const isSessionGone = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === RESOURCE_NOT_FOUND;

const isLogUnavailable = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === CycleErrorCode.LogUnavailable;

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "closed";

export type PermissionAnswer = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

export type ElicitationAnswer =
  | { action: "accept"; content: Record<string, unknown> }
  | { action: "decline" }
  | { action: "cancel" };

export type ClientEvents = {
  elicitation?: (
    sessionId: string,
    request: Record<string, unknown>,
    requestId: string | undefined,
  ) => Promise<ElicitationAnswer>;
  update?: (
    sessionId: string,
    update: SessionUpdate,
    seq: number | undefined,
    at: number | undefined,
  ) => void;
  permission?: (
    sessionId: string,
    request: Record<string, unknown>,
    requestId: string | undefined,
  ) => Promise<PermissionAnswer>;
  resolved?: (sessionId: string, requestId: string | number, outcome: unknown) => void;
  listChanged?: () => void;
  connectorsChanged?: () => void;
  providersChanged?: () => void;
  teamChanged?: () => void;
  gatewayAuthNeeded?: (event: GatewayAuthNeeded) => void;
  daemonUpdate?: (state: DaemonUpdateState) => void;
  pluginsChanged?: (agentId: string) => void;
  defaultsChanged?: (agent: string) => void;
  agentSetupChanged?: (agent: string, revision?: number) => void;
  agentAuthCompleted?: (completed: AgentAuthCompleted) => void;
  planUsage?: (agent: string, usage: PlanUsage) => void;
  docChanged?: (changed: DocChanged) => void;
  terminalOutput?: (output: TerminalOutput) => void;
  terminalReset?: (reset: TerminalReset) => void;
  terminalsChanged?: (sessionId: string, terminals: TerminalInfo[]) => void;
  gone?: (sessionId: string) => void;
  unreadable?: (sessionId: string, error: unknown) => void;
  resumed?: (sessionId: string, pending: string[] | undefined) => void;
  connection?: (state: ConnectionState, error?: unknown) => void;
};

export type ClientOptions = {
  connect: () => Promise<Channel>;
  events?: ClientEvents;
  ackReturns?: boolean;
  protocolVersion?: string;
  appVersion?: string;
  backoff?: { first: number; max: number };
  promptWaitMs?: number;
  name?: string;
};

export type SessionRow = {
  sessionId: string;
  cwd: string;
  updatedAt?: string | null;
  _meta?: Record<string, unknown> | null;
};

export type NewSessionParams = {
  cwd: string;
  agent?: string;
  config?: Record<string, string>;
  mcpServers?: unknown[];
  environment?: unknown;
  worktree?: WorktreeRequest;
  origin?: SessionOrigin;
  plugins?: string[];
};

export type NewSessionResult = {
  sessionId: string;
  worktree?: WorktreeResult;
};

export class CycleClient {
  readonly #options: ClientOptions;
  readonly #events: ClientEvents;
  readonly #watched = new Map<string, { cwd: string; lastSeq: number; replayed: boolean }>();
  #agent: ClientContext | undefined;
  #channel: Channel | undefined;
  #closing = false;
  #state: ConnectionState = "closed";
  #reconnecting: Promise<void> | undefined;
  #capabilities: Record<string, unknown> = {};
  #serverVersion: string | undefined;

  constructor(options: ClientOptions) {
    this.#options = options;
    this.#events = options.events ?? {};
  }

  get state(): ConnectionState {
    return this.#state;
  }

  get serverVersion(): string | undefined {
    return this.#serverVersion;
  }

  get capabilities(): Record<string, unknown> {
    return this.#capabilities;
  }

  async start(): Promise<void> {
    this.#setState("connecting");
    try {
      await this.#connectOnce();
    } catch (error) {
      this.#setState("closed", error);
      throw error;
    }
    this.#setState("connected");
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#channel?.close();
    this.#setState("closed");
  }

  async agents(): Promise<ResultOf<typeof agentsList>> {
    return this.#call(agentsList, {});
  }

  async agentDefaults(agent: string): Promise<Record<string, string>> {
    return (await this.#call(agentDefaultsRead, { agent })).config;
  }

  async setAgentDefaults(agent: string, config: Record<string, string>): Promise<void> {
    await this.#call(agentDefaultsSet, { agent, config });
  }

  async readAgentSetup(
    agent: string,
    options?: { refreshUsage?: boolean; forceRefresh?: boolean },
  ): Promise<AgentSetupSnapshot> {
    return (await this.#call(agentSetupRead, {
      agent,
      ...(options?.refreshUsage !== undefined ? { refreshUsage: options.refreshUsage } : {}),
      ...(options?.forceRefresh !== undefined ? { forceRefresh: options.forceRefresh } : {}),
    })) as AgentSetupSnapshot;
  }

  async setAgentRuntimeSettings(
    agent: string,
    patch: Record<string, AgentRuntimePatchValue>,
    expectedRevision: number,
  ): Promise<ResultOf<typeof agentSetupSetRuntime>> {
    return this.#call(agentSetupSetRuntime, { agent, patch, expectedRevision });
  }

  async prewarmAgent(agent: string): Promise<void> {
    await this.#call(agentPrewarm, { agent });
  }

  async startAgentAuth(agent: string, mode?: AgentAuthMode): Promise<AgentAuthStartResult> {
    return this.#call(agentAuthStart, {
      agent,
      ...(mode !== undefined ? { mode } : {}),
    });
  }

  async submitAgentAuth(flowId: string, code: string): Promise<{ ok: true }> {
    return this.#call(agentAuthSubmit, { flowId, code });
  }

  async cancelAgentAuth(flowId: string): Promise<void> {
    await this.#call(agentAuthCancel, { flowId });
  }

  async logoutAgent(agent: string): Promise<void> {
    await this.#call(agentAuthLogout, { agent });
  }

  async listSessions(): Promise<SessionRow[]> {
    const rows: SessionRow[] = [];
    for await (const page of this.sessionPages()) {
      for (const row of page.sessions) rows.push(row);
    }
    return rows;
  }

  async *sessionPages(
    options: SessionPageOptions & { cwd?: string } = {},
  ): AsyncGenerator<{ sessions: SessionRow[]; hasMore: boolean }> {
    const api = this.#api();
    const { cwd, ...page } = options;
    const paged = this.capabilities.sessionListPages === true;
    if (
      !paged &&
      (cwd !== undefined ||
        page.agent !== undefined ||
        page.createdFrom !== undefined ||
        page.createdBefore !== undefined)
    )
      throw new Error("This daemon does not support session list filters");
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const answer = await api.request(methods.agent.session.list, {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        _meta: { [META.onlyPrompted]: true, ...(paged ? { [META.page]: page } : {}) },
      });
      cursor = answer.nextCursor ?? undefined;
      if (cursor !== undefined) {
        if (seen.has(cursor)) throw new Error("The daemon repeated a session list cursor");
        seen.add(cursor);
      }
      yield { sessions: answer.sessions, hasMore: cursor !== undefined };
    } while (cursor !== undefined);
  }

  async createSession(params: NewSessionParams): Promise<NewSessionResult> {
    const meta: Record<string, unknown> = {};
    if (params.agent !== undefined) meta[META.agent] = params.agent;
    if (params.config !== undefined) meta[META.config] = params.config;
    if (params.origin !== undefined) meta[META.origin] = params.origin;
    if (params.environment !== undefined) {
      if (this.#capabilities.environments !== true)
        throw new Error("This daemon is too old to take an environment");
      const secrets = (params.environment as { secrets?: unknown[] } | null)?.secrets;
      if (Array.isArray(secrets) && secrets.length > 0 && this.#capabilities.vault !== true)
        throw new Error("This daemon is too old to keep secrets");
      meta[META.environment] = params.environment;
    }
    if (params.plugins !== undefined && params.plugins.length > 0) {
      if (this.#capabilities.sessionPlugins !== true)
        throw new Error("This daemon is too old to load session plugins");
      meta[META.plugins] = params.plugins;
    }
    if (params.worktree !== undefined) {
      if (this.#capabilities.worktrees !== true)
        throw new Error("This daemon is too old to make a worktree");
      if (params.worktree.detach === true && this.#capabilities.worktreeExec !== true)
        throw new Error("This daemon is too old to make a detached worktree");
      meta[META.worktree] = params.worktree;
    }
    const answer = (await this.#request(methods.agent.session.new, {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      _meta: meta,
    })) as { sessionId: string; _meta?: Record<string, unknown> | null };
    const parsedWorktree = WorktreeResultSchema.safeParse(answer._meta?.[META.worktree]);
    return {
      sessionId: answer.sessionId,
      ...(parsedWorktree.success ? { worktree: parsedWorktree.data } : {}),
    };
  }

  async newSession(params: NewSessionParams): Promise<string> {
    return (await this.createSession(params)).sessionId;
  }

  async watch(sessionId: string, cwd: string): Promise<void> {
    const entry = this.#watched.get(sessionId) ?? { cwd, lastSeq: 0, replayed: false };
    this.#watched.set(sessionId, entry);
    try {
      await this.#attach(sessionId, entry);
    } catch (error) {
      if (isSessionGone(error) || isLogUnavailable(error)) this.#watched.delete(sessionId);
      throw error;
    }
  }

  unwatch(sessionId: string): void {
    this.#watched.delete(sessionId);
  }

  async prompt(
    sessionId: string,
    content: ContentBlock[],
    options: { steer?: boolean; promptSuggestions?: boolean } = {},
  ): Promise<string> {
    await this.#untilConnected(this.#options.promptWaitMs ?? 30_000);
    const meta = {
      ...(options.steer === true ? { [META.steer]: true } : {}),
      ...(options.promptSuggestions !== undefined
        ? { [META.promptSuggestions]: options.promptSuggestions }
        : {}),
    };
    const answer = (await this.#request(methods.agent.session.prompt, {
      sessionId,
      prompt: content,
      ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
    })) as { messageId: string };
    return answer.messageId;
  }

  async ackReturn(sessionId: string, returnId: string): Promise<boolean> {
    return (await this.#call(promptAckReturn, { sessionId, returnId })).acknowledged;
  }

  async dequeue(sessionId: string, queueId: string): Promise<unknown[]> {
    return (await this.#call(promptDequeue, { sessionId, queueId })).prompt;
  }

  async searchFiles(
    where: string | { cwd: string },
    query: string,
    limit?: number,
  ): Promise<ResultOf<typeof filesSearch>> {
    return this.#call(filesSearch, {
      ...(typeof where === "string" ? { sessionId: where } : { cwd: where.cwd }),
      query,
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  #canShowFiles(): void {
    if (this.#capabilities.fs !== true) throw new Error("This daemon is too old to show files");
  }

  async listFiles(sessionId: string, path: string): Promise<ResultOf<typeof fsList>> {
    this.#canShowFiles();
    return this.#call(fsList, { sessionId, path });
  }

  #canComment(): void {
    if (this.#capabilities.docs !== true)
      throw new Error("This daemon is too old to comment on documents");
  }

  async docRead(sessionId: string, path: string): Promise<ResultOf<typeof docRead>> {
    this.#canComment();
    return this.#call(docRead, { sessionId, path });
  }

  async docComment(params: ParamsOf<typeof docComment>): Promise<ResultOf<typeof docComment>> {
    this.#canComment();
    return this.#call(docComment, params);
  }

  async readFile(
    sessionId: string,
    path: string,
    offset?: number,
    scope?: FsReadScope,
  ): Promise<ResultOf<typeof fsRead>> {
    this.#canShowFiles();
    return this.#call(fsRead, {
      sessionId,
      path,
      ...(offset !== undefined ? { offset } : {}),
      ...(scope === "artifact" ? { scope } : {}),
    });
  }

  async workspaceStatus(sessionId: string): Promise<ResultOf<typeof diffStatus>> {
    if (this.#capabilities.diff !== true) throw new Error("This daemon is too old to show changes");
    return this.#call(diffStatus, { sessionId });
  }

  async workspaceFile(sessionId: string, path: string): Promise<ResultOf<typeof diffFile>> {
    if (this.#capabilities.diff !== true) throw new Error("This daemon is too old to show changes");
    return this.#call(diffFile, { sessionId, path });
  }

  async listFolders(path?: string, hidden?: boolean): Promise<FolderList> {
    if (this.#capabilities.folders !== true)
      throw new Error("This daemon is too old to list its folders");
    return this.#call(foldersList, {
      ...(path !== undefined ? { path } : {}),
      ...(hidden === true ? { hidden } : {}),
    });
  }

  async readTrust(path: string): Promise<Trust> {
    if (this.#capabilities.trust !== true)
      throw new Error("This daemon is too old to keep folder trust");
    return this.#call(trustRead, { path });
  }

  async readPlanUsage(): Promise<Record<string, PlanUsage>> {
    if (this.#capabilities.planUsage !== true) return {};
    return (await this.#call(planUsageRead, {})).agents as Record<string, PlanUsage>;
  }

  async readDaemonUpdate(): Promise<DaemonUpdateState | undefined> {
    if (this.#capabilities.selfUpdate !== true) return undefined;
    return await this.#call(daemonUpdateRead, {});
  }

  async readStorage(): Promise<StorageAgent[]> {
    if (this.#capabilities.storage !== true) return [];
    return (await this.#call(storageRead, {})).agents as StorageAgent[];
  }

  async cleanStorage(
    agent: string,
  ): Promise<
    | { cleaned: true; freedBytes: number }
    | { cleaned: false; problem: StorageCleanProblem; message: string }
  > {
    if (this.#capabilities.storage !== true)
      throw new Error("This daemon is too old to clean up storage");
    return this.#call(storageClean, { agent });
  }

  async setTrust(path: string, trusted: boolean): Promise<Trust> {
    if (this.#capabilities.trust !== true)
      throw new Error("This daemon is too old to keep folder trust");
    return this.#call(trustSet, { path, trusted });
  }

  #connectors(): void {
    if (this.#capabilities.connectors !== true)
      throw new Error("This daemon is too old to keep connectors");
  }

  async listConnectors(): Promise<Connector[]> {
    this.#connectors();
    return (await this.#call(connectorsList, {})).connectors;
  }

  async addConnector(params: {
    name: string;
    enabled?: boolean;
    transport: ConnectorTransport;
    auth: ConnectorAuth;
    secrets?: ConnectorSecrets;
  }): Promise<Connector> {
    this.#connectors();
    return (await this.#call(connectorsAdd, params)).connector;
  }

  async updateConnector(params: {
    id: string;
    name?: string;
    enabled?: boolean;
    transport?: ConnectorTransport;
    auth?: ConnectorAuth;
    secrets?: ConnectorSecrets;
  }): Promise<Connector> {
    this.#connectors();
    return (await this.#call(connectorsUpdate, params)).connector;
  }

  async removeConnector(id: string): Promise<void> {
    this.#connectors();
    await this.#call(connectorsRemove, { id });
  }

  async startConnectorAuth(
    id: string,
    redirectUri: string,
  ): Promise<ResultOf<typeof connectorsAuthStart>> {
    this.#connectors();
    return this.#call(connectorsAuthStart, { id, redirectUri });
  }

  async finishConnectorAuth(params: {
    flowId: string;
    code?: string;
    state?: string;
    error?: string;
  }): Promise<Connector> {
    this.#connectors();
    return (await this.#call(connectorsAuthFinish, params)).connector;
  }

  async clearConnectorAuth(id: string): Promise<Connector> {
    this.#connectors();
    return (await this.#call(connectorsAuthClear, { id })).connector;
  }

  async listProviders(): Promise<{ providers: ModelProvider[]; kinds: ProviderKind[] }> {
    return this.#call(providersList, {});
  }

  async providerCatalog(kind: string): Promise<ProviderModel[]> {
    return (await this.#call(providersCatalog, { kind })).models;
  }

  async saveProvider(provider: ModelProviderDraft): Promise<ModelProvider> {
    return (await this.#call(providersSave, { provider })).provider;
  }

  async removeProvider(id: string): Promise<void> {
    await this.#call(providersRemove, { id });
  }

  async teamStatus(): Promise<TeamStatus> {
    return this.#call(teamStatus, {});
  }

  async refreshTeamModels(options: { force?: boolean } = {}): Promise<TeamStatus> {
    return this.#call(teamRefresh, options.force === undefined ? {} : { force: options.force });
  }

  #vault(): void {
    if (this.#capabilities.vault !== true)
      throw new Error("This daemon is too old to keep a vault");
  }

  async listVault(): Promise<string[]> {
    this.#vault();
    return (await this.#call(vaultList, {})).items.map((item) => item.key);
  }

  async setVaultItem(key: string, value: string): Promise<void> {
    this.#vault();
    await this.#call(vaultSet, { key, value });
  }

  async removeVaultItem(key: string): Promise<void> {
    this.#vault();
    await this.#call(vaultRemove, { key });
  }

  async gatewayStatus(): Promise<GatewayStatus> {
    return this.#call(gatewayStatus, {});
  }

  async gatewaySet(params: GatewaySetParams): Promise<void> {
    await this.#call(gatewaySet, params);
  }

  async gatewayClear(): Promise<void> {
    await this.#call(gatewayClear, {});
  }

  get pluginAgents(): string[] {
    const agents = this.#capabilities.plugins;
    return Array.isArray(agents) ? agents.filter((a): a is string => typeof a === "string") : [];
  }

  #plugins(agentId: string): void {
    if (!this.pluginAgents.includes(agentId))
      throw new Error("This daemon is too old to keep plugins, or this agent has none");
  }

  async listPlugins(agentId: string): Promise<{ sources: PluginSource[]; plugins: Plugin[] }> {
    this.#plugins(agentId);
    return this.#call(pluginsList, { agentId });
  }

  async availablePlugins(params: {
    agentId: string;
    sourceId?: string;
    query?: string;
    cursor?: string;
    limit?: number;
  }): Promise<{ plugins: Plugin[]; nextCursor?: string | undefined; total: number }> {
    this.#plugins(params.agentId);
    return this.#call(pluginsAvailable, params);
  }

  async installPlugin(agentId: string, id: string): Promise<Plugin> {
    this.#plugins(agentId);
    return (await this.#call(pluginsInstall, { agentId, id, acknowledged: true })).plugin;
  }

  async uninstallPlugin(agentId: string, id: string): Promise<void> {
    this.#plugins(agentId);
    await this.#call(pluginsUninstall, { agentId, id });
  }

  async updatePlugin(agentId: string, id: string): Promise<{ plugin: Plugin; updated: boolean }> {
    this.#plugins(agentId);
    return this.#call(pluginsUpdate, { agentId, id });
  }

  async setPluginEnabled(agentId: string, id: string, enabled: boolean): Promise<Plugin> {
    this.#plugins(agentId);
    return (await this.#call(pluginsSetEnabled, { agentId, id, enabled })).plugin;
  }

  async addPluginSource(agentId: string, location: string): Promise<PluginSource> {
    this.#plugins(agentId);
    return (await this.#call(pluginSourcesAdd, { agentId, location, acknowledged: true })).source;
  }

  async removePluginSource(agentId: string, id: string): Promise<void> {
    this.#plugins(agentId);
    await this.#call(pluginSourcesRemove, { agentId, id });
  }

  async refreshPluginSources(agentId: string, id?: string): Promise<void> {
    this.#plugins(agentId);
    await this.#call(pluginSourcesRefresh, { agentId, ...(id !== undefined ? { id } : {}) });
  }

  #canOpenTerminals(): void {
    if (this.#capabilities.terminal !== true)
      throw new Error("This daemon is too old to open terminals");
  }

  async createTerminal(
    sessionId: string,
    cols: number,
    rows: number,
    actionId?: string,
  ): Promise<TerminalAttached> {
    this.#canOpenTerminals();
    if (actionId === undefined) return this.#call(terminalCreate, { sessionId, cols, rows });
    if (this.#capabilities.environments !== true)
      throw new Error("This daemon is too old to run an environment's actions");
    return this.#call(terminalCreate, { sessionId, cols, rows, actionId });
  }

  async listTerminals(sessionId: string): Promise<TerminalInfo[]> {
    if (this.#capabilities.terminal !== true) return [];
    return (await this.#call(terminalList, { sessionId })).terminals;
  }

  async attachTerminal(terminalId: string): Promise<TerminalAttached> {
    this.#canOpenTerminals();
    return this.#call(terminalAttach, { terminalId });
  }

  async detachTerminal(terminalId: string): Promise<void> {
    await this.#call(terminalDetach, { terminalId });
  }

  async terminalInput(terminalId: string, data: string): Promise<void> {
    await this.#call(terminalInput, { terminalId, data });
  }

  async resizeTerminal(terminalId: string, cols: number, rows: number): Promise<void> {
    await this.#call(terminalResize, { terminalId, cols, rows });
  }

  async closeTerminal(terminalId: string): Promise<void> {
    await this.#call(terminalClose, { terminalId });
  }

  async cancel(sessionId: string): Promise<void> {
    await this.#api().notify(methods.agent.session.cancel, { sessionId } as never);
  }

  async setConfig(sessionId: string, configId: string, value: string): Promise<void> {
    await this.#request(methods.agent.session.setConfigOption, {
      sessionId,
      configId,
      type: "id",
      value,
    });
  }

  async rename(sessionId: string, title: string): Promise<void> {
    await this.#call(sessionSetTitle, { sessionId, title });
  }

  async markRead(sessionId: string, seq: number): Promise<void> {
    const ops = this.#capabilities.sessionOps;
    if (!Array.isArray(ops) || !ops.includes("markRead")) return;
    await this.#call(sessionMarkRead, { sessionId, seq });
  }

  get canStopSubagent(): boolean {
    const ops = this.#capabilities.sessionOps;
    return Array.isArray(ops) && ops.includes("stopSubagent");
  }

  async stopSubagent(sessionId: string, childId: string): Promise<boolean> {
    if (!this.canStopSubagent) return false;
    return (await this.#call(sessionStopSubagent, { sessionId, childId })).stopping;
  }

  async dismissBackground(sessionId: string, taskIds: string[]): Promise<number> {
    return (await this.#call(sessionDismissBackground, { sessionId, taskIds })).dismissed;
  }

  async archive(sessionId: string, archived = true): Promise<void> {
    if (archived) await this.#call(sessionArchive, { sessionId });
    else await this.#call(sessionUnarchive, { sessionId });
  }

  async gitBranches(cwd: string): Promise<ResultOf<typeof gitBranches>> {
    if (this.#capabilities.worktrees !== true)
      throw new Error("This daemon is too old to make a worktree");
    return this.#call(gitBranches, { cwd });
  }

  #canExecWorktree(): void {
    if (this.#capabilities.worktreeExec !== true)
      throw new Error("This daemon is too old to run worktree operations");
  }

  async worktreeVerify(params: WorktreeVerifyParams): Promise<WorktreeVerifyResult> {
    this.#canExecWorktree();
    return this.#call(worktreeVerify, params);
  }

  async worktreeGit<P extends WorktreeGitParams>(
    params: P,
  ): Promise<WorktreeGitResultFor<P["op"]>> {
    this.#canExecWorktree();
    return (await this.#call(worktreeGit, params)) as WorktreeGitResultFor<P["op"]>;
  }

  async worktreeContext<P extends WorktreeContextParams>(
    params: P,
  ): Promise<WorktreeContextResultFor<P["op"]>> {
    this.#canExecWorktree();
    return (await this.#call(worktreeContext, params)) as WorktreeContextResultFor<P["op"]>;
  }

  async delete(sessionId: string, options: { discardWorktree?: boolean } = {}): Promise<void> {
    try {
      await this.#request(methods.agent.session.delete, {
        sessionId,
        ...(options.discardWorktree === true
          ? { _meta: { [META.worktree]: { discard: true } } }
          : {}),
      });
    } catch (error) {
      if (isSessionGone(error)) this.unwatch(sessionId);
      throw error;
    }
    this.unwatch(sessionId);
  }

  #api(): ClientContext {
    if (this.#agent === undefined || this.#state !== "connected") {
      throw new Error("Not connected to the daemon");
    }
    return this.#agent;
  }

  async #call<M extends CycleMethod>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    return (await this.#request(method.name, params)) as ResultOf<M>;
  }

  async #untilConnected(ms: number): Promise<void> {
    if (this.#state !== "reconnecting") return;
    const reconnecting = this.#reconnecting;
    if (reconnecting === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    try {
      await Promise.race([reconnecting, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #request(method: string, params: unknown): Promise<unknown> {
    return this.#api().request(method as never, params as never);
  }

  async #attach(
    sessionId: string,
    entry: { cwd: string; lastSeq: number; replayed: boolean },
    api: ClientContext = this.#api(),
  ) {
    const replayFrom = entry.replayed
      ? { type: "_cycle.seq", after: entry.lastSeq }
      : { type: "start" };
    const answer = (await api.request(methods.agent.session.resume, {
      sessionId,
      cwd: entry.cwd,
      replayFrom,
    } as never)) as { _meta?: Record<string, unknown> | null } | undefined;
    const waiting = answer?._meta?.[META.pending];
    const wasAttached = entry.replayed;
    entry.replayed = true;
    if (wasAttached) {
      const ids =
        Array.isArray(waiting) && waiting.every((id) => typeof id === "string")
          ? (waiting as string[])
          : undefined;
      try {
        this.#events.resumed?.(sessionId, ids);
      } catch {}
    }
  }

  async #connectOnce(): Promise<void> {
    const channel = await this.#options.connect();
    if (this.#closing) {
      channel.close();
      throw new Error("The client was closed");
    }
    const app = acpClient({ name: this.#options.name ?? "cycle-client" })
      .onNotification(methods.client.session.update, ({ params }) => {
        this.#onUpdate(params.sessionId, params.update, seqOf(params._meta), tsOf(params._meta));
      })
      .onRequest(methods.client.elicitation.create, async ({ params }) => {
        const handler = this.#events.elicitation;
        const sessionId = (params as { sessionId?: string }).sessionId;
        const id = (params._meta as Record<string, unknown> | null | undefined)?.[META.requestId];
        if (handler === undefined || sessionId === undefined) return { action: "cancel" } as never;
        return (await handler(
          sessionId,
          params as unknown as Record<string, unknown>,
          typeof id === "string" ? id : undefined,
        )) as never;
      })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        const handler = this.#events.permission;
        const id = (params._meta as Record<string, unknown> | null | undefined)?.[META.requestId];
        const answer = handler
          ? await handler(
              params.sessionId,
              params as unknown as Record<string, unknown>,
              typeof id === "string" ? id : undefined,
            )
          : { outcome: "cancelled" as const };
        return { outcome: answer } as never;
      })
      .onNotification(
        NOTIFICATIONS.requestResolved,
        (p: unknown) => p as { sessionId: string; requestId: string | number; outcome: unknown },
        ({ params }) => this.#events.resolved?.(params.sessionId, params.requestId, params.outcome),
      )
      .onNotification(
        NOTIFICATIONS.agentDefaultsChanged,
        (p: unknown) => p as { agent: string },
        ({ params }) => this.#events.defaultsChanged?.(params.agent),
      )
      .onNotification(
        AGENT_SETUP_CHANGED,
        (p: unknown) => p,
        ({ params }) => {
          const told = AgentSetupChangedSchema.safeParse(params);
          if (told.success) {
            this.#events.agentSetupChanged?.(told.data.agent, told.data.revision);
          }
        },
      )
      .onNotification(
        AGENT_AUTH_COMPLETED,
        (p: unknown) => p,
        ({ params }) => {
          const told = AgentAuthCompletedSchema.safeParse(params);
          if (told.success) {
            this.#events.agentAuthCompleted?.(told.data);
          }
        },
      )
      .onNotification(
        DOC_CHANGED,
        (p: unknown) => p,
        ({ params }) => {
          const told = DocChangedSchema.safeParse(params);
          if (told.success) this.#events.docChanged?.(told.data);
        },
      )
      .onNotification(
        PLAN_USAGE_CHANGED,
        (p: unknown) => p,
        ({ params }) => {
          const told = PlanUsageChangedSchema.safeParse(params);
          if (told.success) this.#events.planUsage?.(told.data.agent, told.data.usage);
        },
      )
      .onNotification(
        TERMINAL_NOTIFICATIONS.output,
        (p: unknown) => p,
        ({ params }) => {
          const told = TerminalOutputSchema.safeParse(params);
          if (told.success) this.#events.terminalOutput?.(told.data);
        },
      )
      .onNotification(
        TERMINAL_NOTIFICATIONS.reset,
        (p: unknown) => p,
        ({ params }) => {
          const told = TerminalResetSchema.safeParse(params);
          if (told.success) this.#events.terminalReset?.(told.data);
        },
      )
      .onNotification(
        TERMINAL_NOTIFICATIONS.changed,
        (p: unknown) => p,
        ({ params }) => {
          const told = TerminalChangedSchema.safeParse(params);
          if (told.success)
            this.#events.terminalsChanged?.(told.data.sessionId, told.data.terminals);
        },
      )
      .onNotification(
        CONNECTORS_CHANGED,
        (p: unknown) => p as object,
        () => this.#events.connectorsChanged?.(),
      )
      .onNotification(
        NOTIFICATIONS.providersChanged,
        (p: unknown) => p as object,
        () => this.#events.providersChanged?.(),
      )
      .onNotification(
        NOTIFICATIONS.teamChanged,
        (p: unknown) => p as object,
        () => this.#events.teamChanged?.(),
      )
      .onNotification(
        NOTIFICATIONS.gatewayAuthNeeded,
        (p: unknown) => p,
        ({ params }) => {
          const told = GatewayAuthNeededSchema.safeParse(params);
          if (told.success) this.#events.gatewayAuthNeeded?.(told.data);
        },
      )
      .onNotification(
        NOTIFICATIONS.daemonUpdate,
        (p: unknown) => p,
        ({ params }) => {
          const told = DaemonUpdateStateSchema.safeParse(params);
          if (told.success) this.#events.daemonUpdate?.(told.data);
        },
      )
      .onNotification(
        PLUGINS_CHANGED,
        (p: unknown) => p,
        ({ params }) => {
          const told = PluginsChangedSchema.safeParse(params);
          if (told.success) this.#events.pluginsChanged?.(told.data.agentId);
        },
      )
      .onNotification(
        NOTIFICATIONS.sessionListChanged,
        (p: unknown) => p as object,
        () => this.#events.listChanged?.(),
      );
    const connection = app.connect(channel.stream);
    try {
      const answer = await connection.agent.request(methods.agent.initialize, {
        protocolVersion: 2,
        info: { name: this.#options.name ?? "cycle-client", version: "0.0.0" },
        capabilities: this.#events.elicitation !== undefined ? { elicitation: { form: {} } } : {},
        _meta: {
          [META.protocolVersion]: this.#options.protocolVersion ?? CYCLE_PROTOCOL_VERSION,
          ...(this.#options.ackReturns ? { [META.ackReturns]: true } : {}),
          ...(this.#events.daemonUpdate !== undefined ? { [META.updateNotify]: true } : {}),
          ...(this.#options.appVersion !== undefined
            ? { [META.appVersion]: this.#options.appVersion }
            : {}),
        },
      } as never);
      const info = (answer as { info?: { version?: unknown } }).info;
      this.#serverVersion = typeof info?.version === "string" ? info.version : undefined;
      this.#capabilities =
        ((answer as { _meta?: Record<string, unknown> })._meta?.[META.capabilities] as Record<
          string,
          unknown
        >) ?? {};
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === UNSUPPORTED_VERSION) {
        const data = (error as { data?: { supported?: unknown } }).data;
        const supported = Array.isArray(data?.supported)
          ? data.supported.filter((v): v is string => typeof v === "string")
          : [];
        if (supported.length > 0) {
          channel.close();
          throw new ProtocolMismatchError(
            supported,
            this.#options.protocolVersion ?? CYCLE_PROTOCOL_VERSION,
            { cause: error },
          );
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      const said = channel.diagnostics?.() ?? "";
      channel.close();
      if (said === "") throw error;
      throw new Error(said, { cause: error });
    }
    if (this.#closing) {
      channel.close();
      throw new Error("The client was closed");
    }
    this.#channel = channel;
    this.#agent = connection.agent;
    void connection.closed.then(() => this.#lost(channel));
  }

  #onUpdate(
    sessionId: string,
    update: SessionUpdate,
    seq: number | undefined,
    at: number | undefined,
  ): void {
    const entry = this.#watched.get(sessionId);
    const isRecord = seq !== undefined && update.sessionUpdate !== "replay_complete";
    if (isRecord && entry !== undefined) {
      if (seq <= entry.lastSeq) return;
      entry.lastSeq = seq;
    }
    this.#events.update?.(sessionId, update, seq, at);
  }

  #lost(channel: Channel): void {
    if (this.#closing || this.#channel !== channel) return;
    this.#agent = undefined;
    this.#channel = undefined;
    this.#setState("reconnecting");
    this.#reconnecting ??= this.#reconnect().finally(() => {
      this.#reconnecting = undefined;
    });
  }

  async #reconnect(): Promise<void> {
    const backoff = this.#options.backoff ?? { first: 250, max: 5_000 };
    let wait = backoff.first;
    while (!this.#closing) {
      try {
        await this.#connectOnce();
        const api = this.#agent;
        if (api === undefined) throw new Error("The connection was lost again");
        for (const [sessionId, entry] of [...this.#watched]) {
          if (this.#watched.get(sessionId) !== entry) continue;
          try {
            await this.#attach(sessionId, entry, api);
          } catch (error) {
            if (isLogUnavailable(error)) {
              this.#watched.delete(sessionId);
              this.#events.unreadable?.(sessionId, error);
              continue;
            }
            if (!isSessionGone(error)) throw error;
            this.#watched.delete(sessionId);
            this.#events.gone?.(sessionId);
          }
        }
        if (this.#closing) return;
        this.#setState("connected");
        return;
      } catch (error) {
        if (this.#closing) return;
        this.#agent = undefined;
        this.#channel?.close();
        this.#channel = undefined;
        this.#state = "reconnecting";
        this.#events.connection?.("reconnecting", error);
        await new Promise((resolve) => setTimeout(resolve, wait));
        wait = Math.min(wait * 2, backoff.max);
      }
    }
  }

  #setState(state: ConnectionState, error?: unknown): void {
    this.#state = state;
    this.#events.connection?.(state, error);
  }
}
