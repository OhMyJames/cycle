// How long one streamed chunk takes the conversation reducer, as the conversation grows: `bun scripts/bench-reducer.ts`.
// Not in the gate: a number to compare before and after a change to src/model, not a pass or a fail.
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { applyUpdate, type Conversation, emptyConversation } from "../src/model/index.ts";

const u = (update: object) => update as SessionUpdate;

/** A conversation of `turns` turns, each a prompt, ten tool calls and a reply. */
const history = (turns: number): Conversation => {
  let c = emptyConversation();
  for (let t = 0; t < turns; t++) {
    c = applyUpdate(
      c,
      u({
        sessionUpdate: "user_message",
        messageId: `u${t}`,
        content: [{ type: "text", text: "go" }],
      }),
    );
    for (let k = 0; k < 10; k++)
      c = applyUpdate(
        c,
        u({
          sessionUpdate: "tool_call_update",
          toolCallId: `t${t}.${k}`,
          kind: "read",
          status: "completed",
        }),
      );
    c = applyUpdate(
      c,
      u({
        sessionUpdate: "agent_message",
        messageId: `a${t}`,
        content: [{ type: "text", text: "done" }],
      }),
    );
    c = applyUpdate(c, u({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }));
  }
  return c;
};

const CHUNKS = 2_000;
for (const turns of [10, 100, 1_000]) {
  let c = history(turns);
  c = applyUpdate(
    c,
    u({ sessionUpdate: "user_message", messageId: "now", content: [{ type: "text", text: "go" }] }),
  );
  const start = performance.now();
  for (let i = 0; i < CHUNKS; i++) {
    c = applyUpdate(
      c,
      u({
        sessionUpdate: "agent_message_chunk",
        messageId: "live",
        content: { type: "text", text: "word " },
      }),
    );
    if (i % 20 === 0)
      c = applyUpdate(
        c,
        u({
          sessionUpdate: "tool_call_update",
          toolCallId: `live${i}`,
          kind: "read",
          status: "in_progress",
        }),
      );
  }
  const us = ((performance.now() - start) * 1000) / CHUNKS;
  console.log(`${String(c.items.length).padStart(6)} items: ${us.toFixed(1)} µs a chunk`);
}
