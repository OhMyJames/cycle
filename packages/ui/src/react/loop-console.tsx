// One Project's Console (CYC-556): the default page of a Loop project. On the left one list, in the order a person
// asks: what needs them (Notices by urgency, then the queue of tickets awaiting approval), what the operator agent
// suggests, what Loop is doing now, what it takes next (Todo) and what it finished today. On the right, in a wide
// window, the ticket that was picked (the same drawer the board opens, docked); in a narrow one it slides over. It reads what the
// Loop server answers (Notices, the board, the runs) and writes through a ticket's drawer (`useTicketDrawer`),
// `loop/intents/retry`, blocked-row actions (`to_todo` via `loop/tickets/act` and dismissing a blocked run via
// `loopDismissBlockedRun` / `loop/run/dismiss`, CYC-590), operator action undo
// (`loop/operator/actions/undo`), and the batch approve / return of awaiting tickets (CYC-451, CYC-387).
import { isComposing } from "@ui-sdk/core";
import { Button } from "@ui-sdk/react/button";
import { Input } from "@ui-sdk/react/input";
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  LoopBoardAnswer,
  LoopManyResult,
  LoopNotice,
  LoopOperatorAction,
  LoopStats,
  LoopTicket,
} from "../api.ts";
import { ConfirmDialog } from "./dialogs.tsx";
import { useI18n } from "./i18n.tsx";
import { CheckIcon, ChevronRightIcon, CloseIcon, ErrorCircleIcon } from "./icons.tsx";
import { priorityRank } from "./loop-board-layout.ts";
import { GraphProgress } from "./loop-graph.tsx";
import {
  joinsSession,
  Notices,
  noticeUrgency,
  RetryFeedback,
  type RetryIntents,
} from "./loop-notices.tsx";
import {
  ColumnAge,
  formatEligibility,
  PriorityBadge,
  TicketStage,
  useTicketDrawer,
} from "./loop-ticket.tsx";
import { PageGroup } from "./page-layout.tsx";
import { usePlaceActive } from "./shell.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";

const ESCAPE_KEY = "Esc";

const percent = (rate: number) => `${Math.round(rate * 100)}%`;

/** The Project's headline rates (CYC-391). Drawn only when there are runs to count. */
function StatsStrip({ stats }: { stats: LoopStats }) {
  const { t } = useI18n();
  const minutes =
    stats.durationMs.median === null ? null : Math.floor(stats.durationMs.median / 60_000);
  const length =
    minutes === null
      ? null
      : minutes < 1
        ? t("loop.run.underMinute")
        : minutes >= 60
          ? t("loop.stage.hoursMinutes", { hours: Math.floor(minutes / 60), minutes: minutes % 60 })
          : t("loop.stage.minutes", { minutes });
  const figures = [
    ["autonomous", stats.autonomousCompletionRate],
    ["intervention", stats.interventionRate],
    ["rework", stats.reworkRate],
  ] as const;
  return (
    <section data-slot="loop-console-stats" aria-label={t("loop.stats")}>
      <dl>
        {figures.map(([name, rate]) => (
          <div key={name} data-slot="loop-console-stat" data-stat={name}>
            <dt>{t(`loop.stats.${name}`)}</dt>
            <dd>{percent(rate)}</dd>
          </div>
        ))}
      </dl>
      <p>
        {t("loop.stats.delivered", { delivered: stats.delivered, runs: stats.runs })}
        {length === null ? "" : ` · ${t("loop.stats.median", { length })}`}
      </p>
    </section>
  );
}

const FILTERS = ["all", "needs", "running", "next", "done"] as const;
type Filter = (typeof FILTERS)[number];

/** The start of today, here: what entered Done after it was finished today. */
const startOfToday = () => new Date().setHours(0, 0, 0, 0);

/** A row that opens a ticket: its number and title, then what the list it is in says of it. */
function TicketRow({
  kind,
  ticket,
  identifier,
  active,
  onOpen,
  children,
}: {
  kind: "running" | "next" | "done";
  ticket: LoopTicket | undefined;
  identifier: string;
  /** Its ticket is the one shown beside the list. */
  active: boolean;
  onOpen: (identifier: string) => void;
  children?: React.ReactNode;
}) {
  return (
    <li
      data-slot="loop-notice"
      data-notice={kind}
      data-id={identifier}
      data-active={active ? "" : undefined}
    >
      <button type="button" data-slot="loop-notice-open" onClick={() => onOpen(identifier)}>
        <span data-slot="loop-notice-body">
          <span data-slot="loop-notice-head">
            <span data-slot="loop-ticket-id">{identifier}</span>
            {ticket !== undefined ? (
              <span data-slot="loop-ticket-text" title={ticket.title}>
                {ticket.title}
              </span>
            ) : null}
          </span>
        </span>
        {children}
        <ChevronRightIcon size={14} />
      </button>
    </li>
  );
}

/** The operator agent's action record: what it did, newest first, with Undo for what can be taken back. */
function OperatorActions({
  actions,
  activeIdentifier,
  onOpen,
  onUndo,
}: {
  actions: LoopOperatorAction[];
  activeIdentifier: string | undefined;
  onOpen: (identifier: string) => void;
  onUndo: (action: LoopOperatorAction) => void;
}) {
  const { t } = useI18n();
  return (
    <ul data-slot="loop-notice-list" data-kind="loop-operator-actions">
      {actions.map((a) => (
        <li
          key={a.id}
          data-slot="loop-notice"
          data-notice="operator-action"
          data-id={a.identifier}
          data-action={a.id}
          data-undone={a.undoneAt !== null ? "" : undefined}
          data-active={activeIdentifier === a.identifier ? "" : undefined}
        >
          <button type="button" data-slot="loop-notice-open" onClick={() => onOpen(a.identifier)}>
            <span data-slot="loop-notice-body">
              <span data-slot="loop-notice-head">
                <span data-slot="loop-ticket-id">{a.identifier}</span>
                <span data-slot="loop-operator-verb">{t(`loop.operator.verb.${a.verb}`)}</span>
              </span>
              <span data-slot="loop-notice-detail">{a.summary}</span>
            </span>
            <ColumnAge since={a.at} />
            <ChevronRightIcon size={14} />
          </button>
          {a.undoneAt !== null ? (
            <span data-slot="loop-operator-undone">{t("loop.operator.undone")}</span>
          ) : a.reversible ? (
            <Button
              data-variant="outline"
              data-kind="loop-operator-undo"
              aria-label={`${t("loop.operator.undo")} ${a.identifier}`}
              onClick={() => onUndo(a)}
            >
              {t("loop.operator.undo")}
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function LoopConsole({
  projectKey,
  answer,
  openIdentifier,
  onOpen,
  onBack,
  onChatStarted,
}: {
  projectKey: string;
  answer: LoopBoardAnswer | "loading" | undefined;
  /** The ticket whose drawer is open over the Console, if any. */
  openIdentifier: string | undefined;
  onOpen: (identifier: string) => void;
  onBack: () => void;
  onChatStarted: () => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const { drawer, alert, clearProblem } = useTicketDrawer(
    projectKey,
    openIdentifier,
    onOpen,
    onBack,
    onChatStarted,
  );
  const noticesAnswer = useAppState((s) => s.loop.notices[projectKey]);
  const runs = useAppState((s) => s.loop.runs);
  const stats = useAppState((s) => s.loop.stats[projectKey]);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [why, setWhy] = useState("");
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [noticeFeedback, setNoticeFeedback] = useState<
    { ok: boolean; message: string } | undefined
  >();
  const [blockedBusy, setBlockedBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [requeuing, setRequeuing] = useState<
    { identifier: string; title: string | undefined } | undefined
  >();
  const [dismissing, setDismissing] = useState<(LoopNotice & { identifier: string }) | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const [outcome, setOutcome] = useState<LoopManyResult | undefined>();
  const [filter, setFilter] = useState<Filter>("all");
  const [undoing, setUndoing] = useState<LoopOperatorAction | undefined>();
  const [undoFeedback, setUndoFeedback] = useState<{ ok: boolean; message: string } | undefined>();
  const operatorActions = useAppState((s) => s.loop.operatorActions[projectKey]);

  const boardOk = typeof answer === "object" && answer.kind === "ok";
  const columns = boardOk ? answer.columns : [];
  const notices = noticesAnswer?.kind === "ok" ? noticesAnswer.notices : [];
  const needsYou = useMemo(
    () =>
      notices
        .filter((n) => n.kind !== "operator")
        .map((n, i) => ({ n, i }))
        .sort((a, b) => noticeUrgency(a.n) - noticeUrgency(b.n) || a.i - b.i)
        .map((x) => x.n),
    [notices],
  );
  const operator = useMemo(() => notices.filter((n) => n.kind === "operator"), [notices]);

  const recorded = operatorActions ?? [];

  const tickets = useMemo(() => {
    const map = new Map<string, LoopTicket>();
    for (const c of columns) for (const tk of c.tickets) map.set(tk.identifier, tk);
    return map;
  }, [columns]);

  const pending = useMemo(() => {
    const list: LoopTicket[] = [];
    for (const c of columns) {
      if (c.stateType !== "backlog") continue;
      for (const tk of c.tickets) if (tk.pending !== undefined) list.push(tk);
    }
    return list.sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority));
  }, [columns]);
  const chosen = useMemo(() => pending.filter((x) => picked.has(x.identifier)), [pending, picked]);

  const running = useMemo(() => {
    const ids = runs?.kind === "ok" ? (runs.running[projectKey] ?? []) : [];
    return ids
      .map((id, i) => ({ id, i, ticket: tickets.get(id) }))
      .sort((a, b) => {
        const sa = a.ticket?.phase ? Date.parse(a.ticket.phase.since) : Number.NaN;
        const sb = b.ticket?.phase ? Date.parse(b.ticket.phase.since) : Number.NaN;
        if (Number.isNaN(sa) !== Number.isNaN(sb)) return Number.isNaN(sa) ? 1 : -1;
        return (Number.isNaN(sa) ? 0 : sa - sb) || a.i - b.i;
      });
  }, [runs, projectKey, tickets]);

  // What Loop takes next: the first queue column, the most urgent first (the order the board shows it in).
  const next = useMemo(() => {
    const todo = columns.find((c) => c.stateType === "unstarted");
    return [...(todo?.tickets ?? [])].sort(
      (a, b) => priorityRank(a.priority) - priorityRank(b.priority),
    );
  }, [columns]);
  // What reached a finished column today, newest first as the server lists it.
  const done = useMemo(() => {
    const since = startOfToday();
    return columns
      .filter((c) => c.stateType === "completed")
      .flatMap((c) => c.tickets)
      .filter((tk) => tk.statusSince != null && Date.parse(tk.statusSince) >= since);
  }, [columns]);

  // One count of what the person meets here per visit: when the board and the Notices are both read, not on the
  // 30-second reads after.
  const tracked = useRef(false);
  useEffect(() => {
    if (tracked.current || !boardOk || noticesAnswer?.kind !== "ok") return;
    tracked.current = true;
    store.track("loop_console_shown", {
      needs_you: needsYou.length,
      pending: pending.length,
      operator: operator.length,
      running: running.length,
    });
  }, [
    store,
    boardOk,
    noticesAnswer,
    needsYou.length,
    pending.length,
    operator.length,
    running.length,
  ]);

  useEffect(() => {
    void store.loadLoopStats(projectKey);
    void store.loadLoopOperatorActions(projectKey);
  }, [store, projectKey]);

  // Escape clears the selection, when no drawer is open over the Console and no page from the Loop is over it.
  const active = usePlaceActive();
  useEffect(() => {
    if (!active || picked.size === 0 || openIdentifier !== undefined) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isComposing(event)) return;
      if (document.querySelector('[role="alertdialog"], [role="dialog"]') !== null) return;
      event.preventDefault();
      setPicked(new Set());
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, picked.size, openIdentifier]);

  // A selection belongs to its Project.
  const shownFor = useRef(projectKey);
  useEffect(() => {
    if (shownFor.current === projectKey) return;
    shownFor.current = projectKey;
    setPicked(new Set());
    setOutcome(undefined);
    setProblem(undefined);
    setNoticeFeedback(undefined);
    setBlockedBusy(new Set());
    setRequeuing(undefined);
    setDismissing(undefined);
    setFilter("all");
    setUndoing(undefined);
    setUndoFeedback(undefined);
  }, [projectKey]);

  const openTicket = (identifier: string) => {
    clearProblem();
    onOpen(identifier);
  };

  const retryIntents: RetryIntents = async (key, identifier) => {
    const answer = await retryOnce(key, identifier);
    if (shownFor.current === key) setNoticeFeedback(answer);
    return answer;
  };
  const retryOnce: RetryIntents = async (key, identifier) => {
    const result = await store.retryLoopIntents(key, identifier);
    if (result.kind === "failed") return { ok: false, message: t(`loop.fail.${result.reason}`) };
    return {
      ok: true,
      message:
        result.retried > 0
          ? t("loop.notices.retried", { count: result.retried })
          : t("loop.notices.retryNone"),
    };
  };

  const openNotice = (notice: LoopNotice) => {
    store.track("loop_notice_opened", { kind: notice.kind, from: "console" });
    if (notice.session !== null && joinsSession(notice) && store.joinLoopSession(notice.session.id))
      return;
    if (notice.identifier !== null) openTicket(notice.identifier);
  };

  const viewBlockedTicket = (identifier: string) => {
    store.track("loop_notice_opened", { kind: "blocked", from: "console" });
    openTicket(identifier);
  };

  const canPutBackInTodo = (identifier: string) =>
    tickets.get(identifier)?.actions?.includes("to_todo") === true;

  const setRowBusy = (identifier: string, isBusy: boolean) =>
    setBlockedBusy((prev) => {
      const next = new Set(prev);
      if (isBusy) next.add(identifier);
      else next.delete(identifier);
      return next;
    });

  const confirmPutBackInTodo = async (): Promise<string | undefined> => {
    if (requeuing === undefined) return undefined;
    const requestedFor = projectKey;
    const identifier = requeuing.identifier;
    setRowBusy(identifier, true);
    try {
      const result = await store.actOnLoopTicket(
        requestedFor,
        identifier,
        "to_todo",
        true,
        undefined,
        "console",
      );
      if (result.kind === "failed") return t(`loop.fail.${result.reason}`);
      if (shownFor.current === requestedFor) {
        setNoticeFeedback({
          ok: true,
          message: t("loop.blocked.toTodo.done", { id: identifier }),
        });
      }
      return undefined;
    } finally {
      if (shownFor.current === requestedFor) setRowBusy(identifier, false);
    }
  };

  const confirmDismiss = async (): Promise<string | undefined> => {
    if (dismissing === undefined) return undefined;
    const requestedFor = projectKey;
    const target = dismissing;
    setRowBusy(target.identifier, true);
    try {
      const result = await store.dismissBlockedLoopRun(requestedFor, target.identifier);
      if (result.kind === "failed") {
        if (result.reason === "unsupported_app") return t("loop.blocked.dismiss.unsupportedApp");
        if (result.reason === "unsupported") return t("loop.blocked.dismiss.unsupportedServer");
        if (result.reason === "busy") return t("loop.blocked.dismiss.busy");
        return t(`loop.fail.${result.reason}`);
      }
      if (shownFor.current === requestedFor) {
        if (result.cancelled && result.fromPhase === "blocked") {
          setNoticeFeedback({
            ok: true,
            message: t("loop.blocked.dismiss.done", { id: target.identifier }),
          });
        } else if (result.cancelled) {
          setNoticeFeedback({
            ok: false,
            message: t("loop.blocked.dismiss.unexpectedActive"),
          });
        } else if (result.reason === "not_blocked") {
          setNoticeFeedback({
            ok: true,
            message: t("loop.blocked.dismiss.notBlocked", { id: target.identifier }),
          });
        } else {
          setNoticeFeedback({
            ok: false,
            message: t("loop.blocked.dismiss.unchanged", { id: target.identifier }),
          });
        }
      }
      return undefined;
    } finally {
      if (shownFor.current === requestedFor) setRowBusy(target.identifier, false);
    }
  };

  const togglePick = (identifier: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(identifier)) next.add(identifier);
      return next;
    });
  const allChosen = pending.length > 0 && chosen.length === pending.length;
  const selectAll = () =>
    setPicked(allChosen ? new Set() : new Set(pending.map((x) => x.identifier)));

  const runBatch = async (action: "approve_many" | "return_many"): Promise<string | undefined> => {
    setBusy(true);
    setOutcome(undefined);
    setProblem(undefined);
    const result = await store.actOnLoopMany(
      projectKey,
      action,
      chosen.map((x) => x.identifier),
      true,
      action === "return_many" ? why : undefined,
    );
    setBusy(false);
    if (result.kind === "failed") {
      const words = t(`loop.fail.${result.reason}`);
      setProblem(words);
      return words;
    }
    setOutcome(result);
    setPicked(new Set());
    if (action === "return_many") setWhy("");
    return undefined;
  };
  const count = (kind: "ok" | "skipped" | "failed") =>
    outcome?.kind === "done" ? outcome.results.filter((r) => r.outcome === kind).length : 0;

  const confirmUndo = async (): Promise<string | undefined> => {
    if (undoing === undefined) return undefined;
    const result = await store.undoLoopOperatorAction(projectKey, undoing);
    if (result.kind === "failed") {
      const words =
        result.reason === "refused"
          ? t("loop.operator.undo.refused")
          : t(`loop.fail.${result.reason}`);
      setUndoFeedback({ ok: false, message: words });
      return words;
    }
    setUndoFeedback({
      ok: true,
      message: t("loop.operator.undo.done", { id: undoing.identifier }),
    });
    return undefined;
  };

  const refresh = async () => {
    await Promise.all([
      store.loadLoopBoard(projectKey),
      store.loadLoopNotices(projectKey),
      store.loadLoopStats(projectKey),
    ]);
  };

  if (answer === undefined || answer === "loading")
    return (
      <div data-slot="loop-console" data-kind="loop-console" data-state="waiting">
        <StateBlock tone="loading" title={t("loop.loading")} />
      </div>
    );
  if (answer.kind !== "ok")
    return (
      <div data-slot="loop-console" data-kind="loop-console" data-state="waiting">
        <StateBlock
          tone={answer.kind === "no_server" ? "away" : "error"}
          title={t(answer.kind === "no_server" ? "loop.offline.title" : "loop.unreachable.title")}
          body={t(answer.kind === "no_server" ? "loop.offline.body" : "loop.unreachable.body")}
          action={{ label: t("loop.reload"), onAction: () => void refresh() }}
        />
      </div>
    );

  const hasNeeds =
    needsYou.length > 0 ||
    pending.length > 0 ||
    outcome !== undefined ||
    noticeFeedback !== undefined;
  const shows = (section: Exclude<Filter, "all">) => filter === "all" || filter === section;
  const counts: Record<Exclude<Filter, "all">, number> = {
    needs: needsYou.length + pending.length,
    running: running.length,
    next: next.length,
    done: done.length,
  };
  return (
    <div data-slot="loop-console" data-kind="loop-console">
      <div data-slot="loop-console-list">
        {stats ? <StatsStrip stats={stats} /> : null}
        <div data-slot="loop-console-bar">
          <SegmentedControl
            data-kind="loop-console-filter"
            aria-label={t("loop.console.filter")}
            value={filter}
            onValueChange={(value) => {
              const picked = FILTERS.find((f) => f === value);
              if (picked === undefined || picked === filter) return;
              store.track("loop_console_filtered", { filter: picked });
              setFilter(picked);
            }}
          >
            <SegmentedControlIndicator />
            {FILTERS.map((f) => (
              <SegmentedControlItem key={f} value={f} data-filter={f}>
                {t(`loop.console.filter.${f}`)}
                {f !== "all" ? (
                  <span data-slot="loop-console-count" data-zero={counts[f] === 0 ? "" : undefined}>
                    {counts[f]}
                  </span>
                ) : null}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </div>
        {openIdentifier === undefined ? alert : null}
        {shows("needs") && hasNeeds ? (
          <section data-slot="loop-console-needs" aria-label={t("loop.notices")}>
            <PageGroup title={t("loop.notices")}>
              {needsYou.length > 0 ? (
                <Notices
                  projectKey={projectKey}
                  notices={needsYou}
                  activeIdentifier={openIdentifier}
                  onOpen={openNotice}
                  onRetryIntents={retryIntents}
                  blockedActions={{
                    onViewTicket: viewBlockedTicket,
                    onPutBackInTodo: (id) => {
                      setNoticeFeedback(undefined);
                      setRequeuing({ identifier: id, title: tickets.get(id)?.title });
                    },
                    canPutBackInTodo,
                    onDismissRun: (notice) => {
                      setNoticeFeedback(undefined);
                      setDismissing(notice);
                    },
                    busyIdentifiers: blockedBusy,
                  }}
                />
              ) : null}
              {noticeFeedback !== undefined ? (
                <RetryFeedback
                  feedback={noticeFeedback}
                  onDismiss={() => setNoticeFeedback(undefined)}
                />
              ) : null}
              {problem !== undefined ? (
                <div data-slot="loop-board-notice" data-tone="error" role="alert">
                  <ErrorCircleIcon size={14} />
                  <span>{problem}</span>
                  <Tip label={t("notice.dismiss")}>
                    <Button
                      data-variant="ghost"
                      data-kind="loop-notice-dismiss"
                      onClick={() => setProblem(undefined)}
                    >
                      <CloseIcon size={12} />
                    </Button>
                  </Tip>
                </div>
              ) : null}
              {outcome?.kind === "done" ? (
                <div data-slot="loop-board-notice" data-tone="info" role="status">
                  <CheckIcon size={14} />
                  <span>
                    {t("loop.pending.done", {
                      ok: count("ok"),
                      skipped: count("skipped"),
                      failed: count("failed"),
                    })}
                  </span>
                  <Tip label={t("notice.dismiss")}>
                    <Button
                      data-variant="ghost"
                      data-kind="loop-notice-dismiss"
                      onClick={() => setOutcome(undefined)}
                    >
                      <CloseIcon size={12} />
                    </Button>
                  </Tip>
                </div>
              ) : null}
              {pending.length > 0 ? (
                <section data-slot="loop-pending-queue" aria-label={t("loop.pending")}>
                  <div data-slot="loop-pending-head">
                    <label data-slot="loop-column-select-all">
                      <input type="checkbox" checked={allChosen} onChange={selectAll} />
                      {t("loop.pending.all")}
                    </label>
                    <span data-slot="loop-pending-title">
                      {t("loop.pending")} {pending.length}
                    </span>
                    {chosen.length > 0 ? (
                      <>
                        <span data-slot="loop-batch-label">
                          {t("loop.pending.selected", { count: chosen.length })}
                        </span>
                        <Input
                          data-kind="loop-batch-why"
                          value={why}
                          aria-label={t("loop.pending.why")}
                          placeholder={t("loop.pending.why")}
                          onChange={(event) => setWhy(event.currentTarget.value)}
                        />
                        <Button
                          data-variant="outline"
                          data-kind="loop-return-many"
                          disabled={busy}
                          onClick={() => void runBatch("return_many")}
                        >
                          {t("loop.pending.return")}
                        </Button>
                        <Button
                          data-variant="solid"
                          data-kind="loop-approve-many"
                          disabled={busy}
                          onClick={() => setAsking(true)}
                        >
                          {t("loop.pending.approve")}
                        </Button>
                        <Tip label={t("loop.pending.clear")} shortcut={ESCAPE_KEY}>
                          <Button
                            data-variant="ghost"
                            data-kind="loop-batch-clear"
                            aria-disabled={busy || undefined}
                            onClick={() => {
                              if (!busy) setPicked(new Set());
                            }}
                          >
                            <CloseIcon size={14} />
                          </Button>
                        </Tip>
                      </>
                    ) : null}
                  </div>
                  <ul data-slot="loop-notice-list">
                    {pending.map((tk) => (
                      <li
                        key={tk.identifier}
                        data-slot="loop-notice"
                        data-notice="pending"
                        data-id={tk.identifier}
                        data-active={openIdentifier === tk.identifier ? "" : undefined}
                      >
                        <input
                          type="checkbox"
                          data-slot="loop-pending-pick"
                          aria-label={`${t("loop.pending.pick")} ${tk.identifier}`}
                          checked={picked.has(tk.identifier)}
                          onChange={() => togglePick(tk.identifier)}
                        />
                        <button
                          type="button"
                          data-slot="loop-notice-open"
                          onClick={() => openTicket(tk.identifier)}
                        >
                          <span data-slot="loop-notice-body">
                            <span data-slot="loop-notice-head">
                              <span data-slot="loop-ticket-id">{tk.identifier}</span>
                              <span data-slot="loop-ticket-text">{tk.title}</span>
                            </span>
                            {tk.pending?.reason ? (
                              <span data-slot="loop-notice-detail">{tk.pending.reason}</span>
                            ) : null}
                          </span>
                          <span data-slot="loop-notice-go">{t("loop.console.view")}</span>
                          <ChevronRightIcon size={14} />
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
            </PageGroup>
          </section>
        ) : null}

        {filter === "needs" && !hasNeeds ? (
          <p data-slot="loop-console-idle">{t("loop.console.needs.empty")}</p>
        ) : null}

        {/* Suggestions are not things that wait for a person: they are in the whole list, not under Needs you. */}
        {filter === "all" && (operator.length > 0 || recorded.length > 0) ? (
          <section data-slot="loop-console-operator" aria-label={t("loop.console.operator")}>
            <PageGroup title={t("loop.console.operator")}>
              {operator.length > 0 ? (
                <Notices projectKey={projectKey} notices={operator} onOpen={openNotice} />
              ) : null}
              {undoFeedback !== undefined ? (
                <div
                  data-slot="loop-board-notice"
                  data-tone={undoFeedback.ok ? "info" : "error"}
                  role={undoFeedback.ok ? "status" : "alert"}
                >
                  {undoFeedback.ok ? <CheckIcon size={14} /> : <ErrorCircleIcon size={14} />}
                  <span>{undoFeedback.message}</span>
                  <Tip label={t("notice.dismiss")}>
                    <Button
                      data-variant="ghost"
                      data-kind="loop-notice-dismiss"
                      onClick={() => setUndoFeedback(undefined)}
                    >
                      <CloseIcon size={12} />
                    </Button>
                  </Tip>
                </div>
              ) : null}
              {recorded.length > 0 ? (
                <OperatorActions
                  actions={recorded}
                  activeIdentifier={openIdentifier}
                  onOpen={openTicket}
                  onUndo={(a) => {
                    setUndoFeedback(undefined);
                    setUndoing(a);
                  }}
                />
              ) : null}
            </PageGroup>
          </section>
        ) : null}

        {shows("running") ? (
          <section data-slot="loop-console-running" aria-label={t("loop.console.running")}>
            <PageGroup title={t("loop.console.running")}>
              {running.length === 0 ? (
                <p data-slot="loop-console-idle">{t("loop.console.idle")}</p>
              ) : (
                <ul data-slot="loop-notice-list">
                  {running.map(({ id, ticket }) => (
                    <TicketRow
                      key={id}
                      kind="running"
                      identifier={id}
                      ticket={ticket}
                      active={openIdentifier === id}
                      onOpen={openTicket}
                    >
                      {ticket?.phase ? <TicketStage phase={ticket.phase} /> : null}
                      {ticket?.graph ? <GraphProgress graph={ticket.graph} /> : null}
                    </TicketRow>
                  ))}
                </ul>
              )}
            </PageGroup>
          </section>
        ) : null}

        {shows("next") && (next.length > 0 || filter === "next") ? (
          <section data-slot="loop-console-next" aria-label={t("loop.console.next")}>
            <PageGroup title={t("loop.console.next")}>
              {next.length === 0 ? (
                <p data-slot="loop-console-idle">{t("loop.console.next.empty")}</p>
              ) : (
                <ul data-slot="loop-notice-list">
                  {next.map((tk) => {
                    const reason = formatEligibility(tk.eligibility, t);
                    return (
                      <TicketRow
                        key={tk.identifier}
                        kind="next"
                        identifier={tk.identifier}
                        ticket={tk}
                        active={openIdentifier === tk.identifier}
                        onOpen={openTicket}
                      >
                        {reason !== null ? (
                          <span data-slot="loop-eligibility" data-ok="false">
                            <span data-slot="loop-eligibility-dot" aria-hidden="true" />
                            {reason}
                          </span>
                        ) : null}
                        <PriorityBadge priority={tk.priority} />
                      </TicketRow>
                    );
                  })}
                </ul>
              )}
            </PageGroup>
          </section>
        ) : null}

        {shows("done") && (done.length > 0 || filter === "done") ? (
          <section data-slot="loop-console-done" aria-label={t("loop.console.done")}>
            <PageGroup title={t("loop.console.done")}>
              {done.length === 0 ? (
                <p data-slot="loop-console-idle">{t("loop.console.done.empty")}</p>
              ) : (
                <ul data-slot="loop-notice-list">
                  {done.map((tk) => (
                    <TicketRow
                      key={tk.identifier}
                      kind="done"
                      identifier={tk.identifier}
                      ticket={tk}
                      active={openIdentifier === tk.identifier}
                      onOpen={openTicket}
                    >
                      {tk.statusSince ? <ColumnAge since={tk.statusSince} /> : null}
                    </TicketRow>
                  ))}
                </ul>
              )}
            </PageGroup>
          </section>
        ) : null}
      </div>

      <div data-slot="loop-console-detail">
        {drawer ?? <p data-slot="loop-console-hint">{t("loop.console.hint")}</p>}
      </div>

      {asking ? (
        <ConfirmDialog
          open
          onOpenChange={setAsking}
          title={t("loop.pending.approve.title", { count: chosen.length })}
          description={t("loop.pending.approve.body")}
          detail={chosen.map((x) => [x.identifier, x.title].join(" ")).join("\n")}
          confirmLabel={t("loop.pending.approve")}
          onConfirm={() => runBatch("approve_many")}
        />
      ) : null}
      {undoing !== undefined ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setUndoing(undefined);
          }}
          title={t("loop.operator.undo.title", { id: undoing.identifier })}
          description={t("loop.operator.undo.body")}
          detail={`${t(`loop.operator.verb.${undoing.verb}`)}: ${undoing.summary}`}
          confirmLabel={t("loop.operator.undo")}
          destructive
          onConfirm={confirmUndo}
        />
      ) : null}
      {requeuing !== undefined ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setRequeuing(undefined);
          }}
          title={t("loop.to_todo.title", { id: requeuing.identifier })}
          description={t("loop.to_todo.body")}
          {...(requeuing.title !== undefined && requeuing.title !== ""
            ? { detail: requeuing.title }
            : {})}
          confirmLabel={t("loop.act.to_todo")}
          onConfirm={confirmPutBackInTodo}
        />
      ) : null}
      {dismissing !== undefined ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setDismissing(undefined);
          }}
          title={t("loop.blocked.dismiss.title", { id: dismissing.identifier })}
          description={t("loop.blocked.dismiss.body")}
          {...(dismissing.text !== "" ? { detail: dismissing.text } : {})}
          confirmLabel={t("loop.blocked.dismiss")}
          destructive
          onConfirm={confirmDismiss}
        />
      ) : null}
    </div>
  );
}
