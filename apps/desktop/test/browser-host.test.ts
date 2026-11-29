import { expect, test } from "bun:test";
import { EVENTS } from "@cycle/analytics/events";
import { createBrowserHost } from "../src/main/browser-host.ts";
import type { BrowserView } from "../src/main/browser-view.ts";

const setup = (zoom = 1) => {
  const log: string[] = [];
  const tracked: Array<{ action: string }> = [];
  const bounds: unknown[] = [];
  let canGoBack = false;
  const view = {
    setBounds: (b: unknown) => bounds.push(b),
  };
  let created = 0;
  const browser: BrowserView = {
    view: view as never,
    load: async (url) => url.startsWith("http://localhost"),
    back: () => log.push("back"),
    forward: () => log.push("forward"),
    state: () => ({ url: "", canGoBack, canGoForward: false }),
    onState: () => {},
    destroy: () => log.push("destroy"),
  };
  const host = createBrowserHost({
    create: () => {
      created += 1;
      return browser;
    },
    attach: () => log.push("attach"),
    detach: () => log.push("detach"),
    emit: () => {},
    zoom: () => zoom,
    track: (action) => tracked.push({ action }),
  });
  return {
    host,
    log,
    tracked,
    bounds,
    created: () => created,
    allowBack: () => {
      canGoBack = true;
    },
  };
};

test("nothing is made until the page shows the browser; then it is attached once, at the bounds, rounded", () => {
  const t = setup();
  t.host.show(null);
  expect(t.created()).toBe(0);
  t.host.show({ x: 10.4, y: 80.6, width: 300.2, height: 400 });
  t.host.show({ x: 10, y: 80, width: 320, height: 400 });
  expect(t.log).toEqual(["attach"]);
  expect(t.bounds).toEqual([
    { x: 10, y: 81, width: 300, height: 400 },
    { x: 10, y: 80, width: 320, height: 400 },
  ]);
});

test("null or nonsense bounds hide the view", () => {
  const t = setup();
  t.host.show({ x: 0, y: 0, width: 1, height: 1 });
  t.host.show({ x: "0", y: 0, width: 1, height: 1 });
  t.host.show(null);
  expect(t.log).toEqual(["attach", "detach"]);
});

test("an address is opened or refused, and only a fixed word is tracked, never the address", async () => {
  const t = setup();
  expect(await t.host.load("http://localhost:3000/secret?token=abc")).toBe(true);
  expect(await t.host.load("https://example.com/secret")).toBe(false);
  expect(await t.host.load(42)).toBe(false);
  expect(t.tracked).toEqual([{ action: "navigate" }, { action: "refused" }]);
  expect(JSON.stringify(t.tracked)).not.toContain("secret");
});

test("back and forward are followed only where the history allows, and then tracked", () => {
  const t = setup();
  t.host.back();
  expect(t.log).toEqual([]);
  t.host.show({ x: 0, y: 0, width: 1, height: 1 });
  t.host.back();
  expect(t.log).toEqual(["attach"]);
  t.allowBack();
  t.host.back();
  expect(t.log).toEqual(["attach", "back"]);
  expect(t.tracked).toEqual([{ action: "back" }]);
});

test("the event takes the fixed words and refuses anything else, an address included", () => {
  const schema = EVENTS.browser_used;
  for (const action of ["navigate", "refused", "back", "forward"])
    expect(schema.safeParse({ action }).success).toBe(true);
  expect(schema.safeParse({ action: "http://localhost:3000" }).success).toBe(false);
  expect(schema.safeParse({ action: "navigate", url: "http://localhost:3000" }).success).toBe(
    false,
  );
});

test("destroying lets go of the view", () => {
  const t = setup();
  t.host.show({ x: 0, y: 0, width: 1, height: 1 });
  t.host.destroy();
  expect(t.log).toEqual(["attach", "detach", "destroy"]);
});

test("reset takes the view off, so a later show attaches it again", () => {
  const t = setup();
  t.host.show({ x: 0, y: 0, width: 10, height: 10 });
  t.host.reset();
  t.host.show({ x: 0, y: 0, width: 10, height: 10 });
  expect(t.log).toEqual(["attach", "detach", "attach"]);
});

test("bounds in CSS pixels are scaled by the window's zoom factor into window units", () => {
  const t = setup(1.5);
  t.host.show({ x: 10, y: 20, width: 200, height: 100 });
  expect(t.bounds).toEqual([{ x: 15, y: 30, width: 300, height: 150 }]);
});
