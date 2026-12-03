import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type { SessionRow } from "@cycle/client";
import {
  type Attention,
  applyUpdates,
  attentionOf,
  emptyConversation,
  type SessionEnvironmentSummary,
  type SessionOrigin,
  type SessionSnapshot,
  type SessionSummary,
  type WorktreeSummary,
} from "@cycle/ui";
import type { Pending, PendingStore } from "./pending.ts";
import type { Connection, Runtime } from "./runtime.ts";

export type AttentionNotice = {
  locationId: string;
  locationName: string;
  session: SessionSummary;
  kind: Attention;
};

export type AttentionRound = { locationId: string; notices: AttentionNotice[] };

export type AttentionSink = {
  notify: (round: AttentionRound) => void;
  dismiss: (locationId: string, sessionIds: string[]) => void;
};

export type WatchedEntry = { update: SessionUpdate; at?: number };

export type Watched = {
  entries: WatchedEntry[];
  replaying: boolean;
  pending: Map<string, Pending>;
  version: number;
  codeModeCalls: Set<string>;
};

export const emptyWatched = (): Watched => ({
  entries: [],
  replaying: true,
  pending: new Map(),
  version: 0,
  codeModeCalls: new Set(),
});

type ChunkDescriptor = {
  key: string;
  text: string;
  build: (text: string) => SessionUpdate;
};

const MESSAGE_CHUNKS = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "user_message_chunk",
]);

const chunkOf = (update: unknown): ChunkDescriptor | undefined => {
  if (typeof update !== "object" || update === null) return undefined;
  const u = update as Record<string, unknown>;
  const kind = u.sessionUpdate;
  if (typeof kind !== "string") return undefined;
  if (MESSAGE_CHUNKS.has(kind) && typeof u.messageId === "string" && Object.keys(u).length === 3) {
    const c = u.content as Record<string, unknown> | null | undefined;
    if (
      typeof c === "object" &&
      c !== null &&
      !Array.isArray(c) &&
      c.type === "text" &&
      typeof c.text === "string" &&
      Object.keys(c).length === 2
    ) {
      const messageId = u.messageId;
      return {
        key: `${kind}:${messageId}`,
        text: c.text,
        build: (text) =>
          ({ sessionUpdate: kind, messageId, content: { type: "text", text } }) as SessionUpdate,
      };
    }
    return undefined;
  }
  if (
    kind === "tool_call_content_chunk" &&
    typeof u.toolCallId === "string" &&
    Object.keys(u).length === 3
  ) {
    const outer = u.content as Record<string, unknown> | null | undefined;
    const inner =
      typeof outer === "object" && outer !== null && !Array.isArray(outer)
        ? (outer.content as Record<string, unknown> | null | undefined)
        : undefined;
    if (
      outer?.type === "content" &&
      Object.keys(outer).length === 2 &&
      typeof inner === "object" &&
      inner !== null &&
      !Array.isArray(inner) &&
      inner.type === "text" &&
      typeof inner.text === "string" &&
      Object.keys(inner).length === 2
    ) {
      const toolCallId = u.toolCallId;
      return {
        key: `tool:${toolCallId}`,
        text: inner.text,
        build: (text) =>
          ({
            sessionUpdate: "tool_call_content_chunk",
            toolCallId,
            content: { type: "content", content: { type: "text", text } },
          }) as SessionUpdate,
      };
    }
    return undefined;
  }
  if (
    kind === "_cycle/child_update" &&
    typeof u.childId === "string" &&
    Object.keys(u).length === 3
  ) {
    const nested = chunkOf(u.update);
    if (nested === undefined) return undefined;
    const childId = u.childId;
    return {
      key: `child:${childId}:${nested.key}`,
      text: nested.text,
      build: (text) =>
        ({
          sessionUpdate: "_cycle/child_update",
          childId,
          update: nested.build(text),
        }) as unknown as SessionUpdate,
    };
  }
  return undefined;
};

const validAt = (at: number | undefined): number | undefined =>
  at !== undefined && Number.isFinite(at) && at > 0 ? at : undefined;

const appendWatchedEntry = (
  entries: WatchedEntry[],
  update: SessionUpdate,
  at: number | undefined,
): void => {
  const cur = chunkOf(update);
  const last = entries.at(-1);
  if (cur !== undefined && last !== undefined) {
    const prev = chunkOf(last.update);
    if (prev?.key === cur.key) {
      const tCur = validAt(at);
      const tLast = validAt(last.at);
      if (tCur === tLast) {
        entries[entries.length - 1] = {
          update: cur.build(prev.text + cur.text),
          ...(tCur !== undefined ? { at: tCur } : {}),
        };
        return;
      }
      if (entries.length >= 2 && chunkOf(entries[entries.length - 2]?.update)?.key === cur.key) {
        const mergedAt = tCur ?? tLast;
        entries[entries.length - 1] = {
          update: cur.build(prev.text + cur.text),
          ...(mergedAt !== undefined ? { at: mergedAt } : {}),
        };
        return;
      }
    }
  }
  entries.push({ update, ...(at !== undefined ? { at } : {}) });
};

const ORIGIN_ROLES = new Set([
  "dev",
  "qa",
  "review",
  "research",
  "research_qa",
  "triage",
  "shape",
  "shape_qa",
  "graph_planner",
  "operator",
]);

const sessionOriginOf = (value: unknown): { origin?: SessionOrigin } => {
  if (typeof value !== "object" || value === null) return {};
  const { kind, project, run, role } = value as Record<string, unknown>;
  if (kind !== "loop") return {};
  return {
    origin: {
      kind: "loop",
      ...(typeof project === "string" && project.length > 0 ? { project } : {}),
      ...(typeof run === "string" && run.length > 0 ? { run } : {}),
      ...(typeof role === "string" && ORIGIN_ROLES.has(role)
        ? { role: role as NonNullable<SessionOrigin["role"]> }
        : {}),
    },
  };
};

const worktreeSummaryOf = (value: unknown): { worktree?: WorktreeSummary } => {
  if (typeof value !== "object" || value === null) return {};
  const { root, path, branch, managed, setupFailed } = value as Record<string, unknown>;
  if (typeof root !== "string" || typeof path !== "string") return {};
  return {
    worktree: {
      root,
      path,
      managed: managed === true,
      ...(typeof branch === "string" ? { branch } : {}),
      ...(typeof setupFailed === "string" ? { setupFailed } : {}),
    },
  };
};

const environmentSummaryOf = (value: unknown): { environment?: SessionEnvironmentSummary } => {
  if (typeof value !== "object" || value === null) return {};
  const { id, name, variableNames, secretNames, actions } = value as Record<string, unknown>;
  if (typeof id !== "string" || typeof name !== "string") return {};
  const names = Array.isArray(variableNames)
    ? variableNames.filter((v): v is string => typeof v === "string")
    : [];
  const secrets = Array.isArray(secretNames)
    ? secretNames.filter((v): v is string => typeof v === "string")
    : [];
  const shown = Array.isArray(actions)
    ? actions.flatMap((a): SessionEnvironmentSummary["actions"] => {
        if (typeof a !== "object" || a === null) return [];
        const { id: actionId, name: actionName, icon } = a as Record<string, unknown>;
        if (typeof actionId !== "string" || typeof actionName !== "string") return [];
        return [{ id: actionId, name: actionName, ...(typeof icon === "string" ? { icon } : {}) }];
      })
    : [];
  return { environment: { id, name, variableNames: names, secretNames: secrets, actions: shown } };
};

export const sessionSummary = (locationId: string, row: SessionRow): SessionSummary => {
  const meta = (row._meta ?? {}) as Record<string, unknown>;
  return {
    locationId,
    sessionId: row.sessionId,
    cwd: row.cwd,
    ...(typeof meta.title === "string" ? { title: meta.title } : {}),
    archived: meta["cycle/archived"] === true,
    agent: String(meta["cycle/agent"] ?? ""),
    state: (meta["cycle/state"] as SessionSummary["state"]) ?? "stopped",
    lastSeq: Number(meta["cycle/lastSeq"] ?? 0),
    ...(typeof meta["cycle/unread"] === "boolean" ? { unread: meta["cycle/unread"] } : {}),
    ...(typeof meta["cycle/background"] === "number"
      ? { background: meta["cycle/background"] }
      : {}),
    ...(Array.isArray(meta["cycle/backgroundUnknown"])
      ? {
          unknownBackground: meta["cycle/backgroundUnknown"].filter(
            (id): id is string => typeof id === "string",
          ),
        }
      : {}),
    ...(typeof row.updatedAt === "string" ? { updatedAt: row.updatedAt } : {}),
    ...(typeof meta["cycle/config"] === "object" && meta["cycle/config"] !== null
      ? { config: meta["cycle/config"] as Record<string, string> }
      : {}),
    ...environmentSummaryOf(meta["cycle/environment"]),
    ...worktreeSummaryOf(meta["cycle/worktree"]),
    ...sessionOriginOf(meta["cycle/origin"]),
    ...(typeof meta["cycle/artifactDir"] === "string" && meta["cycle/artifactDir"] !== ""
      ? { artifactDir: meta["cycle/artifactDir"] }
      : {}),
  };
};

export class SessionWatcher {
  readonly #runtime: Runtime;
  readonly #pending: PendingStore;

  constructor(runtime: Runtime, pending: PendingStore) {
    this.#runtime = runtime;
    this.#pending = pending;
  }

  async refresh(
    locationId: string,
    connection: Connection,
    afterOutage = false,
  ): Promise<SessionSummary[]> {
    const runtime = this.#runtime;
    const asked = ++connection.asked;
    const sessions: SessionSummary[] = [];
    let pages = 0;
    for await (const page of connection.client.sessionPages()) {
      pages++;
      for (const row of page.sessions) sessions.push(sessionSummary(locationId, row));
      if (
        pages === 1 &&
        page.hasMore &&
        !connection.listed &&
        asked === connection.asked &&
        !runtime.hasListed(locationId) &&
        runtime.isCurrent(locationId, connection)
      ) {
        runtime.emit({ type: "sessions", locationId, sessions: [...sessions] });
      }
    }
    if (asked < connection.applied) return connection.sessions;
    connection.applied = asked;
    if (!runtime.isCurrent(locationId, connection)) return sessions;
    const before = new Map(connection.sessions.map((s) => [s.sessionId, s]));
    const first = !connection.listed;
    if (first) runtime.track("session_list_loaded", { pages });
    connection.listed = true;
    connection.sessions = sessions;
    runtime.keepSessions(locationId, sessions);
    runtime.emit({ type: "sessions", locationId, sessions });
    this.#tell(locationId, before, sessions, afterOutage, first);
    return sessions;
  }

  #tell(
    locationId: string,
    before: ReadonlyMap<string, SessionSummary>,
    sessions: readonly SessionSummary[],
    afterOutage: boolean,
    first: boolean,
  ): void {
    const attention = this.#runtime.options.attention;
    const locationName = this.#runtime.nameOf(locationId);
    const notices: AttentionNotice[] = [];
    for (const session of sessions) {
      const was =
        before.get(session.sessionId) ??
        (first
          ? undefined
          : {
              ...session,
              state: session.unread === true ? ("running" as const) : ("idle" as const),
            });
      const kind = attentionOf(was, session);
      if (kind === undefined || (afterOutage && kind !== "needs-you")) continue;
      this.#runtime.track("session_attention", { kind });
      notices.push({ locationId, locationName, session, kind });
    }
    if (attention === undefined) return;
    try {
      const now = new Map(sessions.map((s) => [s.sessionId, s]));
      const cleared = [...before.entries()]
        .filter(([id, was]) => {
          if (was.state !== "requires_action") return false;
          const s = now.get(id);
          return s === undefined || s.archived || s.state !== "requires_action";
        })
        .map(([id]) => id);
      if (cleared.length > 0) attention.dismiss(locationId, cleared);
      if (notices.length > 0) attention.notify({ locationId, notices });
    } catch {}
  }

  async open(locationId: string, sessionId: string): Promise<SessionSnapshot> {
    const connection = this.#runtime.connection(locationId);
    let opening = connection.opening.get(sessionId);
    if (opening === undefined) {
      opening = this.#watch(connection, sessionId).finally(() =>
        connection.opening.delete(sessionId),
      );
      connection.opening.set(sessionId, opening);
    }
    await opening;
    try {
      this.#runtime.options.attention?.dismiss(locationId, [sessionId]);
    } catch {}
    const watched = connection.watched.get(sessionId);
    if (watched === undefined) throw new Error("The session is gone");
    this.#runtime.track("session_opened", {
      agent: this.#runtime.agentOf(locationId, sessionId),
      location: this.#runtime.kindOf(locationId),
    });
    return {
      conversation: applyUpdates({ ...emptyConversation(), replaying: true }, watched.entries),
      permissions: [...watched.pending.values()].map((p) => p.request),
      version: watched.version,
    };
  }

  async #watch(connection: Connection, sessionId: string): Promise<void> {
    if (connection.watched.has(sessionId)) return;
    const cwd =
      connection.sessions.find((s) => s.sessionId === sessionId)?.cwd ??
      connection.made.get(sessionId);
    if (cwd === undefined) throw new Error("No such session");
    connection.watched.set(sessionId, emptyWatched());
    try {
      await connection.client.watch(sessionId, cwd);
    } catch (error) {
      connection.watched.delete(sessionId);
      throw error;
    }
  }

  update(
    locationId: string,
    connection: Connection,
    sessionId: string,
    update: SessionUpdate,
    at: number | undefined,
  ): void {
    const watched = connection.watched.get(sessionId);
    if (watched === undefined) return;
    this.#countCodeMode(locationId, watched, update);
    if ((update as { sessionUpdate?: string }).sessionUpdate === "replay_complete") {
      watched.replaying = false;
    }
    appendWatchedEntry(watched.entries, update, at);
    watched.version += 1;
    this.#runtime.emit({
      type: "update",
      locationId,
      sessionId,
      update,
      ...(at !== undefined ? { at } : {}),
      version: watched.version,
    });
  }

  #countCodeMode(locationId: string, watched: Watched, update: SessionUpdate): void {
    if (watched.replaying) return;
    const call = update as {
      sessionUpdate?: string;
      name?: unknown;
      toolCallId?: unknown;
      status?: unknown;
    };
    if (call.sessionUpdate !== "tool_call_update" || call.name !== "REPL") return;
    if (call.status !== "in_progress" || typeof call.toolCallId !== "string") return;
    if (watched.codeModeCalls.has(call.toolCallId)) return;
    watched.codeModeCalls.add(call.toolCallId);
    this.#runtime.track("code_mode_used", { location: this.#runtime.kindOf(locationId) });
  }

  unreadable(connection: Connection, sessionId: string): void {
    if (!connection.watched.has(sessionId)) return;
    this.#pending.release(connection, { sessionId, cancel: true });
    connection.watched.delete(sessionId);
  }

  gone(locationId: string, connection: Connection, sessionId: string): void {
    if (!connection.watched.has(sessionId)) return;
    this.#pending.release(connection, { sessionId, cancel: true });
    connection.watched.delete(sessionId);
    this.#runtime.emit({ type: "session-gone", locationId, sessionId });
  }

  deleted(connection: Connection, sessionId: string): void {
    this.#pending.release(connection, { sessionId, cancel: false });
    connection.watched.delete(sessionId);
  }
}
