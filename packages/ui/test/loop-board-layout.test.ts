import { describe, expect, test } from "bun:test";
import type { LoopBoardColumn, LoopTicket } from "../src/api.ts";
import {
  boardLanes,
  columnCards,
  filterLanes,
  foldedByDefault,
  type Lane,
  LOOSE_LANE,
  laneOpenByDefault,
  orderColumns,
  parentProgress,
} from "../src/react/loop-board-layout.ts";

const tk = (identifier: string, extra: Partial<LoopTicket> = {}): LoopTicket => ({
  identifier,
  title: `title ${identifier}`,
  priority: null,
  column: "",
  ...extra,
});
const col = (id: number, stateType: string, tickets: LoopTicket[] = []): LoopBoardColumn => ({
  id,
  name: `c${id}`,
  stateType,
  tickets,
  more: false,
});
const child = (id: string, parent: string, extra: Partial<LoopTicket> = {}) =>
  tk(id, { parent: { identifier: parent, title: `title ${parent}` }, ...extra });
/** `key{column:ids;column:ids}` per lane, in order. */
const shape = (lanes: readonly Lane[]): string[] =>
  lanes.map(
    (lane) =>
      `${lane.key || "-"}{${[...lane.cells]
        .sort(([a], [b]) => a - b)
        .map(([id, tickets]) => `${id}:${tickets.map((t) => t.identifier).join(",")}`)
        .join(";")}}`,
  );

describe("columns", () => {
  const cols = [
    col(1, "backlog"),
    col(2, "unstarted"),
    col(3, "started"),
    col(4, "completed"),
    col(5, "started"),
    col(6, "unstarted"),
    col(7, "canceled"),
    col(8, "started"),
  ];
  test("orderColumns sorts by state and keeps server order within one", () => {
    expect(orderColumns(cols).map((c) => c.id)).toEqual([1, 2, 6, 3, 5, 8, 4, 7]);
  });
  test("foldedByDefault folds done, canceled and later unstarted columns", () => {
    expect([...foldedByDefault(cols)].sort()).toEqual([4, 6, 7]);
  });
  test("foldedByDefault folds a review or blocked column only while it is empty", () => {
    const withRoles: LoopBoardColumn[] = [
      { ...col(1, "started", [tk("a")]), role: "progress" },
      { ...col(2, "started"), role: "progress" },
      { ...col(3, "started"), role: "review" },
      { ...col(4, "started", [tk("b")]), role: "blocked" },
    ];
    expect([...foldedByDefault(withRoles)]).toEqual([3]);
  });
});

describe("parentProgress", () => {
  test("counts completed as done and ignores canceled", () => {
    const p = parentProgress([
      col(1, "backlog", [child("a", "E")]),
      col(2, "started", [child("b", "E")]),
      col(3, "completed", [child("c", "E"), child("d", "F")]),
      col(4, "canceled", [child("e", "E"), child("f", "G")]),
    ]);
    expect(p.get("E")).toEqual({ done: 1, total: 3 });
    expect(p.get("F")).toEqual({ done: 1, total: 1 });
    expect(p.has("G")).toBe(false);
  });
});

describe("boardLanes", () => {
  const columns = [
    col(1, "backlog", [
      tk("E", { priority: "low" }),
      child("e2", "E", { priority: "low" }),
      child("e1", "E", { priority: "high" }),
      child("ew", "E", { priority: "low", pending: { reason: "r" } }),
      tk("loose2", { priority: "low" }),
      tk("loose1", { priority: "urgent" }),
      tk("F", { priority: "urgent" }),
      child("f1", "F"),
      child("g1", "G"),
    ]),
    col(2, "unstarted", [child("f2", "F")]),
    col(3, "started", [child("g2", "G")]),
    col(4, "completed", [tk("D"), child("d2", "D"), child("d1", "D"), child("e0", "E")]),
  ];
  const lanes = boardLanes(columns);

  test("every ticket is in one place, and a head is not a card", () => {
    const seen = lanes.flatMap((lane) => [...lane.cells.values()].flat().map((t) => t.identifier));
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).not.toContain("E");
    expect(seen).not.toContain("D");
    expect(seen.length).toBe(columns.flatMap((c) => c.tickets).length - 3);
  });

  test("lanes with work under way come first, then queued or waiting, then backlog, then finished", () => {
    expect(shape(lanes)).toEqual([
      "G{1:g1;3:g2}",
      "F{1:f1;2:f2}",
      "E{1:ew,e1,e2;4:e0}",
      "-{1:loose1,loose2}",
      "D{4:d2,d1}",
    ]);
    expect(lanes.map((l) => l.rank)).toEqual([0, 1, 1, 2, 3]);
  });

  test("a parent the board did not send still heads a lane, without a ticket", () => {
    const g = lanes.find((l) => l.key === "G");
    expect(g?.head).toEqual({ identifier: "G", title: "title G" });
    expect(lanes.find((l) => l.key === "E")?.head?.ticket?.identifier).toBe("E");
    expect(lanes.find((l) => l.key === LOOSE_LANE)?.head).toBeUndefined();
  });

  test("a lane carries its parent's progress and opens while anything is left", () => {
    expect(lanes.find((l) => l.key === "E")?.progress).toEqual({ done: 1, total: 4 });
    expect(lanes.map(laneOpenByDefault)).toEqual([true, true, true, true, false]);
  });

  test("a head that has a parent itself stays a head", () => {
    const nested = boardLanes([col(1, "backlog", [tk("A"), child("B", "A"), child("c", "B")])]);
    expect(shape(nested)).toEqual(["A{}", "B{1:c}"]);
  });
});

describe("filterLanes", () => {
  const lanes = boardLanes([
    col(1, "backlog", [tk("E"), child("e1", "E"), child("e2", "E"), tk("x"), tk("y")]),
    col(2, "unstarted", [child("e3", "E")]),
  ]);
  const only =
    (...want: string[]) =>
    (t: LoopTicket) =>
      want.includes(t.identifier);

  test("a matching child keeps its lane with only the matches", () => {
    expect(shape(filterLanes(lanes, only("e3", "y")))).toEqual(["E{2:e3}", "-{1:y}"]);
  });
  test("a matching head keeps all its children", () => {
    expect(shape(filterLanes(lanes, only("E")))).toEqual(["E{1:e1,e2;2:e3}"]);
  });
  test("a parent the board did not send is found by its number, and keeps its children", () => {
    const orphans = boardLanes([col(1, "backlog", [child("c1", "P"), child("c2", "P"), tk("x")])]);
    expect(shape(filterLanes(orphans, only("P")))).toEqual(["P{1:c1,c2}"]);
  });
  test("columnCards counts what a column shows: a head is not a card, and a kept lane counts whole", () => {
    expect(columnCards(lanes, 1)).toBe(4);
    expect(columnCards(lanes, 2)).toBe(1);
    const kept = filterLanes(lanes, only("E"));
    expect(columnCards(kept, 1)).toBe(2);
    expect(columnCards(kept, 2)).toBe(1);
  });
  test("a lane with no match is gone", () => {
    expect(filterLanes(lanes, only("nothing"))).toEqual([]);
  });
});
