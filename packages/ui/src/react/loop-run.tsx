import { Button } from "@ui-sdk/react/button";
import { useEffect, useRef, useState } from "react";
import type { LoopRunDetail } from "../api.ts";
import { ConfirmDialog } from "./dialogs.tsx";
import { useI18n } from "./i18n.tsx";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  MessageIcon,
  StopIcon,
  WarningIcon,
} from "./icons.tsx";
import { useNow } from "./now.ts";
import { formatLoopMinutes } from "./page-primitives.tsx";
import { useAppStore } from "./store-context.tsx";

const HEARTBEAT_STALE_MS = 15 * 60_000;
const KNOWN_WAITING_ON = new Set([
  "session",
  "ci",
  "merge",
  "person",
  "tracker",
  "command",
  "idle",
]);
const KNOWN_SESSION_KINDS = new Set([
  "dev",
  "qa",
  "review",
  "research",
  "research_qa",
  "triage",
  "shape",
  "shape_qa",
]);

export const PHASE_WORD: Record<string, string> = {
  claimed: "claimed",
  graph_plan: "graphPlan",
  dev: "develop",
  verify: "verify",
  qa: "qa",
  delivering: "delivering",
  ci: "ci",
  review: "review",
  research: "research",
  research_qa: "researchQa",
  publishing: "publishing",
  blocked: "blocked",
  done: "done",
};

const parseHeartbeatDetail = (detail: string | null | undefined) => {
  const trimmed = typeof detail === "string" ? detail.trim() : "";
  if (!trimmed.startsWith("{")) return null;
  try {
    const raw = JSON.parse(trimmed) as Record<string, unknown>;
    return typeof raw.phase === "string" && typeof raw.waitingOn === "string"
      ? { phase: raw.phase, waitingOn: raw.waitingOn }
      : null;
  } catch {
    return null;
  }
};

type StepDef = { id: string; phases: readonly string[]; labelKey: string };
const DEV_STEPS: readonly StepDef[] = [
  { id: "dev", phases: ["claimed", "graph_plan", "dev"], labelKey: "loop.stage.develop" },
  { id: "verify", phases: ["verify"], labelKey: "loop.stage.verify" },
  { id: "qa", phases: ["qa"], labelKey: "loop.stage.qa" },
  { id: "delivering", phases: ["delivering"], labelKey: "loop.stage.delivering" },
  { id: "ci", phases: ["ci"], labelKey: "loop.stage.ci" },
  { id: "review", phases: ["review"], labelKey: "loop.stage.review" },
  { id: "done", phases: ["done"], labelKey: "loop.stage.done" },
];
const RESEARCH_STEPS: readonly StepDef[] = [
  { id: "research", phases: ["claimed", "research"], labelKey: "loop.stage.research" },
  { id: "research_qa", phases: ["research_qa"], labelKey: "loop.stage.researchQa" },
  { id: "publishing", phases: ["publishing"], labelKey: "loop.stage.publishing" },
  { id: "done", phases: ["done"], labelKey: "loop.stage.done" },
];

type StepState = "done" | "active" | "attention" | "blocked" | "pending";

const inferredStepIndex = (run: LoopRunDetail, steps: readonly StepDef[]): number => {
  const kinds = new Set(run.sessions.map((s) => s.kind));
  const target =
    run.kind === "research"
      ? kinds.has("research_qa")
        ? "research_qa"
        : "research"
      : kinds.has("review")
        ? "review"
        : run.prUrl !== null
          ? "ci"
          : kinds.has("qa")
            ? "qa"
            : "dev";
  return Math.max(
    steps.findIndex((s) => s.id === target),
    0,
  );
};

const stepStatesOf = (run: LoopRunDetail, awaitingReview = false) => {
  const steps = run.kind === "research" ? RESEARCH_STEPS : DEV_STEPS;
  const mapWith = (stateOf: (i: number) => StepState) =>
    steps.map((s, i) => ({ id: s.id, labelKey: s.labelKey, state: stateOf(i) }));
  if (run.state === "done" || run.phase === "done") {
    const reviewIdx =
      awaitingReview && run.kind === "dev" ? steps.findIndex((s) => s.id === "review") : -1;
    return reviewIdx !== -1
      ? mapWith((i) => (i < reviewIdx ? "done" : i === reviewIdx ? "attention" : "pending"))
      : mapWith(() => "done");
  }
  if (run.state === "blocked" || run.phase === "blocked") {
    const at = inferredStepIndex(run, steps);
    return mapWith((i) => (i < at ? "done" : i === at ? "blocked" : "pending"));
  }
  const matched = steps.findIndex((s) => s.phases.includes(run.phase));
  if (matched === -1) {
    const reached = inferredStepIndex(run, steps);
    return mapWith((i) => (i < reached ? "done" : "pending"));
  }
  return mapWith((i) => (i < matched ? "done" : i === matched ? "active" : "pending"));
};

const formatEventTime = (ts: string): string => {
  const parsed = Date.parse(ts);
  if (Number.isNaN(parsed)) return ts;
  const d = new Date(parsed);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

export function RunWorkflow({
  projectKey,
  identifier,
  run,
  awaitingReview = false,
  hasGraph = false,
  onChanged,
  onOpenSession,
}: {
  projectKey: string;
  identifier: string;
  run: LoopRunDetail;
  awaitingReview?: boolean;
  hasGraph?: boolean;
  onChanged: () => void;
  onOpenSession?: ((sessionId: string, title?: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const now = useNow();
  const [missingSession, setMissingSession] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelNotice, setCancelNotice] = useState<string | undefined>();
  const [eventsOpen, setEventsOpen] = useState(false);

  const prevRunKey = useRef(`${identifier}:${run.round}:${run.phase}`);
  const currentRunKey = `${identifier}:${run.round}:${run.phase}`;
  useEffect(() => {
    if (prevRunKey.current === currentRunKey) return;
    const prevId = prevRunKey.current.split(":")[0];
    prevRunKey.current = currentRunKey;
    setCancelNotice(undefined);
    if (prevId !== identifier) {
      setMissingSession(false);
      setConfirmCancel(false);
      setEventsOpen(false);
    }
  }, [currentRunKey, identifier]);

  const viewed = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (viewed.current === identifier) return;
    viewed.current = identifier;
    store.track("loop_run_viewed", {
      kind: run.kind,
      state: run.state,
      sessions: run.sessions.length,
    });
  }, [store, identifier, run.kind, run.state, run.sessions.length]);

  const steps = stepStatesOf(run, awaitingReview);
  const startedMs = Date.parse(run.startedAt);
  const endMs = run.state === "done" ? Date.parse(run.updatedAt) : now;
  const elapsedLabel =
    !Number.isNaN(startedMs) && !Number.isNaN(endMs)
      ? t("loop.run.elapsed", { length: formatLoopMinutes(endMs - startedMs, t) })
      : undefined;

  const beatAt = run.heartbeat !== null ? Date.parse(run.heartbeat.at) : Number.NaN;
  const beatAgeMs = !Number.isNaN(beatAt) ? Math.max(0, now - beatAt) : undefined;
  const parsedBeat = parseHeartbeatDetail(run.heartbeat?.detail);
  const beatStale =
    !(parsedBeat?.waitingOn === "person" || parsedBeat?.waitingOn === "idle") &&
    beatAgeMs !== undefined &&
    beatAgeMs >= HEARTBEAT_STALE_MS;
  const beatLabel =
    beatAgeMs === undefined
      ? undefined
      : beatStale
        ? t("loop.run.heartbeatStale", { length: formatLoopMinutes(beatAgeMs, t) })
        : beatAgeMs < 60_000
          ? t("loop.run.heartbeatJustNow")
          : t("loop.run.heartbeat", { ago: formatLoopMinutes(beatAgeMs, t) });
  const rawDetail = run.heartbeat?.detail?.trim() ?? "";
  const beatDetail =
    parsedBeat !== null
      ? KNOWN_WAITING_ON.has(parsedBeat.waitingOn)
        ? t(`loop.run.waiting.${parsedBeat.waitingOn}`)
        : parsedBeat.waitingOn || undefined
      : rawDetail !== "" && !rawDetail.startsWith("{")
        ? run.heartbeat?.detail || undefined
        : undefined;

  const seen = new Map<string, number>();
  const recentEvents = [...run.events].reverse().map((ev) => {
    const base = `${ev.ts}:${ev.kind}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { key: `${base}#${n}`, ev };
  });

  return (
    <section
      data-slot="loop-detail-section"
      data-kind="loop-run-workflow"
      aria-label={t("loop.run.workflow")}
    >
      <header data-slot="loop-run-head">
        <div data-slot="loop-detail-section-head">
          <h4>{t("loop.run.workflow")}</h4>
          {run.round > 0 ? (
            <span data-slot="loop-column-count">{t("loop.run.round", { count: run.round })}</span>
          ) : null}
          {elapsedLabel !== undefined ? (
            <span data-slot="loop-run-meta">{elapsedLabel}</span>
          ) : null}
        </div>
        {run.state === "active" ? (
          <Button
            data-variant="outline"
            data-kind="loop-run-cancel"
            onClick={() => setConfirmCancel(true)}
          >
            <StopIcon size={12} />
            <span>{t("loop.run.cancel")}</span>
          </Button>
        ) : null}
      </header>
      {hasGraph ? null : (
        <ol data-slot="loop-run-steps" aria-label={t("loop.run.steps")}>
          {steps.map((step) => (
            <li
              key={step.id}
              data-slot="loop-run-step"
              data-state={step.state}
              aria-current={
                step.state === "active" || step.state === "attention" ? "step" : undefined
              }
              title={t(`loop.run.stepState.${step.state}`)}
            >
              <span data-slot="loop-run-step-mark" aria-hidden="true">
                {step.state === "done" ? (
                  <CheckIcon size={10} />
                ) : step.state === "attention" ? (
                  <WarningIcon size={10} />
                ) : step.state === "blocked" ? (
                  <CloseIcon size={8} />
                ) : null}
              </span>
              <span data-slot="loop-run-step-label">{t(step.labelKey)}</span>
              <span data-slot="loop-sr-only"> ({t(`loop.run.stepState.${step.state}`)})</span>
            </li>
          ))}
        </ol>
      )}
      {run.state === "active" && beatLabel !== undefined ? (
        <div data-slot="loop-run-heartbeat" data-stale={beatStale ? "true" : undefined}>
          <span data-slot="loop-run-heartbeat-dot" aria-hidden="true" />
          <span>{beatLabel}</span>
          {beatDetail !== undefined ? (
            <span data-slot="loop-run-heartbeat-detail" title={beatDetail}>
              {beatDetail}
            </span>
          ) : null}
        </div>
      ) : null}
      {run.sessions.length > 0 ? (
        <section data-slot="loop-run-sessions" aria-label={t("loop.run.sessions")}>
          {run.sessions.map((s) => {
            const label = KNOWN_SESSION_KINDS.has(s.kind)
              ? t(`loop.run.session.${s.kind}`)
              : t("loop.run.session.other", { kind: s.kind });
            return (
              <Button
                key={`${s.kind}:${s.id}`}
                data-variant="outline"
                data-kind="loop-run-session"
                onClick={() => {
                  if (store.joinLoopSession(s.id)) {
                    setMissingSession(false);
                    return;
                  }
                  if (onOpenSession !== undefined) {
                    setMissingSession(false);
                    onOpenSession(s.id, `[${identifier}] ${label}`);
                    return;
                  }
                  setMissingSession(true);
                }}
              >
                <MessageIcon size={12} />
                <span>{label}</span>
              </Button>
            );
          })}
        </section>
      ) : null}
      {missingSession ? (
        <p data-slot="loop-problem" role="alert">
          {t("loop.run.sessionMissing")}
        </p>
      ) : null}
      {cancelNotice !== undefined ? (
        <p data-slot="loop-run-status" role="status">
          {cancelNotice}
        </p>
      ) : null}
      {recentEvents.length > 0 ? (
        <div data-slot="loop-run-events">
          <button
            type="button"
            data-slot="loop-run-events-toggle"
            aria-expanded={eventsOpen}
            onClick={() => setEventsOpen((v) => !v)}
          >
            {eventsOpen ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
            <span>{t("loop.run.events", { count: recentEvents.length })}</span>
          </button>
          {eventsOpen ? (
            <ol data-slot="loop-run-events-list">
              {recentEvents.map(({ key, ev }) => (
                <li key={key}>
                  <span data-slot="loop-run-event-time">{formatEventTime(ev.ts)}</span>
                  <span data-slot="loop-run-event-kind">{ev.kind}</span>
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      ) : null}
      {confirmCancel ? (
        <ConfirmDialog
          open
          onOpenChange={setConfirmCancel}
          title={t("loop.run.cancelTitle", { id: identifier })}
          description={t("loop.run.cancelBody")}
          confirmLabel={t("loop.run.cancelConfirm")}
          destructive
          onConfirm={async () => {
            setCancelNotice(undefined);
            const result = await store.cancelLoopRun(projectKey, identifier);
            if (result.kind === "failed") return t(`loop.fail.${result.reason}`);
            setCancelNotice(result.cancelled ? t("loop.run.cancelled") : t("loop.run.notRunning"));
            onChanged();
            return undefined;
          }}
        />
      ) : null}
    </section>
  );
}
