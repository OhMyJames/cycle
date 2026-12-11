import { describe, expect, test } from "bun:test";
import * as LP from "@cycle/protocol/loop";
import { dispatch, type Handlers, MAIN_METHODS, type ManagerApi } from "../src/main/dispatch.ts";
import {
  answerLoopPermission,
  type LoopGateway,
  readLoopSession,
  type Track,
} from "../src/main/loop.ts";
import { fakeLoop } from "./loop-server.ts";

const deadGateway = (): LoopGateway => ({
  status: () => ({ open: true, state: "signed-in" }),
  client: () => ({ issuer: "http://127.0.0.1:1" }),
  tokenFor: async () => "tok",
  renewNow: async () => ({}),
  fetch: (async () => {
    throw new Error("ECONNREFUSED");
  }) as unknown as typeof fetch,
});

describe("desktop main-process Loop session read via gateway", () => {
  test("reads a Loop session directly through the gateway without connecting to an executor", async () => {
    const server = await fakeLoop((asked) => {
      expect(asked.method).toBe(LP.LOOP_SESSION_GET);
      return {
        result: {
          status: "ok",
          sessionId: "sess-42",
          state: "waiting",
          entries: [
            { seq: 1, kind: "user", text: "Fix the bug" },
            { seq: 2, kind: "assistant", text: "Running tests now" },
            {
              seq: 3,
              kind: "tool",
              text: "bun test",
              title: "Run tests",
              toolKind: "execute",
              status: "in_progress",
            },
          ],
          truncated: true,
          pendingPermissions: [
            {
              requestId: "req-1",
              title: "Run shell command",
              tool: "Bash",
              command: "bun test",
              role: "dev",
            },
          ],
        },
      };
    });

    const tracked: [string, unknown][] = [];
    const track: Track = (event, props) => {
      tracked.push([event, props]);
    };

    try {
      const answer = await readLoopSession(
        { gateway: server.gateway },
        "infra.CYC",
        "sess-42",
        { limit: 50 },
        track,
      );
      expect(answer).toEqual({
        kind: "ok",
        sessionId: "sess-42",
        state: "waiting",
        entries: [
          { seq: 1, kind: "user", text: "Fix the bug" },
          { seq: 2, kind: "assistant", text: "Running tests now" },
          {
            seq: 3,
            kind: "tool",
            text: "bun test",
            title: "Run tests",
            toolKind: "execute",
            status: "in_progress",
          },
        ],
        truncated: true,
        pendingPermissions: [
          {
            requestId: "req-1",
            title: "Run shell command",
            tool: "Bash",
            command: "bun test",
            role: "dev",
          },
        ],
      });
      expect(server.asked).toEqual([
        {
          method: LP.LOOP_SESSION_GET,
          params: { project: "infra.CYC", sessionId: "sess-42", limit: 50 },
        },
      ]);
      expect(tracked).toEqual([
        ["loop_session_read", { result: "ok", pending_count: 1, truncated: true }],
      ]);
    } finally {
      await server.close();
    }
  });

  test("does not track loop_session_read on background polls", async () => {
    const server = await fakeLoop(() => ({
      result: {
        status: "ok",
        sessionId: "sess-42",
        state: "active",
        entries: [{ seq: 1, kind: "assistant", text: "Working..." }],
        truncated: false,
        pendingPermissions: [],
      },
    }));

    const tracked: [string, unknown][] = [];
    const track: Track = (event, props) => {
      tracked.push([event, props]);
    };

    try {
      const polled = await readLoopSession(
        { gateway: server.gateway },
        "infra.CYC",
        "sess-42",
        { background: true },
        track,
      );
      expect(polled.kind).toBe("ok");
      expect(tracked).toEqual([]);
      expect(server.asked).toEqual([
        {
          method: LP.LOOP_SESSION_GET,
          params: { project: "infra.CYC", sessionId: "sess-42" },
        },
      ]);

      const manual = await readLoopSession(
        { gateway: server.gateway },
        "infra.CYC",
        "sess-42",
        { background: false },
        track,
      );
      expect(manual.kind).toBe("ok");
      expect(tracked).toEqual([
        ["loop_session_read", { result: "ok", pending_count: 0, truncated: false }],
      ]);
    } finally {
      await server.close();
    }
  });

  test("propagates gateway failure reasons and messages back to the renderer", async () => {
    for (const reason of ["executor_offline", "session_not_found", "forbidden"] as const) {
      const server = await fakeLoop(() => ({
        result: {
          status: "failed",
          reason,
          message: `failed because ${reason}`,
        },
      }));
      const tracked: [string, unknown][] = [];
      const track: Track = (event, props) => {
        tracked.push([event, props]);
      };

      try {
        const answer = await readLoopSession(
          { gateway: server.gateway },
          "CYC",
          "sess-1",
          undefined,
          track,
        );
        expect(answer).toEqual({
          kind: "failed",
          reason,
          message: `failed because ${reason}`,
        });
        expect(tracked).toEqual([
          ["loop_session_read", { result: reason, pending_count: 0, truncated: false }],
        ]);
      } finally {
        await server.close();
      }
    }
  });

  test("handles missing server, unreachable gateway, unsupported RPC, and invalid inputs", async () => {
    const tracked: [string, unknown][] = [];
    const track: Track = (event, props) => {
      tracked.push([event, props]);
    };

    expect(await readLoopSession(undefined, "CYC", "sess-1", undefined, track)).toEqual({
      kind: "failed",
      reason: "no_server",
    });
    expect(
      await readLoopSession({ gateway: deadGateway() }, "CYC", "sess-1", undefined, track),
    ).toEqual({
      kind: "failed",
      reason: "no_server",
    });

    const unsupported = await fakeLoop(() => ({
      error: { code: -32601 },
    }));
    try {
      expect(
        await readLoopSession({ gateway: unsupported.gateway }, "CYC", "sess-1", undefined, track),
      ).toEqual({
        kind: "failed",
        reason: "unsupported",
      });
    } finally {
      await unsupported.close();
    }

    const malformed = await fakeLoop(() => ({
      result: { unexpected: true },
    }));
    try {
      expect(
        await readLoopSession({ gateway: malformed.gateway }, "CYC", "sess-1", undefined, track),
      ).toEqual({
        kind: "failed",
        reason: "unreachable",
      });
      expect(
        await readLoopSession({ gateway: malformed.gateway }, "../bad", "sess-1", undefined, track),
      ).toEqual({
        kind: "failed",
        reason: "unreachable",
      });
      expect(
        await readLoopSession({ gateway: malformed.gateway }, "CYC", "   ", undefined, track),
      ).toEqual({
        kind: "failed",
        reason: "unreachable",
      });
      expect(malformed.asked).toHaveLength(1);
    } finally {
      await malformed.close();
    }

    expect(tracked).toEqual([
      ["loop_session_read", { result: "no_server", pending_count: 0, truncated: false }],
      ["loop_session_read", { result: "no_server", pending_count: 0, truncated: false }],
      ["loop_session_read", { result: "unsupported", pending_count: 0, truncated: false }],
      ["loop_session_read", { result: "unreachable", pending_count: 0, truncated: false }],
    ]);
  });
});

describe("desktop main-process Loop permission answer via gateway", () => {
  test("submits approve and deny answers through the gateway with actor metadata", async () => {
    const server = await fakeLoop((asked) => {
      expect(asked.method).toBe(LP.LOOP_SESSION_PERMISSION_ANSWER);
      return {
        result: {
          status: "ok",
          sessionId: asked.params?.sessionId,
          requestId: asked.params?.requestId,
          decision: asked.params?.decision,
        },
      };
    });

    const tracked: [string, unknown][] = [];
    const track: Track = (event, props) => {
      tracked.push([event, props]);
    };

    try {
      const approved = await answerLoopPermission(
        { gateway: server.gateway, actor: () => "alice" },
        "infra.CYC",
        "sess-42",
        "req-1",
        "approve",
        track,
      );
      expect(approved).toEqual({
        kind: "ok",
        sessionId: "sess-42",
        requestId: "req-1",
        decision: "approve",
      });

      const denied = await answerLoopPermission(
        { gateway: server.gateway, actor: () => "bob" },
        "infra.CYC",
        "sess-42",
        "req-2",
        "deny",
        track,
      );
      expect(denied).toEqual({
        kind: "ok",
        sessionId: "sess-42",
        requestId: "req-2",
        decision: "deny",
      });

      expect(server.asked).toEqual([
        {
          method: LP.LOOP_SESSION_PERMISSION_ANSWER,
          params: {
            project: "infra.CYC",
            sessionId: "sess-42",
            requestId: "req-1",
            decision: "approve",
            actor: "alice",
            actorKind: "desktop",
          },
        },
        {
          method: LP.LOOP_SESSION_PERMISSION_ANSWER,
          params: {
            project: "infra.CYC",
            sessionId: "sess-42",
            requestId: "req-2",
            decision: "deny",
            actor: "bob",
            actorKind: "desktop",
          },
        },
      ]);
      expect(tracked).toEqual([
        ["loop_permission_answered", { decision: "approve", result: "ok" }],
        ["loop_permission_answered", { decision: "deny", result: "ok" }],
      ]);
    } finally {
      await server.close();
    }
  });

  test("returns explicit failure reasons when permission is already answered, session ended, executor offline, not found, or forbidden", async () => {
    const reasons = [
      "already_answered",
      "session_ended",
      "executor_offline",
      "not_found",
      "forbidden",
    ] as const;

    for (const reason of reasons) {
      const server = await fakeLoop(() => ({
        result: {
          status: "failed",
          reason,
          message: `cannot answer: ${reason}`,
        },
      }));
      const tracked: [string, unknown][] = [];
      const track: Track = (event, props) => {
        tracked.push([event, props]);
      };

      try {
        const res = await answerLoopPermission(
          { gateway: server.gateway },
          "CYC",
          "sess-1",
          "req-1",
          "approve",
          track,
        );
        expect(res).toEqual({
          kind: "failed",
          reason,
          message: `cannot answer: ${reason}`,
        });
        expect(tracked).toEqual([
          ["loop_permission_answered", { decision: "approve", result: reason }],
        ]);
      } finally {
        await server.close();
      }
    }
  });

  test("handles missing server, unsupported RPC, malformed response, and invalid arguments", async () => {
    const tracked: [string, unknown][] = [];
    const track: Track = (event, props) => {
      tracked.push([event, props]);
    };

    expect(
      await answerLoopPermission(undefined, "CYC", "sess-1", "req-1", "approve", track),
    ).toEqual({
      kind: "failed",
      reason: "no_server",
    });

    const unsupported = await fakeLoop(() => ({
      error: { code: -32601 },
    }));
    try {
      expect(
        await answerLoopPermission(
          { gateway: unsupported.gateway },
          "CYC",
          "sess-1",
          "req-1",
          "deny",
          track,
        ),
      ).toEqual({
        kind: "failed",
        reason: "unsupported",
      });
    } finally {
      await unsupported.close();
    }

    const malformed = await fakeLoop(() => ({
      result: { status: "weird" },
    }));
    try {
      expect(
        await answerLoopPermission(
          { gateway: malformed.gateway },
          "CYC",
          "sess-1",
          "req-1",
          "approve",
          track,
        ),
      ).toEqual({
        kind: "failed",
        reason: "refused",
      });
      expect(
        await answerLoopPermission(
          { gateway: malformed.gateway },
          "../bad",
          "sess-1",
          "req-1",
          "approve",
          track,
        ),
      ).toEqual({
        kind: "failed",
        reason: "refused",
      });
      expect(
        await answerLoopPermission(
          { gateway: malformed.gateway },
          "CYC",
          "",
          "req-1",
          "approve",
          track,
        ),
      ).toEqual({
        kind: "failed",
        reason: "refused",
      });
      expect(
        await answerLoopPermission(
          { gateway: malformed.gateway },
          "CYC",
          "sess-1",
          "req-1",
          "maybe",
          track,
        ),
      ).toEqual({
        kind: "failed",
        reason: "refused",
      });
      expect(malformed.asked).toHaveLength(1);
    } finally {
      await malformed.close();
    }

    expect(tracked).toEqual([
      ["loop_permission_answered", { decision: "approve", result: "no_server" }],
      ["loop_permission_answered", { decision: "deny", result: "unsupported" }],
      ["loop_permission_answered", { decision: "approve", result: "refused" }],
    ]);
  });

  test("IPC dispatch routes loopSession and loopAnswerPermission to main without using manager", () => {
    const own = Object.fromEntries(
      MAIN_METHODS.map((method) => [method, (...args: unknown[]) => ({ method, args })]),
    ) as Handlers;
    const emptyManager = {} as unknown as ManagerApi;
    const call = dispatch(emptyManager, own);

    expect(call("loopSession", ["CYC", "sess-1", { limit: 20 }])).toEqual({
      method: "loopSession",
      args: ["CYC", "sess-1", { limit: 20 }],
    });
    expect(call("loopAnswerPermission", ["CYC", "sess-1", "req-1", "approve"])).toEqual({
      method: "loopAnswerPermission",
      args: ["CYC", "sess-1", "req-1", "approve"],
    });
  });
});
