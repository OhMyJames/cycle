import type { Session, WebContents, WebContentsView } from "electron";

export const BROWSER_PARTITION = "cycle-built-in-browser";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export const isAllowedUrl = (raw: string): boolean => {
  try {
    const u = new URL(raw);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      !u.username &&
      !u.password &&
      LOCAL_HOSTS.has(u.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
};

export type BrowserState = {
  url: string;
  canGoBack: boolean;
  canGoForward: boolean;
  failed?: true;
  blocked?: true;
};
export type BrowserElectron = {
  WebContentsView: new (o: {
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
  view: WebContentsView;
  load(url: string): Promise<boolean>;
  back(): void;
  forward(): void;
  state(): BrowserState;
  onState(listener: (state: BrowserState) => void): void;
  destroy(): void;
};

export const createBrowserView = (electron: BrowserElectron): BrowserView => {
  const s = electron.session.fromPartition(BROWSER_PARTITION);
  s.setPermissionRequestHandler((_c, _p, done) => done(false));
  s.setPermissionCheckHandler(() => false);
  const refuseDownload = (ev: { preventDefault(): void }) => ev.preventDefault();
  s.on("will-download", refuseDownload);
  const view = new electron.WebContentsView({
    webPreferences: { session: s, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const c: WebContents = view.webContents;
  const listeners: Array<(st: BrowserState) => void> = [];
  let [failed, blocked, gone] = [false, false, false];
  const dead = () => gone || c.isDestroyed();
  const state = (): BrowserState =>
    dead()
      ? { url: "", canGoBack: false, canGoForward: false }
      : {
          url: c.getURL(),
          canGoBack: c.navigationHistory.canGoBack(),
          canGoForward: c.navigationHistory.canGoForward(),
          ...(failed ? { failed: true as const } : {}),
          ...(blocked ? { blocked: true as const } : {}),
        };
  const emit = () => {
    if (!dead()) for (const fn of listeners) fn(state());
  };
  const refuse = (ev: { preventDefault(): void; isMainFrame?: boolean; url: string }) => {
    if (isAllowedUrl(ev.url)) return;
    ev.preventDefault();
    if (ev.isMainFrame === true) {
      blocked = true;
      emit();
    }
  };
  c.on("will-navigate", refuse);
  c.on("will-redirect", refuse);
  c.on("will-frame-navigate", refuse);
  c.setWindowOpenHandler(({ url }) => {
    if (isAllowedUrl(url)) void c.loadURL(url).catch(() => {});
    return { action: "deny" };
  });
  c.on("did-start-navigation", (d) => {
    if (d.isMainFrame && !d.isSameDocument) [failed, blocked] = [false, false];
  });
  c.on("did-fail-load", (_e, code, _d, _u, main) => {
    if (main && code !== -3) {
      failed = true;
      emit();
    }
  });
  c.on("did-navigate", emit);
  c.on("did-navigate-in-page", emit);
  c.on("did-stop-loading", emit);

  return {
    view,
    async load(url) {
      if (!isAllowedUrl(url) || dead()) return false;
      await c.loadURL(url).catch(() => {});
      emit();
      return true;
    },
    back: () => void (!dead() && c.navigationHistory.canGoBack() && c.navigationHistory.goBack()),
    forward: () =>
      void (!dead() && c.navigationHistory.canGoForward() && c.navigationHistory.goForward()),
    state,
    onState: (fn) => void listeners.push(fn),
    destroy() {
      gone = true;
      listeners.length = 0;
      s.off("will-download", refuseDownload);
      if (!c.isDestroyed()) {
        c.removeAllListeners();
        c.close();
      }
    },
  };
};
