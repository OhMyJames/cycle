import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CycleClient, connectUnix } from "@cycle/client";
import { Daemon, listenUnix } from "@cycle/daemon";
import {
  LoopSessionGetResultSchema,
  LoopSessionPermissionAnswerResultSchema,
} from "@cycle/protocol/loop";
import { fakeAgent } from "../../../apps/daemon/test/fake-agent.ts";
import { PermissionNotices } from "../src/permission-notice.ts";
import {
  DaemonSessions,
  LeftRequests,
  type RecordEvent,
  SharedDaemonClient,
} from "../src/ports/sessions.ts";

let dir: string;
let cleanup: (() => void | Promise<void>)[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "al-session-perm-"));
});

afterEach(async () => {
  for (const clean of cleanup.reverse()) await clean();
  cleanup = [];
  await rm(dir, { recursive: true, force: true });
});

const call = (command: string) => ({
  title: `Run ${command}`,
  subject: {
    type: "tool_call",
    toolCall: { toolCallId: "t1", title: `Run ${command}`, kind: "execute", rawInput: { command } },
  },
});

const waitFor = async (pred: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!pred() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
  if (!pred()) throw new Error("timed out waiting for condition");
};

const setup = async (
  fake: ReturnType<typeof fakeAgent>,
  opts: {
    record?: RecordEvent;
    onWaiting?: (sessionId: string, title: string) => void;
    onPermissionResolved?: (sessionId: string) => void;
  } = {},
) => {
  const daemon = await Daemon.start({ dataDir: dir, agents: [fake.definition] });
  let daemonOpen = true;
  const socket = join(dir, "d.sock");
  const server = await listenUnix({
    path: socket,
    onConnection: ({ stream }) => void daemon.accept(stream),
  });
  const shared = new SharedDaemonClient(() => connectUnix(socket));
  await shared.start();
  const sessions = new DaemonSessions(
    shared,
    opts.onWaiting ?? (() => {}),
    opts.record,
    opts.onPermissionResolved,
    "infra.CYC",
  );
  await sessions.start();
  cleanup.push(async () => {
    await sessions.close();
    await shared.close();
    server.close();
    if (daemonOpen) await daemon.close();
  });
  const { sessionId } = await sessions.create({
    role: "dev",
    agent: "fake",
    title: "loop dev",
    cwd: "/tmp",
  });
  return {
    daemon,
    socket,
    shared,
    sessions,
    sessionId,
    stopDaemon: async () => {
      daemonOpen = false;
      server.close();
      await daemon.close();
    },
  };
};

const context = { run: "CYC-669", role: "dev" as const, worktree: "/tmp", timeoutMs: 10_000 };

test("LeftRequests lists pending requests per session and tracks settled ids", () => {
  const left = new LeftRequests();
  const entry = {
    sessionId: "s-1",
    run: "CYC-669",
    request: {
      ...call("curl https://example.com/"),
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow once" },
        { optionId: "reject", kind: "reject_once", name: "Reject once" },
      ],
    },
    data: { role: "dev", tool: "execute", command: "curl" },
  };
  left.leave("req-1", entry);
  expect(left.pendingFor("s-1")).toEqual([{ requestId: "req-1", left: entry }]);
  expect(left.pendingFor("s-2")).toEqual([]);
  expect(left.hasSettled("req-1")).toBe(false);

  const settled = left.settle("req-1", { outcome: "selected", optionId: "allow" });
  expect(settled).toEqual({ left: entry, answer: "allow" });
  expect(left.pendingFor("s-1")).toEqual([]);
  expect(left.hasSettled("req-1")).toBe(true);
});

test("readSession exposes content and pending permission, approve continues session once only and clears notice timer", async () => {
  let answerSeen: unknown;
  let noticeFired = false;
  const notices = new PermissionNotices({
    delayMs: () => 50,
    now: () => new Date(),
    fire: async () => {
      noticeFired = true;
    },
  });
  cleanup.push(() => notices.close());

  const events: Array<{ run: string; kind: string; data: Record<string, unknown> }> = [];
  let waitingSeen = false;
  const { sessions, sessionId } = await setup(
    fakeAgent({
      onPrompt: async ({ say, ask }) => {
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Need permission to run curl." },
        });
        answerSeen = await ask(call("curl https://example.com/"));
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m2",
          content: { type: "text", text: "Continuing after approval." },
        });
        return undefined;
      },
    }),
    {
      record: (run, kind, data) => void events.push({ run, kind, data }),
      onWaiting: (sid, title) => {
        waitingSeen = true;
        notices.waiting(sid, title);
      },
      onPermissionResolved: (sid) => notices.answered(sid),
    },
  );

  const turn = sessions.turn(sessionId, "fetch status", context);
  await waitFor(() => waitingSeen);

  const read = await sessions.readSession(sessionId);
  const parsedRead = LoopSessionGetResultSchema.parse(read);
  expect(parsedRead.status).toBe("ok");
  if (parsedRead.status !== "ok") throw new Error("expected ok");
  expect(parsedRead.state).toBe("waiting");
  expect(parsedRead.entries.some((e) => e.text.includes("Need permission to run curl."))).toBe(
    true,
  );
  expect(parsedRead.pendingPermissions).toHaveLength(1);
  const perm = parsedRead.pendingPermissions[0];
  if (!perm) throw new Error("expected pending permission");
  expect(perm.tool).toBe("execute");
  expect(perm.command).toBe("curl");
  expect(perm.title).toBe("Allow it?");

  const answered = await sessions.answerPermission(
    sessionId,
    perm.requestId,
    "approve",
    "Alice (alice@example.com)",
  );
  expect(LoopSessionPermissionAnswerResultSchema.parse(answered)).toEqual({
    status: "ok",
    sessionId,
    requestId: perm.requestId,
    decision: "approve",
  });

  // Duplicate answer must fail explicitly with already_answered.
  const duplicate = await sessions.answerPermission(sessionId, perm.requestId, "approve");
  expect(LoopSessionPermissionAnswerResultSchema.parse(duplicate)).toEqual({
    status: "failed",
    reason: "already_answered",
    message: expect.any(String),
  });

  const turnResult = await turn;
  expect(turnResult.stopReason).toBe("end_turn");
  expect(turnResult.text).toContain("Continuing after approval.");
  expect(JSON.stringify(answerSeen)).toContain("allow");

  // Wait past the notice delay to confirm the timer was cleared.
  await new Promise((r) => setTimeout(r, 80));
  expect(noticeFired).toBe(false);
  const answeredEvents = events.filter((e) => e.kind === "permission_answered");
  expect(answeredEvents).toHaveLength(1);
  expect(answeredEvents[0]?.data).toMatchObject({
    answer: "allow",
    actor: "Alice (alice@example.com)",
  });
}, 10_000);

test("deny answers pending permission with rejection and continues session", async () => {
  let answerSeen: unknown;
  let waitingSeen = false;
  const { sessions, sessionId } = await setup(
    fakeAgent({
      onPrompt: async ({ say, ask }) => {
        answerSeen = await ask(call("curl https://example.com/"));
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Handled denial cleanly." },
        });
        return undefined;
      },
    }),
    {
      onWaiting: () => {
        waitingSeen = true;
      },
    },
  );

  const turn = sessions.turn(sessionId, "try curl", context);
  await waitFor(() => waitingSeen);

  const read = await sessions.readSession(sessionId);
  if (read.status !== "ok") throw new Error("expected ok");
  const reqId = read.pendingPermissions[0]?.requestId;
  if (!reqId) throw new Error("expected pending permission");

  const denied = await sessions.answerPermission(sessionId, reqId, "deny");
  expect(denied).toEqual({
    status: "ok",
    sessionId,
    requestId: reqId,
    decision: "deny",
  });

  const turnResult = await turn;
  expect(turnResult.stopReason).toBe("end_turn");
  expect(turnResult.text).toContain("Handled denial cleanly.");
  expect(JSON.stringify(answerSeen)).toContain("deny");

  const again = await sessions.answerPermission(sessionId, reqId, "approve");
  expect(again).toMatchObject({ status: "failed", reason: "already_answered" });
}, 10_000);

test("ended session returns session_ended when answering and replays bounded history via executor channel", async () => {
  const { sessions, shared, sessionId } = await setup(
    fakeAgent({
      onPrompt: async ({ say }) => {
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "First response." },
        });
        return undefined;
      },
    }),
  );

  await sessions.turn(sessionId, "hello", context);

  // Answering a permission on an ended session returns explicit session_ended failure.
  const ans = await sessions.answerPermission(sessionId, "stale-req", "approve");
  expect(ans).toMatchObject({ status: "failed", reason: "session_ended" });

  // A fresh DaemonSessions sharing the executor channel can still read the ended session via replay.
  const reader = new DaemonSessions(shared, () => {});
  await reader.start();
  cleanup.push(() => reader.close());

  const replayed = await reader.readSession(sessionId, { limit: 1 });
  expect(replayed.status).toBe("ok");
  if (replayed.status !== "ok") throw new Error("expected ok");
  expect(replayed.state).toBe("ended");
  expect(replayed.pendingPermissions).toEqual([]);
  expect(replayed.entries).toHaveLength(1);
  expect(replayed.entries[0]?.text).toContain("First response.");
  expect(replayed.truncated).toBe(true);
}, 10_000);

test("offline executor returns explicit executor_offline failure for read and answer", async () => {
  let waitingSeen = false;
  const { sessions, sessionId, stopDaemon } = await setup(
    fakeAgent({
      onPrompt: async ({ ask }) => {
        await ask(call("curl https://example.com/"));
        return undefined;
      },
    }),
    {
      onWaiting: () => {
        waitingSeen = true;
      },
    },
  );

  const turn = sessions.turn(sessionId, "go", context);
  await waitFor(() => waitingSeen);

  const before = await sessions.readSession(sessionId);
  if (before.status !== "ok") throw new Error("expected ok");
  const reqId = before.pendingPermissions[0]?.requestId;
  if (!reqId) throw new Error("expected pending permission");

  await stopDaemon();
  await waitFor(() => sessions.connected === false);

  const readOffline = await sessions.readSession(sessionId);
  expect(readOffline).toMatchObject({ status: "failed", reason: "executor_offline" });

  const ansOffline = await sessions.answerPermission(sessionId, reqId, "approve");
  expect(ansOffline).toMatchObject({ status: "failed", reason: "executor_offline" });

  // Prevent unhandled rejection from the abandoned turn after daemon shutdown.
  void turn.catch(() => {});
}, 10_000);

test("external client answering permission marks it already_answered for Loop", async () => {
  let waitingSeen = false;
  const { sessions, sessionId, socket } = await setup(
    fakeAgent({
      onPrompt: async ({ ask }) => {
        await ask(call("curl https://example.com/"));
        return undefined;
      },
    }),
    {
      onWaiting: () => {
        waitingSeen = true;
      },
    },
  );

  const turn = sessions.turn(sessionId, "go", context);
  await waitFor(() => waitingSeen);

  const before = await sessions.readSession(sessionId);
  if (before.status !== "ok") throw new Error("expected ok");
  const reqId = before.pendingPermissions[0]?.requestId;
  if (!reqId) throw new Error("expected pending permission");

  const external = new CycleClient({
    name: "external-desktop",
    connect: () => connectUnix(socket),
    events: {
      permission: async (_sid, req) => {
        const opts = req.options as Array<{ optionId: string; kind: string }>;
        const allow = opts.find((o) => o.kind === "allow_once");
        return { outcome: "selected", optionId: allow?.optionId ?? "" };
      },
    },
  });
  await external.start();
  cleanup.push(() => external.close());
  await external.watch(sessionId, "/tmp");

  await turn;

  const after = await sessions.answerPermission(sessionId, reqId, "approve");
  expect(after).toMatchObject({ status: "failed", reason: "already_answered" });
}, 10_000);

test("unknown session or request returns explicit not_found / session_not_found failure", async () => {
  const { sessions } = await setup(fakeAgent({ onPrompt: async () => undefined }));

  const missingRead = await sessions.readSession("does-not-exist");
  expect(missingRead).toMatchObject({ status: "failed", reason: "session_not_found" });

  const missingAnswer = await sessions.answerPermission("does-not-exist", "req-x", "approve");
  expect(missingAnswer).toMatchObject({ status: "failed", reason: "not_found" });
}, 10_000);

test("SharedDaemonClient preserves active session buffer over older ended sessions when evicting", async () => {
  let releaseActive: (() => void) | undefined;
  let activeStarted = false;
  const {
    shared,
    sessions,
    sessionId: activeId,
  } = await setup(
    fakeAgent({
      onPrompt: async ({ prompt, say }) => {
        const text = JSON.stringify(prompt);
        if (text.includes("hold-active")) {
          await say({
            sessionUpdate: "agent_message_chunk",
            messageId: "m-active",
            content: { type: "text", text: "still running" },
          });
          activeStarted = true;
          await new Promise<void>((resolve) => {
            releaseActive = resolve;
          });
          return undefined;
        }
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m-done",
          content: { type: "text", text: "done" },
        });
        return undefined;
      },
    }),
  );

  const activeTurn = sessions.turn(activeId, "hold-active", context);
  await waitFor(() => activeStarted);

  const endedIds: string[] = [];
  for (let i = 0; i < 105; i++) {
    const { sessionId } = await sessions.create({
      role: "dev",
      agent: "fake",
      title: `s-${i}`,
      cwd: "/tmp",
    });
    await sessions.turn(sessionId, `msg-${i}`, context);
    endedIds.push(sessionId);
  }

  expect(shared.sessionState(activeId)).toBe("active");
  const readActive = await sessions.readSession(activeId);
  expect(readActive.status).toBe("ok");
  if (readActive.status !== "ok") throw new Error("expected ok");
  expect(readActive.entries.some((e) => e.text.includes("still running"))).toBe(true);
  const evictedId = endedIds[0] ?? "";
  expect(shared.sessionState(evictedId)).toBeUndefined();

  // Re-reading an evicted session must replay its history from the start instead of returning empty.
  const rereadEvicted = await sessions.readSession(evictedId);
  expect(rereadEvicted.status).toBe("ok");
  if (rereadEvicted.status !== "ok") throw new Error("expected ok");
  expect(rereadEvicted.state).toBe("ended");
  expect(rereadEvicted.entries.some((e) => e.text.includes("msg-0"))).toBe(true);
  expect(rereadEvicted.entries.some((e) => e.text.includes("done"))).toBe(true);

  releaseActive?.();
  await activeTurn;
}, 20_000);

test("approve rejects permission requests that only offer allow_always without allow_once", async () => {
  let answerSeen: unknown;
  let waitingSeen = false;
  const { sessions, sessionId } = await setup(
    fakeAgent({
      onPrompt: async ({ ask }) => {
        answerSeen = await ask({
          ...call("curl https://example.com/"),
          options: [
            { optionId: "always", name: "Allow always", kind: "allow_always" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        return undefined;
      },
    }),
    {
      onWaiting: () => {
        waitingSeen = true;
      },
    },
  );

  const turn = sessions.turn(sessionId, "run curl", context);
  await waitFor(() => waitingSeen);

  const read = await sessions.readSession(sessionId);
  if (read.status !== "ok") throw new Error("expected ok");
  const reqId = read.pendingPermissions[0]?.requestId;
  if (!reqId) throw new Error("expected pending permission");

  const approved = await sessions.answerPermission(sessionId, reqId, "approve");
  expect(approved).toMatchObject({
    status: "failed",
    reason: "not_found",
  });
  expect(answerSeen).toBeUndefined();

  // Denying the still-pending request succeeds and finishes the turn cleanly.
  const denied = await sessions.answerPermission(sessionId, reqId, "deny");
  expect(denied).toEqual({ status: "ok", sessionId, requestId: reqId, decision: "deny" });
  const result = await turn;
  expect(result.stopReason).toBe("end_turn");
  expect(JSON.stringify(answerSeen)).toContain("deny");
}, 10_000);

test("read-only gateway session reads do not leave sessions watched across reconnects", async () => {
  const { sessions, socket, sessionId } = await setup(
    fakeAgent({
      onPrompt: async ({ say }) => {
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Historical transcript." },
        });
        return undefined;
      },
    }),
  );

  await sessions.turn(sessionId, "hello history", context);

  let connects = 0;
  let firstChannel: Awaited<ReturnType<typeof connectUnix>> | undefined;
  let resumedAfterReconnect = 0;
  const readerShared = new SharedDaemonClient(async () => {
    connects += 1;
    const ch = await connectUnix(socket);
    if (connects === 1) firstChannel = ch;
    return ch;
  });
  const unsub = readerShared.subscribe({
    update: (sid, u) => {
      if (connects >= 2 && sid === sessionId && u.sessionUpdate === "replay_complete") {
        resumedAfterReconnect += 1;
      }
    },
  });
  await readerShared.start();
  cleanup.push(async () => {
    unsub();
    await readerShared.close();
  });

  const firstRead = await readerShared.readSessionHistory(sessionId);
  expect(firstRead.status).toBe("ok");
  if (firstRead.status !== "ok") throw new Error("expected ok");
  expect(firstRead.entries.some((e) => e.text.includes("Historical transcript."))).toBe(true);

  // Trigger a real reconnect and confirm the read-only session is not re-attached automatically.
  firstChannel?.close();
  await waitFor(() => connects >= 2 && readerShared.state === "connected");
  expect(resumedAfterReconnect).toBe(0);

  // Reading the session again after reconnect replays cleanly from the start.
  const afterReconnect = await readerShared.readSessionHistory(sessionId);
  expect(afterReconnect.status).toBe("ok");
  if (afterReconnect.status !== "ok") throw new Error("expected ok");
  expect(afterReconnect.entries.some((e) => e.text.includes("Historical transcript."))).toBe(true);
}, 10_000);

test("reading an ended session then resuming a new turn does not duplicate replayed history entries", async () => {
  const { sessions, socket, sessionId } = await setup(
    fakeAgent({
      onPrompt: async ({ prompt, say }) => {
        const text = JSON.stringify(prompt);
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: text.includes("first") ? "m1" : "m2",
          content: {
            type: "text",
            text: text.includes("first") ? "First turn reply." : "Second turn reply.",
          },
        });
        return undefined;
      },
    }),
  );

  await sessions.turn(sessionId, "first prompt", context);

  const shared2 = new SharedDaemonClient(() => connectUnix(socket));
  await shared2.start();
  const sessions2 = new DaemonSessions(shared2, () => {});
  await sessions2.start();
  cleanup.push(async () => {
    await sessions2.close();
    await shared2.close();
  });

  const beforeResume = await sessions2.readSession(sessionId);
  expect(beforeResume.status).toBe("ok");
  if (beforeResume.status !== "ok") throw new Error("expected ok");
  expect(beforeResume.entries.filter((e) => e.text.includes("first prompt"))).toHaveLength(1);
  expect(beforeResume.entries.filter((e) => e.text.includes("First turn reply."))).toHaveLength(1);

  const resumed = await sessions2.turn(sessionId, "second prompt", context);
  expect(resumed.stopReason).toBe("end_turn");
  expect(resumed.text).toContain("Second turn reply.");

  const afterResume = await sessions2.readSession(sessionId);
  expect(afterResume.status).toBe("ok");
  if (afterResume.status !== "ok") throw new Error("expected ok");
  expect(
    afterResume.entries.filter((e) => e.kind === "user" && e.text.includes("first prompt")),
  ).toHaveLength(1);
  expect(
    afterResume.entries.filter(
      (e) => e.kind === "assistant" && e.text.includes("First turn reply."),
    ),
  ).toHaveLength(1);
  expect(
    afterResume.entries.filter((e) => e.kind === "user" && e.text.includes("second prompt")),
  ).toHaveLength(1);
  expect(
    afterResume.entries.filter(
      (e) => e.kind === "assistant" && e.text.includes("Second turn reply."),
    ),
  ).toHaveLength(1);
}, 10_000);

test("reconnect drops ended turn buffers while keeping active turn buffers", async () => {
  let releaseActive: (() => void) | undefined;
  let activeStarted = false;
  const fake = fakeAgent({
    onPrompt: async ({ prompt, say }) => {
      const text = JSON.stringify(prompt);
      if (text.includes("hold-active")) {
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m-active",
          content: { type: "text", text: "active output" },
        });
        activeStarted = true;
        await new Promise<void>((resolve) => {
          releaseActive = resolve;
        });
        return undefined;
      }
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m-ended",
        content: { type: "text", text: "ended output" },
      });
      return undefined;
    },
  });

  const daemon = await Daemon.start({ dataDir: dir, agents: [fake.definition] });
  const socket = join(dir, "d-reconnect.sock");
  const server = await listenUnix({
    path: socket,
    onConnection: ({ stream }) => void daemon.accept(stream),
  });
  let connects = 0;
  let firstChannel: Awaited<ReturnType<typeof connectUnix>> | undefined;
  const shared = new SharedDaemonClient(async () => {
    connects += 1;
    const ch = await connectUnix(socket);
    if (connects === 1) firstChannel = ch;
    return ch;
  });
  await shared.start();
  const sessions = new DaemonSessions(shared, () => {});
  await sessions.start();
  cleanup.push(async () => {
    releaseActive?.();
    await sessions.close();
    await shared.close();
    server.close();
    await daemon.close();
  });

  const { sessionId: endedId } = await sessions.create({
    role: "dev",
    agent: "fake",
    title: "ended session",
    cwd: "/tmp",
  });
  const { sessionId: activeId } = await sessions.create({
    role: "dev",
    agent: "fake",
    title: "active session",
    cwd: "/tmp",
  });

  await sessions.turn(endedId, "finish now", context);
  const activeTurn = sessions.turn(activeId, "hold-active", context);
  await waitFor(() => activeStarted);

  expect(shared.sessionState(endedId)).toBe("ended");
  expect(shared.sessionState(activeId)).toBe("active");

  firstChannel?.close();
  await waitFor(() => connects >= 2 && shared.state === "connected");

  expect(shared.sessionState(endedId)).toBeUndefined();
  expect(shared.sessionState(activeId)).toBe("active");

  releaseActive?.();
  await activeTurn;
}, 10_000);

test("concurrent gateway readSession replay does not unwatch or suppress updates for a starting turn", async () => {
  const { sessions, socket, sessionId } = await setup(
    fakeAgent({
      onPrompt: async ({ prompt, say }) => {
        const text = JSON.stringify(prompt);
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: text.includes("first") ? "m1" : "m2",
          content: {
            type: "text",
            text: text.includes("first") ? "Initial history." : "Concurrent turn output.",
          },
        });
        return undefined;
      },
    }),
  );

  await sessions.turn(sessionId, "first prompt", context);

  const shared2 = new SharedDaemonClient(() => connectUnix(socket));
  await shared2.start();
  const sessions2 = new DaemonSessions(shared2, () => {});
  await sessions2.start();
  cleanup.push(async () => {
    await sessions2.close();
    await shared2.close();
  });

  const [readRes, turnRes] = await Promise.all([
    sessions2.readSession(sessionId),
    sessions2.turn(sessionId, "concurrent prompt", context),
  ]);

  expect(readRes.status).toBe("ok");
  expect(turnRes.stopReason).toBe("end_turn");
  expect(turnRes.text).toContain("Concurrent turn output.");
}, 10_000);
