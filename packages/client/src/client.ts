import {
  client as acpClient,
  type ClientContext,
  type ContentBlock,
  methods,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2";
import * as P from "@cycle/protocol";
import type { Channel } from "./transport.ts";

const [RESOURCE_NOT_FOUND, UNSUPPORTED_VERSION] = [-32002, -32022];
type Cap = [string, string];
type StrMap = Record<string, string>;
const CAP_FS: Cap = ["fs", "show files"];
const CAP_DOCS: Cap = ["docs", "comment on documents"];
const CAP_STORED_DOCS: Cap = ["documentsRead", "read stored documents"];
const CAP_DIFF: Cap = ["diff", "show changes"];
const CAP_TRUST: Cap = ["trust", "keep folder trust"];
const CAP_CONN: Cap = ["connectors", "keep connectors"];
const CAP_VAULT: Cap = ["vault", "keep a vault"];
const CAP_TERM: Cap = ["terminal", "open terminals"];
const CAP_WT_EXEC: Cap = ["worktreeExec", "run worktree operations"];
const CAP_WT_PROGRAMS: Cap = ["worktreeExecPrograms", "install with a Project's own command"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const idObj = (p: unknown) => p as object;

export class ProtocolMismatchError extends Error {
  readonly code = UNSUPPORTED_VERSION;
  constructor(
    readonly supported: string[],
    readonly requested: string,
    o?: { cause?: unknown },
  ) {
    const sup = supported.join(" or ") || "an unknown version";
    super(`The daemon speaks Cycle protocol ${sup}; this client speaks ${requested}.`, o);
    this.name = "ProtocolMismatchError";
  }
}

const hasCode = (e: unknown, code: number): boolean =>
  typeof e === "object" && e !== null && (e as { code?: unknown }).code === code;
const isGone = (e: unknown) => hasCode(e, RESOURCE_NOT_FOUND);
const isBadLog = (e: unknown) => hasCode(e, P.CycleErrorCode.LogUnavailable);
const isStrArr = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const opt = <K extends string, V>(k: K, v: V | undefined) =>
  v !== undefined ? ({ [k]: v } as { [Q in K]: V }) : ({} as Record<never, never>);

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "closed";
export type PermissionAnswer = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
export type ElicitationAnswer =
  | { action: "accept"; content: Record<string, unknown> }
  | { action: "decline" }
  | { action: "cancel" };

type ReqFn<R> = (sid: string, req: Record<string, unknown>, reqId?: string) => Promise<R>;
export type ClientEvents = {
  elicitation?: ReqFn<ElicitationAnswer>;
  permission?: ReqFn<PermissionAnswer>;
  update?: (sid: string, u: SessionUpdate, seq: number | undefined, at: number | undefined) => void;
  resolved?: (sessionId: string, requestId: string | number, outcome: unknown) => void;
  listChanged?: () => void;
  connectorsChanged?: () => void;
  providersChanged?: () => void;
  teamChanged?: () => void;
  gatewayAuthNeeded?: (event: P.GatewayAuthNeeded) => void;
  daemonUpdate?: (state: P.DaemonUpdateState) => void;
  pluginsChanged?: (agentId: string) => void;
  defaultsChanged?: (agent: string) => void;
  agentSetupChanged?: (agent: string, revision?: number) => void;
  agentAuthCompleted?: (completed: P.AgentAuthCompleted) => void;
  planUsage?: (agent: string, usage: P.PlanUsage) => void;
  docChanged?: (changed: P.DocChanged) => void;
  ticketChanged?: (changed: P.TicketChanged) => void;
  ticketWriteFailed?: (failed: P.TicketWriteFailed) => void;
  terminalOutput?: (output: P.TerminalOutput) => void;
  terminalReset?: (reset: P.TerminalReset) => void;
  terminalsChanged?: (sessionId: string, terminals: P.TerminalInfo[]) => void;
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
  config?: StrMap;
  mcpServers?: unknown[];
  environment?: unknown;
  worktree?: P.WorktreeRequest;
  origin?: P.SessionOrigin;
  plugins?: string[];
};
export type NewSessionResult = { sessionId: string; worktree?: P.WorktreeResult };
type ConnAddIn = Omit<P.ParamsOf<typeof P.connectorsAdd>, "enabled"> & { enabled?: boolean };

export class CycleClient {
  readonly #o: ClientOptions;
  readonly #ev: ClientEvents;
  readonly #watched = new Map<string, { cwd: string; lastSeq: number; replayed: boolean }>();
  #agent: ClientContext | undefined;
  #channel: Channel | undefined;
  #closing = false;
  #state: ConnectionState = "closed";
  #reconnecting: Promise<void> | undefined;
  #caps: Record<string, unknown> = {};
  #ver: string | undefined;

  constructor(options: ClientOptions) {
    this.#o = options;
    this.#ev = options.events ?? {};
  }
  get state() {
    return this.#state;
  }
  get serverVersion() {
    return this.#ver;
  }
  get capabilities() {
    return this.#caps;
  }
  get pluginAgents(): string[] {
    const p = this.#caps.plugins;
    return Array.isArray(p) ? p.filter((x): x is string => typeof x === "string") : [];
  }
  get canStopSubagent(): boolean {
    return Array.isArray(this.#caps.sessionOps) && this.#caps.sessionOps.includes("stopSubagent");
  }

  async start(): Promise<void> {
    this.#setState("connecting");
    try {
      await this.#connectOnce();
    } catch (e) {
      this.#setState("closed", e);
      throw e;
    }
    this.#setState("connected");
  }
  async close(): Promise<void> {
    this.#closing = true;
    this.#channel?.close();
    this.#setState("closed");
  }

  agents = () => this.#r(P.agentsList, {});
  agentDefaults = (agent: string) => this.#p(P.agentDefaultsRead, { agent }, "config");
  setAgentDefaults = (a: string, c: StrMap) => this.#v(P.agentDefaultsSet, { agent: a, config: c });
  readAgentSetup = async (a: string, o?: { refreshUsage?: boolean; forceRefresh?: boolean }) =>
    (await this.#r(P.agentSetupRead, {
      agent: a,
      ...opt("refreshUsage", o?.refreshUsage),
      ...opt("forceRefresh", o?.forceRefresh),
    })) as P.AgentSetupSnapshot;
  setAgentRuntimeSettings = (
    a: string,
    patch: Record<string, P.AgentRuntimePatchValue>,
    expectedRevision: number,
  ) => this.#r(P.agentSetupSetRuntime, { agent: a, patch, expectedRevision });
  prewarmAgent = (agent: string) => this.#v(P.agentPrewarm, { agent });
  startAgentAuth = (a: string, mode?: P.AgentAuthMode) =>
    this.#r(P.agentAuthStart, { agent: a, ...opt("mode", mode) });
  submitAgentAuth = (f: string, c: string) => this.#r(P.agentAuthSubmit, { flowId: f, code: c });
  cancelAgentAuth = (flowId: string) => this.#v(P.agentAuthCancel, { flowId });
  logoutAgent = (agent: string) => this.#v(P.agentAuthLogout, { agent });

  listSessions = async (): Promise<SessionRow[]> => {
    const rows: SessionRow[] = [];
    for await (const page of this.sessionPages()) rows.push(...page.sessions);
    return rows;
  };
  async *sessionPages(
    o: P.SessionPageOptions & { cwd?: string } = {},
  ): AsyncGenerator<{ sessions: SessionRow[]; hasMore: boolean }> {
    const api = this.#api();
    const { cwd, ...page } = o;
    const paged = this.#caps.sessionListPages === true;
    if (!paged && (cwd ?? page.agent ?? page.createdFrom ?? page.createdBefore) !== undefined)
      throw new Error("This daemon does not support session list filters");
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const _meta = { [P.META.onlyPrompted]: true, ...(paged ? { [P.META.page]: page } : {}) };
      const req = { ...opt("cwd", cwd), ...opt("cursor", cursor), _meta };
      const res = await api.request(methods.agent.session.list, req);
      cursor = res.nextCursor ?? undefined;
      if (cursor !== undefined && seen.has(cursor))
        throw new Error("The daemon repeated a session list cursor");
      if (cursor !== undefined) seen.add(cursor);
      yield { sessions: res.sessions, hasMore: cursor !== undefined };
    } while (cursor !== undefined);
  }

  createSession = async (p: NewSessionParams): Promise<NewSessionResult> => {
    const meta: Record<string, unknown> = {
      ...opt(P.META.agent, p.agent),
      ...opt(P.META.config, p.config),
      ...opt(P.META.origin, p.origin),
    };
    if (p.environment !== undefined) {
      this.#need(["environments", "take an environment"]);
      const sec = (p.environment as { secrets?: unknown[] } | null)?.secrets;
      if (Array.isArray(sec) && sec.length > 0) this.#need(["vault", "keep secrets"]);
      meta[P.META.environment] = p.environment;
    }
    if (p.plugins?.length) {
      this.#need(["sessionPlugins", "load session plugins"]);
      meta[P.META.plugins] = p.plugins;
    }
    if (p.worktree !== undefined) {
      this.#need(["worktrees", "make a worktree"]);
      if (p.worktree.detach) this.#need(["worktreeExec", "make a detached worktree"]);
      meta[P.META.worktree] = p.worktree;
    }
    const req = { cwd: p.cwd, mcpServers: p.mcpServers ?? [], _meta: meta };
    const res = (await this.#req(methods.agent.session.new, req)) as {
      sessionId: string;
      _meta?: Record<string, unknown> | null;
    };
    const wt = P.WorktreeResultSchema.safeParse(res._meta?.[P.META.worktree]);
    return { sessionId: res.sessionId, ...(wt.success ? { worktree: wt.data } : {}) };
  };
  newSession = async (p: NewSessionParams) => (await this.createSession(p)).sessionId;

  watch = async (sid: string, cwd: string): Promise<void> => {
    const entry = this.#watched.get(sid) ?? { cwd, lastSeq: 0, replayed: false };
    this.#watched.set(sid, entry);
    try {
      await this.#attach(sid, entry);
    } catch (e) {
      if (isGone(e) || isBadLog(e)) this.#watched.delete(sid);
      throw e;
    }
  };
  unwatch = (sid: string): void => void this.#watched.delete(sid);

  prompt = async (
    sid: string,
    prompt: ContentBlock[],
    o: { steer?: boolean; promptSuggestions?: boolean } = {},
  ): Promise<string> => {
    await this.#untilConnected(this.#o.promptWaitMs ?? 30_000);
    const m = {
      ...(o.steer ? { [P.META.steer]: true } : {}),
      ...opt(P.META.promptSuggestions, o.promptSuggestions),
    };
    const p = { sessionId: sid, prompt, ...(Object.keys(m).length ? { _meta: m } : {}) };
    return ((await this.#req(methods.agent.session.prompt, p)) as { messageId: string }).messageId;
  };

  ackReturn = (s: string, r: string) =>
    this.#p(P.promptAckReturn, { sessionId: s, returnId: r }, "acknowledged");
  dequeue = (s: string, q: string): Promise<unknown[]> =>
    this.#p(P.promptDequeue, { sessionId: s, queueId: q }, "prompt");
  searchFiles = (w: string | { cwd: string }, q: string, limit?: number) =>
    this.#r(P.filesSearch, {
      ...(typeof w === "string" ? { sessionId: w } : w),
      query: q,
      ...opt("limit", limit),
    });
  listFiles = (s: string, path: string) => this.#r(P.fsList, { sessionId: s, path }, CAP_FS);
  docRead(target: { documentId: string; version?: number }): Promise<P.DocRead>;
  docRead(sessionId: string, path: string): Promise<P.DocRead>;
  docRead(
    targetOrSession: string | { documentId: string; version?: number },
    path?: string,
  ): Promise<P.DocRead> {
    const params: P.ParamsOf<typeof P.docRead> =
      typeof targetOrSession === "string"
        ? { sessionId: targetOrSession, path: path ?? "" }
        : { documentId: targetOrSession.documentId, ...opt("version", targetOrSession.version) };
    return this.#r(P.docRead, params, CAP_DOCS);
  }
  docComment = (p: P.ParamsOf<typeof P.docComment>) => this.#r(P.docComment, p, CAP_DOCS);
  readDocument = (documentId: string, version?: number) =>
    this.#r(P.documentsRead, { documentId, ...opt("version", version) }, CAP_STORED_DOCS);
  listDocuments = (projectKey: string) => this.#r(P.documentsList, { projectKey }, CAP_STORED_DOCS);
  readFile = (s: string, path: string, offset?: number, sc?: P.FsReadScope) =>
    this.#r(
      P.fsRead,
      { sessionId: s, path, ...opt("offset", offset), ...(sc === "artifact" ? { scope: sc } : {}) },
      CAP_FS,
    );
  workspaceStatus = (sessionId: string) => this.#r(P.diffStatus, { sessionId }, CAP_DIFF);
  workspaceFile = (s: string, path: string) =>
    this.#r(P.diffFile, { sessionId: s, path }, CAP_DIFF);
  listFolders = (path?: string, h?: boolean) =>
    this.#r(P.foldersList, { ...opt("path", path), ...(h ? { hidden: true } : {}) }, [
      "folders",
      "list its folders",
    ]);
  readTrust = (path: string) => this.#r(P.trustRead, { path }, CAP_TRUST);
  setTrust = (path: string, t: boolean) => this.#r(P.trustSet, { path, trusted: t }, CAP_TRUST);
  readPlanUsage = async (): Promise<Record<string, P.PlanUsage>> =>
    this.#caps.planUsage === true
      ? ((await this.#r(P.planUsageRead, {})).agents as Record<string, P.PlanUsage>)
      : {};
  readDaemonUpdate = async () =>
    this.#caps.selfUpdate === true ? await this.#r(P.daemonUpdateRead, {}) : undefined;
  readStorage = async (): Promise<P.StorageAgent[]> =>
    this.#caps.storage === true
      ? ((await this.#r(P.storageRead, {})).agents as P.StorageAgent[])
      : [];
  cleanStorage = (agent: string) =>
    this.#r(P.storageClean, { agent }, ["storage", "clean up storage"]);

  listConnectors = () => this.#p(P.connectorsList, {}, "connectors", CAP_CONN);
  addConnector = (p: ConnAddIn) => this.#p(P.connectorsAdd, p, "connector", CAP_CONN);
  updateConnector = (p: { id: string } & Partial<ConnAddIn>) =>
    this.#p(P.connectorsUpdate, p, "connector", CAP_CONN);
  removeConnector = (id: string) => this.#v(P.connectorsRemove, { id }, CAP_CONN);
  startConnectorAuth = (id: string, u: string) =>
    this.#r(P.connectorsAuthStart, { id, redirectUri: u }, CAP_CONN);
  finishConnectorAuth = (p: P.ParamsOf<typeof P.connectorsAuthFinish>) =>
    this.#p(P.connectorsAuthFinish, p, "connector", CAP_CONN);
  clearConnectorAuth = (id: string) =>
    this.#p(P.connectorsAuthClear, { id }, "connector", CAP_CONN);

  listProviders = () => this.#r(P.providersList, {});
  providerCatalog = (kind: string) => this.#p(P.providersCatalog, { kind }, "models");
  saveProvider = (p: P.ModelProviderDraft) => this.#p(P.providersSave, { provider: p }, "provider");
  removeProvider = (id: string) => this.#v(P.providersRemove, { id });
  teamStatus = () => this.#r(P.teamStatus, {});
  refreshTeamModels = (o: { force?: boolean } = {}) =>
    this.#r(P.teamRefresh, opt("force", o.force));

  listVault = async () => (await this.#r(P.vaultList, {}, CAP_VAULT)).items.map((i) => i.key);
  setVaultItem = (k: string, v: string) => this.#v(P.vaultSet, { key: k, value: v }, CAP_VAULT);
  removeVaultItem = (key: string) => this.#v(P.vaultRemove, { key }, CAP_VAULT);

  gatewayStatus = () => this.#r(P.gatewayStatus, {});
  gatewaySet = (p: P.GatewaySetParams) => this.#v(P.gatewaySet, p);
  gatewayClear = () => this.#v(P.gatewayClear, {});

  listPlugins = (agentId: string) => this.#pr(P.pluginsList, { agentId });
  availablePlugins = (p: P.ParamsOf<typeof P.pluginsAvailable>) => this.#pr(P.pluginsAvailable, p);
  installPlugin = (a: string, id: string) =>
    this.#pp(P.pluginsInstall, { agentId: a, id, acknowledged: true }, "plugin");
  uninstallPlugin = (a: string, id: string) => this.#pv(P.pluginsUninstall, { agentId: a, id });
  updatePlugin = (a: string, id: string) => this.#pr(P.pluginsUpdate, { agentId: a, id });
  setPluginEnabled = (a: string, id: string, enabled: boolean) =>
    this.#pp(P.pluginsSetEnabled, { agentId: a, id, enabled }, "plugin");
  addPluginSource = (a: string, location: string) =>
    this.#pp(P.pluginSourcesAdd, { agentId: a, location, acknowledged: true }, "source");
  removePluginSource = (a: string, id: string) =>
    this.#pv(P.pluginSourcesRemove, { agentId: a, id });
  refreshPluginSources = (a: string, id?: string) =>
    this.#pv(P.pluginSourcesRefresh, { agentId: a, ...opt("id", id) });

  createTerminal = async (s: string, cols: number, rows: number, actionId?: string) => {
    this.#need(CAP_TERM);
    if (actionId !== undefined) this.#need(["environments", "run an environment's actions"]);
    return this.#r(P.terminalCreate, { sessionId: s, cols, rows, ...opt("actionId", actionId) });
  };
  listTerminals = async (s: string) =>
    this.#caps.terminal === true ? (await this.#r(P.terminalList, { sessionId: s })).terminals : [];
  attachTerminal = (t: string) => this.#r(P.terminalAttach, { terminalId: t }, CAP_TERM);
  detachTerminal = (terminalId: string) => this.#v(P.terminalDetach, { terminalId });
  terminalInput = (t: string, data: string) => this.#v(P.terminalInput, { terminalId: t, data });
  resizeTerminal = (t: string, cols: number, rows: number) =>
    this.#v(P.terminalResize, { terminalId: t, cols, rows });
  closeTerminal = (terminalId: string) => this.#v(P.terminalClose, { terminalId });

  cancel = async (s: string): Promise<void> =>
    void (await this.#api().notify(methods.agent.session.cancel, { sessionId: s } as never));
  setConfig = async (s: string, c: string, v: string): Promise<void> =>
    void (await this.#req(methods.agent.session.setConfigOption, {
      sessionId: s,
      configId: c,
      type: "id",
      value: v,
    }));
  rename = (s: string, title: string) => this.#v(P.sessionSetTitle, { sessionId: s, title });
  markRead = async (s: string, seq: number): Promise<void> => {
    if (Array.isArray(this.#caps.sessionOps) && this.#caps.sessionOps.includes("markRead"))
      await this.#r(P.sessionMarkRead, { sessionId: s, seq });
  };
  stopSubagent = async (s: string, c: string) =>
    this.canStopSubagent
      ? (await this.#r(P.sessionStopSubagent, { sessionId: s, childId: c })).stopping
      : false;
  dismissBackground = (s: string, t: string[]) =>
    this.#p(P.sessionDismissBackground, { sessionId: s, taskIds: t }, "dismissed");
  archive = (s: string, archived = true) =>
    this.#v(archived ? P.sessionArchive : P.sessionUnarchive, { sessionId: s });

  gitBranches = (cwd: string) => this.#r(P.gitBranches, { cwd }, ["worktrees", "make a worktree"]);
  worktreeVerify = (p: P.WorktreeVerifyParams) => this.#r(P.worktreeVerify, p, CAP_WT_EXEC);
  worktreeGit = async <T extends P.WorktreeGitParams>(p: T) => {
    if (p.op === "install" && p.argv !== undefined) this.#need(CAP_WT_PROGRAMS);
    return (await this.#r(P.worktreeGit, p, CAP_WT_EXEC)) as P.WorktreeGitResultFor<T["op"]>;
  };
  worktreeContext = async <T extends P.WorktreeContextParams>(p: T) =>
    (await this.#r(P.worktreeContext, p, CAP_WT_EXEC)) as P.WorktreeContextResultFor<T["op"]>;

  delete = async (sid: string, o: { discardWorktree?: boolean } = {}): Promise<void> => {
    const _meta = o.discardWorktree ? { [P.META.worktree]: { discard: true } } : undefined;
    try {
      await this.#req(methods.agent.session.delete, { sessionId: sid, ...opt("_meta", _meta) });
    } catch (e) {
      if (isGone(e)) this.unwatch(sid);
      throw e;
    }
    this.unwatch(sid);
  };

  #need([cap, what]: Cap): void {
    if (this.#caps[cap] !== true) throw new Error(`This daemon is too old to ${what}`);
  }
  #api(): ClientContext {
    if (!this.#agent || this.#state !== "connected") throw new Error("Not connected to the daemon");
    return this.#agent;
  }
  #req = (m: string, p: unknown): Promise<unknown> => this.#api().request(m as never, p as never);
  async #r<M extends P.CycleMethod>(m: M, p: P.ParamsOf<M>, cap?: Cap): Promise<P.ResultOf<M>> {
    if (cap) this.#need(cap);
    return (await this.#req(m.name, p)) as P.ResultOf<M>;
  }
  async #v<M extends P.CycleMethod>(m: M, p: P.ParamsOf<M>, cap?: Cap): Promise<void> {
    await this.#r(m, p, cap);
  }
  async #p<M extends P.CycleMethod, K extends keyof P.ResultOf<M>>(
    m: M,
    p: P.ParamsOf<M>,
    k: K,
    cap?: Cap,
  ) {
    return (await this.#r(m, p, cap))[k];
  }
  async #pr<M extends P.CycleMethod>(m: M, p: P.ParamsOf<M> & { agentId: string }) {
    if (!this.pluginAgents.includes(p.agentId))
      throw new Error("This daemon is too old to keep plugins, or this agent has none");
    return this.#r(m, p);
  }
  async #pp<M extends P.CycleMethod, K extends keyof P.ResultOf<M>>(
    m: M,
    p: P.ParamsOf<M> & { agentId: string },
    k: K,
  ) {
    return (await this.#pr(m, p))[k];
  }
  async #pv<M extends P.CycleMethod>(m: M, p: P.ParamsOf<M> & { agentId: string }) {
    await this.#pr(m, p);
  }

  async #untilConnected(ms: number): Promise<void> {
    if (this.#state !== "reconnecting" || !this.#reconnecting) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#reconnecting,
        new Promise<void>((r) => (timer = setTimeout(r, ms))),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #attach(
    sid: string,
    entry: { cwd: string; lastSeq: number; replayed: boolean },
    api = this.#api(),
  ) {
    const replayFrom = entry.replayed
      ? { type: "_cycle.seq", after: entry.lastSeq }
      : { type: "start" };
    const req = { sessionId: sid, cwd: entry.cwd, replayFrom } as never;
    const res = (await api.request(methods.agent.session.resume, req)) as
      | { _meta?: Record<string, unknown> | null }
      | undefined;
    const was = entry.replayed;
    entry.replayed = true;
    if (!was) return;
    const w = res?._meta?.[P.META.pending];
    try {
      this.#ev.resumed?.(sid, isStrArr(w) ? w : undefined);
    } catch {}
  }

  async #connectOnce(): Promise<void> {
    const ch = await this.#o.connect();
    const guardOpen = () => {
      if (!this.#closing) return;
      ch.close();
      throw new Error("The client was closed");
    };
    guardOpen();
    const reqId = (m: unknown) => {
      const id = (m as Record<string, unknown> | null | undefined)?.[P.META.requestId];
      return typeof id === "string" ? id : undefined;
    };
    const { NOTIFICATIONS: N, TERMINAL_NOTIFICATIONS: TN } = P;
    const ev = this.#ev;
    let app = acpClient({ name: this.#o.name ?? "cycle-client" })
      .onNotification(methods.client.session.update, ({ params: p }) =>
        this.#onUpdate(p.sessionId, p.update, P.seqOf(p._meta), P.tsOf(p._meta)),
      )
      .onRequest(methods.client.elicitation.create, async ({ params: p }) => {
        const sid = (p as { sessionId?: string }).sessionId;
        const ans =
          ev.elicitation && sid
            ? await ev.elicitation(sid, p as never, reqId(p._meta))
            : { action: "cancel" };
        return ans as never;
      })
      .onRequest(methods.client.session.requestPermission, async ({ params: p }) => ({
        outcome: (ev.permission
          ? await ev.permission(p.sessionId, p as never, reqId(p._meta))
          : { outcome: "cancelled" }) as never,
      }));
    const onRaw = <T>(n: string, fn: (p: T) => void) => {
      app = app.onNotification(n, idObj, ({ params }) => fn(params as T));
    };
    const onS = <T>(
      n: string,
      s: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
      fn: (d: T) => void,
    ) =>
      onRaw(n, (p) => {
        const r = s.safeParse(p);
        if (r.success) fn(r.data);
      });
    type ResP = { sessionId: string; requestId: string | number; outcome: unknown };
    onRaw<ResP>(N.requestResolved, (p) => ev.resolved?.(p.sessionId, p.requestId, p.outcome));
    onRaw<{ agent: string }>(N.agentDefaultsChanged, (p) => ev.defaultsChanged?.(p.agent));
    onS(P.AGENT_SETUP_CHANGED, P.AgentSetupChangedSchema, (d) =>
      ev.agentSetupChanged?.(d.agent, d.revision),
    );
    onS(P.AGENT_AUTH_COMPLETED, P.AgentAuthCompletedSchema, (d) => ev.agentAuthCompleted?.(d));
    onS(P.DOC_CHANGED, P.DocChangedSchema, (d) => ev.docChanged?.(d));
    onS(P.TICKET_CHANGED, P.TicketChangedSchema, (d) => ev.ticketChanged?.(d));
    onS(P.TICKET_WRITE_FAILED, P.TicketWriteFailedSchema, (d) => ev.ticketWriteFailed?.(d));
    onS(P.PLAN_USAGE_CHANGED, P.PlanUsageChangedSchema, (d) => ev.planUsage?.(d.agent, d.usage));
    onS(TN.output, P.TerminalOutputSchema, (d) => ev.terminalOutput?.(d));
    onS(TN.reset, P.TerminalResetSchema, (d) => ev.terminalReset?.(d));
    onS(TN.changed, P.TerminalChangedSchema, (d) =>
      ev.terminalsChanged?.(d.sessionId, d.terminals),
    );
    onS(N.gatewayAuthNeeded, P.GatewayAuthNeededSchema, (d) => ev.gatewayAuthNeeded?.(d));
    onS(N.daemonUpdate, P.DaemonUpdateStateSchema, (d) => ev.daemonUpdate?.(d));
    onS(P.PLUGINS_CHANGED, P.PluginsChangedSchema, (d) => ev.pluginsChanged?.(d.agentId));
    onRaw(P.CONNECTORS_CHANGED, () => ev.connectorsChanged?.());
    onRaw(N.providersChanged, () => ev.providersChanged?.());
    onRaw(N.teamChanged, () => ev.teamChanged?.());
    onRaw(N.sessionListChanged, () => ev.listChanged?.());

    const conn = app.connect(ch.stream);
    const pv = this.#o.protocolVersion ?? P.CYCLE_PROTOCOL_VERSION;
    try {
      const _meta = {
        [P.META.protocolVersion]: pv,
        ...(this.#o.ackReturns ? { [P.META.ackReturns]: true } : {}),
        ...(ev.daemonUpdate ? { [P.META.updateNotify]: true } : {}),
        ...opt(P.META.appVersion, this.#o.appVersion),
      };
      const res = (await conn.agent.request(methods.agent.initialize, {
        protocolVersion: 2,
        info: { name: this.#o.name ?? "cycle-client", version: "0.0.0" },
        capabilities: ev.elicitation ? { elicitation: { form: {} } } : {},
        _meta,
      } as never)) as { info?: { version?: unknown }; _meta?: Record<string, unknown> };
      this.#ver = typeof res.info?.version === "string" ? res.info.version : undefined;
      this.#caps = (res._meta?.[P.META.capabilities] as Record<string, unknown>) ?? {};
    } catch (e) {
      const raw = hasCode(e, UNSUPPORTED_VERSION)
        ? (e as { data?: { supported?: unknown } }).data?.supported
        : undefined;
      const sup = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
      if (sup.length > 0) {
        ch.close();
        throw new ProtocolMismatchError(sup, pv, { cause: e });
      }
      await sleep(100);
      const said = ch.diagnostics?.() ?? "";
      ch.close();
      if (!said) throw e;
      throw new Error(said, { cause: e });
    }
    guardOpen();
    this.#channel = ch;
    this.#agent = conn.agent;
    void conn.closed.then(() => this.#lost(ch));
  }

  #onUpdate(sid: string, u: SessionUpdate, seq?: number, at?: number): void {
    const entry = this.#watched.get(sid);
    if (seq !== undefined && u.sessionUpdate !== "replay_complete" && entry) {
      if (seq <= entry.lastSeq) return;
      entry.lastSeq = seq;
    }
    this.#ev.update?.(sid, u, seq, at);
  }

  #lost(ch: Channel): void {
    if (this.#closing || this.#channel !== ch) return;
    this.#agent = undefined;
    this.#channel = undefined;
    this.#setState("reconnecting");
    this.#reconnecting ??= this.#reconnect().finally(() => {
      this.#reconnecting = undefined;
    });
  }

  async #reconnect(): Promise<void> {
    const { first, max } = this.#o.backoff ?? { first: 250, max: 5_000 };
    let wait = first;
    while (!this.#closing) {
      try {
        await this.#connectOnce();
        const api = this.#agent;
        if (!api) throw new Error("The connection was lost again");
        for (const [sid, entry] of [...this.#watched]) {
          if (this.#watched.get(sid) !== entry) continue;
          try {
            await this.#attach(sid, entry, api);
          } catch (e) {
            if (!isBadLog(e) && !isGone(e)) throw e;
            this.#watched.delete(sid);
            if (isBadLog(e)) this.#ev.unreadable?.(sid, e);
            else this.#ev.gone?.(sid);
          }
        }
        if (!this.#closing) this.#setState("connected");
        return;
      } catch (e) {
        if (this.#closing) return;
        this.#channel?.close();
        this.#agent = undefined;
        this.#channel = undefined;
        this.#state = "reconnecting";
        this.#ev.connection?.("reconnecting", e);
        await sleep(wait);
        wait = Math.min(wait * 2, max);
      }
    }
  }

  #setState(state: ConnectionState, error?: unknown): void {
    this.#state = state;
    this.#ev.connection?.(state, error);
  }
}
