import type {
  AppEvent,
  DocAnchor,
  DocIntent,
  DocRead,
  DocumentListResult,
  DocumentReadResult,
  FileContent,
  FileListing,
  FileReadScope,
  FileSearch,
  FormAnswer,
  PromptBlock,
  SendVia,
  SessionSnapshot,
  SessionSummary,
  StoredDocCommentInput,
  UnsavedWork,
  WorkspacePatch,
  WorkspaceStatus,
} from "../api.ts";
import { againBlocks, promptBlocks, returnedId } from "../draft.ts";
import type { Params } from "../i18n.ts";
import type { MessageKey } from "../messages/en-US.ts";
import {
  applyUpdate,
  applyUpdates,
  type Conversation,
  emptyConversation,
  type Resend,
  type Returned,
} from "../model/index.ts";
import { messageOf, omitKey, type StoreKit } from "./core.ts";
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

const isStreamingUpdate = (u: UpdatePayload): boolean =>
  STREAMING_KINDS.has((u as { sessionUpdate?: string }).sessionUpdate ?? "");

const STARTING_ID = "starting";

const seedConversation = (c: Conversation, content: PromptBlock[]): Conversation =>
  applyUpdate(c, { sessionUpdate: "user_message", messageId: STARTING_ID, content } as never);

const replaceSeeded = (c: Conversation, update: UpdatePayload, at?: number): Conversation => {
  const idx = c.items.findIndex((i) => i.kind === "user" && i.id === STARTING_ID);
  if (idx === -1) return applyUpdate(c, update, { at });
  const applied = applyUpdate(
    { ...c, items: [...c.items.slice(0, idx), ...c.items.slice(idx + 1)] },
    update,
    { at },
  );
  const added = applied.items.at(-1);
  return idx >= applied.items.length - 1 || !added
    ? applied
    : {
        ...applied,
        items: [...applied.items.slice(0, idx), added, ...applied.items.slice(idx, -1)],
      };
};

const applyToView = (view: SessionView, e: SessionEvent): SessionView => {
  if (e.type === "update")
    return {
      ...view,
      conversation: applyUpdate(view.conversation, e.update, { at: e.at }),
      version: e.version,
    };
  if (e.type === "updates")
    return {
      ...view,
      conversation: applyUpdates(view.conversation, e.updates),
      version: e.version,
    };
  if (e.type === "permission") {
    const at = view.permissions.findIndex((p) => p.key === e.request.key);
    const permissions =
      at === -1 ? [...view.permissions, e.request] : view.permissions.with(at, e.request);
    return { ...view, permissions, version: e.version };
  }
  return {
    ...view,
    permissions: view.permissions.filter((p) => p.key !== e.key),
    version: e.version,
  };
};

export type SessionTarget = { locationId: string; sessionId: string };
export const TURN_INTO_TICKET_PROMPT = [
  "Please organize what we have discussed in this session into a ticket draft (title, body, and acceptance criteria) for me to review.",
  "Do not create the ticket yet; wait for my explicit confirmation first.",
  "After I confirm, use the built-in cycle-tickets `create_ticket` tool to create it in Backlog with no Epic, no `auto` label, no pending-approval label, and never move columns.",
].join("\n");

export type TurnIntoTicketFailure =
  | "location_offline"
  | "archived"
  | "no_agent"
  | "account_offline"
  | "not_signed_in"
  | "loop_session"
  | "ticket_tool_unavailable"
  | "send_failed";

export type TurnIntoTicketResult = { ok: true } | { ok: false; reason: TurnIntoTicketFailure };
export type PromoteOptions = {
  stillActive: () => boolean;
  seed?: PromptBlock[] | undefined;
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
    kit.drafts.subscribe(() => {
      for (const k of this.#resending.keys())
        if (promptBlocks(kit.drafts.get(k)) === undefined) this.#resending.delete(k);
    });
  }

  #cancelRaf(): void {
    if (this.#rafId !== undefined && typeof cancelAnimationFrame === "function")
      cancelAnimationFrame(this.#rafId);
    this.#rafId = undefined;
  }

  stop(): void {
    this.#cancelRaf();
    this.#frameBuffer.clear();
  }

  flushFrames = (): void => {
    this.#cancelRaf();
    if (this.#frameBuffer.size === 0) return;
    const keys = [...this.#frameBuffer.keys()];
    this.#kit.batch(() => {
      for (const k of keys) this.#flushKey(k);
    });
  };

  #scheduleFrame(): void {
    if (this.#rafId !== undefined || typeof requestAnimationFrame !== "function") return;
    this.#rafId = requestAnimationFrame(() => {
      this.#rafId = undefined;
      this.flushFrames();
    });
  }

  #flushKey(key: string): SessionView | undefined {
    const queued = this.#frameBuffer.get(key);
    const view = this.#kit.state().views[key];
    const last = queued?.at(-1);
    this.#frameBuffer.delete(key);
    if (!queued || !last || !view) return view;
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
    const list = this.#frameBuffer.get(key);
    if (list) list.push(...entries);
    else this.#frameBuffer.set(key, [...entries]);
  }

  #target(explicit?: SessionTarget): SessionTarget | undefined {
    if (explicit) return explicit;
    const { selectedLocation: locationId, selectedSession: sessionId } = this.#kit.state();
    return locationId !== undefined && sessionId !== undefined
      ? { locationId, sessionId }
      : undefined;
  }

  #clearTracking(key: string): void {
    this.#held.delete(key);
    this.#frameBuffer.delete(key);
    this.#latestLoad.delete(key);
    this.#seeded.delete(key);
  }

  onEvent(event: SessionEvent): boolean {
    const key =
      event.type === "permission"
        ? viewKey(event.request.locationId, event.request.sessionId)
        : viewKey(event.locationId, event.sessionId);
    const held = this.#held.get(key);
    if (held) {
      held.push(event);
      return false;
    }
    let view = this.#kit.state().views[key];
    if (!view) return false;
    if (view.loading) {
      this.#held.set(key, [event]);
      return false;
    }
    const curVer = this.#frameBuffer.get(key)?.at(-1)?.version ?? view.version;
    if (event.version <= curVer) return false;
    if ((event.type === "updates" ? event.fromVersion : event.version) > curVer + 1) {
      const { locationId, sessionId } = view;
      this.#frameBuffer.delete(key);
      void this.#kit.attempt(() => this.#load(locationId, sessionId));
      return false;
    }
    const coalesce = typeof requestAnimationFrame === "function" && !this.#seeded.has(key);
    if (event.type === "update" && coalesce && isStreamingUpdate(event.update)) {
      if (this.#rafId !== undefined) {
        this.#enqueueFrame(key, [
          {
            update: event.update,
            ...(event.at !== undefined ? { at: event.at } : {}),
            version: event.version,
          },
        ]);
      } else {
        this.#setView(key, applyToView(view, event));
        this.#scheduleFrame();
      }
      return true;
    }
    if (event.type === "updates") {
      const skip = Math.max(0, curVer + 1 - event.fromVersion);
      const slice = skip > 0 ? event.updates.slice(skip) : event.updates;
      if (slice.length === 0) return false;
      const base = event.fromVersion + skip;
      if (coalesce && slice.every((r) => isStreamingUpdate(r.update))) {
        if (this.#rafId !== undefined) {
          this.#enqueueFrame(
            key,
            slice.map((r, i) => ({
              update: r.update,
              ...(r.at !== undefined ? { at: r.at } : {}),
              version: base + i,
            })),
          );
        } else {
          this.#setView(key, {
            ...view,
            conversation: applyUpdates(view.conversation, slice),
            version: event.version,
          });
          this.#scheduleFrame();
        }
        return true;
      }
      let next = this.#flushKey(key) ?? view;
      for (const [i, r] of slice.entries())
        next = this.#applyEvent(key, next, {
          type: "update",
          locationId: event.locationId,
          sessionId: event.sessionId,
          update: r.update,
          ...(r.at !== undefined ? { at: r.at } : {}),
          version: base + i,
        });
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
      if (view.conversation.turns > 0) this.#seeded.delete(key);
      else if (kind === "user_message" || kind === "user_message_chunk") {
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
    snap: SessionSnapshot,
  ): SessionView {
    let view: SessionView = {
      locationId,
      sessionId,
      conversation: snap.conversation,
      permissions: snap.permissions,
      version: snap.version,
      loading: false,
    };
    for (const e of this.#held.get(key) ?? []) {
      if (e.type === "updates") {
        if (e.fromVersion <= view.version + 1 && e.version > view.version)
          view = {
            ...view,
            conversation: applyUpdates(
              view.conversation,
              e.updates.slice(Math.max(0, view.version + 1 - e.fromVersion)),
            ),
            version: e.version,
          };
      } else if (e.version === view.version + 1) view = applyToView(view, e);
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
      if (!had || this.#recent.at(-1) !== key) this.#touch(key);
    });
  }

  #touch(key: string): void {
    this.#recent = [...this.#recent.filter((k) => k !== key), key];
    const { views, selectedLocation, selectedSession } = this.#kit.state();
    this.#recent = this.#recent.filter((k) => views[k] !== undefined);
    let over = Object.keys(views).length - this.#kit.maxViews;
    if (over <= 0) return;
    const sel =
      selectedLocation !== undefined && selectedSession !== undefined
        ? viewKey(selectedLocation, selectedSession)
        : undefined;
    const known = new Set(this.#recent);
    const candidates = [...Object.keys(views).filter((k) => !known.has(k)), ...this.#recent].filter(
      (k) => k !== sel && views[k]?.loading !== true,
    );
    const dropped = new Set<string>();
    for (const waiting of [false, true])
      for (const k of candidates) {
        if (over <= 0) break;
        if ((views[k]?.permissions.length ?? 0) > 0 === waiting) {
          dropped.add(k);
          over--;
        }
      }
    if (dropped.size === 0) return;
    for (const k of dropped) this.#clearTracking(k);
    this.#recent = this.#recent.filter((k) => !dropped.has(k));
    this.#kit.set((s) => ({
      views: Object.fromEntries(Object.entries(s.views).filter(([k]) => !dropped.has(k))),
    }));
  }

  #takeBack(key: string, view: SessionView): void {
    const ret = view.conversation.returned;
    if (!ret || view.loading) return;
    const id = returnedId(ret.prompts);
    if (!this.#kit.drafts.handled(key, id))
      this.#kit.drafts.restore(
        key,
        ret.prompts.map((p) => p.prompt),
        id,
      );
    if (ret.returnId && !this.#acks.has(ret)) {
      this.#acks.add(ret);
      void this.#kit.bridge.ackReturn(view.locationId, view.sessionId, ret.returnId).catch(() => {
        this.#acks.delete(ret);
      });
    }
  }

  async #load(loc: string, sid: string, onlyIfSelected = false): Promise<void> {
    const key = viewKey(loc, sid);
    const existing = this.#kit.state().views[key];
    const id = ++this.#loads;
    this.#latestLoad.set(key, id);
    const restoreOrDrop = (failed: boolean) => {
      this.#latestLoad.delete(key);
      this.#held.delete(key);
      if (existing && !existing.loading)
        this.#setView(key, failed ? { ...existing, loading: false, version: -1 } : existing);
      else this.#kit.set((s) => ({ views: omitKey(s.views, key) }));
    };
    const dropped = (): boolean => {
      if (this.#latestLoad.get(key) !== id) return true;
      const { selectedLocation, selectedSession } = this.#kit.state();
      if (!onlyIfSelected || (selectedLocation === loc && selectedSession === sid)) return false;
      restoreOrDrop(false);
      return true;
    };
    this.#frameBuffer.delete(key);
    this.#held.set(key, []);
    this.#setView(key, {
      locationId: loc,
      sessionId: sid,
      conversation: existing?.conversation ?? emptyConversation(),
      permissions: existing?.permissions ?? [],
      version: existing?.version ?? -1,
      loading: true,
    });
    let snap: SessionSnapshot;
    try {
      snap = await this.#kit.bridge.openSession(loc, sid);
    } catch (error) {
      if (dropped()) return;
      restoreOrDrop(true);
      throw error;
    }
    if (dropped()) return;
    this.#latestLoad.delete(key);
    this.#setView(key, this.#buildView(key, loc, sid, snap));
  }

  #checkAway(loc: string, sid: string): boolean {
    const s = this.#kit.state();
    if (s.status[loc]?.state === "connected" || s.views[viewKey(loc, sid)] !== undefined)
      return false;
    const name = s.locations.find((h) => h.id === loc)?.name ?? loc;
    this.#kit.set({ error: { key: "session.awayCannotOpen", params: { location: name } } });
    return true;
  }

  promote = async (loc: string, sid: string, options: PromoteOptions): Promise<boolean> => {
    const { state: now, set } = this.#kit;
    const key = viewKey(loc, sid);
    const commit = (view: SessionView): boolean => {
      this.#takeBack(key, view);
      options.beforeCommit?.();
      set((s) => ({
        views: { ...s.views, [key]: view },
        selectedLocation: loc,
        selectedSession: sid,
        blank: undefined,
      }));
      this.#touch(key);
      return true;
    };
    if (now().status[loc]?.state !== "connected") {
      if (!options.stillActive()) return false;
      if (options.seed !== undefined) {
        this.#seeded.add(key);
        return commit({
          locationId: loc,
          sessionId: sid,
          conversation: seedConversation(emptyConversation(), options.seed),
          permissions: [],
          version: -1,
          loading: false,
        });
      }
      const location = now().locations.find((h) => h.id === loc)?.name ?? loc;
      set({ blank: undefined, error: { key: "session.awayCannotOpen", params: { location } } });
      return false;
    }
    const id = ++this.#loads;
    this.#latestLoad.set(key, id);
    this.#frameBuffer.delete(key);
    this.#held.set(key, []);
    const settled = (): boolean => {
      const latest = this.#latestLoad.get(key);
      const active = options.stillActive();
      if (latest !== id) {
        if (latest === undefined && active) set({ blank: undefined });
        return false;
      }
      this.#latestLoad.delete(key);
      if (!active) this.#held.delete(key);
      return active;
    };
    let snap: SessionSnapshot;
    try {
      snap = await this.#kit.bridge.openSession(loc, sid);
    } catch (error) {
      if (!settled()) return false;
      this.#held.delete(key);
      set({
        selectedLocation: loc,
        selectedSession: sid,
        blank: undefined,
        error: messageOf(error),
      });
      return false;
    }
    if (!settled()) return false;
    let view = this.#buildView(key, loc, sid, snap);
    if (options.seed !== undefined && view.conversation.items.length === 0) {
      this.#seeded.add(key);
      view = { ...view, conversation: seedConversation(view.conversation, options.seed) };
    }
    return commit(view);
  };

  focus = async (
    loc: string,
    sid: string,
    locate?: "pending-permission",
  ): Promise<"focused" | "missing"> => {
    const { state, set } = this.#kit;
    if (!state().sessions[loc]?.some((s) => s.sessionId === sid && !s.archived)) {
      set({ error: { key: "session.notFound" } });
      return "missing";
    }
    if (locate !== undefined) set({ locatePermission: { locationId: loc, sessionId: sid } });
    await this.select(loc, sid);
    return "focused";
  };

  clearLocate = (): void => this.#kit.set({ locatePermission: undefined });

  select = async (loc: string, sid: string): Promise<void> => {
    if (this.#checkAway(loc, sid)) return;
    this.#kit.set({ selectedLocation: loc, selectedSession: sid, blank: undefined });
    this.#touch(viewKey(loc, sid));
    if (this.#kit.state().status[loc]?.state === "connected")
      await this.#kit.attempt(() => this.#load(loc, sid, true));
  };

  openView = async (loc: string, sid: string): Promise<boolean> => {
    if (this.#checkAway(loc, sid)) return false;
    if (this.#kit.state().status[loc]?.state !== "connected") return true;
    return (
      (await this.#kit.attempt(async () => {
        await this.#load(loc, sid);
        return true;
      })) === true
    );
  };

  async send(
    options: { steer?: boolean; via?: SendVia; target?: SessionTarget } = {},
  ): Promise<void> {
    const open = this.#target(options.target);
    if (!open) return;
    const { locationId: loc, sessionId: sid } = open;
    const { drafts, bridge, attempt, track } = this.#kit;
    const key = viewKey(loc, sid);
    const content = promptBlocks(drafts.get(key));
    if (!content) return;
    const resending = this.#resending.get(key);
    this.#resending.delete(key);
    drafts.clear(key);
    const how = {
      ...(options.steer === true ? { steer: true } : {}),
      ...(options.via !== undefined ? { via: options.via } : {}),
    };
    const sent = await attempt(async () => {
      await (Object.keys(how).length > 0
        ? bridge.prompt(loc, sid, content, how)
        : bridge.prompt(loc, sid, content));
      return true;
    });
    if (sent !== true) {
      drafts.restore(key, [content]);
      if (resending) this.#resending.set(key, resending);
    } else if (resending) {
      track("turn_resent", { edited: JSON.stringify(content) !== resending.sent });
    }
  }

  turnIntoTicket = async (session: SessionSummary): Promise<TurnIntoTicketResult> => {
    const { state, set, bridge } = this.#kit;
    const s = state();
    const fail = (
      reason: TurnIntoTicketFailure,
      error: { key: MessageKey; params?: Params },
    ): TurnIntoTicketResult => {
      set({ error });
      return { ok: false, reason };
    };
    if (s.status[session.locationId]?.state !== "connected") {
      const location =
        s.locations.find((h) => h.id === session.locationId)?.name ?? session.locationId;
      return fail("location_offline", {
        key: "session.turnIntoTicketOffline",
        params: { location },
      });
    }
    if (session.archived) {
      return fail("archived", { key: "session.turnIntoTicketArchived" });
    }
    const agentId = session.agent?.trim();
    const agents = s.agents[session.locationId];
    if (
      !agentId ||
      (agents !== undefined && !agents.some((a) => a.id === agentId && a.available))
    ) {
      return fail("no_agent", { key: "session.turnIntoTicketNoAgent" });
    }
    if (s.account?.state === "offline") {
      return fail("account_offline", { key: "session.turnIntoTicketAccountOffline" });
    }
    if (s.account !== undefined && (!s.account.open || s.account.state !== "signed-in")) {
      return fail("not_signed_in", { key: "session.turnIntoTicketSignIn" });
    }
    if (session.origin?.kind === "loop") {
      return fail("loop_session", { key: "session.turnIntoTicketLoopSession" });
    }
    if (
      s.account?.gateway?.state === "offline" ||
      s.account?.gateway?.state === "error" ||
      s.loop.connected === false
    ) {
      return fail("ticket_tool_unavailable", { key: "session.turnIntoTicketNoTool" });
    }
    try {
      await bridge.prompt(
        session.locationId,
        session.sessionId,
        [{ type: "text", text: TURN_INTO_TICKET_PROMPT }],
        { via: "button" },
      );
      return { ok: true };
    } catch (error) {
      return fail("send_failed", {
        key: "session.turnIntoTicketFailed",
        params: { reason: messageOf(error) },
      });
    }
  };

  resend = (resend: Resend, target?: SessionTarget): void => {
    const open = this.#target(target);
    if (!open) return;
    const { drafts, set, track } = this.#kit;
    const key = viewKey(open.locationId, open.sessionId);
    if (this.#resending.get(key)?.turn !== resend.turn) {
      drafts.restore(key, resend.prompts);
      this.#resending.set(key, {
        turn: resend.turn,
        sent: JSON.stringify(promptBlocks(drafts.get(key)) ?? null),
      });
      track("turn_resend_opened", { failure: resend.failure, changed: resend.changed.length > 0 });
    }
    set((s) => ({ composerFocus: s.composerFocus + 1 }));
  };

  retry = async (resend: Resend, target?: SessionTarget): Promise<boolean> => {
    const open = this.#target(target);
    if (!open || resend.busy) return false;
    const { locationId: loc, sessionId: sid } = open;
    const { state, bridge, attempt, drafts, track } = this.#kit;
    const content =
      state().status[loc]?.state === "connected" ? againBlocks(resend.prompts) : undefined;
    if (!content) return false;
    const sent = await attempt(async () => {
      await bridge.prompt(loc, sid, content, { via: "button" });
      return true;
    });
    if (sent !== true) {
      drafts.restore(viewKey(loc, sid), [content]);
      return false;
    }
    track("turn_retried", { failure: resend.failure, changed: resend.changed.length > 0 });
    return true;
  };

  searchFiles = async (query: string, target?: SessionTarget): Promise<FileSearch | undefined> => {
    if (target)
      return this.#kit.bridge
        .searchFiles(target.locationId, { sessionId: target.sessionId }, query)
        .catch(() => undefined);
    const s = this.#kit.state();
    const { selectedLocation: loc, selectedSession: sid, blank } = s;
    const where = blank
      ? blank.cwd.trim() !== "" && s.status[blank.locationId]?.capabilities?.filesInFolder === true
        ? { cwd: blank.cwd.trim() }
        : undefined
      : sid !== undefined
        ? { sessionId: sid }
        : undefined;
    const on = blank?.locationId ?? loc;
    return on && where
      ? this.#kit.bridge.searchFiles(on, where, query).catch(() => undefined)
      : undefined;
  };

  listFiles = (loc: string, sid: string, path: string): Promise<FileListing> =>
    this.#kit.bridge.listFiles(loc, sid, path);
  readFile = (
    loc: string,
    sid: string,
    path: string,
    offset?: number,
    scope?: FileReadScope,
  ): Promise<FileContent> =>
    scope === "artifact"
      ? this.#kit.bridge.readFile(loc, sid, path, offset, scope)
      : this.#kit.bridge.readFile(loc, sid, path, offset);
  docRead = (loc: string, sid: string, path: string): Promise<DocRead> =>
    this.#kit.bridge.docRead(loc, sid, path);
  docComment = (
    loc: string,
    sid: string,
    comment: { path: string; version: string; anchor: DocAnchor; intent: DocIntent; text: string },
  ): Promise<{ commentId: string }> => this.#kit.bridge.docComment(loc, sid, comment);
  docReadStored = (loc: string, documentId: string, version?: number): Promise<DocRead> =>
    this.#kit.bridge.docReadStored(loc, documentId, version);
  docCommentStored = (
    loc: string,
    comment: StoredDocCommentInput,
  ): Promise<{ commentId: string }> => this.#kit.bridge.docCommentStored(loc, comment);
  readDocument = (loc: string, documentId: string, version?: number): Promise<DocumentReadResult> =>
    this.#kit.bridge.readDocument(loc, documentId, version);
  listDocuments = (loc: string, projectKey: string): Promise<DocumentListResult> =>
    this.#kit.bridge.listDocuments(loc, projectKey);
  workspaceStatus = (loc: string, sid: string): Promise<WorkspaceStatus> =>
    this.#kit.bridge.workspaceStatus(loc, sid);
  workspaceFile = (loc: string, sid: string, path: string): Promise<WorkspacePatch> =>
    this.#kit.bridge.workspaceFile(loc, sid, path);

  dequeue = async (queueId: string, target?: SessionTarget): Promise<PromptBlock[] | undefined> => {
    const open = this.#target(target);
    if (!open) return undefined;
    const blocks = await this.#kit.attempt(() =>
      this.#kit.bridge.dequeue(open.locationId, open.sessionId, queueId),
    );
    if (blocks) this.#kit.drafts.restore(viewKey(open.locationId, open.sessionId), [blocks]);
    return blocks;
  };

  cancel = async (target?: SessionTarget): Promise<void> => {
    const open = this.#target(target);
    if (open)
      await this.#kit.attempt(() => this.#kit.bridge.cancel(open.locationId, open.sessionId));
  };

  setConfig = async (configId: string, value: string, target?: SessionTarget): Promise<void> => {
    const open = this.#target(target);
    if (open)
      await this.#kit.attempt(() =>
        this.#kit.bridge.setSessionConfig(open.locationId, open.sessionId, configId, value),
      );
  };

  rename = async (
    sid: string,
    title: string,
    where: "header" | "sidebar" = "header",
    loc = this.#kit.state().selectedLocation,
  ): Promise<string | undefined> => {
    if (!loc) return undefined;
    try {
      await this.#kit.bridge.renameSession(loc, sid, title, where);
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

  stopSubagent = async (
    childId: string,
    background: boolean,
    target?: SessionTarget,
  ): Promise<boolean | undefined> => {
    const open = this.#target(target);
    return open
      ? this.#kit.attempt(() =>
          this.#kit.bridge.stopSubagent(open.locationId, open.sessionId, childId, background),
        )
      : undefined;
  };

  archive = async (
    sid: string,
    archived: boolean,
    loc = this.#kit.state().selectedLocation,
  ): Promise<void> => {
    if (loc) await this.#kit.attempt(() => this.#kit.bridge.archiveSession(loc, sid, archived));
  };

  markRead = async (loc: string, sid: string): Promise<void> => {
    try {
      await this.#kit.bridge.markRead(loc, sid);
    } catch {}
  };

  delete = async (
    sid: string,
    loc = this.#kit.state().selectedLocation,
    discardWorktree = false,
  ): Promise<string | UnsavedWork | undefined> => {
    if (!loc) return undefined;
    try {
      const refused = discardWorktree
        ? await this.#kit.bridge.deleteSession(loc, sid, true)
        : await this.#kit.bridge.deleteSession(loc, sid);
      if (refused) return refused.unsaved;
      this.forget(loc, sid);
      return undefined;
    } catch (error) {
      return messageOf(error);
    }
  };

  forget(loc: string, sid: string): void {
    const key = viewKey(loc, sid);
    this.#kit.drafts.forget(key);
    this.#kit.sidePanels.forget(key);
    this.#kit.filesViews.forget(key);
    this.#clearTracking(key);
    this.#kit.set((s) => ({
      views: omitKey(s.views, key),
      terminals: omitKey(s.terminals, key),
      selectedSession:
        s.selectedLocation === loc && s.selectedSession === sid ? undefined : s.selectedSession,
    }));
  }

  answerPermission = async (key: string, optionId: string | "cancelled"): Promise<void> => {
    await this.#kit.attempt(() => this.#kit.bridge.answerPermission(key, optionId));
  };

  answerForm = async (key: string, answer: FormAnswer): Promise<void> => {
    await this.#kit.attempt(() => this.#kit.bridge.answerForm(key, answer));
  };
}
