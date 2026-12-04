import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CycleClient, connectUnix } from "@cycle/client";
import { Daemon, listenUnix } from "@cycle/daemon";
import { CycleErrorCode } from "@cycle/protocol";
// The fake agent is the daemon's own test double; there is no package export for it, so this test reaches into
// apps/daemon/test by path (and `@cycle/daemon` is a devDependency for the same reason).
import { fakeAgent } from "../../../apps/daemon/test/fake-agent.ts";
import {
  DaemonSessions,
  DaemonUnavailableError,
  LeftRequests,
  type RecordEvent,
  readOnlyMode,
  SharedDaemonClient,
} from "../src/ports/sessions.ts";
import type { SessionRole } from "../src/types.ts";

let dir: string;
let cleanup: (() => void | Promise<void>)[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "al-sessions-"));
});
afterEach(async () => {
  for (const clean of cleanup.reverse()) await clean();
  cleanup = [];
  await rm(dir, { recursive: true, force: true });
});

const setup = async (
  fake: ReturnType<typeof fakeAgent>,
  record?: RecordEvent,
  pluginsOf?: (role: SessionRole) => readonly string[] | undefined,
  onPermissionResolved?: (sessionId: string) => void,
  onWaiting: (sessionId: string, title: string) => void = () => {},
) => {
  let daemon = await Daemon.start({
    dataDir: dir,
    agents: [
      fake.definition,
      { ...fake.definition, id: "claude" },
      { ...fake.definition, id: "codex" },
    ],
  });
  let daemonOpen = true;
  const socket = join(dir, "d.sock");
  const listen = () =>
    listenUnix({ path: socket, onConnection: ({ stream }) => void daemon.accept(stream) });
  let server = await listen();
  const sessions = new DaemonSessions(
    () => connectUnix(socket),
    onWaiting,
    record,
    onPermissionResolved,
    undefined,
    pluginsOf,
  );
  await sessions.start();
  cleanup.push(async () => {
    await sessions.close();
    server.close();
    if (daemonOpen) await daemon.close();
  });
  const { sessionId } = await sessions.create({
    role: "dev",
    agent: "fake",
    title: "t",
    cwd: "/tmp",
  });
  return {
    sessions,
    sessionId,
    socket,
    draining: (on: boolean) => daemon.setDraining(on),
    restartDaemon: async () => {
      daemon = await Daemon.start({
        dataDir: dir,
        agents: [
          fake.definition,
          { ...fake.definition, id: "claude" },
          { ...fake.definition, id: "codex" },
        ],
      });
      daemonOpen = true;
      server = await listen();
    },
    stopDaemon: async () => {
      daemonOpen = false;
      // No socket while the daemon is down, as when Cycle is being updated.
      server.close();
      await daemon.close();
    },
  };
};

const context = { run: "CYC-1", role: "dev" as const, worktree: "/tmp", timeoutMs: 5_000 };

test("a turn the daemon's stop ended is marked interrupted", async () => {
  let started!: () => void;
  const running = new Promise<void>((r) => {
    started = r;
  });
  const { sessions, sessionId, stopDaemon, restartDaemon } = await setup(
    fakeAgent({
      onPrompt: async () => {
        started();
        return new Promise(() => {});
      },
    }),
  );
  const turn = sessions.turn(sessionId, "work", context);
  await running;
  await stopDaemon();
  await restartDaemon();
  const result = await turn;
  expect(result.stopReason).toBe("error");
  expect(result.interrupted).toBe(true);
}, 15_000);

test("an error that is not the daemon's stop is not marked", async () => {
  const { sessions, sessionId } = await setup(
    fakeAgent({
      onPrompt: async ({ say }) => {
        await say({
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "error",
          error: { code: CycleErrorCode.AgentExited, message: "boom" },
        });
        return "ended";
      },
    }),
  );
  const result = await sessions.turn(sessionId, "work", context);
  expect(result.stopReason).toBe("error");
  expect(result.interrupted).toBeUndefined();
}, 15_000);

test("after the daemon stops and comes back, the same session takes the turn again", async () => {
  let prompts = 0;
  let started!: () => void;
  const running = new Promise<void>((r) => {
    started = r;
  });
  const { sessions, sessionId, stopDaemon, restartDaemon } = await setup(
    fakeAgent({
      onPrompt: async ({ say }) => {
        prompts++;
        if (prompts === 1) {
          started();
          return new Promise(() => {});
        }
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "a1",
          content: { type: "text", text: "again" },
        });
        return undefined;
      },
    }),
  );
  const first = sessions.turn(sessionId, "work", context);
  await running;
  await stopDaemon();
  await restartDaemon();
  expect((await first).interrupted).toBe(true);
  const second = await sessions.turn(sessionId, "work", context);
  expect(second.stopReason).toBe("end_turn");
  expect(second.text).toContain("again");
}, 20_000);

type Recorded = { run: string; kind: string; data: Record<string, string | number | boolean> };
const recorder = () => {
  const events: Recorded[] = [];
  return {
    events,
    record: ((run, kind, data) => void events.push({ run, kind, data })) as RecordEvent,
  };
};
const call = (command: string) => ({
  subject: {
    type: "tool_call",
    toolCall: { toolCallId: "t1", kind: "execute", rawInput: { command } },
  },
});

test("a request the policy refuses is recorded with its command prefix only", async () => {
  const { events, record } = recorder();
  let answer: unknown;
  const { sessions, sessionId } = await setup(
    fakeAgent({
      onPrompt: async ({ ask }) => {
        answer = await ask(call("git mv secret-token-file other-file"));
        return undefined;
      },
    }),
    record,
  );
  await sessions.turn(sessionId, "work", { ...context, role: "qa" });
  expect(events).toHaveLength(1);
  expect(events[0]).toEqual({
    run: "CYC-1",
    kind: "permission_requested",
    data: {
      role: "qa",
      tool: "execute",
      command: "git mv",
      decision: "deny",
      reason: "a command outside the allowlist",
    },
  });
  expect(JSON.stringify(events)).not.toContain("secret-token-file");
  expect(answer).toBeDefined();
}, 15_000);

test("a request left for a person is recorded, and so is what the person answered", async () => {
  const { events, record } = recorder();
  const { sessions, sessionId, socket } = await setup(
    fakeAgent({
      onPrompt: async ({ ask }) => {
        await ask(call("curl https://example.com/?token=abc"));
        return undefined;
      },
    }),
    record,
  );
  const person = new CycleClient({
    name: "person",
    connect: () => connectUnix(socket),
    events: {
      permission: async (_id, request) => {
        const options = request.options as { optionId: string; kind: string }[];
        const allow = options.find((o) => o.kind === "allow_once");
        return { outcome: "selected", optionId: allow?.optionId ?? "" };
      },
    },
  });
  await person.start();
  cleanup.push(() => person.close());
  await person.watch(sessionId, "/tmp");
  await sessions.turn(sessionId, "work", context);
  const until = Date.now() + 10_000;
  while (events.length < 2 && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  expect(events.map((e) => e.kind)).toEqual(["permission_requested", "permission_answered"]);
  expect(events[0]?.data).toMatchObject({ decision: "ask", tool: "execute", command: "curl" });
  expect(events[1]?.data).toEqual({
    role: "dev",
    tool: "execute",
    command: "curl",
    answer: "allow",
  });
  expect(JSON.stringify(events)).not.toContain("token");
}, 15_000);

test("a request the policy allows writes no event, and a compound command is filed under the part that was refused", async () => {
  const { events, record } = recorder();
  const { sessions, sessionId } = await setup(
    fakeAgent({
      onPrompt: async ({ ask }) => {
        await ask(call("git status"));
        await ask(call("git status && curl secrets.txt"));
        return undefined;
      },
    }),
    record,
  );
  await sessions.turn(sessionId, "work", { ...context, role: "qa" });
  await new Promise((r) => setTimeout(r, 50));
  expect(events).toHaveLength(1);
  expect(events[0]?.data).toMatchObject({ command: "curl", decision: "deny" });
  expect(JSON.stringify(events)).not.toContain("secrets");
}, 15_000);

test("a role's own session plugin skill is allowed in its sessions, and refused in a role without the plugin", async () => {
  const skill = {
    subject: {
      type: "tool_call",
      toolCall: {
        toolCallId: "s1",
        name: "Skill",
        kind: "other",
        rawInput: { skill: "cycle-shape:shape" },
      },
    },
  };
  const answers: unknown[] = [];
  const { events, record } = recorder();
  const { sessions, sessionId } = await setup(
    fakeAgent({
      onPrompt: async ({ ask }) => {
        answers.push(await ask(skill));
        return undefined;
      },
    }),
    record,
    (role) => (role === "shape_qa" ? ["cycle-shape"] : undefined),
  );
  await sessions.turn(sessionId, "work", { ...context, role: "shape_qa" });
  await sessions.turn(sessionId, "work", { ...context, role: "research_qa" });
  await new Promise((r) => setTimeout(r, 50));
  expect(JSON.stringify(answers[0])).toContain("allow");
  expect(JSON.stringify(answers[1])).not.toContain("allow");
  // Only the refusal is on record.
  expect(events.map((e) => (e.data as { role: string; decision: string }).role)).toEqual([
    "research_qa",
  ]);
}, 15_000);

test("the read roots a turn is given are the ones its research policy reads", async () => {
  const { events, record } = recorder();
  // Not under /tmp, the turn's worktree: the read root alone must make it readable.
  const read = {
    subject: {
      type: "tool_call",
      toolCall: {
        toolCallId: "t1",
        kind: "read",
        locations: [{ path: "/srv/research-root/a.md" }],
      },
    },
  };
  const { sessions, sessionId } = await setup(
    fakeAgent({
      onPrompt: async ({ ask }) => {
        await ask(read);
        return undefined;
      },
    }),
    record,
  );
  const research = { ...context, role: "research" as const };
  await sessions.turn(sessionId, "work", { ...research, readRoots: ["/srv/research-root"] });
  await new Promise((r) => setTimeout(r, 50));
  expect(events).toHaveLength(0);
  await sessions.turn(sessionId, "work", research);
  await new Promise((r) => setTimeout(r, 50));
  expect(events).toHaveLength(1);
  expect(events[0]?.data).toMatchObject({ role: "research", tool: "read", decision: "deny" });
  // A planning role (CYC-322) takes its read roots from the turn the same way.
  const shape = { ...context, role: "shape" as const };
  await sessions.turn(sessionId, "work", { ...shape, readRoots: ["/srv/research-root"] });
  await new Promise((r) => setTimeout(r, 50));
  expect(events).toHaveLength(1);
  await sessions.turn(sessionId, "work", shape);
  await new Promise((r) => setTimeout(r, 50));
  expect(events).toHaveLength(2);
  expect(events[1]?.data).toMatchObject({ role: "shape", tool: "read", decision: "deny" });
}, 15_000);

const MODEL_SCHEMA = {
  type: "object",
  properties: {
    mode: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
  },
};

test("create sets model and effort on the new session, and only the ones given", async () => {
  const fake = fakeAgent({}, { configOptions: [], configSchema: MODEL_SCHEMA });
  const { sessions } = await setup(fake);
  const made = (extra: { model?: string; effort?: string }) =>
    sessions.create({ role: "dev", agent: "fake", title: "t", cwd: "/tmp", ...extra });
  const seen = () => fake.log.configs.map((c) => [c.configId, c.value]);
  await made({});
  expect(seen()).toEqual([]);
  await made({ model: "opus", effort: "high" });
  expect(seen()).toEqual([
    ["model", "opus"],
    ["effort", "high"],
  ]);
  fake.log.configs.length = 0;
  await made({ model: "sonnet" });
  expect(seen()).toEqual([["model", "sonnet"]]);
  fake.log.configs.length = 0;
  await made({ effort: "low" });
  expect(seen()).toEqual([["effort", "low"]]);
});

test("create asks the daemon for the session plugins it is given, by name, and none when given none", async () => {
  const fake = fakeAgent({}, { configOptions: [] });
  const daemon = await Daemon.start({
    dataDir: dir,
    agents: [{ ...fake.definition, sessionPlugins: true }],
    sessionPlugins: {
      root: "/shipped",
      marketplace: "cycle-session",
      plugins: [{ name: "cycle-shape", version: "0.1.0", dir: "/shipped/plugins/cycle-shape" }],
    },
  });
  const socket = join(dir, "p.sock");
  const server = await listenUnix({
    path: socket,
    onConnection: ({ stream }) => void daemon.accept(stream),
  });
  const sessions = new DaemonSessions(
    () => connectUnix(socket),
    () => {},
  );
  await sessions.start();
  cleanup.push(async () => {
    await sessions.close();
    server.close();
    await daemon.close();
  });
  await sessions.create({
    role: "shape",
    agent: "fake",
    title: "t",
    cwd: "/tmp",
    plugins: ["cycle-shape"],
  });
  await sessions.create({ role: "dev", agent: "fake", title: "t", cwd: "/tmp" });
  const told = fake.log.news.map((n) => (n._meta as Record<string, unknown>)["cycle/plugins"]);
  expect(told).toEqual([
    [{ name: "cycle-shape", dir: "/shipped/plugins/cycle-shape", marketplace: "cycle-session" }],
    undefined,
  ]);
  // One the daemon does not ship: no session.
  await expect(
    sessions.create({ role: "shape", agent: "fake", title: "t", cwd: "/tmp", plugins: ["nope"] }),
  ).rejects.toThrow(/no session plugin named nope/);
  expect(fake.log.news).toHaveLength(2);
});

// CYC-445 pilot: in Claude's `auto` mode no request reached the policy. The read-only roles are put in `default`.
// CYC-594: Codex read-only roles enter Codex's native `read-only` sandbox mode.
test("create puts read-only roles in default mode for Claude and read-only mode for Codex, and leaves dev alone", async () => {
  const fake = fakeAgent({}, { configOptions: [] });
  const { sessions } = await setup(fake);
  const modes = () => fake.log.configs.filter((c) => c.configId === "mode").map((c) => c.value);
  const readOnlyRoles = [
    "qa",
    "review",
    "research",
    "research_qa",
    "triage",
    "shape",
    "shape_qa",
    "graph_planner",
    "operator",
  ] as const;
  for (const role of readOnlyRoles) {
    fake.log.configs.length = 0;
    await sessions.create({ role, agent: "claude", title: "t", cwd: "/tmp" });
    expect(modes()).toEqual(["default"]);
    fake.log.configs.length = 0;
    await sessions.create({ role, agent: "codex", title: "t", cwd: "/tmp" });
    expect(modes()).toEqual(["read-only"]);
  }
  fake.log.configs.length = 0;
  await sessions.create({ role: "dev", agent: "claude", title: "t", cwd: "/tmp" });
  await sessions.create({ role: "dev", agent: "codex", title: "t", cwd: "/tmp" });
  await sessions.create({ role: "qa", agent: "fake", title: "t", cwd: "/tmp" });
  expect(modes()).toEqual([]);
});

test("readOnlyMode maps all 9 read-only roles for Claude and Codex, and leaves dev and unknown agents alone", () => {
  const readOnlyRoles = [
    "qa",
    "review",
    "research",
    "research_qa",
    "triage",
    "shape",
    "shape_qa",
    "graph_planner",
    "operator",
  ] as const;
  for (const role of readOnlyRoles) {
    expect(readOnlyMode(role, "claude")).toBe("default");
    expect(readOnlyMode(role, "codex")).toBe("read-only");
    expect(readOnlyMode(role, "agy")).toBeUndefined();
  }
  expect(readOnlyMode("dev", "claude")).toBeUndefined();
  expect(readOnlyMode("dev", "codex")).toBeUndefined();
});

test("codex qa session enters read-only mode and policy denies escalated bun test writes without waiting for a person", async () => {
  const { events, record } = recorder();
  let answer: unknown;
  const fake = fakeAgent({
    onPrompt: async ({ ask }) => {
      answer = await ask(call("bun test ./cloud/loop/test/sessions.test.ts"));
      return undefined;
    },
  });
  const { sessions } = await setup(fake, record);
  const created = await sessions.create({
    role: "qa",
    agent: "codex",
    title: "codex qa",
    cwd: "/tmp",
  });
  expect(fake.log.configs.some((c) => c.configId === "mode" && c.value === "read-only")).toBe(true);
  await sessions.turn(created.sessionId, "review", { ...context, role: "qa" });
  expect(events).toHaveLength(1);
  expect(events[0]?.data).toMatchObject({
    role: "qa",
    tool: "execute",
    command: "bun test",
    decision: "deny",
  });
  expect(JSON.stringify(answer)).not.toContain("allow");
}, 15_000);

test("create removes the new session and names the mode when it cannot be set", async () => {
  const fake = fakeAgent({}, { configOptions: [] });
  const { sessions } = await setup(fake);
  fake.control.rejectConfig.add("mode");
  await expect(
    sessions.create({ role: "research", agent: "claude", title: "t", cwd: "/tmp" }),
  ).rejects.toThrow("could not set mode default for the research session");
});

test("create removes the new session and names the setting when setConfig is refused", async () => {
  const fake = fakeAgent({}, { configOptions: [], configSchema: MODEL_SCHEMA });
  const { sessions } = await setup(fake);
  fake.control.rejectConfig.add("effort");
  await expect(
    sessions.create({ role: "qa", agent: "fake", effort: "bogus", title: "t", cwd: "/tmp" }),
  ).rejects.toThrow("could not set effort bogus for the qa session");
});

// The daemon may say the turn ended before it says the request was settled (CYC-446): a request left for a person is
// kept past the end of its turn, until it is settled or the session's next turn starts.
const asked = {
  sessionId: "s1",
  run: "CYC-1",
  request: {
    options: [
      { optionId: "allow", kind: "allow_once" },
      { optionId: "reject", kind: "reject_once" },
    ],
  },
  data: { role: "dev", tool: "execute", command: "curl" },
};

test("an answer that is settled after its turn ended is still recorded with what was asked", () => {
  const left = new LeftRequests();
  left.leave("p1", asked);
  // The turn ends here; nothing is dropped.
  expect(left.settle("p1", { outcome: "selected", optionId: "allow" })).toEqual({
    left: asked,
    answer: "allow",
  });
  expect(left.settle("p1", { outcome: "selected", optionId: "allow" })).toBeUndefined();
});

test("a cancel is not an answer, and the next turn of the session drops what its earlier turns left", () => {
  const left = new LeftRequests();
  left.leave("p1", asked);
  expect(left.settle("p1", { outcome: "cancelled" })).toBeUndefined();
  left.leave("p2", asked);
  left.leave("p3", { ...asked, sessionId: "s2" });
  left.turnStarts("s1");
  expect(left.settle("p2", { outcome: "selected", optionId: "reject" })).toBeUndefined();
  expect(left.settle("p3", { outcome: "selected", optionId: "reject" })?.answer).toBe("deny");
});

test("a prompt sent as the daemon shuts down is sent again once it is back, not a lost session", async () => {
  let prompts = 0;
  const { sessions, sessionId, stopDaemon, restartDaemon } = await setup(
    fakeAgent({
      onPrompt: async ({ say }) => {
        prompts++;
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "a1",
          content: { type: "text", text: "ok" },
        });
        return undefined;
      },
    }),
  );
  // Warm the session so it is watched, then shut the daemon down and send in the same breath.
  await sessions.turn(sessionId, "first", context);
  const stopping = stopDaemon();
  const turn = sessions.turn(sessionId, "second", context);
  await stopping;
  await restartDaemon();
  const result = await turn;
  expect(result.stopReason).toBe("end_turn");
  expect(result.text).toContain("ok");
  expect(prompts).toBe(2);
}, 20_000);

test("a prompt queued while the daemon drains is run once, by the new daemon, and the loop waits for it", async () => {
  const seen: string[] = [];
  const { sessions, sessionId, draining, stopDaemon, restartDaemon } = await setup(
    fakeAgent({
      onPrompt: async ({ prompt, say }) => {
        seen.push(JSON.stringify(prompt));
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "a1",
          content: { type: "text", text: "ok" },
        });
        return undefined;
      },
    }),
  );
  await sessions.turn(sessionId, "first", context);
  draining(true);
  const turn = sessions.turn(sessionId, "held", context);
  // Wait until the daemon has queued it, then switch.
  await new Promise((r) => setTimeout(r, 300));
  expect(seen).toHaveLength(1);
  await stopDaemon();
  await restartDaemon();
  const result = await turn;
  expect(result.stopReason).toBe("end_turn");
  expect(seen).toHaveLength(2);
}, 20_000);

test("DaemonSessions.create against an older daemon without session/new worktree meta fails clearly without listSessions", async () => {
  const socket = join(dir, "legacy-daemon.sock");
  let listCalls = 0;
  let seq = 0;
  const server = await listenUnix({
    path: socket,
    onConnection: ({ stream }) => {
      const reader = stream.readable.getReader();
      const writer = stream.writable.getWriter();
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            const msg = value as { id?: number; method?: string; params?: Record<string, unknown> };
            if (msg.id === undefined) continue;
            if (msg.method === "initialize") {
              await writer.write({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: 2,
                  info: { name: "cycle", version: "0.1.0" },
                  capabilities: { session: {} },
                  _meta: { "cycle/capabilities": { worktrees: true } },
                },
              });
            } else if (msg.method === "session/new") {
              seq += 1;
              await writer.write({
                jsonrpc: "2.0",
                id: msg.id,
                result: { sessionId: `legacy-${seq}` },
              });
            } else if (msg.method === "session/list") {
              listCalls += 1;
              await writer.write({ jsonrpc: "2.0", id: msg.id, result: { sessions: [] } });
            } else {
              await writer.write({ jsonrpc: "2.0", id: msg.id, result: {} });
            }
          }
        } catch {}
      })();
    },
  });
  cleanup.push(() => server.close());

  const daemonSessions = new DaemonSessions(
    () => connectUnix(socket),
    () => {},
  );
  await daemonSessions.start();
  cleanup.push(() => daemonSessions.close());
  await expect(
    daemonSessions.create({
      role: "dev",
      agent: "fake",
      title: "Daemon legacy",
      cwd: "/repo",
      worktree: { base: "main", name: "auto/cyc-legacy-daemon" },
    }),
  ).rejects.toThrow("upgrade daemon");
  expect(listCalls).toBe(0);

  try {
    await daemonSessions.worktreeClient.worktreeGit({ op: "head", cwd: "/repo", timeoutMs: 5_000 });
    throw new Error("expected worktreeGit to reject on legacy daemon");
  } catch (err) {
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(DaemonUnavailableError);
    expect((err as Error).message).toContain("too old");
  }
}, 15_000);

test("DaemonSessions.worktreeClient throws DaemonUnavailableError on mid-call disconnect and closed client", async () => {
  const socket = join(dir, "drop-mid-call.sock");
  let dropCurrent: (() => void) | undefined;
  const server = await listenUnix({
    path: socket,
    onConnection: ({ stream, close }) => {
      dropCurrent = close;
      const reader = stream.readable.getReader();
      const writer = stream.writable.getWriter();
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            const msg = value as { id?: number; method?: string };
            if (msg.id === undefined) continue;
            if (msg.method === "initialize") {
              await writer.write({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: 2,
                  info: { name: "cycle", version: "0.1.0" },
                  capabilities: { session: {} },
                  _meta: { "cycle/capabilities": { worktrees: true, worktreeExec: true } },
                },
              });
            } else if (msg.method === "_cycle/worktree/git") {
              // Simulate the daemon crashing / socket dropping while an RPC is in flight.
              close();
              break;
            }
          }
        } catch {
          // Connection closed.
        }
      })();
    },
  });
  cleanup.push(() => server.close());

  const sessions = new DaemonSessions(
    () => connectUnix(socket),
    () => {},
  );
  await sessions.start();
  cleanup.push(() => sessions.close());

  // 1. Mid-call socket drop -> DaemonUnavailableError.
  await expect(
    sessions.worktreeClient.worktreeGit({ op: "head", cwd: "/tmp", timeoutMs: 5_000 }),
  ).rejects.toBeInstanceOf(DaemonUnavailableError);
  expect(dropCurrent).toBeDefined();

  // 2. Closed client -> DaemonUnavailableError.
  await sessions.close();
  await expect(
    sessions.worktreeClient.worktreeVerify({
      cwd: "/tmp",
      runKey: "CYC-1",
      argv: ["bun", "-v"],
      timeoutMs: 5_000,
    }),
  ).rejects.toBeInstanceOf(DaemonUnavailableError);
}, 15_000);

test("active session updates invoke onActivity, permission waits do not, and silent turns still time out (CYC-600)", async () => {
  let activities = 0;
  let duringWaitActivities = 0;
  let waitingForPerson = false;
  let waitingDuring = -1;
  let waitEntered!: () => void;
  const enteredWait = new Promise<void>((r) => {
    waitEntered = r;
  });
  let resolvedSeen!: () => void;
  const sawResolved = new Promise<void>((r) => {
    resolvedSeen = r;
  });
  let sayDuringWait!: () => Promise<void>;
  const { sessions, sessionId, socket } = await setup(
    fakeAgent({
      onPrompt: async ({ say, ask }) => {
        await say({
          sessionUpdate: "agent_thought_chunk",
          messageId: "t1",
          content: { type: "text", text: "thinking" },
        });
        await say({
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "Run check",
          kind: "execute",
          status: "in_progress",
        });
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "working" },
        });
        sayDuringWait = () =>
          say({
            sessionUpdate: "agent_message_chunk",
            messageId: "m-wait",
            content: { type: "text", text: "while waiting" },
          });
        await ask(call("curl https://example.com/"));
        await sawResolved;
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m2",
          content: { type: "text", text: "done" },
        });
        return undefined;
      },
    }),
    undefined,
    undefined,
    () => {
      waitingForPerson = false;
      resolvedSeen();
    },
    () => {
      waitingForPerson = true;
      waitEntered();
    },
  );
  const person = new CycleClient({
    name: "person-activity",
    connect: () => connectUnix(socket),
    events: {
      permission: async (_id, request) => {
        await enteredWait;
        waitingDuring = sessions.waitingIn(sessionId);
        await sayDuringWait();
        await new Promise((r) => setTimeout(r, 50));
        const options = request.options as { optionId: string; kind: string }[];
        const allow = options.find((o) => o.kind === "allow_once");
        return { outcome: "selected", optionId: allow?.optionId ?? "" };
      },
    },
  });
  await person.start();
  cleanup.push(() => person.close());
  await person.watch(sessionId, "/tmp");

  const result = await sessions.turn(sessionId, "work", {
    ...context,
    onActivity: () => {
      if (waitingForPerson) duringWaitActivities++;
      else activities++;
    },
  });
  expect(result.stopReason).toBe("end_turn");
  expect(activities).toBeGreaterThanOrEqual(4);
  expect(duringWaitActivities).toBe(0);
  expect(waitingDuring).toBe(1);
  expect(sessions.waitingIn(sessionId)).toBe(0);
}, 20_000);

test("a silent turn with no session updates still times out after timeoutMs (CYC-600)", async () => {
  const { sessions, sessionId } = await setup(
    fakeAgent({
      onPrompt: ({ cancelled }) => cancelled,
    }),
  );
  let activities = 0;
  const timedOut = await sessions.turn(sessionId, "hang", {
    ...context,
    timeoutMs: 1_500,
    onActivity: () => {
      activities++;
    },
  });
  expect(timedOut.timedOut).toBe(true);
  expect(activities).toBe(0);
}, 15_000);

test("DaemonSessions.cancel settles an active turn promptly without a 5s daemon-stop stall", async () => {
  let started!: () => void;
  const running = new Promise<void>((r) => {
    started = r;
  });
  const { sessions, sessionId } = await setup(
    fakeAgent({
      onPrompt: async ({ cancelled }) => {
        started();
        await cancelled;
        return "cancelled";
      },
    }),
  );
  const turn = sessions.turn(sessionId, "hang", context);
  await running;
  const t0 = Date.now();
  await sessions.cancel(sessionId);
  const res = await turn;
  expect(Date.now() - t0).toBeLessThan(500);
  expect(res.interrupted).toBe(true);
}, 10_000);

test("SharedDaemonClient holds unclaimed session permission requests open for a human client instead of cancelling them", async () => {
  let answerSeen: unknown;
  const fake = fakeAgent({
    onPrompt: async ({ ask }) => {
      answerSeen = await ask(call("curl https://example.com/"));
      return undefined;
    },
  });
  const daemon = await Daemon.start({ dataDir: dir, agents: [fake.definition] });
  const socket = join(dir, "shared.sock");
  const server = await listenUnix({
    path: socket,
    onConnection: ({ stream }) => void daemon.accept(stream),
  });
  const shared = new SharedDaemonClient(() => connectUnix(socket));
  await shared.start();
  const projectA = new DaemonSessions(shared, () => {});
  await projectA.start();

  const human = new CycleClient({
    name: "desktop-human",
    connect: () => connectUnix(socket),
    events: {
      permission: async (_id, request) => {
        await new Promise((r) => setTimeout(r, 40));
        const options = request.options as { optionId: string; kind: string }[];
        const allow = options.find((o) => o.kind === "allow_once");
        return { outcome: "selected", optionId: allow?.optionId ?? "" };
      },
    },
  });
  await human.start();
  cleanup.push(async () => {
    await human.close();
    await projectA.close();
    await shared.close();
    server.close();
    await daemon.close();
  });

  const created = await human.createSession({ agent: "fake", cwd: "/tmp" });
  await human.watch(created.sessionId, "/tmp");
  await shared.client.watch(created.sessionId, "/tmp");
  await human.prompt(created.sessionId, [{ type: "text", text: "go" }]);
  const deadline = Date.now() + 5_000;
  while (answerSeen === undefined && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(JSON.stringify(answerSeen)).toContain("allow");
}, 10_000);
