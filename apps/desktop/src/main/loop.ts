import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { agentOf, type EventProps } from "@cycle/analytics/events";
import {
  LOOP_API_PROJECTS_LIST,
  LOOP_BOARD_GET,
  LOOP_EVENTS_LIST,
  LOOP_GRAPH_ACT,
  LOOP_INTENTS_RETRY,
  LOOP_NOTICES_LIST,
  LOOP_OPERATOR_ACTIONS_LIST,
  LOOP_OPERATOR_ACTIONS_UNDO,
  LOOP_RUN_CANCEL,
  LOOP_RUN_DISMISS,
  LOOP_RUN_GET,
  LOOP_RUNS_LIST,
  LOOP_STATS_GET,
  LOOP_TICKET_GET,
  LOOP_TICKETS_ACT,
  LOOP_TIMELINE_LIST,
  LoopBoardSchema,
  LoopEventsListResultSchema,
  LoopGraphActResultSchema,
  LoopIntentsRetryResultSchema,
  LoopNoticesListResultSchema,
  LoopOperatorActionsListResultSchema,
  LoopOperatorActionsUndoResultSchema,
  LoopOperatorVerbSchema,
  LoopProjectsListResultSchema,
  LoopRunCancelResultSchema,
  LoopRunDetailSchema,
  LoopRunDismissResultSchema,
  LoopRunsListResultSchema,
  LoopStatsGetResultSchema,
  LoopTicketDetailSchema,
  LoopTicketsActResultSchema,
  LoopTimelineListResultSchema,
} from "@cycle/protocol/loop";
import type {
  LoopActFailure,
  LoopAction,
  LoopActResult,
  LoopBoardAnswer,
  LoopCancelRunResult,
  LoopChatFailure,
  LoopChatResult,
  LoopDismissBlockedRunResult,
  LoopGraphNodeAction,
  LoopGraphNodeEdits,
  LoopManyItem,
  LoopManyResult,
  LoopNoticesAnswer,
  LoopOperatorActionsAnswer,
  LoopOperatorUndoResult,
  LoopProjectsAnswer,
  LoopRetryIntentsResult,
  LoopRunAnswer,
  LoopRunsAnswer,
  LoopStatsAnswer,
  LoopTicketAnswer,
  LoopTimelineAnswer,
} from "@cycle/ui/api";

export type LoopGateway = {
  status?: () => { open: boolean; state: string };
  client: () => { issuer: string };
  tokenFor: (expectedIssuer: string) => Promise<string>;
  renewNow: () => Promise<unknown>;
  fetch?: typeof fetch;
};

export type LoopOptions = {
  gateway: LoopGateway;
  actor?: () => string;
};

export type Called =
  | { kind: "ok"; result: unknown }
  | { kind: "error"; code: number; reason: string | undefined }
  | { kind: "no_server" };

const CALL_TIMEOUT_MS = 20_000;
const MANY_MAX = 50;
const REASON_MAX = 2000;
const NODE_ID_MAX = 200;
const DEFAULT_ACTOR = "desktop";
const FEED_PAGES = 20;
const RUNS_REREAD_TICKS = 15;
const MISSES_TO_AWAY = 3;
const GRAPH_ROLES = ["dev", "qa", "research", "design"];
const PROJECT_KEY = /^(?:[A-Za-z0-9_-]{1,32}\.)?[A-Za-z0-9_-]{1,32}$/;
const IDENTIFIER = /^((?:[A-Za-z0-9_-]{1,32}\.)?[A-Za-z0-9_-]{1,32})-(\d{1,9})$/;

export const callLoop = async (
  gateway: LoopGateway,
  method: string,
  params?: unknown,
  timeoutMs = CALL_TIMEOUT_MS,
): Promise<Called> => {
  const status = gateway.status?.();
  if (status !== undefined && (!status.open || status.state !== "signed-in"))
    return { kind: "no_server" };
  const issuer = gateway.client().issuer.replace(/\/+$/, "");
  if (issuer === "") return { kind: "no_server" };
  let token: string;
  try {
    token = await gateway.tokenFor(issuer);
  } catch {
    return { kind: "no_server" };
  }
  const doFetch = gateway.fetch ?? fetch;
  const url = `${issuer}/loop/rpc`;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method,
    ...(params === undefined ? {} : { params }),
  });
  const post = async (bearer: string): Promise<Response | undefined> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await doFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body,
        signal: controller.signal,
      });
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  let response = await post(token);
  if (response?.status === 401) {
    try {
      await gateway.renewNow();
      response = await post(await gateway.tokenFor(issuer));
    } catch {
      return { kind: "no_server" };
    }
  }
  if (response?.status !== 200) return { kind: "no_server" };
  try {
    const reply = (await response.json()) as {
      result?: unknown;
      error?: { code?: unknown; data?: { reason?: unknown } };
    };
    if (reply === null || typeof reply !== "object") return { kind: "no_server" };
    if (reply.error !== undefined) {
      return {
        kind: "error",
        code: typeof reply.error.code === "number" ? reply.error.code : 0,
        reason: typeof reply.error.data?.reason === "string" ? reply.error.data.reason : undefined,
      };
    }
    return { kind: "ok", result: reply.result };
  } catch {
    return { kind: "no_server" };
  }
};

export const readLoopProjects = async (gateway: LoopGateway): Promise<LoopProjectsAnswer> => {
  const called = await callLoop(gateway, LOOP_API_PROJECTS_LIST, undefined, 3000);
  const parsed =
    called.kind === "ok" ? LoopProjectsListResultSchema.safeParse(called.result) : undefined;
  return parsed?.success
    ? { kind: "ok", projects: parsed.data.projects }
    : { kind: "disconnected" };
};

export const runningOf = (answer: Called): LoopRunsAnswer => {
  const parsed =
    answer.kind === "ok" ? LoopRunsListResultSchema.safeParse(answer.result) : undefined;
  if (!parsed?.success) return { kind: "disconnected" };
  return {
    kind: "ok",
    running: Object.fromEntries(
      parsed.data.projects.map((p) => [
        p.projectKey,
        p.runs.filter((r) => r.state === "active").map((r) => r.key),
      ]),
    ),
  };
};

export type FeedDeps = {
  call: (method: string, params?: unknown) => Promise<Called>;
  changed: (runs: LoopRunsAnswer) => void;
  activity?: (projectKeys: string[]) => void;
  lazy?: boolean;
};

export const readLoopRuns = async (gateway: LoopGateway): Promise<LoopRunsAnswer> =>
  runningOf(await callLoop(gateway, LOOP_RUNS_LIST, undefined, 3000));

export const loopFeed = (deps: FeedDeps) => {
  const last = new Map<string, number>();
  const seeded = new Set<string>();
  const backoff = new Map<string, { failures: number; nextAt: number }>();
  const high = new Map<string, number>();
  let told: LoopRunsAnswer | undefined;
  let busy = false;
  let ticks = 0;
  let wanted = !deps.lazy;
  let recheck = false;
  let misses = 0;
  let issued = 0;
  let applied = 0;
  let seededNow = false;

  const readRuns = async (): Promise<LoopRunsAnswer> => {
    const stamp = ++issued;
    let runs = runningOf(await deps.call(LOOP_RUNS_LIST));
    if (stamp < applied) return told ?? runs;
    applied = stamp;
    misses = runs.kind === "ok" ? 0 : misses + 1;
    if (runs.kind !== "ok" && told?.kind === "ok" && misses < MISSES_TO_AWAY) runs = told;
    const same = told !== undefined && JSON.stringify(told) === JSON.stringify(runs);
    told = runs;
    if (!same)
      try {
        deps.changed(runs);
      } catch {}
    return runs;
  };

  const pull = async (projectKey: string): Promise<"fresh" | "quiet" | "away" | "broken"> => {
    let fresh = false;
    let reset = false;
    for (let page = 0; page < FEED_PAGES; page++) {
      const after = last.get(projectKey) ?? 0;
      const answer = await deps.call(LOOP_EVENTS_LIST, {
        projectKey,
        afterSeq: after,
        limit: 1000,
      });
      if (answer.kind === "no_server") return "away";
      if (answer.kind === "error") {
        if (!reset && (answer.reason === "seq_gone" || answer.reason === "seq_ahead")) {
          reset = true;
          fresh = true;
          last.set(projectKey, 0);
          high.set(projectKey, 0);
          continue;
        }
        return "broken";
      }
      const parsed = LoopEventsListResultSchema.safeParse(answer.result);
      if (!parsed.success) return "broken";
      const history = !seeded.has(projectKey);
      if (history) seededNow = true;
      let top = after;
      for (const event of parsed.data.events) {
        if (event.seq <= top) continue;
        top = event.seq;
        if (!history && event.seq > (high.get(projectKey) ?? 0)) fresh = true;
      }
      high.set(projectKey, Math.max(high.get(projectKey) ?? 0, top));
      last.set(projectKey, Math.max(top, parsed.data.lastSeq));
      if (!parsed.data.hasMore) {
        seeded.add(projectKey);
        return fresh ? "fresh" : "quiet";
      }
    }
    return fresh ? "fresh" : "quiet";
  };

  const pullOne = async (projectKey: string) => {
    const wait = backoff.get(projectKey);
    if (wait !== undefined && ticks < wait.nextAt) return "quiet" as const;
    const got = await pull(projectKey);
    if (got === "broken") {
      const failures = (wait?.failures ?? 0) + 1;
      backoff.set(projectKey, { failures, nextAt: ticks + Math.min(2 ** (failures - 1) - 1, 30) });
    } else backoff.delete(projectKey);
    return got;
  };

  const drainProjects = async (
    keys: string[],
    activeProjects: Set<string>,
  ): Promise<{ fresh: boolean; away: boolean }> => {
    let fresh = false;
    for (const key of keys) {
      const got = await pullOne(key);
      if (got === "fresh") {
        fresh = true;
        activeProjects.add(key);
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
        let read = !wasOk || recheck || ticks % RUNS_REREAD_TICKS === 0;
        const activeProjects = new Set<string>();
        seededNow = false;
        let fresh = false;
        let wentAway = false;
        if (told?.kind === "ok") {
          const drained = await drainProjects(Object.keys(told.running), activeProjects);
          fresh = drained.fresh;
          wentAway = drained.away;
          if (wentAway) read = true;
        }
        if (fresh) read = true;
        if (read) {
          let runs = await readRuns();
          if (runs.kind === "ok" && !wasOk) {
            const drained = await drainProjects(Object.keys(runs.running), activeProjects);
            if (drained.away) wentAway = true;
            if (drained.fresh) runs = await readRuns();
          }
          recheck = fresh || !wasOk;
        }
        if (activeProjects.size > 0 && !wentAway && misses === 0 && told?.kind === "ok")
          try {
            deps.activity?.([...activeProjects]);
          } catch {}
        if (seededNow) recheck = true;
      } finally {
        busy = false;
      }
    },
    async read(): Promise<LoopRunsAnswer> {
      wanted = true;
      return readRuns();
    },
    lastSeq: (projectKey: string) => last.get(projectKey) ?? 0,
  };
};

const validKey = (key: unknown): key is string => typeof key === "string" && PROJECT_KEY.test(key);
const identifierOf = (projectKey: unknown, identifier: unknown): string | undefined => {
  if (!validKey(projectKey) || typeof identifier !== "string") return undefined;
  const prefix = IDENTIFIER.exec(identifier)?.[1];
  return prefix !== undefined && (prefix === projectKey || prefix === projectKey.split(".").pop())
    ? identifier
    : undefined;
};
const surfaceOf = (surface: unknown): "card" | "drawer" => (surface === "card" ? "card" : "drawer");
const actSurfaceOf = (surface: unknown, options?: unknown): "card" | "drawer" | "console" => {
  const opt =
    typeof options === "object" && options !== null
      ? (options as { surface?: unknown }).surface
      : undefined;
  if (opt === "card" || opt === "console") return opt;
  return surface === "card" || surface === "console" ? surface : "drawer";
};
const failureOf = (reason: string | undefined): LoopActFailure =>
  reason === "forbidden" || reason === "conflict" || reason === "offline" || reason === "not_found"
    ? reason
    : "refused";
const actorOf = (loop: LoopOptions): string =>
  (loop.actor?.().trim() || DEFAULT_ACTOR).slice(0, 100);

type SafeSchema<T> = {
  safeParse: (input: unknown) => { success: true; data: T } | { success: false };
};

const readProjectRpc = async <T>(
  loop: LoopOptions | undefined,
  projectKey: unknown,
  method: string,
  schema: SafeSchema<T>,
  extra?: Record<string, unknown>,
) => {
  if (!loop) return { kind: "no_server" as const };
  if (!validKey(projectKey)) return { kind: "unreachable" as const };
  const called = await callLoop(loop.gateway, method, { project: projectKey, ...extra });
  if (called.kind !== "ok") return called;
  const parsed = schema.safeParse(called.result);
  return parsed.success
    ? { kind: "ok" as const, data: parsed.data }
    : { kind: "unreachable" as const };
};

export const answerBoard = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  track: (event: "loop_board_read", props: { result: LoopBoardAnswer["kind"] }) => void,
): Promise<LoopBoardAnswer> => {
  if (!loop) return { kind: "no_server" };
  if (!validKey(projectKey)) return { kind: "unreachable" };
  const res = await readProjectRpc(loop, projectKey, LOOP_BOARD_GET, LoopBoardSchema);
  const answer: LoopBoardAnswer =
    res.kind === "no_server"
      ? { kind: "no_server" }
      : res.kind === "ok"
        ? {
            kind: "ok",
            stale: res.data.stale,
            columns: res.data.columns.map((c) => ({
              id: c.id,
              name: c.name,
              stateType: c.stateType,
              ...(c.role !== undefined ? { role: c.role } : {}),
              more: false,
              tickets: c.cards.map((card) => ({
                identifier: card.key,
                title: card.title,
                priority: card.priority,
                column: c.name,
                type: card.type,
                parent: card.parent
                  ? { identifier: card.parent.key, title: card.parent.title }
                  : null,
                ...(card.pendingReason !== null ? { pending: { reason: card.pendingReason } } : {}),
                ...(card.phase !== null ? { phase: card.phase } : {}),
                ...(card.graph !== undefined ? { graph: card.graph } : {}),
                ...(card.actions !== undefined ? { actions: card.actions } : {}),
                ...(card.chat !== undefined ? { chat: card.chat } : {}),
                ...(card.statusSince !== undefined ? { statusSince: card.statusSince } : {}),
                ...(card.eligibility !== undefined ? { eligibility: card.eligibility } : {}),
              })),
            })),
          }
        : { kind: "unreachable" };
  track("loop_board_read", { result: answer.kind });
  return answer;
};

export const answerNotices = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  track: (event: "loop_notices_read", props: EventProps<"loop_notices_read">) => void,
): Promise<LoopNoticesAnswer> => {
  const res = await readProjectRpc(
    loop,
    projectKey,
    LOOP_NOTICES_LIST,
    LoopNoticesListResultSchema,
  );
  if (res.kind === "no_server") return { kind: "no_server" };
  if (res.kind !== "ok") return { kind: "unreachable" };
  const notices = res.data.notices.map((n) => ({
    id: n.id,
    kind: n.kind,
    identifier: n.key,
    text: n.text,
    session: n.session,
    at: n.at,
  }));
  const count = (kind: string) => notices.filter((n) => n.kind === kind).length;
  track("loop_notices_read", {
    permission: count("permission"),
    blocked: count("blocked"),
    review: count("review"),
    stuck: count("stuck"),
    intent_stuck: count("intent_stuck"),
  });
  return { kind: "ok", notices };
};

export const actOnMany = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  action: unknown,
  identifiers: unknown,
  confirmed: unknown,
  reason: unknown,
): Promise<LoopManyResult> => {
  if (action !== "approve_many" && action !== "return_many")
    return { kind: "failed", reason: "refused" };
  if (
    !validKey(projectKey) ||
    !Array.isArray(identifiers) ||
    identifiers.length === 0 ||
    identifiers.length > MANY_MAX ||
    !identifiers.every((i) => typeof i === "string" && i !== "")
  )
    return { kind: "failed", reason: "refused" };
  if (confirmed !== true) return { kind: "failed", reason: "unconfirmed" };
  if (!loop) return { kind: "failed", reason: "no_server" };
  const why = typeof reason === "string" ? reason.trim().slice(0, REASON_MAX) : "";
  const called = await callLoop(loop.gateway, LOOP_TICKETS_ACT, {
    project: projectKey,
    verb: action === "approve_many" ? "approve" : "return",
    keys: [...new Set(identifiers as string[])],
    ...(action === "return_many" && why !== "" ? { reason: why } : {}),
    confirmed: true,
    actor: actorOf(loop),
    actorKind: "desktop",
  });
  if (called.kind === "no_server") return { kind: "failed", reason: "no_server" };
  if (called.kind === "error") return { kind: "failed", reason: failureOf(called.reason) };
  const parsed = LoopTicketsActResultSchema.safeParse(called.result);
  if (!parsed.success) return { kind: "failed", reason: "refused" };
  const results: LoopManyItem[] = parsed.data.results.map((r) =>
    r.status === "ok"
      ? { identifier: r.key, outcome: "ok" }
      : r.status === "skipped"
        ? { identifier: r.key, outcome: "skipped" }
        : { identifier: r.key, outcome: "failed", reason: failureOf(r.reason) },
  );
  return { kind: "done", results };
};

export type Track = <
  N extends
    | "loop_ticket_opened"
    | "loop_ticket_acted"
    | "loop_ticket_chat"
    | "loop_graph_acted"
    | "loop_run_cancelled"
    | "loop_intents_retried"
    | "loop_operator_action_undone",
>(
  event: N,
  props: EventProps<N>,
) => void;

const readTicket = async (
  loop: LoopOptions,
  projectKey: string,
  key: string,
): Promise<LoopTicketAnswer> => {
  const called = await callLoop(loop.gateway, LOOP_TICKET_GET, {
    project: projectKey,
    key,
    roles: GRAPH_ROLES,
  });
  if (called.kind === "no_server") return { kind: "no_server" };
  const parsed = called.kind === "ok" ? LoopTicketDetailSchema.safeParse(called.result) : undefined;
  if (!parsed?.success) return { kind: "unreachable" };
  const {
    attention,
    graph,
    identifier,
    title,
    priority,
    column,
    actions,
    chat,
    body,
    acceptance,
    links,
  } = parsed.data;
  return {
    kind: "ok",
    ticket: {
      identifier,
      title,
      priority,
      column,
      actions,
      chat,
      body,
      acceptance,
      links,
      ...(attention ? { attention } : {}),
      ...(graph !== undefined ? { graph } : {}),
    },
  };
};

export const answerTicket = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  identifier: unknown,
  track: Track,
): Promise<LoopTicketAnswer> => {
  if (!loop) return { kind: "no_server" };
  const key = identifierOf(projectKey, identifier);
  if (key === undefined) return { kind: "unreachable" };
  const answer = await readTicket(loop, projectKey as string, key);
  if (answer.kind === "ok") track("loop_ticket_opened", {});
  return answer;
};

export const answerRun = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  identifier: unknown,
): Promise<LoopRunAnswer> => {
  if (!loop) return { kind: "no_server" };
  const key = identifierOf(projectKey, identifier);
  if (key === undefined) return { kind: "unreachable" };
  const called = await callLoop(loop.gateway, LOOP_RUN_GET, {
    project: projectKey,
    key,
    roles: GRAPH_ROLES,
  });
  if (called.kind === "no_server") return { kind: "no_server" };
  if (called.kind === "error")
    return called.reason === "unknown_run" ? { kind: "none" } : { kind: "unreachable" };
  const parsed = LoopRunDetailSchema.safeParse(called.result);
  if (!parsed.success) return { kind: "unreachable" };
  const { graph, ...rest } = parsed.data;
  return { kind: "ok", run: { ...rest, ...(graph !== undefined ? { graph } : {}) } };
};

const trackRunCancel = (
  track: Track,
  from: "drawer" | "console",
  result: LoopCancelRunResult | LoopDismissBlockedRunResult,
): void => {
  track("loop_run_cancelled", {
    result:
      result.kind === "ok"
        ? result.cancelled
          ? "ok"
          : "not_running"
        : result.reason === "unconfirmed" || result.reason === "invalid_verify"
          ? "refused"
          : result.reason,
    from,
    was_blocked: result.kind === "ok" && result.cancelled && result.fromPhase === "blocked",
  });
};

const callTicketRpc = async <T>(
  loop: LoopOptions | undefined,
  projectKey: unknown,
  identifier: unknown,
  method: string,
  schema: SafeSchema<T>,
  extra?: Record<string, unknown>,
) => {
  const key = identifierOf(projectKey, identifier);
  if (key === undefined) return { kind: "bad_key" as const };
  if (!loop) return { kind: "no_server" as const };
  const called = await callLoop(loop.gateway, method, {
    project: projectKey,
    key,
    actor: actorOf(loop),
    actorKind: "desktop",
    ...extra,
  });
  if (called.kind !== "ok") return called;
  const parsed = schema.safeParse(called.result);
  return parsed.success
    ? { kind: "ok" as const, data: parsed.data }
    : { kind: "bad_schema" as const };
};

export const cancelLoopRun = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  identifier: unknown,
  track: Track,
): Promise<LoopCancelRunResult> => {
  const done = (r: LoopCancelRunResult): LoopCancelRunResult => {
    trackRunCancel(track, "drawer", r);
    return r;
  };
  const res = await callTicketRpc(
    loop,
    projectKey,
    identifier,
    LOOP_RUN_CANCEL,
    LoopRunCancelResultSchema,
  );
  if (res.kind === "bad_key") return { kind: "failed", reason: "refused" };
  if (res.kind === "no_server") return done({ kind: "failed", reason: "no_server" });
  if (res.kind === "error") return done({ kind: "failed", reason: failureOf(res.reason) });
  if (res.kind === "bad_schema") return done({ kind: "failed", reason: "refused" });
  const { cancelled, fromPhase, reason } = res.data;
  return done({
    kind: "ok",
    cancelled,
    ...(fromPhase !== undefined ? { fromPhase } : {}),
    ...(reason !== undefined ? { reason } : {}),
  });
};

export const dismissBlockedLoopRun = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  identifier: unknown,
  track: Track,
): Promise<LoopDismissBlockedRunResult> => {
  const done = (r: LoopDismissBlockedRunResult): LoopDismissBlockedRunResult => {
    trackRunCancel(track, "console", r);
    return r;
  };
  const res = await callTicketRpc(
    loop,
    projectKey,
    identifier,
    LOOP_RUN_DISMISS,
    LoopRunDismissResultSchema,
  );
  if (res.kind === "bad_key") return { kind: "failed", reason: "refused" };
  if (res.kind === "no_server") return done({ kind: "failed", reason: "no_server" });
  if (res.kind === "error") {
    const reason =
      res.code === -32601 ? "unsupported" : res.reason === "busy" ? "busy" : failureOf(res.reason);
    return done({ kind: "failed", reason });
  }
  if (res.kind === "bad_schema") return done({ kind: "failed", reason: "refused" });
  const { dismissed, reason } = res.data;
  return done({
    kind: "ok",
    cancelled: dismissed,
    ...(dismissed ? { fromPhase: "blocked" as const } : {}),
    ...(reason !== undefined ? { reason } : {}),
  });
};

export const answerOperatorActions = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
): Promise<LoopOperatorActionsAnswer> => {
  const res = await readProjectRpc(
    loop,
    projectKey,
    LOOP_OPERATOR_ACTIONS_LIST,
    LoopOperatorActionsListResultSchema,
  );
  if (res.kind === "no_server") return { kind: "no_server" };
  if (res.kind === "error")
    return res.code === -32601 ? { kind: "unsupported" } : { kind: "unreachable" };
  return res.kind === "ok" ? { kind: "ok", actions: res.data.actions } : { kind: "unreachable" };
};

export const undoOperatorAction = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  actionId: unknown,
  verb: unknown,
  track: Track,
): Promise<LoopOperatorUndoResult> => {
  const word = LoopOperatorVerbSchema.safeParse(verb);
  const done = (r: LoopOperatorUndoResult): LoopOperatorUndoResult => {
    track("loop_operator_action_undone", {
      verb: word.success ? word.data : "unknown",
      result: r.kind === "ok" ? "ok" : "failed",
    });
    return r;
  };
  if (
    !validKey(projectKey) ||
    typeof actionId !== "number" ||
    !Number.isInteger(actionId) ||
    actionId < 1
  )
    return done({ kind: "failed", reason: "refused" });
  if (!loop) return done({ kind: "failed", reason: "no_server" });
  const called = await callLoop(loop.gateway, LOOP_OPERATOR_ACTIONS_UNDO, {
    project: projectKey,
    actionId,
    confirmed: true,
    actor: actorOf(loop),
  });
  if (called.kind === "no_server") return done({ kind: "failed", reason: "no_server" });
  if (called.kind === "error") return done({ kind: "failed", reason: failureOf(called.reason) });
  return LoopOperatorActionsUndoResultSchema.safeParse(called.result).success
    ? done({ kind: "ok" })
    : done({ kind: "failed", reason: "refused" });
};

export const retryLoopIntents = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  identifier: unknown,
  track: Track,
): Promise<LoopRetryIntentsResult> => {
  const done = (r: LoopRetryIntentsResult): LoopRetryIntentsResult => {
    track("loop_intents_retried", {
      result:
        r.kind === "ok"
          ? "ok"
          : r.reason === "unconfirmed" || r.reason === "invalid_verify"
            ? "refused"
            : r.reason,
      retried: r.kind === "ok" ? r.retried : 0,
    });
    return r;
  };
  const res = await callTicketRpc(
    loop,
    projectKey,
    identifier,
    LOOP_INTENTS_RETRY,
    LoopIntentsRetryResultSchema,
  );
  if (res.kind === "bad_key") return { kind: "failed", reason: "refused" };
  if (res.kind === "no_server") return done({ kind: "failed", reason: "no_server" });
  if (res.kind === "error") return done({ kind: "failed", reason: failureOf(res.reason) });
  return res.kind === "ok"
    ? done({ kind: "ok", retried: res.data.retried })
    : done({ kind: "failed", reason: "refused" });
};

export const actOnTicket = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  identifier: unknown,
  action: unknown,
  confirmed: unknown,
  track: Track,
  reason?: unknown,
  surface?: unknown,
  options?: unknown,
): Promise<LoopActResult> => {
  if (
    action !== "approve" &&
    action !== "return" &&
    action !== "to_backlog" &&
    action !== "to_todo"
  )
    return { kind: "failed", reason: "refused" };
  const done = (r: LoopActResult): LoopActResult => {
    track("loop_ticket_acted", {
      action: action as LoopAction,
      surface: actSurfaceOf(surface, options),
      result: r.kind === "ok" ? "ok" : r.reason === "invalid_verify" ? "refused" : r.reason,
    });
    return r;
  };
  const key = identifierOf(projectKey, identifier);
  if (key === undefined) return { kind: "failed", reason: "refused" };
  if (action === "approve" && confirmed !== true)
    return done({ kind: "failed", reason: "unconfirmed" });
  if (!loop) return done({ kind: "failed", reason: "no_server" });
  const why = typeof reason === "string" ? reason.trim().slice(0, REASON_MAX) : "";
  const called = await callLoop(loop.gateway, LOOP_TICKETS_ACT, {
    project: projectKey,
    verb: action,
    keys: [key],
    ...(action === "return" && why !== "" ? { reason: why } : {}),
    confirmed: confirmed === true,
    actor: actorOf(loop),
    actorKind: "desktop",
  });
  if (called.kind === "no_server") return done({ kind: "failed", reason: "no_server" });
  if (called.kind === "error") return done({ kind: "failed", reason: failureOf(called.reason) });
  const one = LoopTicketsActResultSchema.safeParse(called.result).data?.results[0];
  if (one === undefined) return done({ kind: "failed", reason: "refused" });
  if (one.status === "ok") return done({ kind: "ok" });
  return done({
    kind: "failed",
    reason:
      one.status === "failed"
        ? failureOf(one.reason)
        : one.reason === "not_found"
          ? "not_found"
          : "not_allowed",
  });
};

const trimBounded = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t !== "" && t.length <= max ? t : undefined;
};

const parseGraphEdits = (raw: unknown): LoopGraphNodeEdits | undefined => {
  if (typeof raw !== "object" || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: LoopGraphNodeEdits = {};
  if (obj.title !== undefined) {
    const t = trimBounded(obj.title, 200);
    if (t === undefined) return undefined;
    out.title = t;
  }
  if (obj.goal !== undefined) {
    const g = trimBounded(obj.goal, 4000);
    if (g === undefined) return undefined;
    out.goal = g;
  }
  if (obj.verify !== undefined) {
    if (!Array.isArray(obj.verify) || obj.verify.length === 0 || obj.verify.length > 20)
      return undefined;
    const cmds = obj.verify.map((i) => trimBounded(i, 500));
    if (cmds.some((c) => c === undefined)) return undefined;
    out.verify = cmds as string[];
  }
  return out.title !== undefined || out.goal !== undefined || out.verify !== undefined
    ? out
    : undefined;
};

export const actOnGraph = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  identifier: unknown,
  nodeId: unknown,
  action: unknown,
  track: Track,
  edits?: unknown,
): Promise<LoopActResult> => {
  if (action !== "retry_node" && action !== "skip_node" && action !== "edit_node")
    return { kind: "failed", reason: "refused" };
  const parsedEdits = action === "edit_node" ? parseGraphEdits(edits) : undefined;
  if (action === "edit_node" && parsedEdits === undefined)
    return { kind: "failed", reason: "refused" };
  const done = (r: LoopActResult): LoopActResult => {
    track("loop_graph_acted", {
      action: action as LoopGraphNodeAction,
      result: r.kind === "ok" ? "ok" : (r.reason as Exclude<LoopActFailure, "unconfirmed">),
    });
    return r;
  };
  const key = identifierOf(projectKey, identifier);
  if (
    key === undefined ||
    typeof nodeId !== "string" ||
    nodeId === "" ||
    nodeId.length > NODE_ID_MAX
  )
    return { kind: "failed", reason: "refused" };
  if (!loop) return done({ kind: "failed", reason: "no_server" });
  const called = await callLoop(loop.gateway, LOOP_GRAPH_ACT, {
    project: projectKey,
    key,
    nodeId,
    action,
    ...(parsedEdits ?? {}),
    roles: GRAPH_ROLES,
    actor: actorOf(loop),
    actorKind: "desktop",
  });
  if (called.kind === "no_server") return done({ kind: "failed", reason: "no_server" });
  if (called.kind === "error")
    return done({
      kind: "failed",
      reason:
        called.reason === "node_not_allowed"
          ? "not_allowed"
          : called.reason === "invalid_verify"
            ? "invalid_verify"
            : failureOf(called.reason),
    });
  return LoopGraphActResultSchema.safeParse(called.result).success
    ? done({ kind: "ok" })
    : done({ kind: "failed", reason: "refused" });
};

export const CHAT_AGENT = "codex";
export type ChatDeps = {
  locationId: string;
  cwd: string;
  agents?: () => Promise<{ id: string; available: boolean }[]>;
  agentDefaults: (agent: string) => Promise<Record<string, string>>;
  createSession: (params: {
    cwd: string;
    agent: string;
    config: Record<string, string>;
  }) => Promise<string | { problem: unknown }>;
  prompt: (sessionId: string, text: string) => Promise<void>;
};

const firstMessage = (identifier: string): string =>
  `Let's work on ticket ${identifier} together. Read it in itsaplan first. Help me refine the requirement: fix the text, add acceptance criteria, and ask what is unclear. Do not move it to another column; I will approve it myself.`;

const cleanDefaults = (raw: Record<string, string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(raw)
      .map(([k, v]) => [k, k === "model" ? v.trim() : v] as const)
      .filter(([, v]) => v !== ""),
  );

export const startTicketChat = async (
  loop: LoopOptions | undefined,
  deps: ChatDeps,
  projectKey: unknown,
  identifier: unknown,
  track: Track,
  preferredAgent?: unknown,
  surface?: unknown,
): Promise<LoopChatResult> => {
  const chosen = typeof preferredAgent === "string" ? preferredAgent.trim() : "";
  const picked = chosen !== "";
  let agent = chosen;
  const done = (reason: LoopChatFailure | "started", result?: LoopChatResult): LoopChatResult => {
    track("loop_ticket_chat", {
      result: reason,
      agent: agentOf(agent),
      picked,
      surface: surfaceOf(surface),
    });
    return result ?? { kind: "failed", reason: reason as LoopChatFailure };
  };
  const key = identifierOf(projectKey, identifier);
  if (key === undefined) return { kind: "failed", reason: "refused" };
  if (!loop) return done("no_server");
  const read = await readTicket(loop, projectKey as string, key);
  if (read.kind === "no_server") return done("no_server");
  if (read.kind !== "ok") return done("refused");
  if (read.ticket.chat !== "new") return done("not_allowed");
  let config: Record<string, string> = {};
  if (deps.agents !== undefined) {
    const available = await deps
      .agents()
      .then((list) => list.filter((a) => a.available))
      .catch(() => []);
    if (available.length === 0) return done("failed");
    if (chosen !== "") {
      if (!available.some((a) => a.id === chosen)) return done("failed");
      agent = chosen;
      config = cleanDefaults(await deps.agentDefaults(agent).catch(() => ({})));
    } else {
      let pickedAuto: { id: string; config: Record<string, string> } | undefined;
      let firstConfig: Record<string, string> | undefined;
      for (const [i, item] of available.entries()) {
        const defaults = cleanDefaults(await deps.agentDefaults(item.id).catch(() => ({})));
        if (i === 0) firstConfig = defaults;
        if (defaults.model) {
          pickedAuto = { id: item.id, config: defaults };
          break;
        }
      }
      agent = pickedAuto?.id ?? available[0]?.id ?? CHAT_AGENT;
      config = pickedAuto?.config ?? firstConfig ?? {};
    }
  } else {
    agent = chosen || CHAT_AGENT;
    try {
      config = cleanDefaults(await deps.agentDefaults(agent));
    } catch {
      return done("failed");
    }
    if (!config.model) return done("needs_model");
  }
  if (deps.cwd === "") return done("no_folder");
  try {
    await mkdir(deps.cwd, { recursive: true });
  } catch {
    return done("no_folder");
  }
  let made: string | { problem: unknown };
  try {
    made = await deps.createSession({ cwd: deps.cwd, agent, config });
  } catch (error) {
    return done((error as { code?: unknown })?.code === -32000 ? "auth_required" : "failed");
  }
  if (typeof made !== "string") return done("refused");
  try {
    await deps.prompt(made, firstMessage(key));
  } catch {
    return done("failed", {
      kind: "failed",
      reason: "failed",
      sessionId: made,
      locationId: deps.locationId,
    });
  }
  return done("started", { kind: "started", locationId: deps.locationId, sessionId: made });
};

export const retireKeyFile = async (path: string, tell: () => void): Promise<boolean> =>
  rm(path).then(
    () => {
      tell();
      return true;
    },
    () => false,
  );

export const answerRuns = async (
  feed: { read: () => Promise<LoopRunsAnswer> } | undefined,
  track: (event: "loop_runs_read", props: { result: LoopRunsAnswer["kind"] }) => void,
): Promise<LoopRunsAnswer> => {
  const runs: LoopRunsAnswer = feed ? await feed.read() : { kind: "disconnected" };
  track("loop_runs_read", { result: runs.kind });
  return runs;
};

export const answerTimeline = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  options: unknown,
  track: (event: "loop_timeline_read", props: { result: LoopTimelineAnswer["kind"] }) => void,
): Promise<LoopTimelineAnswer> => {
  if (loop === undefined) return { kind: "no_server" };
  if (!validKey(projectKey)) return { kind: "unreachable" };
  const opts =
    typeof options === "object" && options !== null ? (options as Record<string, unknown>) : {};
  const limit =
    typeof opts.limit === "number" &&
    Number.isInteger(opts.limit) &&
    opts.limit >= 1 &&
    opts.limit <= 100
      ? opts.limit
      : undefined;
  const before = typeof opts.before === "string" && opts.before !== "" ? opts.before : undefined;
  const res = await readProjectRpc(
    loop,
    projectKey,
    LOOP_TIMELINE_LIST,
    LoopTimelineListResultSchema,
    {
      ...(limit !== undefined ? { limit } : {}),
      ...(before !== undefined ? { before } : {}),
    },
  );
  const answer: LoopTimelineAnswer =
    res.kind === "no_server"
      ? { kind: "no_server" }
      : res.kind === "ok"
        ? { kind: "ok", ...res.data }
        : { kind: "unreachable" };
  track("loop_timeline_read", { result: answer.kind });
  return answer;
};

export const answerStats = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  track: (event: "loop_stats_read", props: { result: LoopStatsAnswer["kind"] }) => void,
): Promise<LoopStatsAnswer> => {
  const res = await readProjectRpc(loop, projectKey, LOOP_STATS_GET, LoopStatsGetResultSchema);
  const answer: LoopStatsAnswer =
    res.kind === "no_server"
      ? { kind: "no_server" }
      : res.kind === "error"
        ? res.code === -32601
          ? { kind: "unsupported" }
          : { kind: "unreachable" }
        : res.kind === "ok"
          ? { kind: "ok", stats: res.data }
          : { kind: "unreachable" };
  track("loop_stats_read", { result: answer.kind });
  return answer;
};

export const repoDisplayName = (url: string): string | null => {
  const trimmed = url.trim();
  if (trimmed === "" || /^file:\/\//i.test(trimmed)) return null;
  const rest = /^[a-z+]+:\/\//i.test(trimmed)
    ? trimmed.replace(/^[a-z+]+:\/\/(?:[^/@]*@)?[^/]+\//i, "")
    : /^[^@/\s]+@[^:\s]+:/.test(trimmed)
      ? trimmed.replace(/^[^@/\s]+@[^:\s]+:/, "")
      : null;
  if (rest === null) return null;
  const path = rest.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  return /^[\w.-]+(?:\/[\w.-]+)+$/.test(path) ? path : null;
};

const runGit = (cwd: string, args: string[]): Promise<string | null> => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_INDEX_FILE;
  return new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { timeout: 3_000, encoding: "utf8", env }, (err, out) =>
      resolve(err !== null || out.trim() === "" ? null : out.trim()),
    );
  });
};

export const readWorkspaceRepo = async (cwd: unknown): Promise<string | null> => {
  if (typeof cwd !== "string" || cwd === "" || !isAbsolute(cwd)) return null;
  const origin = await runGit(cwd, ["remote", "get-url", "--", "origin"]);
  if (origin !== null) return repoDisplayName(origin);
  const first = (await runGit(cwd, ["remote"]))?.split(/\r?\n/)[0]?.trim();
  if (!first) return null;
  const url = await runGit(cwd, ["remote", "get-url", "--", first]);
  return url === null ? null : repoDisplayName(url);
};
