import { Button } from "@ui-sdk/react/button";
import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "@ui-sdk/react/menu";
import {
  type CSSProperties,
  createContext,
  type ReactNode,
  type RefObject,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  LoopAction,
  LoopBoardAnswer,
  LoopBoardColumn,
  LoopNotice,
  LoopTicket,
} from "../api.ts";
import { useI18n } from "./i18n.tsx";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ErrorCircleIcon,
  MessageIcon,
  PlusIcon,
  ProgressRingIcon,
  RefreshIcon,
  SubtaskIcon,
  WarningIcon,
} from "./icons.tsx";
import {
  type BacklogEpicGroup,
  BOARD_SUB_VIEWS,
  type BoardSubView,
  backlogSections,
  boardColumnTickets,
  boardEpics,
  type EpicSummary,
  type LaneHead,
  LOOSE_LANE,
  laneOpenByDefault,
  orderColumns,
  type Progress,
  parentsOf,
  visibleBoardColumns,
} from "./loop-board-layout.ts";
import { GraphProgress } from "./loop-graph.tsx";
import { BoardAlerts, noticeUrgency, type RetryIntents } from "./loop-notices.tsx";
import {
  type Act,
  ColumnAge,
  CreateTicketDialog,
  formatEligibility,
  hasDocUpdatedAfterPin,
  type OpenTicketChat,
  PRIORITIES,
  PriorityBadge,
  TicketActions,
  TicketStage,
  TicketTypeSignal,
  useTicketDrawer,
} from "./loop-ticket.tsx";
import { LoopNoticeBanner, Segments } from "./page-primitives.tsx";
import { SearchField } from "./search-field.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";

type PriorityFilter = "all" | (typeof PRIORITIES)[number];
const CELL_PAGE = 20;
const MOVE_MS = 200;

type BoardView = {
  projectKey: string;
  subView: BoardSubView;
  groups: ReadonlyMap<string, boolean>;
  filterGroups: ReadonlyMap<string, boolean>;
};

const CardChatBusy = createContext(false);

function CardControls({
  ticket,
  actions,
  canChat,
  act,
  busyAction,
  quick = false,
  onChat,
}: {
  ticket: LoopTicket;
  actions: readonly LoopAction[];
  canChat: boolean;
  act: Act;
  busyAction: string | undefined;
  quick?: boolean;
  onChat: (identifier: string) => void;
}) {
  const { t } = useI18n();
  const chatBusy = useContext(CardChatBusy);
  return (
    <span data-slot="loop-ticket-controls">
      <TicketActions
        ticket={{ ...ticket, actions }}
        act={act}
        busyAction={busyAction}
        surface="card"
        quick={quick}
      />
      {canChat ? (
        <Button
          data-variant="ghost"
          data-kind="loop-card-chat"
          disabled={chatBusy}
          data-busy={chatBusy ? "" : undefined}
          title={t("loop.chat.cardStart")}
          aria-label={`${t("loop.chat.cardStart")} ${ticket.identifier}`}
          onClick={() => onChat(ticket.identifier)}
        >
          <MessageIcon size={12} />
          <span>{t("loop.chat.cardStart")}</span>
        </Button>
      ) : null}
    </span>
  );
}

function TicketTitleBtn({ ticket, onOpen }: { ticket: LoopTicket; onOpen: (id: string) => void }) {
  return (
    <button
      type="button"
      data-slot="loop-ticket-title"
      title={ticket.title}
      onClick={() => onOpen(ticket.identifier)}
    >
      <span data-slot="loop-ticket-text">{ticket.title}</span>
    </button>
  );
}

function ParentTag({ parent }: { parent: NonNullable<LoopTicket["parent"]> }) {
  return (
    <span data-slot="loop-ticket-parent" title={`${parent.identifier} · ${parent.title}`}>
      <SubtaskIcon size={11} />
      <span data-slot="loop-ticket-parent-title">{parent.title}</span>
    </span>
  );
}

function TicketCard({
  ticket,
  stateType,
  notice,
  act,
  busyAction,
  active,
  onOpen,
  onChat,
}: {
  ticket: LoopTicket;
  stateType: string;
  notice?: LoopNotice | undefined;
  act: Act;
  busyAction?: string | undefined;
  active: boolean;
  onOpen: (identifier: string) => void;
  onChat: (identifier: string) => void;
}) {
  const { t } = useI18n();
  const finished = stateType === "completed" || stateType === "canceled";
  const isPending = !finished && ticket.pending !== undefined;
  const cardActions: LoopAction[] = finished
    ? []
    : (ticket.actions ?? (isPending ? ["approve"] : []));
  const canChat = !finished && ticket.chat === "new";
  const hasControls = cardActions.length > 0 || canChat;
  const eligibilityReason =
    !finished && stateType === "unstarted" ? formatEligibility(ticket.eligibility, t) : null;
  const noticeTone =
    notice === undefined
      ? undefined
      : notice.kind === "blocked" || notice.kind === "intent_stuck"
        ? "danger"
        : "attention";
  const noticeLabel = notice === undefined ? undefined : t(`loop.notice.${notice.kind}`);
  const noticeTip =
    noticeLabel && notice?.text ? [noticeLabel, notice.text].join(" · ") : noticeLabel;
  const showAge = !finished && ticket.statusSince != null && ticket.phase === undefined;
  const hasFooter =
    !finished &&
    (ticket.phase !== undefined ||
      ticket.graph !== undefined ||
      ticket.parent != null ||
      showAge ||
      isPending);

  return (
    <li
      data-slot="loop-ticket"
      data-id={ticket.identifier}
      data-finished={finished ? "" : undefined}
      data-awaiting={isPending ? "" : undefined}
      data-active={active ? "" : undefined}
    >
      <div data-slot="loop-ticket-head">
        <span data-slot="loop-ticket-lead">
          {finished ? (
            <span data-slot="loop-ticket-done" aria-hidden="true">
              <CheckIcon size={12} />
            </span>
          ) : (
            <TicketTypeSignal type={ticket.type} />
          )}
          <span data-slot="loop-ticket-id">{ticket.identifier}</span>
        </span>
        <span data-slot="loop-ticket-badges">
          {finished ? (
            ticket.statusSince ? (
              <ColumnAge since={ticket.statusSince} />
            ) : null
          ) : (
            <>
              {isPending ? (
                <span
                  data-slot="loop-pending-dot"
                  role="img"
                  aria-label={t("loop.pending")}
                  title={t("loop.pending")}
                />
              ) : null}
              {noticeTone && noticeTip ? (
                <span
                  data-slot="loop-ticket-signal"
                  data-tone={noticeTone}
                  role="img"
                  aria-label={noticeTip}
                  title={noticeTip}
                >
                  {noticeTone === "danger" ? (
                    <ErrorCircleIcon size={13} />
                  ) : (
                    <WarningIcon size={13} />
                  )}
                </span>
              ) : null}
              {eligibilityReason !== null ? (
                <span
                  data-slot="loop-eligibility"
                  data-ok="false"
                  role="img"
                  aria-label={eligibilityReason}
                  title={eligibilityReason}
                >
                  <WarningIcon size={13} />
                </span>
              ) : null}
              <PriorityBadge priority={ticket.priority} />
            </>
          )}
        </span>
        {!finished && !isPending && hasControls ? (
          <CardControls
            ticket={ticket}
            actions={cardActions}
            canChat={canChat}
            act={act}
            busyAction={busyAction}
            onChat={onChat}
          />
        ) : null}
      </div>
      <TicketTitleBtn ticket={ticket} onOpen={onOpen} />
      {!finished && hasDocUpdatedAfterPin(ticket) ? (
        <p data-slot="loop-doc-updated-hint">
          <WarningIcon size={12} />
          <span>{t("loop.docs.updatedAfterPin")}</span>
        </p>
      ) : null}
      {!finished && ticket.pending?.reason ? (
        <p data-slot="loop-pending-reason">{ticket.pending.reason}</p>
      ) : null}
      {hasFooter ? (
        <div data-slot="loop-ticket-foot">
          <span data-slot="loop-ticket-foot-meta">
            {ticket.phase ? <TicketStage phase={ticket.phase} compact /> : null}
            {ticket.graph ? <GraphProgress graph={ticket.graph} compact /> : null}
            {ticket.parent ? <ParentTag parent={ticket.parent} /> : null}
          </span>
          {showAge && ticket.statusSince ? <ColumnAge since={ticket.statusSince} /> : null}
          {isPending && hasControls ? (
            <CardControls
              ticket={ticket}
              actions={cardActions}
              canChat={canChat}
              act={act}
              busyAction={busyAction}
              quick
              onChat={onChat}
            />
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function PendingBacklogCard({
  ticket,
  act,
  busyAction,
  active,
  onOpen,
  onChat,
}: {
  ticket: LoopTicket;
  act: Act;
  busyAction?: string | undefined;
  active: boolean;
  onOpen: (identifier: string) => void;
  onChat: (identifier: string) => void;
}) {
  const { t } = useI18n();
  return (
    <li
      data-slot="loop-ticket"
      data-id={ticket.identifier}
      data-awaiting=""
      data-active={active ? "" : undefined}
    >
      <div data-slot="loop-ticket-head">
        <span data-slot="loop-ticket-lead">
          <TicketTypeSignal type={ticket.type} />
          <span data-slot="loop-ticket-id">{ticket.identifier}</span>
          {ticket.parent ? <ParentTag parent={ticket.parent} /> : null}
        </span>
        <span data-slot="loop-ticket-badges">
          <span data-slot="loop-pending-badge">
            <span data-slot="loop-pending-dot" aria-hidden="true" />
            {t("loop.pending")}
          </span>
          <PriorityBadge priority={ticket.priority} />
        </span>
      </div>
      <TicketTitleBtn ticket={ticket} onOpen={onOpen} />
      <div data-slot="loop-pending-bar">
        {ticket.pending?.reason ? (
          <p data-slot="loop-pending-reason">{ticket.pending.reason}</p>
        ) : (
          <span />
        )}
        <CardControls
          ticket={ticket}
          actions={ticket.actions ?? ["approve"]}
          canChat={ticket.chat === "new"}
          act={act}
          busyAction={busyAction}
          quick
          onChat={onChat}
        />
      </div>
    </li>
  );
}

function CompactTicketRow({
  ticket,
  columnBadge,
  finished = false,
  act,
  busyAction,
  active,
  onOpen,
  onChat,
}: {
  ticket: LoopTicket;
  columnBadge?: LoopBoardColumn | undefined;
  finished?: boolean | undefined;
  act: Act;
  busyAction?: string | undefined;
  active: boolean;
  onOpen: (identifier: string) => void;
  onChat: (identifier: string) => void;
}) {
  const { t } = useI18n();
  const isPending = !finished && ticket.pending !== undefined;
  const cardActions: LoopAction[] = finished
    ? []
    : (ticket.actions ?? (isPending ? ["approve"] : []));
  const canChat = !finished && ticket.chat === "new";
  const showReady = !finished && ticket.phase === undefined && ticket.eligibility?.ok === true;

  return (
    <li
      data-slot="loop-ticket"
      data-row=""
      data-id={ticket.identifier}
      data-finished={finished ? "" : undefined}
      data-active={active ? "" : undefined}
    >
      {columnBadge ? (
        <span
          data-slot="loop-epic-col"
          data-state-type={columnBadge.stateType}
          data-role={columnBadge.role ?? undefined}
        >
          <span data-slot="loop-column-dot" aria-hidden="true" />
          <span>{columnBadge.name}</span>
        </span>
      ) : null}
      <span data-slot="loop-ticket-id">{ticket.identifier}</span>
      <TicketTitleBtn ticket={ticket} onOpen={onOpen} />
      <span data-slot="loop-row-meta">
        {ticket.phase ? <TicketStage phase={ticket.phase} compact /> : null}
        {!finished && hasDocUpdatedAfterPin(ticket) ? (
          <span data-slot="loop-doc-updated-badge" title={t("loop.docs.updatedAfterPin")}>
            <WarningIcon size={12} />
            <span>{t("loop.docs.updatedAfterPin")}</span>
          </span>
        ) : null}
        {isPending ? (
          <span
            data-slot="loop-pending-dot"
            role="img"
            aria-label={t("loop.pending")}
            title={t("loop.pending")}
          />
        ) : null}
        {showReady ? (
          <span
            data-slot="loop-eligibility"
            data-ok="true"
            role="img"
            aria-label={t("loop.eligibility.ready")}
            title={t("loop.eligibility.ready")}
          >
            <span data-slot="loop-eligibility-dot" aria-hidden="true" />
          </span>
        ) : null}
        {ticket.type != null && ticket.type !== "Feature" ? (
          <TicketTypeSignal type={ticket.type} />
        ) : null}
        {!finished ? <PriorityBadge priority={ticket.priority} /> : null}
        {finished && ticket.statusSince ? <ColumnAge since={ticket.statusSince} /> : null}
      </span>
      {cardActions.length > 0 || canChat ? (
        <CardControls
          ticket={ticket}
          actions={cardActions}
          canChat={canChat}
          act={act}
          busyAction={busyAction}
          onChat={onChat}
        />
      ) : null}
    </li>
  );
}

function PagedRowList({
  tickets,
  finished = false,
  openIdentifier,
  act,
  busyAction,
  onOpen,
  onChat,
}: {
  tickets: readonly LoopTicket[];
  finished?: boolean | undefined;
  openIdentifier?: string | undefined;
  act: Act;
  busyAction?: string | undefined;
  onOpen: (identifier: string) => void;
  onChat: (identifier: string) => void;
}) {
  const { t } = useI18n();
  const [limit, setLimit] = useState(CELL_PAGE);
  const hidden = Math.max(0, tickets.length - limit);
  return (
    <div data-slot="loop-row-group" data-density="row">
      <ul data-slot="loop-tickets">
        {tickets.slice(0, limit).map((ticket) => (
          <CompactTicketRow
            key={ticket.identifier}
            ticket={ticket}
            finished={finished}
            act={act}
            busyAction={busyAction}
            active={openIdentifier === ticket.identifier}
            onOpen={onOpen}
            onChat={onChat}
          />
        ))}
      </ul>
      {hidden > 0 ? (
        <Button
          data-variant="ghost"
          data-kind="loop-more"
          onClick={() => setLimit((n) => n + CELL_PAGE)}
        >
          {t("loop.more", { count: hidden })}
        </Button>
      ) : null}
    </div>
  );
}

function LaneBar({
  laneKey,
  toggleId,
  open,
  progress,
  head,
  extra,
  facts,
  onToggle,
  onOpen,
}: {
  laneKey: string;
  toggleId: string;
  open: boolean;
  progress?: Progress | undefined;
  head?: LaneHead | undefined;
  extra?: ReactNode;
  facts: ReactNode;
  onToggle: () => void;
  onOpen?: ((identifier: string) => void) | undefined;
}) {
  const { t } = useI18n();
  return (
    <div data-slot="loop-lane" data-key={laneKey} data-open={open ? "" : undefined}>
      <button
        type="button"
        data-slot="loop-group-toggle"
        aria-expanded={open}
        aria-label={t("loop.group.toggle", { id: toggleId })}
        onClick={onToggle}
      >
        {open ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
      </button>
      {progress ? (
        <ProgressRingIcon
          data-slot="loop-lane-ring"
          data-done={progress.total > 0 && progress.done >= progress.total ? "" : undefined}
          done={progress.done}
          total={progress.total}
          size={14}
        />
      ) : null}
      {head && onOpen ? (
        <button
          type="button"
          data-slot="loop-group-title"
          aria-label={head.title}
          title={`${head.identifier} · ${head.title}`}
          onClick={() => onOpen(head.identifier)}
        >
          <span data-slot="loop-ticket-id">{head.identifier}</span>
          <span>{head.title}</span>
        </button>
      ) : (
        <span data-slot="loop-lane-name">{toggleId}</span>
      )}
      {extra}
      <span data-slot="loop-lane-facts">{facts}</span>
    </div>
  );
}

function Column({
  column,
  tickets,
  totalCount,
  filtered,
  suppressEmpty = false,
  openIdentifier,
  noticesByTicket,
  act,
  busyAction,
  onOpen,
  onChat,
}: {
  column: LoopBoardColumn;
  tickets: readonly LoopTicket[];
  totalCount: number;
  filtered: boolean;
  suppressEmpty?: boolean | undefined;
  openIdentifier?: string | undefined;
  noticesByTicket: ReadonlyMap<string, LoopNotice>;
  act: Act;
  busyAction?: string | undefined;
  onOpen: (identifier: string) => void;
  onChat: (identifier: string) => void;
}) {
  const { t } = useI18n();
  const { id, name: title, stateType } = column;
  const total = column.more ? `${totalCount}+` : `${totalCount}`;
  const countLabel =
    filtered && tickets.length !== totalCount ? `${tickets.length}/${total}` : total;
  const finished = stateType === "completed" || stateType === "canceled";
  const [limit, setLimit] = useState(finished ? CELL_PAGE : Number.POSITIVE_INFINITY);
  const shownTickets = finished ? tickets.slice(0, limit) : tickets;
  const hidden = finished ? Math.max(0, tickets.length - limit) : 0;

  return (
    <section
      data-slot="loop-column"
      data-column={id}
      data-state-type={stateType}
      data-role={column.role ?? undefined}
      aria-label={title}
    >
      <header data-slot="loop-column-head">
        <span data-slot="loop-column-dot" aria-hidden="true" />
        <h3 data-slot="loop-column-title">{title}</h3>
        <span data-slot="loop-column-count">{countLabel}</span>
      </header>
      {tickets.length > 0 ? (
        <div data-slot="loop-cell" data-density="card">
          <ul data-slot="loop-tickets">
            {shownTickets.map((ticket) => (
              <TicketCard
                key={ticket.identifier}
                ticket={ticket}
                stateType={stateType}
                notice={noticesByTicket.get(ticket.identifier)}
                act={act}
                busyAction={busyAction}
                active={openIdentifier === ticket.identifier}
                onOpen={onOpen}
                onChat={onChat}
              />
            ))}
          </ul>
          {hidden > 0 ? (
            <Button
              data-variant="ghost"
              data-kind="loop-more"
              onClick={() => setLimit((n) => n + CELL_PAGE)}
            >
              {t("loop.more", { count: hidden })}
            </Button>
          ) : null}
        </div>
      ) : !filtered && !suppressEmpty ? (
        <p data-slot="loop-cell-empty">{t("loop.column.empty")}</p>
      ) : null}
    </section>
  );
}

function BacklogEpicSection({
  group,
  open,
  openIdentifier,
  act,
  busyAction,
  onToggle,
  onOpen,
  onChat,
}: {
  group: BacklogEpicGroup;
  open: boolean;
  openIdentifier?: string | undefined;
  act: Act;
  busyAction?: string | undefined;
  onToggle: () => void;
  onOpen: (identifier: string) => void;
  onChat: (identifier: string) => void;
}) {
  const { t } = useI18n();
  const { head, progress, tickets } = group;
  return (
    <section
      data-slot="loop-backlog-group"
      data-key={group.key}
      aria-label={`${head.identifier} ${head.title}`}
    >
      <LaneBar
        laneKey={group.key}
        toggleId={head.identifier}
        open={open}
        progress={progress}
        head={head}
        onToggle={onToggle}
        onOpen={onOpen}
        facts={
          <>
            {head.ticket && head.ticket.priority !== "low" ? (
              <PriorityBadge priority={head.ticket.priority} />
            ) : null}
            {progress ? (
              <span data-slot="loop-group-progress">
                {t("loop.group.progress", { done: progress.done, total: progress.total })}
              </span>
            ) : null}
            <span data-slot="loop-column-count">{tickets.length}</span>
          </>
        }
      />
      {open ? (
        <PagedRowList
          tickets={tickets}
          openIdentifier={openIdentifier}
          act={act}
          busyAction={busyAction}
          onOpen={onOpen}
          onChat={onChat}
        />
      ) : null}
    </section>
  );
}

function EpicCard({
  epic,
  columns,
  open,
  openIdentifier,
  act,
  busyAction,
  onToggle,
  onOpen,
  onChat,
}: {
  epic: EpicSummary;
  columns: readonly LoopBoardColumn[];
  open: boolean;
  openIdentifier?: string | undefined;
  act: Act;
  busyAction?: string | undefined;
  onToggle: () => void;
  onOpen: (identifier: string) => void;
  onChat: (identifier: string) => void;
}) {
  const { t } = useI18n();
  const { head, progress, columnCounts, children } = epic;
  const headColumn = columns.find(
    (c) => c.name === head.ticket?.column && c.stateType !== "backlog",
  )?.name;

  return (
    <section
      data-slot="loop-epic-card"
      data-key={epic.key}
      aria-label={`${head.identifier} ${head.title}`}
    >
      <LaneBar
        laneKey={epic.key}
        toggleId={head.identifier}
        open={open}
        progress={progress}
        head={head}
        onToggle={onToggle}
        onOpen={onOpen}
        extra={
          <>
            {headColumn !== undefined ? <span data-slot="loop-lane-fact">{headColumn}</span> : null}
            {head.ticket?.phase ? <TicketStage phase={head.ticket.phase} compact /> : null}
          </>
        }
        facts={
          <>
            {columnCounts
              .filter(({ column }) => !open || column.stateType !== "completed")
              .map(({ column, count }) => (
                <span key={column.id} data-slot="loop-lane-fact">
                  {column.name} {count}
                </span>
              ))}
            {head.ticket ? <PriorityBadge priority={head.ticket.priority} /> : null}
            {progress ? (
              <span data-slot="loop-group-progress">
                {t("loop.group.progress", { done: progress.done, total: progress.total })}
              </span>
            ) : null}
          </>
        }
      />
      {open && children.length > 0 ? (
        <div data-slot="loop-epic-children" data-density="row">
          <ul data-slot="loop-tickets">
            {children.map(({ ticket, column }) => (
              <CompactTicketRow
                key={ticket.identifier}
                ticket={ticket}
                columnBadge={column}
                finished={column.stateType === "completed" || column.stateType === "canceled"}
                act={act}
                busyAction={busyAction}
                active={openIdentifier === ticket.identifier}
                onOpen={onOpen}
                onChat={onChat}
              />
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function useColumnMoves(root: RefObject<HTMLElement | null>) {
  const before = useRef(new Map<string, { column: string; x: number; y: number }>());
  useLayoutEffect(() => {
    const el = root.current;
    const now = new Map<string, { column: string; x: number; y: number }>();
    if (el !== null) {
      const origin = el.getBoundingClientRect();
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      for (const node of el.querySelectorAll<HTMLElement>('[data-slot="loop-ticket"][data-id]')) {
        const id = node.dataset.id ?? "";
        const column = node.closest<HTMLElement>('[data-slot="loop-column"]')?.dataset.column ?? "";
        if (column === "") continue;
        const rect = node.getBoundingClientRect();
        const at = {
          column,
          x: rect.left - origin.left + el.scrollLeft,
          y: rect.top - origin.top + el.scrollTop,
        };
        const was = before.current.get(id);
        if (was !== undefined && was.column !== column && !still) {
          node.animate(
            [
              { transform: `translate(${was.x - at.x}px, ${was.y - at.y}px)`, opacity: 0.6 },
              { transform: "none", opacity: 1 },
            ],
            {
              duration: MOVE_MS,
              easing: getComputedStyle(node).getPropertyValue("--cycle-ease").trim() || "ease-out",
            },
          );
        }
        now.set(id, at);
      }
    }
    before.current = now;
  });
}

export function Board({
  projectKey,
  locationId,
  answer,
  openIdentifier,
  projectChatOpen = false,
  activeTicketChatId,
  onToggleProjectChat,
  onOpenTicketChat,
  onOpenLoopSession,
  onOpen,
  onOpenConsole,
  onBack,
  onChatStarted,
}: {
  projectKey: string;
  locationId?: string | undefined;
  answer: LoopBoardAnswer | "loading" | undefined;
  openIdentifier: string | undefined;
  projectChatOpen?: boolean | undefined;
  activeTicketChatId?: string | undefined;
  onToggleProjectChat?: (() => void) | undefined;
  onOpenTicketChat?: OpenTicketChat | undefined;
  onOpenLoopSession?: ((sessionId: string, title?: string) => void) | undefined;
  onOpen: (identifier: string) => void;
  onOpenConsole?: (() => void) | undefined;
  onBack: () => void;
  onChatStarted: () => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState("");
  const [priority, setPriority] = useState<PriorityFilter>("all");
  const [creating, setCreating] = useState(false);
  const columnsRef = useRef<HTMLDivElement>(null);
  useColumnMoves(columnsRef);
  const { drawer, act, busyAction, alert, clearProblem } = useTicketDrawer(
    projectKey,
    openIdentifier,
    onOpen,
    onBack,
    onChatStarted,
    locationId,
    onOpenTicketChat,
    onOpenLoopSession,
  );

  const [chatErr, setChatErr] = useState<{
    problem: string;
    orphan?: { identifier: string; locationId: string; sessionId: string } | undefined;
  }>();
  const [chatBusy, setChatBusy] = useState(false);
  const chatBusyRef = useRef(false);
  const [chatProject, setChatProject] = useState(projectKey);
  if (chatProject !== projectKey) {
    setChatProject(projectKey);
    setChatErr(undefined);
    setQuery("");
    setPriority("all");
    setCreating(false);
  }

  const chat = async (identifier: string) => {
    if (chatBusyRef.current || activeTicketChatId === identifier) return;
    chatBusyRef.current = true;
    setChatBusy(true);
    setChatErr(undefined);
    try {
      const result = await store.chatAboutLoopTicket(projectKey, identifier, undefined, "card");
      if (result.kind === "failed") {
        setChatErr({
          problem: t(`loop.chat.fail.${result.reason}`),
          orphan:
            result.sessionId !== undefined && result.locationId !== undefined
              ? { identifier, locationId: result.locationId, sessionId: result.sessionId }
              : undefined,
        });
        return;
      }
      if (onOpenTicketChat !== undefined) {
        onOpenTicketChat(identifier, result.locationId, result.sessionId);
        return;
      }
      onChatStarted();
      await store.selectSession(result.locationId, result.sessionId);
    } finally {
      chatBusyRef.current = false;
      setChatBusy(false);
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    setChatErr(undefined);
    try {
      await Promise.all([store.loadLoopBoard(projectKey), store.loadLoopNotices(projectKey)]);
    } finally {
      setRefreshing(false);
    }
  };

  const noticesAnswer = useAppState((s) => s.loop.notices[projectKey]);
  const projectNotices = noticesAnswer?.kind === "ok" ? noticesAnswer.notices : [];
  const retryIntents: RetryIntents = async (key, identifier) => {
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

  const openTicket = (identifier: string) => {
    clearProblem();
    setChatErr(undefined);
    onOpen(identifier);
  };

  const columns =
    answer !== undefined && answer !== "loading" && answer.kind === "ok" ? answer.columns : [];
  const orderedAllColumns = useMemo(() => orderColumns(columns), [columns]);
  const parents = useMemo(() => parentsOf(columns), [columns]);
  const displayColumns = useMemo(() => visibleBoardColumns(columns, parents), [columns, parents]);
  const allEpics = useMemo(() => boardEpics(columns), [columns]);
  const noticesByTicket = useMemo(() => {
    const map = new Map<string, LoopNotice>();
    const sorted = projectNotices
      .filter((n) => n.kind !== "operator" && n.identifier !== null)
      .map((n, i) => ({ n, i }))
      .sort((a, b) => noticeUrgency(a.n) - noticeUrgency(b.n) || a.i - b.i);
    for (const { n } of sorted)
      if (n.identifier !== null && !map.has(n.identifier)) map.set(n.identifier, n);
    return map;
  }, [projectNotices]);

  const fresh = (key: string): BoardView => ({
    projectKey: key,
    subView: "board",
    groups: new Map(),
    filterGroups: new Map(),
  });
  const [view, setView] = useState<BoardView>(() => fresh(projectKey));
  const mine = view.projectKey === projectKey ? view : fresh(projectKey);
  if (mine !== view) setView(mine);

  const hasEpics = allEpics.length > 0;
  const activeSubView: BoardSubView =
    mine.subView === "epics" && !hasEpics ? "board" : mine.subView;
  const switchSubView = (next: BoardSubView) => {
    if (next === activeSubView) return;
    store.track("loop_board_view_changed", { view: next });
    setView({ ...mine, subView: next });
  };

  const q = query.trim().toLowerCase();
  const filtered = q !== "" || priority !== "all";
  if (!filtered && mine.filterGroups.size > 0) setView({ ...mine, filterGroups: new Map() });

  const groupIsOpen = (key: string, defaultOpen: boolean) =>
    filtered ? (mine.filterGroups.get(key) ?? true) : (mine.groups.get(key) ?? defaultOpen);
  const setGroupOpen = (key: string, defaultOpen: boolean, open: boolean) => {
    if (open === groupIsOpen(key, defaultOpen)) return;
    store.track("loop_board_expanded", { target: "group", expanded: open });
    const mapKey = filtered ? "filterGroups" : "groups";
    setView({ ...mine, [mapKey]: new Map(mine[mapKey]).set(key, open) });
  };

  if (answer === undefined || answer === "loading") {
    return (
      <div data-slot="loop-board" data-kind="loop-board" aria-busy="true">
        <div data-slot="loop-columns" data-skeleton="" role="status" aria-label={t("loop.loading")}>
          {[0, 1, 2].map((c) => (
            <div key={c} data-slot="loop-column" data-skeleton="">
              <div data-slot="loop-column-head">
                <span data-slot="loop-skeleton" data-size="title" />
              </div>
              <div data-slot="loop-cell" data-density="card">
                <ul data-slot="loop-tickets">
                  {[0, 1, 2].map((i) => (
                    <li key={i} data-slot="loop-ticket" data-skeleton="">
                      <span data-slot="loop-skeleton" data-size="id" />
                      <span data-slot="loop-skeleton" data-size="line" />
                      <span data-slot="loop-skeleton" data-size="line-short" />
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }
  if (answer.kind !== "ok") {
    const offline = answer.kind === "no_server";
    return (
      <div data-slot="loop-board-state">
        <StateBlock
          tone={offline ? "away" : "error"}
          title={t(offline ? "loop.offline.title" : "loop.unreachable.title")}
          body={t(offline ? "loop.offline.body" : "loop.unreachable.body")}
          action={{ label: t("loop.reload"), onAction: () => void refresh() }}
        />
      </div>
    );
  }

  const matches = (tk: LoopTicket) =>
    (priority === "all" || tk.priority === priority) &&
    (q === "" || tk.identifier.toLowerCase().includes(q) || tk.title.toLowerCase().includes(q));

  const unfilteredByColumn = new Map<number, LoopTicket[]>();
  const filteredByColumn = new Map<number, LoopTicket[]>();
  let boardActiveCount = 0;
  let boardTotalCards = 0;
  let boardFilteredCount = 0;
  for (const c of displayColumns) {
    const all = boardColumnTickets(c, parents);
    const kept = filtered ? all.filter(matches) : all;
    unfilteredByColumn.set(c.id, all);
    filteredByColumn.set(c.id, kept);
    boardTotalCards += all.length;
    boardFilteredCount += kept.length;
    if (c.stateType !== "completed" && c.stateType !== "canceled") boardActiveCount += kept.length;
  }

  const backlogAll = backlogSections(columns);
  const backlog = filtered ? backlogSections(columns, matches) : backlogAll;
  const epics = filtered ? boardEpics(columns, matches) : allEpics;
  const subViews: readonly BoardSubView[] = hasEpics
    ? BOARD_SUB_VIEWS
    : (["board", "backlog"] as const);
  const subViewCounts: Record<BoardSubView, number> = {
    board: filtered ? boardFilteredCount : boardActiveCount,
    backlog: backlog.total,
    epics: epics.length,
  };

  const collapsibleEntries =
    activeSubView === "epics"
      ? epics.map((e) => ({ key: `epic:${e.key}`, defaultOpen: laneOpenByDefault(e) }))
      : activeSubView === "backlog" && backlog.groups.length > 0
        ? [
            ...backlog.groups.map((g) => ({ key: `backlog:${g.key}`, defaultOpen: true })),
            ...(backlog.loose.length > 0
              ? [{ key: `backlog:${LOOSE_LANE}`, defaultOpen: true }]
              : []),
          ]
        : [];
  const allGroupsOpen = collapsibleEntries.every((e) => groupIsOpen(e.key, e.defaultOpen));
  const looseOpen = groupIsOpen(`backlog:${LOOSE_LANE}`, true);
  const boardHasBannerEmpty =
    (filtered && boardFilteredCount === 0) ||
    (!filtered && boardTotalCards === 0 && backlogAll.total > 0);

  return (
    <div data-slot="loop-board" data-kind="loop-board" data-view={activeSubView}>
      <div data-slot="loop-toolbar">
        <div data-slot="loop-toolbar-left">
          <Segments
            kind="loop-board-view"
            ariaLabel={t("loop.board.view")}
            value={activeSubView}
            onChange={switchSubView}
            itemProps={(v) => ({ "data-view": v })}
            items={subViews.map((v) => ({
              value: v,
              content: (
                <>
                  {t(`loop.board.view.${v}`)}
                  <span
                    data-slot="loop-console-count"
                    data-tone={
                      v === "backlog" && backlog.pending.length > 0 ? "attention" : undefined
                    }
                    data-zero={subViewCounts[v] === 0 ? "" : undefined}
                  >
                    {subViewCounts[v]}
                  </span>
                </>
              ),
            }))}
          />
          <SearchField value={query} onChange={setQuery} label={t("loop.search")} />
          <Menu>
            <MenuTrigger
              data-variant="outline"
              data-kind="loop-priority-filter"
              data-active={priority !== "all" ? "" : undefined}
            >
              <span>
                {priority === "all"
                  ? t("loop.filter.priority")
                  : `${t("loop.filter.priority")}: ${t(`loop.priority.${priority}`)}`}
              </span>
              <ChevronDownIcon size={12} />
            </MenuTrigger>
            <MenuContent>
              <MenuRadioGroup
                value={priority}
                onValueChange={(next) => setPriority(next as PriorityFilter)}
              >
                <MenuRadioItem value="all">{t("loop.filter.all")}</MenuRadioItem>
                {PRIORITIES.map((p) => (
                  <MenuRadioItem key={p} value={p}>
                    {t(`loop.priority.${p}`)}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuContent>
          </Menu>
          {filtered ? (
            <Button
              data-variant="ghost"
              data-kind="loop-filter-clear"
              onClick={() => {
                setQuery("");
                setPriority("all");
              }}
            >
              {t("loop.filter.clear")}
            </Button>
          ) : null}
        </div>
        <div data-slot="loop-toolbar-right">
          {answer.stale ? (
            <span data-slot="loop-hint" data-kind="loop-stale" role="status">
              {t("loop.stale")}
            </span>
          ) : null}
          {collapsibleEntries.length > 0 ? (
            <Button
              data-variant="ghost"
              data-kind="loop-lanes-toggle"
              onClick={() => {
                const open = !allGroupsOpen;
                store.track("loop_board_expanded", { target: "group", expanded: open });
                const mapKey = filtered ? "filterGroups" : "groups";
                const next = new Map(mine[mapKey]);
                for (const entry of collapsibleEntries) next.set(entry.key, open);
                setView({ ...mine, [mapKey]: next });
              }}
            >
              {t(allGroupsOpen ? "loop.lanes.collapse" : "loop.lanes.expand")}
            </Button>
          ) : null}
          {onToggleProjectChat !== undefined ? (
            <Button
              data-variant="outline"
              data-kind="loop-project-chat"
              data-active={projectChatOpen ? "" : undefined}
              aria-pressed={projectChatOpen}
              onClick={onToggleProjectChat}
            >
              <MessageIcon size={14} />
              <span>{t("loop.projectChat.title")}</span>
            </Button>
          ) : null}
          <Button
            data-variant="outline"
            data-kind="loop-refresh"
            data-busy={refreshing ? "" : undefined}
            disabled={refreshing}
            onClick={() => void refresh()}
          >
            <RefreshIcon size={14} />
            <span>{t("loop.reload")}</span>
          </Button>
        </div>
      </div>

      {openIdentifier === undefined ? alert : null}
      {chatErr !== undefined && openIdentifier === undefined ? (
        <LoopNoticeBanner
          tone="error"
          onDismiss={() => setChatErr(undefined)}
          action={
            chatErr.orphan !== undefined ? (
              <Button
                data-variant="outline"
                data-kind="loop-chat-open"
                onClick={() => {
                  const orphan = chatErr.orphan;
                  if (!orphan) return;
                  if (onOpenTicketChat !== undefined) {
                    setChatErr(undefined);
                    onOpenTicketChat(orphan.identifier, orphan.locationId, orphan.sessionId);
                    return;
                  }
                  onChatStarted();
                  void store.selectSession(orphan.locationId, orphan.sessionId);
                }}
              >
                {t("loop.chat.openMade")}
              </Button>
            ) : null
          }
        >
          {chatErr.problem}
        </LoopNoticeBanner>
      ) : null}
      <BoardAlerts
        projectKey={projectKey}
        notices={projectNotices}
        onRetryIntents={retryIntents}
        onOpenConsole={
          onOpenConsole
            ? () => {
                store.track("loop_project_view_opened", { view: "console", from: "board" });
                onOpenConsole();
              }
            : undefined
        }
        onOpen={(notice) => {
          store.track("loop_notice_opened", { kind: notice.kind, from: "board" });
          if (notice.session !== null) {
            if (store.joinLoopSession(notice.session.id)) return;
            if (notice.kind === "permission" && onOpenLoopSession !== undefined) {
              onOpenLoopSession(notice.session.id, notice.identifier ?? undefined);
              return;
            }
          }
          if (notice.identifier !== null) openTicket(notice.identifier);
        }}
      />

      <CardChatBusy.Provider value={chatBusy}>
        {activeSubView === "board" ? (
          <div
            ref={columnsRef}
            data-slot="loop-columns"
            style={
              {
                "--loop-tracks": displayColumns.map(() => "minmax(14.5rem, 18.5rem)").join(" "),
              } as CSSProperties
            }
          >
            {displayColumns.map((c) => (
              <Column
                key={`${projectKey}:${c.id}`}
                column={c}
                tickets={filteredByColumn.get(c.id) ?? []}
                totalCount={(unfilteredByColumn.get(c.id) ?? []).length}
                filtered={filtered}
                suppressEmpty={boardHasBannerEmpty}
                openIdentifier={openIdentifier}
                noticesByTicket={noticesByTicket}
                act={act}
                busyAction={busyAction}
                onOpen={openTicket}
                onChat={chat}
              />
            ))}
            {boardHasBannerEmpty ? (
              <div data-slot="loop-column-empty">
                <p>{t(filtered ? "loop.filter.empty" : "loop.column.empty")}</p>
                {!filtered || backlog.total > 0 ? (
                  <Button
                    data-variant="outline"
                    data-kind="loop-switch-backlog"
                    onClick={() => switchSubView("backlog")}
                  >
                    {t(filtered ? "loop.board.matchesInBacklog" : "loop.board.openBacklog", {
                      count: filtered ? backlog.total : backlogAll.total,
                    })}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : activeSubView === "backlog" ? (
          <section data-slot="loop-backlog-view" aria-label={t("loop.board.view.backlog")}>
            <div data-slot="loop-backlog-inner">
              <div data-slot="loop-backlog-head">
                <Button
                  data-variant="solid"
                  data-kind="loop-create-ticket"
                  onClick={() => setCreating(true)}
                >
                  <PlusIcon size={14} />
                  <span>{t("loop.create.open")}</span>
                </Button>
              </div>
              {backlog.total === 0 ? (
                <div data-slot="loop-list-empty">
                  <p>{t(filtered ? "loop.filter.empty" : "loop.backlog.empty")}</p>
                  {filtered && boardFilteredCount > 0 ? (
                    <Button
                      data-variant="outline"
                      data-kind="loop-switch-board"
                      onClick={() => switchSubView("board")}
                    >
                      {t("loop.board.matchesOnBoard", { count: boardFilteredCount })}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <>
                  {backlog.pending.length > 0 ? (
                    <section data-slot="loop-backlog-pending" aria-label={t("loop.pending")}>
                      <header data-slot="loop-section-head">
                        <span data-slot="loop-pending-dot" aria-hidden="true" />
                        <h3>{t("loop.pending")}</h3>
                        <span data-slot="loop-column-count">{backlog.pending.length}</span>
                      </header>
                      <ul data-slot="loop-tickets">
                        {backlog.pending.map((ticket) => (
                          <PendingBacklogCard
                            key={ticket.identifier}
                            ticket={ticket}
                            act={act}
                            busyAction={busyAction}
                            active={openIdentifier === ticket.identifier}
                            onOpen={openTicket}
                            onChat={chat}
                          />
                        ))}
                      </ul>
                    </section>
                  ) : null}

                  {backlog.groups.map((group) => {
                    const key = `backlog:${group.key}`;
                    const open = groupIsOpen(key, true);
                    return (
                      <BacklogEpicSection
                        key={group.key}
                        group={group}
                        open={open}
                        openIdentifier={openIdentifier}
                        act={act}
                        busyAction={busyAction}
                        onToggle={() => setGroupOpen(key, true, !open)}
                        onOpen={openTicket}
                        onChat={chat}
                      />
                    );
                  })}

                  {backlog.loose.length > 0 ? (
                    backlog.groups.length > 0 ? (
                      <section
                        data-slot="loop-backlog-group"
                        data-key={LOOSE_LANE}
                        aria-label={t("loop.lane.other")}
                      >
                        <LaneBar
                          laneKey={LOOSE_LANE}
                          toggleId={t("loop.lane.other")}
                          open={looseOpen}
                          onToggle={() => setGroupOpen(`backlog:${LOOSE_LANE}`, true, !looseOpen)}
                          facts={<span data-slot="loop-column-count">{backlog.loose.length}</span>}
                        />
                        {looseOpen ? (
                          <PagedRowList
                            tickets={backlog.loose}
                            openIdentifier={openIdentifier}
                            act={act}
                            busyAction={busyAction}
                            onOpen={openTicket}
                            onChat={chat}
                          />
                        ) : null}
                      </section>
                    ) : (
                      <PagedRowList
                        tickets={backlog.loose}
                        openIdentifier={openIdentifier}
                        act={act}
                        busyAction={busyAction}
                        onOpen={openTicket}
                        onChat={chat}
                      />
                    )
                  ) : null}
                </>
              )}
            </div>
          </section>
        ) : (
          <section data-slot="loop-epics-view" aria-label={t("loop.board.view.epics")}>
            <div data-slot="loop-backlog-inner">
              {epics.length === 0 ? (
                <div data-slot="loop-list-empty">
                  <p>{t(filtered ? "loop.filter.empty" : "loop.epics.empty")}</p>
                  {filtered && (boardFilteredCount > 0 || backlog.total > 0) ? (
                    <Button
                      data-variant="outline"
                      data-kind={
                        boardFilteredCount > 0 ? "loop-switch-board" : "loop-switch-backlog"
                      }
                      onClick={() => switchSubView(boardFilteredCount > 0 ? "board" : "backlog")}
                    >
                      {t(
                        boardFilteredCount > 0
                          ? "loop.board.matchesOnBoard"
                          : "loop.board.matchesInBacklog",
                        { count: boardFilteredCount > 0 ? boardFilteredCount : backlog.total },
                      )}
                    </Button>
                  ) : null}
                </div>
              ) : (
                epics.map((epic) => {
                  const key = `epic:${epic.key}`;
                  const defaultOpen = laneOpenByDefault(epic);
                  const open = groupIsOpen(key, defaultOpen);
                  return (
                    <EpicCard
                      key={epic.key}
                      epic={epic}
                      columns={orderedAllColumns}
                      open={open}
                      openIdentifier={openIdentifier}
                      act={act}
                      busyAction={busyAction}
                      onToggle={() => setGroupOpen(key, defaultOpen, !open)}
                      onOpen={openTicket}
                      onChat={chat}
                    />
                  );
                })
              )}
            </div>
          </section>
        )}
      </CardChatBusy.Provider>

      {drawer}
      <CreateTicketDialog
        projectKey={projectKey}
        open={creating}
        onClose={() => setCreating(false)}
      />
    </div>
  );
}
