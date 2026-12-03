import { browserStorage, type DraftStorage } from "./draft.ts";
import { listenerSet } from "./listeners.ts";

export const PANEL_TABS = ["overview", "files", "diff", "browser"] as const;
export type PanelTabKind = (typeof PANEL_TABS)[number];

export type PanelTabId = PanelTabKind | `terminal:${string}`;

export type SidePanelState = {
  readonly open: boolean;
  readonly tabs: readonly PanelTabKind[];
  readonly active: PanelTabId;
};

export const CLOSED: SidePanelState = {
  open: false,
  tabs: ["overview", "files", "diff"],
  active: "overview",
};

export const REMEMBERED = 200;

const KEY = "cycle:side-panel";

export const isTab = (value: unknown): value is PanelTabKind =>
  typeof value === "string" && (PANEL_TABS as readonly string[]).includes(value);

const isTerminalTab = (value: unknown): value is `terminal:${string}` =>
  typeof value === "string" && /^terminal:.{1,200}$/.test(value);

const shownOf = (tabs: readonly PanelTabKind[], active: unknown): PanelTabId =>
  (isTab(active) && tabs.includes(active)) || isTerminalTab(active)
    ? active
    : (tabs[0] ?? "overview");

const parse = (value: unknown): SidePanelState | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as { open?: unknown; tabs?: unknown; active?: unknown };
  if (!Array.isArray(v.tabs)) return undefined;
  const tabs = [...new Set(v.tabs.filter(isTab))];
  return { open: v.open === true, tabs, active: shownOf(tabs, v.active) };
};

export class SidePanelStore {
  readonly #storage: DraftStorage | undefined;
  #states: Map<string, SidePanelState> | undefined;
  readonly #listeners = listenerSet();

  constructor(storage: DraftStorage | undefined = browserStorage()) {
    this.#storage = storage;
  }

  subscribe = this.#listeners.subscribe;

  #all(): Map<string, SidePanelState> {
    if (this.#states !== undefined) return this.#states;
    const states = new Map<string, SidePanelState>();
    try {
      const raw = this.#storage?.getItem(KEY);
      const saved: unknown = raw == null ? [] : JSON.parse(raw);
      if (Array.isArray(saved)) {
        for (const entry of saved) {
          if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
          const state = parse(entry[1]);
          if (state !== undefined) states.set(entry[0], state);
        }
      }
    } catch {}
    this.#states = states;
    return states;
  }

  #save(): void {
    try {
      const states = this.#all();
      if (states.size === 0) this.#storage?.removeItem(KEY);
      else this.#storage?.setItem(KEY, JSON.stringify([...states]));
    } catch {}
  }

  #changed(): void {
    this.#listeners.emit();
  }

  get(key: string): SidePanelState {
    return this.#all().get(key) ?? CLOSED;
  }

  #put(key: string, state: SidePanelState): void {
    const states = this.#all();
    states.delete(key);
    states.set(key, state);
    for (const old of states.keys()) {
      if (states.size <= REMEMBERED) break;
      states.delete(old);
    }
    this.#save();
    this.#changed();
  }

  setOpen(key: string, open: boolean): void {
    const old = this.get(key);
    if (old.open === open) return;
    this.#put(key, { ...old, open });
  }

  show(key: string, tab: PanelTabId): void {
    const old = this.get(key);
    if (old.open && old.active === tab) return;
    const tabs = !isTab(tab) || old.tabs.includes(tab) ? old.tabs : [...old.tabs, tab];
    this.#put(key, { open: true, tabs, active: tab });
  }

  close(key: string, tab: PanelTabKind, next?: PanelTabId): void {
    const old = this.get(key);
    if (!old.tabs.includes(tab)) return;
    const tabs = old.tabs.filter((x) => x !== tab);
    const active = shownOf(tabs, old.active === tab ? next : old.active);
    this.#put(key, { open: old.open, tabs, active });
  }

  restore(key: string): void {
    const old = this.get(key);
    if (old.tabs.length > 0) return;
    this.#put(key, { ...old, tabs: CLOSED.tabs });
  }

  forget(key: string): void {
    const states = this.#all();
    if (!states.delete(key)) return;
    this.#save();
    this.#changed();
  }

  forgetLocation(locationId: string): void {
    const states = this.#all();
    const prefix = `${locationId}:`;
    let gone = false;
    for (const key of [...states.keys()]) {
      if (key.startsWith(prefix)) gone = states.delete(key) || gone;
    }
    if (!gone) return;
    this.#save();
    this.#changed();
  }
}
