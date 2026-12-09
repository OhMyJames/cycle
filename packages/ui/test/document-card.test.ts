import { expect, test } from "bun:test";
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { DOCUMENT_CHANGED } from "@cycle/protocol";
import { DraftStore } from "../src/draft.ts";
import {
  applyUpdate,
  applyUpdates,
  blocksOf,
  emptyConversation,
  foldedBlocks,
  reduce,
} from "../src/model/index.ts";
import { AppStore, viewKey } from "../src/store/index.ts";
import { fakeBridge } from "./fake-bridge.ts";

const docUpdate = (
  documentId: string,
  title: string,
  version: number,
  kind: "created" | "updated",
): SessionUpdate =>
  ({
    sessionUpdate: DOCUMENT_CHANGED,
    documentId,
    title,
    version,
    kind,
  }) as unknown as SessionUpdate;

test("document notification adds separate created and updated document-card items with title and version", () => {
  const created = docUpdate("doc-1", "Architecture Spec", 1, "created");
  const updated = docUpdate("doc-1", "Architecture Spec", 2, "updated");

  const c = reduce([created, updated]);
  expect(c.ignored).toBe(0);
  expect(c.items).toHaveLength(2);
  expect(c.items[0]).toMatchObject({
    kind: "document-card",
    documentId: "doc-1",
    title: "Architecture Spec",
    version: 1,
    change: "created",
  });
  expect(c.items[1]).toMatchObject({
    kind: "document-card",
    documentId: "doc-1",
    title: "Architecture Spec",
    version: 2,
    change: "updated",
  });
  expect(c.items[0]?.id).not.toBe(c.items[1]?.id);
});

test("malformed document notification is ignored without adding an item", () => {
  const badUpdates = [
    { sessionUpdate: DOCUMENT_CHANGED, documentId: "", title: "Spec", version: 1, kind: "created" },
    { sessionUpdate: DOCUMENT_CHANGED, documentId: "d1", title: "", version: 1, kind: "created" },
    {
      sessionUpdate: DOCUMENT_CHANGED,
      documentId: "d1",
      title: "Spec",
      version: 0,
      kind: "created",
    },
    {
      sessionUpdate: DOCUMENT_CHANGED,
      documentId: "d1",
      title: "Spec",
      version: 1,
      kind: "deleted",
    },
  ] as unknown as SessionUpdate[];

  const c = reduce(badUpdates);
  expect(c.items).toHaveLength(0);
  expect(c.ignored).toBe(badUpdates.length);
});

test("document-card blocks remain visible outside collapsed turn folds", () => {
  const c = reduce([
    {
      sessionUpdate: "user_message",
      messageId: "u1",
      content: [{ type: "text", text: "Write a spec" }],
    } as SessionUpdate,
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      title: "create_document",
      status: "completed",
    } as SessionUpdate,
    docUpdate("doc-1", "Design Spec", 1, "created"),
    {
      sessionUpdate: "agent_message",
      messageId: "a1",
      content: [{ type: "text", text: "Created the spec." }],
    } as SessionUpdate,
    { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } as SessionUpdate,
  ]);

  const blocks = blocksOf(c);
  const folded = foldedBlocks(blocks, c.stops);
  const cards = folded.filter((b) => b.kind === "document-card");
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({
    kind: "document-card",
    item: { documentId: "doc-1", title: "Design Spec", version: 1, change: "created" },
  });
});

test("session store receives live document notifications and preserves cards after reloading history", async () => {
  const created = docUpdate("doc-42", "Release Plan", 1, "created");
  const updated = docUpdate("doc-42", "Release Plan", 2, "updated");

  const replayed = applyUpdates({ ...emptyConversation(), replaying: true }, [
    { update: created, at: 1_000 },
    { update: updated, at: 2_000 },
    { update: { sessionUpdate: "replay_complete" } as SessionUpdate },
  ]);

  let reloaded = false;
  const script = fakeBridge({
    connected: true,
    snapshot: () =>
      reloaded
        ? { conversation: replayed, permissions: [], version: 2 }
        : { conversation: emptyConversation(), permissions: [], version: 0 },
  });

  const store = new AppStore(script.bridge, new DraftStore(undefined));
  await store.start();
  await store.selectSession("local", "s1");

  script.emit({
    type: "update",
    locationId: "local",
    sessionId: "s1",
    update: created,
    at: 1_000,
    version: 1,
  });
  script.emit({
    type: "update",
    locationId: "local",
    sessionId: "s1",
    update: updated,
    at: 2_000,
    version: 2,
  });

  const liveItems = store.getState().views[viewKey("local", "s1")]?.conversation.items ?? [];
  expect(liveItems.filter((i) => i.kind === "document-card")).toMatchObject([
    { documentId: "doc-42", title: "Release Plan", version: 1, change: "created" },
    { documentId: "doc-42", title: "Release Plan", version: 2, change: "updated" },
  ]);

  // Simulate reloading session history from daemon replay.
  reloaded = true;
  const freshStore = new AppStore(script.bridge, new DraftStore(undefined));
  await freshStore.start();
  await freshStore.selectSession("local", "s1");

  const reloadedItems =
    freshStore.getState().views[viewKey("local", "s1")]?.conversation.items ?? [];
  expect(reloadedItems.filter((i) => i.kind === "document-card")).toMatchObject([
    { documentId: "doc-42", title: "Release Plan", version: 1, change: "created" },
    { documentId: "doc-42", title: "Release Plan", version: 2, change: "updated" },
  ]);

  // Requesting a stored doc from a card sets a stored docRequest.
  freshStore.requestStoredDoc("local", "doc-42", 2);
  expect(freshStore.getState().docRequest).toMatchObject({
    source: "stored",
    locationId: "local",
    documentId: "doc-42",
    version: 2,
  });

  store.stop();
  freshStore.stop();
});

test("applyUpdate records timestamp on document-card item", () => {
  const c = applyUpdate(emptyConversation(), docUpdate("doc-9", "Notes", 1, "created"), {
    at: 123_456,
  });
  expect(c.items[0]).toMatchObject({
    kind: "document-card",
    documentId: "doc-9",
    title: "Notes",
    version: 1,
    change: "created",
    at: 123_456,
  });
});
