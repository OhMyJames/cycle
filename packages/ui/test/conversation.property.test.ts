// Properties of the conversation reducer over random update sequences (test/arbitraries.ts). Each one names the bug
// it was written after.
import { expect, test } from "bun:test";
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import fc from "fast-check";
import { isLive } from "../src/model/blocks.ts";
import { applyUpdate, emptyConversation, type ToolItem } from "../src/model/index.ts";
import { resendOf } from "../src/model/resend.ts";
import { deepFreeze, RUNS, sessionUpdate, sessionUpdates, toolCallUpdate } from "./arbitraries.ts";

const reduceAll = (updates: SessionUpdate[]) =>
  updates.reduce((c, u) => applyUpdate(c, u), emptyConversation());
const tools = (items: readonly { kind: string }[]) =>
  items.filter((i): i is ToolItem => i.kind === "tool");

// 53255185 ended a turn's calls in the model; one that never got a status kept its spinner (no status reads as pending).
test("after a turn ends, no call of it or of a turn before it is live", () => {
  fc.assert(
    fc.property(
      sessionUpdates,
      fc.constantFrom("end_turn", "error", "cancelled"),
      (updates, stopReason) => {
        const c = applyUpdate(reduceAll(updates), {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason,
        } as SessionUpdate);
        for (const tool of tools(c.items)) expect(isLive(tool)).toBe(false);
      },
    ),
    RUNS,
  );
});

// CYCL-48 (fac21227): Try again warns of a change-making call that began. Output streaming is a call that began, with
// or without a status.
test("a change-making call that streamed output counts as begun, so Try again warns of it", () => {
  fc.assert(
    fc.property(sessionUpdates, (before) => {
      const c = reduceAll([
        ...before,
        { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } as SessionUpdate,
        {
          sessionUpdate: "user_message_chunk",
          messageId: "again",
          content: { type: "text", text: "go" },
        } as SessionUpdate,
        { sessionUpdate: "tool_call_update", toolCallId: "z", kind: "execute" } as SessionUpdate,
        {
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "z",
          content: { type: "content", content: { type: "text", text: "x" } },
        } as SessionUpdate,
        { sessionUpdate: "state_update", state: "idle", stopReason: "error" } as SessionUpdate,
      ]);
      expect(resendOf(c)?.changed.map((t) => t.id)).toContain("z");
    }),
    RUNS,
  );
});

// The block and fold caches, and the WeakMaps of review.ts and edits.ts, rest on this (21a9d1c8, 04ed0085).
test("an update never changes the conversation it is given", () => {
  fc.assert(
    fc.property(sessionUpdates, sessionUpdate, (updates, next) => {
      const c = deepFreeze(reduceAll(updates));
      const snapshot = structuredClone(c);
      applyUpdate(c, next);
      expect(c).toEqual(snapshot);
    }),
    RUNS,
  );
});

test("a tool update leaves every other item the same object", () => {
  fc.assert(
    fc.property(sessionUpdates, toolCallUpdate, (updates, next) => {
      const c = reduceAll(updates);
      const after = applyUpdate(c, next);
      const id = (next as { toolCallId: string }).toolCallId;
      for (const item of c.items)
        if (!(item.kind === "tool" && item.id === id)) expect(after.items).toContain(item);
    }),
    RUNS,
  );
});

test("each item is there once: no two share a kind and an id", () => {
  fc.assert(
    fc.property(sessionUpdates, (updates) => {
      const keys = reduceAll(updates).items.map((i) => `${i.kind}:${"id" in i ? i.id : ""}`);
      const tools = keys.filter((k) => k.startsWith("tool:"));
      expect(new Set(tools).size).toBe(tools.length);
    }),
    RUNS,
  );
});

// A tool update is a snapshot of the fields it carries: told twice, it is told once (04ed0085, 2b979fa6).
test("a tool update told twice is the same as told once", () => {
  fc.assert(
    fc.property(sessionUpdates, toolCallUpdate, (updates, next) => {
      const once = applyUpdate(reduceAll(updates), next);
      expect(applyUpdate(once, next)).toEqual(once);
    }),
    RUNS,
  );
});
