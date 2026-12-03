import type { LoopBoardColumn, LoopTicket } from "../api.ts";

export const BOARD_SUB_VIEWS = ["board", "backlog", "epics"] as const;
export type BoardSubView = (typeof BOARD_SUB_VIEWS)[number];
export type Progress = { done: number; total: number };
export type LaneHead = { identifier: string; title: string; ticket?: LoopTicket };
export const LOOSE_LANE = "";
export type Lane = {
  key: string;
  head: LaneHead | undefined;
  cells: ReadonlyMap<number, LoopTicket[]>;
  progress: Progress | undefined;
  rank: number;
};
export type BacklogEpicGroup = {
  key: string;
  head: LaneHead;
  tickets: LoopTicket[];
  progress: Progress | undefined;
};
export type BacklogSections = {
  pending: LoopTicket[];
  groups: BacklogEpicGroup[];
  loose: LoopTicket[];
  total: number;
};
export type EpicChildItem = { ticket: LoopTicket; column: LoopBoardColumn };
export type EpicSummary = {
  key: string;
  head: LaneHead;
  progress: Progress | undefined;
  rank: number;
  columnCounts: { column: LoopBoardColumn; count: number }[];
  children: EpicChildItem[];
};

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
const EPIC_CHILD_ORDER: Record<string, number> = {
  started: 0,
  unstarted: 1,
  backlog: 2,
  completed: 4,
  canceled: 5,
};
const sortColumns = (cols: readonly LoopBoardColumn[], order: Record<string, number>) =>
  cols
    .map((c, i) => ({ c, i }))
    .sort((a, b) => (order[a.c.stateType] ?? 3) - (order[b.c.stateType] ?? 3) || a.i - b.i)
    .map((x) => x.c);

export const orderColumns = (columns: readonly LoopBoardColumn[]): LoopBoardColumn[] =>
  sortColumns(columns, STATE_ORDER);

export const parentsOf = (columns: readonly LoopBoardColumn[]): ReadonlySet<string> => {
  const parents = new Set<string>();
  for (const c of columns)
    for (const tk of c.tickets) if (tk.parent) parents.add(tk.parent.identifier);
  return parents;
};

export const boardColumnTickets = (
  column: LoopBoardColumn,
  parents: ReadonlySet<string>,
): LoopTicket[] => {
  const leaves = column.tickets.filter((tk) => !parents.has(tk.identifier));
  return column.stateType === "completed" || column.stateType === "canceled"
    ? leaves
    : byPriority(leaves);
};

export const visibleBoardColumns = (
  columns: readonly LoopBoardColumn[],
  parents: ReadonlySet<string> = parentsOf(columns),
): LoopBoardColumn[] => {
  const firstUnstarted = columns.find((c) => c.stateType === "unstarted")?.id;
  const firstCompleted = columns.find((c) => c.stateType === "completed")?.id;
  const hasProgress = columns.some((c) => c.stateType === "started" && c.role === "progress");
  const firstStarted = hasProgress
    ? undefined
    : columns.find((c) => c.stateType === "started" && c.role == null)?.id;
  return orderColumns(columns).filter((c) => {
    if (c.stateType === "backlog") return false;
    if (c.id === firstUnstarted || c.id === firstCompleted) return true;
    if (
      c.stateType === "started" &&
      (c.role === "progress" || c.role === "review" || c.id === firstStarted)
    )
      return true;
    return c.tickets.some((tk) => !parents.has(tk.identifier)) || c.more === true;
  });
};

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

const rankOf = (stateType: string, ticket: LoopTicket): number =>
  stateType === "started"
    ? 0
    : stateType === "unstarted" || ticket.pending !== undefined
      ? 1
      : stateType === "completed" || stateType === "canceled"
        ? 3
        : 2;

const probeHead = (head: LaneHead, column = ""): LoopTicket =>
  head.ticket ?? { identifier: head.identifier, title: head.title, priority: null, column };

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
  const getLane = (key: string, head: LaneHead | undefined): Draft => {
    let d = drafts.get(key);
    if (!d) {
      d = { key, head, cells: new Map(), rank: 3, seen: drafts.size };
      drafts.set(key, d);
    }
    return d;
  };
  for (const c of columns) {
    for (const tk of c.tickets) {
      const rank = rankOf(c.stateType, tk);
      if (parents.has(tk.identifier)) {
        const d = getLane(tk.identifier, { identifier: tk.identifier, title: tk.title });
        d.head = { identifier: tk.identifier, title: tk.title, ticket: tk };
        d.rank = Math.min(d.rank, rank);
        continue;
      }
      const d = tk.parent
        ? getLane(tk.parent.identifier, {
            identifier: tk.parent.identifier,
            title: tk.parent.title,
          })
        : getLane(LOOSE_LANE, undefined);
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
      if (!cell) continue;
      const sorted = byPriority(cell);
      d.cells.set(
        c.id,
        c.stateType === "backlog"
          ? [...sorted.filter((t) => t.pending !== undefined), ...sorted.filter((t) => !t.pending)]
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

export const laneOpenByDefault = (lane: Pick<Lane, "rank">): boolean => lane.rank < 3;

export const filterLanes = (
  lanes: readonly Lane[],
  matches: (ticket: LoopTicket) => boolean,
): Lane[] =>
  lanes.flatMap((lane) => {
    if (lane.head !== undefined && matches(probeHead(lane.head))) return [lane];
    const cells = new Map<number, LoopTicket[]>();
    for (const [id, tickets] of lane.cells) {
      const kept = tickets.filter(matches);
      if (kept.length > 0) cells.set(id, kept);
    }
    return cells.size > 0 ? [{ ...lane, cells }] : [];
  });

export const columnCards = (lanes: readonly Lane[], columnId: number): number =>
  lanes.reduce((n, lane) => n + (lane.cells.get(columnId)?.length ?? 0), 0);

export const backlogSections = (
  columns: readonly LoopBoardColumn[],
  matches?: (ticket: LoopTicket) => boolean,
): BacklogSections => {
  const progress = parentProgress(columns);
  const parents = parentsOf(columns);
  const parentTickets = new Map<string, LoopTicket>();
  for (const c of columns)
    for (const tk of c.tickets)
      if (parents.has(tk.identifier)) parentTickets.set(tk.identifier, tk);
  const backlogTickets = columns
    .filter((c) => c.stateType === "backlog")
    .flatMap((c) => c.tickets)
    .filter((tk) => !parents.has(tk.identifier));
  const headFor = (p: { identifier: string; title: string }): LaneHead => {
    const ticket = parentTickets.get(p.identifier);
    return ticket ? { identifier: p.identifier, title: ticket.title, ticket } : { ...p };
  };
  const pendingAll = byPriority(backlogTickets.filter((tk) => tk.pending !== undefined));
  const pending = matches
    ? pendingAll.filter(
        (tk) =>
          matches(tk) || (tk.parent != null && matches(probeHead(headFor(tk.parent), "Backlog"))),
      )
    : pendingAll;
  const byEpic = new Map<string, { head: LaneHead; tickets: LoopTicket[]; seen: number }>();
  const looseAll: LoopTicket[] = [];
  for (const tk of backlogTickets) {
    if (tk.pending !== undefined) continue;
    if (!tk.parent) {
      looseAll.push(tk);
      continue;
    }
    const key = tk.parent.identifier;
    let g = byEpic.get(key);
    if (!g) {
      g = { head: headFor(tk.parent), tickets: [], seen: byEpic.size };
      byEpic.set(key, g);
    }
    g.tickets.push(tk);
  }
  const groups: BacklogEpicGroup[] = [...byEpic.values()]
    .sort(
      (a, b) =>
        priorityRank(a.head.ticket?.priority ?? null) -
          priorityRank(b.head.ticket?.priority ?? null) || a.seen - b.seen,
    )
    .flatMap((g) => {
      const sorted = byPriority(g.tickets);
      const kept =
        !matches || matches(probeHead(g.head, "Backlog")) ? sorted : sorted.filter(matches);
      return kept.length === 0
        ? []
        : [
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
  return {
    pending,
    groups,
    loose,
    total: pending.length + groups.reduce((n, g) => n + g.tickets.length, 0) + loose.length,
  };
};

export const boardEpics = (
  columns: readonly LoopBoardColumn[],
  matches?: (ticket: LoopTicket) => boolean,
): EpicSummary[] => {
  const orderedCols = orderColumns(columns);
  const childCols = sortColumns(columns, EPIC_CHILD_ORDER);
  const rawLanes = boardLanes(columns).filter((l) => l.head !== undefined);
  const lanes = matches ? filterLanes(rawLanes, matches) : rawLanes;
  return lanes.map((lane) => ({
    key: lane.key,
    head: lane.head as LaneHead,
    progress: lane.progress,
    rank: lane.rank,
    columnCounts: orderedCols.flatMap((column) => {
      const count = lane.cells.get(column.id)?.length ?? 0;
      return count > 0 ? [{ column, count }] : [];
    }),
    children: childCols.flatMap((column) =>
      (lane.cells.get(column.id) ?? []).map((ticket) => ({ ticket, column })),
    ),
  }));
};
