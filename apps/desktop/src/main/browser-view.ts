import type { Session, WebContents, WebContentsView } from "electron";

/**
 * The built-in browser (CYC-99): one WebContentsView on a session of its own, for previewing a development server on
 * this computer. Why it is built this way: .agents/notes/2026-11-28-built-in-browser-is-an-isolated-localhost-view.md.
 */

/**
 * What is and is not filtered: top-level navigations, redirects, frame navigations, new windows, downloads and
 * permissions. Subresources a localhost page loads (scripts, images, fetches to other sites) are NOT filtered, so the
 * promise is "only localhost can be opened here", not "the page can reach nothing else".
 */

/**
 * The partition name has no `persist:` prefix, so Electron keeps it in memory only: cookies, storage and cache are
 * never written to disk and are gone when the app quits. It is also never the default session the main window uses.
 */
export const BROWSER_PARTITION = "cycle-built-in-browser";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Whether the built-in browser may open this address: http(s) to localhost, 127.0.0.1 or [::1], and nothing else. */
export const isAllowedUrl = (raw: string): boolean => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  return LOCAL_HOSTS.has(url.hostname.toLowerCase());
};

export type BrowserState = {
  url: string;
  canGoBack: boolean;
  canGoForward: boolean;
  /** The page in the main frame failed to load (a development server that is not running); absent otherwise. */
  failed?: true;
  /** A main-frame navigation (a link, a redirect) to an address that may not be opened was stopped; absent otherwise. */
  blocked?: true;
};

/** The part of Electron this module uses, so a test can hand in a fake. */
export type BrowserElectron = {
  WebContentsView: new (options: {
    webPreferences: {
      session: Session;
      sandbox: boolean;
      contextIsolation: boolean;
      nodeIntegration: boolean;
    };
  }) => WebContentsView;
  session: { fromPartition(partition: string): Session };
};

export type BrowserView = {
  /** The view to attach to the window. */
  view: WebContentsView;
  /** Loads the address; resolves false, loading nothing, when the address is not allowed. */
  load(url: string): Promise<boolean>;
  back(): void;
  forward(): void;
  state(): BrowserState;
  /** Called after every change of `state()`. */
  onState(listener: (state: BrowserState) => void): void;
  destroy(): void;
};

export const createBrowserView = (electron: BrowserElectron): BrowserView => {
  const browserSession = electron.session.fromPartition(BROWSER_PARTITION);
  // Anything the page asks of the computer (camera, notifications, ...) is refused.
  browserSession.setPermissionRequestHandler((_contents, _permission, done) => done(false));
  browserSession.setPermissionCheckHandler(() => false);
  // Nothing is saved to the computer from here. Removed again in destroy(), so a view made anew does not stack them.
  const refuseDownload = (event: { preventDefault(): void }) => event.preventDefault();
  browserSession.on("will-download", refuseDownload);
  const view = new electron.WebContentsView({
    webPreferences: {
      session: browserSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const contents: WebContents = view.webContents;
  const listeners: Array<(state: BrowserState) => void> = [];

  let failed = false;
  let blocked = false;
  let gone = false;
  const state = (): BrowserState => {
    if (gone || contents.isDestroyed()) return { url: "", canGoBack: false, canGoForward: false };
    return {
      url: contents.getURL(),
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      ...(failed ? { failed: true as const } : {}),
      ...(blocked ? { blocked: true as const } : {}),
    };
  };
  const emit = () => {
    if (gone || contents.isDestroyed()) return;
    for (const listener of listeners) listener(state());
  };

  const refuse = (event: { preventDefault(): void; isMainFrame?: boolean }, url: string) => {
    if (isAllowedUrl(url)) return;
    event.preventDefault();
    // A refused main-frame link or redirect would otherwise vanish without a word (it fails with -3, which is ignored).
    if (event.isMainFrame === true) {
      blocked = true;
      emit();
    }
  };
  contents.on("will-navigate", (event) => refuse(event, event.url));
  contents.on("will-redirect", (event) => refuse(event, event.url));
  // Frames inside the page too (an iframe to another site).
  contents.on("will-frame-navigate", (event) => refuse(event, event.url));
  // No second window: an allowed address opens in this view, anything else is dropped.
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedUrl(url)) void contents.loadURL(url).catch(() => {});
    return { action: "deny" };
  });
  contents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      failed = false;
      blocked = false;
    }
  });
  contents.on("did-fail-load", (_event, errorCode, _description, _url, isMainFrame) => {
    // -3 is a load cut short by another navigation, not a failure.
    if (!isMainFrame || errorCode === -3) return;
    failed = true;
    emit();
  });
  contents.on("did-navigate", emit);
  contents.on("did-navigate-in-page", emit);
  contents.on("did-stop-loading", emit);

  return {
    view,
    async load(url) {
      if (!isAllowedUrl(url) || gone || contents.isDestroyed()) return false;
      try {
        await contents.loadURL(url);
      } catch {
        // A page that fails to load (server not running) is not a refusal; the state shows where we are.
      }
      emit();
      return true;
    },
    back() {
      if (gone || contents.isDestroyed()) return;
      if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    },
    forward() {
      if (gone || contents.isDestroyed()) return;
      if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    },
    state,
    onState: (listener) => {
      listeners.push(listener);
    },
    destroy() {
      gone = true;
      listeners.length = 0;
      browserSession.off("will-download", refuseDownload);
      if (!contents.isDestroyed()) {
        contents.removeAllListeners();
        contents.close();
      }
    },
  };
};
