import { isComposing } from "@ui-sdk/core";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "@ui-sdk/react/menu";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { agentWord } from "../agent-word.ts";
import type {
  LoopActFailure,
  LoopAction,
  LoopChatFailure,
  LoopEligibilityReasonCode,
  LoopRunDetail,
  LoopSurface,
  LoopTicket,
  LoopTicketAgentFailure,
  LoopTicketDetail,
  LoopTicketEligibility,
  LoopTicketPriority,
  LoopTicketType,
  LoopUpdateTicketInput,
} from "../api.ts";
import type { Translator } from "../i18n.ts";
import { AgentLink } from "./agent-link.tsx";
import { ConfirmDialog, FormDialog } from "./dialogs.tsx";
import { useI18n } from "./i18n.tsx";
import {
  AdvanceCardIcon,
  BugIcon,
  CheckIcon,
  ChevronDownIcon,
  DraftIcon,
  ErrorCircleIcon,
  FlaskIcon,
  MessageIcon,
  PriorityIcon,
  UndoCardIcon,
  WarningIcon,
} from "./icons.tsx";
import { ExecutionGraph } from "./loop-graph.tsx";
import { PHASE_WORD, RunWorkflow } from "./loop-run.tsx";
import { Markdown } from "./markdown.tsx";
import { useNow } from "./now.ts";
import {
  AreaField,
  DrawerShell,
  keyedStrings,
  LoopNoticeBanner,
  SimpleSelect,
  TextField,
} from "./page-primitives.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";

const STAGE_SLOW_MS = 30 * 60_000;
export const PRIORITIES = ["urgent", "high", "medium", "low"] as const;
export const TICKET_TYPES: readonly LoopTicketType[] = ["Feature", "Bug", "Design", "Research"];

const isKnownPriority = (p: string | null | undefined): p is LoopTicketPriority =>
  p !== null && p !== undefined && (PRIORITIES as readonly string[]).includes(p);

const ELIGIBILITY_CODES = new Set<LoopEligibilityReasonCode>([
  "unsupported_type",
  "has_subtasks",
  "blocked_by_issue",
  "missing_description",
  "missing_sections",
  "missing_criteria",
  "too_many_criteria",
  "invalid_verify",
  "conclusion_written",
  "full_flow_docs",
  "unknown",
]);

export const formatEligibility = (
  eligibility: LoopTicketEligibility | undefined,
  t: Translator["t"],
): string | null => {
  if (eligibility === undefined || eligibility.ok) return null;
  const unique = [...new Set(eligibility.codes.filter((c) => ELIGIBILITY_CODES.has(c)))];
  if (unique.length === 0) return eligibility.summary;
  const reasons = unique
    .slice(0, 2)
    .map((c) => t(`loop.eligibility.code.${c}`))
    .join(" · ");
  return unique.length > 2
    ? t("loop.eligibility.more", { reasons, count: unique.length - 2 })
    : reasons;
};

type Acted = Pick<LoopTicket, "identifier" | "title">;
export type Act = (
  ticket: Acted,
  action: LoopAction,
  confirmed?: boolean,
  reason?: string,
  surface?: LoopSurface,
) => Promise<string | undefined>;

export function PriorityBadge({
  priority,
  showLabel = false,
}: {
  priority: string | null;
  showLabel?: boolean | undefined;
}) {
  const { t } = useI18n();
  if (priority === null) return null;
  if (!(PRIORITIES as readonly string[]).includes(priority)) {
    return (
      <span data-slot="loop-priority" data-priority="other" title={priority}>
        {priority}
      </span>
    );
  }
  const level = priority as (typeof PRIORITIES)[number];
  const label = t(`loop.priority.${level}`);
  return showLabel ? (
    <span data-slot="loop-priority" data-priority={level} data-labeled="">
      <PriorityIcon level={level} size={13} />
      <span>{label}</span>
    </span>
  ) : (
    <span
      data-slot="loop-priority"
      data-priority={level}
      role="img"
      aria-label={label}
      title={label}
    >
      <PriorityIcon level={level} size={14} />
    </span>
  );
}

export function TicketTypeSignal({ type }: { type: string | null | undefined }) {
  if (!type) return null;
  const lower = type.toLowerCase();
  const kind =
    lower.includes("bug") || type.includes("缺陷")
      ? "bug"
      : lower.includes("research") || type.includes("调研")
        ? "research"
        : lower.includes("design") || type.includes("设计")
          ? "design"
          : "feature";
  return (
    <span data-slot="loop-ticket-type" data-type={kind} role="img" aria-label={type} title={type}>
      {kind === "bug" ? (
        <BugIcon size={12} />
      ) : kind === "research" ? (
        <FlaskIcon size={12} />
      ) : kind === "design" ? (
        <DraftIcon size={12} />
      ) : (
        <span data-slot="loop-type-dot" aria-hidden="true" />
      )}
    </span>
  );
}

type ConfirmedAction = "approve" | "to_backlog" | "to_todo";

const actionIconOf = (action: LoopAction) =>
  action === "approve" ? (
    <CheckIcon size={12} />
  ) : action === "to_todo" ? (
    <AdvanceCardIcon size={12} />
  ) : (
    <UndoCardIcon size={12} />
  );

export function TicketActions({
  ticket,
  act,
  surface = "card",
  busyAction,
  quick = false,
}: {
  ticket: Acted & { actions: readonly LoopAction[] };
  act: Act;
  quick?: boolean;
  surface?: "card" | "drawer";
  busyAction?: string | undefined;
}) {
  const { t } = useI18n();
  const [asking, setAsking] = useState<ConfirmedAction | null>(null);
  const [returnState, setReturnState] = useState<{ reason: string; problem?: string } | null>(null);
  useEffect(() => {
    void ticket.identifier;
    setAsking(null);
    setReturnState(null);
  }, [ticket.identifier]);
  if (ticket.actions.length === 0 && !asking && !returnState) return null;
  const iconOnly = surface === "card" && !quick;
  return (
    <span data-slot="loop-ticket-actions" data-surface={surface}>
      {ticket.actions.map((action) => {
        const label = t(`loop.act.${action}`);
        return (
          <Button
            key={action}
            data-variant={
              surface === "drawer" ? (action === "approve" ? "solid" : "outline") : "ghost"
            }
            data-kind={`loop-${action}`}
            data-quick={action === "approve" && quick ? "" : undefined}
            data-icon-only={iconOnly ? "" : undefined}
            disabled={busyAction !== undefined}
            data-busy={busyAction === `${ticket.identifier}:${action}` ? "" : undefined}
            title={iconOnly ? label : undefined}
            aria-label={`${label} ${ticket.identifier}`}
            onClick={() =>
              action === "return" ? setReturnState({ reason: "" }) : setAsking(action)
            }
          >
            {iconOnly || (action === "approve" && (surface === "drawer" || quick))
              ? actionIconOf(action)
              : null}
            <span>{label}</span>
          </Button>
        );
      })}
      {asking ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setAsking(null)}
          title={t(`loop.${asking}.title`, { id: ticket.identifier })}
          description={t(`loop.${asking}.body`)}
          detail={ticket.title}
          confirmLabel={t(`loop.act.${asking}`)}
          onConfirm={() => act(ticket, asking, true, undefined, surface)}
        />
      ) : null}
      {returnState ? (
        <FormDialog
          open
          kind="loop-return"
          title={t("loop.return.title", { id: ticket.identifier })}
          description={t("loop.return.body")}
          submitLabel={t("loop.act.return")}
          problem={returnState.problem}
          onSubmit={async () => {
            setReturnState((s) => (s ? { reason: s.reason } : s));
            const failed = await act(ticket, "return", false, returnState.reason, surface);
            if (failed !== undefined) {
              setReturnState((s) => (s ? { ...s, problem: failed } : s));
              return false;
            }
            return true;
          }}
          onClose={() => setReturnState(null)}
        >
          <TextField
            name="reason"
            label={t("loop.return.reason")}
            autoFocus
            value={returnState.reason}
            onChange={(e) => {
              const reason = e.currentTarget.value;
              setReturnState((s) => (s ? { ...s, reason } : s));
            }}
          />
        </FormDialog>
      ) : null}
    </span>
  );
}

export function ColumnAge({ since }: { since: string }) {
  const { t, date } = useI18n();
  const now = useNow();
  const at = Date.parse(since);
  if (Number.isNaN(at)) return null;
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  const label =
    minutes < 1
      ? t("loop.age.lessThanMinute")
      : minutes < 60
        ? t("loop.age.minutes", { count: minutes })
        : minutes < 1440
          ? t("loop.age.hours", { count: Math.floor(minutes / 60) })
          : t("loop.age.days", { count: Math.floor(minutes / 1440) });
  return (
    <time
      data-slot="loop-column-age"
      dateTime={new Date(at).toISOString()}
      title={date(at, { dateStyle: "medium", timeStyle: "short" })}
    >
      {label}
    </time>
  );
}

export function TicketStage({
  phase,
  compact = false,
}: {
  phase: NonNullable<LoopTicket["phase"]>;
  compact?: boolean | undefined;
}) {
  const { t } = useI18n();
  const now = useNow();
  const since = Date.parse(phase.since);
  if (Number.isNaN(since)) return null;
  const ms = Math.max(0, now - since);
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  const length =
    hours > 0
      ? t("loop.stage.hoursMinutes", { hours, minutes: minutes % 60 })
      : t("loop.stage.minutes", { minutes });
  const word = PHASE_WORD[phase.name];
  const full = t("loop.stage.line", { stage: word ? t(`loop.stage.${word}`) : phase.name, length });
  const slow = ms > STAGE_SLOW_MS ? "true" : undefined;
  if (!compact) {
    return (
      <span data-slot="loop-ticket-stage" data-slow={slow}>
        <span data-slot="loop-stage-dot" aria-hidden="true" />
        {full}
      </span>
    );
  }
  const short =
    minutes < 1
      ? t("loop.age.lessThanMinute")
      : hours > 0
        ? minutes % 60 > 0
          ? `${t("loop.age.hours", { count: hours })} ${t("loop.age.minutes", { count: minutes % 60 })}`
          : t("loop.age.hours", { count: hours })
        : t("loop.age.minutes", { count: minutes });
  return (
    <span
      data-slot="loop-ticket-stage"
      data-compact=""
      data-slow={slow}
      role="img"
      aria-label={full}
      title={full}
    >
      <span data-slot="loop-stage-dot" aria-hidden="true" />
      <span>{short}</span>
    </span>
  );
}

export type OpenTicketChat = (identifier: string, locationId: string, sessionId: string) => void;

function TicketChat({
  projectKey,
  ticket,
  onStarted,
  onOpenTicketChat,
}: {
  projectKey: string;
  ticket: LoopTicketDetail;
  onStarted: () => void;
  onOpenTicketChat?: OpenTicketChat | undefined;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const localAgents = (useAppState((s) => s.agents.local) ?? []).filter((a) => a.available);
  const [chosenAgent, setChosenAgent] = useState("auto");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<LoopChatFailure | undefined>();
  const [orphan, setOrphan] = useState<{ locationId: string; sessionId: string } | undefined>();
  if (ticket.chat !== "new") return null;
  const openSession = (locationId: string, sessionId: string) => {
    if (onOpenTicketChat !== undefined) {
      onOpenTicketChat(ticket.identifier, locationId, sessionId);
      return;
    }
    onStarted();
    void store.selectSession(locationId, sessionId);
  };
  const selectedAgent =
    chosenAgent !== "auto" && localAgents.some((a) => a.id === chosenAgent) ? chosenAgent : "auto";
  const selectedLabel =
    selectedAgent === "auto"
      ? t("loop.chat.agentAuto")
      : (localAgents.find((a) => a.id === selectedAgent)?.name ?? selectedAgent);
  const start = async () => {
    setBusy(true);
    setFailure(undefined);
    setOrphan(undefined);
    const result = await store.chatAboutLoopTicket(
      projectKey,
      ticket.identifier,
      selectedAgent === "auto" ? undefined : selectedAgent,
    );
    setBusy(false);
    if (result.kind === "failed") {
      setFailure(result.reason);
      if (result.sessionId !== undefined && result.locationId !== undefined)
        setOrphan({ locationId: result.locationId, sessionId: result.sessionId });
      return;
    }
    openSession(result.locationId, result.sessionId);
  };
  return (
    <span data-slot="loop-chat">
      <Button
        data-variant="outline"
        data-kind="loop-chat"
        disabled={busy}
        aria-label={`${t("loop.chat.start")} ${ticket.identifier}`}
        onClick={() => void start()}
      >
        <MessageIcon size={14} />
        <span>{t("loop.chat.start")}</span>
      </Button>
      {localAgents.length >= 2 ? (
        <Menu>
          <MenuTrigger
            data-variant="outline"
            data-kind="loop-chat-agent"
            aria-label={`${t("loop.chat.agent")}: ${selectedLabel}`}
            disabled={busy}
          >
            <span>{selectedLabel}</span>
            <ChevronDownIcon size={12} />
          </MenuTrigger>
          <MenuContent>
            <MenuRadioGroup value={selectedAgent} onValueChange={setChosenAgent}>
              <MenuRadioItem value="auto" closeOnSelect>
                {t("loop.chat.agentAuto")}
              </MenuRadioItem>
              {localAgents.map((a) => (
                <MenuRadioItem key={a.id} value={a.id} closeOnSelect>
                  {a.name}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuContent>
        </Menu>
      ) : null}
      {failure !== undefined ? (
        <p data-slot="loop-problem" data-kind="loop-chat-failure" role="alert">
          {t(`loop.chat.fail.${failure}`)}
        </p>
      ) : null}
      {orphan !== undefined ? (
        <Button
          data-variant="outline"
          data-kind="loop-chat-open"
          onClick={() => openSession(orphan.locationId, orphan.sessionId)}
        >
          {t("loop.chat.openMade")}
        </Button>
      ) : null}
    </span>
  );
}

function JoinSession({
  identifier,
  session,
}: {
  identifier: string;
  session?: { kind: string; id: string } | null | undefined;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [missing, setMissing] = useState(false);
  return (
    <span data-slot="loop-join">
      <Button
        data-variant="solid"
        data-kind="loop-join"
        onClick={() =>
          setMissing(
            !(
              (session != null && store.joinLoopSession(session.id)) ||
              store.joinLoopDevSession(identifier)
            ),
          )
        }
      >
        {t("loop.join")}
      </Button>
      {missing ? (
        <span role="alert" data-slot="loop-problem">
          {t("loop.join.missing")}
        </span>
      ) : null}
    </span>
  );
}

function DetailSection({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <section data-slot="loop-detail-section">
      {count !== undefined ? (
        <header data-slot="loop-detail-section-head">
          <h4>{title}</h4>
          {count > 0 ? <span data-slot="loop-column-count">{count}</span> : null}
        </header>
      ) : (
        <h4>{title}</h4>
      )}
      {children}
    </section>
  );
}

export function CreateTicketDialog({
  projectKey,
  open,
  onClose,
}: {
  projectKey: string;
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const typeId = useId();
  const priorityId = useId();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [type, setType] = useState<LoopTicketType>("Feature");
  const [priority, setPriority] = useState<LoopTicketPriority | "">("");
  const [problem, setProblem] = useState<string | undefined>();
  const idempotencyKeyRef = useRef(crypto.randomUUID());

  useEffect(() => {
    if (!open) {
      setTitle("");
      setBody("");
      setType("Feature");
      setPriority("");
      setProblem(undefined);
      idempotencyKeyRef.current = crypto.randomUUID();
    }
  }, [open]);

  const typeItems = useMemo(
    () => TICKET_TYPES.map((kind) => ({ value: kind, label: t(`loop.type.${kind}`) })),
    [t],
  );
  const priorityItems = useMemo(
    () => [
      { value: "", label: t("loop.field.priorityNone") },
      ...PRIORITIES.map((p) => ({ value: p, label: t(`loop.priority.${p}`) })),
    ],
    [t],
  );

  return (
    <FormDialog
      open={open}
      kind="loop-create-ticket"
      title={t("loop.create.title")}
      description={t("loop.create.body")}
      ready={title.trim() !== ""}
      submitLabel={t("loop.create.submit")}
      problem={problem}
      onSubmit={async () => {
        setProblem(undefined);
        const res = await store.createLoopTicket(projectKey, {
          title: title.trim(),
          body,
          type,
          ...(priority !== "" ? { priority } : {}),
          idempotencyKey: idempotencyKeyRef.current,
        });
        if (res.kind === "failed") {
          setProblem(t(`loop.fail.${res.reason}`));
          return false;
        }
        return true;
      }}
      onClose={onClose}
    >
      <TextField
        name="title"
        label={t("loop.field.title")}
        autoFocus
        maxLength={300}
        value={title}
        onChange={(e) => setTitle(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && isComposing(e)) e.preventDefault();
        }}
      />
      <div data-slot="loop-ticket-form-row">
        <Field name="type">
          <FieldLabel id={typeId}>{t("loop.field.type")}</FieldLabel>
          <SimpleSelect
            items={typeItems}
            value={type}
            ariaLabelledBy={typeId}
            onChange={(next) => setType(next as LoopTicketType)}
          />
        </Field>
        <Field name="priority">
          <FieldLabel id={priorityId}>{t("loop.field.priority")}</FieldLabel>
          <SimpleSelect
            items={priorityItems}
            value={priority}
            ariaLabelledBy={priorityId}
            onChange={(next) => setPriority(next as LoopTicketPriority | "")}
          />
        </Field>
      </div>
      <AreaField
        name="body"
        label={t("loop.field.body")}
        kind="loop-ticket-body"
        rows={6}
        value={body}
        onChange={(e) => setBody(e.currentTarget.value)}
      />
    </FormDialog>
  );
}

type EditDraft = {
  title: string;
  body: string;
  priority: LoopTicketPriority | null;
  priorityTouched: boolean;
  expectedUpdatedAt: string | null;
  adoptFreshBase: boolean;
  saving: boolean;
  problem: string | undefined;
};

export function TicketDrawer({
  projectKey,
  identifier,
  summary,
  isParent = false,
  closing = false,
  onExited,
  act,
  busyAction,
  onClose,
  onChatStarted,
  onOpenTicketChat,
  problem,
  version,
}: {
  projectKey: string;
  identifier: string;
  summary?: LoopTicket | undefined;
  isParent?: boolean | undefined;
  closing?: boolean;
  onExited?: () => void;
  act: Act;
  busyAction?: string | undefined;
  onClose: () => void;
  onChatStarted: () => void;
  onOpenTicketChat?: OpenTicketChat | undefined;
  problem: ReactNode;
  version: number;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const editPriorityId = useId();
  const agentLabelId = useId();
  const board = useAppState((s) => s.loop.boards[projectKey]);
  const [ticket, setTicket] = useState<LoopTicketDetail | "loading" | "failed">("loading");
  const [run, setRun] = useState<LoopRunDetail | undefined>();
  const [retryCount, setRetryCount] = useState(0);
  const [editing, setEditing] = useState<EditDraft | null>(null);
  const [agentSaving, setAgentSaving] = useState(false);
  const [agentProblem, setAgentProblem] = useState<string | undefined>();

  const waitingTitles = useAppState((s) =>
    Object.values(s.sessions)
      .flat()
      .filter((x) => x.state === "requires_action")
      .map((x) => x.title?.trim() ?? "")
      .join("\n"),
  );
  const waitingOn = (id: string) => waitingTitles.split("\n").includes(`[${id}] Dev`);

  const runKey = useAppState((s) =>
    s.loop.runs === undefined
      ? "unknown"
      : s.loop.runs.kind === "ok" && (s.loop.runs.running[projectKey] ?? []).includes(identifier)
        ? "running"
        : "idle",
  );
  const activity = useAppState((s) => s.loop.activity[projectKey] ?? 0);

  useEffect(() => {
    void version;
    void retryCount;
    if (closing || runKey === "unknown") return;
    let live = true;
    void store.loadLoopTicket(projectKey, identifier).then((answer) => {
      if (!live) return;
      setTicket((had) =>
        answer.kind === "ok" ? answer.ticket : typeof had === "object" ? had : "failed",
      );
      setEditing((s) => {
        if (!s?.adoptFreshBase) return s;
        return answer.kind === "ok"
          ? { ...s, expectedUpdatedAt: answer.ticket.updatedAt ?? null, adoptFreshBase: false }
          : { ...s, adoptFreshBase: false };
      });
    });
    void store.loadLoopRun(projectKey, identifier).then((answer) => {
      if (!live) return;
      if (answer.kind === "ok") setRun(answer.run);
      else if (answer.kind === "none") setRun(undefined);
    });
    return () => {
      live = false;
    };
  }, [store, projectKey, identifier, version, retryCount, runKey, closing]);

  useEffect(() => {
    if (closing || activity === 0 || runKey === "unknown") return;
    let live = true;
    void store.loadLoopRun(projectKey, identifier).then((answer) => {
      if (!live) return;
      if (answer.kind === "ok") setRun(answer.run);
      else if (answer.kind === "none") setRun(undefined);
    });
    return () => {
      live = false;
    };
  }, [store, projectKey, identifier, activity, closing, runKey]);

  const loaded = typeof ticket === "object" ? ticket : undefined;
  const existingFromSessions = useAppState((s) => {
    for (const list of Object.values(s.sessions)) {
      const hit = list.find(
        (x) =>
          !x.archived &&
          x.origin?.kind === "ticket_chat" &&
          x.origin.project === projectKey &&
          x.origin.ticket === identifier,
      );
      if (hit !== undefined) return { locationId: hit.locationId, sessionId: hit.sessionId };
    }
    return undefined;
  });
  const existingChat = loaded?.chatSession ?? existingFromSessions;
  const existingChatAgent = useAppState((s) =>
    existingChat === undefined
      ? undefined
      : s.sessions[existingChat.locationId]?.find((x) => x.sessionId === existingChat.sessionId)
          ?.agent,
  );
  const headTicket = loaded ?? summary;
  const isBacklog = useMemo(() => {
    if (loaded === undefined) return false;
    if (typeof board === "object" && board.kind === "ok") {
      const col = board.columns.find((c) => c.name === loaded.column);
      if (col !== undefined) return col.stateType === "backlog";
    }
    return (loaded.column ?? "").toLowerCase() === "backlog";
  }, [board, loaded]);
  const canEditAgent = useMemo(() => {
    if (loaded === undefined) return false;
    if (typeof board === "object" && board.kind === "ok") {
      const col = board.columns.find((c) => c.name === loaded.column);
      if (col !== undefined) return col.stateType === "backlog" || col.stateType === "unstarted";
    }
    const lower = (loaded.column ?? "").toLowerCase();
    return lower === "backlog" || lower === "todo";
  }, [board, loaded]);
  const currentAgent = loaded?.agent ?? null;
  const availableAgents = loaded?.availableAgents;
  const agentItems = useMemo(() => {
    const list = availableAgents ?? [];
    const items: { value: string; label: string }[] = [
      { value: "", label: t("loop.agent.projectDefault") },
      ...list.map((a) => ({ value: a.id, label: a.name })),
    ];
    if (currentAgent !== null && !list.some((a) => a.id === currentAgent)) {
      items.push({ value: currentAgent, label: currentAgent });
    }
    return items;
  }, [availableAgents, currentAgent, t]);
  const currentAgentLabel =
    currentAgent === null
      ? t("loop.agent.projectDefault")
      : ((availableAgents ?? []).find((a) => a.id === currentAgent)?.name ?? currentAgent);
  const agentErrorText = (reason: LoopTicketAgentFailure, message?: string): string => {
    if (message !== undefined && message.trim() !== "") return message;
    if (reason === "not_allowed" || reason === "agent_unavailable" || reason === "unsupported")
      return t(`loop.agent.fail.${reason}`);
    return t(`loop.fail.${reason}`);
  };
  const changeAgent = async (next: string) => {
    if (loaded === undefined || !canEditAgent || agentSaving) return;
    const nextAgent = next === "" ? null : next;
    if (nextAgent === currentAgent) return;
    setAgentSaving(true);
    setAgentProblem(undefined);
    const res = await store.setLoopTicketAgent(projectKey, loaded.identifier, nextAgent);
    setAgentSaving(false);
    if (res.kind === "failed") {
      setAgentProblem(agentErrorText(res.reason, res.message));
      return;
    }
    setTicket((prev) => (typeof prev === "object" ? { ...prev, agent: res.agent } : prev));
  };
  const priorityItems = useMemo(
    () => [
      { value: "", label: t("loop.field.priorityNone") },
      ...PRIORITIES.map((p) => ({ value: p, label: t(`loop.priority.${p}`) })),
    ],
    [t],
  );

  const startEdit = () => {
    if (loaded === undefined || !isBacklog) return;
    setEditing({
      title: loaded.title,
      body: loaded.body,
      priority: isKnownPriority(loaded.priority) ? loaded.priority : null,
      priorityTouched: false,
      expectedUpdatedAt: loaded.updatedAt ?? null,
      adoptFreshBase: false,
      saving: false,
      problem: undefined,
    });
  };

  const editHasChanges =
    loaded !== undefined &&
    editing !== null &&
    (editing.title.trim() !== loaded.title ||
      editing.body !== loaded.body ||
      (editing.priorityTouched && editing.priority !== loaded.priority));

  const saveEdit = async () => {
    if (loaded === undefined || editing === null || editing.saving || editing.adoptFreshBase)
      return;
    const trimmed = editing.title.trim();
    if (trimmed === "") return;
    const titleChanged = trimmed !== loaded.title;
    const bodyChanged = editing.body !== loaded.body;
    const priorityChanged = editing.priorityTouched && editing.priority !== loaded.priority;
    if (!titleChanged && !bodyChanged && !priorityChanged) {
      setEditing(null);
      return;
    }
    setEditing((s) => (s ? { ...s, saving: true, problem: undefined } : s));
    const input: LoopUpdateTicketInput = {
      ...(titleChanged ? { title: trimmed } : {}),
      ...(bodyChanged ? { body: editing.body } : {}),
      ...(priorityChanged ? { priority: editing.priority } : {}),
      expectedUpdatedAt: editing.expectedUpdatedAt,
    };
    const res = await store.updateLoopTicket(projectKey, loaded.identifier, input);
    if (res.kind === "failed") {
      const shouldReload =
        res.reason === "conflict" || res.reason === "not_found" || res.reason === "not_allowed";
      setEditing((s) =>
        s
          ? {
              ...s,
              saving: false,
              problem: t(`loop.fail.${res.reason}`),
              adoptFreshBase: res.reason === "conflict",
            }
          : s,
      );
      if (shouldReload) {
        setRetryCount((n) => n + 1);
        if (res.reason !== "conflict") void store.loadLoopBoard(projectKey);
      }
      return;
    }
    setTicket((prev) =>
      typeof prev === "object"
        ? {
            ...prev,
            ...(titleChanged ? { title: trimmed } : {}),
            ...(bodyChanged ? { body: editing.body } : {}),
            ...(priorityChanged ? { priority: editing.priority } : {}),
            ...(res.updatedAt !== undefined ? { updatedAt: res.updatedAt } : {}),
          }
        : prev,
    );
    setEditing(null);
    setRetryCount((n) => n + 1);
  };
  const effectivePhase =
    run !== undefined
      ? run.state === "active"
        ? { name: run.phase, since: run.updatedAt }
        : undefined
      : (loaded?.phase ?? summary?.phase);
  const effectiveGraph = run?.graph ?? loaded?.graph;
  const eligibilityText =
    !isParent &&
    summary?.type?.toLowerCase() !== "epic" &&
    summary?.eligibility?.ok === false &&
    !summary.eligibility.codes.includes("has_subtasks")
      ? formatEligibility(summary.eligibility, t)
      : null;

  return (
    <DrawerShell
      kind="loop-ticket-drawer"
      ariaLabel={identifier}
      closing={closing}
      onClose={onClose}
      onExited={onExited}
      closeLabel={t("loop.detail.close")}
      meta={
        <>
          <span data-slot="loop-ticket-id">{identifier}</span>
          {headTicket !== undefined ? (
            <span data-slot="loop-drawer-column">{headTicket.column}</span>
          ) : null}
          {headTicket ? <PriorityBadge priority={headTicket.priority} showLabel /> : null}
          {headTicket?.pending !== undefined ? (
            <span data-slot="loop-pending-badge">
              <span data-slot="loop-pending-dot" aria-hidden="true" />
              {t("loop.pending")}
            </span>
          ) : null}
        </>
      }
    >
      {problem}
      {ticket === "loading" ? (
        <StateBlock size="inline" tone="loading" title={t("loop.detail.loading")} />
      ) : ticket === "failed" ? (
        <StateBlock
          size="inline"
          tone="error"
          title={t("loop.detail.failed")}
          action={{
            label: t("loop.reload"),
            onAction: () => {
              setTicket("loading");
              setRetryCount((n) => n + 1);
            },
          }}
        />
      ) : editing !== null ? (
        <form
          data-slot="loop-detail-edit"
          onSubmit={(e) => {
            e.preventDefault();
            void saveEdit();
          }}
        >
          <TextField
            name="title"
            label={t("loop.field.title")}
            autoFocus
            maxLength={300}
            disabled={editing.saving}
            value={editing.title}
            onChange={(e) => {
              const title = e.currentTarget.value;
              setEditing((s) => (s ? { ...s, title } : s));
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && isComposing(e)) e.preventDefault();
            }}
          />
          <Field name="priority">
            <FieldLabel id={editPriorityId}>{t("loop.field.priority")}</FieldLabel>
            <SimpleSelect
              items={priorityItems}
              value={editing.priority ?? ""}
              ariaLabelledBy={editPriorityId}
              disabled={editing.saving}
              onChange={(next) =>
                setEditing((s) =>
                  s
                    ? {
                        ...s,
                        priority: next === "" ? null : (next as LoopTicketPriority),
                        priorityTouched: true,
                      }
                    : s,
                )
              }
            />
          </Field>
          <AreaField
            name="body"
            label={t("loop.field.body")}
            kind="loop-ticket-body"
            rows={10}
            disabled={editing.saving}
            value={editing.body}
            onChange={(e) => {
              const body = e.currentTarget.value;
              setEditing((s) => (s ? { ...s, body } : s));
            }}
          />
          {editing.problem !== undefined ? (
            <p data-slot="loop-problem" data-kind="loop-edit-problem" role="alert">
              {editing.problem}
            </p>
          ) : null}
          <div data-slot="loop-detail-edit-actions">
            <Button
              type="button"
              data-variant="outline"
              disabled={editing.saving}
              onClick={() => setEditing(null)}
            >
              {t("dialog.cancel")}
            </Button>
            <Button
              type="submit"
              data-variant="solid"
              disabled={
                editing.title.trim() === "" ||
                !editHasChanges ||
                editing.saving ||
                editing.adoptFreshBase
              }
            >
              {t("loop.edit.save")}
            </Button>
          </div>
        </form>
      ) : (
        <>
          <h3 data-slot="loop-detail-title">{ticket.title}</h3>
          {effectivePhase ? (
            <div data-slot="loop-detail-stage">
              <TicketStage phase={effectivePhase} />
            </div>
          ) : null}

          {isBacklog ||
          ticket.actions.length > 0 ||
          ticket.chat === "new" ||
          existingChat !== undefined ||
          ticket.attention !== undefined ||
          waitingOn(ticket.identifier) ? (
            <div data-slot="loop-detail-actions">
              {isBacklog ? (
                <Button
                  data-variant="outline"
                  data-kind="loop-edit"
                  aria-label={`${t("loop.edit.open")} ${ticket.identifier}`}
                  onClick={startEdit}
                >
                  <DraftIcon size={14} />
                  <span>{t("loop.edit.open")}</span>
                </Button>
              ) : null}
              <TicketActions ticket={ticket} act={act} surface="drawer" busyAction={busyAction} />
              {ticket.attention !== undefined || waitingOn(ticket.identifier) ? (
                <JoinSession
                  identifier={ticket.identifier}
                  session={
                    ticket.attention?.kind === "blocked" ? ticket.attention.session : undefined
                  }
                />
              ) : null}
              {ticket.chat === "new" ? (
                <TicketChat
                  projectKey={projectKey}
                  ticket={ticket}
                  onStarted={onChatStarted}
                  onOpenTicketChat={onOpenTicketChat}
                />
              ) : existingChat !== undefined ? (
                <Button
                  data-variant="outline"
                  data-kind="loop-chat-existing"
                  aria-label={`${t("loop.chat.openExisting")} ${ticket.identifier}`}
                  onClick={() => {
                    store.track("loop_ticket_chat", {
                      result: "started",
                      mode: "resumed",
                      agent: agentWord(existingChatAgent ?? ""),
                      picked: false,
                      surface: "drawer",
                    });
                    if (onOpenTicketChat !== undefined) {
                      onOpenTicketChat(
                        ticket.identifier,
                        existingChat.locationId,
                        existingChat.sessionId,
                      );
                    } else {
                      onChatStarted();
                      void store.selectSession(existingChat.locationId, existingChat.sessionId);
                    }
                  }}
                >
                  <MessageIcon size={14} />
                  <span>{t("loop.chat.openExisting")}</span>
                </Button>
              ) : null}
            </div>
          ) : null}

          {ticket.chat === "watch" ? (
            <p data-slot="loop-chat-note" data-kind="loop-watch">
              {t("loop.chat.watch")}
            </p>
          ) : null}

          <div data-slot="loop-detail-agent">
            <div data-slot="loop-detail-agent-row">
              <span data-slot="loop-detail-agent-label" id={agentLabelId}>
                {t("loop.field.agent")}
              </span>
              {canEditAgent ? (
                <SimpleSelect
                  items={agentItems}
                  value={currentAgent ?? ""}
                  ariaLabelledBy={agentLabelId}
                  disabled={agentSaving}
                  onChange={(next) => void changeAgent(next)}
                />
              ) : (
                <span data-slot="loop-detail-agent-value">{currentAgentLabel}</span>
              )}
            </div>
            {agentProblem !== undefined ? (
              <p data-slot="loop-problem" data-kind="loop-agent-problem" role="alert">
                {agentProblem}
              </p>
            ) : null}
          </div>

          {ticket.attention !== undefined ? (
            <section data-slot="loop-attention-card" data-attention={ticket.attention.kind}>
              <header data-slot="loop-attention-head">
                {ticket.attention.kind === "blocked" ? (
                  <ErrorCircleIcon size={16} />
                ) : (
                  <WarningIcon size={16} />
                )}
                <h4>{t(`loop.attention.${ticket.attention.kind}`)}</h4>
              </header>
              {ticket.attention.text !== "" ? (
                <div data-slot="loop-detail-markdown">
                  <Markdown text={ticket.attention.text} />
                </div>
              ) : null}
              {ticket.attention.kind === "review" && ticket.attention.prUrl ? (
                <div data-slot="loop-attention-link">
                  <AgentLink href={ticket.attention.prUrl}>{ticket.attention.prUrl}</AgentLink>
                </div>
              ) : null}
            </section>
          ) : null}

          {summary?.pending?.reason ? (
            <section data-slot="loop-pending-callout">
              <h4>{t("loop.pending.note")}</h4>
              <p>{summary.pending.reason}</p>
            </section>
          ) : null}

          {eligibilityText !== null ? (
            <section data-slot="loop-detail-eligibility">
              <h4>{t("loop.eligibility.notReady")}</h4>
              <p>{eligibilityText}</p>
            </section>
          ) : null}

          {run !== undefined ? (
            <RunWorkflow
              projectKey={projectKey}
              identifier={ticket.identifier}
              run={run}
              awaitingReview={ticket.attention?.kind === "review"}
              hasGraph={effectiveGraph !== undefined}
              onChanged={() => setRetryCount((n) => n + 1)}
            />
          ) : null}

          {effectiveGraph !== undefined ? (
            <ExecutionGraph
              projectKey={projectKey}
              identifier={ticket.identifier}
              graph={effectiveGraph}
              onChanged={() => setRetryCount((n) => n + 1)}
              onJoin={onChatStarted}
            />
          ) : null}

          <DetailSection title={t("loop.detail.body")}>
            {ticket.body.trim() === "" ? (
              <p data-slot="loop-detail-empty">{t("loop.detail.none")}</p>
            ) : (
              <div data-slot="loop-detail-markdown">
                <Markdown text={ticket.body} />
              </div>
            )}
          </DetailSection>

          <DetailSection title={t("loop.detail.acceptance")} count={ticket.acceptance.length}>
            {ticket.acceptance.length === 0 ? (
              <p data-slot="loop-detail-empty">{t("loop.detail.none")}</p>
            ) : (
              <ol data-slot="loop-acceptance-list">
                {keyedStrings(ticket.acceptance).map(({ key, item }) => (
                  <li key={key}>{item}</li>
                ))}
              </ol>
            )}
          </DetailSection>

          <DetailSection title={t("loop.detail.links")} count={ticket.links.length}>
            {ticket.links.length === 0 ? (
              <p data-slot="loop-detail-empty">{t("loop.detail.none")}</p>
            ) : (
              <ul data-slot="loop-links-list">
                {ticket.links.map((href) => (
                  <li key={href}>
                    <AgentLink href={href}>{href}</AgentLink>
                  </li>
                ))}
              </ul>
            )}
          </DetailSection>
        </>
      )}
    </DrawerShell>
  );
}

export function useTicketDrawer(
  projectKey: string,
  openIdentifier: string | undefined,
  onOpen: (identifier: string) => void,
  onBack: () => void,
  onChatStarted: () => void,
  onOpenTicketChat?: OpenTicketChat | undefined,
) {
  const { t } = useI18n();
  const store = useAppStore();
  const board = useAppState((s) => s.loop.boards[projectKey]);
  const [problem, setProblem] = useState<LoopActFailure | undefined>();
  const [busyAction, setBusyAction] = useState<string | undefined>();
  const [version, setVersion] = useState(0);
  const lastOpened = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (openIdentifier !== undefined) {
      lastOpened.current = openIdentifier;
      return;
    }
    const id = lastOpened.current;
    if (id === undefined) return;
    lastOpened.current = undefined;
    const esc = CSS.escape(id);
    document
      .querySelector<HTMLElement>(
        `[data-slot="loop-ticket"][data-id="${esc}"] > [data-slot="loop-ticket-title"], [data-slot="loop-lane"][data-key="${esc}"] > [data-slot="loop-group-title"], [data-slot="loop-notice"][data-id="${esc}"] > [data-slot="loop-notice-open"]`,
      )
      ?.focus({ preventScroll: true });
  }, [openIdentifier]);

  const request = useAppState((s) => s.loop.request);
  useEffect(() => {
    if (request === undefined || request.projectKey !== projectKey) return;
    if (request.identifier !== undefined) onOpen(request.identifier);
    store.takeLoopRequest(request.n);
  }, [request, projectKey, store, onOpen]);

  const act: Act = async (ticket, action, confirmed, reason, surface) => {
    setProblem(undefined);
    setBusyAction(`${ticket.identifier}:${action}`);
    try {
      const result = await store.actOnLoopTicket(
        projectKey,
        ticket.identifier,
        action,
        confirmed,
        reason,
        surface,
      );
      if (result.kind === "ok") {
        setVersion((v) => v + 1);
        return undefined;
      }
      if (action !== "approve" && action !== "return") setProblem(result.reason);
      return t(`loop.fail.${result.reason}`);
    } finally {
      setBusyAction(undefined);
    }
  };

  const { openSummary, openIsParent } = useMemo(() => {
    if (openIdentifier === undefined || typeof board !== "object" || board.kind !== "ok")
      return { openSummary: undefined, openIsParent: false };
    let hit: LoopTicket | undefined;
    let isParent = false;
    for (const c of board.columns) {
      for (const tk of c.tickets) {
        if (tk.identifier === openIdentifier) hit ??= tk;
        if (tk.parent?.identifier === openIdentifier) isParent = true;
      }
    }
    return { openSummary: hit, openIsParent: isParent };
  }, [board, openIdentifier]);

  const [held, setHeld] = useState<{
    projectKey: string;
    identifier: string;
    summary: LoopTicket | undefined;
    isParent: boolean;
  }>();
  const sameProjectHeld = held?.projectKey === projectKey ? held : undefined;
  if (
    openIdentifier !== undefined &&
    (sameProjectHeld?.identifier !== openIdentifier ||
      sameProjectHeld.summary !== openSummary ||
      sameProjectHeld.isParent !== openIsParent)
  ) {
    setHeld({
      projectKey,
      identifier: openIdentifier,
      summary: openSummary,
      isParent: openIsParent,
    });
  } else if (openIdentifier === undefined && held !== undefined && held.projectKey !== projectKey) {
    setHeld(undefined);
  }
  const drawerId = openIdentifier ?? sameProjectHeld?.identifier;

  const alert =
    problem !== undefined ? (
      <LoopNoticeBanner tone="error" onDismiss={() => setProblem(undefined)}>
        {t(`loop.fail.${problem}`)}
      </LoopNoticeBanner>
    ) : null;

  const drawer =
    drawerId !== undefined ? (
      <TicketDrawer
        key={drawerId}
        projectKey={projectKey}
        identifier={drawerId}
        summary={openIdentifier !== undefined ? openSummary : sameProjectHeld?.summary}
        isParent={
          openIdentifier !== undefined ? openIsParent : (sameProjectHeld?.isParent ?? false)
        }
        closing={openIdentifier === undefined}
        onExited={() => setHeld(undefined)}
        act={act}
        busyAction={busyAction}
        onChatStarted={onChatStarted}
        onOpenTicketChat={onOpenTicketChat}
        onClose={() => {
          setProblem(undefined);
          onBack();
        }}
        problem={alert}
        version={version}
      />
    ) : null;

  return { drawer, act, busyAction, alert, clearProblem: () => setProblem(undefined) };
}
