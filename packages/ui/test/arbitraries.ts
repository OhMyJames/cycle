// Generators for the property tests (fast-check): `session/update` sequences as adapters really send them, partial
// tool updates (a status left out, as agy and Codex send) included, so a rule that holds only for well-formed streams
// is found out.
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import fc from "fast-check";

/**
 * How many runs a property gets: 300 in the gate, enough to find the known bugs in well under a second each.
 * `FC_RUNS=20000 bun test test/*.property.test.ts` searches deeper; a failure prints the seed that reproduces it.
 */
export const RUNS = { numRuns: Number(process.env.FC_RUNS ?? 300) } as const;

const callId = fc.constantFrom("a", "b", "c");
const status = fc.constantFrom("pending", "in_progress", "completed", "failed", "cancelled");
const toolKind = fc.constantFrom("execute", "edit", "read", "delete", "search", "think");
const text = fc.constantFrom("hi", " there", "\n", "**", "| x |");
const stopReason = fc.constantFrom("end_turn", "cancelled", "error", "max_tokens", "refusal");

const u = (update: object) => update as SessionUpdate;

export const toolCallUpdate = fc
  .record(
    {
      toolCallId: callId,
      status,
      kind: toolKind,
      name: fc.constantFrom("Bash", "Edit", "Read"),
      rawInput: fc.constant({ command: "rm x" }),
      content: fc.constant([{ type: "content", content: { type: "text", text: "out" } }]),
    },
    { requiredKeys: ["toolCallId"] },
  )
  .map((fields) => u({ sessionUpdate: "tool_call_update", ...fields }));

export const sessionUpdate: fc.Arbitrary<SessionUpdate> = fc.oneof(
  // Every message has its id (ACP v2): chunks with the same id are one message.
  fc
    .tuple(fc.constantFrom("u1", "u2"), text)
    .map(([messageId, t]) =>
      u({ sessionUpdate: "user_message_chunk", messageId, content: { type: "text", text: t } }),
    ),
  fc
    .tuple(fc.constantFrom("m1", "m2"), text)
    .map(([messageId, t]) =>
      u({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: t } }),
    ),
  toolCallUpdate,
  toolCallUpdate,
  callId.map((toolCallId) =>
    u({
      sessionUpdate: "tool_call_content_chunk",
      toolCallId,
      content: { type: "content", content: { type: "text", text: "line\n" } },
    }),
  ),
  fc.constant(u({ sessionUpdate: "state_update", state: "running" })),
  fc.constant(u({ sessionUpdate: "state_update", state: "idle" })),
  stopReason.map((r) => u({ sessionUpdate: "state_update", state: "idle", stopReason: r })),
  fc
    .tuple(fc.constantFrom("p1", "p2"), fc.constantFrom("pending", "in_progress", "completed"))
    .map(([planId, s]) =>
      u({
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId,
          entries: [{ content: "step", status: s, priority: "medium" }],
        },
      }),
    ),
);

export const sessionUpdates = fc.array(sessionUpdate, { maxLength: 40 });

/** Freezes a value and everything in it, so that a write to it throws (modules are strict). */
export const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
};
