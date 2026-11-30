import { expect, test } from "bun:test";
import { stageOf } from "../src/doc/stage.ts";
import type { Item } from "../src/model/index.ts";

const user = { kind: "user", id: "u", text: "comment", turn: 0 } as unknown as Item;
const tool = (toolKind: string | undefined, id = "t") =>
  ({ kind: "tool", id, toolKind, content: [], turn: 0 }) as unknown as Item;
const agent = { kind: "agent", id: "a", text: "words", turn: 0 } as unknown as Item;

test("with nothing done yet it only says it works: no stage is made up", () => {
  expect(stageOf([user], 0)).toBe("working");
  expect(stageOf([], -1)).toBe("working");
});

test("a call that looks at files is reading, one that changes them is editing, anything else is only working", () => {
  expect(stageOf([user, tool("read")], 0)).toBe("reading");
  expect(stageOf([user, tool("search")], 0)).toBe("reading");
  expect(stageOf([user, tool("edit")], 0)).toBe("editing");
  expect(stageOf([user, tool("delete")], 0)).toBe("editing");
  expect(stageOf([user, tool("execute")], 0)).toBe("working");
  expect(stageOf([user, tool(undefined)], 0)).toBe("working");
});

test("it is what was done last: reading after a change is not 'editing', and words after the calls are the reply", () => {
  expect(stageOf([user, tool("edit", "1"), tool("read", "2")], 0)).toBe("reading");
  expect(stageOf([user, tool("read"), agent], 0)).toBe("replying");
});

test("what came before the comment is not looked at", () => {
  expect(stageOf([tool("edit"), agent, user], 2)).toBe("working");
  expect(stageOf([tool("edit"), user, tool("read")], 1)).toBe("reading");
});
