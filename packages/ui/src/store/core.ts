// What every part of the store shares: the state and who is told of a change, main, and the boxes and panels.
import type { EventProps, UiEventName } from "@cycle/analytics/events";
import type { CycleBridge, TrackProps } from "../api.ts";
import { DraftStore } from "../draft.ts";
import { FilesViews } from "../files-view.ts";
import { listenerSet } from "../listeners.ts";
import { SidePanelStore } from "../side-panel.ts";
import { type AppState, initialState } from "./state.ts";

export type StateChange = Partial<AppState> | ((state: AppState) => Partial<AppState>);

/** What a part of the store is handed: it reads and changes the one state, and asks main. */
export type StoreKit = {
  readonly bridge: CycleBridge;
  /** The state now. */
  readonly state: () => AppState;
  readonly set: (change: StateChange) => void;
  readonly batch: <T>(run: () => T) => T;
  /** Runs an action, and shows what went wrong instead of throwing it into the page. */
  readonly attempt: <T>(action: () => Promise<T>) => Promise<T | undefined>;
  readonly track: <N extends UiEventName>(name: N, props: EventProps<N>) => void;
  /** What each session's box holds, written and not sent. */
  readonly drafts: DraftStore;
  /** What each session's right panel shows (CYCL-90). */
  readonly sidePanels: SidePanelStore;
  /** Where each session's Files tab is: open folders, and the file shown (CYCL-92). */
  readonly filesViews: FilesViews;
  /** How many sessions' views are kept at most; the least recently used go first. */
  readonly maxViews: number;
};

/** What a page keeps of opened sessions when nothing says otherwise. */
export const DEFAULT_MAX_VIEWS = 20;

export type StoreOptions = { maxViews?: number };

export const messageOf = (error: unknown): string => {
  const text = error instanceof Error ? error.message : String(error);
  // Electron wraps what main throws: "Error invoking remote method 'x': Error: the real message".
  return text.replace(/^Error invoking remote method '[^']*': (Error: )?/, "");
};

/**
 * What main threw (it lost its connection, it is too old) as an answer the page shows like the daemon's own refusals:
 * a "failed" problem with the system's words.
 */
export const answered = <T>(
  answer: Promise<T>,
): Promise<T | { problem: "failed"; message: string }> =>
  answer.catch((error: unknown) => ({ problem: "failed" as const, message: messageOf(error) }));

/** The parts of the state kept per location (plugins: per agent on one), each as last read or why it could not be. */
type ReadPart = "connectors" | "providers" | "vault" | "plugins";

export const upsertById = <T extends { id: string }>(list: readonly T[], item: T): T[] => {
  const at = list.findIndex((x) => x.id === item.id);
  return at < 0 ? [...list, item] : list.with(at, item);
};

export const reloadIfRead = (
  kit: StoreKit,
  part: ReadPart | "team",
  key: string,
  load: () => Promise<void>,
): void => {
  if (kit.state()[part][key] !== undefined) void load();
};

/**
 * Reads one entry of such a part into the state; why it could not is kept there too. What was read before stays on
 * screen under the error: it is still the last that is known.
 */
export const readInto = async <P extends ReadPart>(
  kit: StoreKit,
  part: P,
  key: string,
  read: () => Promise<AppState[P][string]>,
): Promise<void> => {
  // `read` is typed for the part by the caller; here an entry is only an object.
  const put = (entry: (old: object | undefined) => object) =>
    kit.set((s) => {
      const entries: Record<string, object> = s[part];
      return { [part]: { ...entries, [key]: entry(entries[key]) } } as Partial<AppState>;
    });
  try {
    const entry = await read();
    put(() => entry);
  } catch (error) {
    put((old) => ({ ...old, error: messageOf(error) }));
  }
};

/**
 * The state, who is told of a change, and the kit its parts share. `AppStore` builds on it, so that its parts can be
 * made as its fields, with the kit already there.
 */
export class StoreBase {
  #state: AppState = initialState();
  readonly #listeners = listenerSet();
  #batchDepth = 0;
  #batchDirty = false;
  protected readonly bridge: CycleBridge;
  protected readonly kit: StoreKit;
  /** What each session's box holds, written and not sent. */
  readonly drafts: DraftStore;
  /** What each session's right panel shows (CYCL-90). */
  readonly sidePanels: SidePanelStore;
  /** Where each session's Files tab is: open folders, and the file shown (CYCL-92). */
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
    let changed = false;
    for (const key of Object.keys(next) as (keyof AppState)[]) {
      if (!Object.is(this.#state[key], next[key])) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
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

  /** Reports what only the page can see (a panel opened, a theme chosen). Never waits and never fails. */
  track = <N extends UiEventName>(name: N, props: EventProps<N>): void => {
    // An optional property left out of the event is not sent as `undefined`.
    const sent: TrackProps = {};
    for (const [key, value] of Object.entries(props))
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
        sent[key] = value;
    void this.bridge.track(name, sent).catch(() => undefined);
  };
}
