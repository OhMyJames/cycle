import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectUnix } from "@cycle/client";
import { Daemon, listenUnix } from "@cycle/daemon";
import type {
  AppEvent,
  LoopActFailure,
  LoopAction,
  LoopTicketWriteFailure,
  SessionSummary,
} from "@cycle/ui/api";
import { AppStore, TURN_INTO_TICKET_PROMPT } from "@cycle/ui/store";
import { buildSessionTree } from "../../../packages/ui/src/session-tree.ts";
import { fakeBridge, SIGNED_IN } from "../../../packages/ui/test/fake-bridge.ts";
import { fakeAgent } from "../../daemon/test/fake-agent.ts";
import {
  actOnGraph,
  actOnMany,
  actOnTicket,
  answerBoard,
  answerNotices,
  answerOperatorActions,
  answerRun,
  answerRuns,
  answerStats,
  answerTicket,
  answerTimeline,
  applySessionTicketLinks,
  attachTicketDocument,
  type Called,
  type ChatDeps,
  callLoop,
  cancelLoopRun,
  createTicket,
  createTicketDocument,
  detachTicketDocument,
  dismissBlockedLoopRun,
  dismissNotices,
  extractBodySteps,
  fileProjectChatStore,
  fileSessionTicketLinkStore,
  fileTicketChatStore,
  type LoopGateway,
  listDocumentTickets,
  listTicketDocuments,
  loopFeed,
  memoryProjectChatStore,
  memorySessionTicketLinkStore,
  memoryTicketChatStore,
  openProjectChat,
  type ProjectChatDeps,
  projectChatOpeningPrompt,
  readLoopProjects,
  readLoopRuns,
  readWorkspaceRepo,
  recordTicketCreatedFromSession,
  repoDisplayName,
  retireKeyFile,
  retryLoopIntents,
  saveTicketSteps,
  setTicketAgent,
  startTicketChat,
  ticketChatOpeningPrompt,
  undoOperatorAction,
  updateTicket,
  withOriginChatPrompts,
  writeBodySteps,
} from "../src/main/loop.ts";
import { ConnectionManager } from "../src/main/manager.ts";
import { fileSettings } from "../src/main/settings.ts";
import { type Answer, type Asked, fakeLoop } from "./loop-server.ts";

const dir = mkdtempSync(join(tmpdir(), "desktop-loop-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A signed-in gateway client whose network requests always fail (unreachable server). */
const deadGateway = (): LoopGateway => ({
  status: () => ({ open: true, state: "signed-in" }),
  client: () => ({ issuer: "http://127.0.0.1:1/gateway" }),
  tokenFor: async () => "test-access-token",
  renewNow: async () => ({}),
  fetch: Object.assign(
    async () => {
      throw new Error("ECONNREFUSED");
    },
    { preconnect: fetch.preconnect },
  ),
});

const card = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  title: `Ticket ${key}`,
  type: null,
  priority: "high",
  labels: [],
  pendingReason: null,
  phase: null,
  ...extra,
});
const board = (stale = false) => ({
  project: "CYC",
  stale,
  readAt: "2026-11-26T00:00:00.000Z",
  columns: [
    {
      id: 1,
      name: "Backlog",
      stateType: "backlog",
      cards: [card("CYC-1", { pendingReason: "ready" })],
    },
    {
      id: 3,
      name: "Doing",
      stateType: "started",
      cards: [
        card("CYC-3", {
          parent: { key: "CYC-1", title: "Epic" },
          type: "Task",
          phase: { name: "qa", since: "2026-11-26T00:00:00.000Z" },
        }),
      ],
    },
  ],
});

describe("the board comes from the Loop server and nowhere else", () => {
  test("columns and cards are the server's; stale is passed on; only the kind is reported", async () => {
    const server = await fakeLoop(() => ({ result: board(true) }));
    const events: unknown[] = [];
    const answer = await answerBoard({ gateway: server.gateway }, "CYC", (e, p) =>
      events.push([e, p]),
    );
    await server.close();
    expect(server.asked).toEqual([{ method: "loop/board/get", params: { project: "CYC" } }]);
    expect(server.authHeaders).toEqual(["Bearer test-access-token"]);
    if (answer.kind !== "ok") throw new Error("expected a board");
    expect(answer.stale).toBe(true);
    expect(answer.columns.map((c) => c.name)).toEqual(["Backlog", "Doing"]);
    expect(answer.columns[0]?.tickets[0]).toMatchObject({
      identifier: "CYC-1",
      pending: { reason: "ready" },
    });
    expect(answer.columns[1]?.tickets[0]?.phase?.name).toBe("qa");
    expect(answer.columns[1]?.tickets[0]).toMatchObject({
      type: "Task",
      parent: { identifier: "CYC-1", title: "Epic" },
    });
    expect(answer.columns[0]?.tickets[0]).toMatchObject({ type: null, parent: null });
    expect(events).toEqual([["loop_board_read", { result: "ok" }]]);
    expect(JSON.stringify(events)).not.toContain("Ticket");
  });

  test("role, actions, chat, statusSince and eligibility are passed through; an older server leaves them out", async () => {
    const eligibility = {
      ok: false,
      codes: ["missing_criteria"],
      summary: "不能交给 Loop · 缺少验收标准",
    };
    const server = await fakeLoop(() => ({
      result: {
        ...board(),
        columns: [
          {
            id: 1,
            name: "Backlog",
            stateType: "backlog",
            role: null,
            cards: [
              card("CYC-1", {
                actions: ["approve", "to_todo"],
                chat: "new",
                statusSince: "2026-11-25T00:00:00.000Z",
                eligibility,
              }),
            ],
          },
          { id: 4, name: "Review", stateType: "started", role: "review", cards: [card("CYC-4")] },
          { id: 5, name: "Old", stateType: "started", cards: [card("CYC-5")] },
        ],
      },
    }));
    const answer = await answerBoard({ gateway: server.gateway }, "CYC", () => {});
    await server.close();
    if (answer.kind !== "ok") throw new Error("expected a board");
    expect(answer.columns.map((c) => c.role)).toEqual([null, "review", undefined]);
    expect(answer.columns[0]?.tickets[0]).toMatchObject({
      actions: ["approve", "to_todo"],
      chat: "new",
      statusSince: "2026-11-25T00:00:00.000Z",
      eligibility,
    });
    const old = answer.columns[2]?.tickets[0];
    for (const key of ["actions", "chat", "statusSince", "eligibility"])
      expect(old).not.toHaveProperty(key);
    expect(answer.columns[2]).not.toHaveProperty("role");
  });

  test("unreachable gateway is no_server, and is reported as such", async () => {
    const events: unknown[] = [];
    expect(
      await answerBoard({ gateway: deadGateway() }, "CYC", (e, p) => events.push([e, p])),
    ).toEqual({
      kind: "no_server",
    });
    expect(events).toEqual([["loop_board_read", { result: "no_server" }]]);
  });

  test("an error or an answer that is not the protocol's is unreachable", async () => {
    const err = await fakeLoop(() => ({
      error: { code: -32603, data: { reason: "tracker_unreachable" } },
    }));
    expect(await answerBoard({ gateway: err.gateway }, "CYC", () => {})).toEqual({
      kind: "unreachable",
    });
    await err.close();
    const odd = await fakeLoop(() => ({ result: { columns: "no" } }));
    expect(await answerBoard({ gateway: odd.gateway }, "CYC", () => {})).toEqual({
      kind: "unreachable",
    });
    await odd.close();
  });

  test("no Loop configured is no_server and reports nothing; a bad project key is not sent", async () => {
    const events: unknown[] = [];
    expect(await answerBoard(undefined, "CYC", (e) => events.push(e))).toEqual({
      kind: "no_server",
    });
    const server = await fakeLoop(() => ({ result: board() }));
    expect(await answerBoard({ gateway: server.gateway }, "../x?y", (e) => events.push(e))).toEqual(
      {
        kind: "unreachable",
      },
    );
    await server.close();
    expect(events).toEqual([]);
    expect(server.asked).toEqual([]);
  });
});

describe("projects", () => {
  test("unreachable gateway is disconnected", async () => {
    expect(await readLoopProjects(deadGateway())).toEqual({ kind: "disconnected" });
  });

  test("a server's projects are read and checked against the protocol", async () => {
    const server = await fakeLoop(() => ({
      result: {
        projects: [
          { name: "Cycle", projectKey: "CYC", repo: { displayName: "o/r", forge: "github" } },
        ],
      },
    }));
    const answer = await readLoopProjects(server.gateway);
    await server.close();
    expect(answer).toEqual({
      kind: "ok",
      projects: [
        { name: "Cycle", projectKey: "CYC", repo: { displayName: "o/r", forge: "github" } },
      ],
    });
  });

  test("an answer that is not the protocol's is disconnected", async () => {
    const server = await fakeLoop(() => ({ result: { projects: [{ name: 1 }] } }));
    expect(await readLoopProjects(server.gateway)).toEqual({ kind: "disconnected" });
    await server.close();
  });

  test("a server that never answers is given up on", async () => {
    const silent = createServer(() => {});
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    const addr = silent.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const url = `http://127.0.0.1:${port}/gateway`;
    const gateway: LoopGateway = {
      status: () => ({ open: true, state: "signed-in" }),
      client: () => ({ issuer: url }),
      tokenFor: async () => "test-token",
      renewNow: async () => ({}),
    };
    try {
      expect(await callLoop(gateway, "loop/status", undefined, 100)).toEqual({
        kind: "no_server",
      });
    } finally {
      silent.close();
    }
  });
});

describe("Notices", () => {
  const notice = (kind: string, key: string, session: unknown = null) => ({
    id: `CYC:${kind}:${key}`,
    project: "CYC",
    kind,
    key,
    session,
    text: "why",
    at: "2026-11-26T00:00:00.000Z",
  });

  test("research and QA sessions come through as the server names them; counts are reported, not content", async () => {
    const server = await fakeLoop(() => ({
      result: {
        notices: [
          notice("permission", "CYC-1", { kind: "research", id: "s-r" }),
          notice("permission", "CYC-2", { kind: "qa", id: "s-q" }),
          notice("blocked", "CYC-3", { kind: "dev", id: "s-d" }),
          notice("stuck", "CYC-4"),
        ],
      },
    }));
    const events: unknown[] = [];
    const answer = await answerNotices({ gateway: server.gateway }, "CYC", (e, p) =>
      events.push([e, p]),
    );
    await server.close();
    expect(server.asked).toEqual([{ method: "loop/notices/list", params: { project: "CYC" } }]);
    if (answer.kind !== "ok") throw new Error("expected notices");
    expect(answer.notices.map((x) => [x.identifier, x.session?.kind, x.at])).toEqual([
      ["CYC-1", "research", "2026-11-26T00:00:00.000Z"],
      ["CYC-2", "qa", "2026-11-26T00:00:00.000Z"],
      ["CYC-3", "dev", "2026-11-26T00:00:00.000Z"],
      ["CYC-4", undefined, "2026-11-26T00:00:00.000Z"],
    ]);
    expect(events).toEqual([
      ["loop_notices_read", { permission: 2, blocked: 1, review: 0, stuck: 1, intent_stuck: 0 }],
    ]);
  });

  test("no server, and an error, are said as they are", async () => {
    expect(await answerNotices({ gateway: deadGateway() }, "CYC", () => {})).toEqual({
      kind: "no_server",
    });
    const server = await fakeLoop(() => ({ error: { code: -32603 } }));
    expect(await answerNotices({ gateway: server.gateway }, "CYC", () => {})).toEqual({
      kind: "unreachable",
    });
    await server.close();
  });

  test("dismissNotices sends ids or operator kind with actor, maps errors, and tracks behavior only", async () => {
    const server = await fakeLoop((asked) =>
      asked.method === "loop/notices/dismiss"
        ? { result: { dismissed: Array.isArray((asked.params as { ids?: unknown }).ids) ? 2 : 5 } }
        : { error: { code: -32601 } },
    );
    const events: unknown[] = [];
    const track = (e: string, p: unknown) => events.push([e, p]);
    const opts = { gateway: server.gateway, actor: () => " 小明 " };

    expect(
      await dismissNotices(opts, "CYC", ["CYC:notice:1", "CYC:notice:2", "CYC:notice:1"], track),
    ).toEqual({ kind: "ok", dismissed: 2 });
    expect(await dismissNotices(opts, "CYC", { allOperator: true }, track)).toEqual({
      kind: "ok",
      dismissed: 5,
    });
    await server.close();

    expect(server.asked).toEqual([
      {
        method: "loop/notices/dismiss",
        params: {
          project: "CYC",
          ids: ["CYC:notice:1", "CYC:notice:2"],
          actor: "小明",
          actorKind: "desktop",
        },
      },
      {
        method: "loop/notices/dismiss",
        params: {
          project: "CYC",
          kind: "operator",
          actor: "小明",
          actorKind: "desktop",
        },
      },
    ]);
    expect(events).toEqual([
      ["loop_notices_dismissed", { kind: "batch", result: "ok", count: 2 }],
      ["loop_notices_dismissed", { kind: "all_operator", result: "ok", count: 5 }],
    ]);

    const unsupported = await fakeLoop(() => ({ error: { code: -32601 } }));
    const errEvents: unknown[] = [];
    expect(
      await dismissNotices({ gateway: unsupported.gateway }, "CYC", ["CYC:notice:9"], (e, p) =>
        errEvents.push([e, p]),
      ),
    ).toEqual({ kind: "failed", reason: "unsupported" });
    await unsupported.close();
    expect(errEvents).toEqual([
      ["loop_notices_dismissed", { kind: "single", result: "unsupported", count: 0 }],
    ]);

    expect(await dismissNotices(undefined, "CYC", ["CYC:notice:9"], () => {})).toEqual({
      kind: "failed",
      reason: "no_server",
    });
    expect(await dismissNotices({ gateway: deadGateway() }, "CYC", [], () => {})).toEqual({
      kind: "failed",
      reason: "refused",
    });
    expect(
      await dismissNotices({ gateway: deadGateway() }, "bad key", ["CYC:notice:1"], () => {}),
    ).toEqual({
      kind: "failed",
      reason: "refused",
    });
  });
});

describe("approving and returning a batch", () => {
  const act =
    (results: unknown) =>
    (asked: Asked): Answer =>
      asked.method === "loop/tickets/act" ? { result: { results } } : { error: { code: -32601 } };

  test("approving sends the person's name as actor, and maps each ticket's result", async () => {
    const server = await fakeLoop(
      act([
        { key: "CYC-1", status: "ok" },
        { key: "CYC-2", status: "skipped", reason: "not_pending" },
        { key: "CYC-3", status: "failed", reason: "forbidden" },
      ]),
    );
    const result = await actOnMany(
      { gateway: server.gateway, actor: () => " 小明 " },
      "CYC",
      "approve_many",
      ["CYC-1", "CYC-2", "CYC-3", "CYC-1"],
      true,
      "ignored for approve",
    );
    await server.close();
    expect(server.asked).toEqual([
      {
        method: "loop/tickets/act",
        params: {
          project: "CYC",
          verb: "approve",
          keys: ["CYC-1", "CYC-2", "CYC-3"],
          confirmed: true,
          actor: "小明",
          actorKind: "desktop",
        },
      },
    ]);
    expect(result).toEqual({
      kind: "done",
      results: [
        { identifier: "CYC-1", outcome: "ok" },
        { identifier: "CYC-2", outcome: "skipped" },
        { identifier: "CYC-3", outcome: "failed", reason: "forbidden" },
      ],
    });
  });

  test("with no name given the actor says where it came from; returning sends the reason", async () => {
    const server = await fakeLoop(act([{ key: "CYC-1", status: "ok" }]));
    await actOnMany(
      { gateway: server.gateway, actor: () => "" },
      "CYC",
      "return_many",
      ["CYC-1"],
      true,
      " 不合适 ",
    );
    await server.close();
    expect(server.asked[0]?.params).toMatchObject({
      verb: "return",
      reason: "不合适",
      actor: "desktop",
      actorKind: "desktop",
    });
  });

  test("nothing is sent without confirmation, with no tickets, with too many, or with a bad action", async () => {
    const server = await fakeLoop(act([]));
    const loop = { gateway: server.gateway };
    expect(await actOnMany(loop, "CYC", "approve_many", ["CYC-1"], false, "")).toEqual({
      kind: "failed",
      reason: "unconfirmed",
    });
    expect(await actOnMany(loop, "CYC", "approve_many", [], true, "")).toEqual({
      kind: "failed",
      reason: "refused",
    });
    const many = Array.from({ length: 51 }, (_, i) => `CYC-${i + 1}`);
    expect(await actOnMany(loop, "CYC", "approve_many", many, true, "")).toEqual({
      kind: "failed",
      reason: "refused",
    });
    expect(await actOnMany(loop, "CYC", "delete", ["CYC-1"], true, "")).toEqual({
      kind: "failed",
      reason: "refused",
    });
    await server.close();
    expect(server.asked).toEqual([]);
  });

  test("no server is no_server; a server error is said in a fixed word", async () => {
    expect(
      await actOnMany({ gateway: deadGateway() }, "CYC", "approve_many", ["CYC-1"], true, ""),
    ).toEqual({
      kind: "failed",
      reason: "no_server",
    });
    const server = await fakeLoop(() => ({
      error: { code: -32602, data: { reason: "actor_required" } },
    }));
    expect(
      await actOnMany({ gateway: server.gateway }, "CYC", "return_many", ["CYC-1"], true, ""),
    ).toEqual({
      kind: "failed",
      reason: "refused",
    });
    await server.close();
  });
});

describe("the old itsaplan key file", () => {
  test("is removed at start and the person is told once; with none, nothing is said", async () => {
    const file = join(dir, "itsaplan-key");
    writeFileSync(file, "old-secret\n");
    let told = 0;
    expect(await retireKeyFile(file, () => told++)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(told).toBe(1);
    expect(await retireKeyFile(file, () => told++)).toBe(false);
    expect(told).toBe(1);
  });
});

const detail = (extra: Record<string, unknown> = {}) => ({
  identifier: "CYC-9",
  title: "Nine",
  priority: "high",
  column: "Backlog",
  actions: ["approve", "to_todo"] as LoopAction[],
  chat: "new" as const,
  body: "The text.",
  acceptance: ["one", "two"],
  links: ["https://example.com/pr/1"],
  ...extra,
});
const ticketServer =
  (extra: Record<string, unknown> = {}) =>
  (asked: Asked): Answer =>
    asked.method === "loop/ticket/get" ? { result: detail(extra) } : { error: { code: -32601 } };

describe("the ticket page (loop/ticket/get)", () => {
  test("the text, criteria, links, buttons and chat are the server's; the event carries no content", async () => {
    const server = await fakeLoop(
      ticketServer({
        attention: { kind: "review", text: "Look", prUrl: "https://example.com/pr/1" },
        updatedAt: "2026-12-09T00:00:00.000Z",
      }),
    );
    const events: unknown[] = [];
    const answer = await answerTicket({ gateway: server.gateway }, "CYC", "CYC-9", (e, p) =>
      events.push([e, p]),
    );
    await server.close();
    expect(server.asked).toEqual([
      {
        method: "loop/ticket/get",
        params: { project: "CYC", key: "CYC-9", roles: ["dev", "qa", "research", "design"] },
      },
    ]);
    expect(answer).toEqual({
      kind: "ok",
      ticket: {
        ...detail(),
        attention: { kind: "review", text: "Look", prUrl: "https://example.com/pr/1" },
        updatedAt: "2026-12-09T00:00:00.000Z",
      },
    });
    expect(events).toEqual([["loop_ticket_opened", {}]]);
  });

  test("no server, a wrong answer, a ticket of another Project: said, and nothing sent for the last", async () => {
    expect(await answerTicket({ gateway: deadGateway() }, "CYC", "CYC-9", () => {})).toEqual({
      kind: "no_server",
    });
    expect(await answerTicket(undefined, "CYC", "CYC-9", () => {})).toEqual({ kind: "no_server" });
    const server = await fakeLoop(() => ({ result: { nope: true } }));
    expect(await answerTicket({ gateway: server.gateway }, "CYC", "CYC-9", () => {})).toEqual({
      kind: "unreachable",
    });
    expect(await answerTicket({ gateway: server.gateway }, "CYC", "OTHER-9", () => {})).toEqual({
      kind: "unreachable",
    });
    await server.close();
    expect(server.asked).toHaveLength(1);
  });
});

describe("state buttons (loop/tickets/act with one key)", () => {
  const one =
    (status: Record<string, unknown>) =>
    (asked: Asked): Answer =>
      asked.method === "loop/tickets/act"
        ? { result: { results: [{ key: "CYC-9", ...status }] } }
        : { error: { code: -32601 } };

  test("a confirmed approval is one act with the person's name; the event is the action and the result", async () => {
    const server = await fakeLoop(one({ status: "ok" }));
    const events: unknown[] = [];
    const result = await actOnTicket(
      { gateway: server.gateway, actor: () => "小明" },
      "CYC",
      "CYC-9",
      "approve",
      true,
      (e, p) => events.push([e, p]),
    );
    await server.close();
    expect(result).toEqual({ kind: "ok" });
    expect(server.asked).toEqual([
      {
        method: "loop/tickets/act",
        params: {
          project: "CYC",
          verb: "approve",
          keys: ["CYC-9"],
          confirmed: true,
          actor: "小明",
          actorKind: "desktop",
        },
      },
    ]);
    expect(events).toEqual([
      ["loop_ticket_acted", { action: "approve", surface: "drawer", result: "ok" }],
    ]);
  });

  test("the surface is reported as a fixed word, defaulting to the drawer", async () => {
    const events: unknown[] = [];
    const track = (e: unknown, p: unknown) => events.push([e, p]);
    const server = await fakeLoop(one({ status: "ok" }));
    const loop = { gateway: server.gateway };
    await actOnTicket(loop, "CYC", "CYC-9", "to_todo", true, track, undefined, "card");
    await actOnTicket(loop, "CYC", "CYC-9", "to_todo", false, track, undefined, "console");
    await actOnTicket(loop, "CYC", "CYC-9", "to_todo", false, track, undefined, undefined, {
      surface: "console",
    });
    await actOnTicket(loop, "CYC", "CYC-9", "to_todo", true, track, undefined, "CYC-9 secret");
    await actOnTicket(loop, "CYC", "CYC-9", "to_todo", false, track, undefined, undefined, {
      surface: "/Users/me/secret",
    });
    // Invalid options.surface must NOT override a valid positional surface.
    await actOnTicket(loop, "CYC", "CYC-9", "to_todo", false, track, undefined, "card", {
      surface: "x",
    });
    await server.close();
    expect(events).toEqual([
      ["loop_ticket_acted", { action: "to_todo", surface: "card", result: "ok" }],
      ["loop_ticket_acted", { action: "to_todo", surface: "console", result: "ok" }],
      ["loop_ticket_acted", { action: "to_todo", surface: "console", result: "ok" }],
      ["loop_ticket_acted", { action: "to_todo", surface: "drawer", result: "ok" }],
      ["loop_ticket_acted", { action: "to_todo", surface: "drawer", result: "ok" }],
      ["loop_ticket_acted", { action: "to_todo", surface: "card", result: "ok" }],
    ]);
    expect(JSON.stringify(events)).not.toContain("CYC-9");
    expect(JSON.stringify(events)).not.toContain("/Users/me/secret");
    const chatEvents: unknown[] = [];
    await startTicketChat(
      undefined,
      {} as never,
      "CYC",
      "CYC-9",
      (e, p) => chatEvents.push([e, p]),
      undefined,
      "card",
    );
    expect(chatEvents).toEqual([
      [
        "loop_ticket_chat",
        { result: "no_server", mode: "created", agent: "other", picked: false, surface: "card" },
      ],
    ]);
  });

  test("returning a single pending ticket forwards the optional reason and reports only words", async () => {
    const server = await fakeLoop(one({ status: "ok" }));
    const events: unknown[] = [];
    const result = await actOnTicket(
      { gateway: server.gateway, actor: () => "小明" },
      "CYC",
      "CYC-9",
      "return",
      false,
      (e, p) => events.push([e, p]),
      " 范围太大 ",
    );
    await server.close();
    expect(result).toEqual({ kind: "ok" });
    expect(server.asked).toEqual([
      {
        method: "loop/tickets/act",
        params: {
          project: "CYC",
          verb: "return",
          keys: ["CYC-9"],
          confirmed: false,
          reason: "范围太大",
          actor: "小明",
          actorKind: "desktop",
        },
      },
    ]);
    expect(events).toEqual([
      ["loop_ticket_acted", { action: "return", surface: "drawer", result: "ok" }],
    ]);
    expect(JSON.stringify(events)).not.toContain("范围太大");

    // Whitespace-only reason omits `reason`; a server `skipped` maps to `not_allowed`.
    const srv2 = await fakeLoop(one({ status: "skipped", reason: "not_pending" }));
    expect(
      await actOnTicket(
        { gateway: srv2.gateway },
        "CYC",
        "CYC-9",
        "return",
        false,
        () => {},
        "   ",
      ),
    ).toEqual({ kind: "failed", reason: "not_allowed" });
    await srv2.close();
    expect(srv2.asked[0]?.params).not.toHaveProperty("reason");
  });

  test("back to Backlog and to Todo are verbs of their own, and need no confirmation", async () => {
    for (const action of ["to_backlog", "to_todo"]) {
      const server = await fakeLoop(one({ status: "ok" }));
      expect(
        await actOnTicket({ gateway: server.gateway }, "CYC", "CYC-9", action, false, () => {}),
      ).toEqual({
        kind: "ok",
      });
      await server.close();
      expect(server.asked[0]?.params).toMatchObject({ verb: action, actor: "desktop" });
    }
  });

  test("approving without confirmation, a bad action, or another Project's ticket sends nothing", async () => {
    const server = await fakeLoop(one({ status: "ok" }));
    const loop = { gateway: server.gateway };
    expect(await actOnTicket(loop, "CYC", "CYC-9", "approve", false, () => {})).toEqual({
      kind: "failed",
      reason: "unconfirmed",
    });
    expect(await actOnTicket(loop, "CYC", "CYC-9", "delete", true, () => {})).toEqual({
      kind: "failed",
      reason: "refused",
    });
    expect(await actOnTicket(loop, "CYC", "OTHER-9", "to_todo", true, () => {})).toEqual({
      kind: "failed",
      reason: "refused",
    });
    await server.close();
    expect(server.asked).toEqual([]);
  });

  test("a skipped ticket is not_allowed; failures and a missing server are said in fixed words", async () => {
    const cases: [Record<string, unknown>, LoopActFailure][] = [
      [{ status: "skipped", reason: "not_in_backlog" }, "not_allowed"],
      [{ status: "skipped", reason: "not_found" }, "not_found"],
      [{ status: "failed", reason: "forbidden" }, "forbidden"],
      [{ status: "failed", reason: "conflict" }, "conflict"],
      [{ status: "failed", reason: "offline" }, "offline"],
      [{ status: "failed", reason: "label_missing" }, "refused"],
    ];
    for (const [status, reason] of cases) {
      const server = await fakeLoop(one(status));
      const events: unknown[] = [];
      expect(
        await actOnTicket({ gateway: server.gateway }, "CYC", "CYC-9", "to_todo", false, (e, p) =>
          events.push([e, p]),
        ),
      ).toEqual({ kind: "failed", reason });
      await server.close();
      expect(events).toEqual([
        ["loop_ticket_acted", { action: "to_todo", surface: "drawer", result: reason }],
      ]);
    }
    expect(
      await actOnTicket({ gateway: deadGateway() }, "CYC", "CYC-9", "to_todo", false, () => {}),
    ).toEqual({
      kind: "failed",
      reason: "no_server",
    });
  });
});

describe("a conversation about a ticket (CYC-389)", () => {
  const setup = (defaults: Record<string, string>) => {
    const made: unknown[] = [];
    const prompts: string[] = [];
    const events: unknown[] = [];
    const deps = {
      locationId: "local",
      cwd: join(dir, "work"),
      agentDefaults: async () => defaults,
      createSession: async (params: unknown) => {
        made.push(params);
        return "s1";
      },
      prompt: async (_id: string, text: string) => {
        prompts.push(text);
      },
    };
    const track = ((e: string, p: unknown) => events.push([e, p])) as never;
    return { made, prompts, events, deps, track };
  };
  const withChat = async (chat: string) => {
    const server = await fakeLoop(ticketServer({ chat }));
    return { loop: { gateway: server.gateway }, close: server.close };
  };

  test("a ticket the server says is new gets a session with its number and the default model", async () => {
    const { loop, close } = await withChat("new");
    const { made, prompts, events, deps, track } = setup({ model: "deepseek-flash" });
    const result = await startTicketChat(loop, deps, "CYC", "CYC-9", track);
    await close();
    expect(result).toEqual({ kind: "started", locationId: "local", sessionId: "s1" });
    expect(made).toEqual([
      {
        cwd: join(dir, "work"),
        agent: "codex",
        config: { model: "deepseek-flash" },
        origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-9" },
      },
    ]);
    expect(prompts[0]).toBe(ticketChatOpeningPrompt("CYC", "CYC-9"));
    expect(prompts[0]).toContain("CYC-9");
    expect(prompts[0]).toContain("cycle-tickets");
    expect(prompts[0]?.toLowerCase()).not.toContain("column");
    expect(prompts[0]?.toLowerCase()).not.toContain("move");
    // Only the fixed words of outcome, agent and picked: no ticket, no text.
    expect(events).toEqual([
      [
        "loop_ticket_chat",
        { result: "started", mode: "created", agent: "codex", picked: false, surface: "drawer" },
      ],
    ]);
  });

  test("watch and none are not allowed: no session is made", async () => {
    for (const chat of ["watch", "none"]) {
      const { loop, close } = await withChat(chat);
      const { made, deps, track } = setup({ model: "deepseek-flash" });
      const result = await startTicketChat(loop, deps, "CYC", "CYC-9", track);
      await close();
      expect(result).toEqual({ kind: "failed", reason: "not_allowed" });
      expect(made).toEqual([]);
    }
  });

  test("with no default model it says so and makes nothing", async () => {
    for (const defaults of [{}, { model: "  " }]) {
      const { loop, close } = await withChat("new");
      const { made, events, deps, track } = setup(defaults);
      const result = await startTicketChat(loop, deps, "CYC", "CYC-9", track);
      await close();
      expect(result).toEqual({ kind: "failed", reason: "needs_model" });
      expect(made).toEqual([]);
      expect(events).toEqual([
        [
          "loop_ticket_chat",
          {
            result: "needs_model",
            mode: "created",
            agent: "codex",
            picked: false,
            surface: "drawer",
          },
        ],
      ]);
    }
  });

  test("no server is said so; no key is not a word any more", async () => {
    const { deps, track, events } = setup({ model: "m" });
    expect(await startTicketChat({ gateway: deadGateway() }, deps, "CYC", "CYC-9", track)).toEqual({
      kind: "failed",
      reason: "no_server",
    });
    expect(await startTicketChat(undefined, deps, "CYC", "CYC-9", track)).toEqual({
      kind: "failed",
      reason: "no_server",
    });
    expect(events).toEqual([
      [
        "loop_ticket_chat",
        { result: "no_server", mode: "created", agent: "other", picked: false, surface: "drawer" },
      ],
      [
        "loop_ticket_chat",
        { result: "no_server", mode: "created", agent: "other", picked: false, surface: "drawer" },
      ],
    ]);
  });

  test("the session runs in the ticket-chat folder, made on first use, never the home folder", async () => {
    const cwd = join(dir, "data", "ticket-chat");
    const a = await withChat("new");
    const { made, deps, track } = setup({ model: "deepseek-flash" });
    await startTicketChat(a.loop, { ...deps, cwd }, "CYC", "CYC-9", track);
    await a.close();
    expect(made).toEqual([
      {
        cwd,
        agent: "codex",
        config: { model: "deepseek-flash" },
        origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-9" },
      },
    ]);
    expect(statSync(cwd).isDirectory()).toBe(true);
    const b = await withChat("new");
    const none = setup({ model: "deepseek-flash" });
    const result = await startTicketChat(
      b.loop,
      { ...none.deps, cwd: "" },
      "CYC",
      "CYC-9",
      none.track,
    );
    await b.close();
    expect(result).toEqual({ kind: "failed", reason: "no_folder" });
    expect(none.made).toEqual([]);
  });

  test("a first message that does not go leaves the session's id with the failure", async () => {
    const { loop, close } = await withChat("new");
    const { deps, track } = setup({ model: "deepseek-flash" });
    const failing = {
      ...deps,
      cwd: join(dir, "chat2"),
      prompt: async () => {
        throw new Error("down");
      },
    };
    const result = await startTicketChat(loop, failing, "CYC", "CYC-9", track);
    await close();
    expect(result).toEqual({
      kind: "failed",
      reason: "failed",
      sessionId: "s1",
      locationId: "local",
    });
  });

  test("multi-agent selection picks an available agent with a default model, falls back to any available agent, or uses the chosen agent", async () => {
    const { loop, close } = await withChat("new");
    const byAgent = (map: Record<string, Record<string, string>>) => ({
      ...setup({}),
      deps: {
        ...setup({}).deps,
        agents: async () => [
          { id: "codex", available: true },
          { id: "claude", available: true },
        ],
        agentDefaults: async (agent: string) => map[agent] ?? {},
      },
    });
    // Auto picks claude because claude has a configured default model while codex does not, preserving other defaults.
    const a = byAgent({ claude: { model: "claude-sonnet", effort: "high" } });
    const madeA: unknown[] = [];
    a.deps.createSession = async (params: unknown) => {
      madeA.push(params);
      return "s-claude";
    };
    expect(await startTicketChat(loop, a.deps, "CYC", "CYC-9", a.track)).toEqual({
      kind: "started",
      locationId: "local",
      sessionId: "s-claude",
    });
    expect(madeA).toEqual([
      {
        cwd: join(dir, "work"),
        agent: "claude",
        config: { model: "claude-sonnet", effort: "high" },
        origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-9" },
      },
    ]);
    expect(a.events).toEqual([
      [
        "loop_ticket_chat",
        { result: "started", mode: "created", agent: "claude", picked: false, surface: "drawer" },
      ],
    ]);

    // When no available agent has a saved default model, falls back to the first available agent with its non-model defaults.
    const b = byAgent({ codex: { effort: "medium" } });
    const madeB: unknown[] = [];
    b.deps.createSession = async (params: unknown) => {
      madeB.push(params);
      return "s-fallback";
    };
    expect(await startTicketChat(loop, b.deps, "CYC", "CYC-9", b.track)).toEqual({
      kind: "started",
      locationId: "local",
      sessionId: "s-fallback",
    });
    expect(madeB).toEqual([
      {
        cwd: join(dir, "work"),
        agent: "codex",
        config: { effort: "medium" },
        origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-9" },
      },
    ]);

    // Explicit agent preference is honored even when another agent has a default model.
    const c = byAgent({ codex: { model: "o3" } });
    const madeC: unknown[] = [];
    c.deps.createSession = async (params: unknown) => {
      madeC.push(params);
      return "s-picked";
    };
    expect(await startTicketChat(loop, c.deps, "CYC", "CYC-9", c.track, "claude")).toEqual({
      kind: "started",
      locationId: "local",
      sessionId: "s-picked",
    });
    expect(madeC).toEqual([
      {
        cwd: join(dir, "work"),
        agent: "claude",
        config: {},
        origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-9" },
      },
    ]);
    expect(c.events).toEqual([
      [
        "loop_ticket_chat",
        { result: "started", mode: "created", agent: "claude", picked: true, surface: "drawer" },
      ],
    ]);

    // Unavailable preferred agent, empty list, or throwing agents() all fail cleanly.
    expect(await startTicketChat(loop, c.deps, "CYC", "CYC-9", c.track, "pi")).toEqual({
      kind: "failed",
      reason: "failed",
    });
    expect(
      await startTicketChat(loop, { ...c.deps, agents: async () => [] }, "CYC", "CYC-9", c.track),
    ).toEqual({ kind: "failed", reason: "failed" });
    expect(
      await startTicketChat(
        loop,
        {
          ...c.deps,
          agents: async () => {
            throw new Error("daemon offline");
          },
        },
        "CYC",
        "CYC-9",
        c.track,
      ),
    ).toEqual({ kind: "failed", reason: "failed" });
    await close();
  });

  test("first click creates and persists one session per ticket; second click resumes it without creating another", async () => {
    const { loop, close } = await withChat("new");
    const storePath = join(dir, "ticket-chats-reuse.json");
    const store1 = fileTicketChatStore(storePath, () => "alice@example.com");
    const made: unknown[] = [];
    const prompts: { sessionId: string; text: string }[] = [];
    const existing: {
      sessionId: string;
      agent?: string;
      archived?: boolean;
      origin?: { kind: "ticket_chat"; project: string; ticket: string };
    }[] = [];
    const baseDeps: ChatDeps = {
      locationId: "local",
      cwd: join(dir, "ticket-chat-reuse"),
      agentDefaults: async () => ({ model: "deepseek-flash" }),
      sessions: async () => [...existing],
      createSession: async (params) => {
        made.push(params);
        const sid = `tc-${made.length}`;
        existing.push({
          sessionId: sid,
          agent: params.agent,
          ...(params.origin?.kind === "ticket_chat" ? { origin: params.origin } : {}),
        });
        return sid;
      },
      prompt: async (sessionId, text) => {
        prompts.push({ sessionId, text });
      },
    };
    const events: [string, unknown][] = [];
    const track = ((n: string, p: unknown) => events.push([n, p])) as never;

    const first = await startTicketChat(
      loop,
      { ...baseDeps, store: store1 },
      "CYC",
      "CYC-9",
      track,
    );
    expect(first).toEqual({ kind: "started", locationId: "local", sessionId: "tc-1" });
    expect(made).toHaveLength(1);
    expect(prompts).toHaveLength(1);

    // Fresh store instance reading the same isolated file resumes without creating or prompting again.
    const store2 = fileTicketChatStore(storePath, () => "alice@example.com");
    const second = await startTicketChat(
      loop,
      { ...baseDeps, store: store2 },
      "CYC",
      "CYC-9",
      track,
    );
    expect(second).toEqual({ kind: "resumed", locationId: "local", sessionId: "tc-1" });
    expect(made).toHaveLength(1);
    expect(prompts).toHaveLength(1);

    // Different ticket gets its own distinct session.
    const other = await startTicketChat(
      loop,
      { ...baseDeps, store: store2 },
      "CYC",
      "CYC-10",
      track,
    );
    expect(other).toEqual({ kind: "started", locationId: "local", sessionId: "tc-2" });
    expect(made).toHaveLength(2);
    expect(events).toEqual([
      [
        "loop_ticket_chat",
        { result: "started", mode: "created", agent: "codex", picked: false, surface: "drawer" },
      ],
      [
        "loop_ticket_chat",
        { result: "started", mode: "resumed", agent: "codex", picked: false, surface: "drawer" },
      ],
      [
        "loop_ticket_chat",
        { result: "started", mode: "created", agent: "codex", picked: false, surface: "drawer" },
      ],
    ]);
    await close();
  });

  test("half-opened session (prompt failed) is still recorded and resumed without a second createSession", async () => {
    const { loop, close } = await withChat("new");
    const store = memoryTicketChatStore();
    const made: unknown[] = [];
    const prompts: string[] = [];
    let failPrompt = true;
    const deps = {
      locationId: "local",
      cwd: join(dir, "ticket-chat-half"),
      agentDefaults: async () => ({ model: "deepseek-flash" }),
      sessions: async () => made.map((_, i) => ({ sessionId: `tc-${i + 1}`, agent: "codex" })),
      createSession: async (params: unknown) => {
        made.push(params);
        return `tc-${made.length}`;
      },
      prompt: async (_id: string, text: string) => {
        if (failPrompt) throw new Error("prompt failed");
        prompts.push(text);
      },
      store,
    };
    const track = (() => {}) as never;

    const first = await startTicketChat(loop, deps, "CYC", "CYC-9", track);
    expect(first).toEqual({
      kind: "failed",
      reason: "failed",
      locationId: "local",
      sessionId: "tc-1",
    });
    expect(await store.get("CYC/CYC-9")).toEqual({
      locationId: "local",
      sessionId: "tc-1",
      agent: "codex",
      prompted: false,
    });

    failPrompt = false;
    const second = await startTicketChat(loop, deps, "CYC", "CYC-9", track);
    expect(second).toEqual({ kind: "resumed", locationId: "local", sessionId: "tc-1" });
    expect(made).toHaveLength(1);
    expect(prompts).toEqual([ticketChatOpeningPrompt("CYC", "CYC-9")]);
    expect(await store.get("CYC/CYC-9")).toEqual({
      locationId: "local",
      sessionId: "tc-1",
      agent: "codex",
      prompted: true,
    });
    await close();
  });

  test("an existing ticket chat can still be resumed after the ticket enters the Loop, while a new chat is refused", async () => {
    const store = memoryTicketChatStore();
    const made: unknown[] = [];
    const prompts: string[] = [];
    const existing: {
      sessionId: string;
      agent?: string;
      origin?: { kind: "ticket_chat"; project: string; ticket: string };
    }[] = [];
    const deps: ChatDeps = {
      locationId: "local",
      cwd: join(dir, "ticket-chat-watch"),
      agentDefaults: async () => ({ model: "deepseek-flash" }),
      sessions: async () => [...existing],
      createSession: async (params) => {
        made.push(params);
        const sid = `tc-${made.length}`;
        existing.push({
          sessionId: sid,
          agent: params.agent,
          ...(params.origin?.kind === "ticket_chat" ? { origin: params.origin } : {}),
        });
        return sid;
      },
      prompt: async (_id, text) => {
        prompts.push(text);
      },
      store,
    };
    const track = (() => {}) as never;

    const backlog = await withChat("new");
    const created = await startTicketChat(backlog.loop, deps, "CYC", "CYC-9", track);
    await backlog.close();
    expect(created).toEqual({ kind: "started", locationId: "local", sessionId: "tc-1" });

    // Ticket enters Loop -> chat becomes "watch". Existing chat still opens; another ticket without chat is refused.
    const running = await withChat("watch");
    const resumed = await startTicketChat(running.loop, deps, "CYC", "CYC-9", track);
    expect(resumed).toEqual({ kind: "resumed", locationId: "local", sessionId: "tc-1" });
    expect(made).toHaveLength(1);
    expect(prompts).toHaveLength(1);

    const refused = await startTicketChat(running.loop, deps, "CYC", "CYC-10", track);
    expect(refused).toEqual({ kind: "failed", reason: "not_allowed" });
    expect(made).toHaveLength(1);
    await running.close();
  });

  test("adopts an existing ticket_chat session from daemon list if store is empty", async () => {
    const { loop, close } = await withChat("watch");
    const store = memoryTicketChatStore();
    const made: unknown[] = [];
    const deps = {
      locationId: "local",
      cwd: join(dir, "ticket-chat-adopt"),
      agentDefaults: async () => ({ model: "deepseek-flash" }),
      sessions: async () => [
        {
          sessionId: "tc-existing",
          agent: "claude",
          lastSeq: 5,
          origin: { kind: "ticket_chat" as const, project: "CYC", ticket: "CYC-9" },
        },
      ],
      createSession: async (params: unknown) => {
        made.push(params);
        return "tc-new";
      },
      prompt: async () => {},
      store,
    };
    const events: [string, unknown][] = [];
    const track = ((n: string, p: unknown) => events.push([n, p])) as never;
    const res = await startTicketChat(loop, deps, "CYC", "CYC-9", track, undefined, "card");
    await close();
    expect(res).toEqual({ kind: "resumed", locationId: "local", sessionId: "tc-existing" });
    expect(made).toEqual([]);
    expect(events).toEqual([
      [
        "loop_ticket_chat",
        { result: "started", mode: "resumed", agent: "claude", picked: false, surface: "card" },
      ],
    ]);
    expect(await store.get("CYC/CYC-9")).toEqual({
      locationId: "local",
      sessionId: "tc-existing",
      agent: "claude",
      prompted: true,
    });
  });

  test("answerTicket surfaces an existing ticket chat session (including for watch tickets) and skips archived sessions", async () => {
    const { loop, close } = await withChat("watch");
    const store = memoryTicketChatStore();
    await store.set("CYC/CYC-9", { locationId: "local", sessionId: "tc-saved", prompted: true });

    const fromStore = await answerTicket(loop, "CYC", "CYC-9", (() => {}) as never, {
      locationId: "local",
      store,
      sessions: async () => [{ sessionId: "tc-saved", archived: false }],
    });
    expect(fromStore.kind === "ok" && fromStore.ticket.chatSession).toEqual({
      locationId: "local",
      sessionId: "tc-saved",
    });

    const archived = await answerTicket(loop, "CYC", "CYC-9", (() => {}) as never, {
      locationId: "local",
      store,
      sessions: async () => [{ sessionId: "tc-saved", archived: true }],
    });
    expect(archived.kind === "ok" && archived.ticket.chatSession).toBeUndefined();

    const fromOrigin = await answerTicket(loop, "CYC", "CYC-9", (() => {}) as never, {
      locationId: "local",
      store: memoryTicketChatStore(),
      sessions: async () => [
        {
          sessionId: "tc-origin",
          archived: false,
          origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-9" },
        },
      ],
    });
    expect(fromOrigin.kind === "ok" && fromOrigin.ticket.chatSession).toEqual({
      locationId: "local",
      sessionId: "tc-origin",
    });
    await close();
  });
});

type Reply = (method: string, params: Record<string, unknown>) => unknown;

/** A Loop server over HTTP `/gateway/loop/rpc`: answers `runs/list` from `runs`, and `events/list` and the rest through `reply`. */
const run = (key: string, state: "active" | "blocked" | "done") => ({
  key,
  kind: "dev" as const,
  state,
  startedAt: "2026-11-26T01:00:00.000Z",
  updatedAt: "2026-11-26T02:00:00.000Z",
});

const loopServer = async (options: {
  runs?: () => [string, ReturnType<typeof run>[]][];
  reply?: Reply;
  online?: () => boolean;
}) => {
  return fakeLoop((asked) => {
    if (options.online && !options.online()) {
      return { httpStatus: 503, body: { error: "loop_unconfigured" } };
    }
    const result =
      asked.method === "runs/list"
        ? {
            projects: (options.runs?.() ?? []).map(([projectKey, runs]) => ({ projectKey, runs })),
          }
        : options.reply?.(asked.method, asked.params ?? {});
    if (result && typeof result === "object" && "error" in result) {
      return result as Answer;
    }
    return { result };
  });
};

describe("where Loop is running (CYC-458)", () => {
  test("only an active record is running, and a server that does not answer says nothing runs", async () => {
    expect(await readLoopRuns(deadGateway())).toEqual({ kind: "disconnected" });
    const server = await loopServer({
      runs: () => [
        ["CYC", [run("CYC-1", "active"), run("CYC-2", "done"), run("CYC-3", "blocked")]],
        ["OPS", []],
      ],
    });
    try {
      expect(await readLoopRuns(server.gateway)).toEqual({
        kind: "ok",
        running: { CYC: ["CYC-1"], OPS: [] },
      });
    } finally {
      await server.close();
    }
  });

  const event = (seq: number) => ({
    seq,
    ts: "2026-11-26T02:00:00.000Z",
    run: "CYC-1",
    kind: "phase",
  });

  test("after a disconnect the next request carries the last seq, and a seq is applied once", async () => {
    const asked: unknown[] = [];
    let active = true;
    let online = true;
    // The server resends seq 2 with the new one after it comes back: a client must not apply 2 a second time.
    let pages: Record<number, ReturnType<typeof event>[]> = { 0: [event(1), event(2)] };
    const reply: Reply = (method, params) => {
      if (method !== "events/list") return {};
      asked.push(params.afterSeq);
      const after = Number(params.afterSeq);
      const events = (pages[after] ?? []).filter((e) => e.seq > 0);
      return {
        projectKey: "CYC",
        events,
        lastSeq: events.at(-1)?.seq ?? after,
        hasMore: false,
      };
    };
    const server = await loopServer({
      runs: () => [["CYC", active ? [run("CYC-1", "active")] : [run("CYC-1", "done")]]],
      reply,
      online: () => online,
    });
    const told: unknown[] = [];
    const feed = loopFeed({
      call: (method, params) => callLoop(server.gateway, method, params, 3000),
      changed: (runs) => told.push(runs),
    });
    try {
      await feed.tick(); // reads the runs, then catches up on the log
      expect(told).toEqual([{ kind: "ok", running: { CYC: ["CYC-1"] } }]);
      expect(feed.lastSeq("CYC")).toBe(2);
      expect(asked).toEqual([0]);

      // The server goes away: nothing is asked of it, and the last seq is kept.
      online = false;
      // One or two misses keep what was known; the third in a row says the server is away.
      await feed.tick();
      await feed.tick();
      expect(told).toHaveLength(1);
      await feed.tick();
      expect(feed.lastSeq("CYC")).toBe(2);

      // It comes back: the Loop has finished meanwhile. The request carries 2; seq 2 comes back again, 3 is new.
      active = false;
      pages = { 2: [event(2), event(3)] };
      online = true;
      await feed.tick();
      expect(asked.slice(1)).toEqual([2]);
      expect(feed.lastSeq("CYC")).toBe(3);
      expect(told).toEqual([
        { kind: "ok", running: { CYC: ["CYC-1"] } },
        { kind: "disconnected" },
        { kind: "ok", running: { CYC: [] } },
      ]);

      // Nothing new: only the seq is asked again, and nothing is told twice.
      pages = { 3: [event(3)] };
      await feed.tick();
      expect(asked.at(-1)).toBe(3);
      expect(told).toHaveLength(3);
    } finally {
      await server.close();
    }
  });

  test("a read the page asked for is pushed too when it differs from what was told", async () => {
    let online = true;
    const server = await loopServer({
      runs: () => [["CYC", [run("CYC-1", "active")]]],
      online: () => online,
    });
    const told: unknown[] = [];
    const feed = loopFeed({
      call: (method, params) => callLoop(server.gateway, method, params, 3000),
      changed: (runs) => told.push(runs),
    });
    try {
      expect(await feed.read()).toEqual({ kind: "ok", running: { CYC: ["CYC-1"] } });
      expect(told).toHaveLength(1);
      expect(await feed.read()).toEqual({ kind: "ok", running: { CYC: ["CYC-1"] } });
      expect(told).toHaveLength(1);
      online = false;
      expect((await feed.read()).kind).toBe("ok");
      expect((await feed.read()).kind).toBe("ok");
      expect(told).toHaveLength(1);
      expect(await feed.read()).toEqual({ kind: "disconnected" });
      expect(told).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  test("events/list that keeps failing does not make runs/list be read every tick, and backs off", async () => {
    let runsReads = 0;
    let eventAsks = 0;
    const server = await fakeLoop((asked) => {
      if (asked.method === "runs/list") {
        runsReads++;
        return { result: { projects: [{ projectKey: "CYC", runs: [run("CYC-1", "active")] }] } };
      }
      eventAsks++;
      return { error: { code: -32603 } };
    });
    try {
      const feed = loopFeed({
        call: (method, params) => callLoop(server.gateway, method, params, 3000),
        changed: () => {},
      });
      for (let i = 0; i < 12; i++) await feed.tick();
      // Runs were read at the start (and once more as a recheck); the failing events are asked less and less often.
      expect(runsReads).toBeLessThanOrEqual(3);
      expect(eventAsks).toBeLessThanOrEqual(6);
    } finally {
      await server.close();
    }
  });

  test("the log that was there at the start is read to its end, and is not news", async () => {
    const server = await loopServer({
      runs: () => [["CYC", [run("CYC-1", "active")]]],
      reply: (_method, params) => {
        const after = Number(params.afterSeq);
        const events = [event(1), event(2), event(3)].filter((e) => e.seq > after);
        return { projectKey: "CYC", events, lastSeq: 3, hasMore: false };
      },
    });
    try {
      const feed = loopFeed({
        call: (method, params) => callLoop(server.gateway, method, params, 3000),
        changed: () => {},
      });
      await feed.tick();
      expect(feed.lastSeq("CYC")).toBe(3);
      await feed.tick();
      await feed.tick();
      expect(feed.lastSeq("CYC")).toBe(3);
    } finally {
      await server.close();
    }
  });

  test("loop_runs_read is sent with the result alone", async () => {
    const sent: unknown[] = [];
    const track = (event: string, props: unknown) => sent.push([event, props]);
    expect(await answerRuns(undefined, track)).toEqual({ kind: "disconnected" });
    const runs = { kind: "ok" as const, running: { CYC: ["CYC-1"] } };
    expect(await answerRuns({ read: async () => runs }, track)).toEqual(runs);
    // Never a Project, a ticket or a count: the one fixed word.
    expect(sent).toEqual([
      ["loop_runs_read", { result: "disconnected" }],
      ["loop_runs_read", { result: "ok" }],
    ]);
  });

  test("a Loop that was away for several ticks is seen on the first tick after it is back", async () => {
    let online = false;
    const server = await loopServer({
      runs: () => [["CYC", [run("CYC-1", "active")]]],
      reply: () => ({ projectKey: "CYC", events: [], lastSeq: 0, hasMore: false }),
      online: () => online,
    });
    const told: unknown[] = [];
    const feed = loopFeed({
      call: (method, params) => callLoop(server.gateway, method, params, 3000),
      changed: (runs) => told.push(runs),
    });
    try {
      for (let i = 0; i < 6; i++) await feed.tick();
      expect(told).toEqual([{ kind: "disconnected" }]);
      online = true;
      await feed.tick();
      expect(told.at(-1)).toEqual({ kind: "ok", running: { CYC: ["CYC-1"] } });
    } finally {
      await server.close();
    }
  });

  test("an older runs answer that arrives late is not applied over a newer one", async () => {
    const waiting: ((value: Called) => void)[] = [];
    const told: unknown[] = [];
    const feed = loopFeed({
      call: () => new Promise<Called>((resolve) => waiting.push(resolve)),
      changed: (runs) => told.push(runs),
    });
    const answer = (keys: string[]) => ({
      kind: "ok" as const,
      result: { projects: [{ projectKey: "CYC", runs: keys.map((k) => run(k, "active")) }] },
    });
    const older = feed.read();
    const newer = feed.read();
    waiting[1]?.(answer(["CYC-2"]));
    await newer;
    waiting[0]?.(answer([]));
    await older;
    expect(told).toEqual([{ kind: "ok", running: { CYC: ["CYC-2"] } }]);
  });

  test("one Project whose events are broken does not hold back a healthy one", async () => {
    let ops: string[] = ["CYC-5"];
    let ops2seq = 1;
    const server = await fakeLoop((asked) => {
      if (asked.method === "runs/list")
        return {
          result: {
            projects: [
              { projectKey: "BAD", runs: [] },
              { projectKey: "OPS", runs: ops.map((k) => run(k, "active")) },
            ],
          },
        };
      if (asked.params?.projectKey === "BAD") return { error: { code: -32603 } };
      const after = Number(asked.params?.afterSeq ?? 0);
      const events = after < ops2seq ? [event(ops2seq)] : [];
      return { result: { projectKey: "OPS", events, lastSeq: ops2seq, hasMore: false } };
    });
    const told: unknown[] = [];
    try {
      const feed = loopFeed({
        call: (method, params) => callLoop(server.gateway, method, params, 3000),
        changed: (runs) => told.push(runs),
      });
      for (let i = 0; i < 4; i++) await feed.tick();
      // BAD is backing off; a new event in OPS still gets through at once.
      ops = ["CYC-5", "CYC-6"];
      ops2seq = 2;
      await feed.tick();
      expect(told.at(-1)).toEqual({ kind: "ok", running: { BAD: [], OPS: ["CYC-5", "CYC-6"] } });
    } finally {
      await server.close();
    }
  });

  test("a seq past the end of the log starts again from 0", async () => {
    const asked: unknown[] = [];
    let lines = 5;
    const server = await loopServer({
      runs: () => [["CYC", [run("CYC-1", "active")]]],
      reply: (method, params) => {
        if (method !== "events/list") return {};
        const after = Number(params.afterSeq);
        asked.push(after);
        if (after > lines)
          return {
            error: { code: -32602, message: "Invalid params", data: { reason: "seq_ahead" } },
          };
        const events = Array.from({ length: lines - after }, (_, i) => event(after + i + 1));
        return { projectKey: "CYC", events, lastSeq: lines, hasMore: false };
      },
    });
    try {
      const feed = loopFeed({
        call: (method, params) => callLoop(server.gateway, method, params, 3000),
        changed: () => {},
      });
      await feed.tick();
      expect(feed.lastSeq("CYC")).toBe(5);
      lines = 2; // the log was swapped for a shorter one
      await feed.tick();
      expect(asked).toEqual([0, 5, 0]);
      expect(feed.lastSeq("CYC")).toBe(2);
    } finally {
      await server.close();
    }
  });
});

describe("graph nodes (loop/graph/act)", () => {
  const graph = {
    runKey: "CYC-9",
    source: "plan_doc",
    revision: 2,
    currentNodeId: "n1",
    nodes: [
      {
        id: "n1",
        position: 0,
        origin: "planned",
        title: "Secret title",
        goal: "Secret goal",
        dependsOn: [],
        filesHint: [],
        verify: ["bun test"],
        status: "pending",
        sessionId: null,
        commitSha: null,
        rounds: 0,
        lastError: null,
        summary: null,
        startedAt: null,
        finishedAt: null,
      },
    ],
    createdAt: "2026-11-26T00:00:00Z",
    updatedAt: "2026-11-26T00:00:00Z",
  };
  const ok = (asked: Asked): Answer =>
    asked.method === "loop/graph/act"
      ? { result: { key: "CYC-9", nodeId: "n1", action: "retry_node", phase: "graph_plan", graph } }
      : { error: { code: -32601 } };

  test("a retry is one act with the node and the person; the event is the action and result only", async () => {
    const server = await fakeLoop(ok);
    const events: unknown[] = [];
    const result = await actOnGraph(
      { gateway: server.gateway, actor: () => "小明" },
      "CYC",
      "CYC-9",
      "n1",
      "retry_node",
      (e, p) => events.push([e, p]),
    );
    await server.close();
    expect(result).toEqual({ kind: "ok" });
    expect(server.asked).toEqual([
      {
        method: "loop/graph/act",
        params: {
          project: "CYC",
          key: "CYC-9",
          nodeId: "n1",
          action: "retry_node",
          roles: ["dev", "qa", "research", "design"],
          actor: "小明",
          actorKind: "desktop",
        },
      },
    ]);
    expect(events).toEqual([["loop_graph_acted", { action: "retry_node", result: "ok" }]]);
  });

  test("a node that may not be acted on, no server, and bad input come out as words", async () => {
    const server = await fakeLoop(() => ({
      error: { code: -32602, data: { reason: "node_not_allowed" } },
    }));
    const events: unknown[] = [];
    const track = (e: string, p: unknown) => events.push([e, p]);
    expect(
      await actOnGraph({ gateway: server.gateway }, "CYC", "CYC-9", "n1", "skip_node", track),
    ).toEqual({
      kind: "failed",
      reason: "not_allowed",
    });
    await server.close();
    expect(
      await actOnGraph({ gateway: deadGateway() }, "CYC", "CYC-9", "n1", "skip_node", track),
    ).toEqual({
      kind: "failed",
      reason: "no_server",
    });
    // Not sent, not reported.
    expect(
      await actOnGraph({ gateway: server.gateway }, "CYC", "CYC-9", "n1", "edit_node", track),
    ).toEqual({
      kind: "failed",
      reason: "refused",
    });
    expect(
      await actOnGraph({ gateway: server.gateway }, "CYC", "OTHER-9", "n1", "retry_node", track),
    ).toEqual({
      kind: "failed",
      reason: "refused",
    });
    expect(events).toEqual([
      ["loop_graph_acted", { action: "skip_node", result: "not_allowed" }],
      ["loop_graph_acted", { action: "skip_node", result: "no_server" }],
    ]);
  });

  test("edit_node sends trimmed edits, maps invalid_verify, and never reports node content", async () => {
    let reply: Answer = {
      result: { key: "CYC-9", nodeId: "n1", action: "edit_node", phase: "graph_plan", graph },
    };
    const server = await fakeLoop(() => reply);
    const events: unknown[] = [];
    const track = (e: string, p: unknown) => events.push([e, p]);

    expect(
      await actOnGraph(
        { gateway: server.gateway, actor: () => "小明" },
        "CYC",
        "CYC-9",
        "n1",
        "edit_node",
        track,
        {
          title: " Better title ",
          goal: " Better goal ",
          verify: [" bun test "],
        },
      ),
    ).toEqual({ kind: "ok" });
    for (const bad of [
      {},
      { verify: [""] },
      { title: "x".repeat(201) },
      { goal: "x".repeat(4001) },
      { verify: Array.from({ length: 21 }, () => "bun test") },
      { verify: ["x".repeat(501)] },
    ]) {
      expect(
        await actOnGraph(
          { gateway: server.gateway },
          "CYC",
          "CYC-9",
          "n1",
          "edit_node",
          track,
          bad,
        ),
      ).toEqual({
        kind: "failed",
        reason: "refused",
      });
    }
    expect(server.asked).toHaveLength(1);
    expect(server.asked[0]).toEqual({
      method: "loop/graph/act",
      params: {
        project: "CYC",
        key: "CYC-9",
        nodeId: "n1",
        action: "edit_node",
        title: "Better title",
        goal: "Better goal",
        verify: ["bun test"],
        roles: ["dev", "qa", "research", "design"],
        actor: "小明",
        actorKind: "desktop",
      },
    });

    reply = { error: { code: -32602, data: { reason: "invalid_verify" } } };
    expect(
      await actOnGraph({ gateway: server.gateway }, "CYC", "CYC-9", "n1", "edit_node", track, {
        verify: ["rm -rf /"],
      }),
    ).toEqual({ kind: "failed", reason: "invalid_verify" });
    await server.close();

    expect(events).toEqual([
      ["loop_graph_acted", { action: "edit_node", result: "ok" }],
      ["loop_graph_acted", { action: "edit_node", result: "invalid_verify" }],
    ]);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("Better title");
    expect(serialized).not.toContain("rm -rf");
  });
});

describe("run detail, cancel, intent retry and activity feed", () => {
  const runDetail = {
    key: "CYC-9",
    title: "Secret title",
    kind: "dev" as const,
    phase: "qa",
    state: "active" as const,
    round: 1,
    startedAt: "2026-11-26T00:00:00Z",
    updatedAt: "2026-11-26T00:10:00Z",
    blockedReason: null,
    sessions: [{ kind: "dev", id: "sess-1" }],
    prUrl: null,
    events: [{ ts: "2026-11-26T00:00:00Z", kind: "claimed" }],
    heartbeat: { at: "2026-11-26T00:10:00Z", detail: "Running QA" },
  };

  test("answerRun parses a run, maps unknown_run to none, and guards project keys", async () => {
    const server = await fakeLoop((asked) =>
      asked.params?.key === "CYC-9"
        ? { result: runDetail }
        : { error: { code: -32602, data: { reason: "unknown_run" } } },
    );
    expect(await answerRun({ gateway: server.gateway }, "CYC", "CYC-9")).toEqual({
      kind: "ok",
      run: runDetail,
    });
    expect(await answerRun({ gateway: server.gateway }, "CYC", "CYC-99")).toEqual({
      kind: "none",
    });
    expect(await answerRun({ gateway: server.gateway }, "CYC", "OTHER-9")).toEqual({
      kind: "unreachable",
    });
    await server.close();
    expect(await answerRun({ gateway: deadGateway() }, "CYC", "CYC-9")).toEqual({
      kind: "no_server",
    });
    expect(await answerRun(undefined, "CYC", "CYC-9")).toEqual({ kind: "no_server" });
  });

  test("cancelLoopRun uses loop/run/cancel while dismissBlockedLoopRun uses loop/run/dismiss and maps -32601/busy safely", async () => {
    let reply: { result: unknown } | { error: { code: number; data?: { reason: string } } } = {
      result: { cancelled: true, fromPhase: "active" },
    };
    const server = await fakeLoop(() => reply);
    const events: unknown[] = [];
    const track = (e: string, p: unknown) => events.push([e, p]);
    expect(
      await cancelLoopRun({ gateway: server.gateway, actor: () => "小明" }, "CYC", "CYC-9", track),
    ).toEqual({
      kind: "ok",
      cancelled: true,
      fromPhase: "active",
    });
    reply = { result: { dismissed: true } };
    expect(
      await dismissBlockedLoopRun(
        { gateway: server.gateway, actor: () => "小明" },
        "CYC",
        "CYC-9",
        track,
      ),
    ).toEqual({
      kind: "ok",
      cancelled: true,
      fromPhase: "blocked",
    });
    // Server says run is no longer blocked: passes reason through, was_blocked: false.
    reply = { result: { dismissed: false, reason: "not_blocked" } };
    expect(await dismissBlockedLoopRun({ gateway: server.gateway }, "CYC", "CYC-9", track)).toEqual(
      {
        kind: "ok",
        cancelled: false,
        reason: "not_blocked",
      },
    );
    // Older Loop server does not implement loop/run/dismiss (-32601): fails as unsupported without ever calling loop/run/cancel.
    reply = { error: { code: -32601 } };
    expect(await dismissBlockedLoopRun({ gateway: server.gateway }, "CYC", "CYC-9", track)).toEqual(
      {
        kind: "failed",
        reason: "unsupported",
      },
    );
    // Busy engine lock returns busy (distinct from conflict).
    reply = { error: { code: -32602, data: { reason: "busy" } } };
    expect(await dismissBlockedLoopRun({ gateway: server.gateway }, "CYC", "CYC-9", track)).toEqual(
      {
        kind: "failed",
        reason: "busy",
      },
    );
    // Conflict from server reports conflict and was_blocked: false.
    reply = { error: { code: -32602, data: { reason: "conflict" } } };
    expect(await dismissBlockedLoopRun({ gateway: server.gateway }, "CYC", "CYC-9", track)).toEqual(
      {
        kind: "failed",
        reason: "conflict",
      },
    );
    await server.close();
    expect(await dismissBlockedLoopRun({ gateway: deadGateway() }, "CYC", "CYC-9", track)).toEqual({
      kind: "failed",
      reason: "no_server",
    });
    expect(server.asked[0]).toEqual({
      method: "loop/run/cancel",
      params: { project: "CYC", key: "CYC-9", actor: "小明", actorKind: "desktop" },
    });
    expect(server.asked[1]).toEqual({
      method: "loop/run/dismiss",
      params: {
        project: "CYC",
        key: "CYC-9",
        actor: "小明",
        actorKind: "desktop",
      },
    });
    // Every dismiss call went to loop/run/dismiss, never loop/run/cancel.
    expect(server.asked.slice(1).every((a) => a.method === "loop/run/dismiss")).toBe(true);
    expect(events).toEqual([
      ["loop_run_cancelled", { result: "ok", from: "drawer", was_blocked: false }],
      ["loop_run_cancelled", { result: "ok", from: "console", was_blocked: true }],
      ["loop_run_cancelled", { result: "not_running", from: "console", was_blocked: false }],
      ["loop_run_cancelled", { result: "unsupported", from: "console", was_blocked: false }],
      ["loop_run_cancelled", { result: "busy", from: "console", was_blocked: false }],
      ["loop_run_cancelled", { result: "conflict", from: "console", was_blocked: false }],
      ["loop_run_cancelled", { result: "no_server", from: "console", was_blocked: false }],
    ]);
    expect(JSON.stringify(events)).not.toContain("CYC-9");
  });

  test("retryLoopIntents calls loop/intents/retry and reports outcome and count only", async () => {
    const server = await fakeLoop(() => ({ result: { retried: 2 } }));
    const events: unknown[] = [];
    const track = (e: string, p: unknown) => events.push([e, p]);
    expect(
      await retryLoopIntents(
        { gateway: server.gateway, actor: () => "小明" },
        "CYC",
        "CYC-9",
        track,
      ),
    ).toEqual({
      kind: "ok",
      retried: 2,
    });
    await server.close();
    expect(await retryLoopIntents({ gateway: deadGateway() }, "CYC", "CYC-9", track)).toEqual({
      kind: "failed",
      reason: "no_server",
    });
    const missing = await fakeLoop(() => ({
      error: { code: -32602, message: "not_found", data: { reason: "not_found" } },
    }));
    expect(await retryLoopIntents({ gateway: missing.gateway }, "CYC", "CYC-9", track)).toEqual({
      kind: "failed",
      reason: "not_found",
    });
    await missing.close();
    expect(server.asked[0]).toEqual({
      method: "loop/intents/retry",
      params: { project: "CYC", key: "CYC-9", actor: "小明", actorKind: "desktop" },
    });
    expect(events).toEqual([
      ["loop_intents_retried", { result: "ok", retried: 2 }],
      ["loop_intents_retried", { result: "no_server", retried: 0 }],
      ["loop_intents_retried", { result: "not_found", retried: 0 }],
    ]);
    expect(JSON.stringify(events)).not.toContain("CYC-9");
  });

  test("loopFeed reports project activity when new events arrive even if active run keys stay the same", async () => {
    let seq = 1;
    const activities: string[][] = [];
    const changes: unknown[] = [];
    const feed = loopFeed({
      call: async (method, params): Promise<Called> => {
        if (method === "runs/list")
          return {
            kind: "ok",
            result: {
              projects: [
                {
                  projectKey: "CYC",
                  runs: [
                    {
                      key: "CYC-9",
                      kind: "dev",
                      state: "active",
                      startedAt: "2026-11-26T00:00:00Z",
                      updatedAt: "2026-11-26T00:01:00Z",
                    },
                  ],
                },
              ],
            },
          };
        const afterSeq = (params as { afterSeq?: number } | undefined)?.afterSeq ?? 0;
        const events =
          seq > afterSeq
            ? [{ seq, ts: "2026-11-26T00:02:00Z", run: "CYC-9", kind: "phase_changed" }]
            : [];
        return { kind: "ok", result: { projectKey: "CYC", events, lastSeq: seq, hasMore: false } };
      },
      changed: (runs) => changes.push(runs),
      activity: (keys) => activities.push(keys),
    });
    await feed.tick(); // seeds history at seq=1: not reported as new activity
    expect(activities).toEqual([]);
    expect(changes).toHaveLength(1);
    seq = 2;
    await feed.tick(); // same active run key, new event -> activity fires!
    expect(activities).toEqual([["CYC"]]);
    expect(changes).toHaveLength(1);
  });
});

describe("workspace git remote normalisation for Loop matching (CYC-533)", () => {
  test("repoDisplayName extracts owner/name from https, ssh and scp remotes without host or credentials", () => {
    expect(repoDisplayName("https://github.com/OhMyJames/cycle.git")).toBe("OhMyJames/cycle");
    expect(repoDisplayName("https://token@github.com/OhMyJames/cycle/")).toBe("OhMyJames/cycle");
    expect(repoDisplayName("git@github.com:OhMyJames/cycle.git")).toBe("OhMyJames/cycle");
    expect(repoDisplayName("ssh://git@gitlab.example.com/group/sub/repo.git")).toBe(
      "group/sub/repo",
    );
    expect(repoDisplayName("")).toBeNull();
    expect(repoDisplayName("file:///Users/me/repo.git")).toBeNull();
    expect(repoDisplayName("/local/path/only")).toBeNull();
    expect(repoDisplayName("not-a-repo")).toBeNull();
  });

  test("readWorkspaceRepo reads origin remote from a local git repo, falls back to first remote, and returns null otherwise", async () => {
    const repoDir = mkdtempSync(join(dir, "repo-"));
    const fallbackDir = mkdtempSync(join(dir, "fallback-"));
    const plainDir = mkdtempSync(join(dir, "plain-"));
    const gitEnv = { ...process.env };
    delete gitEnv.GIT_DIR;
    delete gitEnv.GIT_WORK_TREE;
    delete gitEnv.GIT_COMMON_DIR;
    delete gitEnv.GIT_INDEX_FILE;
    const git = (args: string[]) => Bun.spawnSync(["git", ...args], { env: gitEnv });
    expect(git(["init", repoDir]).exitCode).toBe(0);
    expect(
      git(["-C", repoDir, "remote", "add", "origin", "git@github.com:OhMyJames/cycle.git"])
        .exitCode,
    ).toBe(0);
    expect(git(["init", fallbackDir]).exitCode).toBe(0);
    expect(
      git(["-C", fallbackDir, "remote", "add", "upstream", "https://github.com/clawdot/cycle.git"])
        .exitCode,
    ).toBe(0);
    expect(await readWorkspaceRepo(repoDir)).toBe("OhMyJames/cycle");
    expect(await readWorkspaceRepo(fallbackDir)).toBe("clawdot/cycle");
    expect(await readWorkspaceRepo(plainDir)).toBeNull();
    expect(await readWorkspaceRepo("relative/path")).toBeNull();
    expect(await readWorkspaceRepo(null)).toBeNull();
  });
});

describe("a cloud Project's key carries its team (infra.CYC)", () => {
  test("board and timeline are asked under the dotted key instead of being refused", async () => {
    const server = await fakeLoop((asked) =>
      asked.method === "loop/board/get"
        ? { result: board(false) }
        : {
            result: {
              project: "infra.CYC",
              entries: [],
              hasMore: false,
              nextBefore: null,
              knownSessionIds: [],
            },
          },
    );
    const board1 = await answerBoard({ gateway: server.gateway }, "infra.CYC", () => {});
    const timeline = await answerTimeline({ gateway: server.gateway }, "infra.CYC", {}, () => {});
    await server.close();
    expect(board1.kind).toBe("ok");
    expect(timeline.kind).toBe("ok");
    expect(server.asked.map((a) => [a.method, (a.params as { project: string }).project])).toEqual([
      ["loop/board/get", "infra.CYC"],
      ["loop/timeline/list", "infra.CYC"],
    ]);
  });

  test("a ticket is asked with its bare or its prefixed number; another Project's, or an odd key, is not sent", async () => {
    const server = await fakeLoop(ticketServer());
    const open = (project: string, key: string) =>
      answerTicket({ gateway: server.gateway }, project, key, () => {});
    expect((await open("infra.CYC", "CYC-9")).kind).toBe("ok");
    expect((await open("infra.CYC", "infra.CYC-9")).kind).toBe("ok");
    expect((await open("infra.CYC", "OTHER-9")).kind).toBe("unreachable");
    expect((await open("infra.CYC", "other.CYC-9")).kind).toBe("unreachable");
    expect((await open("infra.CYC.x", "CYC-9")).kind).toBe("unreachable");
    expect((await open("../CYC", "CYC-9")).kind).toBe("unreachable");
    await server.close();
    expect(server.asked).toHaveLength(2);
  });
});

describe("timeline (loop/timeline/list, CYC-534)", () => {
  test("answerTimeline keeps a graph step's node role, verdict, version and artifacts", async () => {
    const step = {
      id: "n2",
      label: "QA",
      role: "qa",
      status: "passed",
      sessionId: null,
      startedAt: null,
      finishedAt: null,
      summary: null,
      error: null,
      dependsOn: ["n1"],
      nodeRole: "design",
      verdict: "pass",
      verdictRef: "a1b2c3d4e5f6",
      artifacts: [{ kind: "report", label: "QA 报告" }],
    };
    const srv = await fakeLoop(() => ({
      result: {
        project: "CYC",
        entries: [
          {
            entryKind: "run",
            id: "r1",
            key: "CYC-1",
            title: "T",
            kind: "dev",
            phase: "graph",
            state: "active",
            round: 1,
            startedAt: "2026-11-28T00:00:00.000Z",
            updatedAt: "2026-11-28T00:00:00.000Z",
            prUrl: null,
            blockedReason: null,
            awaitingReview: true,
            reviewReason: "needs human merge",
            graph: null,
            steps: [step],
          },
        ],
        hasMore: false,
        nextBefore: null,
        knownSessionIds: [],
      },
    }));
    try {
      const answer = await answerTimeline(
        { gateway: srv.gateway },
        "CYC",
        undefined,
        () => undefined,
      );
      if (answer.kind !== "ok") throw new Error("expected ok");
      const first = answer.entries[0];
      if (first?.entryKind !== "run") throw new Error("expected a run entry");
      expect(first.awaitingReview).toBe(true);
      expect(first.reviewReason).toBe("needs human merge");
      expect(first.steps[0]).toMatchObject({
        nodeRole: "design",
        verdict: "pass",
        verdictRef: "a1b2c3d4e5f6",
        artifacts: [{ kind: "report", label: "QA 报告" }],
      });
    } finally {
      await srv.close();
    }
  });

  test("answerTimeline reads paginated entries, forwards limit/before, and tracks outcome only", async () => {
    const seen: unknown[] = [];
    const tracked: [string, Record<string, unknown>][] = [];
    const srv = await fakeLoop((asked) => {
      seen.push([asked.method, asked.params]);
      return {
        result: {
          project: "CYC",
          entries: [],
          hasMore: false,
          nextBefore: null,
          knownSessionIds: ["s-loop-1"],
        },
      };
    });
    try {
      const answer = await answerTimeline(
        { gateway: srv.gateway },
        "CYC",
        { limit: 15, before: "2026-11-28T01:00:00.000Z|run:CYC-1" },
        (e, p) => tracked.push([e, p]),
      );
      expect(answer).toEqual({
        kind: "ok",
        project: "CYC",
        entries: [],
        hasMore: false,
        nextBefore: null,
        knownSessionIds: ["s-loop-1"],
      });
      expect(seen).toEqual([
        [
          "loop/timeline/list",
          { project: "CYC", limit: 15, before: "2026-11-28T01:00:00.000Z|run:CYC-1" },
        ],
      ]);
      expect(tracked).toEqual([["loop_timeline_read", { result: "ok" }]]);
    } finally {
      await srv.close();
    }

    const noServer = await answerTimeline({ gateway: deadGateway() }, "CYC", undefined, (e, p) =>
      tracked.push([e, p]),
    );
    expect(noServer).toEqual({ kind: "no_server" });
    expect(tracked[1]).toEqual(["loop_timeline_read", { result: "no_server" }]);
  });
});

describe("stats (loop/stats/get, CYC-391)", () => {
  const stats = {
    project: "CYC",
    runs: 4,
    delivered: 3,
    autoMerged: 2,
    autonomousCompletionRate: 0.5,
    interventionRate: 0.25,
    reworkRate: 0.25,
    firstPassRate: 0.75,
    durationMs: { median: 60000, p90: 120000 },
    reworkByStage: {
      verify: { events: 1, runs: 1 },
      qa: { events: 0, runs: 0 },
      ci: { events: 0, runs: 0 },
      review: { events: 0, runs: 0 },
      other: { events: 0, runs: 0 },
    },
  };

  test("answerOperatorActions passes through, degrades on Method not found, and tracks nothing", async () => {
    const action = {
      id: 3,
      identifier: "CYC-9",
      verb: "edit_criteria" as const,
      at: "2026-11-28T00:00:00Z",
      summary: "tightened",
      reversible: true,
      undoneAt: null,
    };
    const srv = await fakeLoop(() => ({ result: { project: "CYC", actions: [action] } }));
    expect(await answerOperatorActions({ gateway: srv.gateway }, "CYC")).toEqual({
      kind: "ok",
      actions: [action],
    });
    expect(srv.asked[0]).toEqual({
      method: "loop/operator/actions/list",
      params: { project: "CYC" },
    });
    await srv.close();
    const oldSrv = await fakeLoop(() => ({
      error: { code: -32601, message: "Method not found" },
    }));
    expect(await answerOperatorActions({ gateway: oldSrv.gateway }, "CYC")).toEqual({
      kind: "unsupported",
    });
    await oldSrv.close();
    expect(await answerOperatorActions({ gateway: deadGateway() }, "CYC")).toEqual({
      kind: "no_server",
    });
    expect(await answerOperatorActions(undefined, "CYC")).toEqual({ kind: "no_server" });
    expect(await answerOperatorActions({ gateway: oldSrv.gateway }, 5)).toEqual({
      kind: "unreachable",
    });
  });

  test("undoOperatorAction sends confirmed, and tracks only the verb word and outcome", async () => {
    const server = await fakeLoop(() => ({
      result: { project: "CYC", actionId: 3, undoActionId: 4 },
    }));
    const events: unknown[] = [];
    const track = (e: string, p: unknown) => events.push([e, p]);
    expect(
      await undoOperatorAction(
        { gateway: server.gateway, actor: () => "小明" },
        "CYC",
        3,
        "edit_criteria",
        track,
      ),
    ).toEqual({ kind: "ok" });
    expect(server.asked[0]).toEqual({
      method: "loop/operator/actions/undo",
      params: { project: "CYC", actionId: 3, confirmed: true, actor: "小明" },
    });
    await server.close();
    expect(await undoOperatorAction({ gateway: deadGateway() }, "CYC", 3, "weird", track)).toEqual({
      kind: "failed",
      reason: "no_server",
    });
    expect(
      await undoOperatorAction({ gateway: server.gateway }, "CYC", 0, "note_dev", track),
    ).toEqual({
      kind: "failed",
      reason: "refused",
    });
    expect(events).toEqual([
      ["loop_operator_action_undone", { verb: "edit_criteria", result: "ok" }],
      ["loop_operator_action_undone", { verb: "unknown", result: "failed" }],
      ["loop_operator_action_undone", { verb: "note_dev", result: "failed" }],
    ]);
  });

  test("answerStats passes the call through and tracks the result word only", async () => {
    const seen: unknown[] = [];
    const tracked: [string, Record<string, unknown>][] = [];
    const srv = await fakeLoop((asked) => {
      seen.push([asked.method, asked.params]);
      return { result: stats };
    });
    try {
      const answer = await answerStats({ gateway: srv.gateway }, "CYC", (e, p) =>
        tracked.push([e, p]),
      );
      expect(answer).toEqual({ kind: "ok", stats });
      expect(seen).toEqual([["loop/stats/get", { project: "CYC" }]]);
      expect(tracked).toEqual([["loop_stats_read", { result: "ok" }]]);
    } finally {
      await srv.close();
    }
  });

  test("answerStats maps Method not found to unsupported, and a missing server to no_server", async () => {
    const tracked: [string, Record<string, unknown>][] = [];
    const srv = await fakeLoop(() => ({ error: { code: -32601 } }));
    try {
      expect(
        await answerStats({ gateway: srv.gateway }, "CYC", (e, p) => tracked.push([e, p])),
      ).toEqual({
        kind: "unsupported",
      });
    } finally {
      await srv.close();
    }
    expect(
      await answerStats({ gateway: deadGateway() }, "CYC", (e, p) => tracked.push([e, p])),
    ).toEqual({ kind: "no_server" });
    expect(await answerStats(undefined, "CYC", (e, p) => tracked.push([e, p]))).toEqual({
      kind: "no_server",
    });
    expect(await answerStats({ gateway: srv.gateway }, 5, (e, p) => tracked.push([e, p]))).toEqual({
      kind: "unreachable",
    });
    expect(tracked.map(([, p]) => p.result)).toEqual([
      "unsupported",
      "no_server",
      "no_server",
      "unreachable",
    ]);
    expect(JSON.stringify(tracked)).not.toContain("CYC");
  });
});

describe("gateway HTTP transport, tokenFor, 401 renewal, 503 and offline (CYC-595)", () => {
  test("calls POST <issuer>/loop/rpc with tokenFor(issuer) and retries once after 401 via renewNow()", async () => {
    let currentToken = "expired-token";
    let renewed = 0;
    const seenIssuers: string[] = [];
    const server = await fakeLoop((_asked, authHeader) => {
      if (authHeader !== "Bearer fresh-token") {
        return { httpStatus: 401, body: { error: "unauthorized" } };
      }
      return { result: { projects: [] } };
    });
    const gateway: LoopGateway = {
      status: () => ({ open: true, state: "signed-in" }),
      client: () => ({ issuer: `${server.url}/` }),
      tokenFor: async (expectedIssuer) => {
        seenIssuers.push(expectedIssuer);
        return currentToken;
      },
      renewNow: async () => {
        renewed++;
        currentToken = "fresh-token";
        return {};
      },
    };
    try {
      expect(await callLoop(gateway, "projects/list")).toEqual({
        kind: "ok",
        result: { projects: [] },
      });
      expect(renewed).toBe(1);
      expect(seenIssuers).toEqual([server.url, server.url]);
      expect(server.authHeaders).toEqual(["Bearer expired-token", "Bearer fresh-token"]);
    } finally {
      await server.close();
    }
  });

  test("returns no_server when 401 persists after one renewal or renewNow() fails", async () => {
    let renewed = 0;
    const server = await fakeLoop(() => ({ httpStatus: 401, body: { error: "unauthorized" } }));
    const gateway: LoopGateway = {
      status: () => ({ open: true, state: "signed-in" }),
      client: () => ({ issuer: server.url }),
      tokenFor: async () => "still-bad",
      renewNow: async () => {
        renewed++;
        return {};
      },
    };
    try {
      expect(await callLoop(gateway, "projects/list")).toEqual({ kind: "no_server" });
      expect(renewed).toBe(1);
      expect(server.asked).toHaveLength(2);
    } finally {
      await server.close();
    }

    const failingRenew: LoopGateway = {
      ...gateway,
      renewNow: async () => {
        throw new Error("revoked");
      },
    };
    const server2 = await fakeLoop(() => ({ httpStatus: 401, body: { error: "unauthorized" } }));
    try {
      expect(
        await callLoop(
          { ...failingRenew, client: () => ({ issuer: server2.url }) },
          "projects/list",
        ),
      ).toEqual({ kind: "no_server" });
      expect(server2.asked).toHaveLength(1);
    } finally {
      await server2.close();
    }
  });

  test("maps HTTP 503 loop_unconfigured to no_server without calling renewNow()", async () => {
    let renewed = 0;
    const server = await fakeLoop(() => ({
      httpStatus: 503,
      body: { error: "loop_unconfigured" },
    }));
    const gateway: LoopGateway = {
      ...server.gateway,
      renewNow: async () => {
        renewed++;
        return {};
      },
    };
    try {
      expect(await callLoop(gateway, "projects/list")).toEqual({ kind: "no_server" });
      expect(await readLoopProjects(gateway)).toEqual({ kind: "disconnected" });
      expect(renewed).toBe(0);
    } finally {
      await server.close();
    }
  });

  test("signed-out, reauth, and offline states return no_server without calling tokenFor or network", async () => {
    let tokenCalls = 0;
    let fetchCalls = 0;
    const trapFetch = Object.assign(
      async () => {
        fetchCalls++;
        return new Response("should not be called", { status: 500 });
      },
      { preconnect: fetch.preconnect },
    );
    for (const status of [
      { open: false, state: "signed-out" },
      { open: true, state: "offline" },
      { open: true, state: "reauth" },
    ]) {
      const gateway: LoopGateway = {
        status: () => status,
        client: () => ({ issuer: "https://cycle.ops.shrimpdot.ai/gateway" }),
        tokenFor: async () => {
          tokenCalls++;
          return "never";
        },
        renewNow: async () => ({}),
        fetch: trapFetch,
      };
      expect(await callLoop(gateway, "projects/list")).toEqual({ kind: "no_server" });
    }
    expect(tokenCalls).toBe(0);
    expect(fetchCalls).toBe(0);
  });
});

describe("creating and updating tickets (loop/tickets/create & loop/tickets/update)", () => {
  const WRITE_REASONS: LoopTicketWriteFailure[] = [
    "offline",
    "forbidden",
    "not_allowed",
    "conflict",
    "not_found",
    "refused",
  ];

  test("createTicket forwards params with actor and defaults, returning the created identifier", async () => {
    const server = await fakeLoop((asked) =>
      asked.method === "loop/tickets/create"
        ? { result: { status: "ok", key: "CYC-101" } }
        : { error: { code: -32601 } },
    );
    try {
      expect(
        await createTicket({ gateway: server.gateway, actor: () => " 小明 " }, "CYC", {
          title: "  新建工单标题  ",
          body: "详细说明",
          type: "Bug",
          priority: "high",
          idempotencyKey: "req-101",
        }),
      ).toEqual({ kind: "ok", identifier: "CYC-101" });

      expect(
        await createTicket({ gateway: server.gateway, actor: () => "" }, "CYC", {
          title: "默认类型与正文",
        }),
      ).toEqual({ kind: "ok", identifier: "CYC-101" });
    } finally {
      await server.close();
    }

    expect(server.asked).toEqual([
      {
        method: "loop/tickets/create",
        params: {
          project: "CYC",
          title: "新建工单标题",
          body: "详细说明",
          type: "Bug",
          priority: "high",
          idempotencyKey: "req-101",
          actor: "小明",
          actorKind: "desktop",
        },
      },
      {
        method: "loop/tickets/create",
        params: {
          project: "CYC",
          title: "默认类型与正文",
          body: "",
          type: "Feature",
          actor: "desktop",
          actorKind: "desktop",
        },
      },
    ]);
  });

  test("createTicket passes through each failure reason verbatim, plus unsupported and no_server", async () => {
    for (const reason of WRITE_REASONS) {
      const server = await fakeLoop(() => ({ result: { status: "failed", reason } }));
      try {
        expect(await createTicket({ gateway: server.gateway }, "CYC", { title: "Title" })).toEqual({
          kind: "failed",
          reason,
        });
      } finally {
        await server.close();
      }

      const rpcErr = await fakeLoop(() => ({ error: { code: -32603, data: { reason } } }));
      try {
        expect(await createTicket({ gateway: rpcErr.gateway }, "CYC", { title: "Title" })).toEqual({
          kind: "failed",
          reason,
        });
      } finally {
        await rpcErr.close();
      }
    }

    const unsupported = await fakeLoop(() => ({ error: { code: -32601 } }));
    try {
      expect(
        await createTicket({ gateway: unsupported.gateway }, "CYC", { title: "Title" }),
      ).toEqual({ kind: "failed", reason: "unsupported" });
    } finally {
      await unsupported.close();
    }

    const malformed = await fakeLoop(() => ({ result: { status: "ok" } }));
    try {
      expect(await createTicket({ gateway: malformed.gateway }, "CYC", { title: "Title" })).toEqual(
        { kind: "failed", reason: "refused" },
      );
    } finally {
      await malformed.close();
    }

    expect(await createTicket(undefined, "CYC", { title: "Title" })).toEqual({
      kind: "failed",
      reason: "no_server",
    });
    expect(await createTicket({ gateway: deadGateway() }, "CYC", { title: "Title" })).toEqual({
      kind: "failed",
      reason: "no_server",
    });
  });

  test("createTicket rejects invalid inputs without contacting Loop", async () => {
    const server = await fakeLoop(() => ({ result: { status: "ok", key: "CYC-1" } }));
    const loop = { gateway: server.gateway };
    try {
      expect(await createTicket(loop, "../bad", { title: "Title" })).toEqual({
        kind: "failed",
        reason: "refused",
      });
      expect(await createTicket(loop, "CYC", null)).toEqual({
        kind: "failed",
        reason: "refused",
      });
      expect(await createTicket(loop, "CYC", { title: "   " })).toEqual({
        kind: "failed",
        reason: "refused",
      });
      expect(await createTicket(loop, "CYC", { title: "Title", type: "Epic" })).toEqual({
        kind: "failed",
        reason: "refused",
      });
      expect(await createTicket(loop, "CYC", { title: "Title", priority: "critical" })).toEqual({
        kind: "failed",
        reason: "refused",
      });
    } finally {
      await server.close();
    }
    expect(server.asked).toEqual([]);
  });

  test("updateTicket forwards params with actor and returns identifier and updatedAt", async () => {
    const server = await fakeLoop((asked) =>
      asked.method === "loop/tickets/update"
        ? { result: { status: "ok", key: "CYC-9", updatedAt: "2026-12-09T01:00:00.000Z" } }
        : { error: { code: -32601 } },
    );
    try {
      expect(
        await updateTicket({ gateway: server.gateway, actor: () => " 小红 " }, "CYC", "CYC-9", {
          title: "  新标题  ",
          body: "新正文",
          priority: null,
          expectedUpdatedAt: "2026-12-09T00:00:00.000Z",
        }),
      ).toEqual({
        kind: "ok",
        identifier: "CYC-9",
        updatedAt: "2026-12-09T01:00:00.000Z",
      });
    } finally {
      await server.close();
    }

    expect(server.asked).toEqual([
      {
        method: "loop/tickets/update",
        params: {
          project: "CYC",
          key: "CYC-9",
          title: "新标题",
          body: "新正文",
          priority: null,
          expectedUpdatedAt: "2026-12-09T00:00:00.000Z",
          actor: "小红",
          actorKind: "desktop",
        },
      },
    ]);
  });

  test("updateTicket passes through each failure reason verbatim, plus unsupported and no_server", async () => {
    const patch = { title: "Updated", expectedUpdatedAt: "2026-12-09T00:00:00.000Z" };
    for (const reason of WRITE_REASONS) {
      const server = await fakeLoop(() => ({ result: { status: "failed", reason } }));
      try {
        expect(await updateTicket({ gateway: server.gateway }, "CYC", "CYC-9", patch)).toEqual({
          kind: "failed",
          reason,
        });
      } finally {
        await server.close();
      }

      const rpcErr = await fakeLoop(() => ({ error: { code: -32603, data: { reason } } }));
      try {
        expect(await updateTicket({ gateway: rpcErr.gateway }, "CYC", "CYC-9", patch)).toEqual({
          kind: "failed",
          reason,
        });
      } finally {
        await rpcErr.close();
      }
    }

    const unsupported = await fakeLoop(() => ({ error: { code: -32601 } }));
    try {
      expect(await updateTicket({ gateway: unsupported.gateway }, "CYC", "CYC-9", patch)).toEqual({
        kind: "failed",
        reason: "unsupported",
      });
    } finally {
      await unsupported.close();
    }

    const malformed = await fakeLoop(() => ({ result: { status: "ok" } }));
    try {
      expect(await updateTicket({ gateway: malformed.gateway }, "CYC", "CYC-9", patch)).toEqual({
        kind: "failed",
        reason: "refused",
      });
    } finally {
      await malformed.close();
    }

    expect(await updateTicket(undefined, "CYC", "CYC-9", patch)).toEqual({
      kind: "failed",
      reason: "no_server",
    });
    expect(await updateTicket({ gateway: deadGateway() }, "CYC", "CYC-9", patch)).toEqual({
      kind: "failed",
      reason: "no_server",
    });
  });

  test("updateTicket rejects invalid inputs without contacting Loop", async () => {
    const server = await fakeLoop(() => ({ result: { status: "ok", key: "CYC-9" } }));
    const loop = { gateway: server.gateway };
    try {
      expect(
        await updateTicket(loop, "CYC", "OTHER-9", {
          title: "Updated",
          expectedUpdatedAt: null,
        }),
      ).toEqual({ kind: "failed", reason: "refused" });
      expect(await updateTicket(loop, "CYC", "CYC-9", null)).toEqual({
        kind: "failed",
        reason: "refused",
      });
      expect(
        await updateTicket(loop, "CYC", "CYC-9", {
          expectedUpdatedAt: null,
        }),
      ).toEqual({ kind: "failed", reason: "refused" });
      expect(
        await updateTicket(loop, "CYC", "CYC-9", {
          title: "   ",
          expectedUpdatedAt: null,
        }),
      ).toEqual({ kind: "failed", reason: "refused" });
      expect(await updateTicket(loop, "CYC", "CYC-9", { title: "Updated" })).toEqual({
        kind: "failed",
        reason: "refused",
      });
    } finally {
      await server.close();
    }
    expect(server.asked).toEqual([]);
  });

  describe("setTicketAgent and ticket/board agent pass-through", () => {
    test("setTicketAgent forwards params with actor, handles agent and null, and returns ok or failure with message", async () => {
      const server = await fakeLoop((asked) => {
        if (asked.method !== "loop/ticket/agent/set") return { error: { code: -32601 } };
        const params = asked.params as { key: string; agent: string | null };
        if (params.agent === "codex") {
          return {
            result: {
              status: "failed",
              reason: "agent_unavailable",
              message: "Codex is not available on this Loop",
            },
          };
        }
        return { result: { status: "ok", key: params.key, agent: params.agent } };
      });
      try {
        const loop = { gateway: server.gateway, actor: () => " 小明 " };
        expect(await setTicketAgent(loop, "CYC", "CYC-9", "  claude  ")).toEqual({
          kind: "ok",
          identifier: "CYC-9",
          agent: "claude",
        });
        expect(await setTicketAgent(loop, "CYC", "CYC-9", null)).toEqual({
          kind: "ok",
          identifier: "CYC-9",
          agent: null,
        });
        expect(await setTicketAgent(loop, "CYC", "CYC-9", "codex")).toEqual({
          kind: "failed",
          reason: "agent_unavailable",
          message: "Codex is not available on this Loop",
        });
      } finally {
        await server.close();
      }

      expect(server.asked[0]).toEqual({
        method: "loop/ticket/agent/set",
        params: {
          project: "CYC",
          key: "CYC-9",
          agent: "claude",
          actor: "小明",
          actorKind: "desktop",
        },
      });
      expect(server.asked[1]).toEqual({
        method: "loop/ticket/agent/set",
        params: {
          project: "CYC",
          key: "CYC-9",
          agent: null,
          actor: "小明",
          actorKind: "desktop",
        },
      });
    });

    test("setTicketAgent handles unsupported, no_server, and invalid inputs", async () => {
      const unsupported = await fakeLoop(() => ({ error: { code: -32601 } }));
      try {
        expect(
          await setTicketAgent({ gateway: unsupported.gateway }, "CYC", "CYC-9", "claude"),
        ).toEqual({
          kind: "failed",
          reason: "unsupported",
        });
      } finally {
        await unsupported.close();
      }

      expect(await setTicketAgent(undefined, "CYC", "CYC-9", "claude")).toEqual({
        kind: "failed",
        reason: "no_server",
      });
      expect(await setTicketAgent({ gateway: deadGateway() }, "CYC", "CYC-9", "claude")).toEqual({
        kind: "failed",
        reason: "no_server",
      });
      expect(await setTicketAgent({ gateway: deadGateway() }, "CYC", "OTHER-9", "claude")).toEqual({
        kind: "failed",
        reason: "refused",
      });
      expect(await setTicketAgent({ gateway: deadGateway() }, "CYC", "CYC-9", "   ")).toEqual({
        kind: "failed",
        reason: "refused",
      });
    });

    test("answerTicket and answerBoard pass through agent and availableAgents", async () => {
      const server = await fakeLoop((asked) => {
        if (asked.method === "loop/board/get") {
          return {
            result: {
              project: "CYC",
              stale: false,
              readAt: "2026-12-10T00:00:00.000Z",
              columns: [
                {
                  id: 1,
                  name: "Backlog",
                  stateType: "backlog",
                  cards: [card("CYC-1", { agent: "claude" }), card("CYC-2", { agent: null })],
                },
              ],
            },
          };
        }
        if (asked.method === "loop/ticket/get") {
          return {
            result: {
              identifier: "CYC-1",
              title: "Ticket CYC-1",
              priority: "high",
              column: "Backlog",
              actions: [],
              chat: "new",
              body: "",
              acceptance: [],
              links: [],
              agent: "claude",
              availableAgents: [
                { id: "claude", name: "Claude Code" },
                { id: "agy", name: "Antigravity" },
              ],
            },
          };
        }
        return { error: { code: -32601 } };
      });
      try {
        const b = await answerBoard({ gateway: server.gateway }, "CYC", () => {});
        if (b.kind !== "ok") throw new Error("expected board");
        expect(b.columns[0]?.tickets.map((t) => ({ id: t.identifier, agent: t.agent }))).toEqual([
          { id: "CYC-1", agent: "claude" },
          { id: "CYC-2", agent: null },
        ]);

        const d = await answerTicket({ gateway: server.gateway }, "CYC", "CYC-1", () => {});
        if (d.kind !== "ok") throw new Error("expected ticket");
        expect(d.ticket.agent).toBe("claude");
        expect(d.ticket.availableAgents).toEqual([
          { id: "claude", name: "Claude Code" },
          { id: "agy", name: "Antigravity" },
        ]);
      } finally {
        await server.close();
      }
    });
  });

  test("createTicket and updateTicket emit loop_ticket_written with enum-only action and result", async () => {
    const events: [string, unknown][] = [];
    const track = ((ev: string, props: unknown) => {
      events.push([ev, props]);
    }) as Parameters<typeof actOnTicket>[5];
    const okServer = await fakeLoop((asked) =>
      asked.method === "loop/tickets/create"
        ? { result: { status: "ok", key: "CYC-101" } }
        : { result: { status: "ok", key: "CYC-101", updatedAt: "2026-12-09T01:00:00.000Z" } },
    );
    const failServer = await fakeLoop(() => ({ result: { status: "failed", reason: "conflict" } }));
    try {
      await createTicket(
        { gateway: okServer.gateway },
        "CYC",
        { title: "Secret title", body: "Secret body" },
        track,
      );
      await createTicket({ gateway: failServer.gateway }, "CYC", { title: "Secret title" }, track);
      await updateTicket(
        { gateway: okServer.gateway },
        "CYC",
        "CYC-101",
        { title: "Updated", expectedUpdatedAt: null },
        track,
      );
      await updateTicket(
        { gateway: failServer.gateway },
        "CYC",
        "CYC-101",
        { title: "Updated", expectedUpdatedAt: null },
        track,
      );
      await createTicket(undefined, "CYC", { title: "No server" }, track);
    } finally {
      await okServer.close();
      await failServer.close();
    }
    expect(events).toEqual([
      ["loop_ticket_written", { action: "create", result: "success" }],
      ["loop_ticket_written", { action: "create", result: "failure" }],
      ["loop_ticket_written", { action: "update", result: "success" }],
      ["loop_ticket_written", { action: "update", result: "failure" }],
      ["loop_ticket_written", { action: "create", result: "failure" }],
    ]);
  });

  test("setTicketAgent emits loop_ticket_agent_set with enum-only agent kind and result", async () => {
    const events: [string, unknown][] = [];
    const track = ((ev: string, props: unknown) => {
      events.push([ev, props]);
    }) as Parameters<typeof actOnTicket>[5];
    const server = await fakeLoop((asked) => {
      const a = asked.params?.agent;
      if (a === "codex") {
        return {
          result: {
            status: "failed",
            reason: "agent_unavailable",
            message: "Codex is not available",
          },
        };
      }
      return { result: { status: "ok", key: "CYC-655", agent: a ?? null } };
    });
    try {
      await setTicketAgent({ gateway: server.gateway }, "CYC", "CYC-655", "claude", track);
      await setTicketAgent({ gateway: server.gateway }, "CYC", "CYC-655", null, track);
      await setTicketAgent({ gateway: server.gateway }, "CYC", "CYC-655", "custom-local", track);
      await setTicketAgent({ gateway: server.gateway }, "CYC", "CYC-655", "codex", track);
      await setTicketAgent(undefined, "CYC", "CYC-655", "agy", track);
    } finally {
      await server.close();
    }
    expect(events).toEqual([
      ["loop_ticket_agent_set", { agent: "claude", result: "success" }],
      ["loop_ticket_agent_set", { agent: "project_default", result: "success" }],
      ["loop_ticket_agent_set", { agent: "other", result: "success" }],
      ["loop_ticket_agent_set", { agent: "codex", result: "failure" }],
      ["loop_ticket_agent_set", { agent: "agy", result: "failure" }],
    ]);
  });
});

describe("openProjectChat", () => {
  const signedInLoop = () => ({
    gateway: {
      status: () => ({ open: true, state: "signed-in" }),
      client: () => ({ issuer: "http://127.0.0.1:1/gateway" }),
      tokenFor: async () => "test-token",
      renewNow: async () => ({}),
    } satisfies LoopGateway,
  });

  const setup = (
    defaults: Record<string, Record<string, string>> = {
      codex: { model: "o3" },
    },
    overrides: Partial<ProjectChatDeps> = {},
  ) => {
    const made: {
      cwd: string;
      agent: string;
      config: Record<string, string>;
      origin?: unknown;
    }[] = [];
    const prompts: { sessionId: string; text: string }[] = [];
    const events: [string, unknown][] = [];
    const existing: {
      sessionId: string;
      agent?: string;
      origin?: { kind: "project_chat"; project: string };
    }[] = [];
    const store = overrides.store ?? memoryProjectChatStore();
    const deps: ProjectChatDeps = {
      locationId: "local",
      cwd: join(dir, "project-chat-work"),
      agents: async () => [{ id: "codex", available: true }],
      agentDefaults: async (agent) => defaults[agent] ?? {},
      sessions: async () => [...existing],
      createSession: async (p) => {
        made.push(p);
        const sid = `pc-${made.length}`;
        existing.push({
          sessionId: sid,
          agent: p.agent,
          ...(p.origin?.kind === "project_chat" ? { origin: p.origin } : {}),
        });
        return sid;
      },
      prompt: async (sessionId, text) => {
        prompts.push({ sessionId, text });
      },
      store,
      ...overrides,
    };
    const track = ((ev: string, props: unknown) => {
      events.push([ev, props]);
    }) as Parameters<typeof openProjectChat>[3];
    return { made, prompts, events, existing, store, deps, track };
  };

  test("first open creates a session marked as project_chat with cycle-intent prompt; second open reuses it", async () => {
    const storePath = join(dir, "project-chats-reuse.json");
    const store1 = fileProjectChatStore(storePath, () => "alice@example.com");
    const s1 = setup({ codex: { model: "o3", effort: "high" } }, { store: store1 });

    const first = await openProjectChat(signedInLoop(), s1.deps, "infra.CYC", s1.track);
    expect(first).toEqual({
      kind: "started",
      locationId: "local",
      sessionId: "pc-1",
      created: true,
    });
    expect(s1.made).toEqual([
      {
        cwd: join(dir, "project-chat-work"),
        agent: "codex",
        config: { model: "o3", effort: "high" },
        origin: { kind: "project_chat", project: "infra.CYC" },
      },
    ]);
    expect(s1.prompts).toHaveLength(1);
    const opening = s1.prompts[0]?.text ?? "";
    expect(opening).toBe(projectChatOpeningPrompt("infra.CYC"));
    expect(opening).toContain("infra.CYC");
    expect(opening.toLowerCase()).toContain("restate");
    expect(opening.toLowerCase()).toContain("recommend");
    expect(opening.toLowerCase()).toContain("backlog");
    expect(opening.toLowerCase()).toContain("auto");
    expect(opening.toLowerCase()).toContain("approve");

    // Reopen with a fresh store reading the same persisted file -> reuses session without creating or prompting again.
    const store2 = fileProjectChatStore(storePath, () => "alice@example.com");
    const second = await openProjectChat(
      signedInLoop(),
      { ...s1.deps, store: store2 },
      "infra.CYC",
      s1.track,
    );
    expect(second).toEqual({
      kind: "started",
      locationId: "local",
      sessionId: "pc-1",
      created: false,
    });
    expect(s1.made).toHaveLength(1);
    expect(s1.prompts).toHaveLength(1);

    // Analytics payload contains only enum/boolean fields, no project key or sessionId or free text.
    expect(s1.events).toEqual([
      ["loop_project_chat_opened", { result: "created", agent: "codex", picked: false }],
      ["loop_project_chat_opened", { result: "reused", agent: "codex", picked: false }],
    ]);
  });

  test("project chat mapping is isolated per project and per user", async () => {
    const storePath = join(dir, "project-chats-iso.json");
    let user = "alice@example.com";
    const store = fileProjectChatStore(storePath, () => user);
    const s = setup({ codex: { model: "o3" } }, { store });

    const a1 = await openProjectChat(signedInLoop(), s.deps, "CYC", s.track);
    const a2 = await openProjectChat(signedInLoop(), s.deps, "OPS", s.track);
    user = "bob@example.com";
    const b1 = await openProjectChat(
      signedInLoop(),
      { ...s.deps, sessions: async () => [] },
      "CYC",
      s.track,
    );

    expect(a1).toEqual({ kind: "started", locationId: "local", sessionId: "pc-1", created: true });
    expect(a2).toEqual({ kind: "started", locationId: "local", sessionId: "pc-2", created: true });
    expect(b1).toEqual({ kind: "started", locationId: "local", sessionId: "pc-3", created: true });
  });

  test("recreates project chat if persisted session was deleted, and adopts existing project_chat session if store is empty", async () => {
    const s = setup();
    const first = await openProjectChat(signedInLoop(), s.deps, "CYC", s.track);
    expect(first).toEqual({
      kind: "started",
      locationId: "local",
      sessionId: "pc-1",
      created: true,
    });

    // Simulate deleted session in daemon.
    s.existing.length = 0;
    const recreated = await openProjectChat(signedInLoop(), s.deps, "CYC", s.track);
    expect(recreated).toEqual({
      kind: "started",
      locationId: "local",
      sessionId: "pc-2",
      created: true,
    });

    // Fresh empty store adopts the existing project_chat session from daemon list.
    const adopted = await openProjectChat(
      signedInLoop(),
      { ...s.deps, store: memoryProjectChatStore() },
      "CYC",
      s.track,
    );
    expect(adopted).toEqual({
      kind: "started",
      locationId: "local",
      sessionId: "pc-2",
      created: false,
    });
  });

  test("returns typed failure reasons for no_agent, needs_model, no_server, offline, agents_unavailable, no_folder, auth_required, refused, and failed", async () => {
    // invalid project key
    const invalid = setup();
    expect(await openProjectChat(signedInLoop(), invalid.deps, "bad key!", invalid.track)).toEqual({
      kind: "failed",
      reason: "refused",
    });

    // no_server
    const noSrv = setup();
    expect(await openProjectChat(undefined, noSrv.deps, "CYC", noSrv.track)).toEqual({
      kind: "failed",
      reason: "no_server",
    });

    // offline (gateway offline)
    const offlineGw: LoopGateway = {
      status: () => ({ open: false, state: "offline" }),
      client: () => ({ issuer: "http://127.0.0.1:1/gateway" }),
      tokenFor: async () => "t",
      renewNow: async () => ({}),
    };
    const off1 = setup();
    expect(await openProjectChat({ gateway: offlineGw }, off1.deps, "CYC", off1.track)).toEqual({
      kind: "failed",
      reason: "offline",
    });

    // agents_unavailable (local daemon agents() throws)
    const agentsDown = setup(
      {},
      {
        agents: async () => {
          throw new Error("daemon offline");
        },
      },
    );
    expect(await openProjectChat(signedInLoop(), agentsDown.deps, "CYC", agentsDown.track)).toEqual(
      {
        kind: "failed",
        reason: "agents_unavailable",
      },
    );

    // no_agent (none available or preferred unavailable)
    const noAg = setup({}, { agents: async () => [{ id: "codex", available: false }] });
    expect(await openProjectChat(signedInLoop(), noAg.deps, "CYC", noAg.track)).toEqual({
      kind: "failed",
      reason: "no_agent",
    });
    const badPick = setup();
    expect(
      await openProjectChat(signedInLoop(), badPick.deps, "CYC", badPick.track, "claude"),
    ).toEqual({
      kind: "failed",
      reason: "no_agent",
    });

    // needs_model (agent available but no model configured)
    const noModel = setup({ codex: {} });
    expect(await openProjectChat(signedInLoop(), noModel.deps, "CYC", noModel.track)).toEqual({
      kind: "failed",
      reason: "needs_model",
    });

    // no_folder
    const noDir = setup({ codex: { model: "o3" } }, { cwd: "" });
    expect(await openProjectChat(signedInLoop(), noDir.deps, "CYC", noDir.track)).toEqual({
      kind: "failed",
      reason: "no_folder",
    });

    // auth_required
    const authReq = setup(
      { codex: { model: "o3" } },
      {
        createSession: async () => {
          throw Object.assign(new Error("login needed"), { code: -32000 });
        },
      },
    );
    expect(await openProjectChat(signedInLoop(), authReq.deps, "CYC", authReq.track)).toEqual({
      kind: "failed",
      reason: "auth_required",
    });

    // prompt failure keeps sessionId on failure result
    const promptFail = setup(
      { codex: { model: "o3" } },
      {
        prompt: async () => {
          throw new Error("prompt down");
        },
      },
    );
    expect(await openProjectChat(signedInLoop(), promptFail.deps, "CYC", promptFail.track)).toEqual(
      {
        kind: "failed",
        reason: "failed",
        sessionId: "pc-1",
        locationId: "local",
      },
    );

    expect(noAg.events).toEqual([
      ["loop_project_chat_opened", { result: "no_agent", agent: "other", picked: false }],
    ]);
    expect(noModel.events).toEqual([
      ["loop_project_chat_opened", { result: "needs_model", agent: "codex", picked: false }],
    ]);
    expect(off1.events).toEqual([
      ["loop_project_chat_opened", { result: "offline", agent: "other", picked: false }],
    ]);
    expect(agentsDown.events).toEqual([
      ["loop_project_chat_opened", { result: "agents_unavailable", agent: "other", picked: false }],
    ]);
  });

  test("prompt failure on first open retries the opening prompt on next open instead of reusing a bare session", async () => {
    let failPrompt = true;
    const s = setup(
      { codex: { model: "o3" } },
      {
        prompt: async (sessionId, text) => {
          if (failPrompt) throw new Error("prompt down");
          s.prompts.push({ sessionId, text });
        },
      },
    );

    const first = await openProjectChat(signedInLoop(), s.deps, "CYC", s.track);
    expect(first).toEqual({
      kind: "failed",
      reason: "failed",
      sessionId: "pc-1",
      locationId: "local",
    });
    expect(s.prompts).toHaveLength(0);

    failPrompt = false;
    const second = await openProjectChat(signedInLoop(), s.deps, "CYC", s.track);
    expect(second).toEqual({
      kind: "started",
      locationId: "local",
      sessionId: "pc-1",
      created: false,
    });
    expect(s.made).toHaveLength(1);
    expect(s.prompts).toHaveLength(1);
    expect(s.prompts[0]?.text).toBe(projectChatOpeningPrompt("CYC"));

    // Subsequent open does not re-send the opening prompt.
    const third = await openProjectChat(signedInLoop(), s.deps, "CYC", s.track);
    expect(third).toEqual({
      kind: "started",
      locationId: "local",
      sessionId: "pc-1",
      created: false,
    });
    expect(s.prompts).toHaveLength(1);
  });

  test("archived stored project chat session is not reused; deletes mapping and creates or adopts a fresh session", async () => {
    const archivedIds = new Set<string>();
    const s = setup(
      { codex: { model: "o3" } },
      {
        sessions: async () =>
          s.existing.map((e) => ({ ...e, archived: archivedIds.has(e.sessionId) })),
      },
    );

    const first = await openProjectChat(signedInLoop(), s.deps, "CYC", s.track);
    expect(first).toEqual({
      kind: "started",
      locationId: "local",
      sessionId: "pc-1",
      created: true,
    });

    archivedIds.add("pc-1");
    const second = await openProjectChat(signedInLoop(), s.deps, "CYC", s.track);
    expect(second).toEqual({
      kind: "started",
      locationId: "local",
      sessionId: "pc-2",
      created: true,
    });
    expect(s.made).toHaveLength(2);
    expect(await s.store.get("CYC")).toMatchObject({ sessionId: "pc-2" });
  });

  test("fileProjectChatStore serializes concurrent writes without dropping entries", async () => {
    const storePath = join(dir, "project-chats-concurrent.json");
    const store = fileProjectChatStore(storePath, () => "alice@example.com");

    await Promise.all([
      store.set("CYC", { locationId: "local", sessionId: "s-cyc", agent: "codex" }),
      store.set("OPS", { locationId: "local", sessionId: "s-ops", agent: "codex" }),
      store.set("INF", { locationId: "local", sessionId: "s-inf", agent: "codex" }),
      store.set("WEB", { locationId: "local", sessionId: "s-web", agent: "codex" }),
    ]);

    const fresh = fileProjectChatStore(storePath, () => "alice@example.com");
    expect(await fresh.get("CYC")).toEqual({
      locationId: "local",
      sessionId: "s-cyc",
      agent: "codex",
    });
    expect(await fresh.get("OPS")).toEqual({
      locationId: "local",
      sessionId: "s-ops",
      agent: "codex",
    });
    expect(await fresh.get("INF")).toEqual({
      locationId: "local",
      sessionId: "s-inf",
      agent: "codex",
    });
    expect(await fresh.get("WEB")).toEqual({
      locationId: "local",
      sessionId: "s-web",
      agent: "codex",
    });
  });
});

describe("ticket document links forward to the gateway and pass failure reasons through unchanged", () => {
  const sampleDoc = {
    id: "doc-1",
    projectKey: "infra.CYC",
    path: "tickets/CYC-653/spec.md",
    createdBy: "u-1",
    createdAt: "2026-12-10T00:00:00.000Z",
    latestVersion: 1,
  };
  const sampleVersion = {
    documentId: "doc-1",
    version: 1,
    size: 7,
    sha256: "deadbeef",
    contentType: "text/markdown; charset=utf-8",
    createdBy: "u-1",
    sessionId: null,
    createdAt: "2026-12-10T00:00:00.000Z",
    via: "desktop",
  };
  const sampleLink = {
    projectKey: "infra.CYC",
    ticketKey: "CYC-653",
    documentId: "doc-1",
    createdBy: "u-1",
    createdAt: "2026-12-10T00:01:00.000Z",
  };
  const sampleTicketDoc = {
    ...sampleDoc,
    linkedBy: "u-1",
    linkedAt: "2026-12-10T00:01:00.000Z",
  };

  test("listTicketDocuments forwards GET and passes gateway errors through verbatim", async () => {
    const server = await fakeLoop(() => ({ result: {} }), {
      rest: (req) => {
        if (req.path === "/v1/projects/infra.CYC/tickets/CYC-653/documents") {
          return { status: 200, body: { documents: [sampleTicketDoc] } };
        }
        return { status: 404, body: { error: "not_found" } };
      },
    });
    try {
      expect(
        await listTicketDocuments({ gateway: server.gateway }, "infra.CYC", "CYC-653"),
      ).toEqual({ kind: "ok", documents: [sampleTicketDoc] });
      expect(
        await listTicketDocuments({ gateway: server.gateway }, "infra.CYC", "CYC-999"),
      ).toEqual({ kind: "failed", reason: "not_found" });
      expect(server.restAsked).toEqual([
        {
          method: "GET",
          path: "/v1/projects/infra.CYC/tickets/CYC-653/documents",
          body: undefined,
        },
        {
          method: "GET",
          path: "/v1/projects/infra.CYC/tickets/CYC-999/documents",
          body: undefined,
        },
      ]);
      expect(server.authHeaders).toEqual(["Bearer test-access-token", "Bearer test-access-token"]);
    } finally {
      await server.close();
    }
    expect(await listTicketDocuments(undefined, "infra.CYC", "CYC-653")).toEqual({
      kind: "failed",
      reason: "no_server",
    });
    expect(await listTicketDocuments({ gateway: deadGateway() }, "infra.CYC", "CYC-653")).toEqual({
      kind: "failed",
      reason: "no_server",
    });
  });

  test("attachTicketDocument and detachTicketDocument forward requests and preserve gateway failure reasons", async () => {
    const server = await fakeLoop(() => ({ result: {} }), {
      rest: (req) => {
        if (
          req.method === "POST" &&
          req.path === "/v1/projects/infra.CYC/tickets/CYC-653/documents"
        ) {
          const body = req.body as { documentId?: string };
          if (body.documentId === "doc-1") {
            return { status: 201, body: { link: sampleLink, document: sampleDoc } };
          }
          if (body.documentId === "doc-forbidden") {
            return { status: 403, body: { error: "forbidden", message: "not a project member" } };
          }
          return { status: 404, body: { error: "not_found" } };
        }
        if (
          req.method === "DELETE" &&
          req.path === "/v1/projects/infra.CYC/tickets/CYC-653/documents/doc-1"
        ) {
          return { status: 200, body: { detached: true } };
        }
        return {
          status: 503,
          body: { error: "custom_gateway_reason", message: "temporary outage" },
        };
      },
    });
    try {
      expect(
        await attachTicketDocument({ gateway: server.gateway }, "infra.CYC", "CYC-653", " doc-1 "),
      ).toEqual({ kind: "ok", link: sampleLink, document: sampleDoc });
      expect(
        await attachTicketDocument(
          { gateway: server.gateway },
          "infra.CYC",
          "CYC-653",
          "doc-forbidden",
        ),
      ).toEqual({ kind: "failed", reason: "forbidden", message: "not a project member" });
      expect(
        await detachTicketDocument({ gateway: server.gateway }, "infra.CYC", "CYC-653", "doc-1"),
      ).toEqual({ kind: "ok", detached: true });
      expect(
        await detachTicketDocument({ gateway: server.gateway }, "infra.CYC", "CYC-653", "doc-x"),
      ).toEqual({ kind: "failed", reason: "custom_gateway_reason", message: "temporary outage" });
      expect(server.restAsked).toEqual([
        {
          method: "POST",
          path: "/v1/projects/infra.CYC/tickets/CYC-653/documents",
          body: { documentId: "doc-1" },
        },
        {
          method: "POST",
          path: "/v1/projects/infra.CYC/tickets/CYC-653/documents",
          body: { documentId: "doc-forbidden" },
        },
        {
          method: "DELETE",
          path: "/v1/projects/infra.CYC/tickets/CYC-653/documents/doc-1",
          body: undefined,
        },
        {
          method: "DELETE",
          path: "/v1/projects/infra.CYC/tickets/CYC-653/documents/doc-x",
          body: undefined,
        },
      ]);
    } finally {
      await server.close();
    }
  });

  test("listDocumentTickets forwards GET and retries once on 401 after token renewal", async () => {
    let token = "stale-token";
    let renewed = 0;
    const server = await fakeLoop(() => ({ result: {} }), {
      rest: (_req, auth) => {
        if (auth !== "Bearer fresh-token") {
          return { status: 401, body: { error: "unauthorized" } };
        }
        return { status: 200, body: { tickets: [sampleLink] } };
      },
    });
    const gw: LoopGateway = {
      status: () => ({ open: true, state: "signed-in" }),
      client: () => ({ issuer: server.url }),
      tokenFor: async () => token,
      renewNow: async () => {
        renewed++;
        token = "fresh-token";
      },
    };
    try {
      expect(await listDocumentTickets({ gateway: gw }, "infra.CYC", "doc-1")).toEqual({
        kind: "ok",
        tickets: [sampleLink],
      });
      expect(renewed).toBe(1);
      expect(server.restAsked).toEqual([
        { method: "GET", path: "/v1/projects/infra.CYC/documents/doc-1/tickets", body: undefined },
        { method: "GET", path: "/v1/projects/infra.CYC/documents/doc-1/tickets", body: undefined },
      ]);
    } finally {
      await server.close();
    }
  });

  test("createTicketDocument forwards atomic create-and-attach under tickets/<key>/ and passes failures through verbatim", async () => {
    const server = await fakeLoop(() => ({ result: {} }), {
      rest: (req) => {
        if (
          req.method === "POST" &&
          req.path === "/v1/projects/infra.CYC/tickets/CYC-653/documents"
        ) {
          const body = req.body as { path?: string };
          if (body.path === "tickets/CYC-653/dup.md") {
            return { status: 409, body: { error: "document_exists" } };
          }
          if (body.path === "tickets/CYC-653/forbidden.md") {
            return { status: 403, body: { error: "forbidden", message: "not a project member" } };
          }
          if (body.path === "tickets/CYC-653/bad-resp.md") {
            return { status: 201, body: { document: sampleDoc } };
          }
          return {
            status: 201,
            body: {
              document: { ...sampleDoc, path: body.path ?? sampleDoc.path },
              version: sampleVersion,
              link: sampleLink,
            },
          };
        }
        return { status: 404, body: { error: "not_found" } };
      },
    });
    try {
      expect(
        await createTicketDocument({ gateway: server.gateway }, "infra.CYC", "CYC-653", {
          path: "spec.md",
          content: "# Spec\n",
          contentType: "text/markdown; charset=utf-8",
        }),
      ).toEqual({
        kind: "ok",
        document: sampleDoc,
        version: sampleVersion,
        link: sampleLink,
      });
      expect(
        await createTicketDocument({ gateway: server.gateway }, "infra.CYC", "CYC-653", {
          path: "tickets/CYC-653/already-prefixed.md",
          content: "ok",
        }),
      ).toEqual({
        kind: "ok",
        document: { ...sampleDoc, path: "tickets/CYC-653/already-prefixed.md" },
        version: sampleVersion,
        link: sampleLink,
      });
      expect(
        await createTicketDocument({ gateway: server.gateway }, "infra.CYC", "CYC-653", {
          path: "dup.md",
          content: "dup",
        }),
      ).toEqual({ kind: "failed", reason: "document_exists" });
      expect(
        await createTicketDocument({ gateway: server.gateway }, "infra.CYC", "CYC-653", {
          path: "forbidden.md",
          content: "x",
        }),
      ).toEqual({ kind: "failed", reason: "forbidden", message: "not a project member" });
      expect(
        await createTicketDocument({ gateway: server.gateway }, "infra.CYC", "CYC-653", {
          path: "bad-resp.md",
          content: "x",
        }),
      ).toEqual({ kind: "failed", reason: "invalid_response" });
      expect(server.restAsked).toEqual([
        {
          method: "POST",
          path: "/v1/projects/infra.CYC/tickets/CYC-653/documents",
          body: {
            path: "tickets/CYC-653/spec.md",
            content: "# Spec\n",
            contentType: "text/markdown; charset=utf-8",
            via: "desktop",
          },
        },
        {
          method: "POST",
          path: "/v1/projects/infra.CYC/tickets/CYC-653/documents",
          body: {
            path: "tickets/CYC-653/already-prefixed.md",
            content: "ok",
            via: "desktop",
          },
        },
        {
          method: "POST",
          path: "/v1/projects/infra.CYC/tickets/CYC-653/documents",
          body: {
            path: "tickets/CYC-653/dup.md",
            content: "dup",
            via: "desktop",
          },
        },
        {
          method: "POST",
          path: "/v1/projects/infra.CYC/tickets/CYC-653/documents",
          body: {
            path: "tickets/CYC-653/forbidden.md",
            content: "x",
            via: "desktop",
          },
        },
        {
          method: "POST",
          path: "/v1/projects/infra.CYC/tickets/CYC-653/documents",
          body: {
            path: "tickets/CYC-653/bad-resp.md",
            content: "x",
            via: "desktop",
          },
        },
      ]);
    } finally {
      await server.close();
    }
  });

  test("ticket document helpers reject invalid inputs without contacting the gateway", async () => {
    const server = await fakeLoop(() => ({ result: {} }), {
      rest: () => ({ status: 200, body: {} }),
    });
    const loop = { gateway: server.gateway };
    try {
      expect(await listTicketDocuments(loop, "../bad", "CYC-1")).toEqual({
        kind: "failed",
        reason: "invalid_request",
      });
      expect(await listTicketDocuments(loop, "CYC", "OTHER-1")).toEqual({
        kind: "failed",
        reason: "invalid_request",
      });
      expect(await attachTicketDocument(loop, "CYC", "CYC-1", "   ")).toEqual({
        kind: "failed",
        reason: "invalid_request",
      });
      expect(await detachTicketDocument(loop, "CYC", "CYC-1", "")).toEqual({
        kind: "failed",
        reason: "invalid_request",
      });
      expect(await listDocumentTickets(loop, "../bad", "doc-1")).toEqual({
        kind: "failed",
        reason: "invalid_request",
      });
      expect(await listDocumentTickets(loop, "CYC", "")).toEqual({
        kind: "failed",
        reason: "invalid_request",
      });
      for (const badPath of [
        "",
        "   ",
        "/abs.md",
        "dir/",
        "../escape.md",
        "a//b.md",
        "a\\b.md",
        "tickets/CYC-1",
      ]) {
        expect(
          await createTicketDocument(loop, "CYC", "CYC-1", { path: badPath, content: "x" }),
        ).toEqual({ kind: "failed", reason: "invalid_request" });
      }
      expect(await createTicketDocument(loop, "CYC", "CYC-1", null)).toEqual({
        kind: "failed",
        reason: "invalid_request",
      });
    } finally {
      await server.close();
    }
    expect(server.restAsked).toEqual([]);
  });
});

describe("CYC-656 ticket body steps round-trip and saveTicketSteps", () => {
  const step1 = {
    id: "step-1",
    title: "建校验接口",
    goal: "在 Loop 里增加 loop/graph/validate",
    dependsOn: [],
    verify: ["bun test ./cloud/loop/test/graph-validate.test.ts"],
  };
  const step2 = {
    id: "step-2",
    title: "桌面端读写",
    goal: "在桌面端实现正文读写和埋点",
    dependsOn: ["step-1"],
    filesHint: ["apps/desktop/src/main/loop.ts"],
    verify: ["bun test ./apps/desktop/test/loop.test.ts"],
  };
  const sampleSteps = [step1, step2];

  test("extractBodySteps and writeBodySteps round-trip steps while preserving every other byte", () => {
    const before =
      "## 背景与证据\n\n第一行  \n第二行\n\n```markdown\n## 执行图\n\n这不是真的章节\n```\n\n## 验收标准\n\n1. 通过。验证：`bun test ./a.test.ts`\n";
    expect(extractBodySteps(before)).toEqual({ found: false, steps: [] });

    const appended = writeBodySteps(before, sampleSteps);
    expect(appended.startsWith(before)).toBe(true);
    expect(extractBodySteps(appended)).toEqual({
      found: true,
      ok: true,
      steps: sampleSteps,
    });

    const updatedSteps = [
      step1,
      { ...step2, title: "桌面端读写与保存", role: "research" as const },
    ];
    const replaced = writeBodySteps(appended, updatedSteps);
    expect(replaced.startsWith(before)).toBe(true);
    expect(extractBodySteps(replaced)).toEqual({
      found: true,
      ok: true,
      steps: updatedSteps,
    });

    const cleared = writeBodySteps(replaced, []);
    expect(cleared).toBe(before);
    expect(extractBodySteps(cleared)).toEqual({ found: false, steps: [] });
    expect(writeBodySteps(before, [])).toBe(before);
  });

  test("writeBodySteps replaces or removes a middle 「## 执行图」 section without touching surrounding bytes (including CRLF)", () => {
    const head = "## 范围\r\n\r\n保留前面内容。\r\n\r\n";
    const tail = "## 验收标准\r\n\r\n1. 保留后面内容。\r\n";
    const original = `${head}## 执行图\r\n\r\n\`\`\`json\r\n[{"id":"old","title":"Old","goal":"Old goal","verify":["bun test ./a.test.ts"]}]\r\n\`\`\`\r\n\r\n${tail}`;
    expect(extractBodySteps(original)).toEqual({
      found: true,
      ok: true,
      steps: [
        {
          id: "old",
          title: "Old",
          goal: "Old goal",
          dependsOn: [],
          verify: ["bun test ./a.test.ts"],
        },
      ],
    });

    const replaced = writeBodySteps(original, sampleSteps);
    expect(replaced.startsWith(head)).toBe(true);
    expect(replaced.endsWith(tail)).toBe(true);
    expect(extractBodySteps(replaced)).toEqual({ found: true, ok: true, steps: sampleSteps });

    const removed = writeBodySteps(replaced, []);
    expect(removed).toBe(`${head}${tail}`);
  });

  test("extractBodySteps reports malformed json in an existing 「## 执行图」 section", () => {
    const broken = "## 范围\nx\n\n## 执行图\n\n```json\n{not json\n```\n";
    expect(extractBodySteps(broken)).toMatchObject({ found: true, ok: false, steps: [] });
  });

  test("saveTicketSteps validates via loop/graph/validate then writes via loop/tickets/update and round-trips", async () => {
    const baseBody = "## 范围\n\n原始正文，不能动。\n";
    const server = await fakeLoop((asked) => {
      if (asked.method === "loop/graph/validate") {
        return {
          result: {
            ok: true,
            nodes: sampleSteps.map((s) => ({
              filesHint: [],
              ...s,
            })),
          },
        };
      }
      if (asked.method === "loop/tickets/update") {
        return {
          result: { status: "ok", key: "CYC-656", updatedAt: "2026-12-10T02:00:00.000Z" },
        };
      }
      return { error: { code: -32601 } };
    });
    const events: [string, unknown][] = [];
    const track = ((ev: string, props: unknown) => {
      events.push([ev, props]);
    }) as Parameters<typeof actOnTicket>[5];
    try {
      const res = await saveTicketSteps(
        { gateway: server.gateway, actor: () => " 小明 " },
        "CYC",
        "CYC-656",
        {
          steps: sampleSteps,
          body: baseBody,
          expectedUpdatedAt: "2026-12-10T01:00:00.000Z",
          column: "Todo",
          stateType: "unstarted",
        },
        track,
      );
      expect(res.kind).toBe("ok");
      if (res.kind !== "ok") return;
      expect(res.identifier).toBe("CYC-656");
      expect(res.updatedAt).toBe("2026-12-10T02:00:00.000Z");
      expect(res.body.startsWith(baseBody)).toBe(true);
      expect(extractBodySteps(res.body)).toEqual({
        found: true,
        ok: true,
        steps: sampleSteps,
      });
    } finally {
      await server.close();
    }

    expect(server.asked.map((a) => a.method)).toEqual([
      "loop/graph/validate",
      "loop/tickets/update",
    ]);
    expect(server.asked[0]?.params).toEqual({
      project: "CYC",
      nodes: sampleSteps,
    });
    expect(server.asked[1]?.params).toMatchObject({
      project: "CYC",
      key: "CYC-656",
      expectedUpdatedAt: "2026-12-10T01:00:00.000Z",
      actor: "小明",
      actorKind: "desktop",
    });
    expect(events).toEqual([["loop_steps_saved", { result: "ok", cleared: false }]]);
  });

  test("saveTicketSteps returns validation reasons without calling loop/tickets/update when invalid", async () => {
    const server = await fakeLoop((asked) => {
      if (asked.method === "loop/graph/validate") {
        return {
          result: {
            ok: false,
            reasons: ["The Task Graph contains a dependency cycle involving: a, b."],
          },
        };
      }
      return { result: { status: "ok", key: "CYC-656" } };
    });
    const events: [string, unknown][] = [];
    const track = ((ev: string, props: unknown) => {
      events.push([ev, props]);
    }) as Parameters<typeof actOnTicket>[5];
    try {
      const res = await saveTicketSteps(
        { gateway: server.gateway },
        "CYC",
        "CYC-656",
        {
          steps: sampleSteps,
          body: "## 范围\nx\n",
          expectedUpdatedAt: null,
          column: "Backlog",
          stateType: "backlog",
        },
        track,
      );
      expect(res).toEqual({
        kind: "failed",
        reason: "invalid_graph",
        reasons: ["The Task Graph contains a dependency cycle involving: a, b."],
      });
    } finally {
      await server.close();
    }
    expect(server.asked.map((a) => a.method)).toEqual(["loop/graph/validate"]);
    expect(events).toEqual([["loop_steps_saved", { result: "invalid_graph", cleared: false }]]);
  });

  test("saveTicketSteps removes 「## 执行图」 when steps is empty without calling validate", async () => {
    const baseBody = "## 范围\n保留\n";
    const withGraph = writeBodySteps(baseBody, sampleSteps);
    const server = await fakeLoop((asked) =>
      asked.method === "loop/tickets/update"
        ? { result: { status: "ok", key: "CYC-656", updatedAt: "2026-12-10T03:00:00.000Z" } }
        : { error: { code: -32601 } },
    );
    const events: [string, unknown][] = [];
    const track = ((ev: string, props: unknown) => {
      events.push([ev, props]);
    }) as Parameters<typeof actOnTicket>[5];
    try {
      const res = await saveTicketSteps(
        { gateway: server.gateway },
        "CYC",
        "CYC-656",
        {
          steps: [],
          body: withGraph,
          expectedUpdatedAt: "2026-12-10T02:00:00.000Z",
          column: "Backlog",
        },
        track,
      );
      expect(res).toEqual({
        kind: "ok",
        identifier: "CYC-656",
        body: baseBody,
        updatedAt: "2026-12-10T03:00:00.000Z",
      });
    } finally {
      await server.close();
    }
    expect(server.asked.map((a) => a.method)).toEqual(["loop/tickets/update"]);
    expect((server.asked[0]?.params as { body?: string } | undefined)?.body).toBe(baseBody);
    expect(events).toEqual([["loop_steps_saved", { result: "ok", cleared: true }]]);
  });

  test("saveTicketSteps refuses running or finished tickets without contacting Loop", async () => {
    const server = await fakeLoop(() => ({ result: { status: "ok", key: "CYC-656" } }));
    const events: [string, unknown][] = [];
    const track = ((ev: string, props: unknown) => {
      events.push([ev, props]);
    }) as Parameters<typeof actOnTicket>[5];
    try {
      expect(
        await saveTicketSteps(
          { gateway: server.gateway },
          "CYC",
          "CYC-656",
          {
            steps: sampleSteps,
            body: "## 范围\nx\n",
            expectedUpdatedAt: null,
            column: "In Progress",
            stateType: "started",
          },
          track,
        ),
      ).toEqual({ kind: "failed", reason: "not_allowed" });

      expect(
        await saveTicketSteps(
          { gateway: server.gateway },
          "CYC",
          "CYC-656",
          {
            steps: sampleSteps,
            body: "## 范围\nx\n",
            expectedUpdatedAt: null,
            column: "Done",
            stateType: "completed",
          },
          track,
        ),
      ).toEqual({ kind: "failed", reason: "not_allowed" });

      expect(
        await saveTicketSteps(
          { gateway: server.gateway },
          "CYC",
          "CYC-656",
          {
            steps: sampleSteps,
            body: "## 范围\nx\n",
            expectedUpdatedAt: null,
            column: "In Review",
          },
          track,
        ),
      ).toEqual({ kind: "failed", reason: "not_allowed" });
    } finally {
      await server.close();
    }
    expect(server.asked).toEqual([]);
    expect(events).toEqual([
      ["loop_steps_saved", { result: "not_allowed", cleared: false }],
      ["loop_steps_saved", { result: "not_allowed", cleared: false }],
      ["loop_steps_saved", { result: "not_allowed", cleared: false }],
    ]);
  });
});

describe("CYC-654 confirm-and-schedule main wiring", () => {
  test("answerBoard and answerTicket pass through readiness, criteriaCount, documents, pins, and docUpdatedAfterPin", async () => {
    const doc = {
      id: "doc-1",
      projectKey: "CYC",
      path: "tickets/CYC-654/spec.md",
      createdBy: "alice",
      createdAt: "2026-12-10T00:00:00Z",
      latestVersion: 2,
      linkedBy: "alice",
      linkedAt: "2026-12-10T00:00:00Z",
      pinnedVersion: 1,
      updatedAfterPin: true,
    };
    const pin = {
      projectKey: "CYC",
      ticketKey: "CYC-654",
      documentId: "doc-1",
      path: "tickets/CYC-654/spec.md",
      pinnedVersion: 1,
      latestVersion: 2,
      updatedAfterPin: true,
      pinnedBy: "alice",
      pinnedAt: "2026-12-10T01:00:00Z",
    };
    const server = await fakeLoop((asked) => {
      if (asked.method === "loop/board/get") {
        return {
          result: {
            project: "CYC",
            readAt: "2026-12-10T02:00:00Z",
            stale: false,
            columns: [
              {
                id: 1,
                name: "Backlog",
                stateType: "backlog",
                cards: [
                  {
                    key: "CYC-654",
                    title: "Schedule ticket",
                    type: "Feature",
                    priority: null,
                    pendingReason: null,
                    labels: [],
                    phase: null,
                    actions: ["approve"],
                    documents: [doc],
                    criteriaCount: 0,
                    readiness: { ok: false, missing: ["missing_priority", "missing_criteria"] },
                    docUpdatedAfterPin: true,
                  },
                ],
              },
            ],
          },
        };
      }
      return {
        result: {
          identifier: "CYC-654",
          title: "Schedule ticket",
          column: "Backlog",
          body: "body",
          priority: null,
          actions: ["approve"],
          chat: "new",
          acceptance: [],
          links: [],
          documents: [doc],
          documentPins: [pin],
          docUpdatedAfterPin: true,
          readiness: { ok: false, missing: ["missing_priority", "missing_criteria"] },
        },
      };
    });
    try {
      const board = await answerBoard({ gateway: server.gateway }, "CYC", () => {});
      expect(board.kind).toBe("ok");
      if (board.kind === "ok") {
        const card = board.columns[0]?.tickets[0];
        expect(card?.criteriaCount).toBe(0);
        expect(card?.readiness).toEqual({
          ok: false,
          missing: ["missing_priority", "missing_criteria"],
        });
        expect(card?.documents).toEqual([doc]);
        expect(card?.docUpdatedAfterPin).toBe(true);
      }
      const detail = await answerTicket({ gateway: server.gateway }, "CYC", "CYC-654", () => {});
      expect(detail.kind).toBe("ok");
      if (detail.kind === "ok") {
        expect(detail.ticket.documents).toEqual([doc]);
        expect(detail.ticket.documentPins).toEqual([pin]);
        expect(detail.ticket.docUpdatedAfterPin).toBe(true);
        expect(detail.ticket.readiness).toEqual({
          ok: false,
          missing: ["missing_priority", "missing_criteria"],
        });
      }
    } finally {
      await server.close();
    }
  });

  test("actOnTicket maps schedule failure enums, preserves message/missing, and tracks enum-only analytics", async () => {
    const responses = [
      {
        results: [
          {
            key: "CYC-654",
            status: "failed",
            reason: "missing_priority",
            missing: ["missing_priority", "missing_criteria"],
            message: "缺少优先级和验收标准",
          },
        ],
      },
      {
        results: [
          {
            key: "CYC-654",
            status: "failed",
            reason: "missing_criteria",
            missing: ["missing_criteria"],
            message: "缺少验收标准",
          },
        ],
      },
      {
        results: [
          {
            key: "CYC-654",
            status: "failed",
            reason: "pin_failed",
            message: "gateway 503",
          },
        ],
      },
    ];
    let idx = 0;
    const server = await fakeLoop(() => ({ result: responses[idx++] ?? { results: [] } }));
    const events: [string, unknown][] = [];
    const track = ((ev: string, props: unknown) => {
      events.push([ev, props]);
    }) as Parameters<typeof actOnTicket>[5];
    try {
      expect(
        await actOnTicket(
          { gateway: server.gateway },
          "CYC",
          "CYC-654",
          "approve",
          true,
          track,
          undefined,
          "drawer",
        ),
      ).toEqual({
        kind: "failed",
        reason: "missing_priority",
        missing: ["missing_priority", "missing_criteria"],
        message: "缺少优先级和验收标准",
      });

      expect(
        await actOnTicket(
          { gateway: server.gateway },
          "CYC",
          "CYC-654",
          "approve",
          true,
          track,
          undefined,
          "card",
        ),
      ).toEqual({
        kind: "failed",
        reason: "missing_criteria",
        missing: ["missing_criteria"],
        message: "缺少验收标准",
      });

      expect(
        await actOnTicket(
          { gateway: server.gateway },
          "CYC",
          "CYC-654",
          "approve",
          true,
          track,
          undefined,
          "drawer",
        ),
      ).toEqual({
        kind: "failed",
        reason: "pin_failed",
        message: "gateway 503",
      });
    } finally {
      await server.close();
    }
    expect(events).toEqual([
      ["loop_ticket_acted", { action: "approve", surface: "drawer", result: "missing_priority" }],
      ["loop_ticket_acted", { action: "approve", surface: "card", result: "missing_criteria" }],
      ["loop_ticket_acted", { action: "approve", surface: "drawer", result: "pin_failed" }],
    ]);
  });
});

describe("withOriginChatPrompts (CYC-651 tree-created project/ticket chats)", () => {
  test("prepends opening prompt and records store entry for project_chat and ticket_chat blanks, without clobbering existing default entries", async () => {
    const projectChatStore = memoryProjectChatStore();
    const ticketChatStore = memoryTicketChatStore();
    const prompts: { loc: string; sid: string; content: unknown }[] = [];
    let seq = 0;

    class FakeManager {
      #tag = "bound";
      async createSession(_loc: string, _p: unknown): Promise<string> {
        seq += 1;
        return `sess-${seq}`;
      }
      async prompt(loc: string, sid: string, content: unknown): Promise<void> {
        prompts.push({ loc, sid, content });
      }
      readTag(): string {
        return this.#tag;
      }
    }

    const wrapped = withOriginChatPrompts(new FakeManager(), {
      projectChatStore,
      ticketChatStore,
    });
    expect(wrapped.readTag()).toBe("bound");

    // 1. project_chat created from tree '+'
    const pcId = await wrapped.createSession("local", {
      cwd: "/work/cycle",
      agent: "claude",
      origin: { kind: "project_chat", project: "CYC" },
    });
    expect(pcId).toBe("sess-1");
    expect(await projectChatStore.get("CYC")).toEqual({
      locationId: "local",
      sessionId: "sess-1",
      agent: "claude",
      prompted: false,
    });

    await wrapped.prompt("local", "sess-1", [{ type: "text", text: "Hello project" }]);
    expect(prompts[0]).toEqual({
      loc: "local",
      sid: "sess-1",
      content: [
        { type: "text", text: projectChatOpeningPrompt("CYC") },
        { type: "text", text: "Hello project" },
      ],
    });
    expect(await projectChatStore.get("CYC")).toEqual({
      locationId: "local",
      sessionId: "sess-1",
      agent: "claude",
      prompted: true,
    });

    // Follow-up turn on the same session must not resend the opening prompt.
    await wrapped.prompt("local", "sess-1", [{ type: "text", text: "Second turn" }]);
    expect(prompts[1]).toEqual({
      loc: "local",
      sid: "sess-1",
      content: [{ type: "text", text: "Second turn" }],
    });

    // 2. ticket_chat created from tree '+' when no default exists yet
    const tc1 = await wrapped.createSession("local", {
      cwd: "/work/cycle",
      agent: "codex",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-101" },
    });
    expect(tc1).toBe("sess-2");
    await wrapped.prompt("local", "sess-2", [{ type: "text", text: "Refine AC" }]);
    expect(prompts[2]).toEqual({
      loc: "local",
      sid: "sess-2",
      content: [
        { type: "text", text: ticketChatOpeningPrompt("CYC", "CYC-101") },
        { type: "text", text: "Refine AC" },
      ],
    });
    expect(await ticketChatStore.get("CYC/CYC-101")).toEqual({
      locationId: "local",
      sessionId: "sess-2",
      agent: "codex",
      prompted: true,
    });

    // 3. Second ticket_chat under the same ticket still gets opening prompt, but preserves the default store entry.
    const tc2 = await wrapped.createSession("local", {
      cwd: "/work/cycle",
      agent: "claude",
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-101" },
    });
    expect(tc2).toBe("sess-3");
    await wrapped.prompt("local", "sess-3", [{ type: "text", text: "Another angle" }]);
    expect(prompts[3]).toEqual({
      loc: "local",
      sid: "sess-3",
      content: [
        { type: "text", text: ticketChatOpeningPrompt("CYC", "CYC-101") },
        { type: "text", text: "Another angle" },
      ],
    });
    expect(await ticketChatStore.get("CYC/CYC-101")).toEqual({
      locationId: "local",
      sessionId: "sess-2",
      agent: "codex",
      prompted: true,
    });

    // 4. Plain session (no origin) passes through unchanged.
    const plain = await wrapped.createSession("local", { cwd: "/work/cycle", agent: "claude" });
    expect(plain).toBe("sess-4");
    await wrapped.prompt("local", "sess-4", [{ type: "text", text: "Plain hello" }]);
    expect(prompts[4]).toEqual({
      loc: "local",
      sid: "sess-4",
      content: [{ type: "text", text: "Plain hello" }],
    });
  });

  test("restores pending opening prompt when first prompt fails so retry still sends it", async () => {
    const projectChatStore = memoryProjectChatStore();
    const ticketChatStore = memoryTicketChatStore();
    let failOnce = true;
    const sent: unknown[] = [];

    const wrapped = withOriginChatPrompts(
      {
        createSession: async (_loc: string, _p: unknown) => "sess-retry",
        prompt: async (_loc: string, _sid: string, content: unknown) => {
          if (failOnce) {
            failOnce = false;
            throw new Error("boom");
          }
          sent.push(content);
        },
      },
      { projectChatStore, ticketChatStore },
    );

    await wrapped.createSession("local", {
      cwd: "/work/cycle",
      agent: "claude",
      origin: { kind: "project_chat", project: "CYC" },
    });
    await expect(
      wrapped.prompt("local", "sess-retry", [{ type: "text", text: "First try" }]),
    ).rejects.toThrow("boom");
    expect((await projectChatStore.get("CYC"))?.prompted).toBe(false);

    await wrapped.prompt("local", "sess-retry", [{ type: "text", text: "Retry" }]);
    expect(sent).toEqual([
      [
        { type: "text", text: projectChatOpeningPrompt("CYC") },
        { type: "text", text: "Retry" },
      ],
    ]);
    expect((await projectChatStore.get("CYC"))?.prompted).toBe(true);
  });
});

describe("session-to-ticket association and request flow (CYC-652)", () => {
  const plainSession = (id: string, extra: Partial<SessionSummary> = {}): SessionSummary => ({
    locationId: "local",
    sessionId: id,
    cwd: "/work/cycle",
    title: `Chat ${id}`,
    archived: false,
    agent: "claude",
    state: "idle",
    lastSeq: 4,
    updatedAt: "2026-12-10T06:00:00.000Z",
    ...extra,
  });

  const backlogColumn = (...keys: string[]) => [
    {
      id: 1,
      name: "Backlog",
      stateType: "backlog",
      more: false,
      tickets: keys.map((identifier) => ({
        identifier,
        title: `Ticket ${identifier}`,
        column: "Backlog",
        type: "Feature",
        priority: null,
        labels: [],
      })),
    },
  ];
  const treeListOptions = { now: new Date("2026-12-10T06:00:00.000Z"), showAll: true };

  test("turnSessionIntoTicket sends a draft-first confirmation prompt in the existing session without auto-creating any ticket or link", async () => {
    const server = await fakeLoop(() => ({ result: { status: "ok", key: "CYC-999" } }));
    const links = memorySessionTicketLinkStore();
    const session = plainSession("sess-1", { agent: "fake" });
    const script = fakeBridge({ connected: true });
    script.bridge.sessions = async () => [session];
    const store = new AppStore(script.bridge);

    try {
      await store.start();
      const res = await store.turnSessionIntoTicket(session);

      expect(res).toEqual({ ok: true });
      expect(script.named("newSession")).toEqual([]);
      const prompts = script.named("prompt");
      expect(prompts).toHaveLength(1);
      const [, loc, sid, blocks] = prompts[0] as [
        string,
        string,
        string,
        { type: string; text?: string }[],
      ];
      expect(loc).toBe("local");
      expect(sid).toBe("sess-1");
      const sent = blocks.map((b) => b.text ?? "").join("\n");
      expect(sent).toBe(TURN_INTO_TICKET_PROMPT);
      expect(sent).toMatch(/draft/i);
      expect(sent).toMatch(/title/i);
      expect(sent).toMatch(/acceptance criteria/i);
      expect(sent).toMatch(/do not create the ticket yet/i);
      expect(sent).toMatch(/wait for my explicit confirmation/i);
      expect(sent).toMatch(/Backlog/);
      expect(sent).toMatch(/create_ticket/);

      // No server-side ticket creation occurred before human confirmation.
      expect(server.asked).toHaveLength(0);
      expect(await links.list()).toEqual([]);

      // Before confirmation, the session remains in "other", not under any ticket in the catalog.
      const tree = buildSessionTree({
        projectKey: "CYC",
        sessions: applySessionTicketLinks([session], await links.list()),
        columns: backlogColumn("CYC-701"),
        listOptions: treeListOptions,
      });
      expect(tree.other.list.order.map((s) => s.sessionId)).toEqual(["sess-1"]);
      expect(tree.ticketGroups).toEqual([]);
    } finally {
      store.stop();
      await server.close();
    }
  });

  test("turnSessionIntoTicket surfaces explicit failures and leaves session history untouched", async () => {
    const session = plainSession("sess-1", { agent: "fake" });

    // Location offline
    {
      const script = fakeBridge({ connected: false });
      const store = new AppStore(script.bridge);
      await store.start();
      try {
        expect(await store.turnSessionIntoTicket(session)).toEqual({
          ok: false,
          reason: "location_offline",
        });
        expect(store.getState().error).toEqual({
          key: "session.turnIntoTicketOffline",
          params: { location: "Local" },
        });
        expect(script.named("prompt")).toEqual([]);
      } finally {
        store.stop();
      }
    }

    // Connected location preconditions
    {
      const script = fakeBridge({ connected: true });
      const store = new AppStore(script.bridge);
      await store.start();
      try {
        // Archived session
        expect(
          await store.turnSessionIntoTicket(plainSession("sess-1", { archived: true })),
        ).toEqual({ ok: false, reason: "archived" });
        expect(store.getState().error).toEqual({ key: "session.turnIntoTicketArchived" });

        // Missing or unavailable agent
        expect(await store.turnSessionIntoTicket(plainSession("sess-1", { agent: "" }))).toEqual({
          ok: false,
          reason: "no_agent",
        });
        expect(
          await store.turnSessionIntoTicket(plainSession("sess-1", { agent: "missing" })),
        ).toEqual({ ok: false, reason: "no_agent" });

        // Loop session
        expect(
          await store.turnSessionIntoTicket(
            plainSession("sess-loop", {
              agent: "fake",
              origin: { kind: "loop", project: "CYC", run: "CYC-1" },
            }),
          ),
        ).toEqual({ ok: false, reason: "loop_session" });

        // Account offline
        script.emit({
          type: "account",
          account: { ...SIGNED_IN, state: "offline" },
        });
        expect(await store.turnSessionIntoTicket(session)).toEqual({
          ok: false,
          reason: "account_offline",
        });

        // Not signed in
        script.emit({
          type: "account",
          account: { state: "signed-out", open: false, signingIn: false },
        });
        expect(await store.turnSessionIntoTicket(session)).toEqual({
          ok: false,
          reason: "not_signed_in",
        });

        // Ticket tool unavailable (gateway offline)
        script.emit({
          type: "account",
          account: {
            ...SIGNED_IN,
            gateway: { state: "offline", syncedLocations: 0, totalLocations: 1 },
          },
        });
        expect(await store.turnSessionIntoTicket(session)).toEqual({
          ok: false,
          reason: "ticket_tool_unavailable",
        });

        // None of the precondition failures touched session history.
        expect(script.named("prompt")).toEqual([]);

        // Prompt failure surfaces as send_failed
        script.emit({ type: "account", account: SIGNED_IN });
        script.bridge.prompt = async () => {
          throw new Error("daemon disconnected");
        };
        expect(await store.turnSessionIntoTicket(session)).toEqual({
          ok: false,
          reason: "send_failed",
        });
        expect(store.getState().error).toEqual({
          key: "session.turnIntoTicketFailed",
          params: { reason: "daemon disconnected" },
        });
      } finally {
        store.stop();
      }
    }
  });

  test("recording a created ticket links the existing session into the CYC-651 catalog and lets ticket chat resume it", async () => {
    const links = memorySessionTicketLinkStore();
    const ticketChatStore = memoryTicketChatStore();
    const session = plainSession("sess-chat-1");

    // Updated events do not create links.
    const ignored = await recordTicketCreatedFromSession(
      { links, ticketChatStore, sessionOf: () => session },
      "local",
      {
        sessionId: "sess-chat-1",
        kind: "updated",
        project: "CYC",
        key: "CYC-701",
        title: "Edited",
        changedFields: ["title"],
      },
    );
    expect(ignored).toBeUndefined();
    expect(await links.list()).toEqual([]);

    // Confirmed create_ticket reports ticketChanged (kind: "created") -> link is created.
    const linked = await recordTicketCreatedFromSession(
      { links, ticketChatStore, sessionOf: () => session },
      "local",
      {
        sessionId: "sess-chat-1",
        kind: "created",
        project: "CYC",
        key: "CYC-701",
        title: "Turn session into ticket",
        changedFields: ["title", "type", "body"],
        type: "Feature",
      },
    );
    expect(linked?.project).toBe("CYC");
    expect(linked?.ticket).toBe("CYC-701");
    expect(linked?.sessionId).toBe("sess-chat-1");
    expect(await links.forTicket("CYC", "CYC-701")).toHaveLength(1);
    expect(await ticketChatStore.get("CYC/CYC-701")).toEqual({
      locationId: "local",
      sessionId: "sess-chat-1",
      agent: "claude",
      prompted: true,
    });

    // Enriched sessions place the session under CYC-701 in Backlog in CYC-651's catalog.
    const enriched = applySessionTicketLinks([session], await links.list());
    expect(enriched[0]?.origin).toEqual({ kind: "ticket_chat", project: "CYC", ticket: "CYC-701" });
    const tree = buildSessionTree({
      projectKey: "CYC",
      sessions: enriched,
      columns: backlogColumn("CYC-701"),
      listOptions: treeListOptions,
    });
    expect(tree.other.list.order).toEqual([]);
    expect(tree.ticketGroups).toHaveLength(1);
    expect(tree.ticketGroups[0]?.kind).toBe("backlog");
    expect(tree.ticketGroups[0]?.tickets[0]?.identifier).toBe("CYC-701");
    expect(tree.ticketGroups[0]?.tickets[0]?.sessions.map((s) => s.sessionId)).toEqual([
      "sess-chat-1",
    ]);

    // Ticket chat can resume the linked session without re-sending the opening prompt.
    const server = await fakeLoop((asked) => {
      if (asked.method === "loop/ticket/get") {
        return {
          result: {
            identifier: "CYC-701",
            title: "Turn session into ticket",
            column: "Backlog",
            body: "",
            priority: null,
            actions: ["to_todo"],
            chat: "new",
            acceptance: [],
            links: [],
          },
        };
      }
      return { result: {} };
    });
    const prompts: unknown[] = [];
    try {
      const ticketRes = await answerTicket(
        { gateway: server.gateway, actor: () => "" },
        "CYC",
        "CYC-701",
        () => {},
        { locationId: "local", store: ticketChatStore, sessions: async () => enriched },
      );
      expect(ticketRes.kind).toBe("ok");
      if (ticketRes.kind === "ok") {
        expect(ticketRes.ticket.chatSession).toEqual({
          locationId: "local",
          sessionId: "sess-chat-1",
        });
      }

      const resumed = await startTicketChat(
        { gateway: server.gateway, actor: () => "" },
        {
          locationId: "local",
          cwd: "/work/cycle",
          agentDefaults: async () => ({ model: "sonnet" }),
          sessions: async () => enriched,
          createSession: async () => {
            throw new Error("must not create a new session");
          },
          prompt: async (...args) => {
            prompts.push(args);
          },
          store: ticketChatStore,
        },
        "CYC",
        "CYC-701",
        () => {},
      );
      expect(resumed).toEqual({
        kind: "resumed",
        locationId: "local",
        sessionId: "sess-chat-1",
      });
      expect(prompts).toEqual([]);
    } finally {
      await server.close();
    }
  });

  test("project_chat and ticket_chat keep their existing origin when creating tickets, and one plain session can create multiple tickets", async () => {
    const links = memorySessionTicketLinkStore();
    const ticketChatStore = memoryTicketChatStore();
    const projSession = plainSession("sess-proj", {
      origin: { kind: "project_chat", project: "CYC" },
    });
    const ticketSession = plainSession("sess-ticket-a", {
      origin: { kind: "ticket_chat", project: "CYC", ticket: "CYC-700" },
    });
    const userSession = plainSession("sess-multi");

    const fromProj = await recordTicketCreatedFromSession(
      { links, ticketChatStore, sessionOf: () => projSession },
      "local",
      {
        sessionId: "sess-proj",
        kind: "created",
        project: "CYC",
        key: "CYC-800",
        title: "From project chat",
        changedFields: ["title", "type"],
        type: "Feature",
      },
    );
    expect(fromProj).toBeUndefined();
    expect(await ticketChatStore.get("CYC/CYC-800")).toBeUndefined();

    // A ticket_chat session for ticket A creating ticket B must not become B's resume target.
    const fromTicketChat = await recordTicketCreatedFromSession(
      { links, ticketChatStore, sessionOf: () => ticketSession },
      "local",
      {
        sessionId: "sess-ticket-a",
        kind: "created",
        project: "CYC",
        key: "CYC-803",
        title: "From ticket chat A",
        changedFields: ["title", "type"],
        type: "Feature",
      },
    );
    expect(fromTicketChat).toBeUndefined();
    expect(await links.forTicket("CYC", "CYC-803")).toEqual([]);
    expect(await ticketChatStore.get("CYC/CYC-803")).toBeUndefined();

    // Plain session turns into two tickets without deduplication across distinct tickets,
    // even when sessionOf returns the session after applySessionTicketLinks enriched it.
    let currentUserSession = userSession;
    await recordTicketCreatedFromSession(
      { links, ticketChatStore, sessionOf: () => currentUserSession },
      "local",
      {
        sessionId: "sess-multi",
        kind: "created",
        project: "CYC",
        key: "CYC-801",
        title: "First",
        changedFields: ["title", "type"],
        type: "Feature",
      },
    );
    [currentUserSession] = applySessionTicketLinks([userSession], await links.list()) as [
      SessionSummary,
    ];
    expect(currentUserSession.origin).toEqual({
      kind: "ticket_chat",
      project: "CYC",
      ticket: "CYC-801",
    });

    await recordTicketCreatedFromSession(
      { links, ticketChatStore, sessionOf: () => currentUserSession },
      "local",
      {
        sessionId: "sess-multi",
        kind: "created",
        project: "CYC",
        key: "CYC-802",
        title: "Second",
        changedFields: ["title", "type"],
        type: "Bug",
      },
    );

    const sessionLinks = await links.forSession("local", "sess-multi");
    expect(sessionLinks.map((l) => l.ticket)).toEqual(["CYC-801", "CYC-802"]);
    expect((await ticketChatStore.get("CYC/CYC-801"))?.sessionId).toBe("sess-multi");
    expect((await ticketChatStore.get("CYC/CYC-802"))?.sessionId).toBe("sess-multi");

    // Enriched sessions keep project_chat in projectChats and link plain session to its latest ticket.
    const enriched = applySessionTicketLinks([projSession, userSession], await links.list());
    expect(enriched[0]?.origin).toEqual({ kind: "project_chat", project: "CYC" });
    expect(enriched[1]?.origin).toEqual({ kind: "ticket_chat", project: "CYC", ticket: "CYC-802" });
  });

  test("fileSessionTicketLinkStore isolates per user and serializes concurrent writes", async () => {
    const file = join(dir, "session-ticket-links.json");
    let currentUser = "alice@example.com";
    const store = fileSessionTicketLinkStore(file, () => currentUser);

    await Promise.all([
      store.link({ locationId: "local", sessionId: "s1", project: "CYC", ticket: "CYC-901" }),
      store.link({ locationId: "local", sessionId: "s1", project: "CYC", ticket: "CYC-902" }),
      store.link({ locationId: "local", sessionId: "s2", project: "CYC", ticket: "CYC-901" }),
    ]);

    expect((await store.forSession("local", "s1")).map((l) => l.ticket).sort()).toEqual([
      "CYC-901",
      "CYC-902",
    ]);
    expect((await store.forTicket("CYC", "CYC-901")).map((l) => l.sessionId).sort()).toEqual([
      "s1",
      "s2",
    ]);

    currentUser = "bob@example.com";
    expect(await store.list()).toEqual([]);
  });

  test("end-to-end: confirmed create_ticket on daemon links plain session in ConnectionManager and moves it under the ticket in CYC-651 catalog", async () => {
    const e2eDir = mkdtempSync(join(tmpdir(), "desktop-loop-e2e-"));
    const sock = join(e2eDir, "d.sock");
    const workspace = join(e2eDir, "ws");
    mkdirSync(workspace, { recursive: true });

    const fake = fakeAgent({}, { mcpHttp: true });
    let failCreate = false;
    const createdInputs: Array<Record<string, unknown>> = [];
    const daemon = await Daemon.start({
      dataDir: join(e2eDir, "data"),
      agents: [fake.definition],
      ticketsStore: {
        resolveProject: () => "infra.CYC",
        listTickets: async () => [],
        readTicket: async () => undefined,
        createTicket: async (input) => {
          if (failCreate) return { status: "failed", reason: "forbidden" } as const;
          createdInputs.push(input as Record<string, unknown>);
          return { status: "ok", key: `CYC-${776 + createdInputs.length}` } as const;
        },
        updateTicket: async () => ({ status: "failed", reason: "not_found" }) as const,
      },
    });
    const server = await listenUnix({
      path: sock,
      onConnection: ({ stream }) => void daemon.accept(stream),
    });
    const links = memorySessionTicketLinkStore();
    const ticketChatStore = memoryTicketChatStore();
    const events: AppEvent[] = [];
    const manager = new ConnectionManager({
      settings: fileSettings(join(e2eDir, "settings.json")),
      channelFor: () => () => connectUnix(sock),
      emit: (ev) => events.push(ev),
      enrichSessions: async (_loc, sessions) =>
        applySessionTicketLinks(sessions, await links.list()),
      onTicketChanged: async (locationId, change) => {
        await recordTicketCreatedFromSession(
          {
            links,
            ticketChatStore,
            sessionOf: (loc, sid) => manager.sessionOf(loc, sid),
          },
          locationId,
          change,
        );
      },
    });

    try {
      await manager.init();
      await manager.connect("local");
      const sessionId = await manager.createSession("local", { cwd: workspace });
      if (typeof sessionId !== "string") throw new Error("expected session id");
      await manager.prompt("local", sessionId, "Let's discuss turning this chat into a ticket");

      // Refresh sessions so ConnectionManager has the plain session cached.
      const before = await manager.sessions("local");
      expect(before.find((s) => s.sessionId === sessionId)?.origin).toBeUndefined();
      const treeBefore = buildSessionTree({
        projectKey: "infra.CYC",
        sessions: before,
        columns: backlogColumn("CYC-777"),
        listOptions: treeListOptions,
      });
      expect(treeBefore.other.list.order.map((s) => s.sessionId)).toContain(sessionId);
      expect(treeBefore.ticketGroups).toEqual([]);

      const srv = (
        (fake.log.news[0]?.mcpServers as Array<{
          type: "http";
          name: string;
          url: string;
          headers: { name: string; value: string }[];
        }>) ?? []
      ).find((x) => x.name === "cycle-tickets");
      expect(srv).toBeDefined();

      const callTool = async (name: string, args: Record<string, unknown>) => {
        const hdrs = Object.fromEntries((srv?.headers ?? []).map((h) => [h.name, h.value]));
        const res = await fetch(srv?.url as string, {
          method: "POST",
          headers: { ...hdrs, "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        return (await res.json()) as { result?: { isError?: boolean } };
      };

      // Epic creation is refused; no link created.
      const epicRes = await callTool("create_ticket", { title: "No epic", type: "Epic" });
      expect(epicRes.result?.isError).toBe(true);
      expect(await links.list()).toEqual([]);

      // Failed creation returns error; no link created.
      failCreate = true;
      const failRes = await callTool("create_ticket", { title: "Denied ticket" });
      expect(failRes.result?.isError).toBe(true);
      expect(await links.list()).toEqual([]);

      // Confirmed create_ticket succeeds in Backlog with Feature type (no Epic/auto/pending labels).
      failCreate = false;
      const okRes = await callTool("create_ticket", {
        title: "Confirmed ticket",
        body: "## AC\n- works",
      });
      expect(okRes.result?.isError).toBeUndefined();
      expect(createdInputs).toHaveLength(1);
      expect(createdInputs[0]?.type).toBe("Feature");

      // Wait for ConnectionManager to process TICKET_CHANGED and re-emit enriched sessions.
      const deadline = Date.now() + 3_000;
      let latestSessions: SessionSummary[] | undefined;
      while (Date.now() < deadline) {
        const sessionEvents = events.filter(
          (e): e is Extract<AppEvent, { type: "sessions" }> => e.type === "sessions",
        );
        const last = sessionEvents.at(-1);
        if (
          last?.sessions.some(
            (s) =>
              s.sessionId === sessionId &&
              s.origin?.kind === "ticket_chat" &&
              s.origin.project === "infra.CYC" &&
              s.origin.ticket === "CYC-777",
          )
        ) {
          latestSessions = last.sessions;
          break;
        }
        await Bun.sleep(10);
      }
      expect(latestSessions).toBeDefined();

      // The existing session now appears under CYC-777 in Backlog in CYC-651's catalog.
      const treeAfter = buildSessionTree({
        projectKey: "infra.CYC",
        sessions: latestSessions ?? [],
        columns: backlogColumn("CYC-777"),
        listOptions: treeListOptions,
      });
      expect(treeAfter.other.list.order.map((s) => s.sessionId)).not.toContain(sessionId);
      expect(treeAfter.ticketGroups).toHaveLength(1);
      expect(treeAfter.ticketGroups[0]?.kind).toBe("backlog");
      expect(treeAfter.ticketGroups[0]?.tickets[0]?.identifier).toBe("CYC-777");
      expect(treeAfter.ticketGroups[0]?.tickets[0]?.sessions.map((s) => s.sessionId)).toEqual([
        sessionId,
      ]);
      expect(await ticketChatStore.get("infra.CYC/CYC-777")).toMatchObject({
        locationId: "local",
        sessionId,
        prompted: true,
      });

      // Creating a second ticket from the same plain session still links and records ticketChatStore
      // even though ConnectionManager already enriched the live session list with CYC-777.
      const okRes2 = await callTool("create_ticket", {
        title: "Second confirmed ticket",
        body: "## AC\n- also works",
      });
      expect(okRes2.result?.isError).toBeUndefined();
      expect(createdInputs).toHaveLength(2);

      const deadline2 = Date.now() + 3_000;
      let latestSessions2: SessionSummary[] | undefined;
      while (Date.now() < deadline2) {
        const sessionEvents = events.filter(
          (e): e is Extract<AppEvent, { type: "sessions" }> => e.type === "sessions",
        );
        const last = sessionEvents.at(-1);
        if (
          last?.sessions.some(
            (s) =>
              s.sessionId === sessionId &&
              s.origin?.kind === "ticket_chat" &&
              s.origin.project === "infra.CYC" &&
              s.origin.ticket === "CYC-778",
          )
        ) {
          latestSessions2 = last.sessions;
          break;
        }
        await Bun.sleep(10);
      }
      expect(latestSessions2).toBeDefined();
      expect((await links.forSession("local", sessionId)).map((l) => l.ticket)).toEqual([
        "CYC-777",
        "CYC-778",
      ]);
      expect(await ticketChatStore.get("infra.CYC/CYC-777")).toMatchObject({
        locationId: "local",
        sessionId,
        prompted: true,
      });
      expect(await ticketChatStore.get("infra.CYC/CYC-778")).toMatchObject({
        locationId: "local",
        sessionId,
        prompted: true,
      });
    } finally {
      await manager.close();
      await server.close();
      await daemon.close();
      rmSync(e2eDir, { recursive: true, force: true });
    }
  });
});
