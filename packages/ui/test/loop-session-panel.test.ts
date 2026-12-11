import { describe, expect, test } from "bun:test";
import type {
  LoopPendingPermission,
  LoopPermissionAnswerFailure,
  LoopSessionAnswer,
  LoopSessionReadFailure,
} from "../src/api.ts";
import {
  applyLoopSessionAnswer,
  applyPermissionAnswerResult,
  beginPermissionAnswer,
  initialLoopSessionState,
  loopSessionMode,
  permissionActionsFor,
  permissionStatusOf,
} from "../src/react/loop-session-state.ts";

const pendingPerm: LoopPendingPermission = {
  requestId: "req-1",
  title: "Run tests",
  tool: "bash",
  command: "bun test",
  role: "dev",
};

const readyAnswer = (
  overrides: Partial<Extract<LoopSessionAnswer, { kind: "ok" }>> = {},
): LoopSessionAnswer => ({
  kind: "ok",
  sessionId: "sess-1",
  state: "waiting",
  entries: [
    { seq: 1, kind: "user", text: "Fix the bug" },
    { seq: 2, kind: "assistant", text: "Running the test suite." },
  ],
  truncated: false,
  pendingPermissions: [pendingPerm],
  ...overrides,
});

describe("loopSessionMode", () => {
  test("uses direct mode when connected to the session's location", () => {
    expect(
      loopSessionMode({
        projectKey: "CYC",
        locationId: "loc-1",
        connected: true,
        hasDirectSession: true,
        allowMissingSession: false,
      }),
    ).toBe("direct");
  });

  test("uses gateway mode when not connected to an executor but projectKey is present", () => {
    expect(
      loopSessionMode({
        projectKey: "CYC",
        locationId: undefined,
        connected: false,
        hasDirectSession: false,
        allowMissingSession: false,
      }),
    ).toBe("gateway");

    expect(
      loopSessionMode({
        projectKey: "CYC",
        locationId: "loc-1",
        connected: false,
        hasDirectSession: true,
        allowMissingSession: false,
      }),
    ).toBe("gateway");
  });

  test("stays in direct mode when projectKey is absent", () => {
    expect(
      loopSessionMode({
        projectKey: undefined,
        locationId: "loc-1",
        connected: false,
        hasDirectSession: false,
        allowMissingSession: true,
      }),
    ).toBe("direct");
  });
});

describe("Loop gateway session state machine", () => {
  test("starts in loading and transitions to ready with pending permissions", () => {
    const start = initialLoopSessionState();
    expect(start).toEqual({ kind: "loading" });

    const ready = applyLoopSessionAnswer(start, readyAnswer());
    expect(ready.kind).toBe("ready");
    if (ready.kind !== "ready") throw new Error("expected ready");

    expect(ready.pendingPermissions).toEqual([pendingPerm]);
    const status = permissionStatusOf(ready, "req-1");
    expect(status).toEqual({ kind: "pending" });
    expect(permissionActionsFor(status)).toEqual({ canAnswer: true, showButtons: true });
  });

  test("records every load failure reason cleanly", () => {
    const reasons: readonly LoopSessionReadFailure[] = [
      "executor_offline",
      "session_not_found",
      "forbidden",
      "no_server",
      "unsupported",
      "unreachable",
    ];
    for (const reason of reasons) {
      const state = applyLoopSessionAnswer(initialLoopSessionState(), {
        kind: "failed",
        reason,
        message: `detail:${reason}`,
      });
      expect(state).toEqual({ kind: "error", reason, message: `detail:${reason}` });
    }
  });

  test("responding state blocks duplicate submissions until the gateway responds", () => {
    const ready = applyLoopSessionAnswer(initialLoopSessionState(), readyAnswer());
    const responding = beginPermissionAnswer(ready, "req-1", "approve");
    expect(responding.kind).toBe("ready");
    if (responding.kind !== "ready") throw new Error("expected ready");

    const status = permissionStatusOf(responding, "req-1");
    expect(status).toEqual({ kind: "responding", decision: "approve" });
    expect(permissionActionsFor(status)).toEqual({ canAnswer: false, showButtons: true });

    const dup = beginPermissionAnswer(responding, "req-1", "deny");
    expect(dup).toBe(responding);
  });

  test("successful answer transitions to answered and prevents re-answering", () => {
    const ready = applyLoopSessionAnswer(initialLoopSessionState(), readyAnswer());
    const responding = beginPermissionAnswer(ready, "req-1", "approve");
    const answered = applyPermissionAnswerResult(responding, "req-1", "approve", {
      kind: "ok",
      sessionId: "sess-1",
      requestId: "req-1",
      decision: "approve",
    });

    const status = permissionStatusOf(answered, "req-1");
    expect(status).toEqual({ kind: "answered", decision: "approve" });
    expect(permissionActionsFor(status)).toEqual({ canAnswer: false, showButtons: false });
    expect(beginPermissionAnswer(answered, "req-1", "deny")).toBe(answered);
  });

  test("already_answered produces distinct non-approved state and disables actions", () => {
    const ready = applyLoopSessionAnswer(initialLoopSessionState(), readyAnswer());
    const responding = beginPermissionAnswer(ready, "req-1", "approve");
    const already = applyPermissionAnswerResult(responding, "req-1", "approve", {
      kind: "failed",
      reason: "already_answered",
      message: "answered by another member",
    });

    const status = permissionStatusOf(already, "req-1");
    expect(status).toEqual({
      kind: "already_answered",
      message: "answered by another member",
    });
    expect(status.kind).not.toBe("answered");
    expect(permissionActionsFor(status)).toEqual({ canAnswer: false, showButtons: false });
    expect(beginPermissionAnswer(already, "req-1", "approve")).toBe(already);
  });

  test("failed answer never shows as approved and distinguishes terminal vs retryable failures", () => {
    const ready = applyLoopSessionAnswer(initialLoopSessionState(), readyAnswer());
    const terminal: readonly Exclude<LoopPermissionAnswerFailure, "already_answered">[] = [
      "session_ended",
      "not_found",
      "forbidden",
      "unsupported",
    ];
    for (const reason of terminal) {
      const responding = beginPermissionAnswer(ready, "req-1", "approve");
      const failed = applyPermissionAnswerResult(responding, "req-1", "approve", {
        kind: "failed",
        reason,
        message: `err:${reason}`,
      });
      const status = permissionStatusOf(failed, "req-1");
      expect(status).toEqual({
        kind: "failed",
        decision: "approve",
        reason,
        message: `err:${reason}`,
      });
      expect(permissionActionsFor(status)).toEqual({ canAnswer: false, showButtons: false });
      expect(beginPermissionAnswer(failed, "req-1", "approve")).toBe(failed);
    }

    const retryable: readonly Exclude<LoopPermissionAnswerFailure, "already_answered">[] = [
      "executor_offline",
      "no_server",
      "refused",
    ];
    for (const reason of retryable) {
      const responding = beginPermissionAnswer(ready, "req-1", "deny");
      const failed = applyPermissionAnswerResult(responding, "req-1", "deny", {
        kind: "failed",
        reason,
      });
      const status = permissionStatusOf(failed, "req-1");
      expect(status).toEqual({
        kind: "failed",
        decision: "deny",
        reason,
        message: undefined,
      });
      expect(permissionActionsFor(status)).toEqual({ canAnswer: true, showButtons: true });

      const retried = beginPermissionAnswer(failed, "req-1", "approve");
      expect(permissionStatusOf(retried, "req-1")).toEqual({
        kind: "responding",
        decision: "approve",
      });
    }
  });

  test("refresh preserves in-flight responding state and drops resolved permissions", () => {
    const initial = applyLoopSessionAnswer(
      initialLoopSessionState(),
      readyAnswer({
        pendingPermissions: [
          pendingPerm,
          { requestId: "req-2", title: "Write file", tool: "edit" },
        ],
      }),
    );
    const inFlight = beginPermissionAnswer(initial, "req-1", "approve");
    const refreshed = applyLoopSessionAnswer(
      inFlight,
      readyAnswer({
        pendingPermissions: [pendingPerm],
      }),
    );

    expect(permissionStatusOf(refreshed, "req-1")).toEqual({
      kind: "responding",
      decision: "approve",
    });
    if (refreshed.kind !== "ready") throw new Error("expected ready");
    expect(refreshed.pendingPermissions.map((p) => p.requestId)).toEqual(["req-1"]);
  });

  test("failed refresh preserves ready transcript and in-flight state with a non-destructive refreshError", () => {
    const ready = applyLoopSessionAnswer(initialLoopSessionState(), readyAnswer());
    const inFlight = beginPermissionAnswer(ready, "req-1", "approve");
    const afterFail = applyLoopSessionAnswer(inFlight, {
      kind: "failed",
      reason: "executor_offline",
      message: "temporary disconnect",
    });

    expect(afterFail.kind).toBe("ready");
    if (afterFail.kind !== "ready") throw new Error("expected ready");
    expect(afterFail.entries).toHaveLength(2);
    expect(afterFail.pendingPermissions).toEqual([pendingPerm]);
    expect(permissionStatusOf(afterFail, "req-1")).toEqual({
      kind: "responding",
      decision: "approve",
    });
    expect(afterFail.refreshError).toEqual({
      reason: "executor_offline",
      message: "temporary disconnect",
    });

    const recovered = applyLoopSessionAnswer(afterFail, readyAnswer());
    expect(recovered.kind).toBe("ready");
    if (recovered.kind !== "ready") throw new Error("expected ready");
    expect(recovered.refreshError).toBeUndefined();
  });
});
