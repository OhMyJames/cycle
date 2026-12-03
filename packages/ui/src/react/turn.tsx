import { Button } from "@ui-sdk/react/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { useId, useMemo, useState } from "react";
import {
  activityCounts,
  activityOf,
  type Conversation,
  isLive,
  isNetworkError,
  isSubagentCall,
  type Resend,
  type Step,
  type StopReason,
  stepOf,
  type ToolItem,
} from "../model/index.ts";
import { sessionKey as keyOf } from "../sessions.ts";
import { startedAt } from "../started.ts";
import { ConfirmDialog } from "./dialogs.tsx";
import { useI18n } from "./i18n.tsx";
import { ErrorCircleIcon, WarningIcon } from "./icons.tsx";
import { useAllInView } from "./in-view.ts";
import { Elapsed, InlineAiStatus } from "./inline-ai-status.tsx";
import { useLoaderClaim } from "./loader-claim.ts";
import { BACKGROUND_KIND, backgroundOf } from "./overview.tsx";
import { useSessionScope } from "./session-scope.tsx";
import { useStartScope } from "./start-scope.ts";
import { MARK_STYLE, StatusDot } from "./status.tsx";
import { useSteady } from "./steady.ts";
import { useAppState, useAppStore } from "./store-context.tsx";
import {
  type OpenState,
  statusWord,
  ToolCard,
  toolDescription,
  toolName,
  toolSummary,
  toolVerb,
  useRevealOpen,
} from "./tool.tsx";

export function Notice({ severity, title }: { severity: string; title: string }) {
  return (
    <div role="status" data-slot="notice" data-severity={severity}>
      {severity === "error" ? <ErrorCircleIcon size={14} /> : null}
      {title}
    </div>
  );
}

export function WorkBlock({ tools, live }: { tools: readonly ToolItem[]; live: boolean }) {
  const [rows, setRows] = useState<Readonly<Record<string, boolean>>>({});
  const [card, setCard] = useState<boolean | undefined>(undefined);
  const rowState = (id: string): OpenState => [
    rows[id] === true,
    (open) => setRows((was) => (was[id] === open ? was : { ...was, [id]: open })),
  ];
  const only = tools[0];
  if (tools.length === 1 && only) return <ToolCard tool={only} openState={rowState(only.id)} />;
  if (card === undefined && tools.some((t) => rows[t.id] === true)) setCard(true);
  return (
    <WorkCard
      tools={tools}
      live={live}
      open={card ?? false}
      setOpen={setCard}
      rowState={rowState}
    />
  );
}

function WorkCard(props: {
  tools: readonly ToolItem[];
  live: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  rowState: (id: string) => OpenState;
}) {
  const { tools, live, open, setOpen, rowState } = props;
  const { t, list, locale } = useI18n();
  const failed = tools.filter((x) => x.status === "failed").length;
  const going = live ? tools.findLast(isLive) : undefined;
  const desc = going ? toolDescription(going) : undefined;
  const goingDetail = going ? (desc ?? `${toolVerb(t, going, true)} ${toolSummary(going)}`) : "";
  const scope = useStartScope();
  useRevealOpen(
    tools.map((x) => x.id),
    setOpen,
  );
  const pieces = list(
    activityCounts(tools).map(({ activity, count }) => t(`work.summary.${activity}`, { count })),
  );
  const summary = pieces.charAt(0).toLocaleUpperCase(locale) + pieces.slice(1);
  const mark = going
    ? "in_progress"
    : failed > 0
      ? "failed"
      : tools.some((x) => isLive(x) || x.status === "cancelled")
        ? "pending"
        : "completed";
  return (
    <Collapsible
      data-kind="work"
      data-status={failed > 0 ? "failed" : mark}
      open={open}
      onOpenChange={setOpen}
    >
      <CollapsibleTrigger>
        <span data-slot="tool-verb">{summary}</span>{" "}
        <span
          data-slot="tool-summary"
          data-prose={desc !== undefined || undefined}
          title={goingDetail || undefined}
        >
          {goingDetail}
        </span>{" "}
        {going && desc !== undefined ? (
          <span data-slot="tool-status">{statusWord(t, going.status ?? "pending")}</span>
        ) : null}{" "}
        {going?.status === "in_progress" && !open ? (
          <Elapsed since={startedAt(`${scope}:tool:${going.id}`)} slot="tool-elapsed" />
        ) : null}{" "}
        {failed > 0 ? (
          <span data-slot="tool-status" data-tone="danger">
            {t("work.failed", { count: failed })}
          </span>
        ) : null}{" "}
        {!going && failed === 0 ? (
          mark === "pending" ? (
            <span data-slot="tool-status">{t("work.unfinished")}</span>
          ) : (
            <span data-slot="visually-hidden">{t("work.done")}</span>
          )
        ) : null}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        {tools.map((tool) => (
          <ToolCard key={tool.id} tool={tool} openState={rowState(tool.id)} />
        ))}
      </CollapsiblePanel>
    </Collapsible>
  );
}

const ENDS: Record<string, string> = {
  cancelled: "turn.end.cancelled",
  max_tokens: "turn.end.maxTokens",
  max_turn_requests: "turn.end.maxTurnRequests",
  refusal: "turn.end.refusal",
};

export function EndBlock({ stop, resend }: { stop: StopReason; resend?: Resend | undefined }) {
  const { t } = useI18n();
  if (stop.stopReason === "error") {
    const message = stop.error?.message;
    return (
      <div data-slot="notice" data-kind="turn-end" data-severity="error" role="alert">
        <ErrorCircleIcon size={14} />
        <span>
          {message ? t("turn.end.errorWith", { message }) : t("turn.end.error")}
          {isNetworkError(message) ? ` ${t("turn.end.networkHint")}` : ""}
        </span>
        {resend ? <TurnAgain resend={resend} /> : null}
      </div>
    );
  }
  const key = ENDS[stop.stopReason];
  return (
    <div data-slot="notice" data-kind="turn-end" data-severity="warning" role="status">
      <WarningIcon size={14} />
      <span>{key ? t(key) : t("turn.end.other", { reason: stop.stopReason })}</span>
    </div>
  );
}

function TurnAgain({ resend }: { resend: Resend }) {
  const { t, list } = useI18n();
  const store = useAppStore();
  const { locationId, sessionId } = useSessionScope();
  const target = locationId && sessionId ? { locationId, sessionId } : undefined;
  const connected = useAppState(
    (s) => locationId !== undefined && s.status[locationId]?.state === "connected",
  );
  const [asking, setAsking] = useState<"retry" | "edit" | undefined>();
  const [sending, setSending] = useState(false);
  const changed = resend.changed.length > 0;
  const names = [...new Set(resend.changed.map((tool) => toolName(t, tool)))];
  const shown =
    names.length > 4
      ? [...names.slice(0, 3), t("turn.resend.more", { count: names.length - 3 })]
      : names;
  const why = !connected ? "turn.retry.offline" : resend.busy ? "turn.retry.busy" : undefined;
  const whyId = useId();
  const retry = async () => {
    if (sending) return;
    setSending(true);
    let sent = false;
    try {
      sent = await store.retry(resend, target);
    } finally {
      if (!sent) setSending(false);
    }
  };
  return (
    <div data-slot="turn-again">
      <div data-slot="row">
        <Button
          type="button"
          data-variant="ghost"
          data-size="sm"
          onClick={() => (changed ? setAsking("edit") : store.resend(resend, target))}
        >
          {t("turn.resend")}
        </Button>
        <Button
          type="button"
          data-variant="outline"
          data-size="sm"
          disabled={why !== undefined || sending}
          aria-describedby={why ? whyId : undefined}
          onClick={() => (changed ? setAsking("retry") : void retry())}
        >
          {t("turn.retry")}
        </Button>
      </div>
      {why ? (
        <span id={whyId} data-slot="turn-again-why">
          {t(why)}
        </span>
      ) : null}
      {changed ? (
        <ConfirmDialog
          open={asking !== undefined}
          onOpenChange={(open) => !open && setAsking(undefined)}
          title={t("turn.resend.changedTitle")}
          description={t(
            asking === "retry" ? "turn.retry.changedBody" : "turn.resend.changedBody",
            { tools: list(shown) },
          )}
          confirmLabel={asking === "retry" ? t("turn.retry") : t("turn.resend.changedConfirm")}
          onConfirm={() => (asking === "retry" ? retry() : store.resend(resend, target))}
        />
      ) : null}
    </div>
  );
}

type LineStep = Step | { kind: "replying" };
const rowAtWork = (s: LineStep): boolean => s.kind === "tool" && s.tool.status === "in_progress";
const stepKeyOf = (s: LineStep): string =>
  rowAtWork(s)
    ? "tool"
    : s.kind === "tool"
      ? `tool:${s.tool.id}`
      : s.kind === "retrying"
        ? `retrying:${s.attempt ?? ""}`
        : s.kind;
const urgent = (k: string): boolean => k === "" || k === "approval";
const SIMPLE_STEPS: Record<string, string> = {
  approval: "step.approval",
  thinking: "step.thinking",
  replying: "step.replying",
  review: "step.review",
};

export function StepLine(props: {
  conversation: Conversation;
  awaitingApproval: boolean;
  sessionKey: string;
}) {
  const { conversation, awaitingApproval, sessionKey } = props;
  const { t } = useI18n();
  const session = useStartScope();
  const going = conversation.status !== "idle";
  const wanted: LineStep | undefined = awaitingApproval
    ? { kind: "approval" }
    : (stepOf(conversation) ?? (going ? { kind: "replying" } : undefined));
  const since = going ? startedAt(`${session}:turn:${conversation.turns}`) : 0;
  const [step] = useSteady(wanted, wanted ? stepKeyOf(wanted) : "", urgent);
  useLoaderClaim("step-line", step !== undefined && !rowAtWork(step), Number.NEGATIVE_INFINITY);
  if (!step) return <BackgroundLine conversation={conversation} sessionKey={sessionKey} />;
  const quiet = rowAtWork(step);
  const simple = SIMPLE_STEPS[step.kind];
  const label = quiet
    ? t("step.working")
    : simple
      ? t(simple)
      : step.kind === "retrying"
        ? step.attempt !== undefined && step.maxRetries !== undefined
          ? t("step.retryingCount", { attempt: step.attempt, max: step.maxRetries })
          : t("step.retrying")
        : step.kind === "tool"
          ? isSubagentCall(step.tool)
            ? t("step.subagent")
            : activityOf(step.tool) === "other"
              ? t("step.other", { name: toolName(t, step.tool) })
              : t(`step.${activityOf(step.tool)}`)
          : t("step.working");
  const kind =
    step.kind === "approval" || step.kind === "thinking" || step.kind === "replying"
      ? step.kind
      : "working";
  return <InlineAiStatus kind={kind} label={label} since={since} quiet={quiet} />;
}

function BackgroundLine({
  conversation,
  sessionKey,
}: {
  conversation: Conversation;
  sessionKey: string;
}) {
  const { t, list } = useI18n();
  const store = useAppStore();
  const live = useAppState((state) => {
    for (const rows of Object.values(state.sessions))
      for (const row of rows) if (keyOf(row) === sessionKey) return row.background ?? 0;
    return 0;
  });
  const running = useMemo(
    () => backgroundOf(conversation).filter((r) => r.state === "running"),
    [conversation],
  );
  const shown = useAllInView(running.map((r) => (r.kind === "agent" ? r.toolCallId : undefined)));
  if (live === 0 || running.length === 0) return null;
  const names = list(running.map((r) => r.title?.trim() || t(BACKGROUND_KIND[r.kind])));
  const open = () => {
    const panel = store.sidePanels.get(sessionKey);
    if (panel.open && panel.active === "overview") return;
    store.sidePanels.show(sessionKey, "overview");
    store.track("background_shown_from_conversation", {});
  };
  return (
    <div data-slot="step" data-step="background">
      <button
        type="button"
        data-slot="step-background"
        title={t("step.backgroundOpen")}
        onClick={open}
      >
        <span data-slot="step-icon">
          <StatusDot tone={MARK_STYLE.background.tone} shape={MARK_STYLE.background.shape} />
        </span>
        <span data-slot="step-label">
          {t("step.background", { count: running.length })}
          {shown ? null : <span data-slot="step-detail"> · {names}</span>}
          <span data-slot="visually-hidden">. {t("step.backgroundOpen")}</span>
        </span>
      </button>
    </div>
  );
}
