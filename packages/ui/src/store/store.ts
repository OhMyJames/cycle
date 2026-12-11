import type {
  AccountStatus,
  AppEvent,
  BrowserBounds,
  FileReadScope,
  FolderListing,
  FolderTrust,
  ImageSaved,
  Preferences,
  SendVia,
} from "../api.ts";
import { MENTION_META, mentionText } from "../draft.ts";
import { listenerSet } from "../listeners.ts";
import { sessionLabel, sessionUri } from "../mention.ts";
import { revealInDiff } from "../reveal.ts";
import { BlankSlice } from "./blank.ts";
import { ConnectorsSlice } from "./connectors.ts";
import { messageOf, omitKey, StoreBase } from "./core.ts";
import { EnvironmentsSlice } from "./environments.ts";
import { LocationsSlice } from "./locations.ts";
import { LoopSlice } from "./loop.ts";
import { PluginsSlice } from "./plugins.ts";
import { ProvidersSlice } from "./providers.ts";
import { SessionsSlice, type SessionTarget } from "./sessions.ts";
import { BLANK_KEY, docKey, storedDocKey, viewKey } from "./state.ts";
import { TeamSlice } from "./team.ts";
import { TerminalsSlice } from "./terminals.ts";
import { VaultSlice } from "./vault.ts";

export { blankEnvironmentOf, environmentDefaultOf } from "./environments.ts";
export {
  TURN_INTO_TICKET_PROMPT,
  type TurnIntoTicketFailure,
  type TurnIntoTicketResult,
} from "./sessions.ts";
export * from "./state.ts";
export type { TerminalScreen } from "./terminals.ts";
export { type BlankWorktree, blankWorktreeOf } from "./worktrees.ts";

export class DiffModes {
  readonly #modes = new Map<string, "session" | "workspace">();
  readonly #listeners = listenerSet();
  #wrap = false;
  wraps = (): boolean => this.#wrap;
  setWrap = (wrap: boolean): void => {
    if (this.#wrap === wrap) return;
    this.#wrap = wrap;
    this.#listeners.emit();
  };
  get = (key: string): "session" | "workspace" | undefined => this.#modes.get(key);
  set = (key: string, mode: "session" | "workspace"): void => {
    if (this.#modes.get(key) === mode) return;
    this.#modes.set(key, mode);
    this.#listeners.emit();
  };
  subscribe = this.#listeners.subscribe;
}

export class AppStore extends StoreBase {
  #stop: (() => void) | undefined;
  #updateEpoch = 0;
  #updateInflight = 0;
  #updateAnswer: "up-to-date" | "failed" | undefined;
  #updateCheckTimer: ReturnType<typeof setTimeout> | undefined;
  #docRequests = 0;
  readonly diffModes = new DiffModes();
  readonly #sessions = new SessionsSlice(this.kit);
  readonly #environments = new EnvironmentsSlice(this.kit);
  readonly #blank = new BlankSlice(
    this.kit,
    (loc, sid, opts) => this.#sessions.promote(loc, sid, opts),
    (loc, cwd, envId) => this.#environments.setDefault(loc, cwd, envId),
  );
  readonly #locations = new LocationsSlice(this.kit, (loc) => this.#blank.agentsRead(loc));
  readonly #terminals = new TerminalsSlice(this.kit);
  readonly #connectors = new ConnectorsSlice(this.kit);
  readonly #loop = new LoopSlice(this.kit);
  readonly #vault = new VaultSlice(this.kit);
  readonly #providers = new ProvidersSlice(this.kit, (loc) => this.#locations.loadAgents(loc));
  readonly #team = new TeamSlice(this.kit);
  readonly #plugins = new PluginsSlice(this.kit, this.#connectors);

  dismissError = (): void => this.set({ error: undefined });
  dismissSwitchNotice = (): void => this.set({ switchNoticeSeen: true });
  deferUpdate = (version: string): void => this.set({ updateDeferred: version });

  async start(): Promise<void> {
    this.#stop = this.bridge.onEvent((e) => this.batch(() => this.#dispatchEvent(e)));
    void this.attempt(async () => {
      const update = await this.bridge.updateState();
      this.set((s) => (s.update === undefined ? { update } : {}));
    });
    void this.attempt(async () => {
      const state = await this.bridge.interfaceState();
      this.set((s) => (s.interface === undefined ? { interface: state } : {}));
    });
    void this.attempt(async () => this.set({ analytics: await this.bridge.analytics() }));
    const prefs = this.bridge.preferences().then(
      (preferences) => this.set({ preferences }),
      () => undefined,
    );
    const account = await this.bridge.account().catch(() => undefined);
    await prefs;
    this.set((s) => ({ account: s.account ?? account }));
    if (this.getState().account?.open === true)
      await Promise.all([this.#locations.load(), this.#environments.load()]);
    this.set({ ready: true });
  }

  stop(): void {
    clearTimeout(this.#updateCheckTimer);
    this.#updateEpoch += 1;
    this.#sessions.stop();
    this.#stop?.();
  }

  signIn = async (): Promise<void> => {
    await this.attempt(async () => this.#onAccount(await this.bridge.signIn()));
  };
  cancelSignIn = async (): Promise<void> => {
    await this.attempt(() => this.bridge.cancelSignIn());
  };
  signOut = async (): Promise<void> => {
    await this.attempt(() => this.bridge.signOut());
  };
  syncGateway = async (): Promise<void> => {
    await this.attempt(() => this.bridge.syncGateway());
  };

  #onAccount(account: AccountStatus): void {
    const was = this.getState().account;
    this.set({
      account,
      ...(account.switched === true && was?.switched !== true ? { switchNoticeSeen: false } : {}),
    });
    if (account.open && was?.open !== true && this.getState().ready) {
      void this.#locations.load();
      void this.#environments.load();
    }
  }

  #dispatchEvent(e: AppEvent) {
    switch (e.type) {
      case "account":
        return this.#onAccount(e.account);
      case "locations":
        return this.set({ locations: e.locations });
      case "location-status":
        if (this.#locations.statusTold(e)) {
          void this.#terminals.relist(e.locationId);
          this.#blank.connected(e.locationId);
        }
        return;
      case "sessions":
        return this.set((s) => ({ sessions: { ...s.sessions, [e.locationId]: e.sessions } }));
      case "agent-defaults":
        this.#locations.defaultsChanged(e.locationId);
        return this.#blank.defaultsChanged(e.locationId);
      case "agent-setup-changed":
        return this.#locations.setupChanged(e.locationId, e.agent);
      case "agent-auth-completed":
        return this.#locations.authCompleted(e);
      case "plan-usage":
        return this.#locations.planUsageTold(e);
      case "doc-changed":
        return this.set((s) => ({
          docChanges: {
            ...s.docChanges,
            ["documentId" in e
              ? storedDocKey(e.locationId, e.documentId)
              : docKey(e.locationId, e.sessionId, e.path)]: {
              version: String(e.version),
              at: Date.now(),
              ...(e.comment !== undefined ? { comment: e.comment } : {}),
            },
          },
        }));
      case "daemon-update":
        return this.set((s) => {
          const rest = omitKey(s.daemonDraining, e.locationId);
          return {
            daemonDraining:
              e.draining === undefined ? rest : { ...rest, [e.locationId]: e.draining },
          };
        });
      case "connectors":
        return this.#connectors.changed(e.locationId);
      case "providers":
        return this.#providers.changed(e.locationId);
      case "team":
        return this.#team.changed(e.locationId);
      case "plugins":
        return this.#plugins.changed(e.locationId, e.agentId);
      case "app-update":
        return this.set({ update: e.state });
      case "browser":
        return this.set({ browser: e.state });
      case "interface-update":
        return this.set({ interface: e.state });
      case "focus-session":
        this.set((s) => ({ focusRequests: s.focusRequests + 1 }));
        void this.focusSession(e.locationId, e.sessionId, e.focus).then((outcome) =>
          this.track("notification_clicked", { outcome }),
        );
        return;
      case "loop-runs":
        return this.#loop.setRuns(e.runs);
      case "loop-activity":
        return this.#loop.noteActivity(e.projectKeys);
      case "loop-ticket-changed":
        return this.#loop.noteTicketChanged(e.change);
      case "open-loop-ticket":
        return this.#loop.requestTicket(e.projectKey, e.identifier);
      case "session-gone":
        return this.#sessions.forget(e.locationId, e.sessionId);
      case "terminals":
      case "terminal-output":
      case "terminal-reset":
        return this.#terminals.onEvent(e);
      case "update":
        if (this.#sessions.onEvent(e)) this.#locations.sessionUpdated(e);
        return;
      case "updates":
        if (this.#sessions.onEvent(e))
          for (const r of e.updates)
            if ((r.update as { sessionUpdate?: string }).sessionUpdate === "config_option_update")
              this.#locations.sessionUpdated({
                type: "update",
                locationId: e.locationId,
                sessionId: e.sessionId,
                update: r.update,
                version: e.version,
              });
        return;
      case "permission":
      case "permission-closed":
        this.#sessions.onEvent(e);
    }
  }

  connectLocation = this.#locations.connect;
  reloadAgents = this.#locations.loadAgents;
  saveLocation = this.#locations.save;
  removeLocation = this.#locations.remove;
  readAgentDefaults = this.#locations.readAgentDefaults;
  setAgentDefaults = this.#locations.setAgentDefaults;
  readAgentSetup = this.#locations.readAgentSetup;
  readStorage = this.#locations.readStorage;
  cleanStorage = this.#locations.cleanStorage;
  setAgentRuntimeSettings = this.#locations.setAgentRuntimeSettings;
  revealDaemonConfig = this.#locations.revealDaemonConfig;
  startAgentAuth = this.#locations.startAgentAuth;
  openAgentAuthUrl = this.#locations.openAgentAuthUrl;
  submitAgentAuth = this.#locations.submitAgentAuth;
  cancelAgentAuth = this.#locations.cancelAgentAuth;
  logoutAgent = this.#locations.logoutAgent;

  loadEnvironments = this.#environments.load;
  saveEnvironment = this.#environments.save;
  removeEnvironment = this.#environments.remove;
  setEnvironmentDefault = this.#environments.setDefault;
  runEnvironmentAction = (
    loc: string,
    sid: string,
    actionId: string,
    size: { cols: number; rows: number },
  ): Promise<unknown> => this.#terminals.create(loc, sid, size, "action", actionId);

  blankAgent = this.#blank.agentOf;
  openBlank = this.#blank.open;
  changeBlank = this.#blank.change;
  answerTrust = this.#blank.answerTrust;
  retryBlank = this.#blank.retry;
  chooseBlankEnvironment = this.#blank.chooseEnvironment;
  chooseBlankWorktree = this.#blank.chooseWorktree;

  continueInNewSession = (loc: string, sid: string, title: string): boolean => {
    const s = this.getState();
    const session = s.sessions[loc]?.find((x) => x.sessionId === sid);
    if (
      !session ||
      s.blank?.starting !== undefined ||
      s.status[loc]?.capabilities?.sessionMentions !== true
    )
      return false;
    this.#blank.open({ locationId: loc, cwd: session.cwd });
    this.#blank.change({ agent: session.agent });
    if (session.worktree !== undefined) this.#blank.chooseWorktree({ on: false });
    const mention = { path: sessionLabel(title), kind: "session" as const };
    if (!this.drafts.get(BLANK_KEY).mentions.some((m) => m.uri === sessionUri(sid)))
      this.drafts.restore(BLANK_KEY, [
        [
          { type: "text", text: `${mentionText(mention)} ` },
          {
            type: "resource_link",
            name: title,
            uri: sessionUri(sid),
            _meta: { [MENTION_META]: mention.path },
          },
        ],
      ]);
    return true;
  };

  focusSession = this.#sessions.focus;
  clearLocatePermission = this.#sessions.clearLocate;
  selectSession = this.#sessions.select;
  openSessionView = this.#sessions.openView;
  send = async (
    options: { steer?: boolean; via?: SendVia; target?: SessionTarget } = {},
  ): Promise<void> => {
    const { blank } = this.getState();
    return options.target === undefined && blank !== undefined
      ? this.#blank.send(blank)
      : this.#sessions.send(options);
  };
  resend = this.#sessions.resend;
  retry = this.#sessions.retry;
  searchFiles = this.#sessions.searchFiles;
  listFiles = this.#sessions.listFiles;
  readFile = this.#sessions.readFile;
  docRead = this.#sessions.docRead;
  docComment = this.#sessions.docComment;
  docReadStored = this.#sessions.docReadStored;
  docCommentStored = this.#sessions.docCommentStored;
  readDocument = this.#sessions.readDocument;
  listDocuments = this.#sessions.listDocuments;
  workspaceStatus = this.#sessions.workspaceStatus;
  workspaceFile = this.#sessions.workspaceFile;
  dequeue = this.#sessions.dequeue;
  cancel = this.#sessions.cancel;
  setSessionConfig = this.#sessions.setConfig;
  renameSession = this.#sessions.rename;
  turnSessionIntoTicket = this.#sessions.turnIntoTicket;
  dismissBackground = this.#sessions.dismissBackground;
  stopSubagent = this.#sessions.stopSubagent;
  archiveSession = this.#sessions.archive;
  markRead = this.#sessions.markRead;
  deleteSession = this.#sessions.delete;
  answerPermission = this.#sessions.answerPermission;
  answerForm = this.#sessions.answerForm;

  loadTerminals = this.#terminals.load;
  createTerminal = this.#terminals.create;
  closeTerminal = this.#terminals.close;
  showTerminal = this.#terminals.show;
  attachTerminal = this.#terminals.attach;
  detachTerminal = this.#terminals.detach;
  terminalInput = this.#terminals.input;
  resizeTerminal = this.#terminals.resize;

  loadLoopProjects = this.#loop.loadProjects;
  loadWorkspaceRepo = this.#loop.loadWorkspaceRepo;
  loadLoopBoard = this.#loop.loadBoard;
  loadLoopTimeline = this.#loop.loadTimeline;
  loadMoreLoopTimeline = this.#loop.loadMoreTimeline;
  loadLoopRuns = this.#loop.loadRuns;
  loadLoopTicket = this.#loop.loadTicket;
  loadLoopRun = this.#loop.loadRun;
  cancelLoopRun = this.#loop.cancelRun;
  dismissBlockedLoopRun = this.#loop.dismissBlockedRun;
  retryLoopIntents = this.#loop.retryIntents;
  loadLoopOperatorActions = this.#loop.loadOperatorActions;
  undoLoopOperatorAction = this.#loop.undoOperatorAction;
  actOnLoopTicket = this.#loop.act;
  actOnLoopMany = this.#loop.actMany;
  actOnLoopGraph = this.#loop.actOnGraph;
  createLoopTicket = this.#loop.createTicket;
  updateLoopTicket = this.#loop.updateTicket;
  loadLoopTicketDocuments = this.#loop.loadTicketDocuments;
  attachLoopTicketDocument = this.#loop.attachTicketDocument;
  detachLoopTicketDocument = this.#loop.detachTicketDocument;
  createLoopTicketDocument = this.#loop.createTicketDocument;
  saveLoopTicketSteps = this.#loop.saveTicketSteps;
  setLoopTicketAgent = this.#loop.setTicketAgent;
  chatAboutLoopTicket = this.#loop.chat;
  openLoopProjectChat = this.#loop.openProjectChat;
  loadLoopNotices = this.#loop.loadNotices;
  dismissLoopNotices = this.#loop.dismissNotices;
  readLoopSession = this.#loop.readSession;
  answerLoopPermission = this.#loop.answerPermission;
  loadLoopStats = this.#loop.loadStats;
  takeLoopRequest = this.#loop.takeRequest;

  requestStoredDoc = (locationId: string, documentId: string, version?: number): void =>
    this.set(() => ({
      docRequest: {
        n: ++this.#docRequests,
        source: "stored",
        locationId,
        documentId,
        ...(version !== undefined ? { version } : {}),
      },
    }));

  findLoopSessionLocation = (sid: string): string | undefined =>
    Object.entries(this.getState().sessions).find(([, list]) =>
      list.some((x) => !x.archived && x.sessionId === sid),
    )?.[0];

  #joinLoop(loc: string, sid: string): boolean {
    this.set((s) => ({ focusRequests: s.focusRequests + 1 }));
    void this.focusSession(loc, sid);
    this.track("loop_session_joined", {});
    return true;
  }

  joinLoopSession = (sid: string): boolean => {
    const loc = this.findLoopSessionLocation(sid);
    return loc !== undefined ? this.#joinLoop(loc, sid) : false;
  };

  joinLoopDevSession = (identifier: string): boolean => {
    const wanted = `[${identifier}] Dev`;
    const list = Object.entries(this.getState().sessions).flatMap(([loc, items]) =>
      items.filter((x) => !x.archived && x.title?.trim() === wanted).map((x) => ({ loc, x })),
    );
    const found = list.find((e) => e.x.state === "requires_action") ?? list[0];
    return found ? this.#joinLoop(found.loc, found.x.sessionId) : false;
  };

  loadConnectors = this.#connectors.load;
  addConnector = this.#connectors.add;
  updateConnector = this.#connectors.update;
  removeConnector = this.#connectors.remove;
  authorizeConnector = this.#connectors.authorize;
  cancelConnectorAuth = this.#connectors.cancelAuth;
  signOutConnector = this.#connectors.signOut;

  loadTeam = this.#team.load;
  refreshTeam = this.#team.refresh;
  reconnectTeam = this.#team.reconnect;
  loadProviders = this.#providers.load;
  providerCatalog = this.#providers.catalog;
  saveProvider = this.#providers.save;
  removeProvider = this.#providers.remove;
  loadVault = this.#vault.load;
  setVaultItem = this.#vault.set;
  removeVaultItem = this.#vault.remove;

  loadPlugins = this.#plugins.load;
  availablePlugins = this.#plugins.available;
  installPlugin = this.#plugins.install;
  uninstallPlugin = this.#plugins.uninstall;
  updatePlugin = this.#plugins.update;
  setPluginEnabled = this.#plugins.setEnabled;
  addPluginSource = this.#plugins.addSource;
  removePluginSource = this.#plugins.removeSource;
  refreshPluginSources = this.#plugins.refreshSources;

  showInFiles = (
    path: string,
    opts: {
      folder?: boolean;
      line?: number | undefined;
      end?: number | undefined;
      scope?: FileReadScope | undefined;
    } = {},
  ): void => {
    const { selectedLocation: loc, selectedSession: sid } = this.getState();
    if (loc === undefined || sid === undefined) return;
    const key = viewKey(loc, sid);
    if (opts.folder === true) this.filesViews.reveal(key, path);
    else
      this.filesViews.show(
        key,
        path,
        opts.line === undefined ? undefined : { line: opts.line, end: opts.end },
        opts.scope,
      );
    this.sidePanels.show(key, "files");
  };

  showInDiff = (toolId: string): boolean => {
    const { selectedLocation: loc, selectedSession: sid } = this.getState();
    if (loc === undefined || sid === undefined) return false;
    const key = viewKey(loc, sid);
    this.diffModes.set(key, "session");
    this.sidePanels.show(key, "diff");
    const serial = revealInDiff.request(key, toolId);
    setTimeout(() => revealInDiff.done(serial), 3_000);
    return true;
  };

  listFolders = (loc: string, path?: string, hidden?: boolean): Promise<FolderListing> =>
    this.bridge.listFolders(loc, path, hidden);
  readTrust = (loc: string, path: string): Promise<FolderTrust> => this.bridge.readTrust(loc, path);
  setTrust = (loc: string, path: string, trusted: boolean): Promise<FolderTrust> =>
    this.bridge.setTrust(loc, path, trusted);
  changeTrust = async (loc: string, path: string, trusted: boolean): Promise<void> => {
    try {
      await this.bridge.setTrust(loc, path, trusted);
    } catch (error) {
      this.set({ error: { key: "trust.changeFailed", params: { reason: messageOf(error) } } });
    }
  };
  chooseDirectory = (): Promise<string | undefined> => this.bridge.chooseDirectory();

  checkForUpdate = async (): Promise<void> => {
    const epoch = this.#updateEpoch;
    clearTimeout(this.#updateCheckTimer);
    this.#updateInflight += 1;
    this.set({ updateCheck: "checking" });
    try {
      const update = await this.bridge.checkForUpdate();
      if (epoch !== this.#updateEpoch) return;
      if (update.kind !== "checking") {
        this.#updateAnswer =
          update.kind === "up-to-date"
            ? "up-to-date"
            : update.kind === "error"
              ? "failed"
              : undefined;
        this.set({ update, ...(update.kind === "available" ? { updateDeferred: undefined } : {}) });
      }
    } catch {
      if (epoch !== this.#updateEpoch) return;
      this.#updateAnswer = "failed";
    } finally {
      if (epoch === this.#updateEpoch) this.#updateInflight -= 1;
    }
    if (epoch !== this.#updateEpoch || this.#updateInflight > 0) return;
    const answer = this.#updateAnswer;
    this.#updateAnswer = undefined;
    this.set({ updateCheck: answer });
    if (answer !== undefined)
      this.#updateCheckTimer = setTimeout(() => this.set({ updateCheck: undefined }), 4_000);
  };

  setAnalytics = async (enabled: boolean): Promise<void> => {
    await this.attempt(async () =>
      this.set({ analytics: await this.bridge.setAnalytics(enabled) }),
    );
  };
  setPreferences = async (change: Partial<Preferences>): Promise<void> => {
    await this.attempt(async () =>
      this.set({ preferences: await this.bridge.setPreferences(change) }),
    );
  };
  copyText = (text: string): Promise<boolean> => this.bridge.copyText(text).catch(() => false);
  browserLoad = (url: string): Promise<boolean> => this.bridge.browserLoad(url).catch(() => false);
  browserBack = (): void => {
    void this.bridge.browserBack().catch(() => {});
  };
  browserForward = (): void => {
    void this.bridge.browserForward().catch(() => {});
  };
  browserShow = (bounds: BrowserBounds | null): void => {
    void this.bridge.browserShow(bounds).catch(() => {});
  };
  browserRead = async (): Promise<void> => {
    try {
      this.set({ browser: await this.bridge.browserState() });
    } catch {}
  };
  copyImage = (type: string, data: string): Promise<boolean> =>
    this.bridge.copyImage(type, data).catch(() => false);
  saveImage = (name: string, type: string, data: string): Promise<ImageSaved> =>
    this.bridge.saveImage(name, type, data).catch((): ImageSaved => "failed");
  upgradeDaemon = async (loc: string, when?: "now" | "later"): Promise<void> => {
    await this.attempt(() => this.bridge.upgradeDaemon(loc, when));
  };
  applyInterfaceUpdate = async (): Promise<void> => {
    await this.attempt(() => this.bridge.applyInterfaceUpdate());
  };
  installUpdate = async (): Promise<void> => {
    await this.attempt(() => this.bridge.installUpdate());
  };
}
