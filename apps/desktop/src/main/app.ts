import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isUiEvent } from "@cycle/analytics/events";
import { commandChannel, localDaemonChannel, sshChannel, sshCommand } from "@cycle/client";
import type { OidcClient } from "@cycle/oidc";
import { resolveLanguage, type Translator, translatorFor, type UpdateState } from "@cycle/ui";
import {
  type AccountStatus,
  API_METHODS,
  type AppEvent,
  channel,
  EVENT_CHANNEL,
  type LocationConfig,
  PORT_CHANNEL,
} from "@cycle/ui/api";
import {
  app,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  dialog,
  ipcMain,
  type MessagePortMain,
  Notification,
  nativeImage,
  nativeTheme,
  screen,
  session,
  shell,
  WebContentsView,
} from "electron";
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
import { extensionOf, imageBytes, imageFileName, isClipboardType } from "./image-out.ts";
import {
  actOnGraph,
  actOnMany,
  actOnTicket,
  answerBoard,
  answerNotices,
  answerOperatorActions,
  answerRun,
  answerRuns,
  answerStats,
  answerTicket,
  answerTimeline,
  callLoop,
  cancelLoopRun,
  dismissBlockedLoopRun,
  loopFeed,
  readLoopProjects,
  readWorkspaceRepo,
  retireKeyFile,
  retryLoopIntents,
  startTicketChat,
  undoOperatorAction,
} from "./loop.ts";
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
  Record<UpdateState["kind"], "available" | "up_to_date" | "error" | "disabled">
> = {
  available: "available",
  "up-to-date": "up_to_date",
  error: "error",
  disabled: "disabled",
};

const STREAM_BATCH_KINDS = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call_content_chunk",
  "_cycle/child_update",
  "usage_update",
]);

const NOTICE_POLL_MS = 60_000;
const LOOP_EVENTS_POLL_MS = 2_000;
const MAX_COPY = 5_000_000;
const OPENABLE = new Set(["https:", "http:", "mailto:"]);

const isOpenable = (url: string): boolean => {
  try {
    return OPENABLE.has(new URL(url).protocol);
  } catch {
    return false;
  }
};

const channelFor =
  (options: AppOptions, localHandoff: () => Promise<void> | undefined) =>
  (location: LocationConfig) =>
  async () => {
    if (location.kind === "local") {
      await localHandoff();
      if (options.localDaemon !== undefined) {
        return localDaemonChannel({ ...options.localDaemon, env: options.localEnv });
      }
      if (options.localCommand === undefined) throw new Error("No local daemon configured");
      return commandChannel({ command: options.localCommand, env: options.localEnv });
    }
    return sshChannel({
      host: location.transport.host,
      command: location.transport.command ?? ["cycle", "proxy"],
    });
  };

const lastLine = (stderr: string): string =>
  stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("Warning: Permanently added"))
    .at(-1)
    ?.slice(0, 300) ?? "";

const runOnHost = (location: LocationConfig, command: string): Promise<void> => {
  if (location.kind === "local") return Promise.reject(new Error("This is not a remote location."));
  const [program, ...args] = sshCommand({
    host: location.transport.host,
    args: ["-o", "ConnectTimeout=15"],
    command: ["sh", "-c", shellQuote(command)],
  });
  return new Promise((done, fail) => {
    execFile(
      program ?? "ssh",
      args,
      { timeout: 180_000, encoding: "utf8", maxBuffer: 1 << 20 },
      (error, _stdout, stderr) => {
        if (error === null) return done();
        fail(
          new Error(
            error.killed === true
              ? "It took too long."
              : lastLine(stderr) || "ssh did not succeed.",
          ),
        );
      },
    );
  });
};

export const stayInBackground = () => {
  if (process.platform === "darwin") app.setActivationPolicy("prohibited");
};

export const startApp = async (options: AppOptions) => {
  const hidden = options.show === false;
  if (hidden) stayInBackground();
  await app.whenReady();
  if (process.platform === "darwin") createRequire(options.preloadPath)("./ime-paste.node");
  const bundledUrl = pathToFileURL(join(options.rendererDir, "index.html")).href;
  let window: BrowserWindow | undefined;
  let port: MessagePortMain | undefined;

  const usage = options.analytics ?? offAnalytics;
  const { analytics } = usage;
  const track = <N extends Parameters<typeof analytics.track>[0]>(
    name: N,
    props: Parameters<typeof analytics.track<N>>[1],
  ) => analytics.track(name, props);

  const preferences = await startPreferences({
    store: options.preferences ?? memoryPreferencesStore(),
    systemLanguage: () => app.getPreferredSystemLanguages()[0] ?? app.getLocale(),
    applyTheme: (theme) => {
      nativeTheme.themeSource = theme;
    },
    track,
  });
  const translator = (): Translator => {
    const { language, systemLanguage } = preferences.state();
    return translatorFor(resolveLanguage(language, systemLanguage));
  };

  type QueuedUpdate = Extract<AppEvent, { type: "update" }>;
  const pendingUpdates = new Map<string, QueuedUpdate[]>();
  let flushPending = false;

  const sendRaw = (event: AppEvent) => {
    if (port !== undefined) {
      port.postMessage(event);
      return;
    }
    if (window !== undefined && !window.isDestroyed()) {
      window.webContents.send(EVENT_CHANNEL, event);
    }
  };

  const flushUpdates = () => {
    flushPending = false;
    if (pendingUpdates.size === 0) return;
    for (const list of pendingUpdates.values()) {
      const first = list[0];
      const last = list.at(-1);
      if (first === undefined || last === undefined) continue;
      if (list.length === 1) {
        sendRaw(first);
      } else {
        sendRaw({
          type: "updates",
          locationId: first.locationId,
          sessionId: first.sessionId,
          updates: list.map((item) => ({
            update: item.update,
            ...(item.at !== undefined ? { at: item.at } : {}),
          })),
          fromVersion: first.version,
          version: last.version,
        });
      }
    }
    pendingUpdates.clear();
  };

  const emit = (event: AppEvent) => {
    if (
      event.type === "update" &&
      STREAM_BATCH_KINDS.has((event.update as { sessionUpdate?: string }).sessionUpdate ?? "")
    ) {
      const key = `${event.locationId}:${event.sessionId}`;
      let list = pendingUpdates.get(key);
      if (list === undefined) {
        list = [];
        pendingUpdates.set(key, list);
      }
      list.push(event);
      if (!flushPending) {
        flushPending = true;
        setImmediate(flushUpdates);
      }
      return;
    }
    flushUpdates();
    sendRaw(event);
  };

  let opened = false;
  let connectWhenOpen = false;
  let provisioner: GatewayProvisioner | undefined;
  const withGateway = (status: AccountStatus): AccountStatus => {
    const gateway = status.open ? provisioner?.summary() : undefined;
    return gateway === undefined ? status : { ...status, gateway };
  };
  const account = new Account({
    client: options.account.client,
    store: options.account.store,
    open: (url) => shell.openExternal(url),
    track: (name, props) => analytics.track(name, props as never),
    log: (message) => console.warn(`[account] ${message}`),
    onChange: (status) => {
      emit({ type: "account", account: withGateway(status) });
      if (status.open && !opened && connectWhenOpen) void manager.connectAll();
      opened = status.open;
    },
  });
  const loopOpts = () => ({ gateway: account, actor: () => preferences.state().loopActor });
  const loopRuns = loopFeed({
    call: (method, params) => callLoop(account, method, params, 3000),
    changed: (runs) => emit({ type: "loop-runs", runs }),
    activity: (projectKeys) => emit({ type: "loop-activity", projectKeys }),
    lazy: true,
  });
  let team: TeamModelsManager | undefined;
  const accountReady = account.start().then((status) => {
    opened = status.open;
  });
  let handoff: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const userData = app.getPath("userData");
  const manager = new ConnectionManager({
    ...(options.update !== undefined ? { appVersion: options.update.current.version } : {}),
    settings: fileSettings(join(userData, "settings.json")),
    environments: fileEnvironments(join(userData, "environments.json")),
    channelFor: channelFor(options, () => handoff?.promise),
    runOnHost,
    emit,
    track,
    promptSuggestions: () => preferences.state().promptSuggestions,
    connected: (location) => {
      void (async () => {
        if ((await provisioner?.connected(location)) === "already_synced")
          await team?.onConnected(location.id);
      })();
    },
    gatewayAuthNeeded: (locationId, event) => void team?.onAuthNeeded(locationId, event),
    openBrowser: (url) => shell.openExternal(url),
    attention: notifyAttention({
      window: () => window,
      supported: () => !hidden && Notification.isSupported(),
      create: (notification) => new Notification(notification),
      activate: () => app.focus({ steal: true }),
      translator,
      emit,
      enabled: () => ({
        session: preferences.state().sessionNotifications,
        loop: preferences.state().loopNotifications,
      }),
    }),
    chooseDirectory: async () => {
      const res = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
      return res.canceled ? undefined : res.filePaths[0];
    },
    revealPath: (path) => shell.showItemInFolder(path),
  });
  const localId = await readOrCreateLocalId(userData);
  provisioner = createGatewayProvisionerForAccount(account, {
    locations: () => manager.connectedLocations(),
    localId,
    onChange: () => emit({ type: "account", account: withGateway(account.status()) }),
    track,
    log: (message) => console.warn(`[gateway] ${message}`),
  });
  const teamModels = new TeamModelsManager({
    provisioner,
    renewAccount: () => account.renewNow(),
    ...manager.teamHost(),
    track,
    changed: (locationId) => emit({ type: "team", locationId }),
    log: (message) => console.warn(`[team] ${message}`),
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

  const updater = new Updater({
    ...(options.update ?? {
      current: { version: "0.0.0", platform: process.platform, arch: process.arch },
      appPath: "",
      repo: "",
      fetch,
      extract: async () => {},
      disabled: "Updates are for the installed app.",
    }),
    handOff: async (swap) => {
      handoff = Promise.withResolvers<void>();
      try {
        await options.update?.handOff(swap);
      } catch (error) {
        handoff.resolve();
        handoff = undefined;
        throw error;
      }
    },
    emit: (state) => emit({ type: "app-update", state }),
    quit: () => app.quit(),
  });
  const bundledVersion = options.interface?.bundledVersion ?? 0;
  const interfaceUpdater =
    options.interface !== undefined
      ? new UiUpdater({
          ...options.interface.updater,
          store: options.interface.store,
          bundledVersion,
          holdOff: () => ["downloading", "installing"].includes(updater.state.kind),
          emit: () => pages.refresh(),
        })
      : undefined;
  const pages = createPageSwitch({
    ...(options.interface !== undefined ? { store: options.interface.store } : {}),
    bundledUrl,
    bundledVersion,
    ...(options.interface?.bootMs !== undefined ? { bootMs: options.interface.bootMs } : {}),
    load: (url) => contents.loadURL(url),
    installed: () => interfaceUpdater?.state.installed,
    emit: (state) => emit({ type: "interface-update", state }),
    log: (message) => console.warn(`[interface] ${message}`),
  });
  const browser = createBrowserHost({
    create: () => createBrowserView({ WebContentsView, session }),
    attach: (view) => {
      if (window !== undefined && !window.isDestroyed()) window.contentView.addChildView(view);
    },
    detach: (view) => {
      if (window !== undefined && !window.isDestroyed()) window.contentView.removeChildView(view);
    },
    emit: (state) => emit({ type: "browser", state }),
    zoom: () =>
      window !== undefined && !window.isDestroyed() ? window.webContents.getZoomFactor() : 1,
    track: (action) => track("browser_used", { action }),
  });

  const methods: Handlers = {
    browserLoad: (url) => browser.load(url),
    browserBack: () => browser.back(),
    browserForward: () => browser.forward(),
    browserShow: (bounds) => browser.show(bounds),
    browserState: () => browser.state(),
    updateState: () => updater.state,
    checkForUpdate: async () => {
      const state = await checkEverything(updater, interfaceUpdater, (m) =>
        console.warn(`[interface] ${m}`),
      );
      const result = UPDATE_RESULTS[state.kind];
      if (result !== undefined) track("update_checked", { result });
      return state;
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
    track: (event, props) => {
      if (typeof event === "string" && isUiEvent(event))
        analytics.trackUnchecked(event, props ?? {});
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
    teamModelsStatus: (locationId) => teamModels.status(String(locationId)),
    refreshTeamModels: (locationId) => teamModels.refresh(String(locationId)),
    reconnectTeamModels: (locationId) => teamModels.reconnect(String(locationId)),
    loopProjects: () => readLoopProjects(account),
    workspaceRepo: (cwd) => readWorkspaceRepo(cwd),
    loopRuns: () => answerRuns(loopRuns, track),
    loopBoard: (k) => answerBoard(loopOpts(), k, track),
    loopTimeline: (k, opts) => answerTimeline(loopOpts(), k, opts, track),
    loopStats: (k) => answerStats(loopOpts(), k, track),
    loopTicket: (k, id) => answerTicket(loopOpts(), k, id, track),
    loopRun: (k, id) => answerRun(loopOpts(), k, id),
    loopCancelRun: (k, id) => cancelLoopRun(loopOpts(), k, id, track),
    loopDismissBlockedRun: (k, id) => dismissBlockedLoopRun(loopOpts(), k, id, track),
    loopOperatorActions: (k) => answerOperatorActions(loopOpts(), k),
    loopUndoOperatorAction: (k, id, verb) => undoOperatorAction(loopOpts(), k, id, verb, track),
    loopRetryIntents: (k, id) => retryLoopIntents(loopOpts(), k, id, track),
    loopAct: (k, id, action, confirmed, reason, surface, opts) =>
      actOnTicket(loopOpts(), k, id, action, confirmed, track, reason, surface, opts),
    loopGraphAct: (k, id, nodeId, action, edits) =>
      actOnGraph(loopOpts(), k, id, nodeId, action, track, edits),
    loopChat: (k, id, agent, surface) =>
      startTicketChat(
        loopOpts(),
        {
          locationId: "local",
          cwd: options.loop?.chatCwd ?? "",
          agents: () => manager.agents("local"),
          agentDefaults: (a) => manager.agentDefaults("local", a),
          createSession: (p) => manager.createSession("local", p),
          prompt: (sid, text) => manager.prompt("local", sid, text),
        },
        k,
        id,
        track,
        agent,
        surface,
      ),
    loopActMany: (k, action, ids, confirmed, reason) =>
      actOnMany(loopOpts(), k, action, ids, confirmed, reason),
    loopNotices: (k) => answerNotices(loopOpts(), k, track),
    copyText: (text) => {
      if (typeof text !== "string" || text.length > MAX_COPY) return false;
      clipboard.writeText(text);
      return true;
    },
    copyImage: async (type, data) => {
      const image = imageBytes(type, data);
      if (image === undefined || !isClipboardType(image.type)) return false;
      let png = image.bytes;
      if (image.type === "image/jpeg") {
        const picture = nativeImage.createFromBuffer(Buffer.from(image.bytes));
        if (picture.isEmpty()) return false;
        png = new Uint8Array(picture.toPNG());
      }
      try {
        await clipboard.write([
          new ClipboardItem({ "image/png": new Blob([png], { type: "image/png" }) }),
        ]);
        return true;
      } catch {
        return false;
      }
    },
    saveImage: async (name, type, data) => {
      const image = imageBytes(type, data);
      if (image === undefined) return "failed";
      const ext = extensionOf(image.type);
      const saveOpts = {
        defaultPath: join(app.getPath("downloads"), imageFileName(name, image.type)),
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
      };
      const chosen =
        window !== undefined && !window.isDestroyed()
          ? await dialog.showSaveDialog(window, saveOpts)
          : await dialog.showSaveDialog(saveOpts);
      if (chosen.canceled || !chosen.filePath) return "cancelled";
      try {
        await writeFile(chosen.filePath, image.bytes);
        return "saved";
      } catch {
        return "failed";
      }
    },
  };

  ipcMain.removeAllListeners(PORT_CHANNEL);
  ipcMain.on(PORT_CHANNEL, (event) => {
    if (event.senderFrame?.url !== pages.url()) return;
    const incoming = event.ports[0];
    if (incoming === undefined) return;
    port?.close();
    port = incoming;
    incoming.on("close", () => {
      if (port === incoming) port = undefined;
    });
    incoming.start();
  });

  const call = dispatch(manager, methods, () => account.status().open);
  for (const method of API_METHODS) {
    ipcMain.removeHandler(channel(method));
    ipcMain.handle(channel(method), (event, ...args: unknown[]) => {
      if (event.senderFrame?.url !== pages.url())
        throw new Error("Refused: not from the app's page");
      return call(method, args);
    });
  }

  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);

  const frame = restoredFrame(
    options.windowFrame?.load(),
    screen.getAllDisplays().map((d) => d.workArea),
    screen.getPrimaryDisplay().workArea,
  );
  window = new BrowserWindow({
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
  window.on("closed", () => {
    port?.close();
    port = undefined;
    browser.destroy();
  });
  window.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      port?.close();
      port = undefined;
      browser.reset();
    }
  });
  window.webContents.on("render-process-gone", () => {
    port?.close();
    port = undefined;
    browser.reset();
  });
  if (frame.maximized && !frame.fullScreen) window.maximize();
  if (options.windowFrame !== undefined) {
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
    if (isOpenable(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (url === pages.url()) return;
    event.preventDefault();
    if (isOpenable(url)) void shell.openExternal(url);
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.on("render-process-gone", (_event, details) => {
    pages.broke(details.reason)?.catch((error) => console.warn(`[interface] ${String(error)}`));
  });
  await pages.start();
  void accountReady.then(() => {
    connectWhenOpen = true;
    if (account.status().open) void manager.connectAll();
  });
  if (interfaceUpdater !== undefined && options.interface !== undefined) {
    interfaceUpdater.noteInstalled((await options.interface.store.readState()).current);
    pages.refresh();
    interfaceUpdater.start();
  }
  if (options.update !== undefined && options.update.disabled === undefined) {
    await cleanStale(options.update.appPath);
    updater.start();
  }

  if (options.loop?.oldKeyFile !== undefined && !hidden)
    void retireKeyFile(options.loop.oldKeyFile, () => {
      if (Notification.isSupported())
        new Notification({ title: translator().t("loop.keyMoved") }).show();
    });
  let stopNotices = () => {};
  if (!hidden) {
    const poller = noticePoller({
      projects: async () => {
        const answer = await readLoopProjects(account);
        if (answer.kind !== "ok") throw new Error("the Loop server did not answer");
        return answer.projects;
      },
      read: (projectKey) => answerNotices(loopOpts(), projectKey, () => {}),
      dismiss: dismissAlert,
      alert: showAlert({
        enabled: () => preferences.state().loopNotifications,
        window: () => window,
        supported: () => Notification.isSupported(),
        create: (notification) => new Notification(notification),
        activate: () => app.focus({ steal: true }),
        say: (kind) => translator().t(`loop.alert.${kind}`),
        open: (projectKey, identifier) =>
          emit({
            type: "open-loop-ticket",
            projectKey,
            ...(identifier === null ? {} : { identifier }),
          }),
        track: (kind) => track("loop_notice_notified", { kind }),
      }),
    });
    const timer = setInterval(() => void poller.tick(), NOTICE_POLL_MS);
    timer.unref();
    void poller.tick();
    const feedTimer = setInterval(() => void loopRuns.tick().catch(() => {}), LOOP_EVENTS_POLL_MS);
    feedTimer.unref();
    stopNotices = () => {
      clearInterval(timer);
      clearInterval(feedTimer);
    };
  }

  app.on("window-all-closed", () => app.quit());
  let flushed = false;
  app.on("before-quit", (event) => {
    flushUpdates();
    updater.stop();
    interfaceUpdater?.stop();
    stopNotices();
    account.close();
    void manager.close();
    if (flushed || !usage.status().available) return;
    flushed = true;
    event.preventDefault();
    void analytics.shutdown().finally(() => app.quit());
  });
  return { window, manager, contents, updater, account };
};
