import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isUiEvent } from "@cycle/analytics/events";
import { commandChannel, sshChannel, sshCommand } from "@cycle/client";
import { PortalClient, resolveTeamGatewayUrl } from "@cycle/model-gateway";
import type { OidcClient } from "@cycle/oidc";
import { resolveLanguage, type Translator, translatorFor, type UpdateState } from "@cycle/ui";
import {
  type AccountStatus,
  API_METHODS,
  type AppEvent,
  channel,
  EVENT_CHANNEL,
  type LocationConfig,
  type TeamStatus,
} from "@cycle/ui/api";
import {
  app,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  dialog,
  ipcMain,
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
import { GatewayProvisioner } from "./gateway-provisioner.ts";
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
  /**
   * Where the person signs in, and where the login is kept (.agents/notes/2026-11-23-sso-login-desktop-must-sign-in.md). Not optional: the app is
   * not used without a login.
   */
  account: { client: OidcClient; store: AccountStore };
  /** Where the built page is: index.html, renderer.js, app.css. */
  rendererDir: string;
  preloadPath: string;
  /** How to run `cycle proxy` for this computer. */
  localCommand: string[];
  /** The whole environment of that command. Nothing is inherited from the app. */
  localEnv: Record<string, string>;
  /**
   * Show the window. A test turns it off, and then, on macOS, the app also stays out of the Dock and can never take the
   * focus from what the person is doing (the page still runs, and is driven, as it would be shown).
   */
  show?: boolean;
  /** What the app reports about how it is used (docs/analytics.md). Without it, nothing is. */
  analytics?: AnalyticsControl;
  /** Where the look and the language the person chose are kept. Without it, they last for this run. */
  preferences?: PreferencesStore;
  /** Where the window's size and place are kept between runs. Without it, the window opens at the default frame. */
  windowFrame?: FrameStore;
  /**
   * Loop (docs/protocol.md §17): the Loop server's socket on this computer, and the key file an older version kept,
   * which is removed at start. Without it, the page says Loop is not connected.
   */
  loop?: { socket: string; oldKeyFile?: string; chatCwd?: string };
  /** How the app updates itself. Without it, updating is off. */
  update?: Omit<UpdaterDeps, "emit" | "quit">;
  /**
   * Interface updates: the page may be one taken from outside the app (docs/desktop.md, "Interface updates"). Without it,
   * the window shows the page the app came with and nothing else.
   */
  interface?: {
    store: UiStore;
    /** The version of the page the app came with. */
    bundledVersion: number;
    updater: Omit<UiUpdaterDeps, "emit" | "store" | "holdOff" | "bundledVersion">;
    /** How long a page from outside the app has to say it has drawn itself (a test shortens it). */
    bootMs?: number;
  };
};

/** What asking for an update came to, in the words of the dictionary; the states that are not an answer say nothing. */
const updateResult = (
  kind: UpdateState["kind"],
): "available" | "up_to_date" | "error" | "disabled" | undefined => {
  switch (kind) {
    case "available":
      return "available";
    case "up-to-date":
      return "up_to_date";
    case "error":
      return "error";
    case "disabled":
      return "disabled";
    case "idle":
    case "checking":
    case "downloading":
    case "installing":
      return undefined;
  }
};

/** How often the Loop tickets are read for a new Blocked or escalated one. */
const NOTICE_POLL_MS = 60_000;
/** How often Loop's event stream is asked for events after the last `seq` (docs/protocol.md §17: the client polls). */
const LOOP_EVENTS_POLL_MS = 2_000;

/**
 * What a link the page asks to open may be: a web page, or an address to write to (the mail app). The page checks the same
 * list (`isSafeLink` in @cycle/ui) and asks the person first; this is the check that does not trust the page.
 */
const OPENABLE = new Set(["https:", "http:", "mailto:"]);
const isOpenable = (url: string): boolean => {
  try {
    return OPENABLE.has(new URL(url).protocol);
  } catch {
    return false;
  }
};

/** How each kind of location is reached. The one place that knows. */
const channelFor =
  (options: AppOptions, localHandoff: () => Promise<void> | undefined) =>
  (location: LocationConfig) =>
  async () => {
    if (location.kind === "local") {
      const paused = localHandoff();
      if (paused) await paused;
      return commandChannel({ command: options.localCommand, env: options.localEnv });
    }
    const { transport } = location;
    return sshChannel({ host: transport.host, command: transport.command ?? ["cycle", "proxy"] });
  };

/** What went wrong in what ssh said: its last line, which is the cause (earlier lines are warnings and progress). */
const lastLine = (stderr: string): string =>
  stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("Warning: Permanently added"))
    .at(-1)
    ?.slice(0, 300) ?? "";

/** Runs `command` on the machine of a remote location, over ssh called as the connection calls it. */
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
        // Said in words, never as the command line ssh was given.
        if (error.killed === true) return fail(new Error("It took too long."));
        fail(new Error(lastLine(stderr) || "ssh did not succeed."));
      },
    );
  });
};

/**
 * Starts the app: the connections, the window, and the bridge between them. The page is not trusted
 * with anything it could use against the user: agent output reaches it, and agent output is the
 * agent's word. So it gets no node, no navigation, no new windows, no permissions, and no network.
 */
/**
 * For a test on the person's own Mac: the app stays out of the Dock and can never come to the front. Call it before
 * anything is awaited: macOS brings a regular app to the front as soon as it has started.
 */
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

  const usage = options.analytics ?? offAnalytics;
  const { analytics } = usage;

  // Before the window is made: the first thing drawn is already in the theme the person chose.
  const preferences = await startPreferences({
    store: options.preferences ?? memoryPreferencesStore(),
    systemLanguage: () => app.getPreferredSystemLanguages()[0] ?? app.getLocale(),
    applyTheme: (theme) => {
      nativeTheme.themeSource = theme;
    },
    track: (name, props) => analytics.track(name, props),
  });
  // What main says itself (a notification) is in the language chosen now, not the one at the start.
  const translator = (): Translator => {
    const { language, systemLanguage } = preferences.state();
    return translatorFor(resolveLanguage(language, systemLanguage));
  };

  /** What the Loop calls need: the socket, and the person's name for `actor` (Settings), read at each call. */
  const loopOptions = () =>
    options.loop
      ? { socket: options.loop.socket, actor: () => preferences.state().loopActor }
      : undefined;

  // The location a connection came up on gets the company's models (team-models.ts); set once the manager exists.
  let onConnected: ((locationId: string) => void) | undefined;
  const emit = (event: AppEvent) => {
    if (window !== undefined && !window.isDestroyed())
      window.webContents.send(EVENT_CHANNEL, event);
    if (event.type === "location-status" && event.state === "connected")
      onConnected?.(event.locationId);
  };
  // Loop's run state follows its event stream: the feed asks `events/list` after the last `seq` it has and tells the page
  // when the run state changed. Without a Loop server on this computer there is nothing to follow.
  const loopRuns = options.loop
    ? loopFeed({
        call: (method, params) => callLoop(options.loop?.socket ?? "", method, params, 3000),
        changed: (runs) => emit({ type: "loop-runs", runs }),
        activity: (projectKeys) => emit({ type: "loop-activity", projectKeys }),
        lazy: true,
      })
    : undefined;
  // Before anything is connected: until the person is signed in, no location is, and no session is read.
  let opened = false;
  let connectWhenOpen = false;
  // The cloud credential's provisioner (gateway-provisioner.ts) is made once the manager is.
  let provisioner: GatewayProvisioner | undefined;
  const withGateway = (status: AccountStatus): AccountStatus => {
    const gateway = status.open ? provisioner?.summary() : undefined;
    return gateway === undefined ? status : { ...status, gateway };
  };
  const account = new Account({
    client: options.account.client,
    store: options.account.store,
    // Only a web page (connector-auth.ts checks it before it is handed over).
    open: (url) => shell.openExternal(url),
    track: (name, props) => analytics.track(name, props as never),
    log: (message) => console.warn(`[account] ${message}`),
    onChange: (status) => {
      emit({ type: "account", account: withGateway(status) });
      if (status.open && !opened && connectWhenOpen) void manager.connectAll();
      // Signed in (or as someone else): every connected location gets this account's key.
      team?.onAccount(status.open ? account.sub() : undefined);
      opened = status.open;
    },
  });
  let team: TeamModelsManager | undefined;
  const offTeam = async (): Promise<TeamStatus> => ({
    state: "disconnected",
    sub: null,
    tokenId: null,
    label: null,
    reason: null,
    syncedAt: null,
    models: [],
  });
  // Not waited for here: the window opens at once and says it is starting; the page's first question (`account`) is
  // answered once the login is confirmed with the provider (at most STARTUP_CHECK_MS).
  const accountReady = account.start().then((status) => {
    opened = status.open;
  });
  let handoff: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const manager = new ConnectionManager({
    ...(options.update !== undefined ? { appVersion: options.update.current.version } : {}),
    settings: fileSettings(join(app.getPath("userData"), "settings.json")),
    environments: fileEnvironments(join(app.getPath("userData"), "environments.json")),
    channelFor: channelFor(options, () => handoff?.promise),
    runOnHost,
    emit,
    track: (name, props) => analytics.track(name, props),
    promptSuggestions: () => preferences.state().promptSuggestions,
    connected: (location) => void provisioner?.connected(location),
    // A connector's sign-in page: the manager only hands over a web address (connector-auth.ts checks it).
    openBrowser: (url) => shell.openExternal(url),
    attention: notifyAttention({
      window: () => window,
      // A hidden window is a test's: a notification would land in the person's own Notification Center, and pressing it
      // would bring the app to the front.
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
      const result = await dialog.showOpenDialog({
        properties: ["openDirectory", "createDirectory"],
      });
      return result.canceled ? undefined : result.filePaths[0];
    },
    revealPath: (path) => shell.showItemInFolder(path),
  });
  provisioner = new GatewayProvisioner({
    baseUrl: () => account.client().issuer,
    accessToken: () => account.accessToken(),
    accountIdentity: () => account.identity(),
    isOnline: () => account.status().state === "signed-in",
    onUnauthorized: () => void account.renewNow().catch(() => undefined),
    locations: () => manager.connectedLocations(),
    onChange: () => emit({ type: "account", account: withGateway(account.status()) }),
    track: (name, props) => analytics.track(name, props),
    log: (message) => console.warn(`[gateway] ${message}`),
  });
  account.onSignOut(({ reason }) => provisioner?.clearAll(reason) ?? Promise.resolve());
  account.onSignIn(() => void provisioner?.syncAll("sign_in", { force: true }));
  await manager.init();
  // The company's models (CYC-302). A gateway address that is not allowed (`CYCLE_LLM_PORTAL`) turns them off.
  try {
    const gatewayUrl = resolveTeamGatewayUrl();
    const host = manager.teamHost();
    const mine = new TeamModelsManager({
      account: {
        sub: () => account.sub(),
        accessToken: () => account.accessToken(),
      },
      portal: new PortalClient(gatewayUrl),
      gatewayUrl,
      ...host,
      // Several computers may share a name: the data directory tells this install apart.
      localId: createHash("sha256").update(app.getPath("userData")).digest("hex"),
      track: (name, props) => analytics.track(name, props as never),
      log: (message) => console.warn(`[team] ${message}`),
      changed: (locationId) => emit({ type: "team", locationId }),
    });
    team = mine;
    account.onSignOut(({ switched }) => mine.signOut({ switched }));
    onConnected = (locationId) => void mine.sync(locationId, "auto");
    // The login may have been confirmed before the models were set up.
    mine.onAccount(account.status().open ? account.sub() : undefined);
  } catch (error) {
    console.warn(
      `[team] the company models are off: ${error instanceof Error ? error.name : "error"}`,
    );
  }
  analytics.track("app_launched", {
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
      // Stopping the daemon drops its socket. A reconnect would start another copy from the old bundle.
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
  // The page the window shows: the one the app came with, or a newer one taken from outside it that has proved to work.
  const bundledVersion = options.interface?.bundledVersion ?? 0;
  const interfaceUpdater =
    options.interface !== undefined
      ? new UiUpdater({
          ...options.interface.updater,
          store: options.interface.store,
          bundledVersion,
          // Only while the app is being replaced (the person chose to): the new app carries its own page. An update that
          // is only available may wait for days, and the page of this app's contract keeps coming meanwhile.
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
  /** The most the page may put on the clipboard at once: a long output, not a file. */
  const MAX_COPY = 5_000_000;
  // The built-in browser (CYC-99): made when the page first shows it, laid over the panel's body in the window.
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
    track: (action) => analytics.track("browser_used", { action }),
  });
  const methods: Handlers = {
    browserLoad: (url: unknown) => browser.load(url),
    browserBack: () => browser.back(),
    browserForward: () => browser.forward(),
    browserShow: (bounds: unknown) => browser.show(bounds),
    browserState: () => browser.state(),
    updateState: () => updater.state,
    checkForUpdate: async () => {
      const state = await checkEverything(updater, interfaceUpdater, (message) =>
        console.warn(`[interface] ${message}`),
      );
      const result = updateResult(state.kind);
      if (result !== undefined) analytics.track("update_checked", { result });
      return state;
    },
    installUpdate: () => {
      analytics.track("update_install_started", {});
      return updater.install();
    },
    interfaceState: () => pages.state(),
    interfaceBooted: () => {
      pages.booted();
    },
    applyInterfaceUpdate: () => {
      analytics.track("interface_update_applied", {});
      return pages.apply();
    },
    // From the page, so only what the page may say, and checked: anything else is dropped.
    track: (event: unknown, props: unknown) => {
      if (typeof event === "string" && isUiEvent(event))
        analytics.trackUnchecked(event, props ?? {});
    },
    preferences: () => preferences.state(),
    setPreferences: (change: unknown) => preferences.set(change),
    account: async () => {
      await accountReady;
      return withGateway(account.status());
    },
    signIn: () => account.signIn(),
    cancelSignIn: () => account.cancelSignIn(),
    signOut: () => account.signOut(),
    syncGateway: async () => {
      await provisioner?.syncAll("manual", { force: true });
    },
    analytics: () => usage.status(),
    teamModelsStatus: async (locationId: unknown) =>
      team?.status(String(locationId)) ?? (await offTeam()),
    refreshTeamModels: async (locationId: unknown) =>
      team?.refresh(String(locationId)) ?? (await offTeam()),
    reconnectTeamModels: async (locationId: unknown) =>
      team?.reconnect(String(locationId)) ?? (await offTeam()),
    loopProjects: async () => {
      return options.loop
        ? await readLoopProjects(options.loop.socket)
        : ({ kind: "disconnected" } as const);
    },
    workspaceRepo: (cwd: unknown) => readWorkspaceRepo(cwd),
    loopRuns: () => answerRuns(loopRuns, (event, props) => analytics.track(event, props)),
    loopBoard: (projectKey: unknown) =>
      answerBoard(loopOptions(), projectKey, (event, props) => analytics.track(event, props)),
    loopTimeline: (projectKey: unknown, opts: unknown) =>
      answerTimeline(loopOptions(), projectKey, opts, (event, props) =>
        analytics.track(event, props),
      ),
    loopStats: (projectKey: unknown) =>
      answerStats(loopOptions(), projectKey, (event, props) => analytics.track(event, props)),
    loopTicket: (projectKey: unknown, identifier: unknown) =>
      answerTicket(loopOptions(), projectKey, identifier, (event, props) =>
        analytics.track(event, props),
      ),
    loopRun: (projectKey: unknown, identifier: unknown) =>
      answerRun(loopOptions(), projectKey, identifier),
    loopCancelRun: (projectKey: unknown, identifier: unknown) =>
      cancelLoopRun(loopOptions(), projectKey, identifier, (event, props) =>
        analytics.track(event, props),
      ),
    loopDismissBlockedRun: (projectKey: unknown, identifier: unknown) =>
      dismissBlockedLoopRun(loopOptions(), projectKey, identifier, (event, props) =>
        analytics.track(event, props),
      ),
    loopOperatorActions: (projectKey: unknown) => answerOperatorActions(loopOptions(), projectKey),
    loopUndoOperatorAction: (projectKey: unknown, actionId: unknown, verb: unknown) =>
      undoOperatorAction(loopOptions(), projectKey, actionId, verb, (event, props) =>
        analytics.track(event, props),
      ),
    loopRetryIntents: (projectKey: unknown, identifier: unknown) =>
      retryLoopIntents(loopOptions(), projectKey, identifier, (event, props) =>
        analytics.track(event, props),
      ),
    loopAct: (
      projectKey: unknown,
      identifier: unknown,
      action: unknown,
      confirmed: unknown,
      reason: unknown,
      surface?: unknown,
      options?: unknown,
    ) =>
      actOnTicket(
        loopOptions(),
        projectKey,
        identifier,
        action,
        confirmed,
        (event, props) => analytics.track(event, props),
        reason,
        surface,
        options,
      ),
    loopGraphAct: (
      projectKey: unknown,
      identifier: unknown,
      nodeId: unknown,
      action: unknown,
      edits: unknown,
    ) =>
      actOnGraph(
        loopOptions(),
        projectKey,
        identifier,
        nodeId,
        action,
        (event, props) => analytics.track(event, props),
        edits,
      ),
    loopChat: (projectKey: unknown, identifier: unknown, agent: unknown, surface?: unknown) =>
      startTicketChat(
        loopOptions(),
        {
          locationId: "local",
          cwd: options.loop?.chatCwd ?? "",
          agents: () => manager.agents("local"),
          agentDefaults: (id) => manager.agentDefaults("local", id),
          createSession: (params) => manager.createSession("local", params),
          prompt: (sessionId, text) => manager.prompt("local", sessionId, text),
        },
        projectKey,
        identifier,
        (event, props) => analytics.track(event, props),
        agent,
        surface,
      ),
    loopActMany: (
      projectKey: unknown,
      action: unknown,
      identifiers: unknown,
      confirmed: unknown,
      reason: unknown,
    ) => actOnMany(loopOptions(), projectKey, action, identifiers, confirmed, reason),
    loopNotices: (projectKey: unknown) =>
      answerNotices(loopOptions(), projectKey, (event, props) => analytics.track(event, props)),
    setAnalytics: (enabled: unknown) => usage.set(enabled === true),
    // Through main, not the page's navigator.clipboard: the page is given no permissions. Text only, of a sane size.
    copyText: (text: unknown) => {
      if (typeof text !== "string" || text.length > MAX_COPY) return false;
      clipboard.writeText(text);
      return true;
    },
    // A picture the page shows (CYCL-212), checked to be one before it goes anywhere (image-out.ts).
    // The clipboard takes a PNG: a JPEG is made one here, from what was checked to be a JPEG.
    copyImage: async (type: unknown, data: unknown) => {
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
    // Written only to the file the person picked in the system's dialog: the page names no path.
    saveImage: async (name: unknown, type: unknown, data: unknown) => {
      const image = imageBytes(type, data);
      if (image === undefined) return "failed";
      const ext = extensionOf(image.type);
      const options = {
        defaultPath: join(app.getPath("downloads"), imageFileName(name, image.type)),
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
      };
      const chosen =
        window !== undefined && !window.isDestroyed()
          ? await dialog.showSaveDialog(window, options)
          : await dialog.showSaveDialog(options);
      if (chosen.canceled || chosen.filePath === undefined || chosen.filePath === "")
        return "cancelled";
      try {
        await writeFile(chosen.filePath, image.bytes);
        return "saved";
      } catch {
        return "failed";
      }
    },
  };

  // Only our own page may ask main for anything.
  const call = dispatch(manager, methods, () => account.status().open);
  for (const method of API_METHODS) {
    ipcMain.handle(channel(method), (event, ...args: unknown[]) => {
      if (event.senderFrame?.url !== pages.url())
        throw new Error("Refused: not from the app's page");
      return call(method, args);
    });
  }

  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) =>
    callback(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);

  // As the person left it, on a screen that is connected now (window-frame.ts).
  const frame = restoredFrame(
    options.windowFrame?.load(),
    screen.getAllDisplays().map((display) => display.workArea),
    screen.getPrimaryDisplay().workArea,
  );
  window = new BrowserWindow({
    ...frame.bounds,
    // Below this the sidebar and the conversation cannot both be used (DESIGN.md section 9).
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    ...(frame.fullScreen ? { fullscreen: true } : {}),
    // On a Mac the title bar is hidden; the traffic lights sit in the sidebar's corner. The close button is 14 wide,
    // so at x 17 its centre is 24 from the edge: the centre of the sidebar's icon column (sidebar.css), which it lines up with.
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
      // A window that is never shown counts as hidden, and a hidden page's timers and animation frames are held back.
      backgroundThrottling: !hidden,
    },
  });
  window.on("closed", () => browser.destroy());
  // A reload or a crash of the page never runs its cleanup, so main takes the browser off the window itself.
  window.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) browser.reset();
  });
  window.webContents.on("render-process-gone", () => browser.reset());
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
  // A link in the conversation opens in the user's browser (or mail app, for mailto), and never here.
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
  // A page from outside the app that falls over before it said it was drawn is not shown again.
  contents.on("render-process-gone", (_event, details) => {
    pages.broke(details.reason)?.catch((error) => console.warn(`[interface] ${String(error)}`));
  });
  await pages.start();
  // Every location is connected from here, not when the person picks one: what is wrong with one is in its status.
  // Signed out, that waits for the sign-in.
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

  // Blocked tickets and escalated reviews are told with a system notification, also while the Loop page is not open.
  // Not in a test's hidden window: it would read the tracker for nothing.
  // The itsaplan key file an older version kept: Loop holds the key now. Removed, and the person is told once.
  if (options.loop?.oldKeyFile !== undefined && !hidden)
    void retireKeyFile(options.loop.oldKeyFile, () => {
      if (!Notification.isSupported()) return;
      new Notification({ title: translator().t("loop.keyMoved") }).show();
    });
  let stopNotices = () => {};
  if (options.loop && !hidden) {
    const loop = options.loop;
    const poller = noticePoller({
      projects: async () => {
        const answer = await readLoopProjects(loop.socket);
        // Not an empty list: a server that did not answer lists no Project gone, and the poller keeps what it knew.
        if (answer.kind !== "ok") throw new Error("the Loop server did not answer");
        return answer.projects;
      },
      read: (projectKey) => answerNotices(loopOptions(), projectKey, () => {}),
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
        track: (kind) => analytics.track("loop_notice_notified", { kind }),
      }),
    });
    const timer = setInterval(() => void poller.tick(), NOTICE_POLL_MS);
    timer.unref();
    void poller.tick();
    // Not in a hidden window (a test's): nothing there is pushed by the feed; the page's own read (`loopRuns`) still answers.
    const feedTimer = setInterval(() => void loopRuns?.tick().catch(() => {}), LOOP_EVENTS_POLL_MS);
    feedTimer.unref();
    stopNotices = () => {
      clearInterval(timer);
      clearInterval(feedTimer);
    };
  }

  app.on("window-all-closed", () => app.quit());
  // What is waiting to be reported goes out before the app ends, for as long as the sink allows (two seconds).
  let flushed = false;
  app.on("before-quit", (event) => {
    updater.stop();
    interfaceUpdater?.stop();
    stopNotices();
    account.close();
    void manager.close();
    // Also when it was just turned off: its last word may still be waiting.
    if (flushed || !usage.status().available) return;
    flushed = true;
    event.preventDefault();
    void analytics.shutdown().finally(() => app.quit());
  });
  return { window, manager, contents, updater, account };
};
