import { isComposing } from "@ui-sdk/core";
import { Button } from "@ui-sdk/react/button";
import { Input } from "@ui-sdk/react/input";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type {
  LoopBoardAnswer,
  LoopManyResult,
  LoopNotice,
  LoopOperatorAction,
  LoopStats,
  LoopTicket,
} from "../api.ts";
import type { LoopDismissNoticesResult } from "../store/loop.ts";
import { ConfirmDialog } from "./dialogs.tsx";
import { useI18n } from "./i18n.tsx";
import { ChevronRightIcon, CloseIcon } from "./icons.tsx";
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
import {
  ESCAPE_SHORTCUT,
  formatLoopMinutes,
  LoopNoticeBanner,
  Segments,
} from "./page-primitives.tsx";
import { usePlaceActive } from "./shell.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";

const FILTERS = ["all", "needs", "running", "next", "done"] as const;
type Filter = (typeof FILTERS)[number];

const startOfToday = () => new Date().setHours(0, 0, 0, 0);

function StatsStrip({ stats }: { stats: LoopStats }) {
  const { t } = useI18n();
  const length =
    stats.durationMs.median === null ? null : formatLoopMinutes(stats.durationMs.median, t);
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
            <dd>{`${Math.round(rate * 100)}%`}</dd>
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
  active: boolean;
  onOpen: (identifier: string) => void;
  children?: ReactNode;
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
            {ticket ? (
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

function ConsoleListGroup({
  slot,
  title,
  empty,
  isEmpty,
  children,
}: {
  slot: string;
  title: string;
  empty: string;
  isEmpty: boolean;
  children: ReactNode;
}) {
  return (
    <section data-slot={slot} aria-label={title}>
      <PageGroup title={title}>
        {isEmpty ? (
          <p data-slot="loop-console-idle">{empty}</p>
        ) : (
          <ul data-slot="loop-notice-list">{children}</ul>
        )}
      </PageGroup>
    </section>
  );
}

export function LoopConsole({
  projectKey,
  locationId,
  answer,
  openIdentifier,
  onOpen,
  onBack,
  onChatStarted,
  onOpenLoopSession,
}: {
  projectKey: string;
  locationId?: string | undefined;
  answer: LoopBoardAnswer | "loading" | undefined;
  openIdentifier: string | undefined;
  onOpen: (identifier: string) => void;
  onBack: () => void;
  onChatStarted: () => void;
  onOpenLoopSession?: ((sessionId: string, title?: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const { drawer, alert, clearProblem } = useTicketDrawer(
    projectKey,
    openIdentifier,
    onOpen,
    onBack,
    onChatStarted,
    locationId,
    undefined,
    onOpenLoopSession,
  );
  const noticesAnswer = useAppState((s) => s.loop.notices[projectKey]);
  const runs = useAppState((s) => s.loop.runs);
  const stats = useAppState((s) => s.loop.stats[projectKey]);
  const recorded = useAppState((s) => s.loop.operatorActions[projectKey]) ?? [];
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [why, setWhy] = useState("");
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [noticeFeedback, setNoticeFeedback] = useState<{ ok: boolean; message: string }>();
  const [blockedBusy, setBlockedBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [requeuing, setRequeuing] = useState<{ identifier: string; title: string | undefined }>();
  const [dismissing, setDismissing] = useState<LoopNotice & { identifier: string }>();
  const [ignoringNotice, setIgnoringNotice] = useState<LoopNotice | undefined>();
  const [ignoringOperatorIds, setIgnoringOperatorIds] = useState<string[] | undefined>();
  const [ignoreBusy, setIgnoreBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [ignoreAllBusy, setIgnoreAllBusy] = useState(false);
  const [operatorFeedback, setOperatorFeedback] = useState<{ ok: boolean; message: string }>();
  const [problem, setProblem] = useState<string | undefined>();
  const [outcome, setOutcome] = useState<LoopManyResult | undefined>();
  const [filter, setFilter] = useState<Filter>("all");
  const [undoing, setUndoing] = useState<LoopOperatorAction | undefined>();
  const [undoFeedback, setUndoFeedback] = useState<{ ok: boolean; message: string }>();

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

  const tickets = useMemo(() => {
    const map = new Map<string, LoopTicket>();
    for (const c of columns) for (const tk of c.tickets) map.set(tk.identifier, tk);
    return map;
  }, [columns]);

  const pending = useMemo(
    () =>
      columns
        .filter((c) => c.stateType === "backlog")
        .flatMap((c) => c.tickets.filter((tk) => tk.pending !== undefined))
        .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority)),
    [columns],
  );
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

  const next = useMemo(
    () =>
      [...(columns.find((c) => c.stateType === "unstarted")?.tickets ?? [])].sort(
        (a, b) => priorityRank(a.priority) - priorityRank(b.priority),
      ),
    [columns],
  );
  const done = useMemo(() => {
    const since = startOfToday();
    return columns
      .filter((c) => c.stateType === "completed")
      .flatMap((c) => c.tickets)
      .filter((tk) => tk.statusSince != null && Date.parse(tk.statusSince) >= since);
  }, [columns]);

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
    setIgnoringNotice(undefined);
    setIgnoringOperatorIds(undefined);
    setIgnoreBusy(new Set());
    setIgnoreAllBusy(false);
    setOperatorFeedback(undefined);
    setFilter("all");
    setUndoing(undefined);
    setUndoFeedback(undefined);
  }, [projectKey]);

  const openTicket = (identifier: string) => {
    clearProblem();
    onOpen(identifier);
  };

  const retryIntents: RetryIntents = async (key, identifier) => {
    const result = await store.retryLoopIntents(key, identifier);
    const feedback =
      result.kind === "failed"
        ? { ok: false, message: t(`loop.fail.${result.reason}`) }
        : {
            ok: true,
            message:
              result.retried > 0
                ? t("loop.notices.retried", { count: result.retried })
                : t("loop.notices.retryNone"),
          };
    if (shownFor.current === key) setNoticeFeedback(feedback);
    return feedback;
  };

  const openNotice = (notice: LoopNotice) => {
    store.track("loop_notice_opened", { kind: notice.kind, from: "console" });
    if (notice.session !== null && joinsSession(notice)) {
      if (store.joinLoopSession(notice.session.id)) return;
      if (notice.kind === "permission" && onOpenLoopSession !== undefined) {
        onOpenLoopSession(notice.session.id, notice.identifier ?? undefined);
        return;
      }
    }
    if (notice.identifier !== null) openTicket(notice.identifier);
  };

  const viewNoteTicket = (notice: LoopNotice & { identifier: string }) => {
    store.track("loop_notice_opened", { kind: notice.kind, from: "console" });
    openTicket(notice.identifier);
  };

  const dismissFailureMessage = (
    reason: Extract<LoopDismissNoticesResult, { kind: "failed" }>["reason"],
  ): string => {
    if (reason === "unsupported_app") return t("loop.notice.ignore.unsupportedApp");
    if (reason === "unsupported") return t("loop.notice.ignore.unsupportedServer");
    if (reason === "no_server") return t("loop.notice.ignore.noServer");
    if (reason === "forbidden") return t("loop.notice.ignore.forbidden");
    if (reason === "offline") return t("loop.notice.ignore.offline");
    return t("loop.notice.ignore.failed");
  };

  const setRowBusy = (identifier: string, isBusy: boolean) =>
    setBlockedBusy((prev) => {
      const s = new Set(prev);
      if (isBusy) s.add(identifier);
      else s.delete(identifier);
      return s;
    });

  const withBlockedBusy = async (
    identifier: string,
    fn: (forKey: string) => Promise<string | undefined>,
  ) => {
    const forKey = projectKey;
    setRowBusy(identifier, true);
    try {
      return await fn(forKey);
    } finally {
      if (shownFor.current === forKey) setRowBusy(identifier, false);
    }
  };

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

  const countOutcome = (kind: "ok" | "skipped" | "failed") =>
    outcome?.kind === "done" ? outcome.results.filter((r) => r.outcome === kind).length : 0;

  if (answer === undefined || answer === "loading") {
    return (
      <div data-slot="loop-console" data-kind="loop-console" data-state="waiting">
        <StateBlock tone="loading" title={t("loop.loading")} />
      </div>
    );
  }
  if (answer.kind !== "ok") {
    const offline = answer.kind === "no_server";
    return (
      <div data-slot="loop-console" data-kind="loop-console" data-state="waiting">
        <StateBlock
          tone={offline ? "away" : "error"}
          title={t(offline ? "loop.offline.title" : "loop.unreachable.title")}
          body={t(offline ? "loop.offline.body" : "loop.unreachable.body")}
          action={{
            label: t("loop.reload"),
            onAction: () =>
              void Promise.all([
                store.loadLoopBoard(projectKey),
                store.loadLoopNotices(projectKey),
                store.loadLoopStats(projectKey),
              ]),
          }}
        />
      </div>
    );
  }

  const allChosen = pending.length > 0 && chosen.length === pending.length;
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
          <Segments
            kind="loop-console-filter"
            ariaLabel={t("loop.console.filter")}
            value={filter}
            onChange={(pickedFilter) => {
              store.track("loop_console_filtered", { filter: pickedFilter });
              setFilter(pickedFilter);
            }}
            itemProps={(f) => ({ "data-filter": f })}
            items={FILTERS.map((f) => ({
              value: f,
              content: (
                <>
                  {t(`loop.console.filter.${f}`)}
                  {f !== "all" ? (
                    <span
                      data-slot="loop-console-count"
                      data-zero={counts[f] === 0 ? "" : undefined}
                    >
                      {counts[f]}
                    </span>
                  ) : null}
                </>
              ),
            }))}
          />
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
                    onViewTicket: (id) => {
                      store.track("loop_notice_opened", { kind: "blocked", from: "console" });
                      openTicket(id);
                    },
                    onPutBackInTodo: (id) => {
                      setNoticeFeedback(undefined);
                      setRequeuing({ identifier: id, title: tickets.get(id)?.title });
                    },
                    canPutBackInTodo: (id) =>
                      tickets.get(id)?.actions?.includes("to_todo") === true,
                    onDismissRun: (notice) => {
                      setNoticeFeedback(undefined);
                      setDismissing(notice);
                    },
                    busyIdentifiers: blockedBusy,
                  }}
                  noteActions={{
                    onViewTicket: viewNoteTicket,
                    onIgnore: (notice) => {
                      setNoticeFeedback(undefined);
                      setIgnoringNotice(notice);
                    },
                    busyIds: ignoreBusy,
                  }}
                />
              ) : null}
              {noticeFeedback ? (
                <RetryFeedback
                  feedback={noticeFeedback}
                  onDismiss={() => setNoticeFeedback(undefined)}
                />
              ) : null}
              {problem !== undefined ? (
                <LoopNoticeBanner tone="error" onDismiss={() => setProblem(undefined)}>
                  {problem}
                </LoopNoticeBanner>
              ) : null}
              {outcome?.kind === "done" ? (
                <LoopNoticeBanner tone="info" onDismiss={() => setOutcome(undefined)}>
                  {t("loop.pending.done", {
                    ok: countOutcome("ok"),
                    skipped: countOutcome("skipped"),
                    failed: countOutcome("failed"),
                  })}
                </LoopNoticeBanner>
              ) : null}
              {pending.length > 0 ? (
                <section data-slot="loop-pending-queue" aria-label={t("loop.pending")}>
                  <div data-slot="loop-pending-head">
                    <label data-slot="loop-column-select-all">
                      <input
                        type="checkbox"
                        checked={allChosen}
                        onChange={() =>
                          setPicked(
                            allChosen ? new Set() : new Set(pending.map((x) => x.identifier)),
                          )
                        }
                      />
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
                          onChange={(e) => setWhy(e.currentTarget.value)}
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
                        <Tip label={t("loop.pending.clear")} shortcut={ESCAPE_SHORTCUT}>
                          <Button
                            data-variant="ghost"
                            data-kind="loop-batch-clear"
                            aria-disabled={busy || undefined}
                            onClick={() => !busy && setPicked(new Set())}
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
                          onChange={() =>
                            setPicked((prev) => {
                              const s = new Set(prev);
                              if (!s.delete(tk.identifier)) s.add(tk.identifier);
                              return s;
                            })
                          }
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

        {filter === "all" &&
        (operator.length > 0 ||
          recorded.length > 0 ||
          undoFeedback !== undefined ||
          operatorFeedback !== undefined ||
          ignoreAllBusy) ? (
          <section data-slot="loop-console-operator" aria-label={t("loop.console.operator")}>
            <PageGroup
              title={t("loop.console.operator")}
              action={
                operator.length > 0 ? (
                  <Button
                    data-variant="outline"
                    data-kind="loop-operator-ignore-all"
                    disabled={ignoreAllBusy}
                    onClick={() => {
                      setOperatorFeedback(undefined);
                      setIgnoringOperatorIds(operator.map((n) => n.id));
                    }}
                  >
                    {t("loop.console.operator.ignoreAll")}
                  </Button>
                ) : undefined
              }
            >
              {operator.length > 0 ? (
                <Notices
                  projectKey={projectKey}
                  notices={operator}
                  activeIdentifier={openIdentifier}
                  onOpen={openNotice}
                  noteActions={{
                    onViewTicket: viewNoteTicket,
                    onIgnore: (notice) => {
                      setOperatorFeedback(undefined);
                      setIgnoringNotice(notice);
                    },
                    busyIds: ignoreBusy,
                    busyAll: ignoreAllBusy,
                  }}
                />
              ) : null}
              {operatorFeedback ? (
                <RetryFeedback
                  feedback={operatorFeedback}
                  onDismiss={() => setOperatorFeedback(undefined)}
                />
              ) : null}
              {undoFeedback ? (
                <RetryFeedback
                  feedback={undoFeedback}
                  onDismiss={() => setUndoFeedback(undefined)}
                />
              ) : null}
              {recorded.length > 0 ? (
                <ul data-slot="loop-notice-list" data-kind="loop-operator-actions">
                  {recorded.map((a) => (
                    <li
                      key={a.id}
                      data-slot="loop-notice"
                      data-notice="operator-action"
                      data-id={a.identifier}
                      data-action={a.id}
                      data-undone={a.undoneAt !== null ? "" : undefined}
                      data-active={openIdentifier === a.identifier ? "" : undefined}
                    >
                      <button
                        type="button"
                        data-slot="loop-notice-open"
                        onClick={() => openTicket(a.identifier)}
                      >
                        <span data-slot="loop-notice-body">
                          <span data-slot="loop-notice-head">
                            <span data-slot="loop-ticket-id">{a.identifier}</span>
                            <span data-slot="loop-operator-verb">
                              {t(`loop.operator.verb.${a.verb}`)}
                            </span>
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
                          onClick={() => {
                            setUndoFeedback(undefined);
                            setUndoing(a);
                          }}
                        >
                          {t("loop.operator.undo")}
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </PageGroup>
          </section>
        ) : null}

        {shows("running") ? (
          <ConsoleListGroup
            slot="loop-console-running"
            title={t("loop.console.running")}
            empty={t("loop.console.idle")}
            isEmpty={running.length === 0}
          >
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
          </ConsoleListGroup>
        ) : null}

        {shows("next") && (next.length > 0 || filter === "next") ? (
          <ConsoleListGroup
            slot="loop-console-next"
            title={t("loop.console.next")}
            empty={t("loop.console.next.empty")}
            isEmpty={next.length === 0}
          >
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
          </ConsoleListGroup>
        ) : null}

        {shows("done") && (done.length > 0 || filter === "done") ? (
          <ConsoleListGroup
            slot="loop-console-done"
            title={t("loop.console.done")}
            empty={t("loop.console.done.empty")}
            isEmpty={done.length === 0}
          >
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
          </ConsoleListGroup>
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
      {undoing ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setUndoing(undefined)}
          title={t("loop.operator.undo.title", { id: undoing.identifier })}
          description={t("loop.operator.undo.body")}
          detail={[`${t(`loop.operator.verb.${undoing.verb}`)}:`, undoing.summary].join(" ")}
          confirmLabel={t("loop.operator.undo")}
          destructive
          onConfirm={async () => {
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
          }}
        />
      ) : null}
      {requeuing ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setRequeuing(undefined)}
          title={t("loop.to_todo.title", { id: requeuing.identifier })}
          description={t("loop.to_todo.body")}
          {...(requeuing.title ? { detail: requeuing.title } : {})}
          confirmLabel={t("loop.act.to_todo")}
          onConfirm={() =>
            withBlockedBusy(requeuing.identifier, async (forKey) => {
              const res = await store.actOnLoopTicket(
                forKey,
                requeuing.identifier,
                "to_todo",
                true,
                undefined,
                "console",
              );
              if (res.kind === "failed") return t(`loop.fail.${res.reason}`);
              if (shownFor.current === forKey)
                setNoticeFeedback({
                  ok: true,
                  message: t("loop.blocked.toTodo.done", { id: requeuing.identifier }),
                });
              return undefined;
            })
          }
        />
      ) : null}
      {dismissing ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setDismissing(undefined)}
          title={t("loop.blocked.dismiss.title", { id: dismissing.identifier })}
          description={t("loop.blocked.dismiss.body")}
          {...(dismissing.text !== "" ? { detail: dismissing.text } : {})}
          confirmLabel={t("loop.blocked.dismiss")}
          destructive
          onConfirm={() =>
            withBlockedBusy(dismissing.identifier, async (forKey) => {
              const res = await store.dismissBlockedLoopRun(forKey, dismissing.identifier);
              if (res.kind === "failed") {
                if (res.reason === "unsupported_app")
                  return t("loop.blocked.dismiss.unsupportedApp");
                if (res.reason === "unsupported")
                  return t("loop.blocked.dismiss.unsupportedServer");
                if (res.reason === "busy") return t("loop.blocked.dismiss.busy");
                return t(`loop.fail.${res.reason}`);
              }
              if (shownFor.current === forKey) {
                const id = dismissing.identifier;
                setNoticeFeedback(
                  res.cancelled && res.fromPhase === "blocked"
                    ? { ok: true, message: t("loop.blocked.dismiss.done", { id }) }
                    : res.cancelled
                      ? { ok: false, message: t("loop.blocked.dismiss.unexpectedActive") }
                      : res.reason === "not_blocked"
                        ? { ok: true, message: t("loop.blocked.dismiss.notBlocked", { id }) }
                        : { ok: false, message: t("loop.blocked.dismiss.unchanged", { id }) },
                );
              }
              return undefined;
            })
          }
        />
      ) : null}
      {ignoringNotice ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setIgnoringNotice(undefined)}
          title={t("loop.notice.ignore.title")}
          description={t("loop.notice.ignore.body")}
          {...(ignoringNotice.text !== "" ? { detail: ignoringNotice.text } : {})}
          confirmLabel={t("loop.notice.ignore")}
          destructive
          onConfirm={async () => {
            const forKey = projectKey;
            const target = ignoringNotice;
            setIgnoreBusy((prev) => new Set(prev).add(target.id));
            try {
              const res = await store.dismissLoopNotices(forKey, [target.id]);
              if (res.kind === "failed") return dismissFailureMessage(res.reason);
              if (shownFor.current === forKey) {
                const feedback = { ok: true, message: t("loop.notice.ignore.done") };
                if (target.kind === "operator") setOperatorFeedback(feedback);
                else setNoticeFeedback(feedback);
              }
              return undefined;
            } finally {
              if (shownFor.current === forKey) {
                setIgnoreBusy((prev) => {
                  const next = new Set(prev);
                  next.delete(target.id);
                  return next;
                });
              }
            }
          }}
        />
      ) : null}
      {ignoringOperatorIds ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setIgnoringOperatorIds(undefined)}
          title={t("loop.console.operator.ignoreAll.title", { count: ignoringOperatorIds.length })}
          description={t("loop.console.operator.ignoreAll.body")}
          confirmLabel={t("loop.console.operator.ignoreAll")}
          destructive
          onConfirm={async () => {
            const forKey = projectKey;
            const targetIds = ignoringOperatorIds;
            setIgnoreAllBusy(true);
            try {
              const res = await store.dismissLoopNotices(forKey, targetIds);
              if (res.kind === "failed") return dismissFailureMessage(res.reason);
              if (shownFor.current === forKey) {
                setOperatorFeedback({
                  ok: true,
                  message:
                    res.dismissed > 0
                      ? t("loop.console.operator.ignoreAll.done", { count: res.dismissed })
                      : t("loop.console.operator.ignoreAll.none"),
                });
              }
              return undefined;
            } finally {
              if (shownFor.current === forKey) setIgnoreAllBusy(false);
            }
          }}
        />
      ) : null}
    </div>
  );
}
