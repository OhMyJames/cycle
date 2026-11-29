import { expect, test } from "bun:test";
import {
  BROWSER_PARTITION,
  type BrowserElectron,
  createBrowserView,
  isAllowedUrl,
} from "../src/main/browser-view.ts";

type Handler = (event: { url: string; preventDefault(): void }) => void;

/** Electron, faked: sessions by partition, and a view whose history is a list. */
const fake = () => {
  type FakeSession = {
    setPermissionRequestHandler(): void;
    setPermissionCheckHandler(fn: () => boolean): void;
    on(name: string, fn: Handler): void;
    off(name: string, fn: Handler): void;
    check?: () => boolean;
  };
  const sessions = new Map<string, FakeSession>();
  const sessionHandlers = new Map<string, Handler>();
  let closed = 0;
  let destroyed = false;
  const handlers = new Map<string, Handler>();
  const history: string[] = [];
  let index = -1;
  let openHandler: (d: { url: string }) => { action: string } = () => ({ action: "allow" });
  const contents = {
    on: (name: string, fn: (...args: never[]) => void) => handlers.set(name, fn as never),
    isDestroyed: () => destroyed,
    removeAllListeners: () => handlers.clear(),
    setWindowOpenHandler: (fn: typeof openHandler) => {
      openHandler = fn;
    },
    getURL: () => history[index] ?? "",
    loadURL: async (url: string) => {
      history.splice(index + 1);
      history.push(url);
      index = history.length - 1;
    },
    close: () => {
      closed += 1;
    },
    navigationHistory: {
      canGoBack: () => index > 0,
      canGoForward: () => index < history.length - 1,
      goBack: () => {
        index -= 1;
      },
      goForward: () => {
        index += 1;
      },
    },
  };
  const electron = {
    session: {
      fromPartition: (name: string) => {
        const made: FakeSession = sessions.get(name) ?? {
          setPermissionRequestHandler() {},
          setPermissionCheckHandler(fn) {
            made.check = fn;
          },
          on: (event, fn) => sessionHandlers.set(event, fn),
          off: (event) => sessionHandlers.delete(event),
        };
        sessions.set(name, made);
        return made;
      },
    },
    WebContentsView: class {
      webContents = contents;
    },
  } as unknown as BrowserElectron;
  return {
    electron,
    sessions,
    sessionHandlers,
    handlers,
    emitEvent: (name: string, event: object) =>
      (handlers.get(name) as ((e: object) => void) | undefined)?.(event),
    closed: () => closed,
    destroy: () => {
      destroyed = true;
    },
    openHandler: (url: string) => openHandler({ url }),
  };
};

const main = { defaultSession: {} };

test("the partition is its own, in memory, and not the main window's session", () => {
  const f = fake();
  createBrowserView(f.electron);
  expect(BROWSER_PARTITION.startsWith("persist:")).toBe(false);
  expect(BROWSER_PARTITION).not.toBe("");
  expect([...f.sessions.keys()]).toEqual([BROWSER_PARTITION]);
  expect(f.sessions.get(BROWSER_PARTITION)).not.toBe(main.defaultSession);
});

test("only http(s) to localhost, 127.0.0.1 and [::1] is allowed", () => {
  for (const url of [
    "http://localhost:3000/",
    "https://localhost",
    "http://127.0.0.1:5173/x?y=1",
    "http://[::1]:8080/",
  ])
    expect(isAllowedUrl(url)).toBe(true);
  for (const url of [
    "https://example.com",
    "http://localhost.evil.com/",
    "http://evil.com@localhost/",
    "http://127.0.0.2/",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "ftp://localhost/",
    "localhost:3000",
    "",
  ])
    expect(isAllowedUrl(url)).toBe(false);
});

test("load refuses a non-local address and loads a local one", async () => {
  const browser = createBrowserView(fake().electron);
  expect(await browser.load("https://example.com")).toBe(false);
  expect(browser.state().url).toBe("");
  expect(await browser.load("http://localhost:3000/")).toBe(true);
  expect(browser.state().url).toBe("http://localhost:3000/");
});

test("back and forward are unavailable without history, then follow it", async () => {
  const browser = createBrowserView(fake().electron);
  expect(browser.state()).toEqual({ url: "", canGoBack: false, canGoForward: false });
  await browser.load("http://localhost:1/");
  expect(browser.state().canGoBack).toBe(false);
  await browser.load("http://localhost:2/");
  expect(browser.state().canGoBack).toBe(true);
  browser.back();
  expect(browser.state()).toEqual({
    url: "http://localhost:1/",
    canGoBack: false,
    canGoForward: true,
  });
  browser.forward();
  expect(browser.state().canGoForward).toBe(false);
});

test("navigations, redirects and new windows to other sites are stopped", async () => {
  const f = fake();
  createBrowserView(f.electron);
  const attempt = (name: string, url: string) => {
    let prevented = false;
    f.handlers.get(name)?.({ url, preventDefault: () => (prevented = true) });
    return prevented;
  };
  for (const name of ["will-navigate", "will-redirect"]) {
    expect(attempt(name, "https://example.com/")).toBe(true);
    expect(attempt(name, "http://localhost:3000/next")).toBe(false);
  }
  expect(f.openHandler("https://example.com/")).toEqual({ action: "deny" });
  expect(f.openHandler("http://localhost:3000/")).toEqual({ action: "deny" });
});

test("frame navigations to other sites are stopped, downloads cancelled, permission checks denied", () => {
  const f = fake();
  createBrowserView(f.electron);
  let prevented = false;
  f.handlers.get("will-frame-navigate")?.({
    url: "https://example.com/",
    preventDefault: () => (prevented = true),
  });
  expect(prevented).toBe(true);
  let cancelled = false;
  f.sessionHandlers.get("will-download")?.({ url: "", preventDefault: () => (cancelled = true) });
  expect(cancelled).toBe(true);
  expect(f.sessions.get(BROWSER_PARTITION)?.check?.()).toBe(false);
});

test("a main frame that fails to load shows as failed until the next navigation", () => {
  const f = fake();
  const browser = createBrowserView(f.electron);
  const fail = f.handlers.get("did-fail-load") as unknown as (...a: unknown[]) => void;
  const start = f.handlers.get("did-start-navigation") as unknown as (...a: unknown[]) => void;
  fail({}, -3, "", "", true);
  fail({}, -102, "", "", false);
  expect(browser.state().failed).toBeUndefined();
  fail({}, -102, "", "http://localhost:1/", true);
  expect(browser.state().failed).toBe(true);
  start({ isMainFrame: true, isSameDocument: false });
  expect(browser.state().failed).toBeUndefined();
});

test("destroy does not close contents that are already gone", () => {
  const f = fake();
  const browser = createBrowserView(f.electron);
  f.destroy();
  browser.destroy();
  expect(f.closed()).toBe(0);
});

test("a refused main-frame link or redirect shows as blocked until the next navigation; a frame's does not", () => {
  const f = fake();
  const browser = createBrowserView(f.electron);
  const states: unknown[] = [];
  browser.onState((s) => states.push(s));
  f.emitEvent("will-frame-navigate", {
    url: "https://example.com/",
    isMainFrame: false,
    preventDefault() {},
  });
  expect(browser.state().blocked).toBeUndefined();
  f.emitEvent("will-redirect", {
    url: "https://example.com/",
    isMainFrame: true,
    preventDefault() {},
  });
  expect(browser.state().blocked).toBe(true);
  expect(states).toHaveLength(1);
  f.emitEvent("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  expect(browser.state().blocked).toBeUndefined();
});

test("after destroy, late events and calls do nothing and the download listener is gone", async () => {
  const f = fake();
  const browser = createBrowserView(f.electron);
  const states: unknown[] = [];
  browser.onState((s) => states.push(s));
  browser.destroy();
  expect(f.sessionHandlers.has("will-download")).toBe(false);
  f.destroy();
  expect(() => browser.state()).not.toThrow();
  expect(await browser.load("http://localhost:3000/")).toBe(false);
  expect(states).toEqual([]);
});
