// The sessions: each one's view as main's events build it, and what the person does in the one that is open.
import type {
  AppEvent,
  DocAnchor,
  DocIntent,
  DocRead,
  FileContent,
  FileListing,
  FileReadScope,
  FileSearch,
  FormAnswer,
  PromptBlock,
  SendVia,
  SessionSnapshot,
  SessionSummary,
  UnsavedWork,
  WorkspacePatch,
  WorkspaceStatus,
} from "../api.ts";
import { againBlocks, promptBlocks, returnedId } from "../draft.ts";
import {
  applyUpdate,
  applyUpdates,
  type Conversation,
  emptyConversation,
  type Resend,
  type Returned,
} from "../model/index.ts";
import { messageOf, type StoreKit } from "./core.ts";
import { type SessionView, viewKey } from "./state.ts";

type SessionEvent = Extract<
  AppEvent,
  { type: "update" | "updates" | "permission" | "permission-closed" }
>;
type UpdatePayload = Extract<SessionEvent, { type: "update" }>["update"];

const STREAMING_KINDS = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call_content_chunk",
  "_cycle/child_update",
  "usage_update",
]);

const isStreamingUpdate = (update: UpdatePayload): boolean =>
  STREAMING_KINDS.has((update as { sessionUpdate?: string }).sessionUpdate ?? "");

/** Message id used for the optimistic first message carried over from a blank conversation until the daemon echoes it. */
const STARTING_MESSAGE_ID = "starting";

const seedConversation = (conversation: Conversation, blocks: PromptBlock[]): Conversation =>
  applyUpdate(conversation, {
    sessionUpdate: "user_message",
    messageId: STARTING_MESSAGE_ID,
    content: blocks,
  } as never);

/** Replaces the seeded blank-conversation message in place with the daemon's real first user message. */
const replaceSeeded = (
  conversation: Conversation,
  update: UpdatePayload,
  at?: number,
): Conversation => {
  const atIndex = conversation.items.findIndex(
    (item) => item.kind === "user" && item.id === STARTING_MESSAGE_ID,
  );
  if (atIndex === -1) return applyUpdate(conversation, update, { at });
  const without: Conversation = {
    ...conversation,
    items: [...conversation.items.slice(0, atIndex), ...conversation.items.slice(atIndex + 1)],
  };
  const applied = applyUpdate(without, update, { at });
  if (atIndex >= applied.items.length - 1) return applied;
  const added = applied.items.at(-1);
  if (added === undefined) return applied;
  return {
    ...applied,
    items: [...applied.items.slice(0, atIndex), added, ...applied.items.slice(atIndex, -1)],
  };
};

const applyToView = (view: SessionView, event: SessionEvent): SessionView => {
  if (event.type === "update") {
    return {
      ...view,
      conversation: applyUpdate(view.conversation, event.update, { at: event.at }),
      version: event.version,
    };
  }
  if (event.type === "updates") {
    return {
      ...view,
      conversation: applyUpdates(view.conversation, event.updates),
      version: event.version,
    };
  }
  if (event.type === "permission") {
    const at = view.permissions.findIndex((p) => p.key === event.request.key);
    const permissions =
      at === -1
        ? [...view.permissions, event.request]
        : view.permissions.map((p, i) => (i === at ? event.request : p));
    return { ...view, permissions, version: event.version };
  }
  return {
    ...view,
    permissions: view.permissions.filter((p) => p.key !== event.key),
    version: event.version,
  };
};

export type SessionTarget = { locationId: string; sessionId: string };

export type PromoteOptions = {
  /** Still waiting for this session to take over from the blank conversation; false once the person moved elsewhere. */
  stillActive: () => boolean;
  /** The first message just sent, kept in the view if the snapshot arrives before the daemon echoes it. */
  seed?: PromptBlock[] | undefined;
  /** Runs right before the atomic switch out of blank when still active (e.g. placing an unsent draft in the session's box). */
  beforeCommit?: () => void;
};

export class SessionsSlice {
  readonly #kit: StoreKit;
  readonly #held = new Map<string, SessionEvent[]>();
  readonly #seeded = new Set<string>();
  readonly #acks = new WeakSet<Returned>();
  #recent: string[] = [];
  readonly #latestLoad = new Map<string, number>();
  #loads = 0;
  readonly #resending = new Map<string, { turn: number; sent: string }>();
  readonly #frameBuffer = new Map<
    string,
    { update: UpdatePayload; at?: number; version: number }[]
  >();
  #rafId: number | undefined;

  constructor(kit: StoreKit) {
    this.#kit = kit;
    const { drafts } = kit;
    drafts.subscribe(() => {
      for (const key of this.#resending.keys()) {
        if (promptBlocks(drafts.get(key)) === undefined) this.#resending.delete(key);
      }
    });
  }

  stop(): void {
    if (this.#rafId !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.#rafId);
    }
    this.#rafId = undefined;
    this.#frameBuffer.clear();
  }

  flushFrames = (): void => {
    if (this.#rafId !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.#rafId);
    }
    this.#rafId = undefined;
    if (this.#frameBuffer.size === 0) return;
    const keys = [...this.#frameBuffer.keys()];
    this.#kit.batch(() => {
      for (const key of keys) this.#flushKey(key);
    });
  };

  #scheduleFrame(): void {
    if (this.#rafId !== undefined || typeof requestAnimationFrame !== "function") return;
    this.#rafId = requestAnimationFrame(() => {
      this.#rafId = undefined;
      if (this.#frameBuffer.size === 0) return;
      const keys = [...this.#frameBuffer.keys()];
      this.#kit.batch(() => {
        for (const key of keys) this.#flushKey(key);
      });
    });
  }

  #lastVersion(key: string, view: SessionView): number {
    return this.#frameBuffer.get(key)?.at(-1)?.version ?? view.version;
  }

  #flushKey(key: string): SessionView | undefined {
    const queued = this.#frameBuffer.get(key);
    const view = this.#kit.state().views[key];
    const last = queued?.at(-1);
    if (queued === undefined || last === undefined || view === undefined) {
      this.#frameBuffer.delete(key);
      return view;
    }
    this.#frameBuffer.delete(key);
    const next: SessionView = {
      ...view,
      conversation: applyUpdates(view.conversation, queued),
      version: last.version,
    };
    this.#setView(key, next);
    return next;
  }

  #enqueueFrame(
    key: string,
    entries: readonly { update: UpdatePayload; at?: number; version: number }[],
  ): void {
    let list = this.#frameBuffer.get(key);
    if (list === undefined) {
      list = [];
      this.#frameBuffer.set(key, list);
    }
    for (const entry of entries) list.push(entry);
  }

  #open(): SessionTarget | undefined {
    const { selectedLocation: locationId, selectedSession: sessionId } = this.#kit.state();
    if (locationId === undefined || sessionId === undefined) return undefined;
    return { locationId, sessionId };
  }

  #target(explicit?: SessionTarget): SessionTarget | undefined {
    return explicit ?? this.#open();
  }

  onEvent(event: SessionEvent): boolean {
    const key =
      event.type === "permission"
        ? viewKey(event.request.locationId, event.request.sessionId)
        : viewKey(event.locationId, event.sessionId);
    const held = this.#held.get(key);
    if (held !== undefined) {
      held.push(event);
      return false;
    }
    let view = this.#kit.state().views[key];
    if (view === undefined) return false;
    if (view.loading) {
      this.#held.set(key, [event]);
      return false;
    }
    const currentVersion = this.#lastVersion(key, view);
    if (event.version <= currentVersion) return false;
    const expectedFrom = event.type === "updates" ? event.fromVersion : event.version;
    if (expectedFrom > currentVersion + 1) {
      const { locationId, sessionId } = view;
      this.#frameBuffer.delete(key);
      void this.#kit.attempt(() => this.#load(locationId, sessionId));
      return false;
    }
    const canCoalesce = typeof requestAnimationFrame === "function" && !this.#seeded.has(key);
    if (event.type === "update" && canCoalesce && isStreamingUpdate(event.update)) {
      if (this.#rafId !== undefined) {
        this.#enqueueFrame(key, [
          {
            update: event.update,
            ...(event.at !== undefined ? { at: event.at } : {}),
            version: event.version,
          },
        ]);
        return true;
      }
      this.#setView(key, applyToView(view, event));
      this.#scheduleFrame();
      return true;
    }
    if (event.type === "updates") {
      const skip = Math.max(0, currentVersion + 1 - event.fromVersion);
      const slice = skip > 0 ? event.updates.slice(skip) : event.updates;
      if (slice.length === 0) return false;
      if (canCoalesce && slice.every((r) => isStreamingUpdate(r.update))) {
        if (this.#rafId !== undefined) {
          const base = event.fromVersion + skip;
          this.#enqueueFrame(
            key,
            slice.map((r, i) => ({
              update: r.update,
              ...(r.at !== undefined ? { at: r.at } : {}),
              version: base + i,
            })),
          );
          return true;
        }
        this.#setView(key, {
          ...view,
          conversation: applyUpdates(view.conversation, slice),
          version: event.version,
        });
        this.#scheduleFrame();
        return true;
      }
      view = this.#flushKey(key) ?? view;
      let next = view;
      const base = event.fromVersion + skip;
      for (const [i, r] of slice.entries()) {
        next = this.#applyEvent(key, next, {
          type: "update",
          locationId: event.locationId,
          sessionId: event.sessionId,
          update: r.update,
          ...(r.at !== undefined ? { at: r.at } : {}),
          version: base + i,
        });
      }
      this.#setView(key, next);
      return true;
    }
    view = this.#flushKey(key) ?? view;
    this.#setView(key, this.#applyEvent(key, view, event));
    return true;
  }

  #applyEvent(key: string, view: SessionView, event: SessionEvent): SessionView {
    if (event.type === "update" && this.#seeded.has(key)) {
      const kind = (event.update as { sessionUpdate?: unknown }).sessionUpdate;
      if (view.conversation.turns > 0) {
        this.#seeded.delete(key);
      } else if (kind === "user_message" || kind === "user_message_chunk") {
        this.#seeded.delete(key);
        return {
          ...view,
          conversation: replaceSeeded(view.conversation, event.update, event.at),
          version: event.version,
        };
      }
    }
    return applyToView(view, event);
  }

  #buildView(
    key: string,
    locationId: string,
    sessionId: string,
    snapshot: SessionSnapshot,
  ): SessionView {
    let view: SessionView = {
      locationId,
      sessionId,
      conversation: snapshot.conversation,
      permissions: snapshot.permissions,
      version: snapshot.version,
      loading: false,
    };
    for (const event of this.#held.get(key) ?? []) {
      if (event.type === "updates") {
        if (event.fromVersion <= view.version + 1 && event.version > view.version) {
          const skip = Math.max(0, view.version + 1 - event.fromVersion);
          view = {
            ...view,
            conversation: applyUpdates(view.conversation, event.updates.slice(skip)),
            version: event.version,
          };
        }
      } else if (event.version === view.version + 1) {
        view = applyToView(view, event);
      }
    }
    this.#held.delete(key);
    this.#frameBuffer.delete(key);
    this.#seeded.delete(key);
    return view;
  }

  #setView(key: string, view: SessionView): void {
    this.#takeBack(key, view);
    this.#kit.batch(() => {
      const had = this.#kit.state().views[key] !== undefined;
      this.#kit.set((s) => ({ views: { ...s.views, [key]: view } }));
      if (had && this.#recent.at(-1) === key) return;
      this.#touch(key);
    });
  }

  /** Marks a view as just used, then drops the least recently used ones beyond the cap. */
  #touch(key: string): void {
    this.#recent = [...this.#recent.filter((k) => k !== key), key];
    this.#evict();
  }

  /**
   * Keeps at most `maxViews` views. Never dropped: the selected session's, and one still being read (its read would
   * only put it back). Among the rest the least recently used goes first, but a view with a permission request waiting
   * is kept for as long as any other can go instead: the request would be lost with it. If only such views are left
   * over the cap, the oldest of them goes: the cap is a promise about memory. A dropped session is read again when
   * selected; an event for it is ignored meanwhile (`onEvent` finds no view).
   */
  #evict(): void {
    const { views, selectedLocation, selectedSession } = this.#kit.state();
    this.#recent = this.#recent.filter((k) => views[k] !== undefined);
    let over = Object.keys(views).length - this.#kit.maxViews;
    if (over <= 0) return;
    const selected =
      selectedLocation !== undefined && selectedSession !== undefined
        ? viewKey(selectedLocation, selectedSession)
        : undefined;
    const known = new Set(this.#recent);
    // A view somehow without a place in the order is the oldest.
    const order = [...Object.keys(views).filter((k) => !known.has(k)), ...this.#recent];
    const candidates = order.filter((k) => k !== selected && views[k]?.loading !== true);
    const dropped = new Set<string>();
    for (const waiting of [false, true]) {
      for (const key of candidates) {
        if (over <= 0) break;
        if ((views[key]?.permissions.length ?? 0) > 0 !== waiting) continue;
        dropped.add(key);
        over--;
      }
    }
    if (dropped.size === 0) return;
    for (const key of dropped) {
      this.#held.delete(key);
      this.#frameBuffer.delete(key);
      this.#latestLoad.delete(key);
      this.#seeded.delete(key);
    }
    this.#recent = this.#recent.filter((k) => !dropped.has(k));
    this.#kit.set((s) => ({
      views: Object.fromEntries(Object.entries(s.views).filter(([k]) => !dropped.has(k))),
    }));
  }

  /**
   * What the daemon handed back (a stop, an error) goes into that session's box, whether or not it is the one in
   * view, once: a reload of the page finds the same hand-back and does not put it there again.
   */
  #takeBack(key: string, view: SessionView): void {
    const returned = view.conversation.returned;
    if (returned === undefined || view.loading) return;
    const { drafts, bridge } = this.#kit;
    const id = returnedId(returned.prompts);
    if (!drafts.handled(key, id)) {
      drafts.restore(
        key,
        returned.prompts.map((p) => p.prompt),
        id,
      );
    }
    if (returned.returnId && !this.#acks.has(returned)) {
      this.#acks.add(returned);
      void bridge.ackReturn(view.locationId, view.sessionId, returned.returnId).catch(() => {
        this.#acks.delete(returned);
      });
    }
  }

  /**
   * Reads a session from main whole, then applies the events that came while it was being read. A read that was
   * started by a newer one for the same session is dropped; so is, with `onlyIfSelected`, one whose session is no longer
   * the selected one when it comes back (quick switching: only the last one chosen is taken). A dropped read leaves
   * nothing: its placeholder goes, or the view that was there before comes back, and its held events are cleared.
   */
  async #load(locationId: string, sessionId: string, onlyIfSelected = false): Promise<void> {
    const key = viewKey(locationId, sessionId);
    const existing = this.#kit.state().views[key];
    const id = ++this.#loads;
    this.#latestLoad.set(key, id);
    const dropped = (): boolean => {
      if (this.#latestLoad.get(key) !== id) return true; // Another read of it took over, and cleans up.
      const { selectedLocation, selectedSession } = this.#kit.state();
      if (!onlyIfSelected || (selectedLocation === locationId && selectedSession === sessionId))
        return false;
      this.#latestLoad.delete(key);
      this.#held.delete(key);
      if (existing !== undefined && !existing.loading) this.#setView(key, existing);
      else
        this.#kit.set((s) => {
          const { [key]: _gone, ...views } = s.views;
          return { views };
        });
      return true;
    };
    this.#frameBuffer.delete(key);
    this.#held.set(key, []);
    this.#setView(key, {
      locationId,
      sessionId,
      conversation: existing?.conversation ?? emptyConversation(),
      permissions: existing?.permissions ?? [],
      version: existing?.version ?? -1,
      loading: true,
    });
    let snapshot: SessionSnapshot;
    try {
      snapshot = await this.#kit.bridge.openSession(locationId, sessionId);
    } catch (error) {
      if (dropped()) return;
      this.#latestLoad.delete(key);
      this.#held.delete(key);
      // What was read before is still what there is: a re-read that failed does not take the conversation away.
      // (Not the placeholder of a read still going: that has nothing in it.) Version -1: the next event asks again.
      if (existing !== undefined && !existing.loading)
        this.#setView(key, { ...existing, loading: false, version: -1 });
      else
        this.#kit.set((s) => {
          const { [key]: _gone, ...views } = s.views;
          return { views };
        });
      throw error;
    }
    if (dropped()) return;
    this.#latestLoad.delete(key);
    this.#setView(key, this.#buildView(key, locationId, sessionId, snapshot));
  }

  /**
   * Transitions a blank conversation into the session its first message made: preloads the snapshot while the blank
   * conversation stays visible (holding live events in `#held` without writing a loading placeholder), then swaps the
   * ready view in and clears `blank` in one atomic state update. Returns false if the person left meanwhile or the
   * session could not be opened.
   */
  promote = async (
    locationId: string,
    sessionId: string,
    options: PromoteOptions,
  ): Promise<boolean> => {
    const { state: now, set } = this.#kit;
    const key = viewKey(locationId, sessionId);
    const commit = (view: SessionView): boolean => {
      this.#takeBack(key, view);
      options.beforeCommit?.();
      set((s) => ({
        views: { ...s.views, [key]: view },
        selectedLocation: locationId,
        selectedSession: sessionId,
        blank: undefined,
      }));
      this.#touch(key);
      return true;
    };

    const status = now().status[locationId]?.state;
    if (status !== "connected") {
      if (!options.stillActive()) return false;
      if (options.seed !== undefined) {
        this.#seeded.add(key);
        return commit({
          locationId,
          sessionId,
          conversation: seedConversation(emptyConversation(), options.seed),
          permissions: [],
          version: -1,
          loading: false,
        });
      }
      const name = now().locations.find((h) => h.id === locationId)?.name ?? locationId;
      set({
        blank: undefined,
        error: { key: "session.awayCannotOpen", params: { location: name } },
      });
      return false;
    }

    const id = ++this.#loads;
    this.#latestLoad.set(key, id);
    this.#frameBuffer.delete(key);
    this.#held.set(key, []);
    /** Claims completion if this preload is still the latest and the blank conversation is still active. */
    const settled = (): boolean => {
      const latest = this.#latestLoad.get(key);
      const active = options.stillActive();
      if (latest !== id) {
        if (latest === undefined && active) set({ blank: undefined });
        return false;
      }
      this.#latestLoad.delete(key);
      if (active) return true;
      this.#held.delete(key);
      return false;
    };
    let snapshot: SessionSnapshot;
    try {
      snapshot = await this.#kit.bridge.openSession(locationId, sessionId);
    } catch (error) {
      if (!settled()) return false;
      this.#held.delete(key);
      set({
        selectedLocation: locationId,
        selectedSession: sessionId,
        blank: undefined,
        error: messageOf(error),
      });
      return false;
    }
    if (!settled()) return false;
    let view = this.#buildView(key, locationId, sessionId, snapshot);
    if (options.seed !== undefined && view.conversation.items.length === 0) {
      this.#seeded.add(key);
      view = { ...view, conversation: seedConversation(view.conversation, options.seed) };
    }
    return commit(view);
  };

  /** Shows a session of any location: a notification about it was pressed. */
  focus = async (
    locationId: string,
    sessionId: string,
    locate?: "pending-permission",
  ): Promise<"focused" | "missing"> => {
    const { state, set } = this.#kit;
    if (!state().sessions[locationId]?.some((s) => s.sessionId === sessionId && !s.archived)) {
      // Gone (removed, archived) or never listed: say so instead of doing nothing.
      set({ error: { key: "session.notFound" } });
      return "missing";
    }
    if (locate !== undefined) set({ locatePermission: { locationId, sessionId } });
    await this.select(locationId, sessionId);
    return "focused";
  };

  /** The waiting request was brought into view (or there is none): stop looking for it. */
  clearLocate = (): void => this.#kit.set({ locatePermission: undefined });

  /**
   * Opens a session, on the location it is on. A location that is away still lists its sessions, as they were: one that was
   * open before can be read again, as it was; one that was not has nothing to show, and the person is told why.
   */
  select = async (locationId: string, sessionId: string): Promise<void> => {
    const { state: now, set, attempt } = this.#kit;
    const state = now().status[locationId]?.state;
    if (state !== "connected" && now().views[viewKey(locationId, sessionId)] === undefined) {
      const name = now().locations.find((h) => h.id === locationId)?.name ?? locationId;
      set({ error: { key: "session.awayCannotOpen", params: { location: name } } });
      return;
    }
    set({ selectedLocation: locationId, selectedSession: sessionId, blank: undefined });
    this.#touch(viewKey(locationId, sessionId));
    if (state === "connected") await attempt(() => this.#load(locationId, sessionId, true));
  };

  /**
   * Loads a session into `state.views` without changing `selectedLocation` / `selectedSession` or leaving the current
   * view (used when inspecting a Loop session inside Timeline's right panel).
   */
  openView = async (locationId: string, sessionId: string): Promise<boolean> => {
    const { state: now, set, attempt } = this.#kit;
    const state = now().status[locationId]?.state;
    if (state !== "connected" && now().views[viewKey(locationId, sessionId)] === undefined) {
      const name = now().locations.find((h) => h.id === locationId)?.name ?? locationId;
      set({ error: { key: "session.awayCannotOpen", params: { location: name } } });
      return false;
    }
    if (state === "connected") {
      const ok = await attempt(async () => {
        await this.#load(locationId, sessionId);
        return true;
      });
      return ok === true;
    }
    return true;
  };

  /**
   * Sends what the open session's box holds: its text, and the images attached to it. The box is empty from the moment
   * it goes; if it cannot go, what was in it comes back, in front of anything written since. `steer`: while the agent
   * works, into the turn that is running instead of the queue.
   */
  async send(
    options: { steer?: boolean; via?: SendVia; target?: SessionTarget } = {},
  ): Promise<void> {
    const open = this.#target(options.target);
    if (open === undefined) return;
    const { locationId, sessionId } = open;
    const { drafts, bridge, attempt, track } = this.#kit;
    const key = viewKey(locationId, sessionId);
    const content: PromptBlock[] | undefined = promptBlocks(drafts.get(key));
    if (content === undefined) return;
    const resending = this.#resending.get(key);
    this.#resending.delete(key);
    drafts.clear(key);
    const sent = await attempt(async () => {
      const how = {
        ...(options.steer === true ? { steer: true } : {}),
        ...(options.via !== undefined ? { via: options.via } : {}),
      };
      if (Object.keys(how).length > 0) await bridge.prompt(locationId, sessionId, content, how);
      else await bridge.prompt(locationId, sessionId, content);
      return true;
    });
    if (sent !== true) {
      drafts.restore(key, [content]);
      if (resending !== undefined) this.#resending.set(key, resending);
    } else if (resending !== undefined) {
      track("turn_resent", { edited: JSON.stringify(content) !== resending.sent });
    }
  }

  /**
   * "Edit message" on a turn that failed (DESIGN.md 4.4): what was said in it goes back in front of the box, and the box takes
   * the focus. Nothing is sent: the person reads it, may change it, and sends it as any message, asked for permissions
   * afresh. Only for the session in view.
   */
  resend = (resend: Resend, target?: SessionTarget): void => {
    const open = this.#target(target);
    if (open === undefined) return;
    const { drafts, set, track } = this.#kit;
    const key = viewKey(open.locationId, open.sessionId);
    // Already in the box, and neither sent nor cleared away since: a second press only shows it, it does not add it again.
    if (this.#resending.get(key)?.turn !== resend.turn) {
      drafts.restore(key, resend.prompts);
      this.#resending.set(key, {
        turn: resend.turn,
        sent: JSON.stringify(promptBlocks(drafts.get(key)) ?? null),
      });
      track("turn_resend_opened", {
        failure: resend.failure,
        changed: resend.changed.length > 0,
      });
    }
    set((s) => ({ composerFocus: s.composerFocus + 1 }));
  };

  /**
   * "Try again" on a turn that failed: what was said in it is sent again as it was, in one go (the person was asked
   * first if the turn had already run a command or changed a file; `changed` says so). Only for the session in view,
   * while its location is connected and the agent is not at work. If it cannot go, it comes back in the box, so
   * nothing is lost. Resolves when the daemon has answered.
   */
  retry = async (resend: Resend, target?: SessionTarget): Promise<boolean> => {
    const open = this.#target(target);
    if (open === undefined || resend.busy) return false;
    const { locationId, sessionId } = open;
    const { state, bridge, attempt, drafts, track } = this.#kit;
    if (state().status[locationId]?.state !== "connected") return false;
    const content = againBlocks(resend.prompts);
    if (content === undefined) return false;
    const sent = await attempt(async () => {
      await bridge.prompt(locationId, sessionId, content, { via: "button" });
      return true;
    });
    if (sent !== true) {
      drafts.restore(viewKey(locationId, sessionId), [content]);
      return false;
    }
    // Counted once it went, like `turn_resent`: a retry that could not be sent is not one.
    track("turn_retried", { failure: resend.failure, changed: resend.changed.length > 0 });
    return true;
  };

  /** What fits an @ in the selected session's box. Quiet when it cannot say: a menu that is not there is enough. */
  searchFiles = async (query: string, target?: SessionTarget): Promise<FileSearch | undefined> => {
    const state = this.#kit.state();
    if (target !== undefined) {
      try {
        return await this.#kit.bridge.searchFiles(
          target.locationId,
          { sessionId: target.sessionId },
          query,
        );
      } catch {
        return undefined;
      }
    }
    const { selectedLocation: locationId, selectedSession: sessionId, blank } = state;
    // A blank conversation has no session yet: it looks in the folder it has chosen, if the daemon can.
    const where =
      blank !== undefined
        ? blank.cwd.trim() !== "" &&
          state.status[blank.locationId]?.capabilities?.filesInFolder === true
          ? { cwd: blank.cwd.trim() }
          : undefined
        : sessionId !== undefined
          ? { sessionId }
          : undefined;
    const on = blank?.locationId ?? locationId;
    if (on === undefined || where === undefined) return undefined;
    try {
      return await this.#kit.bridge.searchFiles(on, where, query);
    } catch {
      return undefined;
    }
  };

  /** One folder of a session's folder, for the Files tab. The caller says why it failed. */
  listFiles = (locationId: string, sessionId: string, path: string): Promise<FileListing> =>
    this.#kit.bridge.listFiles(locationId, sessionId, path);

  /** A file of a session's folder (or, with `scope: "artifact"`, its read-only artifact directory), text from `offset`. The caller says why it failed. */
  readFile = (
    locationId: string,
    sessionId: string,
    path: string,
    offset?: number,
    scope?: FileReadScope,
  ): Promise<FileContent> =>
    scope === "artifact"
      ? this.#kit.bridge.readFile(locationId, sessionId, path, offset, scope)
      : this.#kit.bridge.readFile(locationId, sessionId, path, offset);

  /** A document of a session's folder with its comments. The caller says why it failed. */
  docRead = (locationId: string, sessionId: string, path: string): Promise<DocRead> =>
    this.#kit.bridge.docRead(locationId, sessionId, path);

  /** A comment on a stretch of a document, given to the session's agent. The caller says why it failed. */
  docComment = (
    locationId: string,
    sessionId: string,
    comment: { path: string; version: string; anchor: DocAnchor; intent: DocIntent; text: string },
  ): Promise<{ commentId: string }> => this.#kit.bridge.docComment(locationId, sessionId, comment);

  /** A session's folder against HEAD, for the Diff tab. The caller says why it failed. */
  workspaceStatus = (locationId: string, sessionId: string): Promise<WorkspaceStatus> =>
    this.#kit.bridge.workspaceStatus(locationId, sessionId);

  /** One file's patch against HEAD. The caller says why it failed. */
  workspaceFile = (locationId: string, sessionId: string, path: string): Promise<WorkspacePatch> =>
    this.#kit.bridge.workspaceFile(locationId, sessionId, path);

  /** Takes a queued prompt back to edit it. Undefined if it had gone to the agent, or came back, meanwhile. */
  dequeue = async (queueId: string, target?: SessionTarget): Promise<PromptBlock[] | undefined> => {
    const open = this.#target(target);
    if (open === undefined) return undefined;
    const { locationId, sessionId } = open;
    const blocks = await this.#kit.attempt(() =>
      this.#kit.bridge.dequeue(locationId, sessionId, queueId),
    );
    if (blocks !== undefined) this.#kit.drafts.restore(viewKey(locationId, sessionId), [blocks]);
    return blocks;
  };

  cancel = async (target?: SessionTarget): Promise<void> => {
    const open = this.#target(target);
    if (open === undefined) return;
    await this.#kit.attempt(() => this.#kit.bridge.cancel(open.locationId, open.sessionId));
  };

  setConfig = async (configId: string, value: string, target?: SessionTarget): Promise<void> => {
    const open = this.#target(target);
    if (open === undefined) return;
    await this.#kit.attempt(() =>
      this.#kit.bridge.setSessionConfig(open.locationId, open.sessionId, configId, value),
    );
  };

  /** Answers with why it failed, or nothing. A row of the sidebar names its own location; the header is the open one's. */
  rename = async (
    sessionId: string,
    title: string,
    where: "header" | "sidebar" = "header",
    locationId = this.#kit.state().selectedLocation,
  ): Promise<string | undefined> => {
    if (locationId === undefined) return undefined;
    try {
      await this.#kit.bridge.renameSession(locationId, sessionId, title, where);
      return undefined;
    } catch (error) {
      return messageOf(error);
    }
  };

  dismissBackground = async (session: SessionSummary, only?: string[]): Promise<void> => {
    const ids = only ?? session.unknownBackground;
    if (ids?.length)
      await this.#kit.attempt(() =>
        this.#kit.bridge.dismissBackground(session.locationId, session.sessionId, ids),
      );
  };

  /**
   * Stops one sub-agent of the open session (CYCL-143). Its end shows on its card as the agent tells it. True: it is
   * being stopped; false: there was nothing to stop (it ended, or the agent that ran it is gone); undefined: the ask
   * failed, and the error is shown.
   */
  stopSubagent = async (
    childId: string,
    background: boolean,
    target?: SessionTarget,
  ): Promise<boolean | undefined> => {
    const open = this.#target(target);
    if (open === undefined) return undefined;
    return await this.#kit.attempt(() =>
      this.#kit.bridge.stopSubagent(open.locationId, open.sessionId, childId, background),
    );
  };

  /** A session of the open one's location, or of `locationId`, as a row of the sidebar names its own. */
  archive = async (
    sessionId: string,
    archived: boolean,
    locationId = this.#kit.state().selectedLocation,
  ): Promise<void> => {
    if (locationId === undefined) return;
    await this.#kit.attempt(() => this.#kit.bridge.archiveSession(locationId, sessionId, archived));
  };

  /**
   * The person is looking at the session: tell the daemon it has been seen. Nothing to show if it cannot be told (the
   * mark stays, and is asked again when something new comes in or the app comes back to the front): a mark is not worth an error banner.
   */
  markRead = async (locationId: string, sessionId: string): Promise<void> => {
    try {
      await this.#kit.bridge.markRead(locationId, sessionId);
    } catch {
      // Not worth a banner.
    }
  };

  delete = async (
    sessionId: string,
    locationId = this.#kit.state().selectedLocation,
    discardWorktree = false,
  ): Promise<string | UnsavedWork | undefined> => {
    if (locationId === undefined) return undefined;
    try {
      const refused = discardWorktree
        ? await this.#kit.bridge.deleteSession(locationId, sessionId, true)
        : await this.#kit.bridge.deleteSession(locationId, sessionId);
      // Its worktree holds work nothing else has: what would be lost goes back, to ask the person.
      if (refused !== undefined) return refused.unsaved;
      this.forget(locationId, sessionId);
      return undefined;
    } catch (error) {
      return messageOf(error);
    }
  };

  /** A session that no longer exists: its view, its draft and its place as the selected one go. */
  forget(locationId: string, sessionId: string): void {
    const key = viewKey(locationId, sessionId);
    this.#kit.drafts.forget(key);
    this.#kit.sidePanels.forget(key);
    this.#kit.filesViews.forget(key);
    this.#held.delete(key);
    this.#frameBuffer.delete(key);
    this.#latestLoad.delete(key);
    this.#seeded.delete(key);
    this.#kit.set((s) => {
      const { [key]: _gone, ...views } = s.views;
      const { [key]: _closed, ...terminals } = s.terminals;
      return {
        views,
        terminals,
        selectedSession:
          s.selectedLocation === locationId && s.selectedSession === sessionId
            ? undefined
            : s.selectedSession,
      };
    });
  }

  answerPermission = async (key: string, optionId: string | "cancelled"): Promise<void> => {
    await this.#kit.attempt(() => this.#kit.bridge.answerPermission(key, optionId));
  };

  answerForm = async (key: string, answer: FormAnswer): Promise<void> => {
    await this.#kit.attempt(() => this.#kit.bridge.answerForm(key, answer));
  };
}
