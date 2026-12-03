import type { Storage } from "./code-theme.ts";
import { listenerSet } from "./listeners.ts";

export const PINS_KEY = "cycle-pinned-sessions";

export const createPinStore = (storage: Storage | undefined) => {
  const listeners = listenerSet();
  let pinned: ReadonlySet<string> = new Set();
  try {
    const saved: unknown = JSON.parse(storage?.getItem(PINS_KEY) ?? "[]");
    if (Array.isArray(saved)) pinned = new Set(saved.filter((key) => typeof key === "string"));
  } catch {}
  const save = (next: ReadonlySet<string>): void => {
    pinned = next;
    try {
      storage?.setItem(PINS_KEY, JSON.stringify([...next]));
    } catch {}
    listeners.emit();
  };
  return {
    all: (): ReadonlySet<string> => pinned,
    set: (key: string, pin: boolean): void => {
      if (pinned.has(key) === pin) return;
      const next = new Set(pinned);
      if (pin) next.add(key);
      else next.delete(key);
      save(next);
    },
    subscribe: listeners.subscribe,
  };
};

export const pins = createPinStore(typeof localStorage === "undefined" ? undefined : localStorage);
