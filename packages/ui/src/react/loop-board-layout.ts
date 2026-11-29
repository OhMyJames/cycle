import type { LoopBoardColumn, LoopTicket } from "../api.ts";

/** Priority names in the order they rank; a ticket with none (or an unknown one) ranks last. */
const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
export const priorityRank = (p: string | null): number => PRIORITY_RANK[p ?? ""] ?? 4;

const byPriority = (list: readonly LoopTicket[]): LoopTicket[] =>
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

/**
 * The ids of the columns that start folded: completed and canceled, every unstarted column after the first
 * (by position, like `columnRoleOf`; names are each project's own), and a review or blocked column with nothing in it.
 */
export const foldedByDefault = (columns: readonly LoopBoardColumn[]): ReadonlySet<number> => {
  const folded = new Set<number>();
  let unstarted = 0;
  for (const c of columns) {
    if (c.stateType === "completed" || c.stateType === "canceled") folded.add(c.id);
    else if (c.stateType === "unstarted" && unstarted++ > 0) folded.add(c.id);
    else if ((c.role === "review" || c.role === "blocked") && c.tickets.length === 0)
      folded.add(c.id);
  }
  return folded;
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

/** The head of a lane: a ticket some other ticket on the board names as its parent. */
export type LaneHead = {
  identifier: string;
  title: string;
  /** The head's own ticket, when it is on the board; absent for a parent the board did not send. */
  ticket?: LoopTicket;
};

/** The key of the lane that holds the tickets with no parent. */
export const LOOSE_LANE = "";

/** One row of the board: a parent and its children, laid out across the columns. */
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
 * The lanes of the board, every ticket in exactly one place. A ticket any other names as its parent heads a lane and is
 * not a card; its children sit in the lane under the column they are in; tickets with no parent share the last lane of
 * their rank. Lanes with work under way come first, then queued, then backlog, then finished; within a rank by the
 * head's priority. In a cell: awaiting approval first in Backlog, the server's order in Done and Canceled, priority elsewhere.
 */
export const boardLanes = (columns: readonly LoopBoardColumn[]): Lane[] => {
  const progress = parentProgress(columns);
  const parents = new Set<string>();
  for (const c of columns) {
    for (const tk of c.tickets) if (tk.parent) parents.add(tk.parent.identifier);
  }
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
        // A head stays a head, even when it has a parent itself.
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

/** A lane opens by itself while it has anything left to do. */
export const laneOpenByDefault = (lane: Lane): boolean => lane.rank < 3;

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
    // A parent the board did not send is still found by its number and title; it has no priority to match.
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

/** How many cards the lanes hold in a column: the number its head shows. A lane's head is not a card. */
export const columnCards = (lanes: readonly Lane[], columnId: number): number =>
  lanes.reduce((n, lane) => n + (lane.cells.get(columnId)?.length ?? 0), 0);
