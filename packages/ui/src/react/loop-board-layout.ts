import type { LoopBoardColumn, LoopTicket } from "../api.ts";

export const BOARD_SUB_VIEWS = ["board", "backlog", "epics"] as const;
export type BoardSubView = (typeof BOARD_SUB_VIEWS)[number];

/** Priority names in the order they rank; a ticket with none (or an unknown one) ranks last. */
const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
export const priorityRank = (p: string | null): number => PRIORITY_RANK[p ?? ""] ?? 4;

export const byPriority = (list: readonly LoopTicket[]): LoopTicket[] =>
  [...list].sort((x, y) => priorityRank(x.priority) - priorityRank(y.priority));

const STATE_ORDER: Record<string, number> = {
  backlog: 0,
  unstarted: 1,
  started: 2,
  completed: 4,
  canceled: 5,
};
// A state this board does not know sits with the open columns, after the started ones.
const stateOrder = (stateType: string): number => STATE_ORDER[stateType] ?? 3;

/** Columns left to right, the way a ticket travels: backlog, unstarted, started, completed, canceled; the server's order within each. */
export const orderColumns = (columns: readonly LoopBoardColumn[]): LoopBoardColumn[] =>
  columns
    .map((column, index) => ({ column, index }))
    .sort(
      (a, b) =>
        stateOrder(a.column.stateType) - stateOrder(b.column.stateType) || a.index - b.index,
    )
    .map((x) => x.column);

/** Identifiers of every ticket that another ticket on the board names as its parent. */
export const parentsOf = (columns: readonly LoopBoardColumn[]): ReadonlySet<string> => {
  const parents = new Set<string>();
  for (const c of columns) {
    for (const tk of c.tickets) if (tk.parent) parents.add(tk.parent.identifier);
  }
  return parents;
};

/** Leaf tickets of a board column (parent Epic containers are shown in Epics and Backlog groups, not as column cards). */
export const boardColumnTickets = (
  column: LoopBoardColumn,
  parents: ReadonlySet<string>,
): LoopTicket[] => {
  const leaves = column.tickets.filter((tk) => !parents.has(tk.identifier));
  if (column.stateType === "completed" || column.stateType === "canceled") return leaves;
  return byPriority(leaves);
};

/**
 * Columns shown on the active execution `Board` view (left to right):
 * - Backlog lives in its own `Backlog` view, never squeezing the active columns.
 * - The four standard pipeline columns — primary queue (first `unstarted`, e.g. Todo), primary progress
 *   (`role === "progress"` or first unroled `started`), review (`role === "review"`), and primary completed (first
 *   `completed`, e.g. Done) — stay visible so the workflow reads end-to-end even when a stage has 0 cards.
 * - Exception and archive columns (later `unstarted` like Paused, `blocked`, extra `started`/`completed`, `canceled`)
 *   appear only while they hold leaf cards (or `more`).
 */
export const visibleBoardColumns = (
  columns: readonly LoopBoardColumn[],
  parents: ReadonlySet<string> = parentsOf(columns),
): LoopBoardColumn[] => {
  const firstUnstartedId = columns.find((c) => c.stateType === "unstarted")?.id;
  const firstCompletedId = columns.find((c) => c.stateType === "completed")?.id;
  const hasExplicitProgress = columns.some(
    (c) => c.stateType === "started" && c.role === "progress",
  );
  const firstStartedId = hasExplicitProgress
    ? undefined
    : columns.find((c) => c.stateType === "started" && (c.role == null || c.role === undefined))
        ?.id;

  return orderColumns(columns).filter((c) => {
    if (c.stateType === "backlog") return false;
    if (c.id === firstUnstartedId || c.id === firstCompletedId) return true;
    if (
      c.stateType === "started" &&
      (c.role === "progress" || c.role === "review" || c.id === firstStartedId)
    ) {
      return true;
    }
    const count = c.tickets.reduce((n, tk) => n + (parents.has(tk.identifier) ? 0 : 1), 0);
    return count > 0 || c.more === true;
  });
};

export type Progress = { done: number; total: number };

/**
 * `parent identifier -> done/total` over every column of the board: a child in a completed column is done, one in a
 * canceled column is not counted. Parents with nothing left to count are left out.
 */
export const parentProgress = (
  columns: readonly LoopBoardColumn[],
): ReadonlyMap<string, Progress> => {
  const map = new Map<string, Progress>();
  for (const c of columns) {
    if (c.stateType === "canceled") continue;
    for (const tk of c.tickets) {
      const parent = tk.parent?.identifier;
      if (parent === undefined) continue;
      const p = map.get(parent) ?? { done: 0, total: 0 };
      p.total += 1;
      if (c.stateType === "completed") p.done += 1;
      map.set(parent, p);
    }
  }
  return map;
};

/** The head of a lane or group: a ticket some other ticket on the board names as its parent. */
export type LaneHead = {
  identifier: string;
  title: string;
  /** The head's own ticket, when it is on the board; absent for a parent the board did not send. */
  ticket?: LoopTicket;
};

/** The key of the lane that holds the tickets with no parent. */
export const LOOSE_LANE = "";

/** One parent group across the board (or `LOOSE_LANE` for parentless tickets). */
export type Lane = {
  /** The head's identifier, or `LOOSE_LANE`. */
  key: string;
  head: LaneHead | undefined;
  /** `column id -> the lane's tickets in it`, in the order they are shown. A head is not in its own cells. */
  cells: ReadonlyMap<number, LoopTicket[]>;
  progress: Progress | undefined;
  /** How close to being worked on: 0 started, 1 queued or awaiting approval, 2 backlog, 3 nothing left open. */
  rank: number;
};

const rankOf = (stateType: string, ticket: LoopTicket): number =>
  stateType === "started"
    ? 0
    : stateType === "unstarted" || ticket.pending !== undefined
      ? 1
      : stateType === "completed" || stateType === "canceled"
        ? 3
        : 2;

/**
 * Groups every ticket on the board by parent Epic (`LOOSE_LANE` for tickets without a parent), ordered by closeness
 * to active work (`rank`), then head priority.
 */
export const boardLanes = (columns: readonly LoopBoardColumn[]): Lane[] => {
  const progress = parentProgress(columns);
  const parents = parentsOf(columns);
  type Draft = {
    key: string;
    head: LaneHead | undefined;
    cells: Map<number, LoopTicket[]>;
    rank: number;
    seen: number;
  };
  const drafts = new Map<string, Draft>();
  const lane = (key: string, head: LaneHead | undefined): Draft => {
    let d = drafts.get(key);
    if (d === undefined) {
      d = { key, head, cells: new Map(), rank: 3, seen: drafts.size };
      drafts.set(key, d);
    }
    return d;
  };
  for (const c of columns) {
    for (const tk of c.tickets) {
      const rank = rankOf(c.stateType, tk);
      if (parents.has(tk.identifier)) {
        const d = lane(tk.identifier, { identifier: tk.identifier, title: tk.title });
        d.head = { identifier: tk.identifier, title: tk.title, ticket: tk };
        d.rank = Math.min(d.rank, rank);
        continue;
      }
      const d = tk.parent
        ? lane(tk.parent.identifier, { identifier: tk.parent.identifier, title: tk.parent.title })
        : lane(LOOSE_LANE, undefined);
      d.rank = Math.min(d.rank, rank);
      const cell = d.cells.get(c.id) ?? [];
      cell.push(tk);
      d.cells.set(c.id, cell);
    }
  }
  for (const c of columns) {
    if (c.stateType === "completed" || c.stateType === "canceled") continue;
    for (const d of drafts.values()) {
      const cell = d.cells.get(c.id);
      if (cell === undefined) continue;
      const sorted = byPriority(cell);
      d.cells.set(
        c.id,
        c.stateType === "backlog"
          ? [
              ...sorted.filter((t) => t.pending !== undefined),
              ...sorted.filter((t) => t.pending === undefined),
            ]
          : sorted,
      );
    }
  }
  const headRank = (d: Draft) => (d.head ? priorityRank(d.head.ticket?.priority ?? null) : 5);
  return [...drafts.values()]
    .sort((a, b) => a.rank - b.rank || headRank(a) - headRank(b) || a.seen - b.seen)
    .map((d) => ({
      key: d.key,
      head: d.head,
      cells: d.cells,
      progress: d.head ? progress.get(d.key) : undefined,
      rank: d.rank,
    }));
};

/** A lane or Epic opens by itself while it has anything left to do. */
export const laneOpenByDefault = (lane: Pick<Lane, "rank">): boolean => lane.rank < 3;

/**
 * Keeps the lanes a filter lets through. A lane stays when its head or any child matches; a matching head keeps all
 * its children, otherwise only the matching ones stay.
 */
export const filterLanes = (
  lanes: readonly Lane[],
  matches: (ticket: LoopTicket) => boolean,
): Lane[] => {
  const out: Lane[] = [];
  for (const lane of lanes) {
    const head =
      lane.head === undefined
        ? undefined
        : (lane.head.ticket ?? {
            identifier: lane.head.identifier,
            title: lane.head.title,
            priority: null,
            column: "",
          });
    if (head !== undefined && matches(head)) {
      out.push(lane);
      continue;
    }
    const cells = new Map<number, LoopTicket[]>();
    for (const [id, tickets] of lane.cells) {
      const kept = tickets.filter(matches);
      if (kept.length > 0) cells.set(id, kept);
    }
    if (cells.size > 0) out.push({ ...lane, cells });
  }
  return out;
};

/** How many cards the lanes hold in a column: a lane's head is not a card. */
export const columnCards = (lanes: readonly Lane[], columnId: number): number =>
  lanes.reduce((n, lane) => n + (lane.cells.get(columnId)?.length ?? 0), 0);

export type BacklogEpicGroup = {
  key: string;
  head: LaneHead;
  /** Non-pending Backlog children of this Epic, sorted by priority. */
  tickets: LoopTicket[];
  /** Done/total across the whole board. */
  progress: Progress | undefined;
};

export type BacklogSections = {
  /** All Backlog tickets awaiting approval, sorted by priority and pinned at the top. */
  pending: LoopTicket[];
  /** Epics that have Backlog children, sorted by Epic priority. */
  groups: BacklogEpicGroup[];
  /** Parentless non-pending Backlog tickets, sorted by priority. */
  loose: LoopTicket[];
  /** Total leaf Backlog tickets across `pending`, `groups` and `loose`. */
  total: number;
};

/**
 * Organizes Backlog columns for the full-width `Backlog` view:
 * 1. `pending` (awaiting approval) pinned at the top as spacious approval cards;
 * 2. `groups` (Epics with remaining Backlog children, each showing overall board progress);
 * 3. `loose` (parentless Backlog tickets).
 */
export const backlogSections = (
  columns: readonly LoopBoardColumn[],
  matches?: (ticket: LoopTicket) => boolean,
): BacklogSections => {
  const progress = parentProgress(columns);
  const parents = parentsOf(columns);
  const parentTickets = new Map<string, LoopTicket>();
  for (const c of columns) {
    for (const tk of c.tickets) {
      if (parents.has(tk.identifier)) parentTickets.set(tk.identifier, tk);
    }
  }

  const backlogTickets = columns
    .filter((c) => c.stateType === "backlog")
    .flatMap((c) => c.tickets)
    .filter((tk) => !parents.has(tk.identifier));

  const pendingAll = byPriority(backlogTickets.filter((tk) => tk.pending !== undefined));
  const epicMatches = (parent: { identifier: string; title: string }): boolean => {
    if (!matches) return true;
    const headTicket = parentTickets.get(parent.identifier) ?? {
      identifier: parent.identifier,
      title: parent.title,
      priority: null,
      column: "Backlog",
    };
    return matches(headTicket);
  };
  const pending = matches
    ? pendingAll.filter((tk) => matches(tk) || (tk.parent != null && epicMatches(tk.parent)))
    : pendingAll;

  const byEpic = new Map<string, { head: LaneHead; tickets: LoopTicket[]; seen: number }>();
  const looseAll: LoopTicket[] = [];

  for (const tk of backlogTickets) {
    if (tk.pending !== undefined) continue;
    if (tk.parent) {
      const key = tk.parent.identifier;
      let g = byEpic.get(key);
      if (g === undefined) {
        const headTicket = parentTickets.get(key);
        g = {
          head:
            headTicket !== undefined
              ? { identifier: key, title: headTicket.title, ticket: headTicket }
              : { identifier: key, title: tk.parent.title },
          tickets: [],
          seen: byEpic.size,
        };
        byEpic.set(key, g);
      }
      g.tickets.push(tk);
    } else {
      looseAll.push(tk);
    }
  }

  const groups: BacklogEpicGroup[] = [...byEpic.values()]
    .sort(
      (a, b) =>
        priorityRank(a.head.ticket?.priority ?? null) -
          priorityRank(b.head.ticket?.priority ?? null) || a.seen - b.seen,
    )
    .flatMap((g) => {
      const sorted = byPriority(g.tickets);
      if (!matches) {
        return [
          {
            key: g.head.identifier,
            head: g.head,
            tickets: sorted,
            progress: progress.get(g.head.identifier),
          },
        ];
      }
      const headProbe: LoopTicket = g.head.ticket ?? {
        identifier: g.head.identifier,
        title: g.head.title,
        priority: null,
        column: "Backlog",
      };
      const kept = matches(headProbe) ? sorted : sorted.filter(matches);
      if (kept.length === 0) return [];
      return [
        {
          key: g.head.identifier,
          head: g.head,
          tickets: kept,
          progress: progress.get(g.head.identifier),
        },
      ];
    });

  const sortedLoose = byPriority(looseAll);
  const loose = matches ? sortedLoose.filter(matches) : sortedLoose;
  const total = pending.length + groups.reduce((n, g) => n + g.tickets.length, 0) + loose.length;

  return { pending, groups, loose, total };
};

export type EpicChildItem = {
  ticket: LoopTicket;
  column: LoopBoardColumn;
};

export type EpicSummary = {
  key: string;
  head: LaneHead;
  progress: Progress | undefined;
  rank: number;
  columnCounts: { column: LoopBoardColumn; count: number }[];
  children: EpicChildItem[];
};

const EPIC_CHILD_STATE_ORDER: Record<string, number> = {
  started: 0,
  unstarted: 1,
  backlog: 2,
  completed: 4,
  canceled: 5,
};
const epicChildStateOrder = (stateType: string): number => EPIC_CHILD_STATE_ORDER[stateType] ?? 3;

/**
 * All Epics on the board for the `Epics` view: ordered by closeness to active work (`rank`), each with its overall
 * `done/total` progress, per-column counts, and children ordered with active work first (`started` -> `Todo` -> `Backlog` -> `Done`).
 */
export const boardEpics = (
  columns: readonly LoopBoardColumn[],
  matches?: (ticket: LoopTicket) => boolean,
): EpicSummary[] => {
  const orderedCols = orderColumns(columns);
  const colById = new Map(columns.map((c) => [c.id, c]));
  const rawLanes = boardLanes(columns).filter((l) => l.head !== undefined);
  const lanes = matches ? filterLanes(rawLanes, matches) : rawLanes;

  const childCols = [...columns]
    .map((column, index) => ({ column, index }))
    .sort(
      (a, b) =>
        epicChildStateOrder(a.column.stateType) - epicChildStateOrder(b.column.stateType) ||
        a.index - b.index,
    )
    .map((x) => x.column);

  return lanes.map((lane) => {
    const head = lane.head as LaneHead;
    const columnCounts = orderedCols.flatMap((c) => {
      const count = lane.cells.get(c.id)?.length ?? 0;
      return count > 0 ? [{ column: c, count }] : [];
    });
    const children: EpicChildItem[] = [];
    for (const c of childCols) {
      const col = colById.get(c.id) ?? c;
      for (const ticket of lane.cells.get(c.id) ?? []) {
        children.push({ ticket, column: col });
      }
    }
    return {
      key: lane.key,
      head,
      progress: lane.progress,
      rank: lane.rank,
      columnCounts,
      children,
    };
  });
};
