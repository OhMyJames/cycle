import { randomUUID } from "node:crypto";
import { join } from "node:path";
import * as ACP from "@agentclientprotocol/sdk/experimental/v2";
import { type AgentDefinition, loginCommandFor } from "@cycle/harness";
import * as P from "@cycle/protocol";
import * as acp from "./acp.ts";
import { AgentAuthManager } from "./agent-auth.ts";
import { AgentLink, type LinkHandlers } from "./agent-link.ts";
import * as settings from "./agent-settings.ts";
import { AgentStandby } from "./agent-standby.ts";
import { type HostExtensionBundle, hostExtensions } from "./builtin-plugins.ts";
import { Clients } from "./clients.ts";
import { CloudDocumentStore, type DocumentProjectEntry } from "./cloud-document-store.ts";
import * as cfg from "./config.ts";
import { CloudTicketsStore } from "./connectors/cloud-tickets-store.ts";
import { ConnectorService } from "./connectors/service.ts";
import type { TicketsStore } from "./connectors/tickets-mcp.ts";
import { blobsDir } from "./data-dir.ts";
import {
  AgentDefaults,
  CycleDb,
  type CycleDbRetryOptions,
  commandsKey,
  isCommandsData,
  SqliteLogStore,
} from "./db.ts";
import { Docs } from "./docs.ts";
import { documentStoreDocAdapter, isDocVersionConflict } from "./documents/doc-adapter.ts";
import { DocumentProjectResolver } from "./documents/project-resolver.ts";
import type { DocumentStore } from "./documents/store.ts";
import { commandVariables } from "./environment.ts";
import * as err from "./errors.ts";
import { ExecutorRepoResolver } from "./executor-repos.ts";
import { executorFacing } from "./facing/executor.ts";
import { facing } from "./facing/index.ts";
import { readTextInside, removeMaterializedInside, writeTextInside } from "./fs.ts";
import { GatewayCredentialStore, type StoredGatewayCredential } from "./gateway.ts";
import { type SessionEntry, SessionIndex } from "./index-file.ts";
import { BlobLogStore } from "./log/blobs.ts";
import type { LogStore, NewRecord } from "./log/types.ts";
import { errorText, type Logger, silentLogger } from "./logger.ts";
import { AgentOptionsCache, choicesFromConfigOptions } from "./options-cache.ts";
import { type BuiltinBundle, type PluginProvider, PluginService } from "./plugins.ts";
import { ModelProviders } from "./providers.ts";
import { redactParams, redactRecord } from "./redact.ts";
import * as sess from "./session.ts";
import * as men from "./session-mentions.ts";
import { type AgentHome, CacheRemovals } from "./storage.ts";
import { TeamProvider } from "./team-provider.ts";
import * as term from "./terminals.ts";
import { checkToolResult } from "./tool-result.ts";
import { FolderTrust, realFolder, within } from "./trust-file.ts";
import { TurnScheduler } from "./turn-scheduler.ts";
import { type Activity, isUserMessage, opensOrEndsTurn, turnLeftOpen } from "./turns.ts";
import { WorktreeExecTracker } from "./worktree-exec.ts";
import { worktreeHost } from "./worktree-host.ts";

export type AgentsFactory = (
  agentSettings: settings.AgentSettings,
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
  documentStore?: DocumentStore;
  documentProjectKey?: string;
  ticketsStore?: TicketsStore;
  executor?: boolean;
  log?: Logger;
  terminals?: Omit<term.TerminalsOptions, "onChanged" | "log">;
  configFile?: cfg.ConfigFileSnapshotOptions;
  authFlowTtlMs?: number;
  teamAuthWaitTimeoutMs?: number;
  builtinPlugins?: BuiltinBundle;
  sessionPlugins?: BuiltinBundle;
  extensions?: HostExtensionBundle;
  updateState?: () => P.DaemonUpdateState;
  onSettled?: () => void;
  dbOpen?: CycleDbRetryOptions;
};

export const defaultTerminals = (
  env: Record<string, string | undefined>,
  s: typeof cfg.TERMINAL_DEFAULTS = cfg.TERMINAL_DEFAULTS,
): Omit<term.TerminalsOptions, "onChanged" | "log"> => ({
  env: term.terminalEnv(s.allowEnv, env),
  shell: term.terminalShell(env.SHELL, term.accountShell),
  maxPerSession: s.maxPerSession,
  max: s.max,
  scrollback: s.scrollback,
});

const M = P.META;
const CORE = Symbol();
const STANDBY_MS = 5 * 60_000;
const SESSION_UPDATE = ACP.methods.client.session.update;
const REQUEST_PERMISSION = ACP.methods.client.session.requestPermission;
const ELICITATION = ACP.methods.client.elicitation.create;

const withoutContent = (o: unknown): unknown => {
  if (typeof o !== "object" || o === null) return o;
  const { content: _c, ...rest } = o as Record<string, unknown>;
  return rest;
};

const turnEnd = (
  u: ACP.SessionUpdate,
): { stopReason: string; code: number | undefined } | undefined => {
  const x = u as {
    sessionUpdate?: unknown;
    state?: unknown;
    stopReason?: unknown;
    error?: { code?: unknown } | null;
  };
  if (x.sessionUpdate !== "state_update" || x.state !== "idle" || typeof x.stopReason !== "string")
    return undefined;
  return {
    stopReason: x.stopReason,
    code: typeof x.error?.code === "number" ? x.error.code : undefined,
  };
};

export class Daemon {
  readonly #version: string;
  readonly #dataDir: string;
  readonly #db: CycleDb;
  readonly #customStore: boolean;
  readonly #agentHomes: () => AgentHome[];
  readonly #cacheRemovals: CacheRemovals;
  readonly #configFile: cfg.ConfigFileSnapshotOptions;
  readonly #agents: Map<string, AgentDefinition>;
  readonly #store: LogStore;
  readonly #index: SessionIndex;
  readonly #defaults: AgentDefaults;
  readonly #agentSettings: settings.AgentSettings;
  readonly #auth: AgentAuthManager;
  readonly #optionsCache: AgentOptionsCache;
  readonly #trust: FolderTrust;
  readonly #docs = new Docs();
  readonly #modelProviders: ModelProviders;
  readonly #gateway: GatewayCredentialStore;
  readonly #cloudDocs: CloudDocumentStore | undefined;
  #documentStore: DocumentStore | undefined;
  readonly #docFinishes = new Map<string, Promise<void>>();
  readonly #unsubGatewayDocs: (() => void) | undefined;
  readonly #connectors: ConnectorService;
  readonly #plugins: PluginService;
  readonly #terminals: term.Terminals;
  readonly #worktreeExec: WorktreeExecTracker;
  readonly #agentIdleMs: number | undefined;
  readonly #attachedAgentIdleMs: number | undefined;
  readonly #standby: AgentStandby;
  readonly #now: () => number;
  #lastClientAt: number;
  readonly #log: Logger;
  readonly #sessions = new Map<string, sess.Session>();
  readonly #loading = new Map<string, Promise<sess.Session>>();
  readonly #clients: Clients;
  readonly #turns: TurnScheduler;
  readonly #planUsage = new Map<string, P.PlanUsage>();
  readonly #planLimits = new Map<string, Map<string, { window: P.PlanWindow; at: number }>>();
  readonly #observedTier = new Map<string, { plan: string; observedAt: number }>();
  #generation = 0;
  readonly #lastChange = new Map<string, Map<string, number>>();
  #counter = 0;
  #closing = false;
  readonly #updateState: (() => P.DaemonUpdateState) | undefined;
  readonly #worktrees: ReturnType<typeof worktreeHost>;
  readonly #onSettled: (() => void) | undefined;
  #draining = false;
  readonly #core: ReturnType<Daemon[typeof CORE]>;

  [CORE]() {
    return this.#makeCore();
  }

  private constructor(
    opts: DaemonOptions,
    db: CycleDb,
    index: SessionIndex,
    defaults: AgentDefaults,
    agentSettings: settings.AgentSettings,
    optionsCache: AgentOptionsCache,
    trust: FolderTrust,
    connectors: ConnectorService,
    modelProviders: ModelProviders,
    gateway: GatewayCredentialStore,
    clients: Clients,
    initialGatewayCredential: StoredGatewayCredential | undefined,
  ) {
    this.#version = opts.version ?? "dev";
    this.#updateState = opts.updateState;
    this.#onSettled = opts.onSettled;
    this.#dataDir = opts.dataDir;
    this.#db = db;
    this.#customStore = opts.store !== undefined;
    this.#agentHomes = opts.agentHomes ?? (() => []);
    this.#cacheRemovals = opts.cacheRemovals ?? new CacheRemovals();
    const cfgPath = join(opts.dataDir, "config.json");
    this.#configFile = opts.configFile ?? {
      path: cfgPath,
      loadedMtimeMs: cfg.captureConfigMtime(cfgPath),
    };
    this.#agentIdleMs = opts.agentIdleMs;
    this.#attachedAgentIdleMs = opts.attachedAgentIdleMs;
    this.#now = opts.now ?? Date.now;
    this.#lastClientAt = this.#now();
    this.#log = opts.log ?? silentLogger;
    this.#standby = new AgentStandby(opts.standbyMs ?? STANDBY_MS, this.#log);
    this.#clients = clients;
    this.#agents = new Map(opts.agents.map((a) => [a.id, a]));
    this.#store =
      opts.store ?? new BlobLogStore(new SqliteLogStore({ db }), blobsDir(opts.dataDir));
    this.#index = index;
    this.#defaults = defaults;
    this.#agentSettings = agentSettings;
    this.#auth = new AgentAuthManager({
      ttlMs: opts.authFlowTtlMs,
      now: this.#now,
      log: this.#log,
      onCompleted: (cid, p) => this.#clients.tellOne(cid, P.AGENT_AUTH_COMPLETED, p),
      onChanged: (a) => this.#notifyAgentSetupChanged(a),
      onSignedIn: (a) => this.#accountChanged(a),
    });
    this.#optionsCache = optionsCache;
    this.#trust = trust;
    this.#connectors = connectors;
    this.#worktrees = worktreeHost({
      session: (id) => this.#sessions.get(id),
      remember: (s, patch) => this.#remember(s, patch),
      warn: (ev) => this.#log.warn(ev, {}),
    });
    connectors.useWorktrees(
      this.#worktrees,
      opts.agents.filter((a) => a.worktreeTools === true).map((a) => a.id),
    );
    this.#modelProviders = modelProviders;
    this.#gateway = gateway;
    if (opts.executor !== true) {
      if (opts.ticketsStore) {
        connectors.useTickets({
          store: opts.ticketsStore,
          onChange: (ev) => this.#onTicketChanged(ev),
          onWriteFailed: (ev) => this.#clients.broadcast(P.TICKET_WRITE_FAILED, ev),
        });
      }
      if (opts.documentStore) {
        this.#documentStore = opts.documentStore;
        connectors.useDocuments({
          store: opts.documentStore,
          onChange: (ev) => this.#onDocumentChanged(ev),
        });
      } else {
        const getBaseUrl = () => this.#gateway.readCredential().then((c) => c?.baseUrl);
        const getToken = () => this.#gateway.readCredential().then((c) => c?.token);
        const getActor = () => this.#gateway.readCredential().then((c) => c?.email ?? c?.userId);
        const fallbackProjectKey = opts.documentProjectKey?.trim() || undefined;
        const projectResolver = new DocumentProjectResolver({
          baseUrl: getBaseUrl,
          getToken,
          now: this.#now,
          timeoutMs: 800,
          trusts: (repo) => this.#trust.of(repo).trusted === true,
          ...(fallbackProjectKey ? { fallbackProjectKey } : {}),
        });
        const cloudTicketsStore = opts.ticketsStore
          ? undefined
          : new CloudTicketsStore({
              baseUrl: getBaseUrl,
              getToken,
              getActor,
              projectResolver,
              resolveSessionCwd: (sessionId) => this.#index.get(sessionId)?.cwd,
              resolveSessionProject: (sessionId) => {
                const origin = this.#index.get(sessionId)?.origin;
                return origin?.kind === "project_chat" || origin?.kind === "ticket_chat"
                  ? origin.project
                  : undefined;
              },
            });
        const cloudTicketsHost: Parameters<ConnectorService["useTickets"]>[0] = cloudTicketsStore
          ? {
              store: cloudTicketsStore,
              onChange: (ev) => this.#onTicketChanged(ev),
              onWriteFailed: (ev) => this.#clients.broadcast(P.TICKET_WRITE_FAILED, ev),
              canExposeFallback: fallbackProjectKey !== undefined,
              canExpose: async (sessionId, cwd) => {
                const outcome = await cloudTicketsStore.resolveOutcomeForSession(sessionId, cwd);
                return outcome.status === "resolved";
              },
            }
          : undefined;
        const DOCUMENT_PROJECTS_NS = "document_projects";
        const cloudStore = new CloudDocumentStore({
          baseUrl: getBaseUrl,
          getToken,
          projectResolver,
          resolveSessionCwd: (sessionId) => this.#index.get(sessionId)?.cwd,
          documentProjects: {
            get: (documentId) => {
              if (this.#db.isClosed) return undefined;
              const raw = this.#db.hostGet(DOCUMENT_PROJECTS_NS, documentId)?.valueJson;
              if (!raw) return undefined;
              try {
                const parsed = JSON.parse(raw) as unknown;
                return typeof parsed === "string" && parsed.trim().length > 0
                  ? parsed.trim()
                  : undefined;
              } catch {
                return undefined;
              }
            },
            set: (documentId, projectKey) => {
              if (this.#db.isClosed) return;
              this.#db.hostSet(
                DOCUMENT_PROJECTS_NS,
                documentId,
                JSON.stringify(projectKey),
                this.#now(),
              );
            },
            delete: (documentId) => {
              if (this.#db.isClosed) return;
              this.#db.hostDelete(DOCUMENT_PROJECTS_NS, documentId);
            },
            list: () => {
              if (this.#db.isClosed) return [];
              const entries: DocumentProjectEntry[] = [];
              for (const row of this.#db.hostList(DOCUMENT_PROJECTS_NS)) {
                try {
                  const parsed = JSON.parse(row.valueJson) as unknown;
                  if (typeof parsed === "string" && parsed.trim().length > 0) {
                    entries.push({
                      documentId: row.key,
                      projectKey: parsed.trim(),
                      updatedAt: row.updatedAt,
                    });
                  }
                } catch {}
              }
              return entries;
            },
            clear: () => {
              if (this.#db.isClosed) return;
              for (const row of this.#db.hostList(DOCUMENT_PROJECTS_NS)) {
                this.#db.hostDelete(DOCUMENT_PROJECTS_NS, row.key);
              }
            },
          },
        });
        this.#cloudDocs = cloudStore;
        const cloudHost: Parameters<ConnectorService["useDocuments"]>[0] = {
          store: cloudStore,
          onChange: (ev) => this.#onDocumentChanged(ev),
          canExposeFallback: fallbackProjectKey !== undefined,
          canExpose: async (sessionId, cwd) => {
            const outcome = await cloudStore.resolveOutcomeForSession(sessionId, cwd);
            if (outcome.status === "resolved") return true;
            const fields = {
              session: sessionId,
              reason: outcome.reason,
              ...(outcome.conflicts && outcome.conflicts.length > 0
                ? { conflicts: outcome.conflicts.join(", ") }
                : {}),
            };
            if (outcome.conflicts && outcome.conflicts.length > 0) {
              this.#log.warn("documents_unavailable", fields);
            } else {
              this.#log.info("documents_unavailable", fields);
            }
            return false;
          },
        };
        const gatewayScope = (cred: StoredGatewayCredential | undefined): string | undefined =>
          cred ? `${cred.baseUrl}\0${cred.userId ?? ""}` : undefined;
        let lastGatewayScope = gatewayScope(initialGatewayCredential);
        const syncCloudDocs = (cred: StoredGatewayCredential | undefined) => {
          this.#documentStore = cred || opts.documentProjectKey ? cloudStore : undefined;
          connectors.useDocuments(cred ? cloudHost : undefined);
          if (cloudTicketsHost) connectors.useTickets(cred ? cloudTicketsHost : undefined);
        };
        syncCloudDocs(initialGatewayCredential);
        this.#unsubGatewayDocs = gateway.onChange((_ev, next) => {
          const nextScope = gatewayScope(next);
          const clearPersisted = !next || nextScope !== lastGatewayScope;
          lastGatewayScope = nextScope;
          projectResolver.clearCache();
          cloudStore.clearCache({ clearPersisted });
          syncCloudDocs(next);
        });
      }
    }
    modelProviders.onChange(() => this.#clients.broadcast(P.NOTIFICATIONS.providersChanged, {}));
    modelProviders.team?.onChange(() => this.#clients.broadcast(P.NOTIFICATIONS.teamChanged, {}));
    modelProviders.team?.onAuthNeeded((ev) =>
      this.#clients.broadcast(P.NOTIFICATIONS.gatewayAuthNeeded, ev),
    );
    this.#terminals = new term.Terminals({
      ...(opts.terminals ?? defaultTerminals(process.env)),
      log: this.#log,
      onChanged: (sessionId, terminals) =>
        this.#clients.broadcast(P.TERMINAL_NOTIFICATIONS.changed, { sessionId, terminals }),
    });
    this.#worktreeExec = new WorktreeExecTracker({
      now: this.#now,
      ...(this.#onSettled ? { onSettled: this.#onSettled } : {}),
    });
    const providers = new Map<string, PluginProvider>();
    for (const a of opts.agents) if (a.plugins) providers.set(a.id, a.plugins);
    const extensions = opts.extensions ?? hostExtensions(opts.dataDir);
    this.#plugins = new PluginService({
      db: this.#db,
      providers,
      connectors,
      now: this.#now,
      onChanged: (agentId) => this.#clients.broadcast(P.PLUGINS_CHANGED, { agentId }),
      ...(opts.builtinPlugins ? { builtin: opts.builtinPlugins } : {}),
      ...(opts.sessionPlugins ? { session: opts.sessionPlugins } : {}),
      ...(extensions ? { extensions } : {}),
      warn: (agentId, e) =>
        this.#log.warn("builtin_plugins_failed", { agent: agentId, error: errorText(e) }),
    });
    connectors.onChanged(() => this.#clients.broadcast(P.CONNECTORS_CHANGED, {}));
    this.#turns = new TurnScheduler({
      closing: () => this.#closing,
      draining: () => this.#draining,
      returnStale: (s) => this.#returnStale(s),
      markPrompted: (s, title) =>
        this.#remember(
          s,
          { prompted: true, ...(title !== undefined ? { title, titleFromAgent: true } : {}) },
          false,
        ),
      prepareDoc: (s, job) => this.#prepareDoc(s, job),
      changed: () => this.#changed(),
      publish: (s) => this.#publishQueue(s),
      steer: (s, prompt) => this.#steer(s, prompt),
      send: (s, prompt, sb, claim) => this.#send(s, prompt, sb, claim),
      failed: (s, e) => this.#promptFailed(s, e),
      returnQueue: (s, r) => this.#returnQueue(s, r),
      abandonDoc: (s, job) =>
        this.#answerDoc(s, job, "cancelled", "Taken back before the agent started on this."),
    });
    this.#core = this.#makeCore();
  }

  static async start(
    options: Omit<DaemonOptions, "agents"> & { agents: AgentsFactory },
  ): Promise<Daemon>;
  static async start(options: DaemonOptions): Promise<Daemon>;
  static async start(
    options: Omit<DaemonOptions, "agents"> & { agents: AgentDefinition[] | AgentsFactory },
  ): Promise<Daemon> {
    const dbLog = options.dbOpen?.log ?? options.log;
    const db = await CycleDb.openWithRetry(options.dataDir, {
      ...options.dbOpen,
      ...(dbLog ? { log: dbLog } : {}),
    });
    try {
      const agentSettings = new settings.AgentSettings(db, options.log);
      const clients = new Clients(options.log ?? silentLogger);
      const gateway = new GatewayCredentialStore(db);
      const initialGatewayCredential = await gateway.readCredential();
      const waitMs = options.teamAuthWaitTimeoutMs;
      const team = await TeamProvider.load(gateway, {
        ...(options.log ? { log: options.log } : {}),
        ...(waitMs !== undefined ? { authWaitTimeoutMs: waitMs } : {}),
        hasClients: () => clients.size > 0,
      });
      const providers = new ModelProviders(db, team);
      const agents =
        typeof options.agents === "function"
          ? options.agents(agentSettings, providers)
          : options.agents;
      const schemas: Record<string, Record<string, P.RuntimeProperty>> = {};
      for (const a of agents) if (a.setup?.runtimeSchema) schemas[a.id] = a.setup.runtimeSchema;
      agentSettings.useSchemas(schemas);
      const conn = options.connectors ?? (await ConnectorService.load(db));
      const d = new Daemon(
        { ...options, agents },
        db,
        new SessionIndex(db),
        new AgentDefaults(db),
        agentSettings,
        new AgentOptionsCache(db),
        new FolderTrust(db),
        conn,
        providers,
        gateway,
        clients,
        initialGatewayCredential,
      );
      await d.#plugins.syncExtensions();
      void d.#plugins.ensureBuiltins();
      void d.#resumeHeld();
      return d;
    } catch (e) {
      db.close();
      throw e;
    }
  }

  accept = (stream: ACP.Stream) => {
    const h: { value?: sess.ClientConn } = {};
    return this.#register(h, facing(this.#core, h).connect(stream));
  };
  acceptApp = (app: ACP.ClientApp) => {
    const h: { value?: sess.ClientConn } = {};
    return this.#register(h, facing(this.#core, h).connect(app));
  };
  acceptExecutor = (
    stream: ACP.Stream,
    repos?: Readonly<Record<string, string>>,
    opts?: {
      onInitialized?: () => void;
      verifyPrograms?: readonly string[] | undefined;
      env?: Readonly<Record<string, string>> | undefined;
    },
  ) => {
    const h: { value?: sess.ClientConn } = {};
    return this.#register(
      h,
      executorFacing(
        this.#core,
        h,
        new ExecutorRepoResolver({ dataDir: this.#dataDir, repos }),
        opts,
      ).connect(stream),
      { executor: true },
    );
  };
  acceptExecutorApp = (
    app: ACP.ClientApp,
    repos?: Readonly<Record<string, string>>,
    opts?: {
      verifyPrograms?: readonly string[] | undefined;
      env?: Readonly<Record<string, string>> | undefined;
    },
  ) => {
    const h: { value?: sess.ClientConn } = {};
    return this.#register(
      h,
      executorFacing(
        this.#core,
        h,
        new ExecutorRepoResolver({ dataDir: this.#dataDir, repos }),
        opts,
      ).connect(app),
      { executor: true },
    );
  };

  #register(
    holder: { value?: sess.ClientConn },
    conn: { client: ACP.AgentContext; closed: Promise<void>; close: () => void },
    opts: { executor?: boolean } = {},
  ) {
    const c = acp.clientConn(`c${++this.#counter}`, conn.client, opts);
    holder.value = c;
    this.#clients.add(c);
    this.#lastClientAt = this.#now();
    void conn.closed.then(() => this.#dropped(c));
    return { closed: conn.closed, close: () => conn.close() };
  }

  activity(): Activity[] {
    const out: Activity[] = [];
    for (const s of this.#sessions.values()) {
      if (s.closed) continue;
      const [turn, bg] = [this.#turnInProgress(s), s.backgroundCount()];
      if (turn || bg > 0)
        out.push({
          sessionId: s.id,
          ...(s.entry.title !== undefined ? { title: s.entry.title } : {}),
          turn,
          pending: s.pending.size,
          background: bg,
          queued: s.queue.length,
        });
    }
    out.push(...this.#worktreeExec.activities());
    return out;
  }

  reclaimIdleAgents(): string[] {
    if (
      (this.#agentIdleMs === undefined && this.#attachedAgentIdleMs === undefined) ||
      this.#closing
    )
      return [];
    const [now, reclaimed] = [this.#now(), [] as string[]];
    for (const s of this.#sessions.values()) {
      const limit = s.attachments.size > 0 ? this.#attachedAgentIdleMs : this.#agentIdleMs;
      if (
        limit === undefined ||
        s.closed ||
        !s.link ||
        s.starting ||
        this.#turnInProgress(s) ||
        (s.queue.length > 0 && !s.heldReason) ||
        s.backgroundCount() > 0 ||
        now - s.lastActive < limit
      )
        continue;
      this.#log.info("agent_reclaimed", {
        session: s.id,
        idleSeconds: Math.round((now - s.lastActive) / 1000),
      });
      const link = s.link;
      link?.kill();
      this.#onAgentClosed(s, link);
      reclaimed.push(s.id);
    }
    return reclaimed;
  }

  idleSince(): number | undefined {
    if (
      this.#closing ||
      this.#clients.size > 0 ||
      this.#loading.size > 0 ||
      this.activity().length > 0
    )
      return undefined;
    let since = Math.max(this.#lastClientAt, this.#worktreeExec.lastActive);
    for (const s of this.#sessions.values()) {
      if (s.closed) continue;
      if (s.starting) return undefined;
      since = Math.max(since, s.lastActive);
    }
    return since;
  }

  async quietForUpdate(quietMs: number): Promise<boolean> {
    if (this.#closing || this.#loading.size > 0 || this.activity().length > 0) return false;
    const now = this.#now();
    if (this.#worktreeExec.lastActive > 0 && now - this.#worktreeExec.lastActive < quietMs)
      return false;
    for (const s of this.#sessions.values())
      if (!s.closed && (s.starting || now - s.lastActive < quietMs)) return false;
    return !(await this.#terminals.busy());
  }

  get draining(): boolean {
    return this.#draining;
  }
  drainedForUpdate = async (): Promise<boolean> =>
    !this.#closing && this.activity().length === 0 && !(await this.#terminals.busy());
  #turnInProgress = (s: sess.Session): boolean =>
    s.entry.turnOpen === true || s.busy() || s.pending.size > 0;
  #changed = (): void => this.#clients.broadcast(P.NOTIFICATIONS.sessionListChanged, {});

  setDraining(draining: boolean): void {
    this.#draining = draining;
    if (draining) return;
    for (const s of this.#sessions.values())
      if (
        !s.closed &&
        s.queue.length > 0 &&
        (s.status() === "idle" || s.status() === "stopped") &&
        !this.#turnInProgress(s)
      )
        this.#turns.dispatchNext(s);
  }

  async #resumeHeld(): Promise<void> {
    for (const [id, entry] of this.#index.list()) {
      if (!entry.queued || this.#closing) continue;
      try {
        const s = await this.#session(id);
        if (s.closed) continue;
        const count = s.queue.resumeUpdate((entries) => this.#handBack(s, entries, "interrupted"));
        if (!count) continue;
        this.#log.info("held_prompts_resumed", { session: id, count });
        if ((s.status() === "idle" || s.status() === "stopped") && !this.#turnInProgress(s))
          this.#turns.dispatchNext(s);
      } catch (e) {
        this.#log.warn("held_prompts_resume_failed", { session: id, error: errorText(e) });
      }
    }
  }

  announceUpdate(): void {
    const state = this.#updateState?.();
    if (state) this.#clients.broadcastUpdate(P.NOTIFICATIONS.daemonUpdate, state);
  }

  async noteForcedStop(): Promise<{ sessions: number; background: number }> {
    let [sessions, background] = [0, 0];
    for (const s of this.#sessions.values()) {
      if (s.closed) continue;
      const tasks = s.backgroundCount();
      if (this.#turnInProgress(s) || tasks > 0) sessions++;
      if (!tasks) continue;
      background += tasks;
      await this.#write(s, {
        kind: "update",
        data: {
          sessionUpdate: "notice",
          severity: "warning",
          title: "更新 daemon 时停掉了后台任务",
        },
      });
    }
    return { sessions, background: background + this.#worktreeExec.size };
  }

  removeMigratedLegacy(): void {
    this.#db.removeMigratedLegacy();
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#unsubGatewayDocs?.();
    const [terminals, worktreeExec, authCleanup] = [
      this.#terminals.closeAll(),
      this.#worktreeExec.closeAll(),
      this.#auth.close(),
    ];
    this.#standby.clear();
    for (const s of this.#sessions.values()) {
      const deleted = s.closed;
      if (!deleted && this.#turns.restoreReserved(s)) await this.#publishQueue(s);
      if (!deleted && this.#turnInProgress(s))
        await this.#interrupt(s, "Cycle was stopped while this turn was running");
      s.closed = true;
      s.link?.kill();
      await Promise.all([...s.attachments].map((a) => a.flush?.()));
      for (const a of s.attachments) s.detach(a);
      if (!deleted) await this.#syncLogSummary(s, true);
      await s.log.close();
    }
    this.#sessions.clear();
    this.#cloudDocs?.clearCache();
    this.#connectors.close();
    await Promise.all([
      this.#modelProviders.close(),
      this.#index.flush(),
      this.#optionsCache.flush(),
      terminals,
      worktreeExec,
      authCleanup,
    ]);
    this.#db.close();
  }

  #dropped(conn: sess.ClientConn): void {
    this.#clients.delete(conn);
    this.#terminals.detachAll(conn.id);
    this.#worktreeExec.abortConnection(conn.id);
    this.#auth.onConnectionClosed(conn.id);
    this.#lastClientAt = this.#now();
    for (const s of this.#sessions.values()) {
      s.disconnect(conn, this.#now());
      if (s.returnOwner?.conn === conn && !s.returnOwner.acknowledging) {
        s.returnOwner = undefined;
        this.#offerReturn(s);
      }
      if (![...s.attachments].some((a) => a.conn.elicitation))
        for (const p of [...s.pending.values()])
          if (p.method === ELICITATION)
            this.#settle(s, p, { action: "cancel", _meta: { [M.noClient]: true } });
    }
  }

  #definition(id: string): AgentDefinition {
    const def = this.#agents.get(id);
    if (!def)
      throw new err.RpcError(P.CycleErrorCode.AgentUnavailable, "No such agent", { agent: id });
    return def;
  }

  #session(id: string): Promise<sess.Session> {
    const loaded = this.#sessions.get(id);
    if (loaded?.closed) return Promise.reject(err.sessionNotFound(id));
    if (loaded) return Promise.resolve(loaded);
    const loading = this.#loading.get(id);
    if (loading) return loading;
    const entry = this.#index.get(id);
    if (!entry) return Promise.reject(err.sessionNotFound(id));
    const load = (async () => {
      const s = new sess.Session(id, entry, await this.#store.open(id, "existing"));
      s.lastActive = this.#now();
      if (entry.queued) await this.#restoreQueue(s);
      const last = s.log.lastSeq();
      const clamp: Partial<SessionEntry> = {};
      if ((s.entry.readSeq ?? 0) > last) clamp.readSeq = last;
      if ((s.entry.attentionSeq ?? 0) > last) clamp.attentionSeq = last;
      if (Object.keys(clamp).length > 0) this.#remember(s, clamp, false);
      this.#watch(s);
      await this.#backfill(s);
      void this.#syncLogSummary(s);
      this.#sessions.set(id, s);
      this.#log.debug("session_loaded", { session: id, queued: s.queue.length });
      return s;
    })().finally(() => this.#loading.delete(id));
    this.#loading.set(id, load);
    return load;
  }

  async #trustMeta(cwd: string): Promise<Record<string, boolean>> {
    const real = await realFolder(cwd).catch(() => undefined);
    const trusted = real === undefined ? null : this.#trust.of(real).trusted;
    return trusted === null ? {} : { [M.trusted]: trusted };
  }

  #cwdOf(id: string): string {
    const entry = this.#index.get(id);
    if (!entry || this.#sessions.get(id)?.closed) throw err.sessionNotFound(id);
    return entry.cwd;
  }

  async #applyTrust(folder: string): Promise<void> {
    const running = [...this.#sessions.values()].filter((s) => s.link || s.starting);
    const reals = new Map<string, string | undefined>();
    await Promise.all(
      [...new Set(running.map((s) => s.entry.cwd))].map(async (cwd) =>
        reals.set(cwd, await realFolder(cwd).catch(() => undefined)),
      ),
    );
    for (const s of running) {
      const real = reals.get(s.entry.cwd);
      if (real !== undefined && within(real, folder)) {
        s.markStale("trust");
        this.#restartIfStale(s);
      }
    }
  }

  prewarmAgent = async (agentId: string): Promise<void> => {
    const def = this.#definition(agentId);
    if (!this.#closing) await this.#standby.prewarm(def);
  };

  #reconcileWarmPool(agentId: string, keep?: sess.Session, overrideLimit?: number): void {
    const rawLimit = this.#agents.get(agentId)?.maxAhead;
    const limit = overrideLimit ?? (typeof rawLimit === "function" ? rawLimit() : rawLimit);
    if (limit === undefined) return;
    const ahead = [...this.#sessions.values()].filter(
      (s) =>
        s.entry.agent === agentId &&
        s.link &&
        !s.starting &&
        !s.entry.prompted &&
        s.status() === "idle" &&
        !s.queue.length,
    );
    for (const old of ahead.slice(0, Math.max(0, ahead.length - limit)))
      if (limit === 0 || old !== keep) old.link?.kill();
  }

  #markAgentStale(agentId: string, reason: "auth" | "runtime_config"): void {
    const latest = this.#lastChange.get(agentId) ?? new Map<string, number>();
    latest.set(reason, ++this.#generation);
    this.#lastChange.set(agentId, latest);
    this.#standby.invalidate(agentId);
    for (const s of this.#sessions.values())
      if (s.entry.agent === agentId && (s.link || s.starting)) {
        s.markStale(reason);
        this.#restartIfStale(s);
      }
  }

  #staleSince(s: sess.Session, gen: number): void {
    for (const [reason, last] of this.#lastChange.get(s.entry.agent) ?? [])
      if (last > gen) s.markStale(reason);
  }

  #accountChanged(agentId: string): void {
    this.#reconcileWarmPool(agentId, undefined, 0);
    this.#markAgentStale(agentId, "auth");
    this.#planLimits.delete(agentId);
    this.#observedTier.delete(agentId);
    if (this.#planUsage.delete(agentId))
      this.#clients.broadcast(P.PLAN_USAGE_CHANGED, {
        agent: agentId,
        usage: { windows: [], at: this.#now() },
      });
  }

  #restartIfStale(s: sess.Session): void {
    if (!s.isStale()) return;
    if (!s.link && !s.starting) {
      s.clearStale();
      return;
    }
    if (
      !s.link ||
      s.starting ||
      s.status() !== "idle" ||
      s.queue.length > 0 ||
      s.backgroundSubagents() > 0
    )
      return;
    s.clearStale();
    s.link.kill();
  }

  async #startAgent(s: sess.Session, mode: "new" | "resume", create?: ACP.NewSessionRequest) {
    const removal = this.#cacheRemovals.active(s.entry.agent);
    if (removal) await removal.catch(() => undefined);
    const [def, generation, trust] = [
      this.#definition(s.entry.agent),
      this.#generation,
      await this.#trustMeta(s.entry.cwd),
    ];
    let connected: AgentLink | undefined;
    let endedEarly = false;
    const handlers: LinkHandlers = {
      update: (u, sid) => (s.isChild(sid) ? this.#onChildUpdate(s, sid, u) : this.#onUpdate(s, u)),
      permission: (p, sig) => this.#onPermission(s, p, sig),
      elicitation: (p, sig) => this.#onElicitation(s, p, sig),
      worktree: (call) => this.#worktrees.native(s.id, call),
      closed: () => {
        if (!connected) endedEarly = true;
        else this.#onAgentClosed(s, connected);
      },
    };
    const sessionEnv = commandVariables(s.entry);
    const loopRole =
      s.entry.origin?.kind === "loop" ? (s.entry.origin.role ?? "unknown") : undefined;
    const canStandby =
      mode === "new" &&
      Object.keys(sessionEnv).length === 0 &&
      !(loopRole !== undefined && def.usesLoopRole === true);
    const ahead = canStandby ? await this.#standby.take(s.entry.agent, handlers) : undefined;
    if (!ahead && this.#closing)
      throw new err.RpcError(P.CycleErrorCode.AgentUnavailable, "Cycle is stopping");
    const link =
      ahead ??
      (await AgentLink.connect(def, handlers, {
        sessionId: s.id,
        sessionEnv,
        ...(loopRole !== undefined ? { loopRole } : {}),
      }));
    connected = link;
    s.link = link;
    if (endedEarly) this.#onAgentClosed(s, link);
    try {
      if (this.#closing)
        throw new err.RpcError(P.CycleErrorCode.AgentUnavailable, "Cycle is stopping");
      const own: ACP.McpServer[] =
        (mode === "new" ? create?.mcpServers : undefined) ?? acp.madeWith(s.entry).mcpServers ?? [];
      if (link.mcpHttp) await this.#plugins.beforeAgentStarts(s.entry.agent);
      const taken = new Set(own.flatMap((sv) => (typeof sv.name === "string" ? [sv.name] : [])));
      const mcpServers = [
        ...own,
        ...(link.mcpHttp
          ? await this.#connectors.serversFor(
              s.id,
              s.entry.cwd,
              taken,
              s.entry.agent,
              s.entry.origin,
            )
          : []),
      ];
      const loads =
        def.sessionPlugins === true
          ? this.#plugins.sessionLoadsFor(s.entry.plugins)
          : s.entry.plugins
            ? this.#plugins.sessionPlugins(s.entry.plugins)
            : [];
      const plugins = loads.length > 0 ? { [M.plugins]: loads } : {};
      if (loads.length > 0 && (mode !== "new" || !s.entry.plugins)) {
        await this.#plugins.prepareSession(s.entry.agent).catch((e: unknown) => {
          throw new err.RpcError(
            P.CycleErrorCode.AgentUnavailable,
            "The session plugins could not be made ready",
            { detail: e instanceof Error ? e.message : String(e) },
          );
        });
      }
      if (mode === "new") {
        const created = await link.agent.request(ACP.methods.agent.session.new, {
          ...(create ?? { cwd: s.entry.cwd }),
          ...(mcpServers.length > 0 ? { mcpServers } : {}),
          _meta: { ...(create?._meta ?? {}), ...trust, ...plugins, [M.sessionId]: s.id },
        });
        this.#noteObservedTier(s.entry.agent, created);
        return { link, created, generation };
      }
      s.resuming = true;
      let resumed: ACP.ResumeSessionResponse | undefined;
      try {
        try {
          const { additionalDirectories } = s.entry;
          const { systemPrompt } = acp.madeWith(s.entry);
          const _meta = {
            ...trust,
            ...plugins,
            ...(s.entry.config?.model ? { [M.model]: s.entry.config.model } : {}),
            ...(s.entry.hadTurn ? { [M.hadTurn]: true } : {}),
          };
          resumed = await link.agent.request(ACP.methods.agent.session.resume, {
            sessionId: s.entry.agentSessionId,
            cwd: s.entry.cwd,
            _meta,
            ...(additionalDirectories ? { additionalDirectories } : {}),
            ...(mcpServers.length > 0 ? { mcpServers } : {}),
            ...(systemPrompt !== undefined ? { systemPrompt } : {}),
          });
          this.#noteObservedTier(s.entry.agent, resumed);
          const repl = resumed._meta?.[M.agentSessionId];
          if (repl !== undefined && repl !== s.entry.agentSessionId) {
            if (s.entry.hadTurn || typeof repl !== "string" || !repl.trim())
              throw new Error("Invalid replacement agent session ID");
            await this.#index.update(s.id, { agentSessionId: repl });
            s.entry = { ...s.entry, agentSessionId: repl };
            this.#changed();
          }
        } catch (e) {
          throw new err.RpcError(
            P.CycleErrorCode.ResumeFailed,
            "The agent could not resume the session",
            { sessionId: s.id, detail: e instanceof Error ? e.message : String(e) },
          );
        }
        const resumedWith = sess.currentValues(resumed?.configOptions);
        const missing = Object.fromEntries(
          Object.entries(resumedWith).filter(([k]) => !(k in (s.entry.config ?? {}))),
        );
        if (Object.keys(missing).length > 0)
          this.#remember(s, { config: { ...missing, ...(s.entry.config ?? {}) } });
        const refused: { configId: string; wanted: string }[] = [];
        for (const [configId, value] of sess.orderedConfigEntries(s.entry.config ?? {})) {
          await link.agent
            .request(ACP.methods.agent.session.setConfigOption, {
              sessionId: s.entry.agentSessionId,
              configId,
              type: "id",
              value,
            })
            .catch((e: unknown) => {
              if (typeof (e as { code?: unknown } | null)?.code === "number")
                refused.push({ configId, wanted: value });
            });
        }
        if (refused.length > 0) await this.#configNotRestored(s, refused, resumedWith);
      } finally {
        s.resuming = false;
      }
      const resumedModels = choicesFromConfigOptions(resumed?.configOptions, "model");
      if (resumedModels)
        void this.#optionsCache
          .update(s.entry.agent, "model", resumedModels)
          .catch(() => undefined);
      this.#staleSince(s, generation);
      return { link, created: undefined, generation };
    } catch (e) {
      s.link = undefined;
      this.#connectors.release(s.id);
      this.#cloudDocs?.forgetSession(s.id);
      link.kill();
      throw e;
    }
  }

  async #configNotRestored(
    s: sess.Session,
    refused: { configId: string; wanted: string }[],
    actual: Record<string, string>,
  ): Promise<void> {
    const config = { ...(s.entry.config ?? {}) };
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
      } else
        titles.push(
          `The agent did not accept "${wanted}" for "${configId}", and has not said what it is now.`,
        );
    }
    s.entry = { ...s.entry, config };
    await this.#index.update(s.id, { config });
    this.#changed();
    for (const title of titles)
      await this.#write(s, {
        kind: "update",
        data: { sessionUpdate: "notice", severity: "warning", title },
      });
  }

  async #ensureAgent(s: sess.Session): Promise<AgentLink> {
    s.lastActive = this.#now();
    if (s.starting) return s.starting;
    if (s.link) return s.link;
    s.starting ??= this.#startAgent(s, "resume")
      .then(({ link }) => {
        s.lastActive = this.#now();
        return link;
      })
      .finally(() => {
        s.starting = undefined;
      });
    return s.starting;
  }

  #notePlanUsage(agent: string, update: unknown): void {
    const parsed = P.PlanUsageSchema.safeParse(update);
    if (!parsed.success) return;
    const limits =
      this.#planLimits.get(agent) ?? new Map<string, { window: P.PlanWindow; at: number }>();
    let changed = false;
    for (const w of parsed.data.windows) {
      const known = limits.get(w.kind);
      if (known && known.at > parsed.data.at) continue;
      limits.set(w.kind, { window: w, at: parsed.data.at });
      changed = true;
    }
    if (!changed) return;
    this.#planLimits.set(agent, limits);
    const kept = [...limits.values()];
    const usage: P.PlanUsage = {
      windows: kept.map((l) => l.window),
      at: Math.max(...kept.map((l) => l.at)),
    };
    this.#planUsage.set(agent, usage);
    this.#clients.broadcast(P.PLAN_USAGE_CHANGED, { agent, usage });
  }

  #noteObservedTier(agent: string, response: unknown): void {
    const tier = (response as { _meta?: { antigravity?: { tier?: unknown } } } | undefined)?._meta
      ?.antigravity?.tier;
    if (typeof tier === "string" && tier.trim() !== "")
      this.#observedTier.set(agent, { plan: tier.trim(), observedAt: this.#now() });
  }

  #requireKnownAgent(agent: string): AgentDefinition {
    const def = this.#agents.get(agent);
    if (!def)
      throw new err.RpcError(err.INVALID_PARAMS, `Unknown agent: ${agent}`, {
        reason: "unknown_agent",
        agent,
      });
    return def;
  }

  async #readAgentSetup(p: {
    agent: string;
    refreshUsage?: boolean | undefined;
    forceRefresh?: boolean | undefined;
  }): Promise<P.AgentSetupSnapshot> {
    const def = this.#requireKnownAgent(p.agent);
    const configFile = cfg.readConfigFileStatus(this.#configFile);
    const setup = def.setup;
    if (!setup) {
      const [available, planUsage] = [
        (await def.available?.()) ?? true,
        this.#planUsage.get(def.id),
      ];
      const binary = available
        ? ({ source: "builtin" } as const)
        : ({ source: "missing", problem: "missing" } as const);
      const auth = {
        state: available ? ("auth_unknown" as const) : ("binary_unavailable" as const),
        ...(available ? { unknownReason: "probe_failed" as const } : {}),
        method: available ? ("unknown" as const) : ("none" as const),
        signInModes: [],
        canSignOut: false,
        loginCommand: loginCommandFor(def.id, this.#dataDir),
      };
      const runtime = {
        schemaVersion: 1 as const,
        schema: { type: "object" as const, properties: {} },
        values: {},
        overrides: [],
        revision: 0,
      };
      const environment = {
        configFile,
        dataDir: join(this.#dataDir, def.id),
        customDataDir: false,
        allowEnv: [],
        envNames: [],
      };
      return {
        agent: def.id,
        name: def.name,
        available,
        binary,
        auth,
        ...(planUsage ? { planUsage } : {}),
        canRefreshUsage: false,
        runtime,
        environment,
      };
    }
    const [binary, authProbe] = await Promise.all([
      setup.probeBinary(p.forceRefresh === true ? { forceRefresh: true } : {}),
      setup.readAuth({
        ...(p.refreshUsage !== undefined ? { refreshUsage: p.refreshUsage } : {}),
        ...(p.forceRefresh !== undefined ? { forceRefresh: p.forceRefresh } : {}),
      }),
    ]);
    if (authProbe.planUsage)
      this.#notePlanUsage(def.id, { sessionUpdate: P.PLAN_USAGE_UPDATE, ...authProbe.planUsage });
    const obs = this.#observedTier.get(def.id);
    const account =
      authProbe.state === "signed_in" && obs && !authProbe.account?.plan
        ? { ...authProbe.account, plan: obs.plan, tierObservedAt: obs.observedAt }
        : authProbe.account;
    const [planUsage, available, authState] = [
      this.#planUsage.get(def.id),
      binary.problem === undefined && ((await def.available?.()) ?? true),
      this.#auth.stateFor(def.id) ?? authProbe.state,
    ];
    const auth = {
      state: authState,
      ...(authState === "auth_unknown" && authProbe.unknownReason
        ? { unknownReason: authProbe.unknownReason }
        : {}),
      method: authProbe.method,
      ...(authProbe.viaEnv !== undefined ? { viaEnv: authProbe.viaEnv } : {}),
      ...(account ? { account } : {}),
      signInModes: [...setup.signInModes()],
      canSignOut: setup.canSignOut(),
      loginCommand: setup.loginCommand,
    };
    return {
      agent: def.id,
      name: def.name,
      available,
      binary,
      auth,
      ...(planUsage ? { planUsage } : {}),
      canRefreshUsage: setup.canRefreshUsage,
      runtime: setup.runtimeSnapshot(this.#agentSettings),
      environment: { configFile, ...setup.diagnostics() },
    };
  }

  #notifyAgentSetupChanged = (agent: string, revision?: number): void =>
    this.#clients.broadcast(
      P.AGENT_SETUP_CHANGED,
      revision !== undefined ? { agent, revision } : { agent },
    );

  async #setAgentRuntime(p: {
    agent: string;
    patch: Record<string, P.AgentRuntimePatchValue>;
    expectedRevision: number;
  }) {
    const setup = this.#requireKnownAgent(p.agent).setup;
    const schema = setup?.runtimeSchema ?? {};
    const before = setup?.runtimeSnapshot(this.#agentSettings).values ?? {};
    try {
      await this.#agentSettings.patch(p.agent, p.patch, p.expectedRevision, schema);
    } catch (e) {
      if (e instanceof settings.AgentSettingsConflictError)
        throw new err.RpcError(err.INVALID_PARAMS, e.message, {
          reason: "revision_conflict",
          currentRevision: e.currentRevision,
        });
      if (e instanceof settings.AgentSettingsCorruptError)
        throw new err.RpcError(P.CycleErrorCode.InvalidConfig, settings.AGENT_SETTINGS_UNREADABLE, {
          reason: "file_corrupt",
        });
      if (e instanceof settings.AgentSettingsValidationError)
        throw new err.RpcError(P.CycleErrorCode.InvalidConfig, e.message, {
          reason: e.reason,
          ...(e.field !== undefined ? { field: e.field } : {}),
        });
      throw e;
    }
    const after = setup?.runtimeSnapshot(this.#agentSettings) ?? {
      values: {} as Record<string, string | number | boolean>,
      overrides: [] as string[],
      revision: this.#agentSettings.revisionOf(p.agent),
    };
    let [reconcileWarm, markStale] = [false, false];
    for (const [k, prop] of Object.entries(schema)) {
      if (before[k] === after.values[k]) continue;
      if (prop._meta?.[M.applyScope] === "immediate") reconcileWarm = true;
      else if (prop._meta?.[M.applyScope] === "next_idle_restart") markStale = true;
    }
    if (reconcileWarm) this.#reconcileWarmPool(p.agent);
    if (markStale) this.#markAgentStale(p.agent, "runtime_config");
    this.#notifyAgentSetupChanged(p.agent, after.revision);
    return { values: after.values, overrides: after.overrides, revision: after.revision };
  }

  #setupProviderFor(agent: string) {
    const def = this.#requireKnownAgent(agent);
    if (!def.setup)
      throw new err.RpcError(err.INVALID_PARAMS, `Setup not supported for agent: ${agent}`, {
        reason: "unsupported_mode",
        agent,
      });
    return def.setup;
  }

  #onChildUpdate(s: sess.Session, childId: string, update: ACP.SessionUpdate): void {
    if (s.resuming || s.historyError !== undefined || this.#closing) return;
    const kind = (update as { sessionUpdate?: unknown }).sessionUpdate;
    if (typeof kind === "string" && P.CHILD_UPDATE_KINDS.has(kind))
      void this.#write(s, {
        kind: "update",
        data: { sessionUpdate: P.CHILD_UPDATE, childId, update } satisfies P.ChildUpdate,
      });
  }

  #onUpdate(s: sess.Session, update: ACP.SessionUpdate): void {
    const kind = (update as { sessionUpdate?: unknown }).sessionUpdate;
    if (kind === P.PLAN_USAGE_UPDATE) {
      if (!s.isStaleFor("auth")) this.#notePlanUsage(s.entry.agent, update);
      return;
    }
    if (kind === P.CHILD_UPDATE) return;
    const sid = (update as { sessionId?: unknown }).sessionId;
    if (kind === "subagent_update" && typeof sid === "string") s.noteChild(sid);
    if (s.resuming || s.historyError !== undefined || this.#closing) return;
    if (
      kind === P.PROMPT_SUGGESTION_UPDATE &&
      (!s.promptSuggestions ||
        s.status() !== "idle" ||
        !P.PromptSuggestionUpdateSchema.safeParse(update).success)
    )
      return;
    const st = (update as { state?: unknown }).state;
    if (kind === "state_update" && (st === "running" || st === "idle" || st === "requires_action"))
      s.agentState = st;
    if (s.turnDoc && kind === "agent_message_chunk") {
      const u = update as { messageId?: unknown; content?: { type?: unknown; text?: unknown } };
      if (u.content?.type === "text" && typeof u.content.text === "string") {
        const id = typeof u.messageId === "string" ? u.messageId : "";
        s.turnDoc.said.set(id, (s.turnDoc.said.get(id) ?? "") + u.content.text);
        s.turnDoc.lastId = id;
      }
    }
    if (s.turnDoc && kind === "tool_call") s.turnDoc.said.delete("");
    if (!this.#persistUpdate(s, update)) return;
    const ended = turnEnd(update);
    if (!ended) return;
    this.#finishDoc(s, ended.stopReason);
    if (ended.stopReason === "error")
      this.#log.warn("turn_ended", {
        session: s.id,
        stopReason: ended.stopReason,
        code: ended.code,
      });
    else this.#log.info("turn_ended", { session: s.id, stopReason: ended.stopReason });
    this.#turns.afterTurn(s, ended.stopReason);
    this.#onSettled?.();
    this.#restartIfStale(s);
  }

  #persistUpdate(s: sess.Session, update: ACP.SessionUpdate): boolean {
    if (!this.#learn(s, update)) return false;
    const kind = (update as { sessionUpdate: string }).sessionUpdate;
    const echo = update as { content?: unknown };
    const content =
      kind === "user_message" ? men.collapseSessionMentions(echo.content) : echo.content;
    const kept = content === echo.content ? update : { ...update, content };
    const bgChanged =
      (kind === "subagent_update" &&
        s.noteSubagent(update as unknown as Record<string, unknown>)) ||
      (kind === P.TASK_UPDATE && s.noteTask(update as unknown as Record<string, unknown>));
    void this.#write(s, { kind: "update", data: kept }).then((written) => {
      if (written && (kind === "state_update" || bgChanged)) this.#changed();
      if (written && bgChanged) {
        this.#restartIfStale(s);
        if (s.backgroundCount() === 0) this.#onSettled?.();
      }
    });
    return true;
  }

  async #restoreQueue(s: sess.Session): Promise<void> {
    let unknown: P.QueueEntry | undefined;
    for (const rec of await s.log.read()) {
      if (rec.kind === "meta") {
        const ack = (rec.data as { acknowledgedReturn?: string }).acknowledgedReturn;
        if (ack) s.returns.delete(ack);
      } else if (
        rec.kind === "update" &&
        (rec.data as { sessionUpdate?: string } | null)?.sessionUpdate === P.QUEUE_UPDATE
      ) {
        const parsed = P.QueueUpdateSchema.safeParse(rec.data);
        if (!parsed.success) continue;
        const { entries, dispatching, returnId, returned, reason } = parsed.data;
        unknown = dispatching;
        s.queue.restore(entries);
        if (returnId && returned && reason)
          s.returns.set(returnId, { returned, reason, durable: true });
      }
    }
    if (unknown)
      await (unknown.doc ? this.#publishQueue(s) : this.#saveReturn(s, [unknown], "interrupted"));
  }

  #indexQueue(s: sess.Session, queued: boolean): Promise<boolean> {
    if ((s.entry.queued === true) !== queued) {
      const patch = { queued: queued ? true : undefined } as Partial<SessionEntry>;
      s.entry = { ...s.entry, ...patch };
      s.queueIndexed = this.#index.update(s.id, patch).then(
        () => true,
        (e) => {
          this.#historyFailed(s, e);
          return false;
        },
      );
    }
    return s.queueIndexed;
  }

  #hasQueueWork = (s: sess.Session): boolean =>
    Boolean(s.queue.dispatching || s.queue.length || s.returns.size);

  #publishQueue(
    s: sess.Session,
    back?: { returnId: string; returned: P.QueueEntry[]; reason: P.QueueReason },
  ): Promise<boolean> {
    const queued = this.#hasQueueWork(s);
    const indexed = queued ? this.#indexQueue(s, true) : s.queueIndexed;
    const data = {
      sessionUpdate: P.QUEUE_UPDATE,
      entries: s.queue.snapshot(),
      ...(s.queue.dispatching ? { dispatching: s.queue.dispatching } : {}),
      ...(s.queue.holdsUpdate ? { hold: "update" } : {}),
      ...(back ?? {}),
    };
    return Promise.all([indexed, this.#write(s, { kind: "update", data })]).then(
      ([ok, written]) => {
        if (!ok) return false;
        if (written) {
          if (!queued && !this.#hasQueueWork(s)) void this.#indexQueue(s, false);
          this.#changed();
        }
        return written;
      },
    );
  }

  #returnQueue(s: sess.Session, reason: P.QueueReason, force = false): void {
    if (this.#closing) return;
    const restored = reason !== "interrupted" && this.#turns.restoreReserved(s);
    if (restored && reason === "cancelled") {
      s.agentState = "idle";
      this.#persistUpdate(s, {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "cancelled",
      } as ACP.SessionUpdate);
    }
    if (!s.queue.length) return;
    if (!force && !s.attachments.size) {
      s.heldReason ??= reason;
      if (restored) void this.#publishQueue(s);
      return;
    }
    this.#handBack(s, s.queue.takeAll(), reason);
  }

  #handBack(s: sess.Session, entries: P.QueueEntry[], reason: P.QueueReason): void {
    const returned = entries.filter((e) => !e.doc);
    for (const e of entries)
      if (e.doc)
        this.#answerDoc(
          s,
          e.doc,
          reason === "cancelled" ? "cancelled" : "failed",
          reason === "cancelled"
            ? "Stopped before the agent started on this."
            : "This was not given to the agent.",
        );
    s.heldReason = undefined;
    void (returned.length === 0 ? this.#publishQueue(s) : this.#saveReturn(s, returned, reason));
  }

  async #saveReturn(
    s: sess.Session,
    returned: P.QueueEntry[],
    reason: P.QueueReason,
  ): Promise<void> {
    const returnId = randomUUID();
    const batch = { returned, reason, durable: false };
    s.returns.set(returnId, batch);
    batch.durable = await this.#publishQueue(s, { returnId, returned, reason });
    this.#offerReturn(s);
  }

  #offerReturn(s: sess.Session): void {
    if (s.closed || s.historyError || s.returnOwner) return;
    const first = s.returns.entries().next().value;
    const recipient = [...s.attachments].find((a) => a.ready);
    if (!first?.[1].durable || !recipient) return;
    const [returnId, { returned, reason }] = first;
    const { conn } = recipient;
    s.returnOwner = { conn, id: returnId, acknowledging: false };
    const update = {
      sessionUpdate: P.QUEUE_UPDATE,
      entries: s.queue.snapshot(),
      returnId,
      returned,
      reason,
    };
    void conn
      .notify(SESSION_UPDATE, { sessionId: s.id, update })
      .then(
        () => (!conn.ackReturns ? this.#ackReturn(s, conn, returnId) : undefined),
        () => {
          recipient.ready = false;
          if (s.returnOwner?.conn === conn && s.returnOwner.id === returnId) {
            s.returnOwner = undefined;
            this.#offerReturn(s);
          }
        },
      )
      .catch(() => {});
  }

  async #ackReturn(s: sess.Session, conn: sess.ClientConn, id: string): Promise<boolean> {
    const owner = s.returnOwner;
    if (!owner || owner.id !== id || owner.conn !== conn || owner.acknowledging) return false;
    owner.acknowledging = true;
    if (!(await this.#write(s, { kind: "meta", data: { acknowledgedReturn: id } })))
      throw err.logUnavailable(s.id, s.historyError ?? sess.HISTORY_NOT_SAVED);
    s.returns.delete(id);
    s.returnOwner = undefined;
    void this.#indexQueue(s, this.#hasQueueWork(s));
    this.#offerReturn(s);
    return true;
  }

  #returnStale(s: sess.Session): void {
    if ((s.status() === "idle" || s.status() === "stopped") && !s.queue.holdsUpdate)
      this.#returnQueue(s, s.heldReason ?? "interrupted", true);
  }

  #promptFailed(s: sess.Session, e: unknown): void {
    const code = (e as { code?: unknown } | null)?.code;
    this.#log.warn("prompt_failed", {
      session: s.id,
      code: code as number | undefined,
      error: errorText(e),
    });
    s.agentState = "idle";
    this.#changed();
    this.#endTurnWithError(
      s,
      typeof code === "number" ? code : err.INTERNAL_ERROR,
      e instanceof Error ? e.message : String(e),
    );
  }

  async #steer(
    s: sess.Session,
    prompt: ACP.ContentBlock[],
  ): Promise<ACP.PromptResponse | undefined> {
    if (
      this.#cacheRemovals.active(s.entry.agent) ||
      this.#definition(s.entry.agent).steer !== true ||
      !s.link
    )
      return;
    try {
      const ans = await s.link.agent.request(ACP.methods.agent.session.prompt, {
        sessionId: s.entry.agentSessionId,
        prompt: await this.#expand(s, prompt),
        _meta: { [M.steer]: true },
      });
      return { ...ans, _meta: { ...(ans._meta ?? {}), [M.steered]: true } };
    } catch {
      return undefined;
    }
  }

  async #send(
    s: sess.Session,
    given: ACP.ContentBlock[],
    stopsBefore: number,
    claim: () => boolean,
  ): Promise<ACP.PromptResponse> {
    const starting = this.#ensureAgent(s);
    starting.catch(() => undefined);
    s.preparing++;
    let prompt: ACP.ContentBlock[];
    try {
      const removal = this.#cacheRemovals.active(s.entry.agent);
      if (removal) await removal.catch(() => undefined);
      prompt = await this.#expand(s, given);
    } finally {
      s.preparing--;
    }
    const link = await starting;
    if (s.closed || this.#closing)
      throw new err.RpcError(P.CycleErrorCode.AgentUnavailable, "Session is closing");
    if (!claim()) return { messageId: randomUUID() };
    if (s.historyError !== undefined) throw err.logUnavailable(s.id, s.historyError);
    if (s.startingCancels !== stopsBefore) {
      this.#onUpdate(s, {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "cancelled",
      } as ACP.SessionUpdate);
      return { messageId: randomUUID() };
    }
    const metaPart =
      s.promptSuggestions !== undefined
        ? { _meta: { [M.promptSuggestions]: s.promptSuggestions } }
        : {};
    return link.agent.request(ACP.methods.agent.session.prompt, {
      sessionId: s.entry.agentSessionId,
      prompt,
      ...metaPart,
    });
  }

  async #expand(s: sess.Session, prompt: ACP.ContentBlock[]): Promise<ACP.ContentBlock[]> {
    if (!men.mentionsSession(prompt)) return prompt;
    const embedded = this.#definition(s.entry.agent).promptCapabilities?.embeddedContext != null;
    const read = async (sid: string): Promise<men.Mentioned> => {
      if (sid === s.id) return { found: false, why: "self" };
      if (!this.#index.get(sid)) return { found: false, why: "missing" };
      const other = await this.#session(sid).catch(() => undefined);
      if (!other) return { found: false, why: "missing" };
      if (other.historyError !== undefined) return { found: false, why: "unreadable" };
      return {
        found: true,
        title: other.entry.title,
        records: await other.log.read(undefined, { stored: true }),
      };
    };
    const expanded = acp.asPrompt(await men.expandSessionMentions(prompt, read, embedded));
    this.#log.info("session_mentions_expanded", {
      session: s.id,
      count: prompt.filter((b, i) => b !== expanded[i]).length,
    });
    return expanded;
  }

  async #onDocumentChanged(ev: P.DocumentChanged): Promise<void> {
    const s = await this.#session(ev.sessionId).catch(() => undefined);
    if (s) {
      await this.#write(s, {
        kind: "update",
        data: {
          sessionUpdate: P.DOCUMENT_CHANGED,
          documentId: ev.documentId,
          title: ev.title,
          version: ev.version,
          kind: ev.kind,
        },
      });
    }
    this.#clients.broadcast(P.DOCUMENT_CHANGED, ev);
  }

  async #onTicketChanged(ev: P.TicketChanged): Promise<void> {
    const s = await this.#session(ev.sessionId).catch(() => undefined);
    if (s) {
      const { sessionId: _sid, ...record } = ev;
      await this.#write(s, {
        kind: "update",
        data: {
          sessionUpdate: P.TICKET_CHANGED,
          ...record,
        },
      });
    }
    this.#clients.broadcast(P.TICKET_CHANGED, ev);
  }

  async #write(s: sess.Session, rec: NewRecord): Promise<boolean> {
    if (s.historyError !== undefined || s.closed) return false;
    try {
      const data = checkToolResult(rec.kind, redactRecord(rec.kind, rec.data));
      if (rec.kind === "update" && isCommandsData(data)) {
        const key = commandsKey(data);
        if ((s.lastCommands ?? s.log.lastCommands()) === key) return true;
        s.lastCommands = key;
      }
      await s.log.append({ ...rec, data });
      return true;
    } catch (e) {
      if (!s.closed) this.#historyFailed(s, e);
      return false;
    }
  }

  #historyFailed(s: sess.Session, e: unknown): void {
    if (s.historyError !== undefined) return;
    this.#log.error("history_write_failed", { session: s.id, error: errorText(e) });
    s.historyError = e instanceof Error ? e.message : String(e);
    for (const p of [...s.pending.values()]) {
      s.pending.delete(p.requestId);
      p.resolve(p.cancelled);
      this.#tellResolved(s, p, p.cancelled);
    }
    s.agentState = "idle";
    void s.link?.agent
      .notify(ACP.methods.agent.session.cancel, { sessionId: s.entry.agentSessionId })
      .catch(() => undefined);
    const update = {
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "error",
      error: { code: P.CycleErrorCode.LogUnavailable, message: sess.HISTORY_NOT_SAVED },
    };
    for (const a of s.attachments)
      this.#clients.tell(a.conn, SESSION_UPDATE, { sessionId: s.id, update });
    this.#changed();
  }

  #watch(s: sess.Session): void {
    s.log.subscribe((rec) => {
      if (rec.kind !== "meta") s.lastActive = this.#now();
      if (rec.kind === "request") {
        this.#remember(s, { attentionSeq: rec.seq });
        return;
      }
      if (rec.kind !== "update") return;
      const u = rec.data as Record<string, unknown>;
      const turnOpen = opensOrEndsTurn(u);
      if (turnOpen !== undefined && s.entry.turnOpen !== turnOpen)
        this.#remember(s, { turnOpen }, false);
      if (turnOpen === false) void this.#syncLogSummary(s);
      if (u.sessionUpdate === "user_message" && !s.entry.prompted) {
        this.#remember(s, { prompted: true });
        return;
      }
      if (
        u.sessionUpdate === "state_update" &&
        (u.state === "requires_action" || (u.state === "idle" && u.stopReason !== undefined))
      ) {
        this.#remember(s, { attentionSeq: rec.seq }, false);
        if (u.state === "idle") s.turnEnded = s.agentState === "idle";
      }
    });
  }

  #learn(s: sess.Session, update: ACP.SessionUpdate): boolean {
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
      !s.entry.hadTurn
    ) {
      this.#remember(s, { hadTurn: true }, false);
    } else if (u.sessionUpdate === "config_option_update" && Array.isArray(u.configOptions)) {
      const [existing, next] = [s.entry.config ?? {}, sess.currentValues(u.configOptions)];
      if (Object.entries(next).some(([k, v]) => existing[k] !== v))
        this.#remember(s, { config: { ...existing, ...next } });
      const models = choicesFromConfigOptions(u.configOptions, "model");
      if (models)
        void this.#optionsCache.update(s.entry.agent, "model", models).catch(() => undefined);
    } else if (u.sessionUpdate === "usage_update") {
      const usage = P.SessionUsageSchema.safeParse(update);
      if (usage.success) {
        const { cost, ...rest } = usage.data;
        this.#remember(s, { usage: { ...rest, ...(cost ? { cost } : {}) } });
      }
    } else if (u.sessionUpdate === "session_info_update") {
      const { title, titleFromAgent } = s.entry;
      const said = Object.keys(update).filter((k) => k !== "sessionUpdate" && k !== "title");
      if (u.title === title && titleFromAgent && !said.length) return false;
      if (typeof u.title === "string" && u.title !== "" && (title === undefined || titleFromAgent))
        this.#remember(s, { title: u.title, titleFromAgent: true });
      else if (typeof u.title === "string") return false;
    }
    return true;
  }

  #remember(s: sess.Session, patch: Partial<SessionEntry>, announce = true): void {
    s.entry = { ...s.entry, ...patch };
    if (!this.#index.get(s.id)) return;
    void this.#index.update(s.id, patch).then(
      () => {
        if (announce) this.#changed();
      },
      () => undefined,
    );
  }

  #stateChanged(s: sess.Session, before: sess.SessionStatus): void {
    if (s.status() === before || s.closed) return;
    const update = s.snapshot();
    for (const a of s.attachments)
      if (a.ready) this.#clients.tell(a.conn, SESSION_UPDATE, { sessionId: s.id, update });
  }

  async #ask<T>(
    s: sess.Session,
    method: string,
    params: { _meta?: Record<string, unknown> | null },
    how: { cancelled: T; answer: (response: unknown) => T },
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.#closing || signal?.aborted) return how.cancelled;
    const requestId = s.nextRequestId();
    const clientParams = {
      ...redactParams(params),
      sessionId: s.id,
      _meta: { ...(params._meta ?? {}), [M.requestId]: requestId },
    };
    let resolve: (o: unknown) => void = () => {};
    const outcome = new Promise<T>((r) => {
      resolve = r as (o: unknown) => void;
    });
    const pending: sess.Pending = {
      requestId,
      method,
      cancelled: how.cancelled,
      answer: how.answer,
      params: clientParams,
      asked: new Set(),
      resolve,
    };
    const before = s.status();
    s.pending.set(requestId, pending);
    if (
      !(await this.#write(s, {
        kind: "request",
        data: { requestId, method, params: clientParams },
      }))
    ) {
      s.pending.delete(requestId);
      return how.cancelled;
    }
    this.#stateChanged(s, before);
    const withdraw = () => this.#settle(s, pending, pending.cancelled);
    if (signal?.aborted) withdraw();
    else signal?.addEventListener("abort", withdraw, { once: true });
    return outcome.finally(() => signal?.removeEventListener("abort", withdraw));
  }

  async #onPermission(
    s: sess.Session,
    params: ACP.RequestPermissionRequest,
    signal?: AbortSignal,
  ): Promise<ACP.RequestPermissionResponse> {
    const { [M.subagentId]: _said, ...meta } = params._meta ?? {};
    const _meta = s.isChild(params.sessionId)
      ? { ...meta, [M.subagentId]: params.sessionId }
      : meta;
    return {
      outcome: await this.#ask(
        s,
        REQUEST_PERMISSION,
        { ...params, _meta },
        { cancelled: acp.PERMISSION_CANCELLED, answer: acp.permissionOutcome(params.options) },
        signal,
      ),
    };
  }

  async #onElicitation(
    s: sess.Session,
    params: ACP.CreateElicitationRequest,
    signal?: AbortSignal,
  ): Promise<ACP.CreateElicitationResponse> {
    if (![...s.attachments].some((a) => a.conn.elicitation))
      return { action: "cancel", _meta: { [M.noClient]: true } };
    return this.#ask(
      s,
      ELICITATION,
      params,
      { cancelled: { action: "cancel" }, answer: acp.elicitationAnswer },
      signal,
    );
  }

  #offer(s: sess.Session, p: sess.Pending, a: sess.Attachment): void {
    if (
      !s.pending.has(p.requestId) ||
      p.asked.has(a) ||
      (p.method === ELICITATION && !a.conn.elicitation)
    )
      return;
    p.asked.add(a);
    a.conn
      .request(p.method, p.params)
      .then((ans) => this.#settle(s, p, p.answer(ans), a))
      .catch(() => {
        p.asked.delete(a);
        if (p.method === ELICITATION && !p.asked.size)
          this.#settle(s, p, { action: "cancel", _meta: { [M.noClient]: true } });
      });
  }

  #settle(s: sess.Session, p: sess.Pending, outcome: unknown, by?: sess.Attachment): void {
    const before = s.status();
    if (!s.pending.delete(p.requestId)) return;
    this.#stateChanged(s, before);
    this.#changed();
    const shown = p.method === ELICITATION ? withoutContent(outcome) : outcome;
    void this.#write(s, {
      kind: "response",
      data: { requestId: p.requestId, outcome: shown, by: by?.conn.id ?? "daemon" },
    }).then((written) => {
      p.resolve(written ? outcome : p.cancelled);
      this.#tellResolved(s, p, written ? shown : p.cancelled, by);
    });
  }

  #cloudDocAdapter(documentId: string, opts: { version?: number; sessionId?: string } = {}) {
    const store = this.#documentStore;
    if (!store) {
      throw new err.RpcError(err.INTERNAL_ERROR, "Document store is not configured", {
        reason: "not_configured",
      });
    }
    return documentStoreDocAdapter(store, {
      documentId,
      ...(opts.version !== undefined ? { version: opts.version } : {}),
      ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
    });
  }

  #trackDocFinish(documentId: string, work: () => Promise<void>): void {
    const prev = this.#docFinishes.get(documentId) ?? Promise.resolve();
    const next = prev.then(work, work).catch(() => undefined);
    this.#docFinishes.set(documentId, next);
    void next.then(() => {
      if (this.#docFinishes.get(documentId) === next) this.#docFinishes.delete(documentId);
    });
  }

  #dropLegacyDoc(s: sess.Session, job: P.DocJob): void {
    this.#log.warn("doc_turn_dropped_legacy", {
      session: s.id,
      path: job.path,
      commentId: job.commentId,
    });
    this.#clients.broadcast(P.DOC_CHANGED, {
      sessionId: s.id,
      path: job.path,
      version: "",
      comment: { commentId: job.commentId, outcome: "failed" },
    });
  }

  async #prepareDoc(s: sess.Session, job: P.DocJob): Promise<sess.DocTurnBefore | undefined> {
    if (job.documentId === undefined) {
      this.#dropLegacyDoc(s, job);
      throw new err.RpcError(
        err.INVALID_PARAMS,
        "Repository sidecar annotations have been removed; use cloud documents",
        { path: job.path, reason: "unsupported" },
      );
    }
    const pending = this.#docFinishes.get(job.documentId);
    if (pending) await pending;
    const store = this.#documentStore;
    if (!store) {
      throw new err.RpcError(err.INTERNAL_ERROR, "Document store is not configured", {
        reason: "not_configured",
      });
    }
    const snap = await store.read({ documentId: job.documentId });
    const cwd = this.#cwdOf(s.id);
    await writeTextInside(cwd, job.path, snap.content);
    return {
      version: String(snap.version),
      materialized: {
        cwd,
        relPath: job.path,
        text: snap.content,
        documentVersion: snap.version,
        ownerSessionId: snap.createdBySessionId || s.id,
      },
    };
  }

  #finishDoc(s: sess.Session, stopReason: string): void {
    const turn = s.turnDoc;
    if (!turn) return;
    s.turnDoc = undefined;
    if (turn.job.documentId !== undefined) {
      this.#finishCloudDoc(s, turn, stopReason);
    } else {
      this.#dropLegacyDoc(s, turn.job);
    }
  }

  #finishCloudDoc(
    s: sess.Session,
    turn: NonNullable<sess.Session["turnDoc"]>,
    stopReason: string,
  ): void {
    const documentId = turn.job.documentId;
    if (documentId === undefined) return;
    this.#trackDocFinish(documentId, async () => {
      const before = await turn.before.catch(() => undefined);
      const mat = before?.materialized;
      const cleanup = () =>
        mat
          ? removeMaterializedInside(mat.cwd, mat.relPath).catch(() => undefined)
          : Promise.resolve();

      if (stopReason !== "end_turn") {
        await cleanup();
        const outcome: P.DocOutcome = stopReason === "cancelled" ? "cancelled" : "failed";
        const text =
          stopReason === "cancelled"
            ? "Stopped before the agent finished."
            : "The agent could not finish this: it stopped with an error.";
        await this.#writeCloudDocReply(s, turn.job, outcome, text);
        return;
      }

      const said = (turn.lastId === undefined ? "" : (turn.said.get(turn.lastId) ?? "")).trim();
      const baseReply = said === "" ? "The agent finished without writing a reply." : said;
      const store = this.#documentStore;
      if (!mat || !store) {
        await cleanup();
        await this.#writeCloudDocReply(
          s,
          turn.job,
          "failed",
          "The agent could not finish this: the document store is unavailable.",
        );
        return;
      }

      const diskText = await readTextInside(mat.cwd, mat.relPath, store.maxContentBytes).catch(
        () => undefined,
      );
      await cleanup();

      if (turn.job.intent === "ask") {
        const localChanged = diskText !== undefined && diskText !== mat.text;
        const latestSnap = await store.read({ documentId }).catch(() => undefined);
        const expectedVersion = turn.job.version ?? mat.documentVersion;
        const currentVersion = latestSnap?.latestVersion ?? latestSnap?.version;
        const remoteChanged = currentVersion !== undefined && currentVersion > expectedVersion;
        let replyText = baseReply;
        if (localChanged && remoteChanged) {
          replyText = `${baseReply}\n\nNote: The document was modified during this ask turn (now version ${currentVersion}); local edits were not saved.`;
        } else if (localChanged) {
          replyText = `${baseReply}\n\nNote: The document was modified during this ask turn; changes were not saved.`;
        } else if (remoteChanged) {
          replyText = `${baseReply}\n\nNote: The document was modified during this ask turn (updated from version ${expectedVersion} to version ${currentVersion}).`;
        }
        await this.#writeCloudDocReply(s, turn.job, "answered", replyText);
        return;
      }

      if (diskText === undefined || diskText === mat.text) {
        await this.#writeCloudDocReply(s, turn.job, "answered", baseReply);
        return;
      }

      try {
        const updated = await store.update({
          sessionId: mat.ownerSessionId,
          documentId,
          content: diskText,
          baseVersion: mat.documentVersion,
        });
        await this.#writeCloudDocReply(s, turn.job, "edited", baseReply, updated.version);
      } catch (e: unknown) {
        const failText = isDocVersionConflict(e)
          ? "Could not save the edited document because it was changed concurrently. Please try again."
          : "Could not save the edited document. Please try again.";
        await this.#writeCloudDocReply(s, turn.job, "failed", failText);
      }
    });
  }

  async #writeCloudDocReply(
    s: sess.Session,
    job: P.DocJob,
    outcome: P.DocOutcome,
    text: string,
    overrideVersion?: number,
  ): Promise<void> {
    const documentId = job.documentId;
    if (documentId === undefined) return;
    const adapter = this.#cloudDocAdapter(documentId, { sessionId: s.id });
    const reply = {
      text,
      author: { name: s.entry.agent, kind: "agent" as const },
      resolve: outcome === "edited",
    };
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { version } = await this.#docs.replyAdapter(adapter, job.commentId, reply);
        const broadcastVersion = overrideVersion ?? Number(version);
        this.#log.info("doc_turn_done", { session: s.id, outcome });
        this.#clients.broadcast(P.DOC_CHANGED, {
          documentId,
          version: broadcastVersion,
          comment: { commentId: job.commentId, outcome },
        });
        return;
      } catch (e: unknown) {
        lastError = e;
      }
    }
    const reason = (lastError as { data?: { reason?: unknown } } | null)?.data?.reason;
    this.#log.warn("doc_turn_unwritten", {
      session: s.id,
      outcome,
      reason: typeof reason === "string" ? reason : "error",
    });
    if (overrideVersion !== undefined) {
      this.#clients.broadcast(P.DOC_CHANGED, {
        documentId,
        version: overrideVersion,
        comment: { commentId: job.commentId, outcome: "failed" },
      });
    }
  }

  #answerDoc(
    s: sess.Session,
    job: P.DocJob,
    outcomeOf: P.DocOutcome | Promise<P.DocOutcome>,
    text: string,
  ): void {
    const documentId = job.documentId;
    if (documentId === undefined) {
      this.#dropLegacyDoc(s, job);
      return;
    }
    this.#trackDocFinish(documentId, async () => {
      const outcome = await Promise.resolve(outcomeOf);
      await this.#writeCloudDocReply(s, job, outcome, text);
    });
  }

  #endTurnWithError(s: sess.Session, code: number, message: string): void {
    if (s.turnEnded) return;
    s.turnEnded = true;
    this.#finishDoc(s, "error");
    void this.#write(s, {
      kind: "update",
      data: {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "error",
        error: { code, message },
      },
    }).then((w) => {
      if (w) this.#changed();
    });
  }

  #tellResolved(s: sess.Session, p: sess.Pending, outcome: unknown, by?: sess.Attachment): void {
    for (const asked of p.asked)
      if (asked !== by)
        this.#clients.tell(asked.conn, P.NOTIFICATIONS.requestResolved, {
          sessionId: s.id,
          requestId: p.requestId,
          outcome,
        });
  }

  #abortPending(s: sess.Session): Promise<unknown> {
    const [writes, before] = [[] as Promise<boolean>[], s.status()];
    for (const p of [...s.pending.values()]) {
      s.pending.delete(p.requestId);
      writes.push(this.#write(s, { kind: "aborted", data: { requestId: p.requestId } }));
      p.resolve(p.cancelled);
      this.#tellResolved(s, p, p.cancelled);
    }
    this.#stateChanged(s, before);
    return Promise.all(writes);
  }

  async #interrupt(s: sess.Session, message: string): Promise<void> {
    this.#log.warn("turn_interrupted", {
      session: s.id,
      pending: s.pending.size,
      queued: s.queue.length,
    });
    await this.#abortPending(s);
    s.turnEnded = true;
    s.agentState = "idle";
    await this.#write(s, {
      kind: "update",
      data: {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "error",
        error: { code: P.CycleErrorCode.DaemonStopped, message },
      },
    });
  }

  async #backfill(s: sess.Session): Promise<void> {
    const { turnOpen, prompted } = s.entry;
    if (turnOpen === false && prompted !== undefined) return;
    const records = await s.log.read(undefined, { stored: true }).catch(() => undefined);
    if (!records) return;
    if (prompted === undefined) this.#remember(s, { prompted: records.some(isUserMessage) }, false);
    if (turnOpen === false) return;
    if (turnLeftOpen(records))
      await this.#interrupt(s, "Cycle stopped while this turn was running");
    else this.#remember(s, { turnOpen: false }, false);
  }

  async #syncLogSummary(s: sess.Session, closing = false): Promise<void> {
    if (s.historyError !== undefined || (!closing && s.closed) || !s.log.summary) return;
    const summary = await s.log.summary();
    if (
      !summary ||
      s.historyError !== undefined ||
      (!closing && s.closed) ||
      !this.#index.get(s.id)
    )
      return;
    const { lastSeq, updatedAt, logStamp } = summary;
    if (
      s.entry.lastSeq !== lastSeq ||
      s.entry.updatedAt !== updatedAt ||
      s.entry.logStamp !== logStamp
    )
      this.#remember(s, { lastSeq, updatedAt, logStamp }, false);
  }

  #onAgentClosed(s: sess.Session, link: AgentLink | undefined): void {
    if (s.link !== link && link !== undefined) return;
    const wasWorking = s.agentState !== "idle";
    const info = { session: s.id, working: wasWorking, pending: s.pending.size };
    if (wasWorking) this.#log.warn("agent_closed", info);
    else this.#log.info("agent_closed", info);
    s.link = undefined;
    this.#connectors.release(s.id);
    this.#cloudDocs?.forgetSession(s.id);
    this.#abortPending(s);
    void this.#write(s, { kind: "meta", data: { event: "agent_exited" } });
    s.endSubagents();
    if (wasWorking) {
      s.agentState = "idle";
      this.#endTurnWithError(s, P.CycleErrorCode.AgentExited, "The agent exited");
    }
    this.#turns.agentClosed(s);
    this.#returnQueue(s, "error");
    this.#changed();
  }

  #makeCore() {
    const base = {
      version: this.#version,
      dataDir: this.#dataDir,
      agentHomes: () => this.#agentHomes(),
      cacheRemovals: this.#cacheRemovals,
      log: this.#log,
      agents: this.#agents as ReadonlyMap<string, AgentDefinition>,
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
      planUsage: this.#planUsage as ReadonlyMap<string, P.PlanUsage>,
      turns: this.#turns,
    };
    const ops = {
      documentStore: () => this.#documentStore,
      cloudDocAdapter: (documentId: string, opts?: { version?: number; sessionId?: string }) =>
        this.#cloudDocAdapter(documentId, opts),
      updateState: () =>
        this.#updateState?.() ?? { version: this.#version, updates: "off" as const },
      now: () => this.#now(),
      definition: (id: string) => this.#definition(id),
      session: (id: string) => this.#session(id),
      isLoading: (id: string) => this.#loading.has(id),
      cwdOf: (id: string) => this.#cwdOf(id),
      watch: (s: sess.Session) => this.#watch(s),
      startAgent: (s: sess.Session, c: ACP.NewSessionRequest) => this.#startAgent(s, "new", c),
      publishSession: (s: sess.Session, gen: number) => {
        if (this.#closing)
          throw new err.RpcError(P.CycleErrorCode.AgentUnavailable, "Cycle is stopping");
        this.#staleSince(s, gen);
        this.#sessions.set(s.id, s);
      },
      ensureAgent: (s: sess.Session) => this.#ensureAgent(s),
      letGoOfOldestAhead: (keep: sess.Session) => this.#reconcileWarmPool(keep.entry.agent, keep),
      restartIfStale: (s: sess.Session) => this.#restartIfStale(s),
      applyTrust: (f: string) => this.#applyTrust(f),
      write: (s: sess.Session, r: NewRecord) => this.#write(s, r),
      remember: (s: sess.Session, p: Partial<SessionEntry>, a?: boolean) => this.#remember(s, p, a),
      changed: () => this.#changed(),
      returnQueue: (s: sess.Session, r: P.QueueReason, f?: boolean) => this.#returnQueue(s, r, f),
      draining: () => this.#draining,
      returnStale: (s: sess.Session) => this.#returnStale(s),
      offerReturn: (s: sess.Session) => this.#offerReturn(s),
      ackReturn: (s: sess.Session, conn: sess.ClientConn, id: string) =>
        this.#ackReturn(s, conn, id),
      offer: (s: sess.Session, p: sess.Pending, a: sess.Attachment) => this.#offer(s, p, a),
      settle: (s: sess.Session, p: sess.Pending, o: unknown, by?: sess.Attachment) =>
        this.#settle(s, p, o, by),
      readAgentSetup: (p: {
        agent: string;
        refreshUsage?: boolean | undefined;
        forceRefresh?: boolean | undefined;
      }) => this.#readAgentSetup(p),
      setAgentRuntime: (p: {
        agent: string;
        patch: Record<string, P.AgentRuntimePatchValue>;
        expectedRevision: number;
      }) => this.#setAgentRuntime(p),
      prewarmAgent: (a: string) => this.prewarmAgent(a),
      startAgentAuth: (c: string, p: { agent: string; mode?: P.AgentAuthMode | undefined }) =>
        this.#auth.start(c, p.agent, p.mode, this.#setupProviderFor(p.agent)),
      submitAgentAuth: (c: string, p: { flowId: string; code: string }) =>
        this.#auth.submit(c, p.flowId, p.code),
      cancelAgentAuth: async (c: string, p: { flowId: string }) => {
        await this.#auth.cancel(c, p.flowId);
        return {};
      },
      logoutAgent: async (p: { agent: string }) => {
        await this.#auth.logout(p.agent, this.#setupProviderFor(p.agent), () =>
          this.#accountChanged(p.agent),
        );
        return {};
      },
    };
    return { ...base, ...ops };
  }
}

export type Core = ReturnType<Daemon[typeof CORE]>;
