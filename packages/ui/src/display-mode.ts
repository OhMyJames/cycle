import type { Storage } from "./code-theme.ts";
import { listenerSet } from "./listeners.ts";

export type DisplayMode = "normal" | "detailed";

export const DISPLAY_MODES: readonly DisplayMode[] = ["normal", "detailed"];
export const DEFAULT_DISPLAY_MODE: DisplayMode = "normal";
export const DISPLAY_MODE_KEY = "cycle-display-mode";

export const isDisplayMode = (value: unknown): value is DisplayMode =>
  DISPLAY_MODES.includes(value as DisplayMode);

export const createDisplayModeStore = (storage: Storage | undefined) => {
  const listeners = listenerSet();
  let chosen: Record<string, DisplayMode> = {};
  try {
    const saved: unknown = JSON.parse(storage?.getItem(DISPLAY_MODE_KEY) ?? "{}");
    if (typeof saved === "object" && saved !== null)
      for (const [key, mode] of Object.entries(saved)) if (isDisplayMode(mode)) chosen[key] = mode;
  } catch {}
  return {
    get: (session: string): DisplayMode => chosen[session] ?? DEFAULT_DISPLAY_MODE,
    set: (session: string, mode: DisplayMode): void => {
      if ((chosen[session] ?? DEFAULT_DISPLAY_MODE) === mode) return;
      const { [session]: _old, ...rest } = chosen;
      chosen = mode === DEFAULT_DISPLAY_MODE ? rest : { ...rest, [session]: mode };
      try {
        storage?.setItem(DISPLAY_MODE_KEY, JSON.stringify(chosen));
      } catch {}
      listeners.emit();
    },
    subscribe: listeners.subscribe,
  };
};

export const displayMode = createDisplayModeStore(
  typeof localStorage === "undefined" ? undefined : localStorage,
);
