import { expect, test } from "bun:test";
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { isTurnIdle } from "./integration/adapter-process.ts";

test("isTurnIdle ignores resume state announcements without stopReason and matches turn endings", () => {
  expect(
    isTurnIdle({
      sessionUpdate: "state_update",
      state: "idle",
    } as SessionUpdate),
  ).toBe(false);

  expect(
    isTurnIdle({
      sessionUpdate: "state_update",
      state: "running",
    } as SessionUpdate),
  ).toBe(false);

  for (const stopReason of ["end_turn", "cancelled", "error"] as const) {
    expect(
      isTurnIdle({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason,
      } as SessionUpdate),
    ).toBe(true);
  }
});
