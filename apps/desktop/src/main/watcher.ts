import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type { SessionRow } from "@cycle/client";
import * as U from "@cycle/ui";
import type { Pending, PendingStore } from "./pending.ts";
import type { Connection, Runtime } from "./runtime.ts";

export type AttentionNotice = {
  locationId: string;
  locationName: string;
  session: U.SessionSummary;
  kind: U.Attention;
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

type ChunkDesc = { key: string; text: string; build: (text: string) => SessionUpdate };
const MSG_CHUNKS = new Set(["agent_message_chunk", "agent_thought_chunk", "user_message_chunk"]);
const ORIGIN_ROLES = new Set(
  "dev qa review research research_qa triage shape shape_qa graph_planner operator".split(" "),
);
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isTextObj = (v: unknown): v is { type: "text"; text: string } =>
  isObj(v) && v.type === "text" && typeof v.text === "string" && Object.keys(v).length === 2;
const strArr = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const opt = <K extends string, V>(k: K, v: V | undefined) =>
  v !== undefined ? ({ [k]: v } as { [P in K]: V }) : ({} as Record<never, never>);

const chunkOf = (u: unknown): ChunkDesc | undefined => {
  if (!isObj(u) || typeof u.sessionUpdate !== "string" || Object.keys(u).length !== 3)
    return undefined;
  const kind = u.sessionUpdate;
  if (MSG_CHUNKS.has(kind) && typeof u.messageId === "string" && isTextObj(u.content)) {
    const messageId = u.messageId;
    return {
      key: `${kind}:${messageId}`,
      text: u.content.text,
      build: (text) =>
        ({ sessionUpdate: kind, messageId, content: { type: "text", text } }) as SessionUpdate,
    };
  }
  if (kind === "tool_call_content_chunk" && typeof u.toolCallId === "string") {
    const o = u.content;
    if (!isObj(o) || o.type !== "content" || Object.keys(o).length !== 2 || !isTextObj(o.content))
      return undefined;
    const toolCallId = u.toolCallId;
    return {
      key: `tool:${toolCallId}`,
      text: o.content.text,
      build: (text) =>
        ({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId,
          content: { type: "content", content: { type: "text", text } },
        }) as SessionUpdate,
    };
  }
  if (kind === "_cycle/child_update" && typeof u.childId === "string") {
    const nested = chunkOf(u.update);
    if (!nested) return undefined;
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

const validAt = (at: number | undefined) =>
  at !== undefined && Number.isFinite(at) && at > 0 ? at : undefined;

const appendWatchedEntry = (
  entries: WatchedEntry[],
  update: SessionUpdate,
  at: number | undefined,
): void => {
  const [cur, last] = [chunkOf(update), entries.at(-1)];
  if (cur && last && chunkOf(last.update)?.key === cur.key) {
    const prev = chunkOf(last.update) as ChunkDesc;
    const [tCur, tLast] = [validAt(at), validAt(last.at)];
    if (
      tCur === tLast ||
      (entries.length >= 2 && chunkOf(entries[entries.length - 2]?.update)?.key === cur.key)
    ) {
      const m = tCur === tLast ? tCur : (tCur ?? tLast);
      entries[entries.length - 1] = { update: cur.build(prev.text + cur.text), ...opt("at", m) };
      return;
    }
  }
  entries.push({ update, ...opt("at", at) });
};

const sessionOriginOf = (v: unknown): { origin?: U.SessionOrigin } => {
  if (!isObj(v)) return {};
  if (v.kind === "project_chat" && typeof v.project === "string" && v.project)
    return { origin: { kind: "project_chat", project: v.project } };
  if (
    v.kind === "ticket_chat" &&
    typeof v.project === "string" &&
    v.project &&
    typeof v.ticket === "string" &&
    v.ticket
  )
    return { origin: { kind: "ticket_chat", project: v.project, ticket: v.ticket } };
  if (v.kind !== "loop") return {};
  return {
    origin: {
      kind: "loop",
      ...(typeof v.project === "string" && v.project ? { project: v.project } : {}),
      ...(typeof v.run === "string" && v.run ? { run: v.run } : {}),
      ...(typeof v.role === "string" && ORIGIN_ROLES.has(v.role)
        ? { role: v.role as NonNullable<Extract<U.SessionOrigin, { kind: "loop" }>["role"]> }
        : {}),
    },
  };
};

const worktreeSummaryOf = (v: unknown): { worktree?: U.WorktreeSummary } =>
  !isObj(v) || typeof v.root !== "string" || typeof v.path !== "string"
    ? {}
    : {
        worktree: {
          root: v.root,
          path: v.path,
          managed: v.managed === true,
          ...(typeof v.branch === "string" ? { branch: v.branch } : {}),
          ...(typeof v.setupFailed === "string" ? { setupFailed: v.setupFailed } : {}),
        },
      };

const environmentSummaryOf = (v: unknown): { environment?: U.SessionEnvironmentSummary } => {
  if (!isObj(v) || typeof v.id !== "string" || typeof v.name !== "string") return {};
  const actions = Array.isArray(v.actions)
    ? v.actions.flatMap((a): U.SessionEnvironmentSummary["actions"] =>
        isObj(a) && typeof a.id === "string" && typeof a.name === "string"
          ? [{ id: a.id, name: a.name, ...(typeof a.icon === "string" ? { icon: a.icon } : {}) }]
          : [],
      )
    : [];
  return {
    environment: {
      id: v.id,
      name: v.name,
      variableNames: strArr(v.variableNames),
      secretNames: strArr(v.secretNames),
      actions,
    },
  };
};

export const sessionSummary = (locationId: string, row: SessionRow): U.SessionSummary => {
  const m = (row._meta ?? {}) as Record<string, unknown>;
  const ad = m["cycle/artifactDir"];
  return {
    locationId,
    sessionId: row.sessionId,
    cwd: row.cwd,
    ...(typeof m.title === "string" ? { title: m.title } : {}),
    archived: m["cycle/archived"] === true,
    agent: String(m["cycle/agent"] ?? ""),
    state: (m["cycle/state"] as U.SessionSummary["state"]) ?? "stopped",
    lastSeq: Number(m["cycle/lastSeq"] ?? 0),
    ...(typeof m["cycle/unread"] === "boolean" ? { unread: m["cycle/unread"] } : {}),
    ...(typeof m["cycle/background"] === "number" ? { background: m["cycle/background"] } : {}),
    ...(Array.isArray(m["cycle/backgroundUnknown"])
      ? { unknownBackground: strArr(m["cycle/backgroundUnknown"]) }
      : {}),
    ...(typeof row.updatedAt === "string" ? { updatedAt: row.updatedAt } : {}),
    ...(typeof m["cycle/config"] === "object" && m["cycle/config"] !== null
      ? { config: m["cycle/config"] as Record<string, string> }
      : {}),
    ...environmentSummaryOf(m["cycle/environment"]),
    ...worktreeSummaryOf(m["cycle/worktree"]),
    ...sessionOriginOf(m["cycle/origin"]),
    ...(typeof ad === "string" && ad ? { artifactDir: ad } : {}),
  };
};

export class SessionWatcher {
  readonly #rt: Runtime;
  readonly #pending: PendingStore;

  constructor(runtime: Runtime, pending: PendingStore) {
    this.#rt = runtime;
    this.#pending = pending;
  }

  async refresh(
    locationId: string,
    conn: Connection,
    afterOutage = false,
  ): Promise<U.SessionSummary[]> {
    const [rt, asked, sessions] = [this.#rt, ++conn.asked, [] as U.SessionSummary[]];
    const enrich = async (list: U.SessionSummary[]): Promise<U.SessionSummary[]> => {
      const fn = rt.options.enrichSessions;
      if (!fn) return list;
      try {
        return await fn(locationId, list);
      } catch {
        return list;
      }
    };
    let pages = 0;
    for await (const page of conn.client.sessionPages()) {
      pages++;
      for (const row of page.sessions) sessions.push(sessionSummary(locationId, row));
      if (
        pages === 1 &&
        page.hasMore &&
        !conn.listed &&
        asked === conn.asked &&
        !rt.hasListed(locationId) &&
        rt.isCurrent(locationId, conn)
      ) {
        const partial = await enrich([...sessions]);
        if (asked === conn.asked && !conn.listed && rt.isCurrent(locationId, conn)) {
          rt.emit({ type: "sessions", locationId, sessions: partial });
        }
      }
    }
    const enriched = await enrich(sessions);
    if (asked < conn.applied) return conn.sessions;
    conn.applied = asked;
    if (!rt.isCurrent(locationId, conn)) return enriched;
    const [before, first] = [new Map(conn.sessions.map((s) => [s.sessionId, s])), !conn.listed];
    if (first) rt.track("session_list_loaded", { pages });
    conn.listed = true;
    conn.rawSessions = sessions;
    conn.sessions = enriched;
    rt.keepSessions(locationId, enriched, sessions);
    rt.emit({ type: "sessions", locationId, sessions: enriched });
    this.#tell(locationId, before, enriched, afterOutage, first);
    return enriched;
  }

  #tell(
    locId: string,
    before: ReadonlyMap<string, U.SessionSummary>,
    sessions: readonly U.SessionSummary[],
    afterOutage: boolean,
    first: boolean,
  ): void {
    const [attention, locName, notices] = [
      this.#rt.options.attention,
      this.#rt.nameOf(locId),
      [] as AttentionNotice[],
    ];
    for (const s of sessions) {
      const was =
        before.get(s.sessionId) ??
        (first
          ? undefined
          : { ...s, state: s.unread === true ? ("running" as const) : ("idle" as const) });
      const kind = U.attentionOf(was, s);
      if (!kind || (afterOutage && kind !== "needs-you")) continue;
      this.#rt.track("session_attention", { kind });
      notices.push({ locationId: locId, locationName: locName, session: s, kind });
    }
    if (!attention) return;
    try {
      const now = new Map(sessions.map((s) => [s.sessionId, s]));
      const cleared = [...before.entries()]
        .filter(
          ([id, was]) =>
            was.state === "requires_action" &&
            (!now.get(id) || now.get(id)?.archived || now.get(id)?.state !== "requires_action"),
        )
        .map(([id]) => id);
      if (cleared.length > 0) attention.dismiss(locId, cleared);
      if (notices.length > 0) attention.notify({ locationId: locId, notices });
    } catch {}
  }

  async open(locationId: string, sessionId: string): Promise<U.SessionSnapshot> {
    const conn = this.#rt.connection(locationId);
    let opening = conn.opening.get(sessionId);
    if (!opening) {
      opening = this.#watch(conn, sessionId).finally(() => conn.opening.delete(sessionId));
      conn.opening.set(sessionId, opening);
    }
    await opening;
    try {
      this.#rt.options.attention?.dismiss(locationId, [sessionId]);
    } catch {}
    const watched = conn.watched.get(sessionId);
    if (!watched) throw new Error("The session is gone");
    this.#rt.track("session_opened", {
      agent: this.#rt.agentOf(locationId, sessionId),
      location: this.#rt.kindOf(locationId),
    });
    return {
      conversation: U.applyUpdates({ ...U.emptyConversation(), replaying: true }, watched.entries),
      permissions: [...watched.pending.values()].map((p) => p.request),
      version: watched.version,
    };
  }

  async #watch(conn: Connection, sessionId: string): Promise<void> {
    if (conn.watched.has(sessionId)) return;
    const cwd =
      conn.sessions.find((s) => s.sessionId === sessionId)?.cwd ?? conn.made.get(sessionId);
    if (cwd === undefined) throw new Error("No such session");
    conn.watched.set(sessionId, emptyWatched());
    try {
      await conn.client.watch(sessionId, cwd);
    } catch (e) {
      conn.watched.delete(sessionId);
      throw e;
    }
  }

  update(
    locationId: string,
    conn: Connection,
    sessionId: string,
    update: SessionUpdate,
    at: number | undefined,
  ): void {
    const watched = conn.watched.get(sessionId);
    if (!watched) return;
    const c = update as {
      sessionUpdate?: string;
      name?: unknown;
      toolCallId?: unknown;
      status?: unknown;
    };
    if (
      !watched.replaying &&
      c.sessionUpdate === "tool_call_update" &&
      c.name === "REPL" &&
      c.status === "in_progress" &&
      typeof c.toolCallId === "string" &&
      !watched.codeModeCalls.has(c.toolCallId)
    ) {
      watched.codeModeCalls.add(c.toolCallId);
      this.#rt.track("code_mode_used", { location: this.#rt.kindOf(locationId) });
    }
    if (c.sessionUpdate === "replay_complete") watched.replaying = false;
    appendWatchedEntry(watched.entries, update, at);
    watched.version += 1;
    this.#rt.emit({
      type: "update",
      locationId,
      sessionId,
      update,
      ...opt("at", at),
      version: watched.version,
    });
  }

  #drop(conn: Connection, sessionId: string, cancel: boolean): boolean {
    if (!conn.watched.has(sessionId)) return false;
    this.#pending.release(conn, { sessionId, cancel });
    conn.watched.delete(sessionId);
    return true;
  }
  unreadable = (conn: Connection, sid: string): void => void this.#drop(conn, sid, true);
  deleted = (conn: Connection, sid: string): void => void this.#drop(conn, sid, false);
  gone(locationId: string, conn: Connection, sessionId: string): void {
    if (this.#drop(conn, sessionId, true))
      this.#rt.emit({ type: "session-gone", locationId, sessionId });
  }
}
