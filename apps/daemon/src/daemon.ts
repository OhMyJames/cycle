import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  type AgentContext,
  type ClientApp,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type McpServer,
  methods,
  type NewSessionRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionResponse,
  type SessionUpdate,
  type Stream,
} from "@agentclientprotocol/sdk/experimental/v2";
import { type AgentDefinition, loginCommandFor } from "@cycle/harness";
import {
  AGENT_AUTH_COMPLETED,
  AGENT_SETUP_CHANGED,
  type AgentAuthMode,
  type AgentRuntimePatchValue,
  type AgentSetupSnapshot,
  CHILD_UPDATE,
  CHILD_UPDATE_KINDS,
  type ChildUpdate,
  CONNECTORS_CHANGED,
  CycleErrorCode,
  type DaemonUpdateState,
  DOC_CHANGED,
  type DocJob,
  type DocOutcome,
  META,
  NOTIFICATIONS,
  PLAN_USAGE_CHANGED,
  PLAN_USAGE_UPDATE,
  PLUGINS_CHANGED,
  type PlanUsage,
  PlanUsageSchema,
  type PlanWindow,
  PROMPT_SUGGESTION_UPDATE,
  PromptSuggestionUpdateSchema,
  QUEUE_UPDATE,
  type QueueEntry,
  type QueueReason,
  QueueUpdateSchema,
  type RuntimeProperty,
  SessionUsageSchema,
  TASK_UPDATE,
  TERMINAL_NOTIFICATIONS,
} from "@cycle/protocol";
import {
  asPrompt,
  clientConn,
  elicitationAnswer,
  madeWith,
  PERMISSION_CANCELLED,
  permissionOutcome,
} from "./acp.ts";
import { AgentAuthManager } from "./agent-auth.ts";
import { AgentLink, type LinkHandlers } from "./agent-link.ts";
import {
  AGENT_SETTINGS_UNREADABLE,
  AgentSettings,
  AgentSettingsConflictError,
  AgentSettingsCorruptError,
  AgentSettingsValidationError,
} from "./agent-settings.ts";
import { AgentStandby } from "./agent-standby.ts";
import { Clients } from "./clients.ts";
import { commandsKey, isCommandsData } from "./commands-update.ts";
import {
  type ConfigFileSnapshotOptions,
  captureConfigMtime,
  readConfigFileStatus,
  TERMINAL_DEFAULTS,
} from "./config.ts";
import { ConnectorService } from "./connectors/service.ts";
import { blobsDir } from "./data-dir.ts";
import { AgentDefaults, CycleDb, SqliteLogStore } from "./db.ts";
import { Docs } from "./docs.ts";
import { commandVariables } from "./environment.ts";
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  logUnavailable,
  RpcError,
  sessionNotFound,
} from "./errors.ts";
import { ExecutorRepoResolver } from "./executor-repos.ts";
import type { Core } from "./facing/core.ts";
import { executorFacing } from "./facing/executor.ts";
import { facing } from "./facing/index.ts";
import { GatewayCredentialStore } from "./gateway.ts";
import { type SessionEntry, SessionIndex } from "./index-file.ts";
import { BlobLogStore } from "./log/blobs.ts";
import type { LogRecord, LogStore, NewRecord } from "./log/types.ts";
import { errorText, type Logger, silentLogger } from "./logger.ts";
import { AgentOptionsCache, choicesFromConfigOptions } from "./options-cache.ts";
import { type BuiltinBundle, type PluginProvider, PluginService } from "./plugins.ts";
import { ModelProviders } from "./providers.ts";
import { redactParams, redactRecord } from "./redact.ts";
import {
  type Attachment,
  type ClientConn,
  HISTORY_NOT_SAVED,
  type Pending,
  Session,
  type SessionStatus,
} from "./session.ts";
import { currentValues, orderedConfigEntries } from "./session-config.ts";
import {
  collapseSessionMentions,
  expandSessionMentions,
  type Mentioned,
  mentionsSession,
} from "./session-mentions.ts";
import { type AgentHome, CacheRemovals } from "./storage.ts";
import { TeamProvider } from "./team-provider.ts";
import {
  accountShell,
  Terminals,
  type TerminalsOptions,
  terminalEnv,
  terminalShell,
} from "./terminals.ts";
import { checkToolResult } from "./tool-result.ts";
import { FolderTrust, realFolder, within } from "./trust-file.ts";
import { TurnScheduler } from "./turn-scheduler.ts";
import { type Activity, isUserMessage, opensOrEndsTurn, turnLeftOpen } from "./turns.ts";
import { WorktreeExecTracker } from "./worktree-exec.ts";
import { worktreeHost } from "./worktree-host.ts";

export type AgentsFactory = (
  agentSettings: AgentSettings,
  providers: ModelProviders,
) => AgentDefinition[];

export type DaemonOptions = {
  agentHomes?: () => AgentHome[];
  cacheRemovals?: CacheRemovals;
  dataDir: string;
  agents: AgentDefinition[];
  store?: LogStore;
  version?: string;
  agentIdleMs?: number;
  attachedAgentIdleMs?: number;
  standbyMs?: number;
  now?: () => number;
  connectors?: ConnectorService;
  log?: Logger;
  terminals?: Omit<TerminalsOptions, "onChanged" | "log">;
  configFile?: ConfigFileSnapshotOptions;
  authFlowTtlMs?: number;
  teamAuthWaitTimeoutMs?: number;
  builtinPlugins?: BuiltinBundle;
  sessionPlugins?: BuiltinBundle;
  updateState?: () => DaemonUpdateState;
  onSettled?: () => void;
};

export const defaultTerminals = (
  environment: Record<string, string | undefined>,
  settings: typeof TERMINAL_DEFAULTS = TERMINAL_DEFAULTS,
): Omit<TerminalsOptions, "onChanged" | "log"> => ({
  env: terminalEnv(settings.allowEnv, environment),
  shell: terminalShell(environment.SHELL, accountShell),
  maxPerSession: settings.maxPerSession,
  max: settings.max,
  scrollback: settings.scrollback,
});

const STANDBY_MS = 5 * 60_000;

const SESSION_UPDATE = methods.client.session.update;
const REQUEST_PERMISSION = methods.client.session.requestPermission;
const ELICITATION = methods.client.elicitation.create;

const withoutContent = (outcome: unknown): unknown => {
  if (typeof outcome !== "object" || outcome === null) return outcome;
  const { content: _content, ...rest } = outcome as Record<string, unknown>;
  return rest;
};

export class Daemon {
  readonly #version: string;
  readonly #dataDir: string;
  readonly #db: CycleDb;
  readonly #customStore: boolean;
  readonly #agentHomes: () => AgentHome[];
  readonly #cacheRemovals: CacheRemovals;
  readonly #configFile: ConfigFileSnapshotOptions;
  readonly #agents: Map<string, AgentDefinition>;
  readonly #store: LogStore;
  readonly #index: SessionIndex;
  readonly #defaults: AgentDefaults;
  readonly #agentSettings: AgentSettings;
  readonly #auth: AgentAuthManager;
  readonly #optionsCache: AgentOptionsCache;
  readonly #trust: FolderTrust;
  readonly #docs = new Docs();
  readonly #modelProviders: ModelProviders;
  readonly #gateway: GatewayCredentialStore;
  readonly #connectors: ConnectorService;
  readonly #plugins: PluginService;
  readonly #terminals: Terminals;
  readonly #worktreeExec: WorktreeExecTracker;
  readonly #agentIdleMs: number | undefined;
  readonly #attachedAgentIdleMs: number | undefined;
  readonly #standby: AgentStandby;
  readonly #now: () => number;
  #lastClientAt: number;
  readonly #log: Logger;
  readonly #sessions = new Map<string, Session>();
  readonly #loading = new Map<string, Promise<Session>>();
  readonly #clients: Clients;
  readonly #core: Core;
  readonly #turns = new TurnScheduler({
    closing: () => this.#closing,
    draining: () => this.#draining,
    returnStale: (session) => this.#returnStale(session),
    markPrompted: (session, title) =>
      this.#remember(
        session,
        { prompted: true, ...(title !== undefined && { title, titleFromAgent: true }) },
        false,
      ),
    docVersion: (session, path) => this.#docs.versionOrUndefined(this.#cwdOf(session.id), path),
    changed: () => this.#changed(),
    publish: (session) => this.#publishQueue(session),
    steer: (session, prompt) => this.#steer(session, prompt),
    send: (session, prompt, stopsBefore, claim) => this.#send(session, prompt, stopsBefore, claim),
    failed: (session, error) => this.#promptFailed(session, error),
    returnQueue: (session, reason) => this.#returnQueue(session, reason),
    abandonDoc: (session, job) =>
      this.#answerDoc(session, job, "cancelled", "Taken back before the agent started on this."),
  });
  readonly #planUsage = new Map<string, PlanUsage>();
  readonly #planLimits = new Map<string, Map<string, { window: PlanWindow; at: number }>>();
  readonly #observedTier = new Map<string, { plan: string; observedAt: number }>();
  #generation = 0;
  readonly #lastChange = new Map<string, Map<string, number>>();
  #counter = 0;
  #closing = false;
  readonly #updateState: (() => DaemonUpdateState) | undefined;
  readonly #worktrees: ReturnType<typeof worktreeHost>;
  readonly #onSettled: (() => void) | undefined;
  #draining = false;

  private constructor(
    options: DaemonOptions,
    db: CycleDb,
    index: SessionIndex,
    defaults: AgentDefaults,
    agentSettings: AgentSettings,
    optionsCache: AgentOptionsCache,
    trust: FolderTrust,
    connectors: ConnectorService,
    modelProviders: ModelProviders,
    gateway: GatewayCredentialStore,
    clients: Clients,
  ) {
    this.#version = options.version ?? "dev";
    this.#updateState = options.updateState;
    this.#onSettled = options.onSettled;
    this.#dataDir = options.dataDir;
    this.#db = db;
    this.#customStore = options.store !== undefined;
    this.#agentHomes = options.agentHomes ?? (() => []);
    this.#cacheRemovals = options.cacheRemovals ?? new CacheRemovals();
    const defaultConfigPath = join(options.dataDir, "config.json");
    this.#configFile = options.configFile ?? {
      path: defaultConfigPath,
      loadedMtimeMs: captureConfigMtime(defaultConfigPath),
    };
    this.#agentIdleMs = options.agentIdleMs;
    this.#attachedAgentIdleMs = options.attachedAgentIdleMs;
    this.#now = options.now ?? Date.now;
    this.#lastClientAt = this.#now();
    this.#log = options.log ?? silentLogger;
    this.#standby = new AgentStandby(options.standbyMs ?? STANDBY_MS, this.#log);
    this.#clients = clients;
    this.#agents = new Map(options.agents.map((a) => [a.id, a]));
    this.#store =
      options.store ?? new BlobLogStore(new SqliteLogStore({ db }), blobsDir(options.dataDir));
    this.#index = index;
    this.#defaults = defaults;
    this.#agentSettings = agentSettings;
    this.#auth = new AgentAuthManager({
      ttlMs: options.authFlowTtlMs,
      now: this.#now,
      log: this.#log,
      onCompleted: (connectionId, payload) => {
        this.#clients.tellOne(connectionId, AGENT_AUTH_COMPLETED, payload);
      },
      onChanged: (agent) => this.#notifyAgentSetupChanged(agent),
      onSignedIn: (agent) => this.#accountChanged(agent),
    });
    this.#optionsCache = optionsCache;
    this.#trust = trust;
    this.#connectors = connectors;
    const worktrees = worktreeHost({
      session: (id) => this.#sessions.get(id),
      remember: (session, patch) => this.#remember(session, patch),
      warn: (event) => this.#log.warn(event, {}),
    });
    this.#worktrees = worktrees;
    connectors.useWorktrees(
      worktrees,
      options.agents.filter((a) => a.worktreeTools === true).map((a) => a.id),
    );
    this.#modelProviders = modelProviders;
    this.#gateway = gateway;
    modelProviders.onChange(() => this.#clients.broadcast(NOTIFICATIONS.providersChanged, {}));
    modelProviders.team?.onChange(() => this.#clients.broadcast(NOTIFICATIONS.teamChanged, {}));
    modelProviders.team?.onAuthNeeded((event) =>
      this.#clients.broadcast(NOTIFICATIONS.gatewayAuthNeeded, event),
    );
    this.#terminals = new Terminals({
      ...(options.terminals ?? defaultTerminals(process.env)),
      log: this.#log,
      onChanged: (sessionId, terminals) =>
        this.#clients.broadcast(TERMINAL_NOTIFICATIONS.changed, { sessionId, terminals }),
    });
    this.#worktreeExec = new WorktreeExecTracker({
      now: this.#now,
      ...(this.#onSettled !== undefined ? { onSettled: this.#onSettled } : {}),
    });
    const providers = new Map<string, PluginProvider>();
    for (const agent of options.agents) {
      if (agent.plugins !== undefined) providers.set(agent.id, agent.plugins);
    }
    this.#plugins = new PluginService({
      providers,
      connectors,
      now: this.#now,
      onChanged: (agentId) => this.#clients.broadcast(PLUGINS_CHANGED, { agentId }),
      ...(options.builtinPlugins !== undefined ? { builtin: options.builtinPlugins } : {}),
      ...(options.sessionPlugins !== undefined ? { session: options.sessionPlugins } : {}),
      warn: (agentId, error) =>
        this.#log.warn("builtin_plugins_failed", { agent: agentId, error: errorText(error) }),
    });
    connectors.onChanged(() => this.#clients.broadcast(CONNECTORS_CHANGED, {}));
    this.#core = this.#makeCore();
  }

  static async start(
    options: Omit<DaemonOptions, "agents"> & { agents: AgentsFactory },
  ): Promise<Daemon>;
  static async start(options: DaemonOptions): Promise<Daemon>;
  static async start(
    options: Omit<DaemonOptions, "agents"> & { agents: AgentDefinition[] | AgentsFactory },
  ): Promise<Daemon> {
    const db = CycleDb.open(options.dataDir);
    try {
      const agentSettings = new AgentSettings(db, options.log);
      const clients = new Clients(options.log ?? silentLogger);
      const gateway = new GatewayCredentialStore(db);
      const team = await TeamProvider.load(gateway, {
        ...(options.log !== undefined ? { log: options.log } : {}),
        ...(options.teamAuthWaitTimeoutMs !== undefined
          ? { authWaitTimeoutMs: options.teamAuthWaitTimeoutMs }
          : {}),
        hasClients: () => clients.size > 0,
      });
      const providers = new ModelProviders(db, team);
      const agents =
        typeof options.agents === "function"
          ? options.agents(agentSettings, providers)
          : options.agents;
      const schemas: Record<string, Record<string, RuntimeProperty>> = {};
      for (const agent of agents) {
        if (agent.setup?.runtimeSchema !== undefined) schemas[agent.id] = agent.setup.runtimeSchema;
      }
      agentSettings.useSchemas(schemas);
      const daemon = new Daemon(
        { ...options, agents },
        db,
        new SessionIndex(db),
        new AgentDefaults(db),
        agentSettings,
        new AgentOptionsCache(db),
        new FolderTrust(db),
        options.connectors ?? (await ConnectorService.load(db)),
        providers,
        gateway,
        clients,
      );
      void daemon.#plugins.ensureBuiltins();
      void daemon.#resumeHeld();
      return daemon;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  accept(stream: Stream): { closed: Promise<void>; close: () => void } {
    const holder: { value?: ClientConn } = {};
    return this.#register(holder, facing(this.#core, holder).connect(stream));
  }

  acceptApp(clientApp: ClientApp): { closed: Promise<void>; close: () => void } {
    const holder: { value?: ClientConn } = {};
    return this.#register(holder, facing(this.#core, holder).connect(clientApp));
  }

  acceptExecutor(
    stream: Stream,
    repos?: Readonly<Record<string, string>>,
    options?: { onInitialized?: () => void },
  ): { closed: Promise<void>; close: () => void } {
    const holder: { value?: ClientConn } = {};
    const resolver = new ExecutorRepoResolver({ dataDir: this.#dataDir, repos });
    return this.#register(
      holder,
      executorFacing(this.#core, holder, resolver, options).connect(stream),
      { executor: true },
    );
  }

  acceptExecutorApp(
    clientApp: ClientApp,
    repos?: Readonly<Record<string, string>>,
  ): { closed: Promise<void>; close: () => void } {
    const holder: { value?: ClientConn } = {};
    const resolver = new ExecutorRepoResolver({ dataDir: this.#dataDir, repos });
    return this.#register(holder, executorFacing(this.#core, holder, resolver).connect(clientApp), {
      executor: true,
    });
  }

  #register(
    holder: { value?: ClientConn },
    connection: { client: AgentContext; closed: Promise<void>; close: () => void },
    options: { executor?: boolean } = {},
  ): { closed: Promise<void>; close: () => void } {
    const conn = clientConn(`c${++this.#counter}`, connection.client, options);
    holder.value = conn;
    this.#clients.add(conn);
    this.#lastClientAt = this.#now();
    void connection.closed.then(() => this.#dropped(conn));
    return { closed: connection.closed, close: () => connection.close() };
  }

  activity(): Activity[] {
    const active: Activity[] = [];
    for (const session of this.#sessions.values()) {
      if (session.closed) continue;
      const turn = this.#turnInProgress(session);
      const background = session.backgroundCount();
      if (!turn && background === 0) continue;
      active.push({
        sessionId: session.id,
        ...(session.entry.title !== undefined ? { title: session.entry.title } : {}),
        turn,
        pending: session.pending.size,
        background,
        queued: session.queue.length,
      });
    }
    active.push(...this.#worktreeExec.activities());
    return active;
  }

  #reclaimable(session: Session, attachedOk = false): boolean {
    return (
      !session.closed &&
      session.link !== undefined &&
      session.starting === undefined &&
      (attachedOk || session.attachments.size === 0) &&
      !this.#turnInProgress(session) &&
      (session.queue.length === 0 || session.heldReason !== undefined) &&
      session.backgroundCount() === 0
    );
  }

  reclaimIdleAgents(): string[] {
    const unattachedLimit = this.#agentIdleMs;
    const attachedLimit = this.#attachedAgentIdleMs;
    if ((unattachedLimit === undefined && attachedLimit === undefined) || this.#closing) return [];
    const now = this.#now();
    const reclaimed: string[] = [];
    for (const session of this.#sessions.values()) {
      const attached = session.attachments.size > 0;
      const limit = attached ? attachedLimit : unattachedLimit;
      if (limit === undefined || !this.#reclaimable(session, attached)) continue;
      if (now - session.lastActive < limit) continue;
      this.#log.info("agent_reclaimed", {
        session: session.id,
        idleSeconds: Math.round((now - session.lastActive) / 1000),
      });
      const link = session.link;
      link?.kill();
      this.#onAgentClosed(session, link);
      reclaimed.push(session.id);
    }
    return reclaimed;
  }

  idleSince(): number | undefined {
    if (this.#closing || this.#clients.size > 0 || this.#loading.size > 0) return undefined;
    if (this.activity().length > 0) return undefined;
    let since = this.#lastClientAt;
    for (const session of this.#sessions.values()) {
      if (session.closed) continue;
      if (session.starting !== undefined) return undefined;
      since = Math.max(since, session.lastActive);
    }
    if (this.#worktreeExec.lastActive > 0) since = Math.max(since, this.#worktreeExec.lastActive);
    return since;
  }

  async quietForUpdate(quietMs: number): Promise<boolean> {
    if (this.#closing || this.#loading.size > 0) return false;
    if (this.activity().length > 0) return false;
    const now = this.#now();
    if (this.#worktreeExec.lastActive > 0 && now - this.#worktreeExec.lastActive < quietMs)
      return false;
    for (const session of this.#sessions.values()) {
      if (session.closed) continue;
      if (session.starting !== undefined) return false;
      if (now - session.lastActive < quietMs) return false;
    }
    return !(await this.#terminals.busy());
  }

  get draining(): boolean {
    return this.#draining;
  }

  setDraining(draining: boolean): void {
    this.#draining = draining;
    if (!draining) this.#sendHeld();
  }

  #sendHeld(): void {
    for (const session of this.#sessions.values()) {
      if (session.closed || session.queue.length === 0) continue;
      const status = session.status();
      if (status !== "idle" && status !== "stopped") continue;
      if (this.#turnInProgress(session)) continue;
      this.#turns.dispatchNext(session);
    }
  }

  async #resumeHeld(): Promise<void> {
    for (const [id, entry] of this.#index.list()) {
      if (entry.queued !== true || this.#closing) continue;
      try {
        const session = await this.#session(id);
        if (session.closed) continue;
        const count = session.queue.resumeUpdate((entries) =>
          this.#handBack(session, entries, "interrupted"),
        );
        if (!count) continue;
        this.#log.info("held_prompts_resumed", { session: id, count });
        const status = session.status();
        if ((status !== "idle" && status !== "stopped") || this.#turnInProgress(session)) continue;
        this.#turns.dispatchNext(session);
      } catch (error) {
        this.#log.warn("held_prompts_resume_failed", { session: id, error: errorText(error) });
      }
    }
  }

  async drainedForUpdate(): Promise<boolean> {
    if (this.#closing) return false;
    if (this.activity().length > 0) return false;
    return !(await this.#terminals.busy());
  }

  announceUpdate(): void {
    const state = this.#updateState?.();
    if (state !== undefined) this.#clients.broadcastUpdate(NOTIFICATIONS.daemonUpdate, state);
  }

  async noteForcedStop(): Promise<{ sessions: number; background: number }> {
    let sessions = 0;
    let background = 0;
    for (const session of this.#sessions.values()) {
      if (session.closed) continue;
      const tasks = session.backgroundCount();
      if (this.#turnInProgress(session) || tasks > 0) sessions += 1;
      if (tasks === 0) continue;
      background += tasks;
      await this.#write(session, {
        kind: "update",
        data: {
          sessionUpdate: "notice",
          severity: "warning",
          title: "更新 daemon 时停掉了后台任务",
        },
      });
    }
    background += this.#worktreeExec.size;
    return { sessions, background };
  }

  #turnInProgress(session: Session): boolean {
    const status = session.status();
    return (
      session.entry.turnOpen === true ||
      status === "running" ||
      status === "requires_action" ||
      session.pending.size > 0
    );
  }

  async close(): Promise<void> {
    this.#closing = true;
    const terminals = this.#terminals.closeAll();
    const worktreeExec = this.#worktreeExec.closeAll();
    this.#standby.clear();
    const authCleanup = this.#auth.close();
    for (const session of this.#sessions.values()) {
      const deleted = session.closed;
      if (!deleted && this.#turns.restoreReserved(session)) await this.#publishQueue(session);
      if (!deleted && this.#turnInProgress(session)) {
        await this.#interrupt(session, "Cycle was stopped while this turn was running");
      }
      session.closed = true;
      session.link?.kill();
      await Promise.all([...session.attachments].map((attachment) => attachment.flush?.()));
      for (const attachment of session.attachments) session.detach(attachment);
      if (!deleted) await this.#syncLogSummary(session, true);
      await session.log.close();
    }
    this.#sessions.clear();
    this.#connectors.close();
    await this.#modelProviders.close();
    await this.#index.flush();
    await this.#optionsCache.flush();
    await terminals;
    await worktreeExec;
    await authCleanup;
    this.#db.close();
  }

  #dropped(conn: ClientConn): void {
    this.#clients.delete(conn);
    this.#terminals.detachAll(conn.id);
    this.#worktreeExec.abortConnection(conn.id);
    this.#auth.onConnectionClosed(conn.id);
    this.#lastClientAt = this.#now();
    for (const session of this.#sessions.values()) {
      session.disconnect(conn, this.#now());
      if (session.returnOwner?.conn === conn && !session.returnOwner.acknowledging) {
        session.returnOwner = undefined;
        this.#offerReturn(session);
      }
      this.#abandonForms(session);
    }
  }

  #canAskForms(session: Session): boolean {
    return [...session.attachments].some((attachment) => attachment.conn.elicitation);
  }

  #abandonForms(session: Session): void {
    if (this.#canAskForms(session)) return;
    for (const pending of [...session.pending.values()]) {
      if (pending.method === ELICITATION) {
        this.#settle(session, pending, { action: "cancel", _meta: { [META.noClient]: true } });
      }
    }
  }

  #changed(): void {
    this.#clients.broadcast(NOTIFICATIONS.sessionListChanged, {});
  }

  #definition(id: string): AgentDefinition {
    const definition = this.#agents.get(id);
    if (definition === undefined) {
      throw new RpcError(CycleErrorCode.AgentUnavailable, "No such agent", { agent: id });
    }
    return definition;
  }

  #session(sessionId: string): Promise<Session> {
    const loaded = this.#sessions.get(sessionId);
    if (loaded?.closed) return Promise.reject(sessionNotFound(sessionId));
    if (loaded !== undefined) return Promise.resolve(loaded);
    const loading = this.#loading.get(sessionId);
    if (loading !== undefined) return loading;
    const entry = this.#index.get(sessionId);
    if (entry === undefined) return Promise.reject(sessionNotFound(sessionId));
    const load = (async () => {
      const log = await this.#store.open(sessionId, "existing");
      const session = new Session(sessionId, entry, log);
      session.lastActive = this.#now();
      if (entry.queued === true) await this.#restoreQueue(session);
      this.#clamp(session);
      this.#watch(session);
      await this.#backfill(session);
      void this.#syncLogSummary(session);
      this.#sessions.set(sessionId, session);
      this.#log.debug("session_loaded", { session: sessionId, queued: session.queue.length });
      return session;
    })().finally(() => {
      this.#loading.delete(sessionId);
    });
    this.#loading.set(sessionId, load);
    return load;
  }

  async #trustMeta(cwd: string): Promise<Record<string, boolean>> {
    const real = await realFolder(cwd).catch(() => undefined);
    const trusted = real === undefined ? null : this.#trust.of(real).trusted;
    return trusted === null ? {} : { [META.trusted]: trusted };
  }

  #cwdOf(sessionId: string): string {
    const entry = this.#index.get(sessionId);
    if (entry === undefined || this.#sessions.get(sessionId)?.closed === true)
      throw sessionNotFound(sessionId);
    return entry.cwd;
  }

  async #applyTrust(folder: string): Promise<void> {
    const running = [...this.#sessions.values()].filter(
      (s) => s.link !== undefined || s.starting !== undefined,
    );
    const reals = new Map<string, string | undefined>();
    await Promise.all(
      [...new Set(running.map((s) => s.entry.cwd))].map(async (cwd) => {
        reals.set(cwd, await realFolder(cwd).catch(() => undefined));
      }),
    );
    for (const session of running) {
      const real = reals.get(session.entry.cwd);
      if (real === undefined || !within(real, folder)) continue;
      session.markStale("trust");
      this.#restartIfStale(session);
    }
  }

  async prewarmAgent(agentId: string): Promise<void> {
    const definition = this.#definition(agentId);
    if (!this.#closing) await this.#standby.prewarm(definition);
  }

  #reconcileWarmPool(agentId: string, keep?: Session, overrideLimit?: number): void {
    const rawLimit = this.#agents.get(agentId)?.maxAhead;
    const limit = overrideLimit ?? (typeof rawLimit === "function" ? rawLimit() : rawLimit);
    if (limit === undefined) return;
    const ahead = [...this.#sessions.values()].filter(
      (s) =>
        s.entry.agent === agentId &&
        s.link !== undefined &&
        s.starting === undefined &&
        s.entry.prompted !== true &&
        s.status() === "idle" &&
        s.queue.length === 0,
    );
    const excess = Math.max(0, ahead.length - limit);
    for (const old of ahead.slice(0, excess)) {
      if (limit > 0 && old === keep) continue;
      old.link?.kill();
    }
  }

  #letGoOfOldestAhead(keep: Session): void {
    this.#reconcileWarmPool(keep.entry.agent, keep);
  }

  #markAgentStale(agentId: string, reason: "auth" | "runtime_config"): void {
    const latest = this.#lastChange.get(agentId) ?? new Map<string, number>();
    latest.set(reason, ++this.#generation);
    this.#lastChange.set(agentId, latest);
    this.#standby.invalidate(agentId);
    for (const session of this.#sessions.values()) {
      if (session.entry.agent !== agentId) continue;
      if (session.link === undefined && session.starting === undefined) continue;
      session.markStale(reason);
      this.#restartIfStale(session);
    }
  }

  #staleSince(session: Session, generation: number): void {
    for (const [reason, last] of this.#lastChange.get(session.entry.agent) ?? [])
      if (last > generation) session.markStale(reason);
  }

  #accountChanged(agentId: string): void {
    this.#reconcileWarmPool(agentId, undefined, 0);
    this.#markAgentStale(agentId, "auth");
    this.#planLimits.delete(agentId);
    this.#observedTier.delete(agentId);
    if (this.#planUsage.delete(agentId)) {
      const usage: PlanUsage = { windows: [], at: this.#now() };
      this.#clients.broadcast(PLAN_USAGE_CHANGED, { agent: agentId, usage });
    }
  }

  #restartIfStale(session: Session): void {
    if (!session.isStale()) return;
    if (session.link === undefined && session.starting === undefined) {
      session.clearStale();
      return;
    }
    if (session.link === undefined || session.starting !== undefined) return;
    if (session.status() !== "idle" || session.queue.length > 0) return;
    if (session.backgroundSubagents() > 0) return;
    session.clearStale();
    session.link.kill();
  }

  async #startAgent(session: Session, mode: "new" | "resume", create?: NewSessionRequest) {
    const removal = this.#cacheRemovals.active(session.entry.agent);
    if (removal) await removal.catch(() => undefined);
    const definition = this.#definition(session.entry.agent);
    const generation = this.#generation;
    const trust = await this.#trustMeta(session.entry.cwd);
    let connected: AgentLink | undefined;
    let endedEarly = false;
    const handlers: LinkHandlers = {
      update: (update, sessionId) => {
        if (session.isChild(sessionId)) this.#onChildUpdate(session, sessionId, update);
        else this.#onUpdate(session, update);
      },
      permission: (params, signal) => this.#onPermission(session, params, signal),
      elicitation: (params, signal) => this.#onElicitation(session, params, signal),
      worktree: (call) => this.#worktrees.native(session.id, call),
      closed: () => {
        if (connected === undefined) endedEarly = true;
        else this.#onAgentClosed(session, connected);
      },
    };
    const sessionEnv = commandVariables(session.entry);
    const loopRole =
      session.entry.origin?.kind === "loop" ? (session.entry.origin.role ?? "unknown") : undefined;
    const canTakeStandby =
      mode === "new" &&
      Object.keys(sessionEnv).length === 0 &&
      !(loopRole !== undefined && definition.usesLoopRole === true);
    const ahead = canTakeStandby
      ? await this.#standby.take(session.entry.agent, handlers)
      : undefined;
    if (!ahead && this.#closing)
      throw new RpcError(CycleErrorCode.AgentUnavailable, "Cycle is stopping");
    const link =
      ahead ??
      (await AgentLink.connect(definition, handlers, {
        sessionId: session.id,
        sessionEnv,
        ...(loopRole !== undefined ? { loopRole } : {}),
      }));
    connected = link;
    session.link = link;
    if (endedEarly) this.#onAgentClosed(session, link);
    try {
      if (this.#closing) throw new RpcError(CycleErrorCode.AgentUnavailable, "Cycle is stopping");
      const own: McpServer[] =
        (mode === "new" ? create?.mcpServers : undefined) ??
        madeWith(session.entry).mcpServers ??
        [];
      if (link.mcpHttp) await this.#plugins.beforeAgentStarts(session.entry.agent);
      const connectors = link.mcpHttp
        ? await this.#connectors.serversFor(
            session.id,
            session.entry.cwd,
            new Set(
              own.flatMap((server) => (typeof server.name === "string" ? [server.name] : [])),
            ),
            session.entry.agent,
          )
        : [];
      const mcpServers = [...own, ...connectors];
      const plugins =
        session.entry.plugins !== undefined
          ? { [META.plugins]: this.#plugins.sessionPlugins(session.entry.plugins) }
          : {};
      if (session.entry.plugins !== undefined && mode !== "new")
        await this.#plugins.prepareSession(session.entry.agent).catch((error: unknown) => {
          throw new RpcError(
            CycleErrorCode.AgentUnavailable,
            "The session plugins could not be made ready",
            { detail: error instanceof Error ? error.message : String(error) },
          );
        });
      if (mode === "new") {
        const created = await link.agent.request(methods.agent.session.new, {
          ...(create ?? { cwd: session.entry.cwd }),
          ...(mcpServers.length > 0 ? { mcpServers } : {}),
          _meta: {
            ...(create?._meta ?? {}),
            ...trust,
            ...plugins,
            [META.sessionId]: session.id,
          },
        });
        this.#noteObservedTier(session.entry.agent, created);
        return { link, created, generation };
      }
      session.resuming = true;
      let resumed: ResumeSessionResponse | undefined;
      try {
        try {
          const { additionalDirectories } = session.entry;
          const { systemPrompt } = madeWith(session.entry);
          resumed = await link.agent.request(methods.agent.session.resume, {
            sessionId: session.entry.agentSessionId,
            cwd: session.entry.cwd,
            ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
            ...(mcpServers.length > 0 ? { mcpServers } : {}),
            ...(systemPrompt !== undefined ? { systemPrompt } : {}),
            _meta: {
              ...trust,
              ...plugins,
              ...(session.entry.config?.model !== undefined
                ? { [META.model]: session.entry.config.model }
                : {}),
              ...(session.entry.hadTurn === true ? { [META.hadTurn]: true } : {}),
            },
          });
          this.#noteObservedTier(session.entry.agent, resumed);
          const replacement = resumed._meta?.[META.agentSessionId];
          if (replacement !== undefined && replacement !== session.entry.agentSessionId) {
            if (session.entry.hadTurn || typeof replacement !== "string" || !replacement.trim())
              throw new Error("Invalid replacement agent session ID");
            await this.#index.update(session.id, { agentSessionId: replacement });
            session.entry = { ...session.entry, agentSessionId: replacement };
            this.#changed();
          }
        } catch (error) {
          throw new RpcError(
            CycleErrorCode.ResumeFailed,
            "The agent could not resume the session",
            {
              sessionId: session.id,
              detail: error instanceof Error ? error.message : String(error),
            },
          );
        }
        const resumedWith = currentValues(resumed?.configOptions);
        const missing = Object.fromEntries(
          Object.entries(resumedWith).filter(([key]) => !(key in (session.entry.config ?? {}))),
        );
        if (Object.keys(missing).length > 0) {
          this.#remember(session, { config: { ...missing, ...(session.entry.config ?? {}) } });
        }
        const refused: { configId: string; wanted: string }[] = [];
        for (const [configId, value] of orderedConfigEntries(session.entry.config ?? {})) {
          await link.agent
            .request(methods.agent.session.setConfigOption, {
              sessionId: session.entry.agentSessionId,
              configId,
              type: "id",
              value,
            })
            .catch((error: unknown) => {
              if (typeof (error as { code?: unknown } | null)?.code === "number")
                refused.push({ configId, wanted: value });
            });
        }
        if (refused.length > 0) await this.#configNotRestored(session, refused, resumedWith);
      } finally {
        session.resuming = false;
      }
      const resumedModels = choicesFromConfigOptions(resumed?.configOptions, "model");
      if (resumedModels !== undefined) {
        void this.#optionsCache
          .update(session.entry.agent, "model", resumedModels)
          .catch(() => undefined);
      }
      this.#staleSince(session, generation);
      return { link, created: undefined, generation };
    } catch (error) {
      session.link = undefined;
      this.#connectors.release(session.id);
      link.kill();
      throw error;
    }
  }

  async #configNotRestored(
    session: Session,
    refused: { configId: string; wanted: string }[],
    actual: Record<string, string>,
  ): Promise<void> {
    const config = { ...(session.entry.config ?? {}) };
    const known = Object.keys(actual).length > 0;
    const titles: string[] = [];
    for (const { configId, wanted } of refused) {
      const now = actual[configId];
      if (now !== undefined) {
        config[configId] = now;
        titles.push(`The agent did not accept "${wanted}" for "${configId}". It is now "${now}".`);
      } else if (known) {
        delete config[configId];
        titles.push(
          `The agent no longer has the setting "${configId}" (it was "${wanted}"). It is not applied.`,
        );
      } else {
        titles.push(
          `The agent did not accept "${wanted}" for "${configId}", and has not said what it is now.`,
        );
      }
    }
    session.entry = { ...session.entry, config };
    await this.#index.update(session.id, { config });
    this.#changed();
    for (const title of titles) {
      await this.#write(session, {
        kind: "update",
        data: { sessionUpdate: "notice", severity: "warning", title },
      });
    }
  }

  async #ensureAgent(session: Session): Promise<AgentLink> {
    session.lastActive = this.#now();
    if (session.starting !== undefined) return session.starting;
    if (session.link !== undefined) return session.link;
    session.starting ??= this.#startAgent(session, "resume")
      .then(({ link }) => {
        session.lastActive = this.#now();
        return link;
      })
      .finally(() => {
        session.starting = undefined;
      });
    return session.starting;
  }

  #notePlanUsage(agent: string, update: unknown): void {
    const parsed = PlanUsageSchema.safeParse(update);
    if (!parsed.success) return;
    const told = parsed.data;
    const limits =
      this.#planLimits.get(agent) ?? new Map<string, { window: PlanWindow; at: number }>();
    let changed = false;
    for (const window of told.windows) {
      const known = limits.get(window.kind);
      if (known !== undefined && known.at > told.at) continue;
      limits.set(window.kind, { window, at: told.at });
      changed = true;
    }
    if (!changed) return;
    this.#planLimits.set(agent, limits);
    const kept = [...limits.values()];
    const usage: PlanUsage = {
      windows: kept.map((l) => l.window),
      at: Math.max(...kept.map((l) => l.at)),
    };
    this.#planUsage.set(agent, usage);
    this.#clients.broadcast(PLAN_USAGE_CHANGED, { agent, usage });
  }

  #noteObservedTier(agent: string, response: unknown): void {
    const tier = (response as { _meta?: { antigravity?: { tier?: unknown } } } | undefined)?._meta
      ?.antigravity?.tier;
    if (typeof tier === "string" && tier.trim() !== "") {
      this.#observedTier.set(agent, { plan: tier.trim(), observedAt: this.#now() });
    }
  }

  async #readAgentSetup(params: {
    agent: string;
    refreshUsage?: boolean | undefined;
    forceRefresh?: boolean | undefined;
  }): Promise<AgentSetupSnapshot> {
    const definition = this.#agents.get(params.agent);
    if (!definition) {
      throw new RpcError(INVALID_PARAMS, `Unknown agent: ${params.agent}`, {
        reason: "unknown_agent",
        agent: params.agent,
      });
    }
    const configFile = readConfigFileStatus(this.#configFile);
    const setup = definition.setup;
    if (!setup) {
      const available = (await definition.available?.()) ?? true;
      const usage = this.#planUsage.get(definition.id);
      return {
        agent: definition.id,
        name: definition.name,
        available,
        binary: available ? { source: "builtin" } : { source: "missing", problem: "missing" },
        auth: {
          state: available ? "auth_unknown" : "binary_unavailable",
          ...(available ? { unknownReason: "probe_failed" as const } : {}),
          method: available ? "unknown" : "none",
          signInModes: [],
          canSignOut: false,
          loginCommand: loginCommandFor(definition.id, this.#dataDir),
        },
        ...(usage !== undefined ? { planUsage: usage } : {}),
        canRefreshUsage: false,
        runtime: {
          schemaVersion: 1,
          schema: { type: "object", properties: {} },
          values: {},
          overrides: [],
          revision: 0,
        },
        environment: {
          configFile,
          dataDir: join(this.#dataDir, definition.id),
          customDataDir: false,
          allowEnv: [],
          envNames: [],
        },
      };
    }

    const [binary, authProbe] = await Promise.all([
      setup.probeBinary(params.forceRefresh === true ? { forceRefresh: true } : {}),
      setup.readAuth({
        ...(params.refreshUsage !== undefined ? { refreshUsage: params.refreshUsage } : {}),
        ...(params.forceRefresh !== undefined ? { forceRefresh: params.forceRefresh } : {}),
      }),
    ]);

    if (authProbe.planUsage !== undefined) {
      this.#notePlanUsage(definition.id, {
        sessionUpdate: PLAN_USAGE_UPDATE,
        ...authProbe.planUsage,
      });
    }

    const observed = this.#observedTier.get(definition.id);
    let account = authProbe.account;
    if (authProbe.state === "signed_in" && observed !== undefined && account?.plan === undefined) {
      account = {
        ...account,
        plan: observed.plan,
        tierObservedAt: observed.observedAt,
      };
    }

    const planUsage = this.#planUsage.get(definition.id);
    const available = binary.problem === undefined && ((await definition.available?.()) ?? true);
    const liveAuthState = this.#auth.stateFor(definition.id);
    const authState = liveAuthState ?? authProbe.state;

    return {
      agent: definition.id,
      name: definition.name,
      available,
      binary,
      auth: {
        state: authState,
        ...(authState === "auth_unknown" && authProbe.unknownReason !== undefined
          ? { unknownReason: authProbe.unknownReason }
          : {}),
        method: authProbe.method,
        ...(authProbe.viaEnv !== undefined ? { viaEnv: authProbe.viaEnv } : {}),
        ...(account !== undefined ? { account } : {}),
        signInModes: [...setup.signInModes()],
        canSignOut: setup.canSignOut(),
        loginCommand: setup.loginCommand,
      },
      ...(planUsage !== undefined ? { planUsage } : {}),
      canRefreshUsage: setup.canRefreshUsage,
      runtime: setup.runtimeSnapshot(this.#agentSettings),
      environment: {
        configFile,
        ...setup.diagnostics(),
      },
    };
  }

  #notifyAgentSetupChanged(agent: string, revision?: number): void {
    this.#clients.broadcast(
      AGENT_SETUP_CHANGED,
      revision !== undefined ? { agent, revision } : { agent },
    );
  }

  async #setAgentRuntime(params: {
    agent: string;
    patch: Record<string, AgentRuntimePatchValue>;
    expectedRevision: number;
  }) {
    const definition = this.#agents.get(params.agent);
    if (!definition) {
      throw new RpcError(INVALID_PARAMS, `Unknown agent: ${params.agent}`, {
        reason: "unknown_agent",
        agent: params.agent,
      });
    }
    const setup = definition.setup;
    const schema = setup?.runtimeSchema ?? {};
    const before = setup?.runtimeSnapshot(this.#agentSettings).values ?? {};

    try {
      await this.#agentSettings.patch(params.agent, params.patch, params.expectedRevision, schema);
    } catch (error) {
      if (error instanceof AgentSettingsConflictError) {
        throw new RpcError(INVALID_PARAMS, error.message, {
          reason: "revision_conflict",
          currentRevision: error.currentRevision,
        });
      }
      if (error instanceof AgentSettingsCorruptError) {
        throw new RpcError(CycleErrorCode.InvalidConfig, AGENT_SETTINGS_UNREADABLE, {
          reason: "file_corrupt",
        });
      }
      if (error instanceof AgentSettingsValidationError) {
        throw new RpcError(CycleErrorCode.InvalidConfig, error.message, {
          reason: error.reason,
          ...(error.field !== undefined ? { field: error.field } : {}),
        });
      }
      throw error;
    }

    const after = setup?.runtimeSnapshot(this.#agentSettings) ?? {
      values: {} as Record<string, string | number | boolean>,
      overrides: [] as string[],
      revision: this.#agentSettings.revisionOf(params.agent),
    };

    let reconcileWarm = false;
    let markStale = false;
    for (const [key, prop] of Object.entries(schema)) {
      if (before[key] === after.values[key]) continue;
      const scope = prop._meta?.[META.applyScope];
      if (scope === "immediate") reconcileWarm = true;
      else if (scope === "next_idle_restart") markStale = true;
    }
    if (reconcileWarm) this.#reconcileWarmPool(params.agent);
    if (markStale) this.#markAgentStale(params.agent, "runtime_config");

    this.#notifyAgentSetupChanged(params.agent, after.revision);
    return {
      values: after.values,
      overrides: after.overrides,
      revision: after.revision,
    };
  }

  #setupProviderFor(agent: string) {
    const definition = this.#agents.get(agent);
    if (!definition) {
      throw new RpcError(INVALID_PARAMS, `Unknown agent: ${agent}`, {
        reason: "unknown_agent",
        agent,
      });
    }
    if (definition.setup === undefined) {
      throw new RpcError(INVALID_PARAMS, `Setup not supported for agent: ${agent}`, {
        reason: "unsupported_mode",
        agent,
      });
    }
    return definition.setup;
  }

  async #startAgentAuth(
    connectionId: string,
    params: { agent: string; mode?: AgentAuthMode | undefined },
  ) {
    const setup = this.#setupProviderFor(params.agent);
    return this.#auth.start(connectionId, params.agent, params.mode, setup);
  }

  async #submitAgentAuth(connectionId: string, params: { flowId: string; code: string }) {
    return this.#auth.submit(connectionId, params.flowId, params.code);
  }

  async #cancelAgentAuth(connectionId: string, params: { flowId: string }) {
    await this.#auth.cancel(connectionId, params.flowId);
    return {};
  }

  async #logoutAgent(params: { agent: string }) {
    const setup = this.#setupProviderFor(params.agent);
    await this.#auth.logout(params.agent, setup, () => {
      this.#accountChanged(params.agent);
    });
    return {};
  }

  #onChildUpdate(session: Session, childId: string, update: SessionUpdate): void {
    if (session.resuming || session.historyError !== undefined || this.#closing) return;
    const kind = (update as { sessionUpdate?: unknown }).sessionUpdate;
    if (typeof kind !== "string" || !CHILD_UPDATE_KINDS.has(kind)) return;
    void this.#write(session, {
      kind: "update",
      data: { sessionUpdate: CHILD_UPDATE, childId, update } satisfies ChildUpdate,
    });
  }

  #onUpdate(session: Session, update: SessionUpdate): void {
    const kind = (update as { sessionUpdate?: unknown }).sessionUpdate;
    if (kind === PLAN_USAGE_UPDATE) {
      if (!session.isStaleFor("auth")) this.#notePlanUsage(session.entry.agent, update);
      return;
    }
    if (kind === CHILD_UPDATE) return;
    const announced = update as { sessionId?: unknown };
    if (kind === "subagent_update" && typeof announced.sessionId === "string")
      session.noteChild(announced.sessionId);
    if (session.resuming || session.historyError !== undefined || this.#closing) return;
    if (
      kind === PROMPT_SUGGESTION_UPDATE &&
      (session.promptSuggestions !== true ||
        session.status() !== "idle" ||
        !PromptSuggestionUpdateSchema.safeParse(update).success)
    )
      return;
    const state = update as { state?: unknown };
    if (
      kind === "state_update" &&
      (state.state === "running" || state.state === "idle" || state.state === "requires_action")
    )
      session.agentState = state.state;
    if (session.turnDoc !== undefined && kind === "agent_message_chunk")
      this.#noteSaid(session.turnDoc, update);
    if (session.turnDoc !== undefined && kind === "tool_call") session.turnDoc.said.delete("");
    if (!this.#persistUpdate(session, update)) return;
    const ended = turnEnd(update);
    if (ended !== undefined) this.#onTurnEnd(session, ended);
  }

  #persistUpdate(session: Session, update: SessionUpdate): boolean {
    if (!this.#learn(session, update)) return false;
    const kind = (update as { sessionUpdate: string }).sessionUpdate;
    const echo = update as { content?: unknown };
    const content = kind === "user_message" ? collapseSessionMentions(echo.content) : echo.content;
    const kept = content === echo.content ? update : { ...update, content };
    const backgroundChanged =
      (kind === "subagent_update" &&
        session.noteSubagent(update as unknown as Record<string, unknown>)) ||
      (kind === TASK_UPDATE && session.noteTask(update as unknown as Record<string, unknown>));
    const announce = kind === "state_update" || backgroundChanged;
    void this.#write(session, { kind: "update", data: kept }).then((written) => {
      if (written && announce) this.#changed();
      if (written && backgroundChanged) {
        this.#restartIfStale(session);
        if (session.backgroundCount() === 0) this.#onSettled?.();
      }
    });
    return true;
  }

  #onTurnEnd(session: Session, ended: TurnEnd): void {
    this.#finishDoc(session, ended.stopReason);
    if (ended.stopReason === "error")
      this.#log.warn("turn_ended", {
        session: session.id,
        stopReason: ended.stopReason,
        code: ended.code,
      });
    else this.#log.info("turn_ended", { session: session.id, stopReason: ended.stopReason });
    this.#turns.afterTurn(session, ended.stopReason);
    this.#onSettled?.();
    this.#restartIfStale(session);
  }

  async #restoreQueue(session: Session): Promise<void> {
    let unknown: QueueEntry | undefined;
    for (const record of await session.log.read()) {
      if (record.kind === "meta") {
        const ack = (record.data as { acknowledgedReturn?: string }).acknowledgedReturn;
        if (ack) session.returns.delete(ack);
      } else if (
        record.kind === "update" &&
        (record.data as { sessionUpdate?: string } | null)?.sessionUpdate === QUEUE_UPDATE
      ) {
        const parsed = QueueUpdateSchema.safeParse(record.data);
        if (!parsed.success) continue;
        const { entries, dispatching, returnId, returned, reason } = parsed.data;
        unknown = dispatching;
        session.queue.restore(entries);
        if (returnId && returned && reason)
          session.returns.set(returnId, { returned, reason, durable: true });
      }
    }
    if (unknown) {
      if (unknown.doc) await this.#publishQueue(session);
      else await this.#saveReturn(session, [unknown], "interrupted");
    }
  }

  #indexQueue(session: Session, queued: boolean): Promise<boolean> {
    if ((session.entry.queued === true) !== queued) {
      const patch = { queued: queued ? true : undefined } as Partial<SessionEntry>;
      session.entry = { ...session.entry, ...patch };
      session.queueIndexed = this.#index.update(session.id, patch).then(
        () => true,
        (error) => {
          this.#historyFailed(session, error);
          return false;
        },
      );
    }
    return session.queueIndexed;
  }

  #publishQueue(
    session: Session,
    back?: { returnId: string; returned: QueueEntry[]; reason: QueueReason },
  ): Promise<boolean> {
    const queued = this.#hasQueueWork(session);
    const indexed = queued ? this.#indexQueue(session, true) : session.queueIndexed;
    const appended = this.#write(session, {
      kind: "update",
      data: {
        sessionUpdate: QUEUE_UPDATE,
        entries: session.queue.snapshot(),
        ...(session.queue.dispatching && { dispatching: session.queue.dispatching }),
        ...(session.queue.holdsUpdate ? { hold: "update" } : {}),
        ...(back !== undefined ? back : {}),
      },
    });
    return Promise.all([indexed, appended]).then(([discoverable, written]) => {
      if (!discoverable) return false;
      if (written) {
        if (!queued && !this.#hasQueueWork(session)) void this.#indexQueue(session, false);
        this.#changed();
      }
      return written;
    });
  }

  #hasQueueWork(session: Session): boolean {
    return !!(session.queue.dispatching || session.queue.length || session.returns.size);
  }

  #returnQueue(session: Session, reason: QueueReason, force = false): void {
    if (this.#closing) return;
    const restored = reason !== "interrupted" && this.#turns.restoreReserved(session);
    if (restored && reason === "cancelled") {
      session.agentState = "idle";
      this.#persistUpdate(session, {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "cancelled",
      } as SessionUpdate);
    }
    if (session.queue.length === 0) return;
    if (!force && session.attachments.size === 0) {
      session.heldReason ??= reason;
      if (restored) void this.#publishQueue(session);
      return;
    }
    this.#handBack(session, session.queue.takeAll(), reason);
  }

  #handBack(session: Session, entries: QueueEntry[], reason: QueueReason): void {
    const returned = entries.filter((e) => e.doc === undefined);
    for (const e of entries)
      if (e.doc !== undefined)
        this.#answerDoc(
          session,
          e.doc,
          reason === "cancelled" ? "cancelled" : "failed",
          reason === "cancelled"
            ? "Stopped before the agent started on this."
            : "This was not given to the agent.",
        );
    session.heldReason = undefined;
    if (returned.length === 0) {
      void this.#publishQueue(session);
      return;
    }
    void this.#saveReturn(session, returned, reason);
  }

  async #saveReturn(session: Session, returned: QueueEntry[], reason: QueueReason): Promise<void> {
    const returnId = randomUUID();
    const batch = { returned, reason, durable: false };
    session.returns.set(returnId, batch);
    batch.durable = await this.#publishQueue(session, { returnId, returned, reason });
    this.#offerReturn(session);
  }

  #offerReturn(session: Session): void {
    if (session.closed || session.historyError || session.returnOwner) return;
    const first = session.returns.entries().next().value;
    const recipient = [...session.attachments].find((a) => a.ready);
    if (!first?.[1].durable || !recipient) return;
    const [returnId, { returned, reason }] = first;
    const { conn } = recipient;
    session.returnOwner = { conn, id: returnId, acknowledging: false };
    void conn
      .notify(SESSION_UPDATE, {
        sessionId: session.id,
        update: {
          sessionUpdate: QUEUE_UPDATE,
          entries: session.queue.snapshot(),
          returnId,
          returned,
          reason,
        },
      })
      .then(
        () => {
          if (!conn.ackReturns) return this.#ackReturn(session, conn, returnId);
        },
        () => {
          recipient.ready = false;
          if (session.returnOwner?.conn === conn && session.returnOwner.id === returnId) {
            session.returnOwner = undefined;
            this.#offerReturn(session);
          }
        },
      )
      .catch(() => {});
  }

  async #ackReturn(session: Session, conn: ClientConn, id: string): Promise<boolean> {
    const owner = session.returnOwner;
    if (!owner || owner.id !== id || owner.conn !== conn || owner.acknowledging) return false;
    owner.acknowledging = true;
    if (!(await this.#write(session, { kind: "meta", data: { acknowledgedReturn: id } })))
      throw logUnavailable(session.id, session.historyError ?? HISTORY_NOT_SAVED);
    session.returns.delete(id);
    session.returnOwner = undefined;
    void this.#indexQueue(session, this.#hasQueueWork(session));
    this.#offerReturn(session);
    return true;
  }

  #returnStale(session: Session): void {
    const status = session.status();
    if (status !== "idle" && status !== "stopped") return;
    if (session.queue.holdsUpdate) return;
    this.#returnQueue(session, session.heldReason ?? "interrupted", true);
  }

  #promptFailed(session: Session, error: unknown): void {
    this.#log.warn("prompt_failed", {
      session: session.id,
      code: (error as { code?: unknown } | null)?.code as number | undefined,
      error: errorText(error),
    });
    session.agentState = "idle";
    this.#changed();
    const code = (error as { code?: unknown } | null)?.code;
    this.#endTurnWithError(
      session,
      typeof code === "number" ? code : INTERNAL_ERROR,
      error instanceof Error ? error.message : String(error),
    );
  }

  async #steer(session: Session, prompt: ContentBlock[]): Promise<PromptResponse | undefined> {
    if (this.#cacheRemovals.active(session.entry.agent)) return;
    const link = session.link;
    if (this.#definition(session.entry.agent).steer !== true || link === undefined) return;
    try {
      const answer = await link.agent.request(methods.agent.session.prompt, {
        sessionId: session.entry.agentSessionId,
        prompt: await this.#expand(session, prompt),
        _meta: { [META.steer]: true },
      });
      return { ...answer, _meta: { ...(answer._meta ?? {}), [META.steered]: true } };
    } catch {
      return undefined;
    }
  }

  async #send(
    session: Session,
    given: ContentBlock[],
    stopsBefore: number,
    claim: () => boolean,
  ): Promise<PromptResponse> {
    const starting = this.#ensureAgent(session);
    starting.catch(() => undefined);
    session.preparing++;
    let prompt: ContentBlock[];
    try {
      const removal = this.#cacheRemovals.active(session.entry.agent);
      if (removal) await removal.catch(() => undefined);
      prompt = await this.#expand(session, given);
    } finally {
      session.preparing--;
    }
    const link = await starting;
    if (session.closed || this.#closing)
      throw new RpcError(CycleErrorCode.AgentUnavailable, "Session is closing");
    if (!claim()) return { messageId: randomUUID() };
    if (session.historyError !== undefined) throw logUnavailable(session.id, session.historyError);
    if (session.startingCancels !== stopsBefore) {
      this.#onUpdate(session, {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "cancelled",
      } as SessionUpdate);
      return { messageId: randomUUID() };
    }
    return link.agent.request(methods.agent.session.prompt, {
      sessionId: session.entry.agentSessionId,
      prompt,
      ...(session.promptSuggestions !== undefined
        ? { _meta: { [META.promptSuggestions]: session.promptSuggestions } }
        : {}),
    });
  }

  async #expand(session: Session, prompt: ContentBlock[]): Promise<ContentBlock[]> {
    if (!mentionsSession(prompt)) return prompt;
    const embedded = this.#definition(session.entry.agent).promptCapabilities?.embeddedContext;
    const read = async (sessionId: string): Promise<Mentioned> => {
      if (sessionId === session.id) return { found: false, why: "self" };
      if (this.#index.get(sessionId) === undefined) return { found: false, why: "missing" };
      const other = await this.#session(sessionId).catch(() => undefined);
      if (other === undefined) return { found: false, why: "missing" };
      if (other.historyError !== undefined) return { found: false, why: "unreadable" };
      const records = await other.log.read(undefined, { stored: true });
      return { found: true, title: other.entry.title, records };
    };
    const expanded = asPrompt(await expandSessionMentions(prompt, read, embedded != null));
    this.#log.info("session_mentions_expanded", {
      session: session.id,
      count: prompt.filter((b, i) => b !== expanded[i]).length,
    });
    return expanded;
  }

  async #write(session: Session, record: NewRecord): Promise<boolean> {
    if (session.historyError !== undefined || session.closed) return false;
    try {
      const data = checkToolResult(record.kind, redactRecord(record.kind, record.data));
      if (record.kind === "update" && isCommandsData(data)) {
        const key = commandsKey(data);
        if ((session.lastCommands ?? session.log.lastCommands()) === key) return true;
        session.lastCommands = key;
      }
      await session.log.append({ ...record, data });
      return true;
    } catch (error) {
      if (!session.closed) this.#historyFailed(session, error);
      return false;
    }
  }

  #historyFailed(session: Session, error: unknown): void {
    if (session.historyError !== undefined) return;
    this.#log.error("history_write_failed", { session: session.id, error: errorText(error) });
    session.historyError = error instanceof Error ? error.message : String(error);
    for (const pending of [...session.pending.values()]) {
      session.pending.delete(pending.requestId);
      pending.resolve(pending.cancelled);
      this.#tellResolved(session, pending, pending.cancelled);
    }
    session.agentState = "idle";
    void session.link?.agent
      .notify(methods.agent.session.cancel, { sessionId: session.entry.agentSessionId })
      .catch(() => undefined);
    const update = {
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "error",
      error: { code: CycleErrorCode.LogUnavailable, message: HISTORY_NOT_SAVED },
    };
    for (const attachment of session.attachments)
      this.#clients.tell(attachment.conn, SESSION_UPDATE, { sessionId: session.id, update });
    this.#changed();
  }

  #clamp(session: Session): void {
    const last = session.log.lastSeq();
    const patch: Partial<SessionEntry> = {};
    if ((session.entry.readSeq ?? 0) > last) patch.readSeq = last;
    if ((session.entry.attentionSeq ?? 0) > last) patch.attentionSeq = last;
    if (Object.keys(patch).length > 0) this.#remember(session, patch, false);
  }

  #watch(session: Session): void {
    session.log.subscribe((record) => this.#observe(session, record));
  }

  #observe(session: Session, record: LogRecord): void {
    if (record.kind !== "meta") session.lastActive = this.#now();
    if (record.kind === "request") {
      this.#remember(session, { attentionSeq: record.seq });
      return;
    }
    if (record.kind !== "update") return;
    const update = record.data as Record<string, unknown>;
    const turnOpen = opensOrEndsTurn(update);
    if (turnOpen !== undefined && session.entry.turnOpen !== turnOpen)
      this.#remember(session, { turnOpen }, false);
    if (turnOpen === false) void this.#syncLogSummary(session);
    if (update.sessionUpdate === "user_message" && session.entry.prompted !== true) {
      this.#remember(session, { prompted: true });
      return;
    }
    if (update.sessionUpdate === "state_update") {
      if (
        update.state === "requires_action" ||
        (update.state === "idle" && update.stopReason !== undefined)
      ) {
        this.#remember(session, { attentionSeq: record.seq }, false);
        if (update.state === "idle") session.turnEnded = session.agentState === "idle";
      }
    }
  }

  #learn(session: Session, update: SessionUpdate): boolean {
    const u = update as {
      sessionUpdate: string;
      state?: string;
      stopReason?: string;
      title?: string | null;
      configOptions?: { configId?: string; currentValue?: unknown }[];
    };
    if (
      u.sessionUpdate === "state_update" &&
      u.state === "idle" &&
      u.stopReason === "end_turn" &&
      session.entry.hadTurn !== true
    ) {
      this.#remember(session, { hadTurn: true }, false);
    } else if (u.sessionUpdate === "config_option_update" && Array.isArray(u.configOptions)) {
      const existing = session.entry.config ?? {};
      const next = currentValues(u.configOptions);
      const changed = Object.entries(next).some(([key, value]) => existing[key] !== value);
      if (changed) {
        this.#remember(session, { config: { ...existing, ...next } });
      }
      const models = choicesFromConfigOptions(u.configOptions, "model");
      if (models !== undefined) {
        void this.#optionsCache.update(session.entry.agent, "model", models).catch(() => undefined);
      }
    } else if (u.sessionUpdate === "usage_update") {
      const usage = SessionUsageSchema.safeParse(update);
      if (usage.success) {
        const { cost, ...rest } = usage.data;
        this.#remember(session, { usage: { ...rest, ...(cost ? { cost } : {}) } });
      }
    } else if (u.sessionUpdate === "session_info_update") {
      const { title, titleFromAgent } = session.entry;
      const said = Object.keys(update).filter((key) => key !== "sessionUpdate" && key !== "title");
      if (u.title === title && titleFromAgent === true && said.length === 0) return false;
      if (
        typeof u.title === "string" &&
        u.title !== "" &&
        (title === undefined || titleFromAgent === true)
      ) {
        this.#remember(session, { title: u.title, titleFromAgent: true });
      } else if (typeof u.title === "string") {
        return false;
      }
    }
    return true;
  }

  #remember(session: Session, patch: Partial<SessionEntry>, announce = true): void {
    session.entry = { ...session.entry, ...patch };
    if (this.#index.get(session.id) === undefined) return;
    void this.#index.update(session.id, patch).then(
      () => {
        if (announce) this.#changed();
      },
      () => undefined,
    );
  }

  #stateChanged(session: Session, before: SessionStatus): void {
    if (session.status() === before || session.closed) return;
    const update = session.snapshot();
    for (const attachment of session.attachments) {
      if (attachment.ready)
        this.#clients.tell(attachment.conn, SESSION_UPDATE, { sessionId: session.id, update });
    }
  }

  async #ask<T>(
    session: Session,
    method: string,
    params: { _meta?: Record<string, unknown> | null },
    how: { cancelled: T; answer: (response: unknown) => T },
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.#closing || signal?.aborted) return how.cancelled;
    const requestId = session.nextRequestId();
    const meta = (params._meta ?? {}) as Record<string, unknown>;
    const clientParams = {
      ...redactParams(params),
      sessionId: session.id,
      _meta: { ...meta, [META.requestId]: requestId },
    };
    let resolve: (outcome: unknown) => void = () => {};
    const outcome = new Promise<T>((r) => {
      resolve = r as (outcome: unknown) => void;
    });
    const pending: Pending = {
      requestId,
      method,
      cancelled: how.cancelled,
      answer: how.answer,
      params: clientParams,
      asked: new Set(),
      resolve,
    };
    const before = session.status();
    session.pending.set(requestId, pending);
    const written = await this.#write(session, {
      kind: "request",
      data: { requestId, method, params: clientParams },
    });
    if (!written) {
      session.pending.delete(requestId);
      return how.cancelled;
    }
    this.#stateChanged(session, before);
    const withdraw = () => this.#settle(session, pending, pending.cancelled);
    if (signal?.aborted) withdraw();
    else signal?.addEventListener("abort", withdraw, { once: true });
    return outcome.finally(() => signal?.removeEventListener("abort", withdraw));
  }

  async #onPermission(
    session: Session,
    params: RequestPermissionRequest,
    signal?: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const { [META.subagentId]: _said, ...meta } = params._meta ?? {};
    const asker = session.isChild(params.sessionId) ? params.sessionId : undefined;
    const outcome = await this.#ask(
      session,
      REQUEST_PERMISSION,
      { ...params, _meta: asker !== undefined ? { ...meta, [META.subagentId]: asker } : meta },
      { cancelled: PERMISSION_CANCELLED, answer: permissionOutcome(params.options) },
      signal,
    );
    return { outcome };
  }

  async #onElicitation(
    session: Session,
    params: CreateElicitationRequest,
    signal?: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    if (!this.#canAskForms(session)) return { action: "cancel", _meta: { [META.noClient]: true } };
    return this.#ask(
      session,
      ELICITATION,
      params,
      { cancelled: { action: "cancel" }, answer: elicitationAnswer },
      signal,
    );
  }

  #offer(session: Session, pending: Pending, attachment: Attachment): void {
    if (!session.pending.has(pending.requestId) || pending.asked.has(attachment)) return;
    if (pending.method === ELICITATION && !attachment.conn.elicitation) return;
    pending.asked.add(attachment);
    attachment.conn
      .request(pending.method, pending.params)
      .then((answer) => this.#settle(session, pending, pending.answer(answer), attachment))
      .catch(() => {
        pending.asked.delete(attachment);
        if (pending.method === ELICITATION && pending.asked.size === 0) {
          this.#settle(session, pending, { action: "cancel", _meta: { [META.noClient]: true } });
        }
      });
  }

  #settle(session: Session, pending: Pending, outcome: unknown, by?: Attachment): void {
    const before = session.status();
    if (!session.pending.delete(pending.requestId)) return;
    this.#stateChanged(session, before);
    this.#changed();
    const shown = pending.method === ELICITATION ? withoutContent(outcome) : outcome;
    void this.#write(session, {
      kind: "response",
      data: { requestId: pending.requestId, outcome: shown, by: by?.conn.id ?? "daemon" },
    }).then((written) => {
      const given = written ? outcome : pending.cancelled;
      const told = written ? shown : pending.cancelled;
      pending.resolve(given);
      this.#tellResolved(session, pending, told, by);
    });
  }

  #noteSaid(turn: NonNullable<Session["turnDoc"]>, update: SessionUpdate): void {
    const u = update as { messageId?: unknown; content?: { type?: unknown; text?: unknown } };
    if (u.content?.type !== "text" || typeof u.content.text !== "string") return;
    const id = typeof u.messageId === "string" ? u.messageId : "";
    turn.said.set(id, (turn.said.get(id) ?? "") + u.content.text);
    turn.lastId = id;
  }

  #finishDoc(session: Session, stopReason: string): void {
    const turn = session.turnDoc;
    if (turn === undefined) return;
    session.turnDoc = undefined;
    if (stopReason === "end_turn") {
      const said = (turn.lastId === undefined ? "" : (turn.said.get(turn.lastId) ?? "")).trim();
      const text = said === "" ? "The agent finished without writing a reply." : said;
      const outcome: Promise<DocOutcome> =
        turn.job.intent === "edit"
          ? Promise.all([
              turn.before,
              this.#docs.versionOrUndefined(this.#cwdOf(session.id), turn.job.path),
            ]).then(([before, now]) =>
              before !== undefined && now !== undefined && before !== now ? "edited" : "answered",
            )
          : Promise.resolve("answered");
      this.#answerDoc(session, turn.job, outcome, text);
    } else if (stopReason === "cancelled") {
      this.#answerDoc(session, turn.job, "cancelled", "Stopped before the agent finished.");
    } else {
      this.#answerDoc(
        session,
        turn.job,
        "failed",
        "The agent could not finish this: it stopped with an error.",
      );
    }
  }

  #answerDoc(
    session: Session,
    job: DocJob,
    outcomeOf: DocOutcome | Promise<DocOutcome>,
    text: string,
  ): void {
    let outcome: DocOutcome = "failed";
    void Promise.resolve(outcomeOf)
      .then((o) => {
        outcome = o;
        return this.#docs.reply(this.#cwdOf(session.id), job.path, job.commentId, {
          text,
          author: { name: session.entry.agent, kind: "agent" },
          resolve: o === "edited",
        });
      })
      .then(({ version }) => {
        this.#log.info("doc_turn_done", { session: session.id, outcome });
        this.#clients.broadcast(DOC_CHANGED, {
          sessionId: session.id,
          path: job.path,
          version,
          comment: { commentId: job.commentId, outcome },
        });
      })
      .catch((error: unknown) => {
        const reason = (error as { data?: { reason?: unknown } } | null)?.data?.reason;
        this.#log.warn("doc_turn_unwritten", {
          session: session.id,
          outcome,
          reason: typeof reason === "string" ? reason : "error",
        });
      });
  }

  #endTurnWithError(session: Session, code: number, message: string): void {
    if (session.turnEnded) return;
    session.turnEnded = true;
    this.#finishDoc(session, "error");
    void this.#write(session, {
      kind: "update",
      data: {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "error",
        error: { code, message },
      },
    }).then((written) => {
      if (written) this.#changed();
    });
  }

  #tellResolved(session: Session, pending: Pending, outcome: unknown, by?: Attachment): void {
    for (const asked of pending.asked) {
      if (asked === by) continue;
      this.#clients.tell(asked.conn, NOTIFICATIONS.requestResolved, {
        sessionId: session.id,
        requestId: pending.requestId,
        outcome,
      });
    }
  }

  #abortPending(session: Session): Promise<unknown> {
    const writes: Promise<boolean>[] = [];
    const before = session.status();
    for (const pending of [...session.pending.values()]) {
      session.pending.delete(pending.requestId);
      writes.push(
        this.#write(session, { kind: "aborted", data: { requestId: pending.requestId } }),
      );
      pending.resolve(pending.cancelled);
      this.#tellResolved(session, pending, pending.cancelled);
    }
    this.#stateChanged(session, before);
    return Promise.all(writes);
  }

  async #interrupt(session: Session, message: string): Promise<void> {
    this.#log.warn("turn_interrupted", {
      session: session.id,
      pending: session.pending.size,
      queued: session.queue.length,
    });
    await this.#abortPending(session);
    session.turnEnded = true;
    session.agentState = "idle";
    await this.#write(session, {
      kind: "update",
      data: {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "error",
        error: { code: CycleErrorCode.DaemonStopped, message },
      },
    });
  }

  async #backfill(session: Session): Promise<void> {
    const { turnOpen, prompted } = session.entry;
    if (turnOpen === false && prompted !== undefined) return;
    let records: LogRecord[];
    try {
      records = await session.log.read(undefined, { stored: true });
    } catch {
      return;
    }
    if (prompted === undefined)
      this.#remember(session, { prompted: records.some(isUserMessage) }, false);
    if (turnOpen === false) return;
    if (turnLeftOpen(records))
      await this.#interrupt(session, "Cycle stopped while this turn was running");
    else this.#remember(session, { turnOpen: false }, false);
  }

  async #syncLogSummary(session: Session, closing = false): Promise<void> {
    if (session.historyError !== undefined || (!closing && session.closed)) return;
    if (session.log.summary === undefined) return;
    const summary = await session.log.summary();
    if (
      summary === undefined ||
      session.historyError !== undefined ||
      (!closing && session.closed) ||
      this.#index.get(session.id) === undefined
    ) {
      return;
    }
    const { lastSeq, updatedAt, logStamp } = summary;
    if (
      session.entry.lastSeq === lastSeq &&
      session.entry.updatedAt === updatedAt &&
      session.entry.logStamp === logStamp
    ) {
      return;
    }
    this.#remember(session, { lastSeq, updatedAt, logStamp }, false);
  }

  #onAgentClosed(session: Session, link: AgentLink | undefined): void {
    if (session.link !== link && link !== undefined) return;
    const wasWorking = session.agentState !== "idle";
    const closed = { session: session.id, working: wasWorking, pending: session.pending.size };
    if (wasWorking) this.#log.warn("agent_closed", closed);
    else this.#log.info("agent_closed", closed);
    session.link = undefined;
    this.#connectors.release(session.id);
    this.#abortPending(session);
    void this.#write(session, { kind: "meta", data: { event: "agent_exited" } });
    session.endSubagents();
    if (wasWorking) {
      session.agentState = "idle";
      this.#endTurnWithError(session, CycleErrorCode.AgentExited, "The agent exited");
    }
    this.#turns.agentClosed(session);
    this.#returnQueue(session, "error");
    this.#changed();
  }

  #makeCore(): Core {
    return {
      version: this.#version,
      dataDir: this.#dataDir,
      agentHomes: () => this.#agentHomes(),
      cacheRemovals: this.#cacheRemovals,
      log: this.#log,
      agents: this.#agents,
      store: this.#store,
      customStore: this.#customStore,
      index: this.#index,
      sessions: this.#sessions,
      defaults: this.#defaults,
      optionsCache: this.#optionsCache,
      trust: this.#trust,
      docs: this.#docs,
      providers: this.#modelProviders,
      gateway: this.#gateway,
      connectors: this.#connectors,
      plugins: this.#plugins,
      terminals: this.#terminals,
      worktreeExec: this.#worktreeExec,
      clients: this.#clients,
      planUsage: this.#planUsage,
      updateState: () =>
        this.#updateState?.() ?? { version: this.#version, updates: "off" as const },
      now: () => this.#now(),
      definition: (id) => this.#definition(id),
      session: (sessionId) => this.#session(sessionId),
      isLoading: (sessionId) => this.#loading.has(sessionId),
      cwdOf: (sessionId) => this.#cwdOf(sessionId),
      turns: this.#turns,
      watch: (session) => this.#watch(session),
      startAgent: (session, create) => this.#startAgent(session, "new", create),
      publishSession: (session, generation) => {
        if (this.#closing) throw new RpcError(CycleErrorCode.AgentUnavailable, "Cycle is stopping");
        this.#staleSince(session, generation);
        this.#sessions.set(session.id, session);
      },
      ensureAgent: (session) => this.#ensureAgent(session),
      letGoOfOldestAhead: (keep) => this.#letGoOfOldestAhead(keep),
      restartIfStale: (session) => this.#restartIfStale(session),
      applyTrust: (folder) => this.#applyTrust(folder),
      write: (session, record) => this.#write(session, record),
      remember: (session, patch, announce) => this.#remember(session, patch, announce),
      changed: () => this.#changed(),
      returnQueue: (session, reason, force) => this.#returnQueue(session, reason, force),
      draining: () => this.#draining,
      returnStale: (session) => this.#returnStale(session),
      offerReturn: (session) => this.#offerReturn(session),
      ackReturn: (session, conn, id) => this.#ackReturn(session, conn, id),
      offer: (session, pending, attachment) => this.#offer(session, pending, attachment),
      settle: (session, pending, outcome, by) => this.#settle(session, pending, outcome, by),
      readAgentSetup: (params) => this.#readAgentSetup(params),
      setAgentRuntime: (params) => this.#setAgentRuntime(params),
      startAgentAuth: (connectionId, params) => this.#startAgentAuth(connectionId, params),
      submitAgentAuth: (connectionId, params) => this.#submitAgentAuth(connectionId, params),
      cancelAgentAuth: (connectionId, params) => this.#cancelAgentAuth(connectionId, params),
      logoutAgent: (params) => this.#logoutAgent(params),
      prewarmAgent: (agent) => this.prewarmAgent(agent),
    };
  }
}

type TurnEnd = { stopReason: string; code: number | undefined };

const turnEnd = (update: SessionUpdate): TurnEnd | undefined => {
  const u = update as {
    sessionUpdate?: unknown;
    state?: unknown;
    stopReason?: unknown;
    error?: { code?: unknown } | null;
  };
  if (u.sessionUpdate !== "state_update" || u.state !== "idle" || typeof u.stopReason !== "string")
    return undefined;
  return {
    stopReason: u.stopReason,
    code: typeof u.error?.code === "number" ? u.error.code : undefined,
  };
};
