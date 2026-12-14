import { type Channel, CycleClient, type PermissionAnswer } from "@cycle/client";
import type * as Proto from "@cycle/protocol";
import { CycleErrorCode } from "@cycle/protocol";
import type * as LP from "@cycle/protocol/loop";
import {
  answeredAs,
  answerFor,
  type CommandShape,
  commandPrefix,
  decide,
  kindOf,
} from "../policy.ts";
import { SessionLost, type SessionRole, type Sessions, type TurnResult } from "../types.ts";
import { errMsg } from "./forge.ts";

type Rec = Record<string, unknown>;
const CANCELLED: PermissionAnswer = { outcome: "cancelled" };
const RESOURCE_NOT_FOUND = -32002;
const MAX_SESSION_ENTRIES = 200;
const MAX_ENTRY_TEXT_CHARS = 16_000;
const MAX_TRACKED_SESSIONS = 100;
const MAX_ENDED_SESSIONS = 500;
const MAX_SETTLED_REQUESTS = 500;
const DEFAULT_READ_LIMIT = 100;
export type WorktreeClient = {
  readonly capabilities: Rec;
  worktreeVerify(params: Proto.WorktreeVerifyParams): Promise<Proto.WorktreeVerifyResult>;
  worktreeGit<P extends Proto.WorktreeGitParams>(
    params: P,
  ): Promise<Proto.WorktreeGitResultFor<P["op"]>>;
  worktreeContext<P extends Proto.WorktreeContextParams>(
    params: P,
  ): Promise<Proto.WorktreeContextResultFor<P["op"]>>;
};
export class DaemonUnavailableError extends Error {
  constructor(
    message = "daemon unavailable: the connection did not come back",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "DaemonUnavailableError";
  }
}
export type RecordEvent = (
  run: string,
  kind: string,
  data: Record<string, string | number | boolean>,
) => void | Promise<void>;
type Left = { sessionId: string; run: string; request: Rec; data: Record<string, string> };
export class LeftRequests {
  readonly #byId = new Map<string, Left>();
  readonly #settled = new Set<string>();
  leave = (requestId: string, left: Left) => {
    this.#settled.delete(requestId);
    this.#byId.set(requestId, left);
  };
  get = (requestId: string): Left | undefined => this.#byId.get(requestId);
  pendingFor(sessionId: string): Array<{ requestId: string; left: Left }> {
    const out: Array<{ requestId: string; left: Left }> = [];
    for (const [requestId, left] of this.#byId)
      if (left.sessionId === sessionId) out.push({ requestId, left });
    return out;
  }
  hasSettled = (requestId: string): boolean => this.#settled.has(requestId);
  markSettled(requestId: string): void {
    this.#settled.add(requestId);
    if (this.#settled.size > MAX_SETTLED_REQUESTS) {
      const oldest = this.#settled.values().next().value;
      if (oldest !== undefined) this.#settled.delete(oldest);
    }
  }
  settle(
    requestId: string,
    outcome: unknown,
  ): { left: Left; answer: "allow" | "deny" } | undefined {
    const left = this.#byId.get(requestId);
    if (!left) return undefined;
    this.#byId.delete(requestId);
    const answer = answeredAs(left.request, outcome);
    if (answer !== undefined) this.markSettled(requestId);
    return answer === undefined ? undefined : { left, answer };
  }
  turnStarts(sessionId: string): void {
    for (const [id, left] of this.#byId) if (left.sessionId === sessionId) this.#byId.delete(id);
  }
}
const promptText = (prompt: unknown): string =>
  Array.isArray(prompt)
    ? prompt
        .map((b) =>
          (b as { type?: string; text?: unknown }).type === "text"
            ? String((b as { text: unknown }).text)
            : "",
        )
        .join("")
    : "";
const contentText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return promptText(content);
  if (
    typeof content === "object" &&
    content !== null &&
    (content as { type?: unknown }).type === "text" &&
    typeof (content as { text?: unknown }).text === "string"
  )
    return (content as { text: string }).text;
  return "";
};
const boundText = (text: string): string =>
  text.length > MAX_ENTRY_TEXT_CHARS ? `${text.slice(0, MAX_ENTRY_TEXT_CHARS - 1)}…` : text;
const isTransportError = (e: unknown) => typeof (e as { code?: unknown } | null)?.code !== "number";
const isNotFoundError = (e: unknown) =>
  typeof e === "object" && e !== null && (e as { code?: unknown }).code === RESOURCE_NOT_FOUND;

type SessionBuffer = {
  entries: LP.LoopSessionEntry[];
  toolIndex: Map<string, number>;
  truncated: boolean;
  state: LP.LoopSessionState;
  lastSeq: number;
  nextSeq: number;
};
const requestTitleOf = (request: Rec): string => {
  if (typeof request.title === "string" && request.title !== "") return request.title;
  const call =
    (request.subject as { toolCall?: { title?: unknown } } | undefined)?.toolCall ??
    (request.toolCall as { title?: unknown } | undefined);
  return typeof call?.title === "string" ? call.title : "";
};
const toPendingPermission = (requestId: string, left: Left): LP.LoopPendingPermission => ({
  requestId,
  title: requestTitleOf(left.request),
  tool: left.data.tool || kindOf(left.request),
  ...(left.data.command !== undefined ? { command: left.data.command } : {}),
  ...(left.data.role !== undefined ? { role: left.data.role } : {}),
});
const decisionAnswer = (
  request: Rec,
  decision: LP.LoopPermissionDecision,
): PermissionAnswer | undefined =>
  answerFor(request, {
    decision: decision === "approve" ? "allow" : "deny",
    reason: "human decision",
  });
type TurnInput = Parameters<Sessions["turn"]>[2];
type TurnRuntime = {
  text: string;
  stop?: string;
  interrupted: boolean;
  daemonStopped: boolean;
  sending?: string;
};
type TurnHooks = {
  held?: boolean;
  waiting: number;
  onWaitingChange: () => void;
  finish: () => void;
};
type Turn = TurnInput & TurnRuntime & TurnHooks;
const READ_ONLY_MODES: Record<string, string> = { claude: "default", codex: "read-only" };
const READ_ONLY_ROLES = new Set(
  "qa result_doc review research research_qa triage shape shape_qa graph_planner operator".split(
    " ",
  ),
);
const NON_ACTIVITY_UPDATES: ReadonlySet<unknown> = new Set(
  "_cycle/queue_update replay_complete state_update user_message user_message_chunk notice".split(
    " ",
  ),
);
export const readOnlyMode = (role: SessionRole, agent: string): string | undefined =>
  READ_ONLY_ROLES.has(role) ? READ_ONLY_MODES[agent] : undefined;
export type SharedClientEvents = {
  update?: (sessionId: string, update: Rec, seq?: number, at?: number) => void;
  ownsSession?: (sessionId: string) => boolean;
  permission?: (
    sessionId: string,
    request: Rec,
    requestId: string | undefined,
  ) => Promise<PermissionAnswer>;
  resolved?: (sessionId: string, requestId: string | number, outcome: unknown) => void;
  connection?: (state: string) => void;
  unwatched?: (sessionId: string) => void;
};
export class SharedDaemonClient {
  readonly #client: CycleClient;
  readonly #subscribers = new Set<SharedClientEvents>();
  readonly #unclaimed = new Map<string, (answer: PermissionAnswer) => void>();
  readonly #closeListeners = new Set<() => void>();
  readonly #history = new Map<string, SessionBuffer>();
  readonly #activeTurns = new Map<string, string>();
  readonly #replaying = new Map<
    string,
    Promise<{ status: "failed"; reason: LP.LoopSessionReadFailReason; message: string } | undefined>
  >();
  #started = false;
  #closed = false;
  constructor(connect: () => Promise<Channel>, name = "auto-loop") {
    this.#client = new CycleClient({
      name,
      connect,
      events: {
        update: (sid, u, seq, at) => {
          this.#recordUpdate(sid, u as Rec, seq, at);
          if (!this.#replaying.has(sid))
            for (const sub of this.#subscribers) sub.update?.(sid, u as Rec, seq, at);
        },
        permission: async (sid, req, reqId) => {
          for (const sub of this.#subscribers)
            if (sub.ownsSession?.(sid) && sub.permission) return sub.permission(sid, req, reqId);
          if (this.#closed || this.#client.state !== "connected") return CANCELLED;
          const key = reqId ?? `${sid}:${Date.now()}:${Math.random()}`;
          return new Promise<PermissionAnswer>(
            (resolve) =>
              void this.#unclaimed.set(key, (answer) => {
                this.#unclaimed.delete(key);
                resolve(answer);
              }),
          );
        },
        resolved: (sid, reqId, outcome) => {
          this.#unclaimed.get(String(reqId))?.(CANCELLED);
          for (const sub of this.#subscribers) sub.resolved?.(sid, reqId, outcome);
        },
        connection: (state) => {
          if (state === "reconnecting" || state === "closed") {
            this.#releaseUnclaimed();
            for (const sid of [...this.#history.keys()])
              if (!this.#activeTurns.has(sid)) this.#history.delete(sid);
          }
          for (const sub of this.#subscribers) sub.connection?.(state);
        },
      },
    });
  }
  #releaseUnclaimed(): void {
    for (const resolve of [...this.#unclaimed.values()]) resolve(CANCELLED);
    this.#unclaimed.clear();
  }
  #bufferOf(sid: string): SessionBuffer {
    const existing = this.#history.get(sid);
    if (existing) {
      this.#history.delete(sid);
      this.#history.set(sid, existing);
      return existing;
    }
    if (this.#history.size >= MAX_TRACKED_SESSIONS) {
      let victim: string | undefined;
      for (const [k, v] of this.#history) {
        if (v.state !== "active") {
          victim = k;
          break;
        }
      }
      victim ??= this.#history.keys().next().value;
      if (victim !== undefined) this.#history.delete(victim);
    }
    const buf: SessionBuffer = {
      entries: [],
      toolIndex: new Map(),
      truncated: false,
      state: "idle",
      lastSeq: -1,
      nextSeq: 1,
    };
    this.#history.set(sid, buf);
    return buf;
  }
  #trimBuffer(buf: SessionBuffer): void {
    if (buf.entries.length <= MAX_SESSION_ENTRIES) return;
    const drop = buf.entries.length - MAX_SESSION_ENTRIES;
    buf.entries.splice(0, drop);
    buf.truncated = true;
    const nextIndex = new Map<string, number>();
    for (const [id, idx] of buf.toolIndex) if (idx >= drop) nextIndex.set(id, idx - drop);
    buf.toolIndex = nextIndex;
  }
  #recordUpdate(sid: string, update: Rec, seq?: number, at?: number): void {
    const kind = update.sessionUpdate;
    if (typeof kind !== "string" || kind === "replay_complete") return;
    if (!this.#history.has(sid) && !this.#activeTurns.has(sid) && !this.#replaying.has(sid)) return;
    const buf = this.#bufferOf(sid);
    if (typeof seq === "number" && seq >= 0) {
      if (seq <= buf.lastSeq) return;
      buf.lastSeq = seq;
    }
    const iso = typeof at === "number" ? new Date(at).toISOString() : undefined;
    const entrySeq = typeof seq === "number" && seq >= 0 ? seq : buf.nextSeq++;
    if (entrySeq >= buf.nextSeq) buf.nextSeq = entrySeq + 1;
    const pushEntry = (entry: LP.LoopSessionEntry) => {
      buf.entries.push(entry);
      this.#trimBuffer(buf);
    };
    if (kind === "state_update") {
      if (update.state === "running" || update.state === "busy") buf.state = "active";
      else if (update.state === "idle")
        buf.state = typeof update.stopReason === "string" ? "ended" : "idle";
      return;
    }
    if (kind === "user_message" || kind === "user_message_chunk") {
      const text = contentText(update.content);
      if (!text) return;
      const last = buf.entries[buf.entries.length - 1];
      if (kind === "user_message_chunk" && last?.kind === "user") {
        last.text = boundText(last.text + text);
        return;
      }
      pushEntry({
        seq: entrySeq,
        kind: "user",
        text: boundText(text),
        ...(iso ? { at: iso } : {}),
      });
      return;
    }
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const text = contentText(update.content);
      if (!text) return;
      const entryKind = kind === "agent_message_chunk" ? "assistant" : "thought";
      const last = buf.entries[buf.entries.length - 1];
      if (last?.kind === entryKind) {
        last.text = boundText(last.text + text);
        return;
      }
      pushEntry({
        seq: entrySeq,
        kind: entryKind,
        text: boundText(text),
        ...(iso ? { at: iso } : {}),
      });
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const toolId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
      const title = typeof update.title === "string" ? update.title : undefined;
      const toolKind = typeof update.kind === "string" ? update.kind : undefined;
      const status = typeof update.status === "string" ? update.status : undefined;
      const text = contentText(update.content);
      const existingIdx = toolId !== undefined ? buf.toolIndex.get(toolId) : undefined;
      const existing = existingIdx !== undefined ? buf.entries[existingIdx] : undefined;
      if (existing) {
        if (title !== undefined) existing.title = title;
        if (toolKind !== undefined) existing.toolKind = toolKind;
        if (status !== undefined) existing.status = status;
        if (text) existing.text = boundText(text);
        return;
      }
      const entry: LP.LoopSessionEntry = {
        seq: entrySeq,
        kind: "tool",
        text: boundText(text || title || ""),
        ...(title !== undefined ? { title } : {}),
        ...(toolKind !== undefined ? { toolKind } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(iso ? { at: iso } : {}),
      };
      pushEntry(entry);
      if (toolId !== undefined) buf.toolIndex.set(toolId, buf.entries.length - 1);
      return;
    }
    if (kind === "notice") {
      const text =
        typeof update.text === "string"
          ? update.text
          : typeof update.message === "string"
            ? update.message
            : "";
      if (text)
        pushEntry({
          seq: entrySeq,
          kind: "notice",
          text: boundText(text),
          ...(iso ? { at: iso } : {}),
        });
    }
  }
  beginTurn(sessionId: string, cwd = ""): void {
    this.#activeTurns.set(sessionId, cwd);
  }
  endTurn(sessionId: string): void {
    this.#activeTurns.delete(sessionId);
  }
  async waitForReplay(sessionId: string): Promise<void> {
    const inflight = this.#replaying.get(sessionId);
    if (inflight) await inflight.catch(() => {});
  }
  sessionState(sessionId: string): LP.LoopSessionState | undefined {
    return this.#history.get(sessionId)?.state;
  }
  #replaySession(
    sessionId: string,
  ): Promise<
    { status: "failed"; reason: LP.LoopSessionReadFailReason; message: string } | undefined
  > {
    const inflight = this.#replaying.get(sessionId);
    if (inflight) return inflight;
    const task = (async () => {
      const turnCwd = this.#activeTurns.get(sessionId);
      this.#client.unwatch(sessionId);
      try {
        await this.#client.watch(sessionId, turnCwd ?? "");
        return undefined;
      } catch (err) {
        if (isNotFoundError(err))
          return {
            status: "failed" as const,
            reason: "session_not_found" as const,
            message: "session not found",
          };
        if (isTransportError(err) || this.#client.state !== "connected")
          return {
            status: "failed" as const,
            reason: "executor_offline" as const,
            message: errMsg(err),
          };
        throw err;
      } finally {
        if (!this.#activeTurns.has(sessionId)) {
          this.#client.unwatch(sessionId);
          for (const sub of this.#subscribers) sub.unwatched?.(sessionId);
        }
        this.#replaying.delete(sessionId);
      }
    })();
    this.#replaying.set(sessionId, task);
    return task;
  }
  async readSessionHistory(
    sessionId: string,
    limit = DEFAULT_READ_LIMIT,
  ): Promise<
    | {
        status: "ok";
        state: LP.LoopSessionState;
        entries: LP.LoopSessionEntry[];
        truncated: boolean;
      }
    | { status: "failed"; reason: LP.LoopSessionReadFailReason; message: string }
  > {
    if (this.#client.state !== "connected")
      return { status: "failed", reason: "executor_offline", message: "executor is offline" };
    if (!this.#history.has(sessionId)) {
      const failed = await this.#replaySession(sessionId);
      if (failed) return failed;
    }
    const buf = this.#history.get(sessionId);
    if (buf) {
      this.#history.delete(sessionId);
      this.#history.set(sessionId, buf);
    }
    const all = buf?.entries ?? [];
    const cap = Math.max(1, Math.min(limit, MAX_SESSION_ENTRIES));
    const entries = all.length > cap ? all.slice(all.length - cap) : [...all];
    const truncated = Boolean(buf?.truncated) || all.length > cap;
    return { status: "ok", state: buf?.state ?? "ended", entries, truncated };
  }
  get client(): CycleClient {
    return this.#client;
  }
  get state(): string {
    return this.#client.state;
  }
  get capabilities(): Rec {
    return this.#client.capabilities;
  }
  start(): Promise<void> {
    this.#started = true;
    return this.#client.start();
  }
  startInBackground(): void {
    if (this.#started || this.#closed || this.#client.state === "connected") return;
    this.#started = true;
    void (async () => {
      while (!this.#closed)
        try {
          await this.#client.start();
          return;
        } catch {
          if (this.#closed) return;
          await new Promise<void>((resolve) => {
            const onClose = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              this.#closeListeners.delete(onClose);
              resolve();
            }, 50);
            timer.unref?.();
            this.#closeListeners.add(onClose);
          });
        }
    })();
  }
  subscribe(events: SharedClientEvents): () => void {
    this.#subscribers.add(events);
    return () => void this.#subscribers.delete(events);
  }
  async close(): Promise<void> {
    this.#closed = true;
    for (const fn of this.#closeListeners) fn();
    this.#closeListeners.clear();
    this.#releaseUnclaimed();
    this.#activeTurns.clear();
    this.#history.clear();
    this.#subscribers.clear();
    await this.#client.close();
  }
}
type PluginsLookup = (role: SessionRole) => readonly string[] | undefined;
type SessionHooks = {
  onWaiting: (sessionId: string, title: string) => void;
  record: RecordEvent;
  onPermissionResolved: ((sessionId: string) => void) | undefined;
  projectKey: string | undefined;
  pluginsOf: PluginsLookup;
  devAllow: readonly CommandShape[];
};
export class DaemonSessions implements Sessions {
  readonly #shared: SharedDaemonClient;
  readonly #ownsShared: boolean;
  readonly #client: CycleClient;
  readonly #unsubscribe: () => void;
  readonly #hooks: SessionHooks;
  readonly #turns = new Map<string, Turn>();
  readonly #watched = new Set<string>();
  readonly #stateListeners = new Set<(state: string) => void>();
  readonly #waiters = new Map<string, (answer: PermissionAnswer) => void>();
  readonly #waiterSession = new Map<string, string>();
  readonly #left = new LeftRequests();
  readonly #ended = new Set<string>();
  readonly #cancelledBySupervisor = new Set<string>();
  #disconnects = 0;
  #queue: Promise<void> = Promise.resolve();
  constructor(
    target: SharedDaemonClient | (() => Promise<Channel>),
    onWaiting: (sessionId: string, title: string) => void,
    record: RecordEvent = () => {},
    onPermissionResolved?: (sessionId: string) => void,
    projectKey?: string,
    pluginsOf: PluginsLookup = () => undefined,
    _workspaceMode?: "daemon",
    devAllow: readonly CommandShape[] = [],
  ) {
    this.#ownsShared = !(target instanceof SharedDaemonClient);
    this.#shared = target instanceof SharedDaemonClient ? target : new SharedDaemonClient(target);
    this.#client = this.#shared.client;
    this.#hooks = { onWaiting, record, onPermissionResolved, projectKey, pluginsOf, devAllow };
    this.#unsubscribe = this.#shared.subscribe({
      update: (sid, u) => this.#update(sid, u),
      ownsSession: (sid) => this.#ownsShared || this.#turns.has(sid),
      permission: (sid, req, reqId) => this.#permission(sid, req, reqId),
      resolved: (sid, reqId, outcome) => {
        const key = String(reqId);
        const settled = this.#left.settle(key, outcome);
        if (settled)
          this.#emit(settled.left.run, "permission_answered", {
            ...settled.left.data,
            answer: settled.answer,
          });
        const waiter = this.#waiters.get(key);
        this.#waiterSession.delete(key);
        waiter?.(CANCELLED);
        const turn = this.#turns.get(sid);
        if (turn && turn.waiting === 0) this.#hooks.onPermissionResolved?.(sid);
      },
      connection: (state) => {
        if (state === "reconnecting" || state === "closed") this.#disconnects += 1;
        for (const fn of this.#stateListeners) fn(state);
      },
      unwatched: (sid) => {
        this.#watched.delete(sid);
      },
    });
  }
  get connected(): boolean {
    return this.#client.state === "connected";
  }
  async start(): Promise<void> {
    if (this.#ownsShared) await this.#client.start();
    else this.#shared.startInBackground();
  }
  async cancel(sessionId: string): Promise<boolean> {
    if (!this.#turns.has(sessionId)) return false;
    this.#cancelledBySupervisor.add(sessionId);
    await this.#client.cancel(sessionId).catch(() => {});
    return true;
  }
  async delete(sessionId: string): Promise<void> {
    await this.#connected();
    await this.#client.delete(sessionId);
  }
  async updatePending(): Promise<string | null> {
    if (this.#client.state !== "connected") return null;
    return (await this.#client.readDaemonUpdate().catch(() => undefined))?.pending?.version ?? null;
  }
  async close(): Promise<void> {
    this.#unsubscribe();
    if (this.#ownsShared) await this.#shared.close();
    for (const fn of this.#stateListeners) fn("closed");
    this.#stateListeners.clear();
  }
  get worktreeClient(): WorktreeClient {
    const client = this.#client;
    return {
      get capabilities() {
        return client.capabilities;
      },
      worktreeVerify: (p) => this.#runWorktreeCall(() => client.worktreeVerify(p)),
      worktreeGit: (p) => this.#runWorktreeCall(() => client.worktreeGit(p)),
      worktreeContext: (p) => this.#runWorktreeCall(() => client.worktreeContext(p)),
    };
  }
  async #runWorktreeCall<T>(fn: () => Promise<T>): Promise<T> {
    await this.#connected();
    const before = this.#disconnects;
    try {
      return await fn();
    } catch (err) {
      if (err instanceof DaemonUnavailableError) throw err;
      if (
        isTransportError(err) &&
        (this.#disconnects !== before ||
          this.#client.state !== "connected" ||
          (await this.#connectionDropped(before)))
      )
        throw new DaemonUnavailableError(errMsg(err), { cause: err });
      throw err;
    }
  }
  #emit(run: string, kind: string, data: Record<string, string>): void {
    this.#queue = this.#queue
      .then(() => this.#hooks.record(run, kind, data))
      .catch((e) => console.error(`could not record ${kind} for ${run}: ${String(e)}`));
  }
  #update(sessionId: string, update: Rec): void {
    const turn = this.#turns.get(sessionId);
    if (!turn) return;
    if (update.sessionUpdate === "agent_message_chunk") {
      const c = update.content as { type?: string; text?: string } | undefined;
      if (c?.type === "text" && typeof c.text === "string") turn.text += c.text;
    } else if (update.sessionUpdate === "_cycle/queue_update") {
      const entries = Array.isArray(update.entries) ? (update.entries as Rec[]) : [];
      if (
        turn.sending !== undefined &&
        entries.some((e) => e.hold === "update" && promptText(e.prompt) === turn.sending)
      )
        turn.held = true;
    } else if (
      update.sessionUpdate === "state_update" &&
      update.state === "idle" &&
      typeof update.stopReason === "string"
    ) {
      turn.stop = update.stopReason;
      turn.daemonStopped =
        (update.error as { code?: unknown } | undefined)?.code === CycleErrorCode.DaemonStopped;
      turn.interrupted = turn.daemonStopped || this.#cancelledBySupervisor.delete(sessionId);
      turn.finish();
      return;
    }
    if (turn.waiting === 0 && !NON_ACTIVITY_UPDATES.has(update.sessionUpdate)) turn.onActivity?.();
  }
  async #permission(sessionId: string, request: Rec, requestId?: string) {
    const [turn, key] = [this.#turns.get(sessionId), requestId ?? `${sessionId}:${Date.now()}`];
    const bump = (counted: boolean, delta: number) => {
      if (counted && turn) {
        turn.waiting += delta;
        turn.onWaitingChange();
      }
    };
    const wait = (counted: boolean) =>
      new Promise<PermissionAnswer>((resolve) => {
        bump(counted, 1);
        this.#waiterSession.set(key, sessionId);
        this.#waiters.set(key, (a) => {
          this.#waiters.delete(key);
          this.#waiterSession.delete(key);
          bump(counted, -1);
          resolve(a);
        });
      });
    if (!turn) return wait(false);
    const plugins = this.#hooks.pluginsOf(turn.role);
    const verdict = decide(request, {
      role: turn.role,
      worktree: turn.worktree,
      ...(turn.readRoots !== undefined ? { readRoots: turn.readRoots } : {}),
      ...(plugins !== undefined ? { plugins } : {}),
      ...(this.#hooks.devAllow.length > 0 ? { devAllow: this.#hooks.devAllow } : {}),
    });
    const [answer, command] = [answerFor(request, verdict), commandPrefix(request, turn.role)];
    const data = {
      role: turn.role,
      tool: kindOf(request),
      ...(command !== undefined ? { command } : {}),
    };
    const reason =
      data.tool === "other" && / request$/.test(verdict.reason)
        ? "a request of an unrecognized kind"
        : verdict.reason;
    if (verdict.decision !== "allow")
      this.#emit(turn.run, "permission_requested", { ...data, decision: verdict.decision, reason });
    if (answer !== undefined) return answer;
    if (requestId !== undefined)
      this.#left.leave(requestId, { sessionId, run: turn.run, request, data });
    this.#hooks.onWaiting(sessionId, typeof request.title === "string" ? request.title : "");
    return wait(true);
  }
  waitingIn(sessionId: string): number {
    return this.#turns.get(sessionId)?.waiting ?? 0;
  }
  hasSession(sessionId: string): boolean {
    return (
      this.#turns.has(sessionId) ||
      this.#watched.has(sessionId) ||
      this.#ended.has(sessionId) ||
      this.#left.pendingFor(sessionId).length > 0
    );
  }
  pendingPermissions(sessionId: string): LP.LoopPendingPermission[] {
    return this.#left
      .pendingFor(sessionId)
      .filter(({ requestId }) => this.#waiters.has(requestId))
      .map(({ requestId, left }) => toPendingPermission(requestId, left));
  }
  async readSession(
    sessionId: string,
    opts: { limit?: number } = {},
  ): Promise<LP.LoopSessionGetResult> {
    const history = await this.#shared.readSessionHistory(sessionId, opts.limit);
    if (history.status === "failed") return history;
    const pendingPermissions = this.pendingPermissions(sessionId);
    const state: LP.LoopSessionState =
      pendingPermissions.length > 0
        ? "waiting"
        : this.#turns.has(sessionId)
          ? "active"
          : this.#ended.has(sessionId)
            ? "ended"
            : history.state === "idle"
              ? "ended"
              : history.state;
    return {
      status: "ok",
      sessionId,
      state,
      entries: history.entries,
      truncated: history.truncated,
      pendingPermissions,
    };
  }
  async answerPermission(
    sessionId: string,
    requestId: string,
    decision: LP.LoopPermissionDecision,
    actor?: string,
  ): Promise<LP.LoopSessionPermissionAnswerResult> {
    if (this.#client.state !== "connected")
      return { status: "failed", reason: "executor_offline", message: "executor is offline" };
    if (this.#left.hasSettled(requestId))
      return {
        status: "failed",
        reason: "already_answered",
        message: "permission request was already answered",
      };
    const waiter = this.#waiters.get(requestId);
    const left = this.#left.get(requestId);
    if (!waiter || !left || left.sessionId !== sessionId) {
      const ended =
        this.#ended.has(sessionId) ||
        (!this.#turns.has(sessionId) &&
          (this.#watched.has(sessionId) || this.#shared.sessionState(sessionId) === "ended"));
      if (ended)
        return { status: "failed", reason: "session_ended", message: "session has already ended" };
      return { status: "failed", reason: "not_found", message: "pending permission not found" };
    }
    const answer = decisionAnswer(left.request, decision);
    if (answer === undefined)
      return {
        status: "failed",
        reason: "not_found",
        message: "no matching option for permission decision",
      };
    this.#waiters.delete(requestId);
    this.#waiterSession.delete(requestId);
    const settled = this.#left.settle(requestId, answer);
    if (settled) {
      this.#emit(settled.left.run, "permission_answered", {
        ...settled.left.data,
        answer: settled.answer,
        ...(actor !== undefined && actor !== "" ? { actor } : {}),
      });
    } else {
      this.#left.markSettled(requestId);
    }
    waiter(answer);
    const turn = this.#turns.get(sessionId);
    if (turn && turn.waiting === 0) this.#hooks.onPermissionResolved?.(sessionId);
    return { status: "ok", sessionId, requestId, decision };
  }
  #markEnded(sessionId: string): void {
    this.#ended.delete(sessionId);
    this.#ended.add(sessionId);
    if (this.#ended.size > MAX_ENDED_SESSIONS) {
      const oldest = this.#ended.values().next().value;
      if (oldest !== undefined) this.#ended.delete(oldest);
    }
  }
  async create(input: Parameters<Sessions["create"]>[0]) {
    await this.#connected();
    const { projectKey } = this.#hooks;
    const originRole: Exclude<SessionRole, "result_doc"> =
      input.role === "result_doc" ? "qa" : input.role;
    const origin = {
      kind: "loop" as const,
      role: originRole,
      ...(projectKey !== undefined ? { project: projectKey } : {}),
      ...(input.run !== undefined ? { run: input.run } : {}),
    };
    const start: Record<string, string> = {
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
    };
    const created = await this.#client
      .createSession({
        cwd: input.cwd,
        agent: input.agent,
        origin,
        ...(Object.keys(start).length > 0 ? { config: start } : {}),
        ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
        ...(input.plugins !== undefined ? { plugins: input.plugins } : {}),
      })
      .catch((err: unknown) => {
        if (Object.keys(start).length === 0) throw err;
        const what = Object.entries(start)
          .map(([k, v]) => `${k} ${v}`)
          .join(", ");
        throw new Error(`could not set ${what} for the ${input.role} session: ${errMsg(err)}`);
      });
    const [{ sessionId }, mode, configs] = [
      created,
      readOnlyMode(input.role, input.agent),
      [] as [string, string][],
    ];
    if (mode !== undefined) configs.push(["mode", mode]);
    try {
      for (const [k, v] of configs) await this.#client.setConfig(sessionId, k, v);
    } catch (err) {
      await this.#client.delete(sessionId).catch(() => {});
      const what = configs.map(([k, v]) => `${k} ${v}`).join(", ");
      throw new Error(`could not set ${what} for the ${input.role} session: ${errMsg(err)}`);
    }
    let [cwd, branch] = [input.cwd, null as string | null];
    if (input.worktree !== undefined) {
      if (!created.worktree) {
        await this.#client.delete(sessionId).catch(() => {});
        throw new Error(
          `the daemon did not return a worktree path for ${input.worktree.name} (upgrade daemon)`,
        );
      }
      [cwd, branch] = [created.worktree.path, created.worktree.branch ?? null];
    }
    await this.#client.rename(sessionId, input.title).catch(() => {});
    return { sessionId, cwd, branch };
  }
  #waitForState(pred: (state: string) => boolean, limitMs: number): Promise<boolean> {
    if (pred(this.#client.state)) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        this.#stateListeners.delete(listener);
        resolve(ok);
      };
      const listener = (s: string) => {
        if (pred(s)) done(true);
      };
      const timer = setTimeout(() => done(pred(this.#client.state)), limitMs);
      timer.unref?.();
      this.#stateListeners.add(listener);
    });
  }
  async #connected(limitMs = 120_000): Promise<void> {
    const state = () => this.#client.state;
    if (state() === "connected") return;
    if (state() !== "closed")
      await this.#waitForState((s) => s === "connected" || s === "closed", limitMs);
    if (state() !== "connected") throw new DaemonUnavailableError();
  }
  #connectionDropped = (before?: number) =>
    this.#waitForState(
      (s) => s !== "connected" || (before !== undefined && this.#disconnects !== before),
      1_000,
    );
  async #send(sessionId: string, prompt: string): Promise<void> {
    const [content, turn] = [[{ type: "text" as const, text: prompt }], this.#turns.get(sessionId)];
    if (turn) [turn.sending, turn.held] = [prompt, false];
    try {
      await this.#client.prompt(sessionId, content);
      return;
    } catch (err) {
      if (!isTransportError(err) || !(await this.#connectionDropped()))
        throw new SessionLost(String(err));
    }
    try {
      await this.#connected();
      if (turn?.held === true) return;
      await this.#client.prompt(sessionId, content);
    } catch (err) {
      throw new SessionLost(String(err));
    }
  }
  async turn(sessionId: string, prompt: string, context: TurnInput): Promise<TurnResult> {
    await this.#connected();
    this.#shared.beginTurn(sessionId, context.worktree);
    try {
      await this.#shared.waitForReplay(sessionId);
      if (!this.#watched.has(sessionId)) {
        await this.#client.watch(sessionId, context.worktree);
        this.#watched.add(sessionId);
      }
    } catch (e) {
      this.#shared.endTurn(sessionId);
      throw new SessionLost(String(e));
    }
    let [finished, timedOut, remainingMs, armedAt] = [
      false,
      false,
      Math.max(0, context.timeoutMs),
      0,
    ];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const disarm = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = undefined;
      remainingMs = Math.max(0, remainingMs - (Date.now() - armedAt));
    };
    const arm = () => {
      if (finished || timedOut || timer) return;
      armedAt = Date.now();
      timer = setTimeout(() => {
        timer = undefined;
        if (finished || timedOut) return;
        timedOut = true;
        void this.#client.cancel(sessionId).catch(() => {});
      }, remainingMs);
    };
    let finish = () => {};
    const ended = new Promise<void>((resolve) => {
      finish = () => {
        finished = true;
        disarm();
        resolve();
      };
    });
    const turn: Turn = {
      ...context,
      text: "",
      interrupted: false,
      daemonStopped: false,
      waiting: 0,
      onWaitingChange: () => (turn.waiting > 0 ? disarm() : arm()),
      finish,
    };
    this.#ended.delete(sessionId);
    this.#left.turnStarts(sessionId);
    this.#turns.set(sessionId, turn);
    arm();
    try {
      await this.#send(sessionId, prompt);
      await ended;
      if (turn.daemonStopped) await this.#waitForState((s) => s !== "connected", 5_000);
      await this.#connected();
      return {
        stopReason: turn.stop ?? "error",
        text: turn.text,
        timedOut,
        ...(turn.interrupted ? { interrupted: true } : {}),
      };
    } finally {
      disarm();
      this.#turns.delete(sessionId);
      this.#shared.endTurn(sessionId);
      this.#markEnded(sessionId);
      for (const [reqId, sid] of [...this.#waiterSession]) {
        if (sid === sessionId) {
          const w = this.#waiters.get(reqId);
          this.#waiters.delete(reqId);
          this.#waiterSession.delete(reqId);
          w?.(CANCELLED);
        }
      }
      this.#cancelledBySupervisor.delete(sessionId);
    }
  }
}
