import { isComposing } from "@ui-sdk/core";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { agentWord } from "../agent-word.ts";
import type {
  LoopActFailure,
  LoopAction,
  LoopApproveReadinessReason,
  LoopChatFailure,
  LoopEligibilityReasonCode,
  LoopGraphNodeRole,
  LoopRunDetail,
  LoopStepSpec,
  LoopSurface,
  LoopTicket,
  LoopTicketAgentFailure,
  LoopTicketDetail,
  LoopTicketDocumentPin,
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
  ChevronUpIcon,
  DraftIcon,
  ErrorCircleIcon,
  FlaskIcon,
  MessageIcon,
  PlusIcon,
  PriorityIcon,
  TrashIcon,
  UndoCardIcon,
  WarningIcon,
} from "./icons.tsx";
import { ExecutionGraph } from "./loop-graph.tsx";
import { PHASE_WORD, RunWorkflow } from "./loop-run.tsx";
import { TicketDocumentsSection } from "./loop-ticket-docs.tsx";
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
import { PathLabel } from "./panel-parts.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";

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

export const hasDocUpdatedAfterPin = (
  ticket: Pick<LoopTicket, "docUpdatedAfterPin" | "documents"> & {
    documentPins?: readonly LoopTicketDocumentPin[] | undefined;
  },
): boolean =>
  ticket.docUpdatedAfterPin === true ||
  (ticket.documents?.some((d) => d.updatedAfterPin === true) ?? false) ||
  (ticket.documentPins?.some((p) => p.updatedAfterPin === true) ?? false);

type Acted = Pick<LoopTicket, "identifier" | "title">;
type ActionableTicket = Acted &
  Partial<Pick<LoopTicket, "priority" | "documents" | "criteriaCount" | "readiness">> & {
    acceptance?: readonly string[];
    actions: readonly LoopAction[];
  };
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

const scheduleMissingOf = (
  ticket: ActionableTicket,
  criteriaCount: number | undefined,
): readonly LoopApproveReadinessReason[] => {
  if (ticket.readiness !== undefined) return ticket.readiness.missing;
  const missing: LoopApproveReadinessReason[] = [];
  if (ticket.priority === null) missing.push("missing_priority");
  if (criteriaCount === 0) missing.push("missing_criteria");
  return missing;
};

function ScheduleConfirmSummary({
  ticket,
  criteriaCount,
  missing,
}: {
  ticket: ActionableTicket;
  criteriaCount: number | undefined;
  missing: readonly LoopApproveReadinessReason[];
}) {
  const { t } = useI18n();
  const docs = ticket.documents ?? [];
  const missingPriority = missing.includes("missing_priority");
  const missingCriteria = missing.includes("missing_criteria");
  const missingText =
    missingPriority && missingCriteria
      ? t("loop.schedule.missing.both")
      : missingPriority
        ? t("loop.schedule.missing.priority")
        : missingCriteria
          ? t("loop.schedule.missing.criteria")
          : undefined;
  return (
    <div data-slot="loop-schedule-summary">
      <div data-slot="loop-schedule-row">
        <span data-slot="loop-schedule-label">{t("loop.schedule.priority")}</span>
        <span
          data-slot="loop-schedule-value"
          data-missing={ticket.priority === null ? "" : undefined}
        >
          {ticket.priority != null ? (
            <PriorityBadge priority={ticket.priority} showLabel />
          ) : (
            t("loop.schedule.priorityMissing")
          )}
        </span>
      </div>
      {criteriaCount !== undefined ? (
        <div data-slot="loop-schedule-row">
          <span data-slot="loop-schedule-label">{t("loop.schedule.criteria")}</span>
          <span data-slot="loop-schedule-value" data-missing={criteriaCount === 0 ? "" : undefined}>
            {criteriaCount === 0
              ? t("loop.schedule.criteriaMissing")
              : criteriaCount === 1
                ? t("loop.schedule.criteriaOne")
                : t("loop.schedule.criteriaCount", { count: criteriaCount })}
          </span>
        </div>
      ) : null}
      <div data-slot="loop-schedule-docs-block">
        <span data-slot="loop-schedule-label">{t("loop.schedule.documents")}</span>
        {docs.length === 0 ? (
          <p data-slot="loop-schedule-docs-empty">{t("loop.schedule.documentsNone")}</p>
        ) : (
          <ul data-slot="loop-schedule-docs">
            {docs.map((doc) => (
              <li key={doc.id} data-slot="loop-schedule-doc">
                <PathLabel path={doc.path} />
                <span data-slot="loop-doc-version">
                  {t("loop.docs.version", { version: doc.latestVersion })}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {missingText !== undefined ? (
        <p data-slot="loop-schedule-blocked" role="alert">
          <WarningIcon size={14} />
          <span>{missingText}</span>
        </p>
      ) : null}
    </div>
  );
}

export function TicketActions({
  ticket,
  act,
  surface = "card",
  busyAction,
  quick = false,
}: {
  ticket: ActionableTicket;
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
  const criteriaCount =
    ticket.acceptance !== undefined ? ticket.acceptance.length : ticket.criteriaCount;
  const scheduleMissing = asking === "approve" ? scheduleMissingOf(ticket, criteriaCount) : [];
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
          confirmDisabled={asking === "approve" && scheduleMissing.length > 0}
          onConfirm={() => act(ticket, asking, true, undefined, surface)}
        >
          {asking === "approve" ? (
            <ScheduleConfirmSummary
              ticket={ticket}
              criteriaCount={criteriaCount}
              missing={scheduleMissing}
            />
          ) : null}
        </ConfirmDialog>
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
  onOpenLoopSession,
}: {
  identifier: string;
  session?: { kind: string; id: string } | null | undefined;
  onOpenLoopSession?: ((sessionId: string, title?: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [missing, setMissing] = useState(false);
  return (
    <span data-slot="loop-join">
      <Button
        data-variant="solid"
        data-kind="loop-join"
        onClick={() => {
          if (
            (session != null && store.joinLoopSession(session.id)) ||
            store.joinLoopDevSession(identifier)
          ) {
            setMissing(false);
            return;
          }
          if (session != null && onOpenLoopSession !== undefined) {
            setMissing(false);
            onOpenLoopSession(session.id, `[${identifier}] ${session.kind}`);
            return;
          }
          setMissing(true);
        }}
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

type StepDraft = {
  id: string;
  title: string;
  goal: string;
  dependsOn: string[];
  verifyText: string;
  filesHint?: string[];
  role?: LoopGraphNodeRole;
};

type ParsedBodySteps =
  | { found: false; ok: true; steps: LoopStepSpec[] }
  | { found: true; ok: true; steps: LoopStepSpec[] }
  | { found: true; ok: false; steps: LoopStepSpec[] };

const STEP_ROLES = new Set<LoopGraphNodeRole>(["dev", "qa", "research", "design"]);

const GRAPH_HEADING_PATTERNS = [
  /^(#{1,6})\s*执行图(?=\s*(?:[:：（(#]|$)|\s+[—–-])/,
  /^(#{1,6})\s*Task Graph(?=\s*(?:[:：（(#]|$)|\s+[—–-])/,
];

type FenceState = { char: string; len: number } | undefined;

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

const toStringList = (v: unknown): string[] | undefined => {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") return undefined;
    const trimmed = item.trim();
    if (trimmed !== "") out.push(trimmed);
  }
  return out;
};

const parseBodySteps = (body: string): ParsedBodySteps => {
  const lines = body.split(/\r?\n/);
  let sectionLines: string[] | undefined;
  for (const pattern of GRAPH_HEADING_PATTERNS) {
    let fence: FenceState;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const st = stepFence(line, fence);
      fence = st.fence;
      if (st.fenced) continue;
      const match = pattern.exec(line.trim());
      if (!match) continue;
      const level = (match[1] ?? "").length;
      let endIdx = i + 1;
      let inner: FenceState;
      while (endIdx < lines.length) {
        const nextLine = lines[endIdx] ?? "";
        const nextSt = stepFence(nextLine, inner);
        inner = nextSt.fence;
        if (!nextSt.fenced) {
          const nextHeading = /^(#{1,6})\s/.exec(nextLine.trim());
          if (nextHeading && (nextHeading[1] ?? "").length <= level) break;
        }
        endIdx++;
      }
      sectionLines = lines.slice(i + 1, endIdx);
      break;
    }
    if (sectionLines !== undefined) break;
  }
  if (sectionLines === undefined) return { found: false, ok: true, steps: [] };
  const match = /```json[ \t]*\n([\s\S]*?)```/i.exec(sectionLines.join("\n"));
  if (!match) return { found: true, ok: false, steps: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(match[1] ?? "");
  } catch {
    return { found: true, ok: false, steps: [] };
  }
  const nodes =
    typeof raw === "object" && raw !== null && !Array.isArray(raw) && "nodes" in raw
      ? (raw as { nodes: unknown }).nodes
      : raw;
  if (!Array.isArray(nodes)) return { found: true, ok: false, steps: [] };
  const steps: LoopStepSpec[] = [];
  for (const item of nodes) {
    if (typeof item !== "object" || item === null) return { found: true, ok: false, steps: [] };
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || rec.id.trim() === "")
      return { found: true, ok: false, steps: [] };
    if (typeof rec.title !== "string" || typeof rec.goal !== "string")
      return { found: true, ok: false, steps: [] };
    const dependsOn = toStringList(rec.dependsOn);
    const verify = toStringList(rec.verify);
    const filesHint = toStringList(rec.filesHint);
    if (!dependsOn || !verify || !filesHint) return { found: true, ok: false, steps: [] };
    const role =
      typeof rec.role === "string" && STEP_ROLES.has(rec.role as LoopGraphNodeRole)
        ? (rec.role as LoopGraphNodeRole)
        : undefined;
    steps.push({
      id: rec.id.trim(),
      title: rec.title,
      goal: rec.goal,
      dependsOn,
      verify,
      ...(filesHint.length > 0 ? { filesHint } : {}),
      ...(role !== undefined ? { role } : {}),
    });
  }
  return { found: true, ok: true, steps };
};

const toStepDraft = (step: LoopStepSpec): StepDraft => ({
  id: step.id,
  title: step.title,
  goal: step.goal,
  dependsOn: [...step.dependsOn],
  verifyText: step.verify.join("\n"),
  ...(step.filesHint && step.filesHint.length > 0 ? { filesHint: [...step.filesHint] } : {}),
  ...(step.role !== undefined ? { role: step.role } : {}),
});

const fromStepDraft = (step: StepDraft): LoopStepSpec => ({
  id: step.id,
  title: step.title.trim(),
  goal: step.goal.trim(),
  dependsOn: [...step.dependsOn],
  verify: step.verifyText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== ""),
  ...(step.filesHint && step.filesHint.length > 0 ? { filesHint: [...step.filesHint] } : {}),
  ...(step.role !== undefined ? { role: step.role } : {}),
});

const nextStepId = (steps: readonly StepDraft[]): string => {
  const used = new Set(steps.map((s) => s.id));
  let n = 1;
  while (used.has(`step-${n}`)) n++;
  return `step-${n}`;
};

function StepDependencyPicker({
  step,
  steps,
  disabled,
  onToggle,
}: {
  step: StepDraft;
  steps: readonly StepDraft[];
  disabled: boolean;
  onToggle: (depId: string, checked: boolean) => void;
}) {
  const { t } = useI18n();
  const labelId = useId();
  const otherSteps = steps.filter((other) => other.id !== step.id);
  const labelOf = (target: StepDraft) =>
    target.title.trim() || t("loop.steps.stepNumber", { index: steps.indexOf(target) + 1 });
  const selectedText =
    step.dependsOn.length === 0
      ? t("loop.steps.dependsNone")
      : step.dependsOn
          .map((id) => {
            const match = steps.find((s) => s.id === id);
            return match ? labelOf(match) : id;
          })
          .join(", ");

  return (
    <Field name={`step-deps-${step.id}`}>
      <FieldLabel id={labelId}>{t("loop.steps.dependsOn")}</FieldLabel>
      <Menu>
        <MenuTrigger
          data-variant="outline"
          data-kind="loop-step-deps"
          aria-labelledby={labelId}
          disabled={disabled || otherSteps.length === 0}
        >
          <span data-slot="loop-step-deps-value">{selectedText}</span>
          <ChevronDownIcon size={12} />
        </MenuTrigger>
        <MenuContent>
          {otherSteps.map((other) => (
            <MenuCheckboxItem
              key={other.id}
              value={other.id}
              checked={step.dependsOn.includes(other.id)}
              closeOnSelect={false}
              onCheckedChange={(checked) => onToggle(other.id, checked)}
            >
              {labelOf(other)}
            </MenuCheckboxItem>
          ))}
        </MenuContent>
      </Menu>
    </Field>
  );
}

function TicketSteps({
  projectKey,
  ticket,
  stateType,
  editable,
  onSaved,
  onReloadNeeded,
}: {
  projectKey: string;
  ticket: LoopTicketDetail;
  stateType: string | undefined;
  editable: boolean;
  onSaved: (body: string, updatedAt: string | null | undefined) => void;
  onReloadNeeded: () => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const parsed = useMemo(() => parseBodySteps(ticket.body), [ticket.body]);
  const [steps, setSteps] = useState<StepDraft[]>(() => parsed.steps.map(toStepDraft));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ summary: string; reasons?: string[] } | undefined>();
  const [savedNotice, setSavedNotice] = useState(false);
  const lastBodyRef = useRef(ticket.body);

  useEffect(() => {
    if (lastBodyRef.current === ticket.body) return;
    lastBodyRef.current = ticket.body;
    if (!dirty) {
      setSteps(parsed.steps.map(toStepDraft));
      setError(undefined);
    }
  }, [ticket.body, parsed, dirty]);

  const mutate = (updater: (prev: StepDraft[]) => StepDraft[]) => {
    setSteps(updater);
    setDirty(true);
    setError(undefined);
    setSavedNotice(false);
  };

  const addStep = () => {
    store.track("loop_steps_edited", { action: "add" });
    mutate((prev) => [
      ...prev,
      {
        id: nextStepId(prev),
        title: "",
        goal: "",
        dependsOn: [],
        verifyText: "",
      },
    ]);
  };

  const removeStep = (id: string) => {
    store.track("loop_steps_edited", { action: "remove" });
    mutate((prev) =>
      prev
        .filter((s) => s.id !== id)
        .map((s) =>
          s.dependsOn.includes(id)
            ? { ...s, dependsOn: s.dependsOn.filter((dep) => dep !== id) }
            : s,
        ),
    );
  };

  const moveStep = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= steps.length) return;
    store.track("loop_steps_edited", { action: "reorder" });
    mutate((prev) => {
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const current = next[index];
      const swapped = next[target];
      if (!current || !swapped) return prev;
      next[index] = swapped;
      next[target] = current;
      return next;
    });
  };

  const updateStep = (id: string, patch: Partial<StepDraft>) => {
    mutate((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  };

  const toggleDependency = (stepId: string, depId: string, checked: boolean) => {
    mutate((prev) =>
      prev.map((s) => {
        if (s.id !== stepId) return s;
        const nextDeps = checked
          ? s.dependsOn.includes(depId)
            ? s.dependsOn
            : [...s.dependsOn, depId]
          : s.dependsOn.filter((d) => d !== depId);
        return { ...s, dependsOn: nextDeps };
      }),
    );
  };

  const resetDraft = () => {
    setSteps(parsed.steps.map(toStepDraft));
    setDirty(false);
    setError(undefined);
    setSavedNotice(false);
  };

  const saveSteps = async () => {
    if (saving || !editable) return;
    setSaving(true);
    setError(undefined);
    setSavedNotice(false);
    const res = await store.saveLoopTicketSteps(projectKey, ticket.identifier, {
      steps: steps.map(fromStepDraft),
      body: ticket.body,
      expectedUpdatedAt: ticket.updatedAt ?? null,
      column: ticket.column,
      ...(stateType !== undefined ? { stateType } : {}),
    });
    setSaving(false);
    if (res.kind === "failed") {
      if (res.reason === "invalid_graph") {
        setError({ summary: t("loop.steps.invalid"), reasons: res.reasons });
      } else {
        setError({ summary: t(`loop.fail.${res.reason}`) });
        if (
          res.reason === "conflict" ||
          res.reason === "not_found" ||
          res.reason === "not_allowed"
        ) {
          onReloadNeeded();
        }
      }
      return;
    }
    setDirty(false);
    setSavedNotice(true);
    onSaved(res.body, res.updatedAt);
  };

  if (!editable) {
    const titleById = new Map(parsed.steps.map((s) => [s.id, s.title || s.id]));
    return (
      <DetailSection title={t("loop.steps.title")} count={parsed.steps.length}>
        {parsed.steps.length === 0 ? (
          <p data-slot="loop-detail-empty">{t("loop.steps.emptyReadOnly")}</p>
        ) : (
          <>
            <p data-slot="loop-steps-note">{t("loop.steps.readOnlyNote")}</p>
            <ol data-slot="loop-steps-readonly">
              {parsed.steps.map((step, idx) => (
                <li key={step.id} data-slot="loop-step-readonly">
                  <div data-slot="loop-step-readonly-head">
                    <span data-slot="loop-step-index">
                      {t("loop.steps.stepNumber", { index: idx + 1 })}
                    </span>
                    <span data-slot="loop-step-readonly-title">{step.title}</span>
                  </div>
                  <dl data-slot="loop-graph-detail">
                    {step.goal ? (
                      <div data-slot="loop-graph-field">
                        <dt>{t("loop.steps.goal")}</dt>
                        <dd>{step.goal}</dd>
                      </div>
                    ) : null}
                    {step.dependsOn.length > 0 ? (
                      <div data-slot="loop-graph-field">
                        <dt>{t("loop.steps.dependsOn")}</dt>
                        <dd>{step.dependsOn.map((id) => titleById.get(id) ?? id).join(", ")}</dd>
                      </div>
                    ) : null}
                    {step.verify.length > 0 ? (
                      <div data-slot="loop-graph-field">
                        <dt>{t("loop.steps.verify")}</dt>
                        <dd>
                          <ul data-slot="loop-graph-mono-list">
                            {keyedStrings(step.verify).map(({ key, item }) => (
                              <li key={key}>{item}</li>
                            ))}
                          </ul>
                        </dd>
                      </div>
                    ) : null}
                  </dl>
                </li>
              ))}
            </ol>
          </>
        )}
      </DetailSection>
    );
  }

  return (
    <DetailSection title={t("loop.steps.title")} count={steps.length}>
      {parsed.found && !parsed.ok && !dirty ? (
        <p data-slot="loop-steps-note">{t("loop.steps.parseError")}</p>
      ) : null}
      {steps.length === 0 ? (
        <p data-slot="loop-detail-empty">{t("loop.steps.empty")}</p>
      ) : (
        <ol data-slot="loop-steps-list">
          {steps.map((step, idx) => (
            <li key={step.id} data-slot="loop-step-card">
              <div data-slot="loop-step-head">
                <span data-slot="loop-step-index">
                  {t("loop.steps.stepNumber", { index: idx + 1 })}
                </span>
                <div data-slot="loop-step-controls">
                  <Tip label={t("loop.steps.moveUp", { index: idx + 1 })}>
                    <Button
                      type="button"
                      data-variant="ghost"
                      data-kind="loop-step-icon"
                      aria-disabled={saving || idx === 0 ? "true" : undefined}
                      onClick={() => {
                        if (!saving && idx > 0) moveStep(idx, -1);
                      }}
                    >
                      <ChevronUpIcon size={14} />
                    </Button>
                  </Tip>
                  <Tip label={t("loop.steps.moveDown", { index: idx + 1 })}>
                    <Button
                      type="button"
                      data-variant="ghost"
                      data-kind="loop-step-icon"
                      aria-disabled={saving || idx === steps.length - 1 ? "true" : undefined}
                      onClick={() => {
                        if (!saving && idx < steps.length - 1) moveStep(idx, 1);
                      }}
                    >
                      <ChevronDownIcon size={14} />
                    </Button>
                  </Tip>
                  <Tip label={t("loop.steps.remove", { index: idx + 1 })}>
                    <Button
                      type="button"
                      data-variant="ghost"
                      data-kind="loop-step-icon"
                      data-danger=""
                      aria-disabled={saving ? "true" : undefined}
                      onClick={() => {
                        if (!saving) removeStep(step.id);
                      }}
                    >
                      <TrashIcon size={14} />
                    </Button>
                  </Tip>
                </div>
              </div>
              <div data-slot="loop-step-fields">
                <TextField
                  name={`step-title-${step.id}`}
                  label={t("loop.steps.stepTitle")}
                  maxLength={200}
                  disabled={saving}
                  value={step.title}
                  onChange={(e) => updateStep(step.id, { title: e.currentTarget.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && isComposing(e)) e.preventDefault();
                  }}
                />
                <StepDependencyPicker
                  step={step}
                  steps={steps}
                  disabled={saving}
                  onToggle={(depId, checked) => toggleDependency(step.id, depId, checked)}
                />
                <AreaField
                  name={`step-goal-${step.id}`}
                  label={t("loop.steps.goal")}
                  kind="loop-step-goal"
                  rows={2}
                  disabled={saving}
                  value={step.goal}
                  onChange={(e) => updateStep(step.id, { goal: e.currentTarget.value })}
                />
                <AreaField
                  name={`step-verify-${step.id}`}
                  label={t("loop.steps.verify")}
                  hint={t("loop.steps.verifyHint")}
                  kind="loop-step-verify"
                  rows={2}
                  disabled={saving}
                  value={step.verifyText}
                  onChange={(e) => updateStep(step.id, { verifyText: e.currentTarget.value })}
                />
              </div>
            </li>
          ))}
        </ol>
      )}
      {error !== undefined ? (
        <div data-slot="loop-steps-error" role="alert">
          <p data-slot="loop-problem">{error.summary}</p>
          {error.reasons && error.reasons.length > 0 ? (
            <ul data-slot="loop-steps-reasons">
              {keyedStrings(error.reasons).map(({ key, item }) => (
                <li key={key}>{item}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : savedNotice ? (
        <p data-slot="loop-steps-saved" role="status">
          {t("loop.steps.saved")}
        </p>
      ) : null}
      <div data-slot="loop-steps-actions">
        <Button
          type="button"
          data-variant="outline"
          data-kind="loop-steps-add"
          disabled={saving}
          onClick={addStep}
        >
          <PlusIcon size={14} />
          <span>{t("loop.steps.add")}</span>
        </Button>
        <div data-slot="loop-steps-actions-end">
          {dirty ? (
            <Button type="button" data-variant="ghost" disabled={saving} onClick={resetDraft}>
              {t("loop.steps.reset")}
            </Button>
          ) : null}
          <Button
            type="button"
            data-variant="solid"
            data-kind="loop-steps-save"
            disabled={saving || !dirty}
            onClick={() => void saveSteps()}
          >
            {t("loop.steps.save")}
          </Button>
        </div>
      </div>
    </DetailSection>
  );
}

type EditConflict =
  | { status: "loading" }
  | {
      status: "ready";
      remote: {
        title: string;
        body: string;
        priority: LoopTicketPriority | null;
        updatedAt: string | null;
      };
    }
  | { status: "failed" };

type EditDraft = {
  title: string;
  body: string;
  priority: LoopTicketPriority | null;
  priorityTouched: boolean;
  expectedUpdatedAt: string | null;
  conflict: EditConflict | null;
  saving: boolean;
  problem: string | undefined;
};

export function TicketDrawer({
  projectKey,
  identifier,
  locationId,
  summary,
  isParent = false,
  closing = false,
  onExited,
  act,
  busyAction,
  onClose,
  onChatStarted,
  onOpenTicketChat,
  onOpenLoopSession,
  problem,
  version,
}: {
  projectKey: string;
  identifier: string;
  locationId?: string | undefined;
  summary?: LoopTicket | undefined;
  isParent?: boolean | undefined;
  closing?: boolean;
  onExited?: () => void;
  act: Act;
  busyAction?: string | undefined;
  onClose: () => void;
  onChatStarted: () => void;
  onOpenTicketChat?: OpenTicketChat | undefined;
  onOpenLoopSession?: ((sessionId: string, title?: string) => void) | undefined;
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
        if (s?.conflict?.status !== "loading") return s;
        return answer.kind === "ok"
          ? {
              ...s,
              conflict: {
                status: "ready",
                remote: {
                  title: answer.ticket.title,
                  body: answer.ticket.body,
                  priority: isKnownPriority(answer.ticket.priority) ? answer.ticket.priority : null,
                  updatedAt: answer.ticket.updatedAt ?? null,
                },
              },
            }
          : { ...s, conflict: { status: "failed" } };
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
  const columnMeta = useMemo(() => {
    if (loaded === undefined) return undefined;
    if (typeof board === "object" && board.kind === "ok") {
      return board.columns.find((c) => c.name === loaded.column);
    }
    return undefined;
  }, [board, loaded]);
  const isBacklog = useMemo(() => {
    if (loaded === undefined) return false;
    if (columnMeta !== undefined) return columnMeta.stateType === "backlog";
    return (loaded.column ?? "").toLowerCase() === "backlog";
  }, [columnMeta, loaded]);
  const isStepsEditable = useMemo(() => {
    if (loaded === undefined) return false;
    if (runKey === "running" || run?.state === "active") return false;
    if (columnMeta !== undefined) {
      return columnMeta.stateType === "backlog" || columnMeta.stateType === "unstarted";
    }
    const norm = (loaded.column ?? "").trim().toLowerCase();
    return norm === "backlog" || norm === "todo" || norm === "to do";
  }, [loaded, columnMeta, runKey, run]);
  const canEditAgent = useMemo(() => {
    if (loaded === undefined) return false;
    if (columnMeta !== undefined)
      return columnMeta.stateType === "backlog" || columnMeta.stateType === "unstarted";
    const lower = (loaded.column ?? "").toLowerCase();
    return lower === "backlog" || lower === "todo";
  }, [columnMeta, loaded]);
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
    if (reason === "not_allowed" || reason === "agent_unavailable" || reason === "unsupported")
      return t(`loop.agent.fail.${reason}`);
    if (
      reason === "no_server" ||
      reason === "offline" ||
      reason === "forbidden" ||
      reason === "conflict" ||
      reason === "not_found" ||
      reason === "refused"
    )
      return t(`loop.fail.${reason}`);
    if (message !== undefined && message.trim() !== "") return message;
    return t("loop.fail.refused");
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
      conflict: null,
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

  const saveEdit = async (mode: "save" | "overwrite" = "save") => {
    if (loaded === undefined || editing === null || editing.saving) return;
    if (mode === "save" && editing.conflict !== null) return;
    if (mode === "overwrite" && editing.conflict?.status !== "ready") return;
    const trimmed = editing.title.trim();
    if (trimmed === "") return;
    const base =
      mode === "overwrite" && editing.conflict?.status === "ready"
        ? editing.conflict.remote
        : loaded;
    const expectedUpdatedAt =
      mode === "overwrite" && editing.conflict?.status === "ready"
        ? editing.conflict.remote.updatedAt
        : editing.expectedUpdatedAt;
    const titleChanged = trimmed !== base.title;
    const bodyChanged = editing.body !== base.body;
    const priorityChanged = editing.priorityTouched && editing.priority !== base.priority;
    if (mode === "overwrite") {
      store.track("loop_ticket_conflict_resolved", { choice: "overwrite" });
    }
    if (!titleChanged && !bodyChanged && !priorityChanged) {
      setEditing(null);
      return;
    }
    setEditing((s) => (s ? { ...s, saving: true, problem: undefined } : s));
    const input: LoopUpdateTicketInput = {
      ...(titleChanged ? { title: trimmed } : {}),
      ...(bodyChanged ? { body: editing.body } : {}),
      ...(priorityChanged ? { priority: editing.priority } : {}),
      expectedUpdatedAt,
    };
    const res = await store.updateLoopTicket(projectKey, loaded.identifier, input);
    if (res.kind === "failed") {
      if (res.reason === "conflict") {
        setEditing((s) =>
          s
            ? {
                ...s,
                saving: false,
                problem: undefined,
                conflict: { status: "loading" },
              }
            : s,
        );
        setRetryCount((n) => n + 1);
        return;
      }
      const shouldReload = res.reason === "not_found" || res.reason === "not_allowed";
      setEditing((s) =>
        s
          ? {
              ...s,
              saving: false,
              problem: t(`loop.fail.${res.reason}`),
            }
          : s,
      );
      if (shouldReload) {
        setRetryCount((n) => n + 1);
        void store.loadLoopBoard(projectKey);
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

  const discardConflict = () => {
    store.track("loop_ticket_conflict_resolved", { choice: "discard" });
    setEditing(null);
  };

  const reloadConflict = () => {
    setEditing((s) => (s ? { ...s, conflict: { status: "loading" }, problem: undefined } : s));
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
            if (editing.conflict !== null) return;
            void saveEdit("save");
          }}
        >
          {editing.conflict !== null ? (
            <section data-slot="loop-edit-conflict" role="alert">
              <header data-slot="loop-edit-conflict-head">
                <WarningIcon size={16} />
                <h4>{t("loop.edit.conflict.title")}</h4>
              </header>
              {editing.conflict.status === "loading" ? (
                <p data-slot="loop-edit-conflict-note" role="status">
                  {t("loop.edit.conflict.loading")}
                </p>
              ) : editing.conflict.status === "failed" ? (
                <>
                  <p data-slot="loop-edit-conflict-note">{t("loop.edit.conflict.loadFailed")}</p>
                  <div data-slot="loop-edit-conflict-reload">
                    <Button
                      type="button"
                      data-variant="outline"
                      disabled={editing.saving}
                      onClick={reloadConflict}
                    >
                      {t("loop.reload")}
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <p data-slot="loop-edit-conflict-note">{t("loop.edit.conflict.body")}</p>
                  <dl data-slot="loop-edit-conflict-remote">
                    <div data-slot="loop-edit-conflict-field">
                      <dt>{t("loop.edit.conflict.remoteTitle")}</dt>
                      <dd data-slot="loop-edit-conflict-title">{editing.conflict.remote.title}</dd>
                    </div>
                    <div data-slot="loop-edit-conflict-field">
                      <dt>{t("loop.edit.conflict.remoteBody")}</dt>
                      <dd data-slot="loop-edit-conflict-body">
                        {editing.conflict.remote.body.trim() === "" ? (
                          <p data-slot="loop-detail-empty">{t("loop.detail.none")}</p>
                        ) : (
                          <div data-slot="loop-detail-markdown">
                            <Markdown text={editing.conflict.remote.body} />
                          </div>
                        )}
                      </dd>
                    </div>
                  </dl>
                </>
              )}
            </section>
          ) : null}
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
            {editing.conflict !== null ? (
              <>
                <Button
                  type="button"
                  data-variant="outline"
                  disabled={editing.saving}
                  onClick={discardConflict}
                >
                  {t("loop.edit.conflict.discard")}
                </Button>
                <Button
                  type="button"
                  data-variant="destructive"
                  disabled={
                    editing.title.trim() === "" ||
                    editing.saving ||
                    editing.conflict.status !== "ready"
                  }
                  onClick={() => void saveEdit("overwrite")}
                >
                  {t("loop.edit.conflict.overwrite")}
                </Button>
              </>
            ) : (
              <>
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
                  disabled={editing.title.trim() === "" || !editHasChanges || editing.saving}
                >
                  {t("loop.edit.save")}
                </Button>
              </>
            )}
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
                  onOpenLoopSession={onOpenLoopSession}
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

          {(
            ticket.docUpdatedAfterPin !== undefined || ticket.documentPins !== undefined
              ? hasDocUpdatedAfterPin(ticket)
              : summary !== undefined && hasDocUpdatedAfterPin(summary)
          ) ? (
            <section data-slot="loop-doc-updated-callout" role="status">
              <header data-slot="loop-doc-updated-head">
                <WarningIcon size={14} />
                <h4>{t("loop.docs.updatedAfterPin")}</h4>
              </header>
              <p>{t("loop.docs.updatedAfterPinNote")}</p>
            </section>
          ) : null}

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
              onOpenSession={onOpenLoopSession}
            />
          ) : null}

          {effectiveGraph !== undefined ? (
            <ExecutionGraph
              projectKey={projectKey}
              identifier={ticket.identifier}
              graph={effectiveGraph}
              onChanged={() => setRetryCount((n) => n + 1)}
              onJoin={onChatStarted}
              onOpenSession={onOpenLoopSession}
            />
          ) : null}

          <TicketSteps
            projectKey={projectKey}
            ticket={ticket}
            stateType={columnMeta?.stateType}
            editable={isStepsEditable}
            onSaved={(body, updatedAt) => {
              setTicket((prev) =>
                typeof prev === "object"
                  ? {
                      ...prev,
                      body,
                      ...(updatedAt !== undefined ? { updatedAt } : {}),
                    }
                  : prev,
              );
              setRetryCount((n) => n + 1);
            }}
            onReloadNeeded={() => setRetryCount((n) => n + 1)}
          />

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

          <TicketDocumentsSection
            projectKey={projectKey}
            identifier={ticket.identifier}
            locationId={locationId}
            legacyDocuments={ticket.legacyDocuments}
            documentPins={ticket.documentPins}
            onChanged={() => setRetryCount((n) => n + 1)}
            closing={closing}
            version={version}
          />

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
  locationId?: string | undefined,
  onOpenTicketChat?: OpenTicketChat | undefined,
  onOpenLoopSession?: ((sessionId: string, title?: string) => void) | undefined,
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
      const base = t(`loop.fail.${result.reason}`);
      return result.message
        ? t("loop.fail.withDetail", { reason: base, detail: result.message })
        : base;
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
        locationId={locationId}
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
        onOpenLoopSession={onOpenLoopSession}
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
