// The app without Electron: its built page in headless Chromium (through Playwright), and behind the page the real
// ConnectionManager, which starts the real daemon through `proxy` the way the desktop app does. The page's bridge
// (window.cycle) is the preload's, made in the page by an init script, and each call is handed to the manager here, as
// main.ts hands an IPC call to it. Nothing opens a window, so nothing takes the person's focus.
//
// What only Electron can show (the preload, the page's lockdown, the packaged app finding its own daemon) is the packaged
// test's (test/integration/packaged.integration.ts).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { commandChannel } from "@cycle/client";
import { type MockIdp, startMockIdp } from "@cycle/oidc/mock-idp";
import type { AnalyticsStatus, UpdateState } from "@cycle/ui";
import { API_METHODS, type AppEvent } from "@cycle/ui/api";
import { type Browser, chromium, type Page } from "playwright";
import { serveDir } from "../../../../scripts/serve-dir.ts";
import { Account } from "../../src/main/account.ts";
import { fileAccountStore } from "../../src/main/account-store.ts";
import { dispatch, type Handlers } from "../../src/main/dispatch.ts";
import { ConnectionManager } from "../../src/main/manager.ts";
import { memoryPreferencesStore, startPreferences } from "../../src/main/preferences.ts";
import { fileSettings } from "../../src/main/settings.ts";

const appDir = new URL("../..", import.meta.url).pathname;
export const rendererDir = join(appDir, "dist", "renderer");
/** The page has been built (`bun run build` in apps/desktop). */
export const built = existsSync(join(rendererDir, "index.html"));

/** Reads until it says what is wanted, for at most `ms`; then fails with the last thing it read. */
export const until = async <T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 10_000) => {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (ok(value)) return;
    if (Date.now() - started > ms)
      throw new Error(`waited ${ms} ms; last read: ${String(value).slice(0, 300)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

export type WebAppOptions = {
  /** A directory of the test's own: settings, and the browser's profile. */
  root: string;
  /** What the daemon is run as: `["bun", "<main.ts>"]` from source, or the built executable. */
  daemon: string[];
  /** The daemon's data directory and socket. */
  data: string;
  socket: string;
  /** The whole environment of `proxy`, and so of the daemon: nothing of this machine's is passed on. */
  env: Record<string, string>;
  /** What the folder picker answers. */
  folder?: string;
  /** Start signed out, at the sign-in page. Default: signed in (to a stand-in provider of the test's own). */
  signedOut?: boolean;
  /** Methods the bridge does not have, as on an older app of the same contract major (renderer/bridge.ts). */
  withoutMethods?: readonly string[];
};

export type WebApp = {
  page: Page;
  manager: ConnectionManager;
  /** What the page put on the clipboard through the app (`copyText`). */
  copied: string[];
  /** The errors the page did not catch, from its first script on. */
  pageErrors: string[];
  /** The login, and the stand-in provider it signs in with: its browser is `idp.browse`, which nothing else opens. */
  account: Account;
  idp: MockIdp;
  close: () => Promise<void>;
};

/** What main.ts answers itself, for a run that is not an installed app. */
const DISABLED: UpdateState = {
  current: "0.0.0",
  kind: "disabled",
  reason: "Updates are for the installed app.",
};
const NO_ANALYTICS: AnalyticsStatus = { available: false, enabled: false, noticed: true };

/** In the page, before its own script: the bridge the preload gives it, with the same methods and nothing else. */
const bridgeScript = (methods: readonly string[]) => `(() => {
  const listeners = new Set();
  const bridge = {};
  for (const method of ${JSON.stringify(methods)}) bridge[method] = (...args) => window.__cycleCall(method, args);
  bridge.onEvent = (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  Object.defineProperty(window, "__cycleEmit", { value: (event) => { for (const l of listeners) l(event); } });
  Object.defineProperty(window, "cycle", { value: Object.freeze(bridge) });
})();`;

export const startWebApp = async (options: WebAppOptions): Promise<WebApp> => {
  // The built page, from this machine's loopback only.
  const server = serveDir(rendererDir);

  let page: Page | undefined;
  const emit = (event: AppEvent) => {
    // As main.ts sends to a window that is gone: nothing, and no error.
    void page
      ?.evaluate(
        (e) => (window as unknown as { __cycleEmit?: (e: unknown) => void }).__cycleEmit?.(e),
        event,
      )
      .catch(() => {});
  };
  // The login, against a stand-in provider on this machine; signed in already unless the test says otherwise.
  const idp = await startMockIdp();
  const accountStore = fileAccountStore(join(options.root, "account.json"));
  if (options.signedOut !== true)
    await accountStore.save({
      issuer: idp.issuer,
      clientId: idp.clientId,
      sub: idp.controls.user.sub,
      name: idp.controls.user.name ?? "",
      email: idp.controls.user.email ?? "",
      renewedAt: Date.now(),
      refreshToken: idp.issueRefreshToken(),
    });
  let connectWhenOpen = false;
  let accountOpen = false;
  const account = new Account({
    client: { issuer: idp.issuer, clientId: idp.clientId },
    store: accountStore,
    open: async (url) => {
      void idp.browse(url).catch(() => undefined);
    },
    onChange: (status) => {
      emit({ type: "account", account: status });
      if (status.open && !accountOpen && connectWhenOpen) void manager.connectAll();
      accountOpen = status.open;
    },
  });
  accountOpen = (await account.start()).open;
  const manager = new ConnectionManager({
    settings: fileSettings(join(options.root, "settings.json")),
    channelFor: (location) => async () => {
      if (location.kind !== "local") throw new Error("only this computer, in a web test");
      return commandChannel({
        command: [
          ...options.daemon,
          "proxy",
          "--data-dir",
          options.data,
          "--socket",
          options.socket,
        ],
        env: options.env,
      });
    },
    emit,
    chooseDirectory: async () => options.folder,
  });
  await manager.init();

  const copied: string[] = [];
  // The look and the language, kept for this run. What main does with a theme (nativeTheme) the browser is told to
  // do in its place: the page's own media query then says light or dark, as it does in the app's window.
  const preferences = await startPreferences({
    store: memoryPreferencesStore(),
    systemLanguage: () => "en-US",
    applyTheme: (theme) => {
      void page?.emulateMedia({ colorScheme: theme === "system" ? null : theme }).catch(() => {});
    },
  });
  const own: Handlers = {
    preferences: () => preferences.state(),
    setPreferences: (change) => preferences.set(change),
    updateState: () => DISABLED,
    checkForUpdate: () => DISABLED,
    installUpdate: () => undefined,
    interfaceState: () => ({ bundled: 0, running: 0 }),
    interfaceBooted: () => undefined,
    applyInterfaceUpdate: () => undefined,
    track: () => undefined,
    analytics: () => NO_ANALYTICS,
    setAnalytics: () => NO_ANALYTICS,
    loopProjects: () => ({ kind: "disconnected" }),
    workspaceRepo: () => null,
    loopRuns: () => ({ kind: "disconnected" }),
    loopBoard: () => ({ kind: "no_server" }),
    loopTimeline: () => ({ kind: "no_server" }),
    loopStats: () => ({ kind: "no_server" }),
    loopTicket: () => ({ kind: "no_server" }),
    loopRun: () => ({ kind: "none" }),
    loopCancelRun: () => ({ kind: "failed", reason: "no_server" }),
    loopDismissBlockedRun: () => ({ kind: "failed", reason: "no_server" }),
    loopRetryIntents: () => ({ kind: "failed", reason: "no_server" }),
    loopAct: () => ({ kind: "failed", reason: "no_server" }),
    loopGraphAct: () => ({ kind: "failed", reason: "no_server" }),
    loopChat: () => ({ kind: "failed", reason: "no_server" }),
    loopProjectChat: () => ({ kind: "failed", reason: "no_server" }),
    loopActMany: () => ({ kind: "failed", reason: "no_server" }),
    loopCreateTicket: () => ({ kind: "failed", reason: "no_server" }),
    loopUpdateTicket: () => ({ kind: "failed", reason: "no_server" }),
    loopTicketDocuments: () => ({ kind: "failed", reason: "no_server" }),
    loopAttachTicketDocument: () => ({ kind: "failed", reason: "no_server" }),
    loopDetachTicketDocument: () => ({ kind: "failed", reason: "no_server" }),
    loopDocumentTickets: () => ({ kind: "failed", reason: "no_server" }),
    loopCreateTicketDocument: () => ({ kind: "failed", reason: "no_server" }),
    loopSaveTicketSteps: () => ({ kind: "failed", reason: "no_server" }),
    loopSetTicketAgent: () => ({ kind: "failed", reason: "no_server" }),
    loopOperatorActions: () => ({ kind: "no_server" }),
    loopUndoOperatorAction: () => ({ kind: "failed", reason: "no_server" }),
    loopNotices: () => ({ kind: "no_server" }),
    loopDismissNotices: () => ({ kind: "failed", reason: "no_server" }),
    loopSession: () => ({ kind: "failed", reason: "no_server" }),
    loopAnswerPermission: () => ({ kind: "failed", reason: "no_server" }),
    account: () => account.status(),
    signIn: () => account.signIn(),
    cancelSignIn: () => account.cancelSignIn(),
    signOut: () => account.signOut(),
    syncGateway: () => undefined,
    teamModelsStatus: () => ({
      state: "disconnected" as const,
      sub: null,
      tokenId: null,
      label: null,
      reason: null,
      syncedAt: null,
      models: [],
    }),
    refreshTeamModels: () => ({
      state: "disconnected" as const,
      sub: null,
      tokenId: null,
      label: null,
      reason: null,
      syncedAt: null,
      models: [],
    }),
    reconnectTeamModels: () => ({
      state: "disconnected" as const,
      sub: null,
      tokenId: null,
      label: null,
      reason: null,
      syncedAt: null,
      models: [],
    }),
    copyText: (text) => {
      if (typeof text !== "string") return false;
      copied.push(text);
      return true;
    },
    // No built-in browser in a browser run: nothing opens, and it is never shown.
    browserLoad: () => false,
    browserBack: () => undefined,
    browserForward: () => undefined,
    browserShow: () => undefined,
    browserState: () => ({ url: "", canGoBack: false, canGoForward: false }),
    // No clipboard or save dialog in a browser run: a picture is neither copied nor saved.
    copyImage: () => false,
    saveImage: () => "cancelled",
  };

  let browser: Browser | undefined;
  const pageErrors: string[] = [];
  try {
    browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    page = await context.newPage();
    // As main.ts routes an IPC call, through the same dispatch.
    const call = dispatch(manager, own, () => account.status().open);
    await page.exposeBinding("__cycleCall", (_source, method: string, args: unknown[]) =>
      call(method, args),
    );
    page.on("pageerror", (error) => pageErrors.push(String(error)));
    const without = new Set(options.withoutMethods ?? []);
    await page.addInitScript({
      content: bridgeScript(API_METHODS.filter((method) => !without.has(method))),
    });
    await page.goto(`http://127.0.0.1:${server.port}/`);
    // Every location is connected from here, as main.ts does once the page is loaded (once signed in).
    connectWhenOpen = true;
    if (account.status().open) void manager.connectAll();
  } catch (error) {
    await browser?.close();
    server.stop(true);
    await manager.close();
    account.close();
    await idp.close();
    throw error;
  }

  const opened = browser;
  return {
    page,
    manager,
    copied,
    pageErrors,
    account,
    idp,
    close: async () => {
      await opened.close();
      server.stop(true);
      await manager.close();
      account.close();
      await idp.close();
    },
  };
};
