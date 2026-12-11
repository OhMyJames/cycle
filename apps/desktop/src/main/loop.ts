import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { agentOf, type EventProps } from "@cycle/analytics/events";
import type { TicketChanged } from "@cycle/protocol";
import * as LP from "@cycle/protocol/loop";
import type * as UI from "@cycle/ui/api";
import { isRecord, jsonFile } from "./json-file.ts";

export type LoopGateway = {
  status?: () => { open: boolean; state: string };
  client: () => { issuer: string };
  tokenFor: (expectedIssuer: string) => Promise<string>;
  renewNow: () => Promise<unknown>;
  fetch?: typeof fetch;
};
export type LoopOptions = { gateway: LoopGateway; actor?: () => string };
type LoopOpt = LoopOptions | undefined;
export type Called =
  | { kind: "ok"; result: unknown }
  | { kind: "error"; code: number; reason: string | undefined }
  | { kind: "no_server" };

const GRAPH_ROLES = ["dev", "qa", "research", "design"];
const PROJECT_KEY = /^(?:[A-Za-z0-9_-]{1,32}\.)?[A-Za-z0-9_-]{1,32}$/;
const IDENTIFIER = /^((?:[A-Za-z0-9_-]{1,32}\.)?[A-Za-z0-9_-]{1,32})-(\d{1,9})$/;
const NO_SERVER = { kind: "no_server" as const };
const UNREACHABLE = { kind: "unreachable" as const };
const fail = <R extends string>(reason: R) => ({ kind: "failed" as const, reason });
const opt = <K extends string, V>(k: K, v: V | undefined) =>
  v === undefined ? ({} as Record<never, never>) : ({ [k]: v } as { [P in K]: V });
const tap =
  <T>(fn: (x: T) => void) =>
  (x: T): T => {
    fn(x);
    return x;
  };

export const callLoop = async (
  gw: LoopGateway,
  method: string,
  params?: unknown,
  ms = 20_000,
): Promise<Called> => {
  const st = gw.status?.();
  if (st && (!st.open || st.state !== "signed-in")) return NO_SERVER;
  const issuer = gw.client().issuer.replace(/\/+$/, "");
  if (!issuer) return NO_SERVER;
  const tok = await gw.tokenFor(issuer).catch(() => undefined);
  if (tok === undefined) return NO_SERVER;
  const [doFetch, body] = [
    gw.fetch ?? fetch,
    JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...opt("params", params) }),
  ];
  const post = async (bearer: string) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    const headers = { "content-type": "application/json", authorization: `Bearer ${bearer}` };
    try {
      return await doFetch(`${issuer}/loop/rpc`, {
        method: "POST",
        headers,
        body,
        signal: ctrl.signal,
      });
    } catch {
      return undefined;
    } finally {
      clearTimeout(t);
    }
  };
  let res = await post(tok);
  if (res?.status === 401) {
    try {
      await gw.renewNow();
      res = await post(await gw.tokenFor(issuer));
    } catch {
      return NO_SERVER;
    }
  }
  if (res?.status !== 200) return NO_SERVER;
  try {
    const r = (await res.json()) as {
      result?: unknown;
      error?: { code?: unknown; data?: { reason?: unknown } };
    };
    if (!r || typeof r !== "object") return NO_SERVER;
    if (r.error !== undefined) {
      const reason = typeof r.error.data?.reason === "string" ? r.error.data.reason : undefined;
      return { kind: "error", code: typeof r.error.code === "number" ? r.error.code : 0, reason };
    }
    return { kind: "ok", result: r.result };
  } catch {
    return NO_SERVER;
  }
};

export const readLoopProjects = async (gw: LoopGateway): Promise<UI.LoopProjectsAnswer> => {
  const c = await callLoop(gw, LP.LOOP_API_PROJECTS_LIST, undefined, 3000);
  const p = c.kind === "ok" ? LP.LoopProjectsListResultSchema.safeParse(c.result) : undefined;
  return p?.success ? { kind: "ok", projects: p.data.projects } : { kind: "disconnected" };
};

export const runningOf = (ans: Called): UI.LoopRunsAnswer => {
  const p = ans.kind === "ok" ? LP.LoopRunsListResultSchema.safeParse(ans.result) : undefined;
  if (!p?.success) return { kind: "disconnected" };
  const running = Object.fromEntries(
    p.data.projects.map((pr) => [
      pr.projectKey,
      pr.runs.filter((r) => r.state === "active").map((r) => r.key),
    ]),
  );
  return { kind: "ok", running };
};

export type FeedDeps = {
  call: (method: string, params?: unknown) => Promise<Called>;
  changed: (runs: UI.LoopRunsAnswer) => void;
  activity?: (projectKeys: string[]) => void;
  lazy?: boolean;
};

export const readLoopRuns = async (gw: LoopGateway) =>
  runningOf(await callLoop(gw, LP.LOOP_RUNS_LIST, undefined, 3000));

export const loopFeed = (deps: FeedDeps) => {
  const [last, high] = [new Map<string, number>(), new Map<string, number>()];
  const [seeded, backoff] = [
    new Set<string>(),
    new Map<string, { failures: number; nextAt: number }>(),
  ];
  let told: UI.LoopRunsAnswer | undefined;
  let [busy, ticks, wanted, recheck, misses, issued, applied, seededNow] = [
    false,
    0,
    !deps.lazy,
    false,
    0,
    0,
    0,
    false,
  ];

  const readRuns = async (): Promise<UI.LoopRunsAnswer> => {
    const stamp = ++issued;
    let runs = runningOf(await deps.call(LP.LOOP_RUNS_LIST));
    if (stamp < applied) return told ?? runs;
    applied = stamp;
    misses = runs.kind === "ok" ? 0 : misses + 1;
    if (runs.kind !== "ok" && told?.kind === "ok" && misses < 3) runs = told;
    const same = told !== undefined && JSON.stringify(told) === JSON.stringify(runs);
    told = runs;
    if (!same) {
      try {
        deps.changed(runs);
      } catch {}
    }
    return runs;
  };

  const pull = async (k: string): Promise<"fresh" | "quiet" | "away" | "broken"> => {
    let [fresh, reset] = [false, false];
    for (let page = 0; page < 20; page++) {
      const after = last.get(k) ?? 0;
      const ans = await deps.call(LP.LOOP_EVENTS_LIST, {
        projectKey: k,
        afterSeq: after,
        limit: 1000,
      });
      if (ans.kind === "no_server") return "away";
      if (ans.kind === "error") {
        if (!reset && (ans.reason === "seq_gone" || ans.reason === "seq_ahead")) {
          reset = fresh = true;
          last.set(k, 0);
          high.set(k, 0);
          continue;
        }
        return "broken";
      }
      const p = LP.LoopEventsListResultSchema.safeParse(ans.result);
      if (!p.success) return "broken";
      const history = !seeded.has(k);
      if (history) seededNow = true;
      let top = after;
      for (const ev of p.data.events) {
        if (ev.seq <= top) continue;
        top = ev.seq;
        if (!history && ev.seq > (high.get(k) ?? 0)) fresh = true;
      }
      high.set(k, Math.max(high.get(k) ?? 0, top));
      last.set(k, Math.max(top, p.data.lastSeq));
      if (!p.data.hasMore) {
        seeded.add(k);
        return fresh ? "fresh" : "quiet";
      }
    }
    return fresh ? "fresh" : "quiet";
  };

  const drain = async (keys: string[], active: Set<string>) => {
    let fresh = false;
    for (const k of keys) {
      const w = backoff.get(k);
      if (w && ticks < w.nextAt) continue;
      const got = await pull(k);
      if (got === "broken") {
        const f = (w?.failures ?? 0) + 1;
        backoff.set(k, { failures: f, nextAt: ticks + Math.min(2 ** (f - 1) - 1, 30) });
      } else backoff.delete(k);
      if (got === "fresh") {
        fresh = true;
        active.add(k);
      } else if (got === "away") return { fresh, away: true };
    }
    return { fresh, away: false };
  };

  return {
    async tick(): Promise<void> {
      if (busy || !wanted) return;
      ticks++;
      busy = true;
      try {
        const wasOk = told?.kind === "ok";
        let read = !wasOk || recheck || ticks % 15 === 0;
        const active = new Set<string>();
        seededNow = false;
        let [fresh, away] = [false, false];
        if (told?.kind === "ok") {
          ({ fresh, away } = await drain(Object.keys(told.running), active));
          if (away) read = true;
        }
        if (fresh) read = true;
        if (read) {
          const runs = await readRuns();
          if (runs.kind === "ok" && !wasOk) {
            const d = await drain(Object.keys(runs.running), active);
            if (d.away) away = true;
            if (d.fresh) await readRuns();
          }
          recheck = fresh || !wasOk;
        }
        if (active.size > 0 && !away && misses === 0 && told?.kind === "ok") {
          try {
            deps.activity?.([...active]);
          } catch {}
        }
        if (seededNow) recheck = true;
      } finally {
        busy = false;
      }
    },
    read: () => {
      wanted = true;
      return readRuns();
    },
    lastSeq: (k: string) => last.get(k) ?? 0,
  };
};

const validKey = (k: unknown): k is string => typeof k === "string" && PROJECT_KEY.test(k);
const idOf = (k: unknown, id: unknown): string | undefined => {
  if (!validKey(k) || typeof id !== "string") return undefined;
  const p = IDENTIFIER.exec(id)?.[1];
  return p && (p === k || p === k.split(".").pop()) ? id : undefined;
};
const surfOf = (s: unknown): "card" | "drawer" => (s === "card" ? "card" : "drawer");
const actSurfOf = (s: unknown, o?: unknown): "card" | "drawer" | "console" => {
  const x = typeof o === "object" && o !== null ? (o as { surface?: unknown }).surface : undefined;
  return x === "card" || x === "console" ? x : s === "card" || s === "console" ? s : "drawer";
};
const failOf = (r: string | undefined): UI.LoopActFailure =>
  r === "forbidden" ||
  r === "conflict" ||
  r === "offline" ||
  r === "not_found" ||
  r === "missing_priority" ||
  r === "missing_criteria" ||
  r === "pin_failed"
    ? r
    : "refused";
const writeFailOf = (r: string | undefined): UI.LoopTicketWriteFailure => {
  const p = LP.LoopTicketWriteFailReasonSchema.safeParse(r);
  return p.success ? p.data : "refused";
};
const agentFailOf = (r: string | undefined): UI.LoopTicketAgentFailure => {
  const p = LP.LoopTicketAgentFailReasonSchema.safeParse(r);
  return p.success ? p.data : "refused";
};
const actorOf = (l: LoopOptions): string => (l.actor?.().trim() || "desktop").slice(0, 100);

type SafeS<T> = { safeParse: (v: unknown) => { success: true; data: T } | { success: false } };
const projRpc = async <T>(
  l: LoopOpt,
  k: unknown,
  m: string,
  s: SafeS<T>,
  x?: Record<string, unknown>,
) => {
  if (!l) return NO_SERVER;
  if (!validKey(k)) return UNREACHABLE;
  const c = await callLoop(l.gateway, m, { project: k, ...x });
  if (c.kind !== "ok") return c;
  const p = s.safeParse(c.result);
  return p.success ? { kind: "ok" as const, data: p.data } : UNREACHABLE;
};

const mapCard = (col: string, d: LP.LoopCard) => ({
  identifier: d.key,
  title: d.title,
  priority: d.priority,
  column: col,
  type: d.type,
  parent: d.parent ? { identifier: d.parent.key, title: d.parent.title } : null,
  ...(d.pendingReason !== null ? { pending: { reason: d.pendingReason } } : {}),
  ...(d.phase !== null ? { phase: d.phase } : {}),
  ...opt("graph", d.graph),
  ...opt("actions", d.actions),
  ...opt("chat", d.chat),
  ...opt("statusSince", d.statusSince),
  ...opt("eligibility", d.eligibility),
  ...opt("agent", d.agent),
  ...opt("documents", d.documents),
  ...opt("criteriaCount", d.criteriaCount),
  ...opt("readiness", d.readiness),
  ...opt("docUpdatedAfterPin", d.docUpdatedAfterPin),
});

export const answerBoard = async (
  l: LoopOpt,
  k: unknown,
  t: (ev: "loop_board_read", p: { result: UI.LoopBoardAnswer["kind"] }) => void,
): Promise<UI.LoopBoardAnswer> => {
  if (!l) return NO_SERVER;
  if (!validKey(k)) return UNREACHABLE;
  const res = await projRpc(l, k, LP.LOOP_BOARD_GET, LP.LoopBoardSchema);
  const ans: UI.LoopBoardAnswer =
    res.kind === "no_server"
      ? NO_SERVER
      : res.kind === "ok"
        ? {
            kind: "ok",
            stale: res.data.stale,
            columns: res.data.columns.map((c) => ({
              id: c.id,
              name: c.name,
              stateType: c.stateType,
              ...opt("role", c.role),
              more: false,
              tickets: c.cards.map((d) => mapCard(c.name, d)),
            })),
          }
        : UNREACHABLE;
  t("loop_board_read", { result: ans.kind });
  return ans;
};

export const answerNotices = async (
  l: LoopOpt,
  k: unknown,
  t: (ev: "loop_notices_read", p: EventProps<"loop_notices_read">) => void,
): Promise<UI.LoopNoticesAnswer> => {
  const res = await projRpc(l, k, LP.LOOP_NOTICES_LIST, LP.LoopNoticesListResultSchema);
  if (res.kind === "no_server") return NO_SERVER;
  if (res.kind !== "ok") return UNREACHABLE;
  const notices = res.data.notices.map((n) => ({
    id: n.id,
    kind: n.kind,
    identifier: n.key,
    text: n.text,
    session: n.session,
    at: n.at,
  }));
  const c = (x: string) => notices.filter((n) => n.kind === x).length;
  t("loop_notices_read", {
    permission: c("permission"),
    blocked: c("blocked"),
    review: c("review"),
    stuck: c("stuck"),
    intent_stuck: c("intent_stuck"),
  });
  return { kind: "ok", notices };
};

const parseDismissTarget = (
  raw: unknown,
):
  | {
      params: { ids: string[] } | { kind: "operator" };
      trackKind: EventProps<"loop_notices_dismissed">["kind"];
    }
  | undefined => {
  if (Array.isArray(raw)) {
    if (!raw.length || raw.length > 200 || !raw.every((x) => typeof x === "string" && x !== ""))
      return undefined;
    const ids = [...new Set(raw as string[])];
    return { params: { ids }, trackKind: ids.length === 1 ? "single" : "batch" };
  }
  if (
    typeof raw === "object" &&
    raw !== null &&
    (raw as { allOperator?: unknown }).allOperator === true
  )
    return { params: { kind: "operator" }, trackKind: "all_operator" };
  return undefined;
};

export const dismissNotices = async (
  l: LoopOpt,
  k: unknown,
  target: unknown,
  t: Track,
): Promise<UI.LoopDismissNoticesResult> => {
  if (!validKey(k)) return fail("refused");
  const parsed = parseDismissTarget(target);
  if (!parsed) return fail("refused");
  const done = tap<UI.LoopDismissNoticesResult>((r) =>
    t("loop_notices_dismissed", {
      kind: parsed.trackKind,
      result: (r.kind === "ok"
        ? "ok"
        : normRes(r.reason)) as EventProps<"loop_notices_dismissed">["result"],
      count: r.kind === "ok" ? r.dismissed : 0,
    }),
  );
  if (!l) return done(fail("no_server"));
  const res = await projRpc(l, k, LP.LOOP_NOTICES_DISMISS, LP.LoopNoticesDismissResultSchema, {
    ...parsed.params,
    actor: actorOf(l),
    actorKind: "desktop",
  });
  if (res.kind === "no_server") return done(fail("no_server"));
  if (res.kind === "error")
    return done(fail(res.code === -32601 ? "unsupported" : failOf(res.reason)));
  if (res.kind !== "ok") return done(fail("refused"));
  return done({ kind: "ok", dismissed: res.data.dismissed });
};

const nonEmptyId = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

const sessionReadFailOf = (r: string | undefined): UI.LoopSessionReadFailure => {
  const p = LP.LoopSessionReadFailReasonSchema.safeParse(r);
  if (p.success) return p.data;
  if (r === "offline") return "executor_offline";
  if (r === "not_found") return "session_not_found";
  return "unreachable";
};

const permissionAnswerFailOf = (r: string | undefined): UI.LoopPermissionAnswerFailure => {
  const p = LP.LoopPermissionAnswerFailReasonSchema.safeParse(r);
  if (p.success) return p.data;
  if (r === "offline") return "executor_offline";
  return "refused";
};

export const readLoopSession = async (
  l: LoopOpt,
  k: unknown,
  sessionId: unknown,
  options: unknown,
  t: Track,
): Promise<UI.LoopSessionAnswer> => {
  if (!validKey(k) || !nonEmptyId(sessionId)) return fail("unreachable");
  const rawLimit =
    typeof options === "object" && options !== null
      ? (options as { limit?: unknown }).limit
      : undefined;
  const background =
    typeof options === "object" &&
    options !== null &&
    (options as { background?: unknown }).background === true;
  const limit =
    typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 200
      ? rawLimit
      : undefined;
  const done = tap<UI.LoopSessionAnswer>((r) => {
    if (background) return;
    t("loop_session_read", {
      result: r.kind === "ok" ? "ok" : r.reason,
      pending_count: r.kind === "ok" ? r.pendingPermissions.length : 0,
      truncated: r.kind === "ok" ? r.truncated : false,
    });
  });
  if (!l) return done(fail("no_server"));
  const c = await callLoop(l.gateway, LP.LOOP_SESSION_GET, {
    project: k,
    sessionId,
    ...opt("limit", limit),
  });
  if (c.kind === "no_server") return done(fail("no_server"));
  if (c.kind === "error")
    return done(fail(c.code === -32601 ? "unsupported" : sessionReadFailOf(c.reason)));
  const p = LP.LoopSessionGetResultSchema.safeParse(c.result);
  if (!p.success) return done(fail("unreachable"));
  if (p.data.status === "failed") {
    return done({
      kind: "failed",
      reason: p.data.reason,
      ...opt("message", p.data.message),
    });
  }
  return done({
    kind: "ok",
    sessionId: p.data.sessionId,
    state: p.data.state,
    entries: p.data.entries.map((e) => ({
      seq: e.seq,
      kind: e.kind,
      text: e.text,
      ...opt("title", e.title),
      ...opt("toolKind", e.toolKind),
      ...opt("status", e.status),
      ...opt("at", e.at),
    })),
    truncated: p.data.truncated,
    pendingPermissions: p.data.pendingPermissions.map((perm) => ({
      requestId: perm.requestId,
      title: perm.title,
      tool: perm.tool,
      ...opt("command", perm.command),
      ...opt("role", perm.role),
    })),
  });
};

export const answerLoopPermission = async (
  l: LoopOpt,
  k: unknown,
  sessionId: unknown,
  requestId: unknown,
  decision: unknown,
  t: Track,
): Promise<UI.LoopPermissionAnswerResult> => {
  const parsedDecision = LP.LoopPermissionDecisionSchema.safeParse(decision);
  if (!validKey(k) || !nonEmptyId(sessionId) || !nonEmptyId(requestId) || !parsedDecision.success) {
    return fail("refused");
  }
  const done = tap<UI.LoopPermissionAnswerResult>((r) =>
    t("loop_permission_answered", {
      decision: parsedDecision.data,
      result: r.kind === "ok" ? "ok" : r.reason,
    }),
  );
  if (!l) return done(fail("no_server"));
  const c = await callLoop(l.gateway, LP.LOOP_SESSION_PERMISSION_ANSWER, {
    project: k,
    sessionId,
    requestId,
    decision: parsedDecision.data,
    actor: actorOf(l),
    actorKind: "desktop",
  });
  if (c.kind === "no_server") return done(fail("no_server"));
  if (c.kind === "error")
    return done(fail(c.code === -32601 ? "unsupported" : permissionAnswerFailOf(c.reason)));
  const p = LP.LoopSessionPermissionAnswerResultSchema.safeParse(c.result);
  if (!p.success) return done(fail("refused"));
  if (p.data.status === "failed") {
    return done({
      kind: "failed",
      reason: p.data.reason,
      ...opt("message", p.data.message),
    });
  }
  return done({
    kind: "ok",
    sessionId: p.data.sessionId,
    requestId: p.data.requestId,
    decision: p.data.decision,
  });
};

export const actOnMany = async (
  l: LoopOpt,
  k: unknown,
  act: unknown,
  ids: unknown,
  ok: unknown,
  why: unknown,
): Promise<UI.LoopManyResult> => {
  if (
    (act !== "approve_many" && act !== "return_many") ||
    !validKey(k) ||
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 50 ||
    !ids.every((i) => typeof i === "string" && i !== "")
  )
    return fail("refused");
  if (ok !== true) return fail("unconfirmed");
  if (!l) return fail("no_server");
  const r = typeof why === "string" ? why.trim().slice(0, 2000) : "";
  const req = {
    project: k,
    verb: act === "approve_many" ? "approve" : "return",
    keys: [...new Set(ids as string[])],
    ...(act === "return_many" && r ? { reason: r } : {}),
    confirmed: true,
    actor: actorOf(l),
    actorKind: "desktop",
  };
  const c = await callLoop(l.gateway, LP.LOOP_TICKETS_ACT, req);
  if (c.kind === "no_server") return fail("no_server");
  if (c.kind === "error") return fail(failOf(c.reason));
  const p = LP.LoopTicketsActResultSchema.safeParse(c.result);
  if (!p.success) return fail("refused");
  const results = p.data.results.map(
    (x): UI.LoopManyItem =>
      x.status === "ok"
        ? { identifier: x.key, outcome: "ok" }
        : x.status === "skipped"
          ? { identifier: x.key, outcome: "skipped" }
          : { identifier: x.key, outcome: "failed", reason: failOf(x.reason) },
  );
  return { kind: "done", results };
};

type TrackName =
  | "loop_ticket_opened"
  | "loop_ticket_acted"
  | "loop_ticket_written"
  | "loop_steps_saved"
  | "loop_ticket_agent_set"
  | "loop_ticket_chat"
  | "loop_project_chat_opened"
  | "loop_graph_acted"
  | "loop_run_cancelled"
  | "loop_intents_retried"
  | "loop_notices_dismissed"
  | "loop_operator_action_undone"
  | "loop_session_read"
  | "loop_permission_answered";
export type Track = <N extends TrackName>(event: N, props: EventProps<N>) => void;

const readTicket = async (
  l: LoopOptions,
  project: string,
  key: string,
): Promise<UI.LoopTicketAnswer> => {
  const c = await callLoop(l.gateway, LP.LOOP_TICKET_GET, { project, key, roles: GRAPH_ROLES });
  if (c.kind === "no_server") return NO_SERVER;
  const p = c.kind === "ok" ? LP.LoopTicketDetailSchema.safeParse(c.result) : undefined;
  if (!p?.success) return UNREACHABLE;
  const {
    attention,
    graph,
    updatedAt,
    legacyDocuments,
    agent,
    availableAgents,
    documents,
    documentPins,
    docUpdatedAfterPin,
    readiness,
    ...rest
  } = p.data;
  return {
    kind: "ok",
    ticket: {
      ...rest,
      ...(attention ? { attention } : {}),
      ...opt("graph", graph),
      ...opt("updatedAt", updatedAt),
      ...opt("legacyDocuments", legacyDocuments),
      ...opt("agent", agent),
      ...opt("availableAgents", availableAgents),
      ...opt("documents", documents),
      ...opt("documentPins", documentPins),
      ...opt("docUpdatedAfterPin", docUpdatedAfterPin),
      ...opt("readiness", readiness),
    },
  };
};

const findExistingTicketChat = async (
  chat: Pick<ChatDeps, "locationId" | "store" | "sessions"> | undefined,
  project: string,
  key: string,
): Promise<{ locationId: string; sessionId: string } | undefined> => {
  if (!chat) return undefined;
  const storeKey = `${project}/${key}`;
  const stored = await chat.store?.get(storeKey).catch(() => undefined);
  const list = chat.sessions ? await chat.sessions().catch(() => undefined) : undefined;
  if (stored) {
    const match = list?.find((s) => s.sessionId === stored.sessionId);
    if (list === undefined || (match !== undefined && !match.archived)) {
      return { locationId: stored.locationId, sessionId: stored.sessionId };
    }
  }
  const adopted = list?.find(
    (s) =>
      !s.archived &&
      s.origin?.kind === "ticket_chat" &&
      s.origin.project === project &&
      s.origin.ticket === key,
  );
  if (adopted) return { locationId: chat.locationId, sessionId: adopted.sessionId };
  return undefined;
};

export const answerTicket = async (
  l: LoopOpt,
  k: unknown,
  id: unknown,
  t: Track,
  chat?: Pick<ChatDeps, "locationId" | "store" | "sessions">,
): Promise<UI.LoopTicketAnswer> => {
  if (!l) return NO_SERVER;
  const key = idOf(k, id);
  if (!key) return UNREACHABLE;
  const ans = await readTicket(l, k as string, key);
  if (ans.kind === "ok") {
    t("loop_ticket_opened", {});
    const chatSession = await findExistingTicketChat(chat, k as string, key);
    if (chatSession) return { kind: "ok", ticket: { ...ans.ticket, chatSession } };
  }
  return ans;
};

export const answerRun = async (l: LoopOpt, k: unknown, id: unknown): Promise<UI.LoopRunAnswer> => {
  if (!l) return NO_SERVER;
  const key = idOf(k, id);
  if (!key) return UNREACHABLE;
  const c = await callLoop(l.gateway, LP.LOOP_RUN_GET, { project: k, key, roles: GRAPH_ROLES });
  if (c.kind === "no_server") return NO_SERVER;
  if (c.kind === "error") return c.reason === "unknown_run" ? { kind: "none" } : UNREACHABLE;
  const p = LP.LoopRunDetailSchema.safeParse(c.result);
  if (!p.success) return UNREACHABLE;
  const { graph, ...rest } = p.data;
  return { kind: "ok", run: { ...rest, ...opt("graph", graph) } };
};

const normRes = (r: string) => (r === "unconfirmed" || r === "invalid_verify" ? "refused" : r);
const trackCancel = (
  t: Track,
  from: "drawer" | "console",
  r: UI.LoopCancelRunResult | UI.LoopDismissBlockedRunResult,
) =>
  t("loop_run_cancelled", {
    result: (r.kind === "ok"
      ? r.cancelled
        ? "ok"
        : "not_running"
      : normRes(r.reason)) as EventProps<"loop_run_cancelled">["result"],
    from,
    was_blocked: r.kind === "ok" && r.cancelled && r.fromPhase === "blocked",
  });

const ticketRpc = async <T>(
  l: LoopOpt,
  k: unknown,
  id: unknown,
  m: string,
  s: SafeS<T>,
  x?: Record<string, unknown>,
) => {
  const key = idOf(k, id);
  if (!key) return { kind: "bad_key" as const };
  if (!l) return NO_SERVER;
  const c = await callLoop(l.gateway, m, {
    project: k,
    key,
    actor: actorOf(l),
    actorKind: "desktop",
    ...x,
  });
  if (c.kind !== "ok") return c;
  const p = s.safeParse(c.result);
  return p.success ? { kind: "ok" as const, data: p.data } : { kind: "bad_schema" as const };
};

export const cancelLoopRun = async (
  l: LoopOpt,
  k: unknown,
  id: unknown,
  t: Track,
): Promise<UI.LoopCancelRunResult> => {
  const done = tap<UI.LoopCancelRunResult>((r) => trackCancel(t, "drawer", r));
  const res = await ticketRpc(l, k, id, LP.LOOP_RUN_CANCEL, LP.LoopRunCancelResultSchema);
  if (res.kind === "bad_key") return fail("refused");
  if (res.kind === "no_server") return done(fail("no_server"));
  if (res.kind === "error") return done(fail(failOf(res.reason)));
  if (res.kind === "bad_schema") return done(fail("refused"));
  return done({
    kind: "ok",
    cancelled: res.data.cancelled,
    ...opt("fromPhase", res.data.fromPhase),
    ...opt("reason", res.data.reason),
  });
};

export const dismissBlockedLoopRun = async (
  l: LoopOpt,
  k: unknown,
  id: unknown,
  t: Track,
): Promise<UI.LoopDismissBlockedRunResult> => {
  const done = tap<UI.LoopDismissBlockedRunResult>((r) => trackCancel(t, "console", r));
  const res = await ticketRpc(l, k, id, LP.LOOP_RUN_DISMISS, LP.LoopRunDismissResultSchema);
  if (res.kind === "bad_key") return fail("refused");
  if (res.kind === "no_server") return done(fail("no_server"));
  if (res.kind === "error")
    return done(
      fail(
        res.code === -32601 ? "unsupported" : res.reason === "busy" ? "busy" : failOf(res.reason),
      ),
    );
  if (res.kind === "bad_schema") return done(fail("refused"));
  const { dismissed, reason } = res.data;
  return done({
    kind: "ok",
    cancelled: dismissed,
    ...(dismissed ? { fromPhase: "blocked" as const } : {}),
    ...opt("reason", reason),
  });
};

export const answerOperatorActions = async (
  l: LoopOpt,
  k: unknown,
): Promise<UI.LoopOperatorActionsAnswer> => {
  const res = await projRpc(
    l,
    k,
    LP.LOOP_OPERATOR_ACTIONS_LIST,
    LP.LoopOperatorActionsListResultSchema,
  );
  return res.kind === "no_server"
    ? NO_SERVER
    : res.kind === "error" && res.code === -32601
      ? { kind: "unsupported" }
      : res.kind === "ok"
        ? { kind: "ok", actions: res.data.actions }
        : UNREACHABLE;
};

export const undoOperatorAction = async (
  l: LoopOpt,
  k: unknown,
  actionId: unknown,
  verb: unknown,
  t: Track,
): Promise<UI.LoopOperatorUndoResult> => {
  const w = LP.LoopOperatorVerbSchema.safeParse(verb);
  const done = tap<UI.LoopOperatorUndoResult>((r) =>
    t("loop_operator_action_undone", {
      verb: w.success ? w.data : "unknown",
      result: r.kind === "ok" ? "ok" : "failed",
    }),
  );
  if (!validKey(k) || typeof actionId !== "number" || !Number.isInteger(actionId) || actionId < 1)
    return done(fail("refused"));
  if (!l) return done(fail("no_server"));
  const c = await callLoop(l.gateway, LP.LOOP_OPERATOR_ACTIONS_UNDO, {
    project: k,
    actionId,
    confirmed: true,
    actor: actorOf(l),
  });
  if (c.kind === "no_server") return done(fail("no_server"));
  if (c.kind === "error") return done(fail(failOf(c.reason)));
  return done(
    LP.LoopOperatorActionsUndoResultSchema.safeParse(c.result).success
      ? { kind: "ok" }
      : fail("refused"),
  );
};

export const retryLoopIntents = async (
  l: LoopOpt,
  k: unknown,
  id: unknown,
  t: Track,
): Promise<UI.LoopRetryIntentsResult> => {
  const done = tap<UI.LoopRetryIntentsResult>((r) =>
    t("loop_intents_retried", {
      result: (r.kind === "ok"
        ? "ok"
        : normRes(r.reason)) as EventProps<"loop_intents_retried">["result"],
      retried: r.kind === "ok" ? r.retried : 0,
    }),
  );
  const res = await ticketRpc(l, k, id, LP.LOOP_INTENTS_RETRY, LP.LoopIntentsRetryResultSchema);
  if (res.kind === "bad_key") return fail("refused");
  if (res.kind === "no_server") return done(fail("no_server"));
  if (res.kind === "error") return done(fail(failOf(res.reason)));
  return done(res.kind === "ok" ? { kind: "ok", retried: res.data.retried } : fail("refused"));
};

export const actOnTicket = async (
  l: LoopOpt,
  k: unknown,
  id: unknown,
  act: unknown,
  ok: unknown,
  t: Track,
  why?: unknown,
  surf?: unknown,
  opts?: unknown,
): Promise<UI.LoopActResult> => {
  if (act !== "approve" && act !== "return" && act !== "to_backlog" && act !== "to_todo")
    return fail("refused");
  const done = tap<UI.LoopActResult>((r) =>
    t("loop_ticket_acted", {
      action: act as UI.LoopAction,
      surface: actSurfOf(surf, opts),
      result: r.kind === "ok" ? "ok" : r.reason === "invalid_verify" ? "refused" : r.reason,
    }),
  );
  const key = idOf(k, id);
  if (!key) return fail("refused");
  if (act === "approve" && ok !== true) return done(fail("unconfirmed"));
  if (!l) return done(fail("no_server"));
  const r = typeof why === "string" ? why.trim().slice(0, 2000) : "";
  const req = {
    project: k,
    verb: act,
    keys: [key],
    ...(act === "return" && r ? { reason: r } : {}),
    confirmed: ok === true,
    actor: actorOf(l),
    actorKind: "desktop",
  };
  const c = await callLoop(l.gateway, LP.LOOP_TICKETS_ACT, req);
  if (c.kind === "no_server") return done(fail("no_server"));
  if (c.kind === "error") return done(fail(failOf(c.reason)));
  const one = LP.LoopTicketsActResultSchema.safeParse(c.result).data?.results[0];
  if (!one) return done(fail("refused"));
  if (one.status === "ok") return done({ kind: "ok" });
  if (one.status === "failed") {
    return done({
      kind: "failed",
      reason: failOf(one.reason),
      ...opt("missing", one.missing),
      ...opt("message", one.message),
    });
  }
  return done(fail(one.reason === "not_found" ? "not_found" : "not_allowed"));
};

export const createTicket = async (
  l: LoopOpt,
  k: unknown,
  input: unknown,
  t?: Track,
): Promise<UI.LoopCreateTicketResult> => {
  if (!validKey(k) || typeof input !== "object" || input === null) return fail("refused");
  const obj = input as Record<string, unknown>;
  const parsed = LP.LoopTicketsCreateParamsSchema.safeParse({
    project: k,
    title: obj.title,
    ...opt("body", obj.body),
    ...opt("type", obj.type),
    ...opt("priority", obj.priority),
    ...opt("idempotencyKey", obj.idempotencyKey),
    actor: l ? actorOf(l) : "desktop",
    actorKind: "desktop",
  });
  if (!parsed.success) return fail("refused");
  const done = tap<UI.LoopCreateTicketResult>((r) =>
    t?.("loop_ticket_written", {
      action: "create",
      result: r.kind === "ok" ? "success" : "failure",
    }),
  );
  if (!l) return done(fail("no_server"));
  const c = await callLoop(l.gateway, LP.LOOP_TICKETS_CREATE, parsed.data);
  if (c.kind === "no_server") return done(fail("no_server"));
  if (c.kind === "error")
    return done(fail(c.code === -32601 ? "unsupported" : writeFailOf(c.reason)));
  const p = LP.LoopTicketsCreateResultSchema.safeParse(c.result);
  if (!p.success) return done(fail("refused"));
  if (p.data.status === "failed") return done(fail(p.data.reason));
  return done({ kind: "ok", identifier: p.data.key });
};

export const updateTicket = async (
  l: LoopOpt,
  k: unknown,
  id: unknown,
  input: unknown,
  t?: Track,
): Promise<UI.LoopUpdateTicketResult> => {
  const key = idOf(k, id);
  if (!key || typeof input !== "object" || input === null) return fail("refused");
  const obj = input as Record<string, unknown>;
  const parsed = LP.LoopTicketsUpdateParamsSchema.safeParse({
    project: k,
    key,
    ...opt("title", obj.title),
    ...opt("body", obj.body),
    ...opt("priority", obj.priority),
    expectedUpdatedAt: obj.expectedUpdatedAt,
    actor: l ? actorOf(l) : "desktop",
    actorKind: "desktop",
  });
  if (!parsed.success) return fail("refused");
  const done = tap<UI.LoopUpdateTicketResult>((r) =>
    t?.("loop_ticket_written", {
      action: "update",
      result: r.kind === "ok" ? "success" : "failure",
    }),
  );
  if (!l) return done(fail("no_server"));
  const c = await callLoop(l.gateway, LP.LOOP_TICKETS_UPDATE, parsed.data);
  if (c.kind === "no_server") return done(fail("no_server"));
  if (c.kind === "error")
    return done(fail(c.code === -32601 ? "unsupported" : writeFailOf(c.reason)));
  const p = LP.LoopTicketsUpdateResultSchema.safeParse(c.result);
  if (!p.success) return done(fail("refused"));
  if (p.data.status === "failed") return done(fail(p.data.reason));
  return done({ kind: "ok", identifier: p.data.key, ...opt("updatedAt", p.data.updatedAt) });
};

type GatewayRestResult =
  | { kind: "ok"; data: unknown }
  | { kind: "failed"; reason: string; message?: string };

const statusReasonOf = (status: number): string =>
  status === 400
    ? "invalid_request"
    : status === 401
      ? "unauthorized"
      : status === 403
        ? "forbidden"
        : status === 404
          ? "not_found"
          : status === 409
            ? "conflict"
            : status === 413
              ? "payload_too_large"
              : status === 503
                ? "unavailable"
                : `http_${status}`;

const callGatewayRest = async (
  gw: LoopGateway,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
  ms = 20_000,
): Promise<GatewayRestResult> => {
  const st = gw.status?.();
  if (st && (!st.open || st.state !== "signed-in")) return fail("no_server");
  const issuer = gw.client().issuer.replace(/\/+$/, "");
  if (!issuer) return fail("no_server");
  const tok = await gw.tokenFor(issuer).catch(() => undefined);
  if (tok === undefined) return fail("no_server");
  const doFetch = gw.fetch ?? fetch;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const send = async (bearer: string) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    const headers: Record<string, string> = { authorization: `Bearer ${bearer}` };
    if (payload !== undefined) headers["content-type"] = "application/json";
    try {
      return await doFetch(`${issuer}${path}`, {
        method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        signal: ctrl.signal,
      });
    } catch {
      return undefined;
    } finally {
      clearTimeout(t);
    }
  };
  let res = await send(tok);
  if (res?.status === 401) {
    try {
      await gw.renewNow();
      res = await send(await gw.tokenFor(issuer));
    } catch {
      return fail("no_server");
    }
  }
  if (!res) return fail("no_server");
  let parsedBody: unknown;
  try {
    parsedBody = await res.json();
  } catch {
    parsedBody = undefined;
  }
  if (!res.ok) {
    const err = LP.LoopTicketDocumentErrorSchema.safeParse(parsedBody);
    if (err.success) {
      return {
        kind: "failed",
        reason: err.data.error,
        ...opt("message", err.data.message),
      };
    }
    return fail(statusReasonOf(res.status));
  }
  return { kind: "ok", data: parsedBody };
};

const hasControlChar = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
};

type LineSpan = { start: number; textEnd: number; end: number; text: string };
type FenceState = { char: string; len: number } | undefined;

const scanLines = (text: string): LineSpan[] => {
  const spans: LineSpan[] = [];
  let i = 0;
  while (i < text.length) {
    const nl = text.indexOf("\n", i);
    if (nl === -1) {
      spans.push({ start: i, textEnd: text.length, end: text.length, text: text.slice(i) });
      break;
    }
    const textEnd = nl > i && text[nl - 1] === "\r" ? nl - 1 : nl;
    spans.push({ start: i, textEnd, end: nl + 1, text: text.slice(i, textEnd) });
    i = nl + 1;
  }
  return spans;
};

const stepFence = (line: string, fence: FenceState): { fence: FenceState; fenced: boolean } => {
  if (!fence) {
    const open = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open) {
      const delim = open[1] as string;
      const ch = delim[0] as string;
      if (ch !== "`" || !(open[2] ?? "").includes("`"))
        return { fence: { char: ch, len: delim.length }, fenced: true };
    }
    return { fence: undefined, fenced: false };
  }
  const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (close) {
    const delim = close[1] as string;
    if (delim[0] === fence.char && delim.length >= fence.len)
      return { fence: undefined, fenced: true };
  }
  return { fence, fenced: true };
};

const graphHeadingPattern = (name: string) =>
  new RegExp(
    `^(#{1,6})\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s*(?:[:：（(#]|$)|\\s+[—–-])`,
  );
const GRAPH_HEADING_PATTERNS = [graphHeadingPattern("执行图"), graphHeadingPattern("Task Graph")];

const findGraphSection = (
  body: string,
): { start: number; bodyStart: number; end: number } | undefined => {
  const lines = scanLines(body);
  for (const pattern of GRAPH_HEADING_PATTERNS) {
    let fence: FenceState;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      const st = stepFence(line.text, fence);
      fence = st.fence;
      if (st.fenced) continue;
      const match = pattern.exec(line.text.trim());
      if (!match) continue;
      const level = (match[1] ?? "").length;
      let endIdx = i + 1;
      let inner: FenceState;
      while (endIdx < lines.length) {
        const nextLine = lines[endIdx];
        if (!nextLine) break;
        const nextSt = stepFence(nextLine.text, inner);
        inner = nextSt.fence;
        if (!nextSt.fenced) {
          const nextHeading = /^(#{1,6})\s/.exec(nextLine.text.trim());
          if (nextHeading && (nextHeading[1] ?? "").length <= level) break;
        }
        endIdx++;
      }
      return {
        start: line.start,
        bodyStart: line.end,
        end: endIdx < lines.length ? (lines[endIdx]?.start ?? body.length) : body.length,
      };
    }
  }
  return undefined;
};

const toStepSpec = (s: LP.LoopGraphNodeSpec): UI.LoopStepSpec => ({
  id: s.id,
  title: s.title,
  goal: s.goal,
  dependsOn: [...s.dependsOn],
  verify: [...s.verify],
  ...(s.filesHint.length > 0 ? { filesHint: [...s.filesHint] } : {}),
  ...(s.role !== undefined ? { role: s.role } : {}),
});

const serializeStep = (s: UI.LoopStepSpec) => ({
  id: s.id,
  title: s.title,
  goal: s.goal,
  dependsOn: [...s.dependsOn],
  ...(s.filesHint && s.filesHint.length > 0 ? { filesHint: [...s.filesHint] } : {}),
  ...(s.role !== undefined ? { role: s.role } : {}),
  verify: [...s.verify],
});

export type ExtractedBodySteps =
  | { found: false; steps: [] }
  | { found: true; ok: true; steps: UI.LoopStepSpec[] }
  | { found: true; ok: false; steps: []; reason: string };

export const extractBodySteps = (body: string): ExtractedBodySteps => {
  const sec = findGraphSection(body);
  if (!sec) return { found: false, steps: [] };
  const sectionText = body.slice(sec.bodyStart, sec.end);
  const match = /```json[ \t]*\r?\n([\s\S]*?)```/i.exec(sectionText);
  if (!match) return { found: true, ok: false, steps: [], reason: "missing_json" };
  let raw: unknown;
  try {
    raw = JSON.parse(match[1] ?? "");
  } catch {
    return { found: true, ok: false, steps: [], reason: "invalid_json" };
  }
  const nodes =
    typeof raw === "object" && raw !== null && !Array.isArray(raw) && "nodes" in raw
      ? (raw as { nodes: unknown }).nodes
      : raw;
  if (!Array.isArray(nodes)) return { found: true, ok: false, steps: [], reason: "invalid_nodes" };
  const steps: UI.LoopStepSpec[] = [];
  for (const item of nodes) {
    const parsed = LP.LoopGraphNodeSpecSchema.safeParse(item);
    if (!parsed.success) return { found: true, ok: false, steps: [], reason: "invalid_nodes" };
    steps.push(toStepSpec(parsed.data));
  }
  return { found: true, ok: true, steps };
};

export const writeBodySteps = (body: string, steps: readonly UI.LoopStepSpec[]): string => {
  const sec = findGraphSection(body);
  if (steps.length === 0) {
    if (!sec) return body;
    const before = body.slice(0, sec.start);
    const after = body.slice(sec.end);
    if (after !== "") return `${before}${after}`;
    if (before.trim() === "") return "";
    return before.replace(/(?:\r?\n){2,}$/, (m) => (m.includes("\r\n") ? "\r\n" : "\n"));
  }
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const json = JSON.stringify({ nodes: steps.map(serializeStep) }, null, 2).replace(/\n/g, eol);
  const block = `## 执行图${eol}${eol}\`\`\`json${eol}${json}${eol}\`\`\``;
  if (sec) {
    const before = body.slice(0, sec.start);
    const after = body.slice(sec.end);
    if (after !== "") return `${before}${block}${eol}${eol}${after}`;
    return `${before}${block}${body.endsWith("\n") ? eol : ""}`;
  }
  if (body === "") return `${block}${eol}`;
  if (/(?:\r?\n){2}$/.test(body)) return `${body}${block}${eol}`;
  if (/\r?\n$/.test(body)) return `${body}${eol}${block}${eol}`;
  return `${body}${eol}${eol}${block}${eol}`;
};

const isStepsEditableColumn = (stateType: unknown, column: unknown): boolean => {
  if (typeof stateType === "string" && stateType.trim() !== "") {
    return stateType === "backlog" || stateType === "unstarted";
  }
  if (typeof column === "string" && column.trim() !== "") {
    const norm = column.trim().toLowerCase();
    return norm === "backlog" || norm === "todo" || norm === "to do";
  }
  return false;
};

const ticketDocPathOf = (ticketKey: string, rawPath: string): string | undefined => {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.endsWith("/")) return undefined;
  if (trimmed.includes("\\") || hasControlChar(trimmed)) return undefined;
  const segments = trimmed.split("/");
  if (segments.some((s) => s.length === 0 || s === "." || s === "..")) return undefined;
  const ticketDir = `tickets/${ticketKey}`;
  if (trimmed === ticketDir) return undefined;
  const prefix = `${ticketDir}/`;
  const full = trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
  return full.length <= 1024 ? full : undefined;
};

const enc = encodeURIComponent;

export const listTicketDocuments = async (
  l: LoopOpt,
  k: unknown,
  id: unknown,
): Promise<UI.LoopTicketDocumentsAnswer> => {
  const key = idOf(k, id);
  if (!key) return fail("invalid_request");
  if (!l) return fail("no_server");
  const res = await callGatewayRest(
    l.gateway,
    "GET",
    `/v1/projects/${enc(k as string)}/tickets/${enc(key)}/documents`,
  );
  if (res.kind !== "ok") return res;
  const p = LP.LoopTicketDocumentsListResultSchema.safeParse(res.data);
  return p.success ? { kind: "ok", documents: p.data.documents } : fail("invalid_response");
};

export const attachTicketDocument = async (
  l: LoopOpt,
  k: unknown,
  id: unknown,
  documentId: unknown,
): Promise<UI.LoopAttachTicketDocumentResult> => {
  const key = idOf(k, id);
  const parsed = key
    ? LP.LoopTicketDocumentsAttachParamsSchema.safeParse({ project: k, key, documentId })
    : undefined;
  if (!parsed?.success) return fail("invalid_request");
  if (!l) return fail("no_server");
  const res = await callGatewayRest(
    l.gateway,
    "POST",
    `/v1/projects/${enc(parsed.data.project)}/tickets/${enc(parsed.data.key)}/documents`,
    { documentId: parsed.data.documentId },
  );
  if (res.kind !== "ok") return res;
  const p = LP.LoopTicketDocumentsAttachResultSchema.safeParse(res.data);
  return p.success
    ? { kind: "ok", link: p.data.link, document: p.data.document }
    : fail("invalid_response");
};

export const detachTicketDocument = async (
  l: LoopOpt,
  k: unknown,
  id: unknown,
  documentId: unknown,
): Promise<UI.LoopDetachTicketDocumentResult> => {
  const key = idOf(k, id);
  const parsed = key
    ? LP.LoopTicketDocumentsDetachParamsSchema.safeParse({ project: k, key, documentId })
    : undefined;
  if (!parsed?.success) return fail("invalid_request");
  if (!l) return fail("no_server");
  const res = await callGatewayRest(
    l.gateway,
    "DELETE",
    `/v1/projects/${enc(parsed.data.project)}/tickets/${enc(parsed.data.key)}/documents/${enc(parsed.data.documentId)}`,
  );
  if (res.kind !== "ok") return res;
  const p = LP.LoopTicketDocumentsDetachResultSchema.safeParse(res.data);
  return p.success ? { kind: "ok", detached: p.data.detached } : fail("invalid_response");
};

export const listDocumentTickets = async (
  l: LoopOpt,
  k: unknown,
  documentId: unknown,
): Promise<UI.LoopDocumentTicketsAnswer> => {
  const parsed = validKey(k)
    ? LP.LoopDocumentTicketsListParamsSchema.safeParse({ project: k, documentId })
    : undefined;
  if (!parsed?.success) return fail("invalid_request");
  if (!l) return fail("no_server");
  const res = await callGatewayRest(
    l.gateway,
    "GET",
    `/v1/projects/${enc(parsed.data.project)}/documents/${enc(parsed.data.documentId)}/tickets`,
  );
  if (res.kind !== "ok") return res;
  const p = LP.LoopDocumentTicketsListResultSchema.safeParse(res.data);
  return p.success ? { kind: "ok", tickets: p.data.tickets } : fail("invalid_response");
};

export const createTicketDocument = async (
  l: LoopOpt,
  k: unknown,
  id: unknown,
  input: unknown,
): Promise<UI.LoopCreateTicketDocumentResult> => {
  const key = idOf(k, id);
  if (!key || typeof input !== "object" || input === null) return fail("invalid_request");
  const obj = input as Record<string, unknown>;
  const parsed = LP.LoopTicketDocumentsCreateParamsSchema.safeParse({
    project: k,
    key,
    path: obj.path,
    content: obj.content,
    ...opt("encoding", obj.encoding),
    ...opt("contentType", obj.contentType),
  });
  if (!parsed.success) return fail("invalid_request");
  const fullPath = ticketDocPathOf(key, parsed.data.path);
  if (!fullPath) return fail("invalid_request");
  if (!l) return fail("no_server");
  const created = await callGatewayRest(
    l.gateway,
    "POST",
    `/v1/projects/${enc(parsed.data.project)}/tickets/${enc(parsed.data.key)}/documents`,
    {
      path: fullPath,
      content: parsed.data.content,
      ...opt("encoding", parsed.data.encoding),
      ...opt("contentType", parsed.data.contentType),
      via: "desktop",
    },
  );
  if (created.kind !== "ok") return created;
  const p = LP.LoopTicketDocumentsCreateResultSchema.safeParse(created.data);
  if (!p.success) return fail("invalid_response");
  return {
    kind: "ok",
    document: p.data.document,
    version: p.data.version,
    link: p.data.link,
  };
};

export const saveTicketSteps = async (
  l: LoopOpt,
  k: unknown,
  id: unknown,
  input: unknown,
  t?: Track,
): Promise<UI.LoopSaveTicketStepsResult> => {
  const key = idOf(k, id);
  if (!key || typeof input !== "object" || input === null) return fail("refused");
  const obj = input as Record<string, unknown>;
  if (
    !Array.isArray(obj.steps) ||
    typeof obj.body !== "string" ||
    (obj.expectedUpdatedAt !== null && typeof obj.expectedUpdatedAt !== "string") ||
    typeof obj.column !== "string"
  ) {
    return fail("refused");
  }
  const cleared = obj.steps.length === 0;
  const done = tap<UI.LoopSaveTicketStepsResult>((r) =>
    t?.("loop_steps_saved", {
      result: r.kind === "ok" ? "ok" : r.reason,
      cleared,
    }),
  );
  if (!isStepsEditableColumn(obj.stateType, obj.column)) return done(fail("not_allowed"));
  if (!l) return done(fail("no_server"));
  let stepsToWrite: UI.LoopStepSpec[] = [];
  if (!cleared) {
    const v = await callLoop(l.gateway, LP.LOOP_GRAPH_VALIDATE, {
      project: k,
      nodes: obj.steps,
    });
    if (v.kind === "no_server") return done(fail("no_server"));
    if (v.kind === "error")
      return done(fail(v.code === -32601 ? "unsupported" : writeFailOf(v.reason)));
    const parsed = LP.LoopGraphValidateResultSchema.safeParse(v.result);
    if (!parsed.success) return done(fail("refused"));
    if (!parsed.data.ok)
      return done({ kind: "failed", reason: "invalid_graph", reasons: parsed.data.reasons });
    stepsToWrite = parsed.data.nodes.map(toStepSpec);
  }
  const nextBody = writeBodySteps(obj.body, stepsToWrite);
  const updated = await updateTicket(l, k, key, {
    body: nextBody,
    expectedUpdatedAt: obj.expectedUpdatedAt,
  });
  if (updated.kind === "failed") return done(updated);
  return done({
    kind: "ok",
    identifier: updated.identifier,
    body: nextBody,
    ...opt("updatedAt", updated.updatedAt),
  });
};

export const setTicketAgent = async (
  l: LoopOpt,
  k: unknown,
  id: unknown,
  agent: unknown,
  t?: Track,
): Promise<UI.LoopSetTicketAgentResult> => {
  const key = idOf(k, id);
  if (!key || (agent !== null && typeof agent !== "string")) return fail("refused");
  const parsed = LP.LoopTicketAgentSetParamsSchema.safeParse({
    project: k,
    key,
    agent,
    actor: l ? actorOf(l) : "desktop",
    actorKind: "desktop",
  });
  if (!parsed.success) return fail("refused");
  const done = tap<UI.LoopSetTicketAgentResult>((r) =>
    t?.("loop_ticket_agent_set", {
      agent: parsed.data.agent === null ? "project_default" : agentOf(parsed.data.agent),
      result: r.kind === "ok" ? "success" : "failure",
    }),
  );
  if (!l) return done(fail("no_server"));
  const c = await callLoop(l.gateway, LP.LOOP_TICKET_AGENT_SET, parsed.data);
  if (c.kind === "no_server") return done(fail("no_server"));
  if (c.kind === "error")
    return done(fail(c.code === -32601 ? "unsupported" : agentFailOf(c.reason)));
  const p = LP.LoopTicketAgentSetResultSchema.safeParse(c.result);
  if (!p.success) return done(fail("refused"));
  if (p.data.status === "failed")
    return done({ kind: "failed", reason: p.data.reason, ...opt("message", p.data.message) });
  return done({ kind: "ok", identifier: p.data.key, agent: p.data.agent });
};

const trimMax = (v: unknown, max: number) =>
  typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : undefined;

const parseGraphEdits = (raw: unknown): UI.LoopGraphNodeEdits | undefined => {
  if (typeof raw !== "object" || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: UI.LoopGraphNodeEdits = {};
  for (const [k, max] of [
    ["title", 200],
    ["goal", 4000],
  ] as const) {
    if (obj[k] !== undefined) {
      const t = trimMax(obj[k], max);
      if (!t) return undefined;
      out[k] = t;
    }
  }
  if (obj.verify !== undefined) {
    if (!Array.isArray(obj.verify) || !obj.verify.length || obj.verify.length > 20)
      return undefined;
    const cmds = obj.verify.map((i) => trimMax(i, 500));
    if (cmds.some((c) => !c)) return undefined;
    out.verify = cmds as string[];
  }
  return (out.title ?? out.goal ?? out.verify) !== undefined ? out : undefined;
};

export const actOnGraph = async (
  l: LoopOpt,
  k: unknown,
  id: unknown,
  nodeId: unknown,
  act: unknown,
  t: Track,
  edits?: unknown,
): Promise<UI.LoopActResult> => {
  if (act !== "retry_node" && act !== "skip_node" && act !== "edit_node") return fail("refused");
  const parsed = act === "edit_node" ? parseGraphEdits(edits) : undefined;
  if (act === "edit_node" && !parsed) return fail("refused");
  const done = tap<UI.LoopActResult>((r) =>
    t("loop_graph_acted", {
      action: act as UI.LoopGraphNodeAction,
      result: (r.kind === "ok" ? "ok" : r.reason) as EventProps<"loop_graph_acted">["result"],
    }),
  );
  const key = idOf(k, id);
  if (!key || typeof nodeId !== "string" || !nodeId || nodeId.length > 200) return fail("refused");
  if (!l) return done(fail("no_server"));
  const req = {
    project: k,
    key,
    nodeId,
    action: act,
    ...(parsed ?? {}),
    roles: GRAPH_ROLES,
    actor: actorOf(l),
    actorKind: "desktop",
  };
  const c = await callLoop(l.gateway, LP.LOOP_GRAPH_ACT, req);
  if (c.kind === "no_server") return done(fail("no_server"));
  if (c.kind === "error")
    return done(
      fail(
        c.reason === "node_not_allowed"
          ? "not_allowed"
          : c.reason === "invalid_verify"
            ? "invalid_verify"
            : failOf(c.reason),
      ),
    );
  return done(
    LP.LoopGraphActResultSchema.safeParse(c.result).success ? { kind: "ok" } : fail("refused"),
  );
};

export const CHAT_AGENT = "codex";
export type ChatDeps = {
  locationId: string;
  cwd: string;
  agents?: () => Promise<{ id: string; available: boolean }[]>;
  agentDefaults: (agent: string) => Promise<Record<string, string>>;
  createSession: (p: {
    cwd: string;
    agent: string;
    config: Record<string, string>;
    origin?: UI.SessionOrigin;
  }) => Promise<string | { problem: unknown }>;
  prompt: (sessionId: string, text: string) => Promise<void>;
  sessions?: () => Promise<
    {
      sessionId: string;
      agent?: string;
      archived?: boolean;
      lastSeq?: number;
      origin?: UI.SessionOrigin;
    }[]
  >;
  store?: TicketChatStore;
};

const cleanDefs = (raw: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(raw)
      .map(([k, v]) => [k, k === "model" ? v.trim() : v] as const)
      .filter(([, v]) => v !== ""),
  );

export const ticketChatOpeningPrompt = (projectKey: string, ticketKey: string): string =>
  [
    `This conversation is only about ticket ${ticketKey} in project ${projectKey}.`,
    `Use the built-in cycle-tickets tools (read_ticket, update_ticket) to read ${ticketKey} first and edit it when we agree on changes.`,
    `Stay focused on ${ticketKey}: help me clarify the requirement, refine the description and acceptance criteria, and ask about anything unclear.`,
  ].join("\n");

export const startTicketChat = async (
  l: LoopOpt,
  deps: ChatDeps,
  k: unknown,
  id: unknown,
  t: Track,
  pref?: unknown,
  surf?: unknown,
): Promise<UI.LoopChatResult> => {
  const chosen = typeof pref === "string" ? pref.trim() : "";
  let agent = chosen;
  let mode: "created" | "resumed" = "created";
  const done = (
    reason: UI.LoopChatFailure | "started",
    res?: UI.LoopChatResult,
  ): UI.LoopChatResult => {
    t("loop_ticket_chat", {
      result: reason,
      mode,
      agent: agentOf(agent),
      picked: chosen !== "",
      surface: surfOf(surf),
    });
    return res ?? fail(reason as UI.LoopChatFailure);
  };
  const key = idOf(k, id);
  if (!key) return fail("refused");
  const project = k as string;
  if (!l) return done("no_server");
  const read = await readTicket(l, project, key);
  if (read.kind === "no_server") return done("no_server");
  if (read.kind !== "ok") return done("refused");

  const storeKey = `${project}/${key}`;
  const stored = await deps.store?.get(storeKey).catch(() => undefined);
  const list = deps.sessions ? await deps.sessions().catch(() => undefined) : undefined;
  const opening = ticketChatOpeningPrompt(project, key);
  if (stored) {
    const match = list?.find((s) => s.sessionId === stored.sessionId);
    if (list === undefined || (match !== undefined && !match.archived)) {
      mode = "resumed";
      agent = stored.agent ?? match?.agent ?? agent;
      if (stored.prompted === false && read.ticket.chat === "new") {
        try {
          await deps.prompt(stored.sessionId, opening);
        } catch {
          return done("failed", {
            kind: "failed",
            reason: "failed",
            sessionId: stored.sessionId,
            locationId: stored.locationId,
          });
        }
        await deps.store?.set(storeKey, { ...stored, prompted: true }).catch(() => {});
      }
      return done("started", {
        kind: "resumed",
        locationId: stored.locationId,
        sessionId: stored.sessionId,
      });
    }
    await deps.store?.delete?.(storeKey).catch(() => {});
  }
  const adopted = list?.find(
    (s) =>
      !s.archived &&
      s.origin?.kind === "ticket_chat" &&
      s.origin.project === project &&
      s.origin.ticket === key,
  );
  if (adopted) {
    mode = "resumed";
    agent = adopted.agent ?? agent;
    const entry: TicketChatEntry = {
      locationId: deps.locationId,
      sessionId: adopted.sessionId,
      ...(adopted.agent ? { agent: adopted.agent } : {}),
    };
    if (adopted.lastSeq === 0 && read.ticket.chat === "new") {
      await deps.store?.set(storeKey, { ...entry, prompted: false }).catch(() => {});
      try {
        await deps.prompt(adopted.sessionId, opening);
      } catch {
        return done("failed", {
          kind: "failed",
          reason: "failed",
          sessionId: adopted.sessionId,
          locationId: deps.locationId,
        });
      }
      await deps.store?.set(storeKey, { ...entry, prompted: true }).catch(() => {});
    } else {
      await deps.store?.set(storeKey, { ...entry, prompted: true }).catch(() => {});
    }
    return done("started", {
      kind: "resumed",
      locationId: deps.locationId,
      sessionId: adopted.sessionId,
    });
  }

  if (read.ticket.chat !== "new") return done("not_allowed");
  let config: Record<string, string> = {};
  if (deps.agents) {
    const avail = await deps.agents().then(
      (x) => x.filter((a) => a.available),
      () => [],
    );
    if (!avail.length || (chosen && !avail.some((a) => a.id === chosen))) return done("failed");
    if (chosen) config = cleanDefs(await deps.agentDefaults(chosen).catch(() => ({})));
    else {
      let auto: { id: string; config: Record<string, string> } | undefined;
      let firstCfg: Record<string, string> | undefined;
      for (const [i, item] of avail.entries()) {
        const d = cleanDefs(await deps.agentDefaults(item.id).catch(() => ({})));
        if (i === 0) firstCfg = d;
        if (d.model) {
          auto = { id: item.id, config: d };
          break;
        }
      }
      agent = auto?.id ?? avail[0]?.id ?? CHAT_AGENT;
      config = auto?.config ?? firstCfg ?? {};
    }
  } else {
    agent = chosen || CHAT_AGENT;
    try {
      config = cleanDefs(await deps.agentDefaults(agent));
    } catch {
      return done("failed");
    }
    if (!config.model) return done("needs_model");
  }
  if (
    !deps.cwd ||
    !(await mkdir(deps.cwd, { recursive: true }).then(
      () => true,
      () => false,
    ))
  )
    return done("no_folder");
  let made: string | { problem: unknown };
  try {
    made = await deps.createSession({
      cwd: deps.cwd,
      agent,
      config,
      origin: { kind: "ticket_chat", project, ticket: key },
    });
  } catch (e) {
    return done((e as { code?: unknown })?.code === -32000 ? "auth_required" : "failed");
  }
  if (typeof made !== "string") return done("refused");
  await deps.store
    ?.set(storeKey, { locationId: deps.locationId, sessionId: made, agent, prompted: false })
    .catch(() => {});
  try {
    await deps.prompt(made, opening);
  } catch {
    return done("failed", {
      kind: "failed",
      reason: "failed",
      sessionId: made,
      locationId: deps.locationId,
    });
  }
  await deps.store
    ?.set(storeKey, { locationId: deps.locationId, sessionId: made, agent, prompted: true })
    .catch(() => {});
  return done("started", { kind: "started", locationId: deps.locationId, sessionId: made });
};

export type ProjectChatEntry = {
  locationId: string;
  sessionId: string;
  agent?: string;
  prompted?: boolean;
};
export type TicketChatEntry = ProjectChatEntry;

export type ProjectChatStore = {
  get: (projectKey: string) => Promise<ProjectChatEntry | undefined>;
  set: (projectKey: string, entry: ProjectChatEntry) => Promise<void>;
  delete?: (projectKey: string) => Promise<void>;
};
export type TicketChatStore = ProjectChatStore;

const parseProjectChatEntry = (raw: unknown): ProjectChatEntry | undefined => {
  if (!isRecord(raw) || typeof raw.locationId !== "string" || typeof raw.sessionId !== "string")
    return undefined;
  if (!raw.locationId || !raw.sessionId) return undefined;
  return {
    locationId: raw.locationId,
    sessionId: raw.sessionId,
    ...(typeof raw.agent === "string" && raw.agent ? { agent: raw.agent } : {}),
    ...(typeof raw.prompted === "boolean" ? { prompted: raw.prompted } : {}),
  };
};

export const memoryProjectChatStore = (): ProjectChatStore => {
  const map = new Map<string, ProjectChatEntry>();
  return {
    get: async (projectKey) => map.get(projectKey),
    set: async (projectKey, entry) => {
      map.set(projectKey, entry);
    },
    delete: async (projectKey) => {
      map.delete(projectKey);
    },
  };
};

export const fileProjectChatStore = (
  path: string,
  userKey?: () => string | undefined,
): ProjectChatStore => {
  const file = jsonFile(path, { mode: 0o600 });
  const scope = () => userKey?.()?.trim() || "default";
  let chain: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const readAll = async (): Promise<Record<string, Record<string, ProjectChatEntry>>> => {
    const raw = await file.read();
    const users = isRecord(raw?.users) ? raw.users : {};
    const out: Record<string, Record<string, ProjectChatEntry>> = {};
    for (const [u, projects] of Object.entries(users)) {
      if (!isRecord(projects)) continue;
      const entries: Record<string, ProjectChatEntry> = {};
      for (const [p, v] of Object.entries(projects)) {
        const parsed = parseProjectChatEntry(v);
        if (parsed) entries[p] = parsed;
      }
      out[u] = entries;
    }
    return out;
  };
  return {
    get(projectKey) {
      return serialize(async () => {
        const all = await readAll();
        return all[scope()]?.[projectKey];
      });
    },
    set(projectKey, entry) {
      return serialize(async () => {
        const all = await readAll();
        const u = scope();
        all[u] = { ...(all[u] ?? {}), [projectKey]: entry };
        await file.write({ users: all });
      });
    },
    delete(projectKey) {
      return serialize(async () => {
        const all = await readAll();
        const u = scope();
        const current = all[u];
        if (!current || !(projectKey in current)) return;
        delete current[projectKey];
        await file.write({ users: all });
      });
    },
  };
};

export const memoryTicketChatStore = memoryProjectChatStore;
export const fileTicketChatStore = fileProjectChatStore;

export type ProjectChatDeps = Omit<ChatDeps, "store"> & {
  store: ProjectChatStore;
};

export const projectChatOpeningPrompt = (projectKey: string): string =>
  [
    `You are the project requirements partner for ${projectKey}, working alongside the Kanban board.`,
    "Follow cycle-intent style when discussing ideas:",
    "1. Restate your understanding first so I can correct you before asking questions.",
    "2. Ask focused questions with a clear recommendation and reason, one topic at a time (at most 3 questions per turn).",
    "3. Only create a ticket after the requirement is clear and confirmed — never create a bunch of tickets at once.",
    "Use the built-in cycle-tickets tools (list_tickets, read_ticket, create_ticket, update_ticket) to inspect tickets, create new Backlog tickets, or revise existing Backlog tickets.",
    "You cannot create Epics, edit tickets outside Backlog, move columns, set auto, or approve tickets; if I ask for any of those, let me know I need to do it myself on the board.",
    "Wait for my idea and keep replies concise.",
  ].join("\n");

export const openProjectChat = async (
  l: LoopOpt,
  deps: ProjectChatDeps,
  k: unknown,
  t: Track,
  pref?: unknown,
): Promise<UI.LoopProjectChatResult> => {
  const chosen = typeof pref === "string" ? pref.trim() : "";
  let agent = chosen;
  const done = (
    result: UI.LoopProjectChatFailure | "created" | "reused",
    res?: UI.LoopProjectChatResult,
  ): UI.LoopProjectChatResult => {
    t("loop_project_chat_opened", {
      result,
      agent: agentOf(agent),
      picked: chosen !== "",
    });
    return res ?? fail(result as UI.LoopProjectChatFailure);
  };
  if (!validKey(k)) return fail("refused");
  if (!l) return done("no_server");
  const st = l.gateway.status?.();
  if (st?.state === "offline") return done("offline");
  if (st && (!st.open || st.state !== "signed-in")) return done("no_server");

  const stored = await deps.store.get(k).catch(() => undefined);
  const list = deps.sessions ? await deps.sessions().catch(() => undefined) : undefined;
  if (stored) {
    const match = list?.find((s) => s.sessionId === stored.sessionId);
    if (list === undefined || (match !== undefined && !match.archived)) {
      agent = stored.agent ?? match?.agent ?? agent;
      if (stored.prompted === false) {
        try {
          await deps.prompt(stored.sessionId, projectChatOpeningPrompt(k));
        } catch {
          return done("failed", {
            kind: "failed",
            reason: "failed",
            sessionId: stored.sessionId,
            locationId: stored.locationId,
          });
        }
        await deps.store.set(k, { ...stored, prompted: true }).catch(() => {});
      }
      return done("reused", {
        kind: "started",
        locationId: stored.locationId,
        sessionId: stored.sessionId,
        created: false,
      });
    }
    await deps.store.delete?.(k).catch(() => {});
  }
  const adopted = list?.find(
    (s) => !s.archived && s.origin?.kind === "project_chat" && s.origin.project === k,
  );
  if (adopted) {
    agent = adopted.agent ?? agent;
    const entry: ProjectChatEntry = {
      locationId: deps.locationId,
      sessionId: adopted.sessionId,
      ...(adopted.agent ? { agent: adopted.agent } : {}),
    };
    if (adopted.lastSeq === 0) {
      await deps.store.set(k, { ...entry, prompted: false }).catch(() => {});
      try {
        await deps.prompt(adopted.sessionId, projectChatOpeningPrompt(k));
      } catch {
        return done("failed", {
          kind: "failed",
          reason: "failed",
          sessionId: adopted.sessionId,
          locationId: deps.locationId,
        });
      }
      await deps.store.set(k, { ...entry, prompted: true }).catch(() => {});
    } else {
      await deps.store.set(k, { ...entry, prompted: true }).catch(() => {});
    }
    return done("reused", {
      kind: "started",
      locationId: deps.locationId,
      sessionId: adopted.sessionId,
      created: false,
    });
  }

  let config: Record<string, string> = {};
  if (deps.agents) {
    let raw: { id: string; available: boolean }[];
    try {
      raw = await deps.agents();
    } catch {
      return done("agents_unavailable");
    }
    const avail = raw.filter((a) => a.available);
    if (!avail.length || (chosen && !avail.some((a) => a.id === chosen))) return done("no_agent");
    if (chosen) {
      config = cleanDefs(await deps.agentDefaults(chosen).catch(() => ({})));
      if (!config.model) return done("needs_model");
    } else {
      let auto: { id: string; config: Record<string, string> } | undefined;
      for (const item of avail) {
        const d = cleanDefs(await deps.agentDefaults(item.id).catch(() => ({})));
        if (d.model) {
          auto = { id: item.id, config: d };
          break;
        }
      }
      if (!auto) {
        agent = avail[0]?.id ?? CHAT_AGENT;
        return done("needs_model");
      }
      agent = auto.id;
      config = auto.config;
    }
  } else {
    agent = chosen || CHAT_AGENT;
    try {
      config = cleanDefs(await deps.agentDefaults(agent));
    } catch {
      return done("failed");
    }
    if (!config.model) return done("needs_model");
  }

  if (
    !deps.cwd ||
    !(await mkdir(deps.cwd, { recursive: true }).then(
      () => true,
      () => false,
    ))
  )
    return done("no_folder");

  let made: string | { problem: unknown };
  try {
    made = await deps.createSession({
      cwd: deps.cwd,
      agent,
      config,
      origin: { kind: "project_chat", project: k },
    });
  } catch (e) {
    return done((e as { code?: unknown })?.code === -32000 ? "auth_required" : "failed");
  }
  if (typeof made !== "string") return done("refused");
  await deps.store
    .set(k, { locationId: deps.locationId, sessionId: made, agent, prompted: false })
    .catch(() => {});
  try {
    await deps.prompt(made, projectChatOpeningPrompt(k));
  } catch {
    return done("failed", {
      kind: "failed",
      reason: "failed",
      sessionId: made,
      locationId: deps.locationId,
    });
  }
  await deps.store
    .set(k, { locationId: deps.locationId, sessionId: made, agent, prompted: true })
    .catch(() => {});
  return done("created", {
    kind: "started",
    locationId: deps.locationId,
    sessionId: made,
    created: true,
  });
};

export type OriginChatManager = {
  createSession: (
    loc: string,
    p: UI.NewSession,
  ) => Promise<string | { problem: UI.EnvironmentRefusal }>;
  prompt: (
    loc: string,
    sid: string,
    content: string | UI.PromptBlock[],
    o?: { steer?: boolean; via?: unknown },
  ) => Promise<void>;
};

export const withOriginChatPrompts = <T extends OriginChatManager>(
  manager: T,
  stores: {
    projectChatStore: ProjectChatStore;
    ticketChatStore: TicketChatStore;
  },
): T => {
  type ChatOrigin = Extract<UI.SessionOrigin, { kind: "project_chat" | "ticket_chat" }>;
  const pending = new Map<string, { origin: ChatOrigin; agent?: string }>();
  const keyOf = (loc: string, sid: string) => `${loc}\0${sid}`;
  const storeTarget = (origin: ChatOrigin) =>
    origin.kind === "project_chat"
      ? { store: stores.projectChatStore, key: origin.project }
      : { store: stores.ticketChatStore, key: `${origin.project}/${origin.ticket}` };

  const createSession = async (
    loc: string,
    p: UI.NewSession,
  ): Promise<string | { problem: UI.EnvironmentRefusal }> => {
    const res = await manager.createSession(loc, p);
    if (
      typeof res === "string" &&
      (p.origin?.kind === "project_chat" || p.origin?.kind === "ticket_chat")
    ) {
      const origin = p.origin;
      const agent = typeof p.agent === "string" && p.agent ? p.agent : undefined;
      pending.set(keyOf(loc, res), { origin, ...(agent ? { agent } : {}) });
      const { store, key } = storeTarget(origin);
      const existing = await store.get(key).catch(() => undefined);
      if (existing === undefined) {
        await store
          .set(key, {
            locationId: loc,
            sessionId: res,
            ...(agent ? { agent } : {}),
            prompted: false,
          })
          .catch(() => {});
      }
    }
    return res;
  };

  const prompt = async (
    loc: string,
    sid: string,
    content: string | UI.PromptBlock[],
    o?: { steer?: boolean; via?: unknown },
  ): Promise<void> => {
    const k = keyOf(loc, sid);
    const entry = pending.get(k);
    if (!entry) return manager.prompt(loc, sid, content, o);
    pending.delete(k);
    const opening =
      entry.origin.kind === "project_chat"
        ? projectChatOpeningPrompt(entry.origin.project)
        : ticketChatOpeningPrompt(entry.origin.project, entry.origin.ticket);
    const combined: string | UI.PromptBlock[] =
      typeof content === "string"
        ? `${opening}\n\n${content}`
        : [{ type: "text", text: opening }, ...content];
    try {
      await manager.prompt(loc, sid, combined, o);
    } catch (error) {
      pending.set(k, entry);
      throw error;
    }
    const { store, key } = storeTarget(entry.origin);
    const stored = await store.get(key).catch(() => undefined);
    if (stored === undefined || (stored.locationId === loc && stored.sessionId === sid)) {
      await store
        .set(key, {
          locationId: loc,
          sessionId: sid,
          ...(entry.agent ? { agent: entry.agent } : {}),
          prompted: true,
        })
        .catch(() => {});
    }
  };

  return new Proxy(manager, {
    get(target, prop) {
      if (prop === "createSession") return createSession;
      if (prop === "prompt") return prompt;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};

export const retireKeyFile = (path: string, tell: () => void): Promise<boolean> =>
  rm(path).then(
    () => {
      tell();
      return true;
    },
    () => false,
  );

export const answerRuns = async (
  feed: { read: () => Promise<UI.LoopRunsAnswer> } | undefined,
  t: (ev: "loop_runs_read", p: { result: UI.LoopRunsAnswer["kind"] }) => void,
): Promise<UI.LoopRunsAnswer> => {
  const runs: UI.LoopRunsAnswer = feed ? await feed.read() : { kind: "disconnected" };
  t("loop_runs_read", { result: runs.kind });
  return runs;
};

export const answerTimeline = async (
  l: LoopOpt,
  k: unknown,
  opts: unknown,
  t: (ev: "loop_timeline_read", p: { result: UI.LoopTimelineAnswer["kind"] }) => void,
): Promise<UI.LoopTimelineAnswer> => {
  if (!l) return NO_SERVER;
  if (!validKey(k)) return UNREACHABLE;
  const o = typeof opts === "object" && opts !== null ? (opts as Record<string, unknown>) : {};
  const lim =
    typeof o.limit === "number" && Number.isInteger(o.limit) && o.limit >= 1 && o.limit <= 100
      ? o.limit
      : undefined;
  const bef = typeof o.before === "string" && o.before !== "" ? o.before : undefined;
  const res = await projRpc(l, k, LP.LOOP_TIMELINE_LIST, LP.LoopTimelineListResultSchema, {
    ...opt("limit", lim),
    ...opt("before", bef),
  });
  const ans: UI.LoopTimelineAnswer =
    res.kind === "no_server"
      ? NO_SERVER
      : res.kind === "ok"
        ? { kind: "ok", ...res.data }
        : UNREACHABLE;
  t("loop_timeline_read", { result: ans.kind });
  return ans;
};

export const answerStats = async (
  l: LoopOpt,
  k: unknown,
  t: (ev: "loop_stats_read", p: { result: UI.LoopStatsAnswer["kind"] }) => void,
): Promise<UI.LoopStatsAnswer> => {
  const res = await projRpc(l, k, LP.LOOP_STATS_GET, LP.LoopStatsGetResultSchema);
  const ans: UI.LoopStatsAnswer =
    res.kind === "no_server"
      ? NO_SERVER
      : res.kind === "error" && res.code === -32601
        ? { kind: "unsupported" }
        : res.kind === "ok"
          ? { kind: "ok", stats: res.data }
          : UNREACHABLE;
  t("loop_stats_read", { result: ans.kind });
  return ans;
};

export const repoDisplayName = (url: string): string | null => {
  const t = url.trim();
  if (!t || /^file:\/\//i.test(t)) return null;
  const rest = /^[a-z+]+:\/\//i.test(t)
    ? t.replace(/^[a-z+]+:\/\/(?:[^/@]*@)?[^/]+\//i, "")
    : /^[^@/\s]+@[^:\s]+:/.test(t)
      ? t.replace(/^[^@/\s]+@[^:\s]+:/, "")
      : null;
  if (rest === null) return null;
  const p = rest.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  return /^[\w.-]+(?:\/[\w.-]+)+$/.test(p) ? p : null;
};

const runGit = (cwd: string, args: string[]): Promise<string | null> => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete env[k];
  return new Promise((r) =>
    execFile("git", ["-C", cwd, ...args], { timeout: 3_000, encoding: "utf8", env }, (e, out) =>
      r(e || !out.trim() ? null : out.trim()),
    ),
  );
};

export const readWorkspaceRepo = async (cwd: unknown): Promise<string | null> => {
  if (typeof cwd !== "string" || !cwd || !isAbsolute(cwd)) return null;
  const origin = await runGit(cwd, ["remote", "get-url", "--", "origin"]);
  if (origin !== null) return repoDisplayName(origin);
  const first = (await runGit(cwd, ["remote"]))?.split(/\r?\n/)[0]?.trim();
  const url = first ? await runGit(cwd, ["remote", "get-url", "--", first]) : null;
  return url === null ? null : repoDisplayName(url);
};

export type SessionTicketLink = {
  locationId: string;
  sessionId: string;
  project: string;
  ticket: string;
  linkedAt: string;
};

export type SessionTicketLinkStore = {
  list: () => Promise<SessionTicketLink[]>;
  forSession: (locationId: string, sessionId: string) => Promise<SessionTicketLink[]>;
  forTicket: (project: string, ticket: string) => Promise<SessionTicketLink[]>;
  link: (
    entry: Omit<SessionTicketLink, "linkedAt"> & { linkedAt?: string },
  ) => Promise<SessionTicketLink>;
};

const parseSessionTicketLink = (raw: unknown): SessionTicketLink | undefined => {
  if (!isRecord(raw)) return undefined;
  const { locationId, sessionId, project, ticket, linkedAt } = raw;
  if (
    typeof locationId !== "string" ||
    !locationId ||
    typeof sessionId !== "string" ||
    !sessionId ||
    typeof project !== "string" ||
    !project ||
    typeof ticket !== "string" ||
    !ticket ||
    typeof linkedAt !== "string" ||
    !linkedAt
  ) {
    return undefined;
  }
  return { locationId, sessionId, project, ticket, linkedAt };
};

const sameSessionTicketLink = (a: SessionTicketLink, b: Omit<SessionTicketLink, "linkedAt">) =>
  a.locationId === b.locationId &&
  a.sessionId === b.sessionId &&
  a.project === b.project &&
  a.ticket === b.ticket;

export const memorySessionTicketLinkStore = (): SessionTicketLinkStore => {
  const entries: SessionTicketLink[] = [];
  return {
    list: async () => [...entries],
    forSession: async (locationId, sessionId) =>
      entries.filter((e) => e.locationId === locationId && e.sessionId === sessionId),
    forTicket: async (project, ticket) =>
      entries.filter((e) => e.project === project && e.ticket === ticket),
    link: async (entry) => {
      const existing = entries.find((e) => sameSessionTicketLink(e, entry));
      if (existing) return existing;
      const next: SessionTicketLink = {
        locationId: entry.locationId,
        sessionId: entry.sessionId,
        project: entry.project,
        ticket: entry.ticket,
        linkedAt: entry.linkedAt ?? new Date().toISOString(),
      };
      entries.push(next);
      return next;
    },
  };
};

export const fileSessionTicketLinkStore = (
  path: string,
  userKey?: () => string | undefined,
): SessionTicketLinkStore => {
  const file = jsonFile(path, { mode: 0o600 });
  const scope = () => userKey?.()?.trim() || "default";
  let chain: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const readAll = async (): Promise<Record<string, SessionTicketLink[]>> => {
    const raw = await file.read();
    const users = isRecord(raw?.users) ? raw.users : {};
    const out: Record<string, SessionTicketLink[]> = {};
    for (const [u, items] of Object.entries(users)) {
      if (!Array.isArray(items)) continue;
      const parsed: SessionTicketLink[] = [];
      for (const item of items) {
        const entry = parseSessionTicketLink(item);
        if (entry) parsed.push(entry);
      }
      out[u] = parsed;
    }
    return out;
  };
  return {
    list() {
      return serialize(async () => [...((await readAll())[scope()] ?? [])]);
    },
    forSession(locationId, sessionId) {
      return serialize(async () =>
        ((await readAll())[scope()] ?? []).filter(
          (e) => e.locationId === locationId && e.sessionId === sessionId,
        ),
      );
    },
    forTicket(project, ticket) {
      return serialize(async () =>
        ((await readAll())[scope()] ?? []).filter(
          (e) => e.project === project && e.ticket === ticket,
        ),
      );
    },
    link(entry) {
      return serialize(async () => {
        const all = await readAll();
        const u = scope();
        const list = all[u] ?? [];
        const existing = list.find((e) => sameSessionTicketLink(e, entry));
        if (existing) return existing;
        const next: SessionTicketLink = {
          locationId: entry.locationId,
          sessionId: entry.sessionId,
          project: entry.project,
          ticket: entry.ticket,
          linkedAt: entry.linkedAt ?? new Date().toISOString(),
        };
        all[u] = [...list, next];
        await file.write({ users: all });
        return next;
      });
    },
  };
};

export const applySessionTicketLinks = (
  sessions: readonly UI.SessionSummary[],
  links: readonly SessionTicketLink[],
): UI.SessionSummary[] => {
  if (links.length === 0) return [...sessions];
  const latestBySession = new Map<string, SessionTicketLink>();
  for (const link of links) {
    latestBySession.set(`${link.locationId}\0${link.sessionId}`, link);
  }
  return sessions.map((session) => {
    if (session.origin !== undefined) return session;
    const match = latestBySession.get(`${session.locationId}\0${session.sessionId}`);
    if (!match) return session;
    return {
      ...session,
      origin: { kind: "ticket_chat", project: match.project, ticket: match.ticket },
    };
  });
};

export type RecordCreatedTicketDeps = {
  links: SessionTicketLinkStore;
  ticketChatStore?: TicketChatStore;
  sessionOf?: (locationId: string, sessionId: string) => UI.SessionSummary | undefined;
};

export const recordTicketCreatedFromSession = async (
  deps: RecordCreatedTicketDeps,
  locationId: string,
  change: TicketChanged,
): Promise<SessionTicketLink | undefined> => {
  if (change.kind !== "created") return undefined;
  const project = change.project.trim();
  const ticket = change.key.trim();
  const sessionId = change.sessionId.trim();
  if (!project || !ticket || !sessionId) return undefined;

  const existingSession = deps.sessionOf?.(locationId, sessionId);
  if (existingSession?.origin !== undefined) {
    const origin = existingSession.origin;
    const isLinkDerived =
      origin.kind === "ticket_chat" &&
      (await deps.links.forSession(locationId, sessionId)).some(
        (entry) => entry.project === origin.project && entry.ticket === origin.ticket,
      );
    if (!isLinkDerived) return undefined;
  }

  const link = await deps.links.link({ locationId, sessionId, project, ticket });
  if (deps.ticketChatStore) {
    const storeKey = `${project}/${ticket}`;
    const existing = await deps.ticketChatStore.get(storeKey).catch(() => undefined);
    if (existing === undefined) {
      const agent = existingSession?.agent?.trim() || undefined;
      await deps.ticketChatStore
        .set(storeKey, {
          locationId,
          sessionId,
          ...(agent ? { agent } : {}),
          prompted: true,
        })
        .catch(() => {});
    }
  }
  return link;
};
