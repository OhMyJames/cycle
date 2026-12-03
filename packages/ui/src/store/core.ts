import type { EventProps, UiEventName } from "@cycle/analytics/events";
import type { CycleBridge, TrackProps } from "../api.ts";
import { DraftStore } from "../draft.ts";
import { FilesViews } from "../files-view.ts";
import { listenerSet } from "../listeners.ts";
import { SidePanelStore } from "../side-panel.ts";
import { type AppState, initialState } from "./state.ts";

export type StateChange = Partial<AppState> | ((state: AppState) => Partial<AppState>);

export type StoreKit = {
  readonly bridge: CycleBridge;
  readonly state: () => AppState;
  readonly set: (change: StateChange) => void;
  readonly batch: <T>(run: () => T) => T;
  readonly attempt: <T>(action: () => Promise<T>) => Promise<T | undefined>;
  readonly track: <N extends UiEventName>(name: N, props: EventProps<N>) => void;
  readonly drafts: DraftStore;
  readonly sidePanels: SidePanelStore;
  readonly filesViews: FilesViews;
  readonly maxViews: number;
};

export const DEFAULT_MAX_VIEWS = 20;
export type StoreOptions = { maxViews?: number };

export const messageOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']*': (Error: )?/,
    "",
  );

export const answered = <T>(
  answer: Promise<T>,
): Promise<T | { problem: "failed"; message: string }> =>
  answer.catch((error: unknown) => ({ problem: "failed" as const, message: messageOf(error) }));

export const upsertById = <T extends { id: string }>(list: readonly T[], item: T): T[] => {
  const at = list.findIndex((x) => x.id === item.id);
  return at < 0 ? [...list, item] : list.with(at, item);
};

export const omitKey = <T>(rec: Readonly<Record<string, T>>, key: string): Record<string, T> => {
  const { [key]: _gone, ...rest } = rec;
  return rest;
};

export type QueryPart = "connectors" | "providers" | "vault" | "plugins" | "team";
type EntryOf<P extends QueryPart> = AppState[P][string];

export class QueryCache<P extends QueryPart> {
  readonly #kit: StoreKit;
  readonly #part: P;
  constructor(kit: StoreKit, part: P) {
    this.#kit = kit;
    this.#part = part;
  }
  get = (key: string): EntryOf<P> | undefined =>
    (this.#kit.state()[this.#part] as Record<string, EntryOf<P>>)[key];
  has = (key: string): boolean => this.get(key) !== undefined;
  reloadIfRead = (key: string, load: () => Promise<void>): void => {
    if (this.has(key)) void load();
  };
  put = (key: string, fn: (old: EntryOf<P> | undefined) => EntryOf<P> | undefined): void => {
    this.#kit.set((s) => {
      const map = s[this.#part] as Record<string, EntryOf<P>>;
      const next = fn(map[key]);
      return next === undefined
        ? {}
        : ({ [this.#part]: { ...map, [key]: next } } as Partial<AppState>);
    });
  };
  read = async (
    key: string,
    load: (old: EntryOf<P> | undefined) => Promise<EntryOf<P>>,
  ): Promise<void> => {
    try {
      const entry = await load(this.get(key));
      this.put(key, () => entry);
    } catch (error) {
      this.put(key, (old) => ({ ...old, error: messageOf(error) }) as EntryOf<P>);
    }
  };
}

export class RequestGate<K = string> {
  readonly #seq = new Map<K, number>();
  readonly #busy = new Set<K>();
  readonly #dedupe = new Map<K, Promise<unknown>>();
  seq = (key: K): number => this.#seq.get(key) ?? 0;
  bump = (key: K): number => {
    const n = this.seq(key) + 1;
    this.#seq.set(key, n);
    return n;
  };
  current = (key: K, n: number): boolean => this.seq(key) === n;
  busy = (key: K): boolean => this.#busy.has(key);
  mark = (key: K, on: boolean): void => {
    if (on) this.#busy.add(key);
    else this.#busy.delete(key);
  };
  once = <T>(key: K, run: () => Promise<T>): Promise<T> => {
    const hit = this.#dedupe.get(key) as Promise<T> | undefined;
    if (hit !== undefined) return hit;
    const p = run().finally(() => this.#dedupe.delete(key));
    this.#dedupe.set(key, p);
    return p;
  };
}

export class StoreBase {
  #state: AppState = initialState();
  readonly #listeners = listenerSet();
  #batchDepth = 0;
  #batchDirty = false;
  protected readonly bridge: CycleBridge;
  protected readonly kit: StoreKit;
  readonly drafts: DraftStore;
  readonly sidePanels: SidePanelStore;
  readonly filesViews = new FilesViews();

  constructor(
    bridge: CycleBridge,
    drafts: DraftStore = new DraftStore(),
    sidePanels: SidePanelStore = new SidePanelStore(),
    options: StoreOptions = {},
  ) {
    this.bridge = bridge;
    this.drafts = drafts;
    this.sidePanels = sidePanels;
    this.kit = {
      bridge,
      state: () => this.#state,
      set: (change) => this.set(change),
      batch: (run) => this.batch(run),
      attempt: (action) => this.attempt(action),
      track: (name, props) => this.track(name, props),
      drafts,
      sidePanels,
      filesViews: this.filesViews,
      maxViews: Math.max(1, options.maxViews ?? DEFAULT_MAX_VIEWS),
    };
  }

  getState = (): AppState => this.#state;
  subscribe = this.#listeners.subscribe;

  protected batch<T>(run: () => T): T {
    this.#batchDepth += 1;
    try {
      return run();
    } finally {
      this.#batchDepth -= 1;
      if (this.#batchDepth === 0 && this.#batchDirty) {
        this.#batchDirty = false;
        this.#listeners.emit();
      }
    }
  }

  protected set(change: StateChange): void {
    const next = typeof change === "function" ? change(this.#state) : change;
    if (!(Object.keys(next) as (keyof AppState)[]).some((k) => !Object.is(this.#state[k], next[k])))
      return;
    this.#state = { ...this.#state, ...next };
    if (this.#batchDepth > 0) this.#batchDirty = true;
    else this.#listeners.emit();
  }

  protected async attempt<T>(action: () => Promise<T>): Promise<T | undefined> {
    try {
      return await action();
    } catch (error) {
      this.set({ error: messageOf(error) });
      return undefined;
    }
  }

  track = <N extends UiEventName>(name: N, props: EventProps<N>): void => {
    const sent: TrackProps = {};
    for (const [k, v] of Object.entries(props))
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") sent[k] = v;
    void this.bridge.track(name, sent).catch(() => undefined);
  };
}
