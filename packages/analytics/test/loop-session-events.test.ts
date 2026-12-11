import { describe, expect, test } from "bun:test";
import { createAnalytics, EVENTS, isUiEvent, type Sink } from "../src/index.ts";

const make = () => {
  const sent: { distinctId: string; event: string; properties: Record<string, unknown> }[] = [];
  const dropped: string[] = [];
  const sink: Sink = {
    capture: (m) => void sent.push(m),
    shutdown: async () => {},
  };
  const analytics = createAnalytics({
    sink,
    distinctId: "anon-loop-session",
    enabled: true,
    context: { app_version: "1.0.0", platform: "darwin", arch: "arm64" },
    sessionId: "launch-1",
    onDrop: (name, reason) => void dropped.push(`${name}: ${reason}`),
  });
  return { analytics, sent, dropped };
};

describe("CYC-669 Loop session and permission analytics events", () => {
  test("loop_session_read accepts only fixed enum, count, and boolean properties", () => {
    expect(isUiEvent("loop_session_read")).toBe(false);

    const results = [
      "ok",
      "executor_offline",
      "session_not_found",
      "forbidden",
      "no_server",
      "unsupported",
      "unreachable",
    ] as const;
    for (const result of results) {
      expect(
        EVENTS.loop_session_read.safeParse({
          result,
          pending_count: result === "ok" ? 2 : 0,
          truncated: result === "ok",
        }).success,
      ).toBe(true);
    }

    expect(
      EVENTS.loop_session_read.safeParse({
        result: "custom_error",
        pending_count: 0,
        truncated: false,
      }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_session_read.safeParse({
        result: "ok",
        pending_count: -1,
        truncated: false,
      }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_session_read.safeParse({
        result: "ok",
        pending_count: 1,
        truncated: "yes",
      }).success,
    ).toBe(false);

    for (const leaky of [
      { sessionId: "sess-123" },
      { project: "infra.CYC" },
      { content: "secret assistant output" },
      { path: "/Users/dev/secret" },
      { message: "executor offline details" },
    ]) {
      expect(
        EVENTS.loop_session_read.safeParse({
          result: "ok",
          pending_count: 0,
          truncated: false,
          ...leaky,
        }).success,
      ).toBe(false);
    }
  });

  test("loop_permission_answered accepts only fixed decision and result enums", () => {
    expect(isUiEvent("loop_permission_answered")).toBe(false);

    const decisions = ["approve", "deny"] as const;
    const results = [
      "ok",
      "already_answered",
      "session_ended",
      "executor_offline",
      "not_found",
      "forbidden",
      "no_server",
      "unsupported",
      "refused",
    ] as const;

    for (const decision of decisions) {
      for (const result of results) {
        expect(EVENTS.loop_permission_answered.safeParse({ decision, result }).success).toBe(true);
      }
    }

    expect(
      EVENTS.loop_permission_answered.safeParse({ decision: "allow_always", result: "ok" }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_permission_answered.safeParse({ decision: "approve", result: "HTTP 500" })
        .success,
    ).toBe(false);

    for (const leaky of [
      { sessionId: "sess-123" },
      { requestId: "req-456" },
      { project: "infra.CYC" },
      { tool: "Bash" },
      { command: "rm -rf /tmp/x" },
      { path: "/tmp/worktree" },
      { message: "already answered by alice" },
    ]) {
      expect(
        EVENTS.loop_permission_answered.safeParse({
          decision: "approve",
          result: "ok",
          ...leaky,
        }).success,
      ).toBe(false);
    }
  });

  test("analytics pipeline delivers valid events and drops events carrying identifiers or free text", () => {
    const { analytics, sent, dropped } = make();
    analytics.track("loop_session_read", {
      result: "ok",
      pending_count: 1,
      truncated: false,
    });
    analytics.track("loop_permission_answered", {
      decision: "approve",
      result: "ok",
    });
    expect(sent).toHaveLength(2);
    expect(sent[0]?.event).toBe("loop_session_read");
    expect(sent[0]?.properties).toMatchObject({
      result: "ok",
      pending_count: 1,
      truncated: false,
    });
    expect(sent[1]?.event).toBe("loop_permission_answered");
    expect(sent[1]?.properties).toMatchObject({
      decision: "approve",
      result: "ok",
    });

    expect(
      analytics.trackUnchecked("loop_session_read", {
        result: "ok",
        pending_count: 1,
        truncated: false,
        sessionId: "sess-secret",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_permission_answered", {
        decision: "deny",
        result: "already_answered",
        requestId: "req-secret",
      }),
    ).toBe(false);
    expect(sent).toHaveLength(2);
    expect(dropped).toHaveLength(2);
  });

  test("every property of the new Loop session events is a number, boolean, or enum", () => {
    for (const name of ["loop_session_read", "loop_permission_answered"] as const) {
      const schema = EVENTS[name];
      for (const [key, field] of Object.entries(schema.shape)) {
        const def = (field as { def: { type: string; innerType?: { def: { type: string } } } }).def;
        const type = def.type === "optional" ? (def.innerType?.def.type ?? "") : def.type;
        expect([name, key, ["number", "boolean", "enum"].includes(type)]).toEqual([
          name,
          key,
          true,
        ]);
      }
    }
  });
});
