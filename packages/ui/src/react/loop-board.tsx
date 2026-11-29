import { Button } from "@ui-sdk/react/button";
import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "@ui-sdk/react/menu";
import {
  type CSSProperties,
  createContext,
  type RefObject,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { LoopAction, LoopBoardAnswer, LoopBoardColumn, LoopTicket } from "../api.ts";
import { useI18n } from "./i18n.tsx";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ErrorCircleIcon,
  MessageIcon,
  RefreshIcon,
} from "./icons.tsx";
import {
  boardLanes,
  columnCards,
  filterLanes,
  foldedByDefault,
  type Lane,
  laneOpenByDefault,
  orderColumns,
} from "./loop-board-layout.ts";
import { GraphProgress } from "./loop-graph.tsx";
import { BoardAlerts, type RetryIntents } from "./loop-notices.tsx";
import {
  type Act,
  ColumnAge,
  PRIORITIES,
  PriorityBadge,
  TicketActions,
  TicketStage,
  useTicketDrawer,
} from "./loop-ticket.tsx";
import { SearchField } from "./search-field.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";

type PriorityFilter = "all" | (typeof PRIORITIES)[number];

/** A cell of one-line rows (Backlog, Done) opens on this many and shows this many more at a time. */
const CELL_PAGE = 20;

/** A lane's place among the board's rows, read by the stylesheet. */
const laneRow = (index: number) => ({ "--loop-lane": index }) as CSSProperties;

type BoardView = {
  projectKey: string;
  columns: ReadonlyMap<number, boolean>;
  /** Lanes a person opened or shut by hand; the rest follow `laneOpenByDefault`. */
  lanes: ReadonlyMap<string, boolean>;
  /** Lanes a person opened or shut by hand while a filter was on; forgotten when the filter clears. */
  filterLanes: ReadonlyMap<string, boolean>;
};

/** True while a card Chat is starting: every card's Chat button waits, like the drawer's does. */
const CardChatBusy = createContext(false);

function TicketCard({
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
  const chatBusy = useContext(CardChatBusy);
  const isPending = ticket.pending !== undefined;
  // The server's own list of what can be done; an older server says nothing, so a waiting ticket keeps its Approve.
  const cardActions: LoopAction[] = ticket.actions ?? (isPending ? ["approve"] : []);
  const canChat = ticket.chat === "new";
  const eligibility = ticket.eligibility;
  const showAge = ticket.statusSince != null && ticket.phase === undefined;
  const hasFooter =
    ticket.phase !== undefined ||
    showAge ||
    eligibility?.ok === true ||
    cardActions.length > 0 ||
    canChat ||
    ticket.graph !== undefined;
  // The title button stretches over the whole card (CSS), so clicking anywhere on the card opens the drawer;
  // the checkbox and action buttons sit above it, so pressing them does not open it.
  return (
    <li
      data-slot="loop-ticket"
      data-id={ticket.identifier}
      data-pending={isPending ? "" : undefined}
      data-active={active ? "" : undefined}
    >
      <div data-slot="loop-ticket-head">
        <span data-slot="loop-ticket-lead">
          <span data-slot="loop-ticket-id">{ticket.identifier}</span>
          {ticket.type ? <span data-slot="loop-ticket-type">{ticket.type}</span> : null}
        </span>
        <span data-slot="loop-ticket-badges">
          {isPending ? (
            <span data-slot="loop-pending-badge">
              <span data-slot="loop-pending-dot" aria-hidden="true" />
              {t("loop.pending")}
            </span>
          ) : (
            <PriorityBadge priority={ticket.priority} />
          )}
        </span>
      </div>
      <button
        type="button"
        data-slot="loop-ticket-title"
        title={ticket.title}
        onClick={() => onOpen(ticket.identifier)}
      >
        <span data-slot="loop-ticket-text">{ticket.title}</span>
      </button>
      {ticket.pending?.reason ? (
        <p data-slot="loop-pending-reason">{ticket.pending.reason}</p>
      ) : null}
      {eligibility?.ok === false && eligibility.summary ? (
        <p data-slot="loop-eligibility" data-ok="false">
          <span data-slot="loop-eligibility-dot" aria-hidden="true" />
          {eligibility.summary}
        </p>
      ) : null}
      {hasFooter ? (
        <div data-slot="loop-ticket-foot">
          <span data-slot="loop-ticket-foot-meta">
            {isPending ? <PriorityBadge priority={ticket.priority} /> : null}
            {ticket.phase ? <TicketStage phase={ticket.phase} /> : null}
            {showAge && ticket.statusSince ? <ColumnAge since={ticket.statusSince} /> : null}
            {eligibility?.ok === true ? (
              <span data-slot="loop-eligibility" data-ok="true" title={t("loop.eligibility.ready")}>
                <span data-slot="loop-eligibility-dot" aria-hidden="true" />
                {t("loop.eligibility.ready")}
              </span>
            ) : null}
            {ticket.graph ? <GraphProgress graph={ticket.graph} /> : null}
          </span>
          {cardActions.length > 0 || canChat ? (
            <span data-slot="loop-ticket-controls">
              <TicketActions
                ticket={{ ...ticket, actions: cardActions }}
                act={act}
                busyAction={busyAction}
                surface="card"
                quick={isPending}
              />
              {canChat ? (
                <Button
                  data-variant="ghost"
                  data-kind="loop-card-chat"
                  disabled={chatBusy}
                  data-busy={chatBusy ? "" : undefined}
                  aria-label={`${t("loop.chat.cardStart")} ${ticket.identifier}`}
                  onClick={() => onChat(ticket.identifier)}
                >
                  <MessageIcon size={12} />
                  <span>{t("loop.chat.cardStart")}</span>
                </Button>
              ) : null}
            </span>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** A ring that fills as a lane's tickets are done. */
function ProgressRing({ done, total }: { done: number; total: number }) {
  const length = 2 * Math.PI * 5;
  const part = total > 0 ? Math.min(1, done / total) : 0;
  return (
    <svg
      data-slot="loop-lane-ring"
      data-done={total > 0 && done >= total ? "" : undefined}
      width={14}
      height={14}
      viewBox="0 0 14 14"
      aria-hidden="true"
    >
      <circle data-part="track" cx={7} cy={7} r={5} fill="none" strokeWidth={2} />
      <circle
        data-part="value"
        cx={7}
        cy={7}
        r={5}
        fill="none"
        strokeWidth={2}
        strokeLinecap="round"
        strokeDasharray={`${length * part} ${length}`}
        transform="rotate(-90 7 7)"
      />
    </svg>
  );
}

/** A lane's head, across every column: the arrow folds it, the title opens the parent's drawer. */
function LaneHead({
  lane,
  index,
  open,
  columns,
  onToggle,
  onOpen,
}: {
  lane: Lane;
  index: number;
  open: boolean;
  /** The board's columns in display order, for what a folded lane says it holds. */
  columns: readonly LoopBoardColumn[];
  onToggle: () => void;
  onOpen: (identifier: string) => void;
}) {
  const { t } = useI18n();
  const { head, progress } = lane;
  const name = head?.identifier ?? t("loop.lane.other");
  // Where the parent itself is, once it has left Backlog (where a parent usually waits, so it goes unsaid).
  const headColumn = columns.find(
    (c) => c.name === head?.ticket?.column && c.stateType !== "backlog",
  )?.name;
  let waiting = head?.ticket?.pending !== undefined ? 1 : 0;
  for (const tickets of lane.cells.values())
    waiting += tickets.filter((tk) => tk.pending !== undefined).length;
  return (
    <div
      data-slot="loop-lane"
      data-key={lane.key}
      data-open={open ? "" : undefined}
      style={laneRow(index)}
    >
      <button
        type="button"
        data-slot="loop-group-toggle"
        aria-expanded={open}
        aria-label={t("loop.group.toggle", { id: name })}
        onClick={onToggle}
      >
        {open ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
      </button>
      {progress ? <ProgressRing done={progress.done} total={progress.total} /> : null}
      {head ? (
        <>
          <span data-slot="loop-ticket-id">{head.identifier}</span>
          {head.ticket?.type ? <span data-slot="loop-ticket-type">{head.ticket.type}</span> : null}
          <button
            type="button"
            data-slot="loop-group-title"
            title={head.title}
            onClick={() => onOpen(head.identifier)}
          >
            {head.title}
          </button>
        </>
      ) : (
        <span data-slot="loop-lane-name">{t("loop.lane.other")}</span>
      )}
      {waiting > 0 ? (
        <span data-slot="loop-pending-badge">
          <span data-slot="loop-pending-dot" aria-hidden="true" />
          {t("loop.pending")} {waiting}
        </span>
      ) : null}
      {head?.ticket ? <PriorityBadge priority={head.ticket.priority} /> : null}
      {headColumn !== undefined ? <span data-slot="loop-lane-fact">{headColumn}</span> : null}
      {head?.ticket?.phase ? <TicketStage phase={head.ticket.phase} /> : null}
      <span data-slot="loop-lane-facts">
        {open
          ? null
          : columns.map((c) => {
              const count = lane.cells.get(c.id)?.length ?? 0;
              return count > 0 ? (
                <span key={c.id} data-slot="loop-lane-fact">
                  {c.name} {count}
                </span>
              ) : null;
            })}
        {progress ? (
          <span data-slot="loop-group-progress">
            {t("loop.group.progress", { done: progress.done, total: progress.total })}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/** One lane's tickets in one column. Backlog and the finished columns are one-line rows; the rest are cards. */
function Cell({
  lane,
  index,
  tickets,
  density,
  openIdentifier,
  act,
  busyAction,
  onOpen,
  onChat,
}: {
  lane: Lane;
  index: number;
  tickets: readonly LoopTicket[];
  density: "row" | "card";
  openIdentifier?: string | undefined;
  act: Act;
  busyAction?: string | undefined;
  onOpen: (identifier: string) => void;
  onChat: (identifier: string) => void;
}) {
  const { t } = useI18n();
  const [limit, setLimit] = useState(density === "row" ? CELL_PAGE : Number.POSITIVE_INFINITY);
  const hidden = Math.max(0, tickets.length - limit);
  return (
    <div data-slot="loop-cell" data-lane={lane.key} data-density={density} style={laneRow(index)}>
      <ul data-slot="loop-tickets">
        {tickets.slice(0, limit).map((ticket) => (
          <TicketCard
            key={ticket.identifier}
            ticket={ticket}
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

function Column({
  column,
  place,
  lanes,
  laneOpen,
  ticketCount,
  totalCount,
  filtered,
  openIdentifier,
  collapsed,
  canHide,
  onFold,
  act,
  busyAction,
  onOpen,
  onChat,
}: {
  column: LoopBoardColumn;
  /** Its place among the columns, from 1. */
  place: number;
  lanes: readonly Lane[];
  laneOpen: (lane: Lane) => boolean;
  /** How many cards the column shows, and how many it has with no filter on. */
  ticketCount: number;
  totalCount: number;
  filtered: boolean;
  openIdentifier?: string | undefined;
  collapsed: boolean;
  /** An open column that starts folded can be folded again. */
  canHide: boolean;
  onFold: (fold: boolean) => void;
  act: Act;
  busyAction?: string | undefined;
  onOpen: (identifier: string) => void;
  onChat: (identifier: string) => void;
}) {
  const { t } = useI18n();
  const { id, name: title, stateType } = column;
  // The board may hold only the newest of a long column: the count then says there are more.
  const total = column.more ? `${totalCount}+` : `${totalCount}`;
  const countLabel = filtered && ticketCount !== totalCount ? `${ticketCount}/${total}` : total;
  const density =
    stateType === "backlog" || stateType === "completed" || stateType === "canceled"
      ? "row"
      : "card";
  return (
    <section
      data-slot="loop-column"
      data-collapsed={collapsed ? "" : undefined}
      data-column={id}
      data-state-type={stateType}
      data-role={column.role ?? undefined}
      aria-label={title}
      style={{ "--loop-column": place } as CSSProperties}
    >
      {collapsed ? (
        <button
          type="button"
          data-slot="loop-column-fold"
          aria-expanded={false}
          aria-label={t("loop.column.show", { name: title })}
          onClick={() => onFold(false)}
        >
          <span data-slot="loop-column-dot" aria-hidden="true" />
          <span data-slot="loop-column-title">{title}</span>
          <span data-slot="loop-column-count">{countLabel}</span>
        </button>
      ) : (
        <header data-slot="loop-column-head">
          <span data-slot="loop-column-dot" aria-hidden="true" />
          <h3 data-slot="loop-column-title">{title}</h3>
          <span data-slot="loop-column-count">{countLabel}</span>
          {canHide ? (
            <button
              type="button"
              data-slot="loop-column-hide"
              aria-expanded={true}
              aria-label={t("loop.column.hide", { name: title })}
              onClick={() => onFold(true)}
            >
              <ChevronRightIcon size={12} />
            </button>
          ) : null}
        </header>
      )}
      {lanes.map((lane, index) => {
        const tickets = lane.cells.get(id);
        if (tickets === undefined || tickets.length === 0 || !laneOpen(lane)) return null;
        // A folded column keeps a count in each lane (with one lane, its head already says it).
        if (collapsed && lanes.length < 2) return null;
        return collapsed ? (
          <span
            key={lane.key}
            data-slot="loop-cell-count"
            data-lane={lane.key}
            style={laneRow(index)}
          >
            {tickets.length}
          </span>
        ) : (
          <Cell
            key={lane.key}
            lane={lane}
            index={index}
            tickets={tickets}
            density={density}
            openIdentifier={openIdentifier}
            act={act}
            busyAction={busyAction}
            onOpen={onOpen}
            onChat={onChat}
          />
        );
      })}
    </section>
  );
}

/** The columns' places while the board is read: three columns with card skeletons. */
function BoardSkeleton() {
  const { t } = useI18n();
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

const MOVE_MS = 200;

/**
 * A ticket that changed column travels from where it was to where it is (200ms, transform and opacity only), so a
 * move a person asked for is seen to land. Nothing else is animated: filters, folds and reorders just redraw.
 */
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
  answer,
  openIdentifier,
  onOpen,
  onOpenConsole,
  onBack,
  onChatStarted,
}: {
  projectKey: string;
  answer: LoopBoardAnswer | "loading" | undefined;
  /** The ticket whose drawer is open, if any: it is the Loop's navigation state, not the board's. */
  openIdentifier: string | undefined;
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
  const columnsRef = useRef<HTMLDivElement>(null);
  useColumnMoves(columnsRef);
  const { drawer, act, busyAction, alert, clearProblem } = useTicketDrawer(
    projectKey,
    openIdentifier,
    onOpen,
    onBack,
    onChatStarted,
  );

  const [chatProblem, setChatProblem] = useState<string | undefined>();
  const [chatOrphan, setChatOrphan] = useState<
    { locationId: string; sessionId: string } | undefined
  >();
  const [chatBusy, setChatBusy] = useState(false);
  const chatBusyRef = useRef(false);
  const clearChatProblem = () => {
    setChatProblem(undefined);
    setChatOrphan(undefined);
  };
  // A notice from one project's board must not follow the person to another.
  const [chatProject, setChatProject] = useState(projectKey);
  if (chatProject !== projectKey) {
    setChatProject(projectKey);
    clearChatProblem();
  }
  const chat = async (identifier: string) => {
    // One conversation at a time: a double press or a press on a second card must not start another session.
    if (chatBusyRef.current) return;
    chatBusyRef.current = true;
    setChatBusy(true);
    clearChatProblem();
    try {
      const result = await store.chatAboutLoopTicket(projectKey, identifier, undefined, "card");
      if (result.kind === "failed") {
        setChatProblem(t(`loop.chat.fail.${result.reason}`));
        if (result.sessionId !== undefined && result.locationId !== undefined)
          setChatOrphan({ locationId: result.locationId, sessionId: result.sessionId });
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
    clearChatProblem();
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
    clearChatProblem();
    onOpen(identifier);
  };

  const columns =
    answer !== undefined && answer !== "loading" && answer.kind === "ok" ? answer.columns : [];
  // Columns left to right by state; other consumers (pending counts, ticket lookup) deliberately use server order.
  const displayColumns = useMemo(() => orderColumns(columns), [columns]);
  const folded = useMemo(() => foldedByDefault(columns), [columns]);
  const allLanes = useMemo(() => boardLanes(columns), [columns]);

  // What a person opened or folded by hand, for this project only: switching project starts over.
  const fresh = (key: string): BoardView => ({
    projectKey: key,
    columns: new Map(),
    lanes: new Map(),
    filterLanes: new Map(),
  });
  const [view, setView] = useState<BoardView>(() => fresh(projectKey));
  const mine = view.projectKey === projectKey ? view : fresh(projectKey);
  if (mine !== view) setView(mine);
  const isCollapsed = (id: number) => mine.columns.get(id) ?? folded.has(id);
  const setCollapsed = (id: number, collapsed: boolean) => {
    store.track("loop_board_expanded", { target: "column", expanded: !collapsed });
    // Back where it starts by itself, a column follows the board again (an empty review column opens when a ticket
    // enters it) instead of staying as it was last put.
    const next = new Map(mine.columns);
    if (collapsed === folded.has(id)) next.delete(id);
    else next.set(id, collapsed);
    setView({ ...mine, columns: next });
  };
  const laneIsOpen = (lane: Lane) =>
    filtered
      ? (mine.filterLanes.get(lane.key) ?? true)
      : (mine.lanes.get(lane.key) ?? laneOpenByDefault(lane));
  const setLaneOpen = (lane: Lane, open: boolean) => {
    if (open === laneIsOpen(lane)) return;
    store.track("loop_board_expanded", { target: "group", expanded: open });
    const key = filtered ? "filterLanes" : "lanes";
    setView({ ...mine, [key]: new Map(mine[key]).set(lane.key, open) });
  };

  if (answer === undefined || answer === "loading") return <BoardSkeleton />;
  if (answer.kind === "no_server")
    return (
      <div data-slot="loop-board-state">
        <StateBlock
          tone="away"
          title={t("loop.offline.title")}
          body={t("loop.offline.body")}
          action={{ label: t("loop.reload"), onAction: () => void refresh() }}
        />
      </div>
    );
  if (answer.kind === "unreachable")
    return (
      <div data-slot="loop-board-state">
        <StateBlock
          tone="error"
          title={t("loop.unreachable.title")}
          body={t("loop.unreachable.body")}
          action={{ label: t("loop.reload"), onAction: () => void refresh() }}
        />
      </div>
    );

  const q = query.trim().toLowerCase();
  const filtered = q !== "" || priority !== "all";
  if (!filtered && mine.filterLanes.size > 0) setView({ ...mine, filterLanes: new Map() });
  const matches = (tk: LoopTicket) => {
    if (priority !== "all" && tk.priority !== priority) return false;
    if (q === "") return true;
    return tk.identifier.toLowerCase().includes(q) || tk.title.toLowerCase().includes(q);
  };
  const lanes = filtered ? filterLanes(allLanes, matches) : allLanes;
  // A board with no parents on it is plain columns: the one lane has no head.
  const showHeads = lanes.some((lane) => lane.head !== undefined);
  const laneOpen = (lane: Lane) => !showHeads || laneIsOpen(lane);
  const allOpen = lanes.every(laneIsOpen);
  const setAllOpen = (open: boolean) => {
    store.track("loop_board_expanded", { target: "group", expanded: open });
    const key = filtered ? "filterLanes" : "lanes";
    const next = new Map(mine[key]);
    for (const lane of lanes) next.set(lane.key, open);
    setView({ ...mine, [key]: next });
  };
  const tracks = displayColumns
    .map((c) =>
      isCollapsed(c.id)
        ? "6rem"
        : c.stateType === "backlog"
          ? "minmax(20rem, 2fr)"
          : "minmax(14rem, 1fr)",
    )
    .join(" ");

  return (
    <div data-slot="loop-board" data-kind="loop-board">
      <div data-slot="loop-toolbar">
        <div data-slot="loop-toolbar-left">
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
          {showHeads ? (
            <Button
              data-variant="ghost"
              data-kind="loop-lanes-toggle"
              onClick={() => setAllOpen(!allOpen)}
            >
              {t(allOpen ? "loop.lanes.collapse" : "loop.lanes.expand")}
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
      {chatProblem !== undefined && openIdentifier === undefined ? (
        <div data-slot="loop-board-notice" data-tone="error" role="alert">
          <ErrorCircleIcon size={14} />
          <span>{chatProblem}</span>
          {chatOrphan !== undefined ? (
            <Button
              data-variant="outline"
              data-kind="loop-chat-open"
              onClick={() => {
                onChatStarted();
                void store.selectSession(chatOrphan.locationId, chatOrphan.sessionId);
              }}
            >
              {t("loop.chat.openMade")}
            </Button>
          ) : null}
          <Button
            data-variant="ghost"
            data-kind="loop-notice-dismiss"
            aria-label={t("notice.dismiss")}
            onClick={clearChatProblem}
          >
            <CloseIcon size={12} />
          </Button>
        </div>
      ) : null}
      <BoardAlerts
        projectKey={projectKey}
        notices={projectNotices}
        onRetryIntents={retryIntents}
        onOpenConsole={onOpenConsole}
        onOpen={(notice) => {
          store.track("loop_notice_opened", { kind: notice.kind, from: "board" });
          if (notice.session === null || !store.joinLoopSession(notice.session.id)) {
            if (notice.identifier !== null) openTicket(notice.identifier);
          }
        }}
      />
      <CardChatBusy.Provider value={chatBusy}>
        <div
          ref={columnsRef}
          data-slot="loop-columns"
          style={{ "--loop-tracks": tracks, "--loop-rows": lanes.length * 2 + 1 } as CSSProperties}
        >
          {showHeads
            ? lanes.map((lane, index) => (
                <LaneHead
                  key={lane.key}
                  lane={lane}
                  index={index}
                  open={laneIsOpen(lane)}
                  columns={displayColumns}
                  onToggle={() => setLaneOpen(lane, !laneIsOpen(lane))}
                  onOpen={openTicket}
                />
              ))
            : null}
          {displayColumns.map((c, index) => (
            <Column
              key={c.id}
              column={c}
              place={index + 1}
              lanes={lanes}
              laneOpen={laneOpen}
              ticketCount={columnCards(lanes, c.id)}
              totalCount={columnCards(allLanes, c.id)}
              filtered={filtered}
              openIdentifier={openIdentifier}
              collapsed={isCollapsed(c.id)}
              canHide={folded.has(c.id)}
              onFold={(fold) => setCollapsed(c.id, fold)}
              act={act}
              busyAction={busyAction}
              onOpen={openTicket}
              onChat={chat}
            />
          ))}
          {lanes.length === 0 ? (
            <p data-slot="loop-column-empty">
              {t(filtered ? "loop.filter.empty" : "loop.column.empty")}
            </p>
          ) : null}
        </div>
      </CardChatBusy.Provider>

      {drawer}
    </div>
  );
}
