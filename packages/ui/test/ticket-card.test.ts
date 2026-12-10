import { expect, test } from "bun:test";
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { TICKET_CHANGED } from "@cycle/protocol";
import { DraftStore } from "../src/draft.ts";
import {
  applyUpdate,
  applyUpdates,
  blocksOf,
  emptyConversation,
  foldedBlocks,
  reduce,
} from "../src/model/index.ts";
import { AppStore } from "../src/store/index.ts";
import { fakeBridge } from "./fake-bridge.ts";

const ticketUpdate = (
  overrides: Partial<{
    kind: "created" | "updated";
    project: string;
    key: string;
    title: string;
    previousTitle: string;
    changedFields: ("title" | "body" | "priority" | "type")[];
    type: string;
    priority: string | null;
    previousPriority: string | null;
    updatedAt: string | null;
  }> = {},
): SessionUpdate =>
  ({
    sessionUpdate: TICKET_CHANGED,
    kind: "created",
    project: "CYC",
    key: "CYC-700",
    title: "Add board project chat",
    changedFields: ["title", "body"],
    updatedAt: "2026-12-10T01:00:00.000Z",
    ...overrides,
  }) as unknown as SessionUpdate;

test("ticket change notifications add separate created and updated ticket-card items with before/after title", () => {
  const created = ticketUpdate({
    kind: "created",
    key: "CYC-700",
    title: "Initial title",
    changedFields: ["title", "body"],
    updatedAt: "2026-12-10T01:00:00.000Z",
  });
  const updated = ticketUpdate({
    kind: "updated",
    key: "CYC-700",
    title: "Refined title",
    previousTitle: "Initial title",
    changedFields: ["title", "priority"],
    priority: "high",
    previousPriority: "medium",
    updatedAt: "2026-12-10T01:05:00.000Z",
  });

  const c = reduce([created, updated]);
  expect(c.ignored).toBe(0);
  expect(c.items).toHaveLength(2);
  expect(c.items[0]).toMatchObject({
    kind: "ticket-card",
    project: "CYC",
    ticketKey: "CYC-700",
    title: "Initial title",
    change: "created",
    changedFields: ["title", "body"],
  });
  expect(c.items[1]).toMatchObject({
    kind: "ticket-card",
    project: "CYC",
    ticketKey: "CYC-700",
    title: "Refined title",
    previousTitle: "Initial title",
    change: "updated",
    changedFields: ["title", "priority"],
    priority: "high",
    previousPriority: "medium",
  });
  expect(c.items[0]?.id).not.toBe(c.items[1]?.id);
});

test("malformed ticket change notification is ignored without adding an item", () => {
  const badUpdates = [
    { sessionUpdate: TICKET_CHANGED, kind: "created", project: "", key: "CYC-1", title: "T" },
    { sessionUpdate: TICKET_CHANGED, kind: "created", project: "CYC", key: "", title: "T" },
    { sessionUpdate: TICKET_CHANGED, kind: "created", project: "CYC", key: "CYC-1", title: "" },
    { sessionUpdate: TICKET_CHANGED, kind: "deleted", project: "CYC", key: "CYC-1", title: "T" },
  ] as unknown as SessionUpdate[];

  const c = reduce(badUpdates);
  expect(c.items).toHaveLength(0);
  expect(c.ignored).toBe(badUpdates.length);
});

test("ticket-card blocks remain visible outside collapsed turn folds", () => {
  const c = reduce([
    {
      sessionUpdate: "user_message",
      messageId: "u1",
      content: [{ type: "text", text: "Create a ticket for this" }],
    } as SessionUpdate,
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      title: "create_ticket",
      status: "completed",
    } as SessionUpdate,
    ticketUpdate({ key: "CYC-701", title: "Support project chat" }),
    {
      sessionUpdate: "agent_message",
      messageId: "a1",
      content: [{ type: "text", text: "Created CYC-701 in Backlog." }],
    } as SessionUpdate,
    { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } as SessionUpdate,
  ]);

  const blocks = blocksOf(c);
  const folded = foldedBlocks(blocks, c.stops);
  const cards = folded.filter((b) => b.kind === "ticket-card");
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({
    kind: "ticket-card",
    item: { ticketKey: "CYC-701", title: "Support project chat", change: "created" },
  });
});

test("loop-ticket-changed event refreshes the project's loaded board and openLoopProjectChat delegates to bridge", async () => {
  let reads = 0;
  const script = fakeBridge({
    connected: true,
    loopProjectChat: { kind: "started", locationId: "local", sessionId: "pc-1", created: true },
  });
  script.bridge.loopBoard = async () => {
    reads += 1;
    return {
      kind: "ok",
      stale: false,
      columns: [
        {
          id: 1,
          name: "Backlog",
          stateType: "backlog",
          more: false,
          tickets:
            reads >= 2
              ? [
                  {
                    identifier: "CYC-702",
                    title: "New ticket",
                    priority: "medium",
                    column: "Backlog",
                  },
                ]
              : [],
        },
      ],
    };
  };

  const store = new AppStore(script.bridge, new DraftStore(undefined));
  await store.start();
  await store.loadLoopBoard("CYC");
  expect(reads).toBe(1);

  const opened = await store.openLoopProjectChat("CYC");
  expect(opened).toEqual({
    kind: "started",
    locationId: "local",
    sessionId: "pc-1",
    created: true,
  });

  script.emit({
    type: "loop-ticket-changed",
    locationId: "local",
    change: {
      sessionId: "pc-1",
      kind: "created",
      project: "CYC",
      key: "CYC-702",
      title: "New ticket",
      changedFields: ["title"],
      updatedAt: "2026-12-10T01:10:00.000Z",
    },
  });
  await Bun.sleep(10);

  expect(reads).toBe(2);
  const board = store.getState().loop.boards.CYC;
  expect(
    board && typeof board === "object" && board.kind === "ok" ? board.columns[0]?.tickets : [],
  ).toEqual([
    { identifier: "CYC-702", title: "New ticket", priority: "medium", column: "Backlog" },
  ]);

  const replayed = applyUpdates({ ...emptyConversation(), replaying: true }, [
    { update: ticketUpdate({ key: "CYC-702", title: "New ticket" }), at: 1_000 },
    { update: { sessionUpdate: "replay_complete" } as SessionUpdate },
  ]);
  expect(replayed.items[0]).toMatchObject({
    kind: "ticket-card",
    ticketKey: "CYC-702",
    title: "New ticket",
    at: 1_000,
  });

  const single = applyUpdate(emptyConversation(), ticketUpdate({ key: "CYC-703", title: "One" }), {
    at: 2_000,
  });
  expect(single.items[0]).toMatchObject({ kind: "ticket-card", ticketKey: "CYC-703", at: 2_000 });

  store.stop();
});
