import type { BrowserBounds, BrowserState } from "@cycle/ui/api";
import type { WebContentsView } from "electron";
import type { BrowserView } from "./browser-view.ts";

export type BrowserHostDeps = {
  create: () => BrowserView;
  attach: (view: WebContentsView) => void;
  detach: (view: WebContentsView) => void;
  emit: (state: BrowserState) => void;
  zoom?: () => number;
  track: (action: "navigate" | "refused" | "back" | "forward") => void;
};

const EMPTY: BrowserState = { url: "", canGoBack: false, canGoForward: false };

const wholeBounds = (b: unknown): BrowserBounds | undefined => {
  if (typeof b !== "object" || b === null) return undefined;
  const { x, y, width, height } = b as Record<string, unknown>;
  if (![x, y, width, height].every((n) => typeof n === "number" && Number.isFinite(n)))
    return undefined;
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
    if (!browser) {
      browser = deps.create();
      browser.onState(deps.emit);
    }
    return browser;
  };
  const reset = (): void => {
    if (browser && attached) deps.detach(browser.view);
    attached = false;
  };
  return {
    async load(url: unknown): Promise<boolean> {
      if (typeof url !== "string") return false;
      const done = await made().load(url);
      deps.track(done ? "navigate" : "refused");
      return done;
    },
    back(): void {
      if (!browser?.state().canGoBack) return;
      browser.back();
      deps.track("back");
    },
    forward(): void {
      if (!browser?.state().canGoForward) return;
      browser.forward();
      deps.track("forward");
    },
    show(bounds: unknown): void {
      const box = bounds === null ? undefined : wholeBounds(bounds);
      if (!box) {
        reset();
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
    reset,
    state: (): BrowserState => browser?.state() ?? EMPTY,
    destroy(): void {
      if (!browser) return;
      reset();
      browser.destroy();
      browser = undefined;
    },
  };
};
