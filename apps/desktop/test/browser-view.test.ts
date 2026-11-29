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
  const sessions = new Map<string, { setPermissionRequestHandler(): void }>();
  const handlers = new Map<string, Handler>();
  const history: string[] = [];
  let index = -1;
  let openHandler: (d: { url: string }) => { action: string } = () => ({ action: "allow" });
  const contents = {
    on: (name: string, fn: Handler) => handlers.set(name, fn),
    setWindowOpenHandler: (fn: typeof openHandler) => {
      openHandler = fn;
    },
    getURL: () => history[index] ?? "",
    loadURL: async (url: string) => {
      history.splice(index + 1);
      history.push(url);
      index = history.length - 1;
    },
    close: () => {},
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
        const made = sessions.get(name) ?? { setPermissionRequestHandler() {} };
        sessions.set(name, made);
        return made;
      },
    },
    WebContentsView: class {
      webContents = contents;
    },
  } as unknown as BrowserElectron;
  return { electron, sessions, handlers, openHandler: (url: string) => openHandler({ url }) };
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
