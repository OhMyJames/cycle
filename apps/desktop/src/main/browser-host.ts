import type { BrowserBounds, BrowserState } from "@cycle/ui/api";
import type { WebContentsView } from "electron";
import type { BrowserView } from "./browser-view.ts";

/**
 * What the page may ask of the built-in browser (CYC-99), and what main does about it: the view is made when it is first
 * shown, laid over the panel's body where the page says it is, and taken off again when the page says it is not shown.
 * The page only ever says where and what to open; the checks of what may open are in browser-view.ts.
 */
export type BrowserHostDeps = {
  /** Makes the view: not before it is first shown, so a person who never opens the browser has none. */
  create: () => BrowserView;
  attach: (view: WebContentsView) => void;
  detach: (view: WebContentsView) => void;
  emit: (state: BrowserState) => void;
  /** The zoom factor of the window's page (1 = 100%). The page measures in CSS pixels; a view is placed in window units. */
  zoom?: () => number;
  /** Fixed words only (docs/analytics.md `browser_used`): never an address. */
  track: (action: "navigate" | "refused" | "back" | "forward") => void;
};

const EMPTY: BrowserState = { url: "", canGoBack: false, canGoForward: false };

const wholeBounds = (bounds: unknown): BrowserBounds | undefined => {
  if (typeof bounds !== "object" || bounds === null) return undefined;
  const { x, y, width, height } = bounds as Record<string, unknown>;
  const numbers = [x, y, width, height];
  if (!numbers.every((n) => typeof n === "number" && Number.isFinite(n))) return undefined;
  return {
    x: Math.round(x as number),
    y: Math.round(y as number),
    width: Math.max(0, Math.round(width as number)),
    height: Math.max(0, Math.round(height as number)),
  };
};

export const createBrowserHost = (deps: BrowserHostDeps) => {
  let browser: BrowserView | undefined;
  let attached = false;

  const made = (): BrowserView => {
    if (browser === undefined) {
      browser = deps.create();
      browser.onState(deps.emit);
    }
    return browser;
  };

  return {
    async load(url: unknown): Promise<boolean> {
      if (typeof url !== "string") return false;
      const done = await made().load(url);
      deps.track(done ? "navigate" : "refused");
      return done;
    },
    back(): void {
      if (browser === undefined || !browser.state().canGoBack) return;
      browser.back();
      deps.track("back");
    },
    forward(): void {
      if (browser === undefined || !browser.state().canGoForward) return;
      browser.forward();
      deps.track("forward");
    },
    /** Bounds: shown there (the view is made now if need be). Null, or anything else that is not bounds: hidden. */
    show(bounds: unknown): void {
      const box = bounds === null ? undefined : wholeBounds(bounds);
      if (box === undefined) {
        if (browser !== undefined && attached) {
          deps.detach(browser.view);
          attached = false;
        }
        return;
      }
      const shown = made();
      if (!attached) {
        deps.attach(shown.view);
        attached = true;
      }
      const zoom = deps.zoom?.() ?? 1;
      const k = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
      shown.view.setBounds({
        x: Math.round(box.x * k),
        y: Math.round(box.y * k),
        width: Math.round(box.width * k),
        height: Math.round(box.height * k),
      });
    },
    /** The window's page went away or reloaded without saying so: the view is no longer shown there. */
    reset(): void {
      if (browser !== undefined && attached) deps.detach(browser.view);
      attached = false;
    },
    state: (): BrowserState => browser?.state() ?? EMPTY,
    destroy(): void {
      if (browser === undefined) return;
      if (attached) deps.detach(browser.view);
      attached = false;
      browser.destroy();
      browser = undefined;
    },
  };
};
