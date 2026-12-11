import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isUiEvent } from "@cycle/analytics/events";
import * as CL from "@cycle/client";
import type { OidcClient } from "@cycle/oidc";
import * as U from "@cycle/ui";
import * as UA from "@cycle/ui/api";
import * as E from "electron";
import { shellQuote } from "../shared/release.ts";
import { Account, type AccountStore } from "./account.ts";
import { type AnalyticsControl, offAnalytics } from "./analytics.ts";
import { notifyAttention } from "./attention.ts";
import { createBrowserHost } from "./browser-host.ts";
import { createBrowserView } from "./browser-view.ts";
import { dispatch, type Handlers } from "./dispatch.ts";
import { fileEnvironments } from "./environments.ts";
import {
  createGatewayProvisionerForAccount,
  type GatewayProvisioner,
  readOrCreateLocalId,
} from "./gateway-provisioner.ts";
import * as Img from "./image-out.ts";
import * as Loop from "./loop.ts";
import { dismissAlert, noticePoller, showAlert } from "./loop-alerts.ts";
import { ConnectionManager } from "./manager.ts";
import { memoryPreferencesStore, type PreferencesStore, startPreferences } from "./preferences.ts";
import { fileSettings } from "./settings.ts";
import { TeamModelsManager } from "./team-models.ts";
import { createPageSwitch } from "./ui-page.ts";
import type { UiStore } from "./ui-store.ts";
import { checkEverything, UiUpdater, type UiUpdaterDeps } from "./ui-updater.ts";
import { cleanStale, Updater, type UpdaterDeps } from "./updater.ts";
import { type FrameStore, keepFrame, MIN_SIZE, restoredFrame } from "./window-frame.ts";

export type AppOptions = {
  account: { client: OidcClient; store: AccountStore };
  rendererDir: string;
  preloadPath: string;
  localDaemon?: { dataDir: string; daemon: string[] };
  localCommand?: string[];
  localEnv: Record<string, string>;
  show?: boolean;
  analytics?: AnalyticsControl;
  preferences?: PreferencesStore;
  windowFrame?: FrameStore;
  loop?: { oldKeyFile?: string; chatCwd?: string };
  update?: Omit<UpdaterDeps, "emit" | "quit">;
  interface?: {
    store: UiStore;
    bundledVersion: number;
    updater: Omit<UiUpdaterDeps, "emit" | "store" | "holdOff" | "bundledVersion">;
    bootMs?: number;
  };
};

const UPDATE_RESULTS: Partial<
  Record<U.UpdateState["kind"], "available" | "up_to_date" | "error" | "disabled">
> = {
  available: "available",
  "up-to-date": "up_to_date",
  error: "error",
  disabled: "disabled",
};
const STREAM_BATCH = new Set(
  "agent_message_chunk agent_thought_chunk tool_call_content_chunk _cycle/child_update usage_update".split(
    " ",
  ),
);
const OPENABLE = new Set(["https:", "http:", "mailto:"]);
const isOpenable = (url: string): boolean => {
  try {
    return OPENABLE.has(new URL(url).protocol);
  } catch {
    return false;
  }
};

const channelFor =
  (o: AppOptions, localHandoff: () => Promise<void> | undefined) =>
  (loc: UA.LocationConfig) =>
  async () => {
    if (loc.kind !== "local")
      return CL.sshChannel({
        host: loc.transport.host,
        command: loc.transport.command ?? ["cycle", "proxy"],
      });
    await localHandoff();
    if (o.localDaemon) return CL.localDaemonChannel({ ...o.localDaemon, env: o.localEnv });
    if (!o.localCommand) throw new Error("No local daemon configured");
    return CL.commandChannel({ command: o.localCommand, env: o.localEnv });
  };

const runOnHost = (loc: UA.LocationConfig, command: string): Promise<void> => {
  if (loc.kind === "local") return Promise.reject(new Error("This is not a remote location."));
  const [prog, ...args] = CL.sshCommand({
    host: loc.transport.host,
    args: ["-o", "ConnectTimeout=15"],
    command: ["sh", "-c", shellQuote(command)],
  });
  return new Promise((done, fail) =>
    execFile(
      prog ?? "ssh",
      args,
      { timeout: 180_000, encoding: "utf8", maxBuffer: 1 << 20 },
      (err, _out, stderr) => {
        if (!err) return done();
        const tail = stderr
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l !== "" && !l.startsWith("Warning: Permanently added"))
          .at(-1)
          ?.slice(0, 300);
        fail(new Error(err.killed === true ? "It took too long." : tail || "ssh did not succeed."));
      },
    ),
  );
};

export const stayInBackground = () => {
  if (process.platform === "darwin") E.app.setActivationPolicy("prohibited");
};

export const startApp = async (options: AppOptions) => {
  const hidden = options.show === false;
  if (hidden) stayInBackground();
  await E.app.whenReady();
  if (process.platform === "darwin") createRequire(options.preloadPath)("./ime-paste.node");
  const bundledUrl = pathToFileURL(join(options.rendererDir, "index.html")).href;
  let window: E.BrowserWindow | undefined;
  let port: E.MessagePortMain | undefined;

  const usage = options.analytics ?? offAnalytics;
  const { analytics } = usage;
  const track = <N extends Parameters<typeof analytics.track>[0]>(
    name: N,
    props: Parameters<typeof analytics.track<N>>[1],
  ) => analytics.track(name, props);

  const preferences = await startPreferences({
    store: options.preferences ?? memoryPreferencesStore(),
    systemLanguage: () => E.app.getPreferredSystemLanguages()[0] ?? E.app.getLocale(),
    applyTheme: (t) => {
      E.nativeTheme.themeSource = t;
    },
    track,
  });
  const translator = (): U.Translator => {
    const { language, systemLanguage } = preferences.state();
    return U.translatorFor(U.resolveLanguage(language, systemLanguage));
  };

  type QueuedUpdate = Extract<UA.AppEvent, { type: "update" }>;
  const pendingUpdates = new Map<string, QueuedUpdate[]>();
  let flushPending = false;
  const sendRaw = (ev: UA.AppEvent) => {
    if (port) port.postMessage(ev);
    else if (window && !window.isDestroyed()) window.webContents.send(UA.EVENT_CHANNEL, ev);
  };
  const flushUpdates = () => {
    flushPending = false;
    if (!pendingUpdates.size) return;
    for (const list of pendingUpdates.values()) {
      const [first, last] = [list[0], list.at(-1)];
      if (!first || !last) continue;
      if (list.length === 1) sendRaw(first);
      else {
        const updates = list.map((i) => ({
          update: i.update,
          ...(i.at !== undefined ? { at: i.at } : {}),
        }));
        sendRaw({
          type: "updates",
          locationId: first.locationId,
          sessionId: first.sessionId,
          updates,
          fromVersion: first.version,
          version: last.version,
        });
      }
    }
    pendingUpdates.clear();
  };
  const emit = (ev: UA.AppEvent) => {
    if (
      ev.type === "update" &&
      STREAM_BATCH.has((ev.update as { sessionUpdate?: string }).sessionUpdate ?? "")
    ) {
      const key = `${ev.locationId}:${ev.sessionId}`;
      const list = pendingUpdates.get(key) ?? [];
      pendingUpdates.set(key, list);
      list.push(ev);
      if (!flushPending) {
        flushPending = true;
        setImmediate(flushUpdates);
      }
      return;
    }
    flushUpdates();
    sendRaw(ev);
  };

  let [opened, connectWhenOpen] = [false, false];
  let provisioner: GatewayProvisioner | undefined;
  const withGateway = (st: UA.AccountStatus): UA.AccountStatus => {
    const gw = st.open ? provisioner?.summary() : undefined;
    return gw === undefined ? st : { ...st, gateway: gw };
  };
  const account = new Account({
    client: options.account.client,
    store: options.account.store,
    open: (url) => E.shell.openExternal(url),
    track: (name, props) => analytics.track(name, props as never),
    log: (m) => console.warn(`[account] ${m}`),
    onChange: (st) => {
      emit({ type: "account", account: withGateway(st) });
      if (st.open && !opened && connectWhenOpen) void manager.connectAll();
      opened = st.open;
    },
  });
  const lp = () => ({ gateway: account, actor: () => preferences.state().loopActor });
  const loopRuns = Loop.loopFeed({
    call: (m, p) => Loop.callLoop(account, m, p, 3000),
    changed: (runs) => emit({ type: "loop-runs", runs }),
    activity: (projectKeys) => emit({ type: "loop-activity", projectKeys }),
    lazy: true,
  });
  let team: TeamModelsManager | undefined;
  const accountReady = account.start().then((st) => {
    opened = st.open;
  });
  let handoff: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const userData = E.app.getPath("userData");
  const projectChatStore = Loop.fileProjectChatStore(
    join(userData, "project-chats.json"),
    () => account.status().user?.email,
  );
  const ticketChatStore = Loop.fileTicketChatStore(
    join(userData, "ticket-chats.json"),
    () => account.status().user?.email,
  );
  const sessionTicketLinks = Loop.fileSessionTicketLinkStore(
    join(userData, "session-ticket-links.json"),
    () => account.status().user?.email,
  );
  const notifHost = {
    window: () => window,
    create: (n: { title: string; subtitle?: string; body: string }) => new E.Notification(n),
    activate: () => E.app.focus({ steal: true }),
  };
  const manager = new ConnectionManager({
    ...(options.update ? { appVersion: options.update.current.version } : {}),
    settings: fileSettings(join(userData, "settings.json")),
    environments: fileEnvironments(join(userData, "environments.json")),
    channelFor: channelFor(options, () => handoff?.promise),
    runOnHost,
    emit,
    track,
    promptSuggestions: () => preferences.state().promptSuggestions,
    connected: (loc) => {
      void (async () => {
        if ((await provisioner?.connected(loc)) === "already_synced")
          await team?.onConnected(loc.id);
      })();
    },
    gatewayAuthNeeded: (id, ev) => void team?.onAuthNeeded(id, ev),
    enrichSessions: async (_locationId, sessions) =>
      Loop.applySessionTicketLinks(sessions, await sessionTicketLinks.list()),
    onTicketChanged: async (locationId, change) => {
      await Loop.recordTicketCreatedFromSession(
        {
          links: sessionTicketLinks,
          ticketChatStore,
          sessionOf: (loc, sid) => manager.sessionOf(loc, sid),
        },
        locationId,
        change,
      );
    },
    openBrowser: (url) => E.shell.openExternal(url),
    attention: notifyAttention({
      ...notifHost,
      supported: () => !hidden && E.Notification.isSupported(),
      translator,
      emit,
      enabled: () => ({
        session: preferences.state().sessionNotifications,
        loop: preferences.state().loopNotifications,
      }),
    }),
    chooseDirectory: async () => {
      const res = await E.dialog.showOpenDialog({
        properties: ["openDirectory", "createDirectory"],
      });
      return res.canceled ? undefined : res.filePaths[0];
    },
    revealPath: (p) => E.shell.showItemInFolder(p),
  });
  const localId = await readOrCreateLocalId(userData);
  provisioner = createGatewayProvisionerForAccount(account, {
    locations: () => manager.connectedLocations(),
    localId,
    onChange: () => emit({ type: "account", account: withGateway(account.status()) }),
    track,
    log: (m) => console.warn(`[gateway] ${m}`),
  });
  const teamModels = new TeamModelsManager({
    provisioner,
    renewAccount: () => account.renewNow(),
    ...manager.teamHost(),
    track,
    changed: (locationId) => emit({ type: "team", locationId }),
    log: (m) => console.warn(`[team] ${m}`),
  });
  team = teamModels;
  account.onSignOut(({ reason }) => {
    teamModels.resetGuard();
    return provisioner?.clearAll(reason) ?? Promise.resolve();
  });
  account.onSignIn(() => {
    teamModels.resetGuard();
    void provisioner?.syncAll("sign_in", { force: true });
  });
  await manager.init();
  track("app_launched", {
    remote_locations: (await manager.locations()).locations.filter((e) => e.kind === "remote")
      .length,
    first_run: usage.first,
  });

  const noUpdate = {
    current: { version: "0.0.0", platform: process.platform, arch: process.arch },
    appPath: "",
    repo: "",
    fetch,
    extract: async () => {},
    disabled: "Updates are for the installed app.",
  };
  const updater = new Updater({
    ...(options.update ?? noUpdate),
    handOff: async (swap) => {
      handoff = Promise.withResolvers<void>();
      try {
        await options.update?.handOff(swap);
      } catch (e) {
        handoff.resolve();
        handoff = undefined;
        throw e;
      }
    },
    emit: (state) => emit({ type: "app-update", state }),
    quit: () => E.app.quit(),
  });
  const bundledVersion = options.interface?.bundledVersion ?? 0;
  const uiLog = (m: string) => console.warn(`[interface] ${m}`);
  const interfaceUpdater = options.interface
    ? new UiUpdater({
        ...options.interface.updater,
        store: options.interface.store,
        bundledVersion,
        holdOff: () => ["downloading", "installing"].includes(updater.state.kind),
        emit: () => pages.refresh(),
      })
    : undefined;
  const pages = createPageSwitch({
    ...(options.interface ? { store: options.interface.store } : {}),
    bundledUrl,
    bundledVersion,
    ...(options.interface?.bootMs !== undefined ? { bootMs: options.interface.bootMs } : {}),
    load: (url) => contents.loadURL(url),
    installed: () => interfaceUpdater?.state.installed,
    emit: (state) => emit({ type: "interface-update", state }),
    log: uiLog,
  });
  const aliveWin = () => (window && !window.isDestroyed() ? window : undefined);
  const browser = createBrowserHost({
    create: () => createBrowserView({ WebContentsView: E.WebContentsView, session: E.session }),
    attach: (v) => aliveWin()?.contentView.addChildView(v),
    detach: (v) => aliveWin()?.contentView.removeChildView(v),
    emit: (state) => emit({ type: "browser", state }),
    zoom: () => aliveWin()?.webContents.getZoomFactor() ?? 1,
    track: (action) => track("browser_used", { action }),
  });

  const projectChatInFlight = new Map<string, Promise<UA.LoopProjectChatResult>>();
  const ticketChatInFlight = new Map<string, Promise<UA.LoopChatResult>>();
  const chatDeps = (store: Loop.ProjectChatStore) => ({
    locationId: "local",
    cwd: options.loop?.chatCwd ?? "",
    agents: () => manager.agents("local"),
    agentDefaults: (a: string) => manager.agentDefaults("local", a),
    sessions: () => manager.sessions("local"),
    createSession: (p: {
      cwd: string;
      agent: string;
      config: Record<string, string>;
      origin?: UA.SessionOrigin;
    }) => manager.createSession("local", p),
    prompt: (sid: string, text: string) => manager.prompt("local", sid, text),
    store,
  });
  const methods: Handlers = {
    browserLoad: (url) => browser.load(url),
    browserBack: () => browser.back(),
    browserForward: () => browser.forward(),
    browserShow: (bounds) => browser.show(bounds),
    browserState: () => browser.state(),
    updateState: () => updater.state,
    checkForUpdate: async () => {
      const st = await checkEverything(updater, interfaceUpdater, uiLog);
      const r = UPDATE_RESULTS[st.kind];
      if (r !== undefined) track("update_checked", { result: r });
      return st;
    },
    installUpdate: () => {
      track("update_install_started", {});
      return updater.install();
    },
    interfaceState: () => pages.state(),
    interfaceBooted: () => pages.booted(),
    applyInterfaceUpdate: () => {
      track("interface_update_applied", {});
      return pages.apply();
    },
    track: (ev, props) => {
      if (typeof ev === "string" && isUiEvent(ev)) analytics.trackUnchecked(ev, props ?? {});
    },
    preferences: () => preferences.state(),
    setPreferences: (change) => preferences.set(change),
    account: async () => {
      await accountReady;
      return withGateway(account.status());
    },
    signIn: () => account.signIn(),
    cancelSignIn: () => account.cancelSignIn(),
    signOut: () => account.signOut(),
    syncGateway: async () => {
      teamModels.resetGuard();
      await provisioner?.syncAll("manual", { force: true });
    },
    analytics: () => usage.status(),
    setAnalytics: (enabled) => usage.set(enabled === true),
    teamModelsStatus: (id) => teamModels.status(String(id)),
    refreshTeamModels: (id) => teamModels.refresh(String(id)),
    reconnectTeamModels: (id) => teamModels.reconnect(String(id)),
    loopProjects: () => Loop.readLoopProjects(account),
    workspaceRepo: (cwd) => Loop.readWorkspaceRepo(cwd),
    loopRuns: () => Loop.answerRuns(loopRuns, track),
    loopBoard: (k) => Loop.answerBoard(lp(), k, track),
    loopTimeline: (k, opts) => Loop.answerTimeline(lp(), k, opts, track),
    loopStats: (k) => Loop.answerStats(lp(), k, track),
    loopTicket: (k, id) => Loop.answerTicket(lp(), k, id, track, chatDeps(ticketChatStore)),
    loopRun: (k, id) => Loop.answerRun(lp(), k, id),
    loopCancelRun: (k, id) => Loop.cancelLoopRun(lp(), k, id, track),
    loopDismissBlockedRun: (k, id) => Loop.dismissBlockedLoopRun(lp(), k, id, track),
    loopOperatorActions: (k) => Loop.answerOperatorActions(lp(), k),
    loopUndoOperatorAction: (k, id, verb) => Loop.undoOperatorAction(lp(), k, id, verb, track),
    loopRetryIntents: (k, id) => Loop.retryLoopIntents(lp(), k, id, track),
    loopAct: (k, id, act, ok, why, surf, opts) =>
      Loop.actOnTicket(lp(), k, id, act, ok, track, why, surf, opts),
    loopGraphAct: (k, id, nid, act, edits) => Loop.actOnGraph(lp(), k, id, nid, act, track, edits),
    loopChat: (k, id, agent, surf) => {
      const key = typeof k === "string" && typeof id === "string" ? `${k}/${id}` : "";
      const existing = key ? ticketChatInFlight.get(key) : undefined;
      if (existing) return existing;
      const run = Loop.startTicketChat(
        lp(),
        chatDeps(ticketChatStore),
        k,
        id,
        track,
        agent,
        surf,
      ).finally(() => {
        if (key && ticketChatInFlight.get(key) === run) ticketChatInFlight.delete(key);
      });
      if (key) ticketChatInFlight.set(key, run);
      return run;
    },
    loopProjectChat: (k, agent) => {
      const key = typeof k === "string" ? k : "";
      const existing = key ? projectChatInFlight.get(key) : undefined;
      if (existing) return existing;
      const run = Loop.openProjectChat(lp(), chatDeps(projectChatStore), k, track, agent).finally(
        () => {
          if (key && projectChatInFlight.get(key) === run) projectChatInFlight.delete(key);
        },
      );
      if (key) projectChatInFlight.set(key, run);
      return run;
    },
    loopActMany: (k, act, ids, ok, why) => Loop.actOnMany(lp(), k, act, ids, ok, why),
    loopCreateTicket: (k, input) => Loop.createTicket(lp(), k, input, track),
    loopUpdateTicket: (k, id, input) => Loop.updateTicket(lp(), k, id, input, track),
    loopTicketDocuments: (k, id) => Loop.listTicketDocuments(lp(), k, id),
    loopAttachTicketDocument: (k, id, docId) => Loop.attachTicketDocument(lp(), k, id, docId),
    loopDetachTicketDocument: (k, id, docId) => Loop.detachTicketDocument(lp(), k, id, docId),
    loopDocumentTickets: (k, docId) => Loop.listDocumentTickets(lp(), k, docId),
    loopCreateTicketDocument: (k, id, input) => Loop.createTicketDocument(lp(), k, id, input),
    loopSaveTicketSteps: (k, id, input) => Loop.saveTicketSteps(lp(), k, id, input, track),
    loopSetTicketAgent: (k, id, agent) => Loop.setTicketAgent(lp(), k, id, agent, track),
    loopNotices: (k) => Loop.answerNotices(lp(), k, track),
    loopDismissNotices: (k, target) => Loop.dismissNotices(lp(), k, target, track),
    loopSession: (k, sessionId, opts) => Loop.readLoopSession(lp(), k, sessionId, opts, track),
    loopAnswerPermission: (k, sessionId, requestId, decision) =>
      Loop.answerLoopPermission(lp(), k, sessionId, requestId, decision, track),
    copyText: (text) => {
      if (typeof text !== "string" || text.length > 5_000_000) return false;
      E.clipboard.writeText(text);
      return true;
    },
    copyImage: async (type, data) => {
      const img = Img.imageBytes(type, data);
      if (!img || !Img.isClipboardType(img.type)) return false;
      let png = img.bytes;
      if (img.type === "image/jpeg") {
        const pic = E.nativeImage.createFromBuffer(Buffer.from(img.bytes));
        if (pic.isEmpty()) return false;
        png = new Uint8Array(pic.toPNG());
      }
      const item = new E.ClipboardItem({ "image/png": new Blob([png], { type: "image/png" }) });
      return E.clipboard.write([item]).then(
        () => true,
        () => false,
      );
    },
    saveImage: async (name, type, data) => {
      const img = Img.imageBytes(type, data);
      if (!img) return "failed";
      const ext = Img.extensionOf(img.type);
      const saveOpts = {
        defaultPath: join(E.app.getPath("downloads"), Img.imageFileName(name, img.type)),
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
      };
      const w = aliveWin();
      const chosen = w
        ? await E.dialog.showSaveDialog(w, saveOpts)
        : await E.dialog.showSaveDialog(saveOpts);
      if (chosen.canceled || !chosen.filePath) return "cancelled";
      return writeFile(chosen.filePath, img.bytes).then(
        () => "saved" as const,
        () => "failed" as const,
      );
    },
  };

  E.ipcMain.removeAllListeners(UA.PORT_CHANNEL);
  E.ipcMain.on(UA.PORT_CHANNEL, (ev) => {
    const incoming = ev.senderFrame?.url === pages.url() ? ev.ports[0] : undefined;
    if (!incoming) return;
    port?.close();
    port = incoming;
    incoming.on("close", () => {
      if (port === incoming) port = undefined;
    });
    incoming.start();
  });

  const call = dispatch(
    Loop.withOriginChatPrompts(manager, { projectChatStore, ticketChatStore }),
    methods,
    () => account.status().open,
  );
  for (const method of UA.API_METHODS) {
    E.ipcMain.removeHandler(UA.channel(method));
    E.ipcMain.handle(UA.channel(method), (ev, ...args: unknown[]) => {
      if (ev.senderFrame?.url !== pages.url()) throw new Error("Refused: not from the app's page");
      return call(method, args);
    });
  }

  E.session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  E.session.defaultSession.setPermissionCheckHandler(() => false);

  const frame = restoredFrame(
    options.windowFrame?.load(),
    E.screen.getAllDisplays().map((d) => d.workArea),
    E.screen.getPrimaryDisplay().workArea,
  );
  window = new E.BrowserWindow({
    ...frame.bounds,
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    ...(frame.fullScreen ? { fullscreen: true } : {}),
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 17, y: 14 } }
      : {}),
    show: options.show ?? true,
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      backgroundThrottling: !hidden,
    },
  });
  const resetPort = () => {
    port?.close();
    port = undefined;
  };
  const resetBrowser = () => {
    resetPort();
    browser.reset();
  };
  window.on("closed", () => {
    resetPort();
    browser.destroy();
  });
  window.webContents.on("did-start-navigation", (d) => {
    if (d.isMainFrame && !d.isSameDocument) resetBrowser();
  });
  window.webContents.on("render-process-gone", resetBrowser);
  if (frame.maximized && !frame.fullScreen) window.maximize();
  if (options.windowFrame) {
    const shown = window;
    const keeper = keepFrame({
      store: options.windowFrame,
      current: () =>
        shown.isDestroyed()
          ? undefined
          : {
              bounds: shown.getNormalBounds(),
              maximized: shown.isMaximized(),
              fullScreen: shown.isFullScreen(),
            },
    });
    shown.on("resize", keeper.changed);
    shown.on("move", keeper.changed);
    shown.on("maximize", keeper.changed);
    shown.on("unmaximize", keeper.changed);
    shown.on("enter-full-screen", keeper.changed);
    shown.on("leave-full-screen", keeper.changed);
    shown.on("close", keeper.closing);
  }
  const contents = window.webContents;
  contents.setWindowOpenHandler(({ url }) => {
    if (isOpenable(url)) void E.shell.openExternal(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (ev, url) => {
    if (url === pages.url()) return;
    ev.preventDefault();
    if (isOpenable(url)) void E.shell.openExternal(url);
  });
  contents.on("will-attach-webview", (ev) => ev.preventDefault());
  contents.on("render-process-gone", (_ev, d) => {
    pages.broke(d.reason)?.catch((e) => uiLog(String(e)));
  });
  await pages.start();
  void accountReady.then(() => {
    connectWhenOpen = true;
    if (account.status().open) void manager.connectAll();
  });
  if (interfaceUpdater && options.interface) {
    interfaceUpdater.noteInstalled((await options.interface.store.readState()).current);
    pages.refresh();
    interfaceUpdater.start();
  }
  if (options.update && options.update.disabled === undefined) {
    await cleanStale(options.update.appPath);
    updater.start();
  }

  if (options.loop?.oldKeyFile !== undefined && !hidden)
    void Loop.retireKeyFile(options.loop.oldKeyFile, () => {
      if (E.Notification.isSupported())
        new E.Notification({ title: translator().t("loop.keyMoved") }).show();
    });
  let stopNotices = () => {};
  if (!hidden) {
    const poller = noticePoller({
      projects: async () => {
        const ans = await Loop.readLoopProjects(account);
        if (ans.kind !== "ok") throw new Error("the Loop server did not answer");
        return ans.projects;
      },
      read: (k) => Loop.answerNotices(lp(), k, () => {}),
      dismiss: dismissAlert,
      alert: showAlert({
        ...notifHost,
        enabled: () => preferences.state().loopNotifications,
        supported: () => E.Notification.isSupported(),
        say: (k) => translator().t(`loop.alert.${k}`),
        open: (projectKey, identifier) =>
          emit({
            type: "open-loop-ticket",
            projectKey,
            ...(identifier === null ? {} : { identifier }),
          }),
        track: (kind) => track("loop_notice_notified", { kind }),
      }),
    });
    const t1 = setInterval(() => void poller.tick(), 60_000);
    const t2 = setInterval(() => void loopRuns.tick().catch(() => {}), 2_000);
    t1.unref();
    t2.unref();
    void poller.tick();
    stopNotices = () => {
      clearInterval(t1);
      clearInterval(t2);
    };
  }

  E.app.on("window-all-closed", () => E.app.quit());
  let flushed = false;
  E.app.on("before-quit", (ev) => {
    flushUpdates();
    updater.stop();
    interfaceUpdater?.stop();
    stopNotices();
    account.close();
    void manager.close();
    if (flushed || !usage.status().available) return;
    flushed = true;
    ev.preventDefault();
    void analytics.shutdown().finally(() => E.app.quit());
  });
  return { window, manager, contents, updater, account };
};
