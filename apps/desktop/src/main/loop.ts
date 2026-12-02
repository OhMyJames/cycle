// What the page shows of Loop (docs/protocol.md §17): the cloud gateway answers everything over HTTPS
// (`POST <gatewayUrl>/loop/rpc`, authenticated via `Account.tokenFor(gatewayUrl)`). This file is that RPC client
// and nothing more: it holds no itsaplan key, makes no itsaplan request, parses no comment and knows no label name.
// The Loop server's code is not imported: only the protocol's types are.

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
  /** Signed-in status of the account; when present, calls are skipped unless signed in and online. */
  status?: () => { open: boolean; state: string };
  /** The OIDC client whose `issuer` is the cloud gateway base URL. */
  client: () => { issuer: string };
  /** Obtains an access token scoped to `expectedIssuer` (`Account.tokenFor`). */
  tokenFor: (expectedIssuer: string) => Promise<string>;
  /** Forces a token renewal on HTTP 401 (`Account.renewNow`). */
  renewNow: () => Promise<unknown>;
  /** Injectable fetch for tests; defaults to global `fetch`. */
  fetch?: typeof fetch;
};

export type LoopOptions = {
  /** The signed-in Cycle account / gateway client used to call `POST <issuer>/loop/rpc`. */
  gateway: LoopGateway;
  /** The person's name in itsaplan (Settings), read at each write; empty when they gave none. */
  actor?: () => string;
};

const CALL_TIMEOUT_MS = 20_000;
const MANY_MAX = 50;
const REASON_MAX = 2000;
/** What `actor` is when the person gave no name: the server needs one, and this says where the click came from. */
const DEFAULT_ACTOR = "desktop";

export type Called =
  | { kind: "ok"; result: unknown }
  /** The server answered with an error (`code`, `data.reason`). */
  | { kind: "error"; code: number; reason: string | undefined }
  /** Nothing answered: not signed in, offline, 503 unconfigured, timeout, or non-JSON response. */
  | { kind: "no_server" };

/** Sends one JSON-RPC request to `POST <issuer>/loop/rpc`. Never throws. */
export const callLoop = async (
  gateway: LoopGateway,
  method: string,
  params?: unknown,
  timeoutMs = CALL_TIMEOUT_MS,
): Promise<Called> => {
  const status = gateway.status?.();
  if (status !== undefined && (!status.open || status.state !== "signed-in")) {
    return { kind: "no_server" };
  }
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
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bearer}`,
        },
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
  if (response === undefined) return { kind: "no_server" };
  if (response.status === 401) {
    try {
      await gateway.renewNow();
      token = await gateway.tokenFor(issuer);
    } catch {
      return { kind: "no_server" };
    }
    response = await post(token);
    if (response === undefined) return { kind: "no_server" };
  }
  if (response.status !== 200) return { kind: "no_server" };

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
  if (called.kind !== "ok") return { kind: "disconnected" };
  const parsed = LoopProjectsListResultSchema.safeParse(called.result);
  return parsed.success ? { kind: "ok", projects: parsed.data.projects } : { kind: "disconnected" };
};

/**
 * Where Loop is running, by Project: the tickets that have an `active` run record. This is the whole rule (docs/protocol.md
 * §17): a server that did not answer, or an answer that is not the protocol's, says nothing is running, because a
 * Loop that died leaves its `run.json` behind as `active` but takes `loop.sock` with it. Never from a board column.
 */
export const runningOf = (answer: Called): LoopRunsAnswer => {
  if (answer.kind !== "ok") return { kind: "disconnected" };
  const parsed = LoopRunsListResultSchema.safeParse(answer.result);
  if (!parsed.success) return { kind: "disconnected" };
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

const sameRuns = (a: LoopRunsAnswer | undefined, b: LoopRunsAnswer): boolean =>
  a !== undefined && JSON.stringify(a) === JSON.stringify(b);

export type FeedDeps = {
  call: (method: string, params?: unknown) => Promise<Called>;
  /** Told when the run state differs from the one told last. */
  changed: (runs: LoopRunsAnswer) => void;
  /** Told when one or more Projects produced new Loop events (even when the set of active keys did not change). */
  activity?: (projectKeys: string[]) => void;
  /** Follow only once the page has asked for the run state. */
  lazy?: boolean;
};

export const readLoopRuns = async (gateway: LoopGateway): Promise<LoopRunsAnswer> =>
  runningOf(await callLoop(gateway, LOOP_RUNS_LIST, undefined, 3000));

/** The most pages one poll of one Project takes in a row: a server that always says `hasMore` cannot keep it here. */
const FEED_PAGES = 20;
/** The run state is read again at least this often (ticks), for Projects that appear. */
const RUNS_REREAD_TICKS = 15;
/** Reads of the run state in a row that get no answer before the server counts as away. */
const MISSES_TO_AWAY = 3;

/**
 * Keeps up with Loop's event stream (docs/protocol.md §17): per Project it asks `events/list` after the last `seq` it
 * has, applies an event once (a `seq` it has is dropped), and reads the run state again when something new came. A call
 * that fails leaves the last `seq` as it was, so the next one carries it: that is the whole of reconnecting.
 */
export const loopFeed = (deps: FeedDeps) => {
  const last = new Map<string, number>();
  /** Projects whose log was read to its end once: what was in it then is history, not news. */
  const seeded = new Set<string>();
  let told: LoopRunsAnswer | undefined;
  let busy = false;
  let ticks = 0;
  let wanted = !deps.lazy;
  /** Events (or a first read) just made the runs be read: once more on the next tick, in case the record was written after. */
  let recheck = false;
  /** Per Project: ticks in a row its events could not be read, and the tick before which they are not asked (a back-off). */
  const backoff = new Map<string, { failures: number; nextAt: number }>();
  /** The highest `seq` seen per Project: an event at or below it is never news again, even when the log is read again from 0. */
  const high = new Map<string, number>();
  /** Reads of runs/list in a row that got no answer: one miss does not flip the page. */
  let misses = 0;
  /** Each read of runs/list is numbered when it starts; an answer older than one already applied is dropped. */
  let issued = 0;
  let applied = 0;
  let seededNow = false;

  /** Reads the runs and applies them, unless a read that began later has already been applied. Answers what stands. */
  const readRuns = async (): Promise<LoopRunsAnswer> => {
    const stamp = ++issued;
    let runs = runningOf(await deps.call(LOOP_RUNS_LIST));
    if (stamp < applied) return told ?? runs;
    applied = stamp;
    // A miss or two keeps what was last known; the third in a row says the server is away.
    misses = runs.kind === "ok" ? 0 : misses + 1;
    if (runs.kind !== "ok" && told?.kind === "ok" && misses < MISSES_TO_AWAY) runs = told;
    const same = sameRuns(told, runs);
    told = runs;
    // A page that cannot be told is not a reason to stop following.
    if (!same)
      try {
        deps.changed(runs);
      } catch {}
    return runs;
  };

  /**
   * One Project's events since the last `seq`: `fresh` when there were new ones, `away` when the server did not answer
   * (the run state may have changed, look at it), `broken` when it answered with an error or nonsense (looking at the
   * runs would say nothing new: not a reason to read them).
   */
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
        // The `seq` is not in the file (or is past its end): start again from 0; what was applied stays applied.
        if (!reset && (answer.reason === "seq_gone" || answer.reason === "seq_ahead")) {
          reset = true;
          fresh = true;
          last.set(projectKey, 0);
          // A log that starts again has its own numbers: the old high-water mark does not apply to it.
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

  /** Pulls one Project unless it is backing off; a broken feed makes only that Project wait longer. */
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

  const tick = async (): Promise<void> => {
    if (busy || !wanted) return;
    ticks++;
    busy = true;
    try {
      const wasOk = told?.kind === "ok";
      // Read now: nothing is known yet, the last answer asked for another look, or it is time (a Project may be new).
      let read = !wasOk || recheck || ticks % RUNS_REREAD_TICKS === 0;
      let fresh = false;
      let wentAway = false;
      const activeProjects = new Set<string>();
      seededNow = false;
      if (told?.kind === "ok")
        for (const projectKey of Object.keys(told.running)) {
          const got = await pullOne(projectKey);
          if (got === "fresh") {
            fresh = true;
            activeProjects.add(projectKey);
          } else if (got === "away") {
            // The server is not there: the others are not asked one by one, the runs say so.
            wentAway = true;
            read = true;
            break;
          }
        }
      if (fresh) read = true;
      if (read) {
        let runs = await readRuns();
        if (runs.kind === "ok" && !wasOk) {
          // A first read, or the first after the server was away: every log is read to its end from the last `seq` held.
          let more = false;
          for (const projectKey of Object.keys(runs.running)) {
            const got = await pullOne(projectKey);
            if (got === "fresh") {
              more = true;
              activeProjects.add(projectKey);
            } else if (got === "away") {
              wentAway = true;
              break;
            }
          }
          if (more) runs = await readRuns();
        }
        recheck = fresh || !wasOk;
      }
      if (activeProjects.size > 0 && !wentAway && misses === 0 && told?.kind === "ok")
        try {
          deps.activity?.([...activeProjects]);
        } catch {}
      // A Project seen for the first time had its log taken as history: its runs are looked at once more.
      if (seededNow) recheck = true;
    } finally {
      busy = false;
    }
  };

  return {
    tick,
    /** The page asked: read now, remember it as told, and answer. */
    async read(): Promise<LoopRunsAnswer> {
      wanted = true;
      // Told too (when it differs from what was told last), so a page that dropped its read for a newer push still gets it.
      const runs = await readRuns();
      return runs;
    },
    /** The last `seq` applied for a Project (for tests and for looking). */
    lastSeq: (projectKey: string) => last.get(projectKey) ?? 0,
  };
};

// An itsaplan project key: `CYC`, or `<team>.KEY` for a cloud Project (`infra.CYC`). The server is the authority on which
// Projects exist; this only keeps odd strings off the wire, so it must accept whatever `PROJECT_KEY_PATTERN` in
// cloud/gateway accepts.
const PROJECT_KEY = /^(?:[A-Za-z0-9_-]{1,32}\.)?[A-Za-z0-9_-]{1,32}$/;
const validKey = (key: unknown): key is string => typeof key === "string" && PROJECT_KEY.test(key);

/** The Project's board, as the server answers it. Only the kind of the outcome is reported. */
export const answerBoard = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  track: (event: "loop_board_read", props: { result: LoopBoardAnswer["kind"] }) => void,
): Promise<LoopBoardAnswer> => {
  // Nothing was attempted: not reported.
  if (!loop) return { kind: "no_server" };
  if (!validKey(projectKey)) return { kind: "unreachable" };
  const called = await callLoop(loop.gateway, LOOP_BOARD_GET, { project: projectKey });
  const parsed = called.kind === "ok" ? LoopBoardSchema.safeParse(called.result) : undefined;
  const answer: LoopBoardAnswer =
    called.kind === "no_server"
      ? { kind: "no_server" }
      : parsed?.success
        ? {
            kind: "ok",
            stale: parsed.data.stale,
            columns: parsed.data.columns.map((c) => ({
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

/** The Project's Notices, as the server answers them. Only the counts per kind are reported, never content. */
export const answerNotices = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  track: (event: "loop_notices_read", props: EventProps<"loop_notices_read">) => void,
): Promise<LoopNoticesAnswer> => {
  if (!loop) return { kind: "no_server" };
  if (!validKey(projectKey)) return { kind: "unreachable" };
  const called = await callLoop(loop.gateway, LOOP_NOTICES_LIST, { project: projectKey });
  if (called.kind === "no_server") return { kind: "no_server" };
  const parsed =
    called.kind === "ok" ? LoopNoticesListResultSchema.safeParse(called.result) : undefined;
  if (!parsed?.success) return { kind: "unreachable" };
  const notices = parsed.data.notices.map((n) => ({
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

/** Where a chat button was pressed; anything but `card` is the drawer, so an older page still works. */
const surfaceOf = (surface: unknown): "card" | "drawer" => (surface === "card" ? "card" : "drawer");

/** Where a ticket state button was pressed; uses `options.surface` only when valid, else falls back to positional. */
const actSurfaceOf = (surface: unknown, options?: unknown): "card" | "drawer" | "console" => {
  const fromOptions =
    typeof options === "object" && options !== null
      ? (options as { surface?: unknown }).surface
      : undefined;
  if (fromOptions === "card" || fromOptions === "console") return fromOptions;
  return surface === "card" || surface === "console" ? surface : "drawer";
};

const failureOf = (reason: string | undefined): LoopActFailure =>
  reason === "forbidden" || reason === "conflict" || reason === "offline" || reason === "not_found"
    ? reason
    : "refused";

/** The person's name for `actor`; the server needs one, so with none given it says where the click came from. */
const actorOf = (loop: LoopOptions): string =>
  (loop.actor?.().trim() || DEFAULT_ACTOR).slice(0, 100);

/**
 * A batch over the tickets waiting for approval, done by the server: it reads each ticket again and writes only what is
 * still waiting. Nothing goes without `confirmed`. Not tracked here: the page reports one event for the whole batch.
 */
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
  const keys = [...new Set(identifiers as string[])];
  const called = await callLoop(loop.gateway, LOOP_TICKETS_ACT, {
    project: projectKey,
    verb: action === "approve_many" ? "approve" : "return",
    keys,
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

const IDENTIFIER = /^((?:[A-Za-z0-9_-]{1,32}\.)?[A-Za-z0-9_-]{1,32})-(\d{1,9})$/;

/**
 * The identifier and the Project it is asked under must agree, so a ticket of another Project is never asked for. A
 * cloud Project's key carries a team prefix (`infra.CYC`) that its tickets do not (`CYC-318`), so either form agrees.
 */
const identifierOf = (projectKey: unknown, identifier: unknown): string | undefined => {
  if (!validKey(projectKey) || typeof identifier !== "string") return undefined;
  const prefix = IDENTIFIER.exec(identifier)?.[1];
  if (prefix === undefined) return undefined;
  return prefix === projectKey || prefix === projectKey.split(".").pop() ? identifier : undefined;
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
  const d = parsed.data;
  return {
    kind: "ok",
    ticket: {
      identifier: d.identifier,
      title: d.title,
      priority: d.priority,
      column: d.column,
      actions: d.actions,
      chat: d.chat,
      body: d.body,
      acceptance: d.acceptance,
      links: d.links,
      ...(d.attention ? { attention: d.attention } : {}),
      ...(d.graph !== undefined ? { graph: d.graph } : {}),
    },
  };
};

/** One ticket for its page, as the Loop server answers it: the text, the criteria, the links, the buttons, the chat. */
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

/** Node roles this client can show; a server leaves out the ones not listed. */
const GRAPH_ROLES = ["dev", "qa", "research", "design"];

/** One ticket's run detail (`loop/run/get`): phase, round, heartbeat, sessions and recent events. */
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
  const was_blocked = result.kind === "ok" && result.cancelled && result.fromPhase === "blocked";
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
    was_blocked,
  });
};

/** Cancels the active turn of a running Loop ticket (`loop/run/cancel`, default `expect: "active"`). */
export const cancelLoopRun = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  identifier: unknown,
  track: Track,
): Promise<LoopCancelRunResult> => {
  const done = (result: LoopCancelRunResult): LoopCancelRunResult => {
    trackRunCancel(track, "drawer", result);
    return result;
  };
  const key = identifierOf(projectKey, identifier);
  if (key === undefined) return { kind: "failed", reason: "refused" };
  if (!loop) return done({ kind: "failed", reason: "no_server" });
  const called = await callLoop(loop.gateway, LOOP_RUN_CANCEL, {
    project: projectKey,
    key,
    actor: actorOf(loop),
    actorKind: "desktop",
  });
  if (called.kind === "no_server") return done({ kind: "failed", reason: "no_server" });
  if (called.kind === "error") return done({ kind: "failed", reason: failureOf(called.reason) });
  const parsed = LoopRunCancelResultSchema.safeParse(called.result);
  if (!parsed.success) return done({ kind: "failed", reason: "refused" });
  const { cancelled, fromPhase, reason } = parsed.data;
  return done({
    kind: "ok",
    cancelled,
    ...(fromPhase !== undefined ? { fromPhase } : {}),
    ...(reason !== undefined ? { reason } : {}),
  });
};

/**
 * Ends a blocked Loop run via the dedicated `loop/run/dismiss` method (CYC-590). Never calls `loop/run/cancel`, so
 * an older Loop server rejects with `-32601` (`unsupported`) rather than interrupting a live active turn.
 */
export const dismissBlockedLoopRun = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  identifier: unknown,
  track: Track,
): Promise<LoopDismissBlockedRunResult> => {
  const done = (result: LoopDismissBlockedRunResult): LoopDismissBlockedRunResult => {
    trackRunCancel(track, "console", result);
    return result;
  };
  const key = identifierOf(projectKey, identifier);
  if (key === undefined) return { kind: "failed", reason: "refused" };
  if (!loop) return done({ kind: "failed", reason: "no_server" });
  const called = await callLoop(loop.gateway, LOOP_RUN_DISMISS, {
    project: projectKey,
    key,
    actor: actorOf(loop),
    actorKind: "desktop",
  });
  if (called.kind === "no_server") return done({ kind: "failed", reason: "no_server" });
  if (called.kind === "error") {
    if (called.code === -32601) return done({ kind: "failed", reason: "unsupported" });
    if (called.reason === "busy") return done({ kind: "failed", reason: "busy" });
    return done({ kind: "failed", reason: failureOf(called.reason) });
  }
  const parsed = LoopRunDismissResultSchema.safeParse(called.result);
  if (!parsed.success) return done({ kind: "failed", reason: "refused" });
  const { dismissed, reason } = parsed.data;
  return done({
    kind: "ok",
    cancelled: dismissed,
    ...(dismissed ? { fromPhase: "blocked" as const } : {}),
    ...(reason !== undefined ? { reason } : {}),
  });
};

/**
 * The operator agent's recent actions for the Console (`loop/operator/actions/list`, CYC-567). An older Loop server
 * answers "Method not found" (-32601): that is `unsupported`, a quiet empty list and never an error, so the Notices
 * beside it are untouched. Nothing is tracked: reading is not an action.
 */
export const answerOperatorActions = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
): Promise<LoopOperatorActionsAnswer> => {
  if (loop === undefined) return { kind: "no_server" };
  if (!validKey(projectKey)) return { kind: "unreachable" };
  const reply = await callLoop(loop.gateway, LOOP_OPERATOR_ACTIONS_LIST, { project: projectKey });
  if (reply.kind === "no_server") return { kind: "no_server" };
  if (reply.kind === "error")
    return reply.code === -32601 ? { kind: "unsupported" } : { kind: "unreachable" };
  const parsed = LoopOperatorActionsListResultSchema.safeParse(reply.result);
  return parsed.success ? { kind: "ok", actions: parsed.data.actions } : { kind: "unreachable" };
};

/**
 * Takes back an operator action the person confirmed in the page (`loop/operator/actions/undo`). The page's `verb` is
 * only reduced to a fixed word for the event; the ticket, summary and ids are never reported.
 */
export const undoOperatorAction = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  actionId: unknown,
  verb: unknown,
  track: Track,
): Promise<LoopOperatorUndoResult> => {
  const word = LoopOperatorVerbSchema.safeParse(verb);
  const done = (result: LoopOperatorUndoResult): LoopOperatorUndoResult => {
    track("loop_operator_action_undone", {
      verb: word.success ? word.data : "unknown",
      result: result.kind === "ok" ? "ok" : "failed",
    });
    return result;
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
    actor: actorOf(loop).slice(0, 100),
  });
  if (called.kind === "no_server") return done({ kind: "failed", reason: "no_server" });
  if (called.kind === "error") return done({ kind: "failed", reason: failureOf(called.reason) });
  return LoopOperatorActionsUndoResultSchema.safeParse(called.result).success
    ? done({ kind: "ok" })
    : done({ kind: "failed", reason: "refused" });
};

/** Requeues stuck tracker write intents for a ticket (`loop/intents/retry`). Reports only outcome and count. */
export const retryLoopIntents = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  identifier: unknown,
  track: Track,
): Promise<LoopRetryIntentsResult> => {
  const done = (result: LoopRetryIntentsResult): LoopRetryIntentsResult => {
    track("loop_intents_retried", {
      result:
        result.kind === "ok"
          ? "ok"
          : result.reason === "unconfirmed" || result.reason === "invalid_verify"
            ? "refused"
            : result.reason,
      retried: result.kind === "ok" ? result.retried : 0,
    });
    return result;
  };
  const key = identifierOf(projectKey, identifier);
  if (key === undefined) return { kind: "failed", reason: "refused" };
  if (!loop) return done({ kind: "failed", reason: "no_server" });
  const called = await callLoop(loop.gateway, LOOP_INTENTS_RETRY, {
    project: projectKey,
    key,
    actor: actorOf(loop),
    actorKind: "desktop",
  });
  if (called.kind === "no_server") return done({ kind: "failed", reason: "no_server" });
  if (called.kind === "error") return done({ kind: "failed", reason: failureOf(called.reason) });
  const parsed = LoopIntentsRetryResultSchema.safeParse(called.result);
  return parsed.success
    ? done({ kind: "ok", retried: parsed.data.retried })
    : done({ kind: "failed", reason: "refused" });
};

/**
 * A state button, done by the Loop server, which reads the ticket again and writes only when the button still is
 * allowed (else `not_allowed`). Approving without `confirmed` is refused here, and nothing is sent.
 */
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
  const done = (result: LoopActResult): LoopActResult => {
    track("loop_ticket_acted", {
      action: action as LoopAction,
      surface: actSurfaceOf(surface, options),
      result:
        result.kind === "ok"
          ? "ok"
          : result.reason === "invalid_verify"
            ? "refused"
            : result.reason,
    });
    return result;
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
  const parsed = LoopTicketsActResultSchema.safeParse(called.result);
  const one = parsed.success ? parsed.data.results[0] : undefined;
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

const NODE_ID_MAX = 200;

const parseGraphEdits = (raw: unknown): LoopGraphNodeEdits | undefined => {
  if (typeof raw !== "object" || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: LoopGraphNodeEdits = {};
  if (obj.title !== undefined) {
    if (typeof obj.title !== "string") return undefined;
    const trimmed = obj.title.trim();
    if (trimmed === "" || trimmed.length > 200) return undefined;
    out.title = trimmed;
  }
  if (obj.goal !== undefined) {
    if (typeof obj.goal !== "string") return undefined;
    const trimmed = obj.goal.trim();
    if (trimmed === "" || trimmed.length > 4000) return undefined;
    out.goal = trimmed;
  }
  if (obj.verify !== undefined) {
    if (!Array.isArray(obj.verify) || obj.verify.length === 0 || obj.verify.length > 20)
      return undefined;
    const cmds: string[] = [];
    for (const item of obj.verify) {
      if (typeof item !== "string") return undefined;
      const trimmed = item.trim();
      if (trimmed === "" || trimmed.length > 500) return undefined;
      cmds.push(trimmed);
    }
    out.verify = cmds;
  }
  return out.title !== undefined || out.goal !== undefined || out.verify !== undefined
    ? out
    : undefined;
};

/**
 * Retries, skips or edits one graph node of a work item's run (`loop/graph/act`, CYC-512). The Loop server checks the
 * node's status (`node_not_allowed`) and verify allowlist (`invalid_verify`). Reports action and outcome only.
 */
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
  const done = (result: LoopActResult): LoopActResult => {
    track("loop_graph_acted", {
      action: action as LoopGraphNodeAction,
      result:
        result.kind === "ok" ? "ok" : (result.reason as Exclude<LoopActFailure, "unconfirmed">),
    });
    return result;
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

/** What the chat needs of the app: the local daemon's calls, so this file does not know the manager. */
export const CHAT_AGENT = "codex";
export type ChatDeps = {
  locationId: string;
  /** Where the session runs. */
  cwd: string;
  /** Local daemon's agents; when provided, chooses an available configured agent instead of hardcoding Codex. */
  agents?: () => Promise<{ id: string; available: boolean }[]>;
  agentDefaults: (agent: string) => Promise<Record<string, string>>;
  createSession: (params: {
    cwd: string;
    agent: string;
    config: Record<string, string>;
  }) => Promise<string | { problem: unknown }>;
  prompt: (sessionId: string, text: string) => Promise<void>;
};

/** The first message: the ticket's number, so the agent reads it through itsaplan (the connector) and works on it. */
const firstMessage = (identifier: string): string =>
  `Let's work on ticket ${identifier} together. Read it in itsaplan first. Help me refine the requirement: fix the text, add acceptance criteria, and ask what is unclear. Do not move it to another column; I will approve it myself.`;

const cleanDefaults = (raw: Record<string, string>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const val = k === "model" ? v.trim() : v;
    if (val !== "") out[k] = val;
  }
  return out;
};

/**
 * The person asked to talk about a ticket with an agent. The Loop server says whether it may (`chat: "new"`: Backlog
 * and Todo); otherwise `not_allowed` and nothing is made. When `deps.agents` is provided, uses the explicitly chosen
 * agent or automatically picks the first available local agent with a configured default model (falling back to the
 * first available agent with its default config). Without `deps.agents`, falls back to `CHAT_AGENT` and requires its
 * default model (`needs_model`).
 */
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
    let available: { id: string; available: boolean }[];
    try {
      available = (await deps.agents()).filter((a) => a.available);
    } catch {
      return done("failed");
    }
    if (available.length === 0) return done("failed");
    if (chosen !== "") {
      if (!available.some((a) => a.id === chosen)) return done("failed");
      agent = chosen;
      config = cleanDefaults(
        await deps.agentDefaults(agent).catch((): Record<string, string> => ({})),
      );
    } else {
      let pickedAuto: { id: string; config: Record<string, string> } | undefined;
      let firstConfig: Record<string, string> | undefined;
      for (let i = 0; i < available.length; i++) {
        const item = available[i];
        if (!item) continue;
        const defaults = cleanDefaults(
          await deps.agentDefaults(item.id).catch((): Record<string, string> => ({})),
        );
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
    let defaults: Record<string, string>;
    try {
      defaults = cleanDefaults(await deps.agentDefaults(agent));
    } catch {
      return done("failed");
    }
    if (!defaults.model) return done("needs_model");
    config = defaults;
  }
  // Never the home folder: without a folder of its own, nothing is made.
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
    // The session exists: its id goes with the failure, so the person can open it and say the first thing themselves.
    return done("failed", {
      kind: "failed",
      reason: "failed",
      sessionId: made,
      locationId: deps.locationId,
    });
  }
  return done("started", { kind: "started", locationId: deps.locationId, sessionId: made });
};

/**
 * The itsaplan key file an older version kept (CYC-483): Loop holds the key now. It is removed at start, and `tell` is
 * called only when there was one to remove, so the person is told once.
 */
export const retireKeyFile = async (path: string, tell: () => void): Promise<boolean> => {
  try {
    await rm(path);
  } catch {
    return false;
  }
  tell();
  return true;
};

/** The page asked for the run state: read it, and report only whether Loop answered. */
export const answerRuns = async (
  feed: { read: () => Promise<LoopRunsAnswer> } | undefined,
  track: (event: "loop_runs_read", props: { result: LoopRunsAnswer["kind"] }) => void,
): Promise<LoopRunsAnswer> => {
  const runs: LoopRunsAnswer = feed ? await feed.read() : { kind: "disconnected" };
  track("loop_runs_read", { result: runs.kind });
  return runs;
};

/** Reads one page of a Loop Project's chronological progress (CYC-534); reports outcome only. */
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
  const reply = await callLoop(loop.gateway, LOOP_TIMELINE_LIST, {
    project: projectKey,
    ...(limit !== undefined ? { limit } : {}),
    ...(before !== undefined ? { before } : {}),
  });
  let answer: LoopTimelineAnswer;
  if (reply.kind === "no_server") answer = { kind: "no_server" };
  else if (reply.kind !== "ok") answer = { kind: "unreachable" };
  else {
    const parsed = LoopTimelineListResultSchema.safeParse(reply.result);
    answer = parsed.success ? { kind: "ok", ...parsed.data } : { kind: "unreachable" };
  }
  track("loop_timeline_read", { result: answer.kind });
  return answer;
};

/**
 * Reads a Project's headline metrics (`loop/stats/get`, CYC-391); reports the outcome word only. An older Loop server
 * answers "Method not found" (-32601): that is `unsupported`, a quiet empty answer and never an error.
 */
export const answerStats = async (
  loop: LoopOptions | undefined,
  projectKey: unknown,
  track: (event: "loop_stats_read", props: { result: LoopStatsAnswer["kind"] }) => void,
): Promise<LoopStatsAnswer> => {
  let answer: LoopStatsAnswer;
  if (loop === undefined) answer = { kind: "no_server" };
  else if (!validKey(projectKey)) answer = { kind: "unreachable" };
  else {
    const reply = await callLoop(loop.gateway, LOOP_STATS_GET, { project: projectKey });
    if (reply.kind === "no_server") answer = { kind: "no_server" };
    else if (reply.kind === "error")
      answer = reply.code === -32601 ? { kind: "unsupported" } : { kind: "unreachable" };
    else {
      const parsed = LoopStatsGetResultSchema.safeParse(reply.result);
      answer = parsed.success ? { kind: "ok", stats: parsed.data } : { kind: "unreachable" };
    }
  }
  track("loop_stats_read", { result: answer.kind });
  return answer;
};

/**
 * `owner/name` from a git remote URL (https, ssh or scp form), matching `cloud/loop/src/projects.ts`.
 * Strips scheme, credentials, host and `.git`; returns null when the URL does not look like `owner/name`.
 */
export const repoDisplayName = (url: string): string | null => {
  const trimmed = url.trim();
  if (trimmed === "" || /^file:\/\//i.test(trimmed)) return null;
  let rest: string;
  if (/^[a-z+]+:\/\//i.test(trimmed)) {
    rest = trimmed.replace(/^[a-z+]+:\/\/(?:[^/@]*@)?[^/]+\//i, "");
  } else if (/^[^@/\s]+@[^:\s]+:/.test(trimmed)) {
    rest = trimmed.replace(/^[^@/\s]+@[^:\s]+:/, "");
  } else {
    return null;
  }
  const path = rest.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  return /^[\w.-]+(?:\/[\w.-]+)+$/.test(path) ? path : null;
};

const cleanGitEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_INDEX_FILE;
  return env;
};

const runGit = (cwd: string, args: string[]): Promise<string | null> =>
  new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      { timeout: 3_000, encoding: "utf8", env: cleanGitEnv() },
      (error, stdout) => {
        if (error !== null) return resolve(null);
        const out = stdout.trim();
        resolve(out === "" ? null : out);
      },
    );
  });

/**
 * Reads a local workspace folder's git remote and returns its normalised `owner/name`, or null when it is not a git
 * repository or has no remote (CYC-533). Never returns a path, host or credential.
 */
export const readWorkspaceRepo = async (cwd: unknown): Promise<string | null> => {
  if (typeof cwd !== "string" || cwd === "" || !isAbsolute(cwd)) return null;
  const origin = await runGit(cwd, ["remote", "get-url", "--", "origin"]);
  if (origin !== null) return repoDisplayName(origin);
  const remotes = await runGit(cwd, ["remote"]);
  const first = remotes?.split(/\r?\n/)[0]?.trim();
  if (first === undefined || first === "") return null;
  const url = await runGit(cwd, ["remote", "get-url", "--", first]);
  return url === null ? null : repoDisplayName(url);
};
