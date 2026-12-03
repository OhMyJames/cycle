import { Button } from "@ui-sdk/react/button";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type {
  LoopTimelineEntry,
  LoopTimelinePlanEntry,
  LoopTimelineRunEntry,
  LoopTimelineStepStatus,
  SessionOriginRole,
} from "../api.ts";
import { AgentLink } from "./agent-link.tsx";
import { useI18n } from "./i18n.tsx";
import { ChevronDownIcon, ChevronRightIcon, MessageIcon, RefreshIcon } from "./icons.tsx";
import { useDay } from "./in-front.ts";
import { PHASE_WORD } from "./loop-run.tsx";
import { hasDependencies, TimelineDag } from "./loop-timeline-dag.tsx";
import { SearchField } from "./search-field.tsx";
import { SessionTime } from "./session-time.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";

type StatusFilter = "all" | "active" | "attention";
type KindFilter = "all" | "dev" | "plan" | "research";
type DayBucket = "today" | "yesterday" | "earlier";
type Tone = "running" | "done" | "attention" | "idle";

const STEP_TONE: Record<LoopTimelineStepStatus, Tone> = {
  running: "running",
  passed: "done",
  failed: "attention",
  blocked: "attention",
  pending: "idle",
  skipped: "idle",
};

const needsAttention = (entry: LoopTimelineEntry): boolean =>
  entry.entryKind === "run"
    ? entry.state === "blocked" ||
      entry.awaitingReview === true ||
      entry.steps.some((s) => s.status === "blocked" || s.status === "failed")
    : entry.stoppedReason !== null ||
      entry.items.some((i) => i.state === "stopped" || i.state === "asked");

const matchesQuery = (entry: LoopTimelineEntry, query: string): boolean => {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  return entry.entryKind === "run"
    ? entry.key.toLowerCase().includes(q) ||
        entry.title.toLowerCase().includes(q) ||
        entry.steps.some((s) => s.label.toLowerCase().includes(q))
    : entry.planId.toLowerCase().includes(q) ||
        entry.items.some((i) => i.key.toLowerCase().includes(q));
};

const bucketOf = (iso: string, now: Date): DayBucket => {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "earlier";
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((midnight(now) - midnight(new Date(parsed))) / 86_400_000);
  return diff <= 0 ? "today" : diff === 1 ? "yesterday" : "earlier";
};

const durationText = (startIso: string | null, endIso: string | null): string | null => {
  if (startIso === null || endIso === null) return null;
  const ms = Date.parse(endIso) - Date.parse(startIso);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return min < 60
    ? rem > 0
      ? `${min}m ${rem}s`
      : `${min}m`
    : `${Math.floor(min / 60)}h ${min % 60}m`;
};

function FilterChipSet<T extends string>({
  label,
  values,
  value,
  labelOf,
  onSelect,
}: {
  label: string;
  values: readonly T[];
  value: T;
  labelOf: (v: T) => string;
  onSelect: (v: T) => void;
}) {
  return (
    <fieldset data-slot="loop-timeline-chips" aria-label={label}>
      {values.map((v) => (
        <button
          key={v}
          type="button"
          data-slot="loop-filter-chip"
          aria-pressed={value === v}
          onClick={() => onSelect(v)}
        >
          {labelOf(v)}
        </button>
      ))}
    </fieldset>
  );
}

function SessionBtn({
  sessionId,
  activeSessionId,
  ariaLabel,
  label,
  onClick,
}: {
  sessionId: string;
  activeSessionId: string | undefined;
  ariaLabel: string;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-slot="loop-timeline-session-btn"
      data-active={sessionId === activeSessionId ? "" : undefined}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      <MessageIcon />
      <span>{label}</span>
    </button>
  );
}

function StepRow({
  tone,
  row,
  note,
  attentionNote,
  actions,
}: {
  tone: Tone;
  row: ReactNode;
  note?: string | null;
  attentionNote?: boolean;
  actions?: ReactNode;
}) {
  return (
    <li data-slot="loop-timeline-step" data-state={tone}>
      <span data-slot="loop-timeline-step-dot" data-state={tone} aria-hidden="true" />
      <span data-slot="loop-timeline-step-main">
        <span data-slot="loop-timeline-step-row">{row}</span>
        {note ? (
          <span
            data-slot="loop-timeline-step-note"
            data-tone={attentionNote ? "attention" : undefined}
          >
            {note}
          </span>
        ) : null}
      </span>
      {actions}
    </li>
  );
}

function CardShell({
  entryKind,
  tone,
  badgeKind,
  badgeLabel,
  expanded,
  onToggle,
  head,
  meta,
  children,
}: {
  entryKind: "run" | "plan";
  tone: Tone;
  badgeKind: string;
  badgeLabel: string;
  expanded: boolean;
  onToggle: () => void;
  head: ReactNode;
  meta: ReactNode;
  children: ReactNode;
}) {
  return (
    <li data-slot="loop-timeline-item" data-entry-kind={entryKind} data-state={tone}>
      <span data-slot="loop-timeline-dot" data-state={tone} aria-hidden="true" />
      <article data-slot="loop-timeline-card">
        <div data-slot="loop-timeline-head">
          <button
            type="button"
            data-slot="loop-timeline-toggle"
            aria-expanded={expanded}
            onClick={onToggle}
          >
            {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
            <span data-slot="loop-timeline-badge" data-kind={badgeKind}>
              {badgeLabel}
            </span>
          </button>
          {head}
          <span data-slot="loop-timeline-meta">{meta}</span>
        </div>
        {expanded ? <div data-slot="loop-timeline-body">{children}</div> : null}
      </article>
    </li>
  );
}

export function LoopTimeline({
  projectKey,
  activeSessionId,
  onOpenTicket,
  onOpenKanban,
  onOpenSession,
}: {
  projectKey: string;
  activeSessionId?: string | undefined;
  onOpenTicket: (identifier: string) => void;
  onOpenKanban: () => void;
  onOpenSession: (projectKey: string, locationId: string, sessionId: string) => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const state = useAppState((s) => s.loop.timelines[projectKey]);
  const activity = useAppState((s) => s.loop.activity[projectKey] ?? 0);
  const [status, setStatus] = useState<StatusFilter>("all");
  const [kind, setKind] = useState<KindFilter>("all");
  const [query, setQuery] = useState("");
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [missingSession, setMissingSession] = useState(false);
  const day = useDay();

  useEffect(() => {
    void store.loadLoopTimeline(projectKey);
  }, [store, projectKey]);

  const seenActivity = useRef(activity);
  useEffect(() => {
    if (activity === seenActivity.current) return;
    seenActivity.current = activity;
    void store.loadLoopTimeline(projectKey, { merge: true });
  }, [store, projectKey, activity]);

  const applyFilter = (nextStatus: StatusFilter, nextKind: KindFilter) => {
    if (nextStatus === status && nextKind === kind) return;
    setStatus(nextStatus);
    setKind(nextKind);
    store.track("loop_timeline_filtered", { status: nextStatus, kind: nextKind });
  };

  const openSession = (sessionId: string, entryKind: "run" | "plan", role: SessionOriginRole) => {
    const locationId = store.findLoopSessionLocation(sessionId);
    if (locationId === undefined) return setMissingSession(true);
    setMissingSession(false);
    store.track("loop_timeline_session_opened", { entry_kind: entryKind, role });
    onOpenSession(projectKey, locationId, sessionId);
  };

  const entries = typeof state === "object" && state.kind === "ok" ? state.entries : [];
  const filtered = useMemo(
    () =>
      entries.filter(
        (entry) =>
          (status === "all" ||
            (status === "active" ? entry.state === "active" : needsAttention(entry))) &&
          (kind === "all" ||
            (kind === "plan"
              ? entry.entryKind === "plan"
              : entry.entryKind === "run" && entry.kind === kind)) &&
          matchesQuery(entry, query),
      ),
    [entries, status, kind, query],
  );

  const grouped = useMemo(() => {
    const now = new Date(day);
    return (["today", "yesterday", "earlier"] as const)
      .map((bucket) => ({
        bucket,
        items: filtered.filter((e) => bucketOf(e.updatedAt, now) === bucket),
      }))
      .filter((g) => g.items.length > 0);
  }, [filtered, day]);

  if (state === undefined || state === "loading") {
    return (
      <div data-slot="loop-timeline" data-kind="loop-timeline" aria-busy="true">
        <output data-slot="loop-timeline-skeleton-list" aria-label={t("loop.loading")}>
          {[0, 1, 2].map((i) => (
            <div key={i} data-slot="loop-timeline-skeleton" aria-hidden="true" />
          ))}
        </output>
      </div>
    );
  }

  if (state.kind !== "ok") {
    const offline = state.kind === "no_server";
    return (
      <div data-slot="loop-board-state" data-kind="loop-timeline">
        <StateBlock
          tone={offline ? "away" : "error"}
          title={t(offline ? "loop.offline.title" : "loop.timeline.error.title")}
          body={offline ? t("loop.offline.body") : undefined}
          action={{
            label: t("loop.reload"),
            onAction: () => void store.loadLoopTimeline(projectKey),
          }}
        />
      </div>
    );
  }

  const hasFilters = status !== "all" || kind !== "all" || query.trim() !== "";
  const isExpanded = (entry: LoopTimelineEntry): boolean =>
    toggled[entry.id] ??
    (entry.state === "active" ||
      (entry.entryKind === "run" && (entry.state === "blocked" || entry.awaitingReview === true)));

  return (
    <div data-slot="loop-timeline" data-kind="loop-timeline">
      <div data-slot="loop-timeline-bar">
        <div data-slot="loop-timeline-filters">
          <FilterChipSet
            label={t("loop.timeline.filter.status")}
            values={["all", "active", "attention"] as const}
            value={status}
            labelOf={(s) => t(`loop.timeline.filter.${s}`)}
            onSelect={(s) => applyFilter(s, kind)}
          />
          <FilterChipSet
            label={t("loop.timeline.filter.kind")}
            values={["all", "dev", "plan", "research"] as const}
            value={kind}
            labelOf={(k) => t(`loop.timeline.kind.${k}`)}
            onSelect={(k) => applyFilter(status, k)}
          />
        </div>
        <div data-slot="loop-timeline-search-row">
          <SearchField
            value={query}
            onChange={setQuery}
            label={t("loop.timeline.searchPlaceholder")}
          />
          <Tip label={t("loop.reload")}>
            <Button
              data-variant="ghost"
              aria-label={t("loop.reload")}
              onClick={() => void store.loadLoopTimeline(projectKey)}
            >
              <RefreshIcon />
            </Button>
          </Tip>
        </div>
      </div>

      {missingSession ? (
        <p role="alert" data-slot="loop-timeline-alert">
          {t("loop.run.sessionMissing")}
        </p>
      ) : null}

      {entries.length === 0 || grouped.length === 0 ? (
        <div data-slot="loop-board-state">
          {entries.length === 0 ? (
            <StateBlock
              tone="empty"
              title={t("loop.timeline.empty.title")}
              action={{ label: t("loop.openKanban"), onAction: onOpenKanban }}
            />
          ) : (
            <StateBlock
              tone="empty"
              title={t("loop.timeline.noMatch.title")}
              body={t("loop.timeline.noMatch.body")}
              action={
                hasFilters
                  ? {
                      label: t("loop.timeline.clearFilters"),
                      onAction: () => {
                        setQuery("");
                        applyFilter("all", "all");
                      },
                    }
                  : undefined
              }
            />
          )}
        </div>
      ) : (
        <div data-slot="loop-timeline-groups">
          {grouped.map(({ bucket, items }) => (
            <section
              key={bucket}
              data-slot="loop-timeline-group"
              aria-label={t(`sessions.group.${bucket}`)}
            >
              <h2 data-slot="loop-timeline-group-title">{t(`sessions.group.${bucket}`)}</h2>
              <ol data-slot="loop-timeline-list">
                {items.map((entry) => {
                  const expanded = isExpanded(entry);
                  const onToggle = () => setToggled((prev) => ({ ...prev, [entry.id]: !expanded }));
                  return entry.entryKind === "run" ? (
                    <RunTimelineCard
                      key={entry.id}
                      entry={entry}
                      expanded={expanded}
                      activeSessionId={activeSessionId}
                      onToggle={onToggle}
                      onOpenTicket={onOpenTicket}
                      onOpenSession={(sid, role) => openSession(sid, "run", role)}
                    />
                  ) : (
                    <PlanTimelineCard
                      key={entry.id}
                      entry={entry}
                      expanded={expanded}
                      activeSessionId={activeSessionId}
                      onToggle={onToggle}
                      onOpenTicket={onOpenTicket}
                      onOpenSession={(sid, role) => openSession(sid, "plan", role)}
                    />
                  );
                })}
              </ol>
            </section>
          ))}
          {state.hasMore ? (
            <div data-slot="loop-timeline-more">
              <Button
                data-variant="outline"
                disabled={state.loadingMore}
                onClick={() => void store.loadMoreLoopTimeline(projectKey)}
              >
                {state.loadingMore ? t("loop.loading") : t("loop.timeline.loadMore")}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function RunTimelineCard({
  entry,
  expanded,
  activeSessionId,
  onToggle,
  onOpenTicket,
  onOpenSession,
}: {
  entry: LoopTimelineRunEntry;
  expanded: boolean;
  activeSessionId?: string | undefined;
  onToggle: () => void;
  onOpenTicket: (identifier: string) => void;
  onOpenSession: (sessionId: string, role: SessionOriginRole) => void;
}) {
  const { t } = useI18n();
  const awaitingReview = entry.awaitingReview === true;
  const tone: Tone =
    entry.state === "blocked" || awaitingReview
      ? "attention"
      : entry.state === "active"
        ? "running"
        : "done";
  const phaseSuffix = PHASE_WORD[entry.phase];
  const phaseLabel = awaitingReview
    ? t("loop.timeline.awaitingReview")
    : phaseSuffix !== undefined
      ? t(`loop.stage.${phaseSuffix}`)
      : entry.phase;
  const totalDur = entry.state === "done" ? durationText(entry.startedAt, entry.updatedAt) : null;
  const graphSteps = entry.steps.filter((s) => s.id.startsWith("node:"));
  const asGraph = hasDependencies(graphSteps);
  const listSteps = asGraph ? entry.steps.filter((s) => !s.id.startsWith("node:")) : entry.steps;

  return (
    <CardShell
      entryKind="run"
      tone={tone}
      badgeKind={entry.kind}
      badgeLabel={t(`loop.timeline.kind.${entry.kind}`)}
      expanded={expanded}
      onToggle={onToggle}
      head={
        <>
          <button
            type="button"
            data-slot="loop-timeline-ticket-link"
            onClick={() => onOpenTicket(entry.key)}
          >
            {entry.key}
          </button>
          <span data-slot="loop-timeline-title" title={entry.title}>
            {entry.title}
          </span>
        </>
      }
      meta={
        <>
          <span data-slot="loop-timeline-phase" data-state={tone}>
            {phaseLabel}
          </span>
          {entry.graph !== null ? (
            <span data-slot="loop-timeline-pill">
              {entry.graph.passed}/{entry.graph.total}
            </span>
          ) : null}
          {entry.round > 1 ? (
            <span data-slot="loop-timeline-pill">
              {t("loop.run.round", { count: entry.round })}
            </span>
          ) : null}
          {totalDur !== null ? <span data-slot="loop-timeline-dur">{totalDur}</span> : null}
          <SessionTime at={entry.updatedAt} />
        </>
      }
    >
      {entry.blockedReason !== null ? (
        <p data-slot="loop-timeline-alert">{entry.blockedReason}</p>
      ) : null}
      {awaitingReview ? (
        <p data-slot="loop-timeline-alert">
          {entry.reviewReason?.trim() ? entry.reviewReason : t("loop.timeline.awaitingReviewHint")}
        </p>
      ) : null}
      {entry.prUrl?.startsWith("https://") ? (
        <div data-slot="loop-timeline-pr">
          <AgentLink href={entry.prUrl}>{entry.prUrl.replace(/^https:\/\//, "")}</AgentLink>
        </div>
      ) : null}
      {asGraph ? (
        <TimelineDag
          steps={graphSteps}
          activeSessionId={activeSessionId}
          tone={(status) => STEP_TONE[status]}
          duration={(step) => durationText(step.startedAt, step.finishedAt)}
          onOpenSession={(step) => onOpenSession(step.sessionId as string, step.role)}
        />
      ) : null}
      {listSteps.length > 0 ? (
        <ol data-slot="loop-timeline-steps">
          {listSteps.map((step) => {
            const dur = durationText(step.startedAt, step.finishedAt);
            const roleLabel = t(`loop.run.session.${step.role}`);
            const showLabel =
              step.label.toLowerCase() !== step.role.toLowerCase() && step.label !== "";
            return (
              <StepRow
                key={step.id}
                tone={STEP_TONE[step.status]}
                row={
                  <>
                    <span data-slot="loop-timeline-step-role">{roleLabel}</span>
                    {showLabel ? (
                      <span data-slot="loop-timeline-step-label" title={step.label}>
                        {step.label}
                      </span>
                    ) : null}
                    {dur !== null ? <span data-slot="loop-timeline-dur">{dur}</span> : null}
                  </>
                }
                note={step.error ?? step.summary}
                attentionNote={step.error !== null}
                actions={
                  step.sessionId !== null ? (
                    <SessionBtn
                      sessionId={step.sessionId}
                      activeSessionId={activeSessionId}
                      ariaLabel={t("loop.timeline.openSessionFor", {
                        target: showLabel ? step.label : roleLabel,
                      })}
                      label={t("loop.timeline.openSession")}
                      onClick={() => onOpenSession(step.sessionId as string, step.role)}
                    />
                  ) : null
                }
              />
            );
          })}
        </ol>
      ) : null}
    </CardShell>
  );
}

function PlanTimelineCard({
  entry,
  expanded,
  activeSessionId,
  onToggle,
  onOpenTicket,
  onOpenSession,
}: {
  entry: LoopTimelinePlanEntry;
  expanded: boolean;
  activeSessionId?: string | undefined;
  onToggle: () => void;
  onOpenTicket: (identifier: string) => void;
  onOpenSession: (sessionId: string, role: SessionOriginRole) => void;
}) {
  const { t } = useI18n();
  const tone: Tone =
    entry.state === "active" ? "running" : needsAttention(entry) ? "attention" : "done";
  const totalDur = durationText(entry.startedAt, entry.endedAt);
  const doneCount = entry.items.filter((i) => i.state === "done").length;

  return (
    <CardShell
      entryKind="plan"
      tone={tone}
      badgeKind="plan"
      badgeLabel={t("loop.timeline.kind.plan")}
      expanded={expanded}
      onToggle={onToggle}
      head={
        <span data-slot="loop-timeline-title">
          {t("loop.timeline.planTitle", { candidates: entry.candidateCount, shaped: doneCount })}
        </span>
      }
      meta={
        <>
          <span data-slot="loop-timeline-phase" data-state={tone}>
            {t(`loop.timeline.planPhase.${entry.phase}`)}
          </span>
          {totalDur !== null ? <span data-slot="loop-timeline-dur">{totalDur}</span> : null}
          <SessionTime at={entry.updatedAt} />
        </>
      }
    >
      {entry.stoppedReason !== null ? (
        <p data-slot="loop-timeline-alert">{entry.stoppedReason}</p>
      ) : null}
      {entry.triageSessionId !== null || entry.items.length > 0 ? (
        <ol data-slot="loop-timeline-steps">
          {entry.triageSessionId !== null ? (
            <StepRow
              tone={entry.phase === "triage" ? "running" : "done"}
              row={
                <>
                  <span data-slot="loop-timeline-step-role">{t("loop.run.session.triage")}</span>
                  <span data-slot="loop-timeline-step-label">
                    {t("loop.timeline.planCandidates", { count: entry.candidateCount })}
                  </span>
                </>
              }
              actions={
                <SessionBtn
                  sessionId={entry.triageSessionId}
                  activeSessionId={activeSessionId}
                  ariaLabel={t("loop.timeline.openSessionFor", {
                    target: t("loop.run.session.triage"),
                  })}
                  label={t("loop.timeline.openSession")}
                  onClick={() => onOpenSession(entry.triageSessionId as string, "triage")}
                />
              }
            />
          ) : null}
          {entry.items.map((item) => {
            const itemTone: Tone =
              item.state === "done"
                ? "done"
                : item.state === "stopped" || item.state === "asked"
                  ? "attention"
                  : item.state === "shape" || item.state === "shape_qa" || item.state === "writing"
                    ? "running"
                    : "idle";
            return (
              <StepRow
                key={item.key}
                tone={itemTone}
                row={
                  <>
                    <button
                      type="button"
                      data-slot="loop-timeline-ticket-link"
                      onClick={() => onOpenTicket(item.key)}
                    >
                      {item.key}
                    </button>
                    <span data-slot="loop-timeline-phase" data-state={itemTone}>
                      {item.resultKind === "split" && item.splitCount > 0
                        ? t("loop.timeline.planItem.split", { count: item.splitCount })
                        : t(`loop.timeline.planItem.${item.state}`)}
                    </span>
                  </>
                }
                note={item.stoppedReason}
                attentionNote={item.stoppedReason !== null}
                actions={
                  <span data-slot="loop-timeline-step-actions">
                    {(
                      [
                        [item.shapeSessionId, "shape"],
                        [item.qaSessionId, "shape_qa"],
                      ] as const
                    ).map(([sid, role]) =>
                      sid !== null ? (
                        <SessionBtn
                          key={role}
                          sessionId={sid}
                          activeSessionId={activeSessionId}
                          ariaLabel={t("loop.timeline.openSessionFor", {
                            target: `${item.key} ${t(`loop.run.session.${role}`)}`,
                          })}
                          label={t(`loop.run.session.${role}`)}
                          onClick={() => onOpenSession(sid, role)}
                        />
                      ) : null,
                    )}
                  </span>
                }
              />
            );
          })}
        </ol>
      ) : null}
    </CardShell>
  );
}
