import { expect, test } from "bun:test";
import type { DocThread } from "../src/api.ts";
import { byPlace } from "../src/doc/sort.ts";

const thread = (
  id: string,
  line: number,
  column: number,
  extra: { lost?: boolean; at?: string } = {},
): DocThread => ({
  id,
  resolved: false,
  anchor: {
    startLine: line,
    startColumn: column,
    endLine: line,
    endColumn: column + 1,
    quote: "x",
    lost: extra.lost ?? false,
  },
  comments: [
    {
      id: `${id}-1`,
      author: "a",
      authorKind: "human",
      text: "t",
      timestamp: extra.at ?? "2026-01-01T00:00:00Z",
    },
  ],
});

test("threads go in the order of their text, not of when they were made", () => {
  const sorted = byPlace([
    thread("c", 9, 0),
    thread("a", 2, 5),
    thread("b", 2, 9),
    thread("z", 1, 0),
  ]);
  expect(sorted.map((t) => t.id)).toEqual(["z", "a", "b", "c"]);
});

test("two about the same place go in the order they were made, and those whose text is gone come last", () => {
  const sorted = byPlace([
    thread("late", 3, 0, { at: "2026-01-02T00:00:00Z" }),
    thread("gone", 1, 0, { lost: true }),
    thread("early", 3, 0, { at: "2026-01-01T00:00:00Z" }),
  ]);
  expect(sorted.map((t) => t.id)).toEqual(["early", "late", "gone"]);
});

test("the list given is not changed", () => {
  const given = [thread("b", 5, 0), thread("a", 1, 0)];
  byPlace(given);
  expect(given.map((t) => t.id)).toEqual(["b", "a"]);
});
