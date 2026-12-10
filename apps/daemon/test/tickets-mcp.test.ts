import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk/experimental/v2";
import * as P from "@cycle/protocol";
import * as LP from "@cycle/protocol/loop";
import { ConnectorService } from "../src/connectors/service.ts";
import {
  handleTicketsMcp,
  TICKET_TITLE_MAX_LENGTH,
  TICKETS_CONNECTOR_ID,
  TICKETS_SERVER_NAME,
  type TicketChangeEvent,
  type TicketDetail,
  type TicketSummary,
  type TicketsHost,
  type TicketsStore,
  TicketsStoreError,
} from "../src/connectors/tickets-mcp.ts";
import { CycleDb } from "../src/db.ts";
import { gitEnv } from "../src/git.ts";
import { Daemon } from "../src/index.ts";
import { SessionIndex } from "../src/index-file.ts";
import { connectClient } from "./client.ts";
import { fakeAgent } from "./fake-agent.ts";

type RpcResponse = {
  jsonrpc: string;
  id: string | number | null;
  result?: {
    protocolVersion?: string;
    capabilities?: Record<string, unknown>;
    serverInfo?: { name: string; version: string };
    instructions?: string;
    tools?: { name: string; description: string; inputSchema: Record<string, unknown> }[];
    content?: { type: string; text: string }[];
    isError?: boolean;
  };
  error?: { code: number; message: string };
};

type StoredTicket = TicketDetail & {
  type: LP.LoopTicketType;
  labels: string[];
  stateType: LP.LoopColumn["stateType"];
};

class InMemoryTicketsStore implements TicketsStore {
  readonly tickets = new Map<string, StoredTicket>();
  project: string | undefined = "infra.CYC";
  nextNumber = 100;
  createFailure: LP.LoopTicketWriteFailReason | Error | undefined;
  updateFailure: LP.LoopTicketWriteFailReason | Error | undefined;
  createCalls: Parameters<TicketsStore["createTicket"]>[0][] = [];
  updateCalls: Parameters<TicketsStore["updateTicket"]>[0][] = [];

  seed(ticket: StoredTicket): void {
    this.tickets.set(ticket.key, { ...ticket });
  }

  resolveProject = async (_sessionId: string): Promise<string | undefined> => this.project;

  listTickets = async (input: {
    sessionId: string;
    project: string;
    column?: string | undefined;
  }): Promise<TicketSummary[]> => {
    const out: TicketSummary[] = [];
    for (const t of this.tickets.values()) {
      if (input.column && t.column.toLowerCase() !== input.column.toLowerCase()) continue;
      out.push({
        key: t.key,
        title: t.title,
        column: t.column,
        stateType: t.stateType,
        type: t.type,
        priority: t.priority,
        labels: [...t.labels],
      });
    }
    return out;
  };

  readTicket = async (input: {
    sessionId: string;
    project: string;
    key: string;
  }): Promise<TicketDetail | undefined> => {
    const t = this.tickets.get(input.key);
    if (!t) return undefined;
    return {
      key: t.key,
      title: t.title,
      column: t.column,
      stateType: t.stateType,
      inBacklog: t.inBacklog,
      body: t.body,
      priority: t.priority,
      updatedAt: t.updatedAt,
    };
  };

  createTicket = async (
    input: Parameters<TicketsStore["createTicket"]>[0],
  ): Promise<LP.LoopTicketsCreateResult> => {
    this.createCalls.push(input);
    if (this.createFailure instanceof Error) throw this.createFailure;
    if (this.createFailure) return { status: "failed", reason: this.createFailure };
    const key = `CYC-${this.nextNumber++}`;
    this.tickets.set(key, {
      key,
      title: input.title,
      column: "Backlog",
      stateType: "backlog",
      inBacklog: true,
      body: input.body,
      type: input.type,
      priority: input.priority ?? null,
      labels: [],
      updatedAt: "2026-12-10T00:00:00.000Z",
    });
    return { status: "ok", key };
  };

  updateTicket = async (
    input: Parameters<TicketsStore["updateTicket"]>[0],
  ): Promise<LP.LoopTicketsUpdateResult> => {
    this.updateCalls.push(input);
    if (this.updateFailure instanceof Error) throw this.updateFailure;
    if (this.updateFailure) return { status: "failed", reason: this.updateFailure };
    const existing = this.tickets.get(input.key);
    if (!existing) return { status: "failed", reason: "not_found" };
    if (!existing.inBacklog) return { status: "failed", reason: "not_allowed" };
    if (existing.updatedAt !== input.expectedUpdatedAt) {
      return { status: "failed", reason: "conflict" };
    }
    const nextUpdatedAt = "2026-12-10T01:00:00.000Z";
    if (input.title !== undefined) existing.title = input.title;
    if (input.body !== undefined) existing.body = input.body;
    if (input.priority !== undefined) existing.priority = input.priority;
    existing.updatedAt = nextUpdatedAt;
    return { status: "ok", key: existing.key, updatedAt: nextUpdatedAt };
  };
}

const setup = (store = new InMemoryTicketsStore()) => {
  const events: TicketChangeEvent[] = [];
  const host: TicketsHost = {
    store,
    onChange: (ev) => {
      events.push(ev);
    },
  };
  return { store, host, events };
};

const rpc = async (
  host: TicketsHost | undefined,
  sid: string,
  method: string,
  params?: Record<string, unknown>,
  id: string | number = 1,
): Promise<RpcResponse> => {
  const res = await handleTicketsMcp(
    host,
    sid,
    new Request(`http://127.0.0.1/mcp/${TICKETS_CONNECTOR_ID}`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as RpcResponse;
};

const callTool = (
  host: TicketsHost | undefined,
  sid: string,
  name: string,
  args: Record<string, unknown>,
) => rpc(host, sid, "tools/call", { name, arguments: args });

const parseToolJson = <T>(res: RpcResponse): T => {
  expect(res.error).toBeUndefined();
  expect(res.result?.isError).toBeUndefined();
  const text = res.result?.content?.[0]?.text;
  expect(typeof text).toBe("string");
  return JSON.parse(text as string) as T;
};

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

test("initialize and tools/list expose only create/update/read/list with no move, auto, approve, or Epic", async () => {
  const { host } = setup();

  const init = await rpc(host, "sess-1", "initialize", { protocolVersion: "2025-06-18" });
  expect(init.result?.serverInfo).toEqual({ name: TICKETS_SERVER_NAME, version: "1" });
  expect(init.result?.protocolVersion).toBe("2025-06-18");
  expect(init.result?.capabilities).toEqual({ tools: {} });
  expect(init.result?.instructions?.toLowerCase()).toContain("backlog");

  const listed = await rpc(host, "sess-1", "tools/list", {});
  const tools = listed.result?.tools ?? [];
  const names = tools.map((t) => t.name);
  expect(names).toEqual(["create_ticket", "update_ticket", "read_ticket", "list_tickets"]);

  for (const forbidden of [
    "move",
    "auto",
    "approve",
    "return",
    "delete",
    "epic",
    "column",
    "act",
  ]) {
    expect(names.some((n) => n.toLowerCase().includes(forbidden))).toBe(false);
  }

  const createTool = tools.find((t) => t.name === "create_ticket");
  const typeSchema = (createTool?.inputSchema.properties as Record<string, { enum?: string[] }>)
    ?.type;
  expect(typeSchema?.enum).toEqual(["Feature", "Bug", "Design", "Research"]);
  expect(typeSchema?.enum).not.toContain("Epic");
});

test("create_ticket routes through ticket write interface, returns structured change record, and notifies host", async () => {
  const { store, host, events } = setup();

  const res = await callTool(host, "sess-1", "create_ticket", {
    title: "Add project chat panel",
    body: "## Criteria\n- Opens beside board",
    type: "Feature",
    priority: "high",
    idempotencyKey: "req-1",
  });
  const record = parseToolJson<LP.LoopTicketChangeRecord>(res);
  expect(LP.LoopTicketChangeRecordSchema.safeParse(record).success).toBe(true);
  expect(record).toEqual({
    kind: "created",
    project: "infra.CYC",
    key: "CYC-100",
    title: "Add project chat panel",
    changedFields: ["title", "type", "body", "priority"],
    type: "Feature",
    priority: "high",
  });
  expect(store.createCalls).toEqual([
    {
      sessionId: "sess-1",
      project: "infra.CYC",
      title: "Add project chat panel",
      body: "## Criteria\n- Opens beside board",
      type: "Feature",
      priority: "high",
      idempotencyKey: "req-1",
    },
  ]);
  expect(events).toEqual([{ sessionId: "sess-1", ...record }]);
});

test("create_ticket refuses Epic type and invalid titles without calling store", async () => {
  const { store, host, events } = setup();

  const epicRes = await callTool(host, "sess-1", "create_ticket", {
    title: "Big Epic",
    type: "Epic",
  });
  expect(epicRes.result?.isError).toBe(true);
  expect(epicRes.result?.content?.[0]?.text.toLowerCase()).toContain("type");

  const emptyTitle = await callTool(host, "sess-1", "create_ticket", { title: "   " });
  expect(emptyTitle.result?.isError).toBe(true);

  const longTitle = await callTool(host, "sess-1", "create_ticket", {
    title: "x".repeat(TICKET_TITLE_MAX_LENGTH + 1),
  });
  expect(longTitle.result?.isError).toBe(true);

  expect(store.createCalls).toEqual([]);
  expect(events).toEqual([]);
});

test("update_ticket edits Backlog ticket and returns before/after change record with old and new title", async () => {
  const { store, host, events } = setup();
  store.seed({
    key: "CYC-10",
    title: "Old title",
    column: "Backlog",
    stateType: "backlog",
    inBacklog: true,
    body: "Old body",
    type: "Feature",
    priority: "low",
    labels: [],
    updatedAt: "2026-12-10T00:00:00.000Z",
  });

  const res = await callTool(host, "sess-1", "update_ticket", {
    key: "CYC-10",
    title: "New title",
    priority: "urgent",
    expectedUpdatedAt: "2026-12-10T00:00:00.000Z",
  });
  const record = parseToolJson<LP.LoopTicketChangeRecord>(res);
  expect(LP.LoopTicketChangeRecordSchema.safeParse(record).success).toBe(true);
  expect(record).toEqual({
    kind: "updated",
    project: "infra.CYC",
    key: "CYC-10",
    title: "New title",
    previousTitle: "Old title",
    changedFields: ["title", "priority"],
    priority: "urgent",
    previousPriority: "low",
    updatedAt: "2026-12-10T01:00:00.000Z",
  });
  expect(store.updateCalls).toEqual([
    {
      sessionId: "sess-1",
      project: "infra.CYC",
      key: "CYC-10",
      title: "New title",
      priority: "urgent",
      expectedUpdatedAt: "2026-12-10T00:00:00.000Z",
    },
  ]);
  expect(events).toEqual([{ sessionId: "sess-1", ...record }]);
});

test("update_ticket refuses non-Backlog tickets without calling store.updateTicket or emitting events", async () => {
  const { store, host, events } = setup();
  for (const [key, column, stateType] of [
    ["CYC-20", "Todo", "unstarted"],
    ["CYC-21", "In Progress", "started"],
    ["CYC-22", "Done", "completed"],
  ] as const) {
    store.seed({
      key,
      title: `Ticket ${key}`,
      column,
      stateType,
      inBacklog: false,
      body: "Body",
      type: "Feature",
      priority: null,
      labels: [],
      updatedAt: "2026-12-10T00:00:00.000Z",
    });

    const res = await callTool(host, "sess-1", "update_ticket", {
      key,
      title: "Attempted edit",
      expectedUpdatedAt: "2026-12-10T00:00:00.000Z",
    });
    expect(res.result?.isError).toBe(true);
    const msg = res.result?.content?.[0]?.text ?? "";
    expect(msg).toContain("not_allowed");
    expect(msg).toContain("Backlog");
    expect(msg).toContain(column);
  }
  expect(store.updateCalls).toEqual([]);
  expect(events).toEqual([]);
});

test("read_ticket and list_tickets return ticket details and filtered board summaries", async () => {
  const { store, host } = setup();
  store.seed({
    key: "CYC-30",
    title: "Backlog item",
    column: "Backlog",
    stateType: "backlog",
    inBacklog: true,
    body: "Detailed spec",
    type: "Feature",
    priority: "medium",
    labels: ["ui"],
    updatedAt: "2026-12-10T00:00:00.000Z",
  });
  store.seed({
    key: "CYC-31",
    title: "Active item",
    column: "In Progress",
    stateType: "started",
    inBacklog: false,
    body: "Working",
    type: "Bug",
    priority: "high",
    labels: ["auto"],
    updatedAt: "2026-12-10T00:00:00.000Z",
  });

  const read = parseToolJson<TicketDetail>(
    await callTool(host, "sess-1", "read_ticket", { key: "CYC-30" }),
  );
  expect(read).toEqual({
    key: "CYC-30",
    title: "Backlog item",
    column: "Backlog",
    stateType: "backlog",
    inBacklog: true,
    body: "Detailed spec",
    priority: "medium",
    updatedAt: "2026-12-10T00:00:00.000Z",
  });

  const missing = await callTool(host, "sess-1", "read_ticket", { key: "CYC-999" });
  expect(missing.result?.isError).toBe(true);
  expect(missing.result?.content?.[0]?.text).toContain("not_found");

  const all = parseToolJson<{ project: string; tickets: TicketSummary[] }>(
    await callTool(host, "sess-1", "list_tickets", {}),
  );
  expect(all.project).toBe("infra.CYC");
  expect(all.tickets.map((t) => t.key)).toEqual(["CYC-30", "CYC-31"]);

  const backlogOnly = parseToolJson<{ project: string; tickets: TicketSummary[] }>(
    await callTool(host, "sess-1", "list_tickets", { column: "Backlog" }),
  );
  expect(backlogOnly.tickets.map((t) => t.key)).toEqual(["CYC-30"]);
});

test("every LoopTicketWriteFailReason and thrown store error is returned verbatim as isError without swallowing", async () => {
  const { store, host, events } = setup();
  store.seed({
    key: "CYC-40",
    title: "Editable",
    column: "Backlog",
    stateType: "backlog",
    inBacklog: true,
    body: "",
    type: "Feature",
    priority: null,
    labels: [],
    updatedAt: "2026-12-10T00:00:00.000Z",
  });

  const reasons: LP.LoopTicketWriteFailReason[] = [
    "offline",
    "forbidden",
    "conflict",
    "refused",
    "not_found",
    "not_allowed",
  ];

  for (const reason of reasons) {
    store.createFailure = reason;
    const createRes = await callTool(host, "sess-1", "create_ticket", { title: `Try ${reason}` });
    expect(createRes.result?.isError).toBe(true);
    expect(createRes.result?.content?.[0]?.text).toContain(reason);

    store.updateFailure = reason;
    const updateRes = await callTool(host, "sess-1", "update_ticket", {
      key: "CYC-40",
      title: `Try ${reason}`,
      expectedUpdatedAt: "2026-12-10T00:00:00.000Z",
    });
    expect(updateRes.result?.isError).toBe(true);
    expect(updateRes.result?.content?.[0]?.text).toContain(reason);
  }

  store.createFailure = new TicketsStoreError("forbidden", "Tracker rejected token for infra.CYC");
  const verbatimCreate = await callTool(host, "sess-1", "create_ticket", { title: "Custom err" });
  expect(verbatimCreate.result?.isError).toBe(true);
  expect(verbatimCreate.result?.content?.[0]?.text).toBe("Tracker rejected token for infra.CYC");

  store.createFailure = undefined;
  store.updateFailure = undefined;
  const staleRes = await callTool(host, "sess-1", "update_ticket", {
    key: "CYC-40",
    title: "Stale edit",
    expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
  });
  expect(staleRes.result?.isError).toBe(true);
  expect(staleRes.result?.content?.[0]?.text).toContain("conflict");

  store.project = undefined;
  const noProject = await callTool(host, "sess-1", "list_tickets", {});
  expect(noProject.result?.isError).toBe(true);

  const noHost = await callTool(undefined, "sess-1", "list_tickets", {});
  expect(noHost.result?.isError).toBe(true);
  expect(noHost.result?.content?.[0]?.text).toContain("Not signed in");

  expect(events).toEqual([]);
});

test("unknown tools and HTTP/JSON-RPC edge cases are handled cleanly", async () => {
  const { host } = setup();

  for (const forbiddenTool of ["move_ticket", "approve_ticket", "set_auto"]) {
    const res = await callTool(host, "sess-1", forbiddenTool, { key: "CYC-1" });
    expect(res.error?.code).toBe(-32602);
  }

  const del = await handleTicketsMcp(
    host,
    "sess-1",
    new Request(`http://127.0.0.1/mcp/${TICKETS_CONNECTOR_ID}`, { method: "DELETE" }),
  );
  expect(del.status).toBe(204);

  const get = await handleTicketsMcp(
    host,
    "sess-1",
    new Request(`http://127.0.0.1/mcp/${TICKETS_CONNECTOR_ID}`, { method: "GET" }),
  );
  expect(get.status).toBe(405);

  const notif = await handleTicketsMcp(
    host,
    "sess-1",
    new Request(`http://127.0.0.1/mcp/${TICKETS_CONNECTOR_ID}`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }),
  );
  expect(notif.status).toBe(202);

  const batch = await handleTicketsMcp(
    host,
    "sess-1",
    new Request(`http://127.0.0.1/mcp/${TICKETS_CONNECTOR_ID}`, {
      method: "POST",
      body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]),
    }),
  );
  expect(((await batch.json()) as RpcResponse).error?.code).toBe(-32600);
});

test("ConnectorService wires useTickets with per-session exposure, loop exclusion, and epoch invalidation", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cycle-tickets-svc-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const service = await ConnectorService.load(dataDir);
  cleanups.push(() => service.close());

  expect(service.hasTickets()).toBe(false);
  expect(await service.serversFor("s1", dataDir, new Set())).toEqual([]);

  const { host } = setup();
  let resolveCanExpose: ((v: boolean) => void) | undefined;
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const racingHost: TicketsHost = {
    ...host,
    canExpose: () => {
      markStarted?.();
      return new Promise<boolean>((resolve) => {
        resolveCanExpose = resolve;
      });
    },
  };

  service.useTickets(racingHost);
  expect(service.hasTickets()).toBe(true);

  const inflight = service.serversFor("s-race", dataDir, new Set());
  await started;
  // Rotate host mid-flight; stale canExpose result must be rejected via epoch check.
  service.useTickets(host);
  resolveCanExpose?.(true);
  expect(await inflight).toEqual([]);

  // Loop-origin sessions must not receive cycle-tickets.
  const loopOrigin: P.SessionOrigin = { kind: "loop", role: "dev", run: "CYC-1" };
  expect(await service.serversFor("s-loop", dataDir, new Set(), "codex", loopOrigin)).toEqual([]);

  // Normal user session receives cycle-tickets and can invoke tools over the gateway.
  const servers = await service.serversFor("s-user", dataDir, new Set(), "codex");
  const ticketsSrv = servers.find((s) => s.name === TICKETS_SERVER_NAME) as
    | { type: "http"; name: string; url: string; headers: { name: string; value: string }[] }
    | undefined;
  expect(ticketsSrv).toBeDefined();
  expect(ticketsSrv?.url).toContain(`/mcp/${TICKETS_CONNECTOR_ID}`);

  const hdrs = Object.fromEntries((ticketsSrv?.headers ?? []).map((h) => [h.name, h.value]));
  const callRes = await fetch(ticketsSrv?.url as string, {
    method: "POST",
    headers: { ...hdrs, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }),
  });
  expect(callRes.status).toBe(200);
  const body = (await callRes.json()) as RpcResponse;
  expect(body.result?.tools?.map((t) => t.name)).toEqual([
    "create_ticket",
    "update_ticket",
    "read_ticket",
    "list_tickets",
  ]);
});

const initGitRepo = async (repoDir: string, remoteUrl: string) => {
  await mkdir(repoDir, { recursive: true });
  const env = gitEnv();
  const run = async (args: string[]) => {
    const proc = Bun.spawn(["git", "-C", repoDir, ...args], {
      stdout: "ignore",
      stderr: "ignore",
      env,
    });
    expect(await proc.exited).toBe(0);
  };
  await run(["init"]);
  await run(["remote", "add", "origin", remoteUrl]);
};

test("Daemon exposes cycle-tickets via /loop/rpc using CYC-648 create/update methods", async () => {
  const token = "cyc_gw_tickets_token";
  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const tickets = new Map<
    string,
    {
      key: string;
      title: string;
      body: string;
      column: string;
      stateType: LP.LoopColumn["stateType"];
      priority: string | null;
      type: LP.LoopTicketType;
      updatedAt: string;
    }
  >();
  tickets.set("CYC-50", {
    key: "CYC-50",
    title: "In Todo ticket",
    body: "Already scheduled",
    column: "Todo",
    stateType: "unstarted",
    priority: "medium",
    type: "Feature",
    updatedAt: "2026-12-10T00:00:00.000Z",
  });
  let nextNum = 51;
  let forceUpdateFail: LP.LoopTicketWriteFailReason | undefined;

  const gw = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (req.headers.get("authorization") !== `Bearer ${token}`) {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      if (url.pathname === "/v1/projects" && req.method === "GET") {
        return Response.json({
          projects: [
            {
              key: "infra.CYC",
              name: "Cycle",
              repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
            },
          ],
        });
      }
      if (url.pathname === "/loop/rpc" && req.method === "POST") {
        const msg = (await req.json()) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        rpcCalls.push({ method: msg.method, params: msg.params ?? {} });
        if (msg.method === LP.LOOP_BOARD_GET) {
          const backlogCards = [...tickets.values()]
            .filter((t) => t.stateType === "backlog")
            .map((t) => ({
              key: t.key,
              title: t.title,
              type: t.type,
              priority: t.priority,
              pendingReason: null,
              labels: [],
              phase: null,
            }));
          const todoCards = [...tickets.values()]
            .filter((t) => t.stateType === "unstarted")
            .map((t) => ({
              key: t.key,
              title: t.title,
              type: t.type,
              priority: t.priority,
              pendingReason: null,
              labels: [],
              phase: null,
            }));
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              project: "infra.CYC",
              readAt: "2026-12-10T00:00:00.000Z",
              stale: false,
              columns: [
                { id: 1, name: "Backlog", stateType: "backlog", cards: backlogCards },
                { id: 2, name: "Todo", stateType: "unstarted", cards: todoCards },
              ],
            },
          });
        }
        if (msg.method === LP.LOOP_TICKET_GET) {
          const t = tickets.get(String(msg.params?.key ?? ""));
          if (!t) {
            return Response.json({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32000, message: "Not found", data: { reason: "not_found" } },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              identifier: t.key,
              title: t.title,
              column: t.column,
              body: t.body,
              priority: t.priority,
              actions: [],
              chat: "new",
              acceptance: [],
              links: [],
              updatedAt: t.updatedAt,
            },
          });
        }
        if (msg.method === LP.LOOP_TICKETS_CREATE) {
          const parsed = LP.LoopTicketsCreateParamsSchema.parse(msg.params);
          const key = `CYC-${nextNum++}`;
          tickets.set(key, {
            key,
            title: parsed.title,
            body: parsed.body,
            column: "Backlog",
            stateType: "backlog",
            priority: parsed.priority ?? null,
            type: parsed.type,
            updatedAt: "2026-12-10T00:05:00.000Z",
          });
          return Response.json({ jsonrpc: "2.0", id: msg.id, result: { status: "ok", key } });
        }
        if (msg.method === LP.LOOP_TICKETS_UPDATE) {
          const parsed = LP.LoopTicketsUpdateParamsSchema.parse(msg.params);
          if (forceUpdateFail) {
            return Response.json({
              jsonrpc: "2.0",
              id: msg.id,
              result: { status: "failed", reason: forceUpdateFail },
            });
          }
          const t = tickets.get(parsed.key);
          if (!t) {
            return Response.json({
              jsonrpc: "2.0",
              id: msg.id,
              result: { status: "failed", reason: "not_found" },
            });
          }
          if (parsed.title !== undefined) t.title = parsed.title;
          if (parsed.body !== undefined) t.body = parsed.body;
          if (parsed.priority !== undefined) t.priority = parsed.priority;
          t.updatedAt = "2026-12-10T00:10:00.000Z";
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: { status: "ok", key: t.key, updatedAt: t.updatedAt },
          });
        }
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
  cleanups.push(() => gw.stop(true));

  const dataDir = await mkdtemp(join(tmpdir(), "cycle-tickets-daemon-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const repoDir = join(dataDir, "cycle-repo");
  await initGitRepo(repoDir, "https://github.com/OhMyJames/cycle.git");

  const fake = fakeAgent({}, { mcpHttp: true });
  const daemon = await Daemon.start({ dataDir, agents: [fake.definition] });
  cleanups.push(() => daemon.close());

  const c = await connectClient(daemon);
  await c.agent.request(P.gatewaySet.name as `_${string}`, {
    baseUrl: `http://127.0.0.1:${gw.port}`,
    token,
    userId: "user-1",
    email: "dev@example.com",
    label: "desktop",
  });
  await c.agent.request(P.trustSet.name as `_${string}`, { path: repoDir, trusted: true });
  await c.agent.request(methods.agent.session.new, { cwd: repoDir });

  const srv = (
    (fake.log.news[0]?.mcpServers as Array<{
      type: "http";
      name: string;
      url: string;
      headers: { name: string; value: string }[];
    }>) ?? []
  ).find((s) => s.name === TICKETS_SERVER_NAME);
  expect(srv).toBeDefined();

  const callHttp = async (name: string, args: Record<string, unknown>) => {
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
    expect(res.status).toBe(200);
    return (await res.json()) as RpcResponse;
  };

  const created = parseToolJson<LP.LoopTicketChangeRecord>(
    await callHttp("create_ticket", { title: "Draft ticket", body: "Details", type: "Feature" }),
  );
  expect(created.key).toBe("CYC-51");
  expect(created.kind).toBe("created");

  const readCreated = parseToolJson<TicketDetail>(await callHttp("read_ticket", { key: "CYC-51" }));

  const updated = parseToolJson<LP.LoopTicketChangeRecord>(
    await callHttp("update_ticket", {
      key: "CYC-51",
      title: "Refined ticket",
      expectedUpdatedAt: readCreated.updatedAt,
    }),
  );
  expect(updated.previousTitle).toBe("Draft ticket");
  expect(updated.title).toBe("Refined ticket");
  expect(updated.changedFields).toEqual(["title"]);

  const nonBacklog = await callHttp("update_ticket", {
    key: "CYC-50",
    title: "Nope",
    expectedUpdatedAt: "2026-12-10T00:00:00.000Z",
  });
  expect(nonBacklog.result?.isError).toBe(true);
  expect(nonBacklog.result?.content?.[0]?.text).toContain("Backlog");

  forceUpdateFail = "conflict";
  const conflictRes = await callHttp("update_ticket", {
    key: "CYC-51",
    title: "Race",
    expectedUpdatedAt: updated.updatedAt,
  });
  expect(conflictRes.result?.isError).toBe(true);
  expect(conflictRes.result?.content?.[0]?.text).toContain("conflict");

  const createRpc = rpcCalls.find((x) => x.method === LP.LOOP_TICKETS_CREATE);
  const updateRpc = rpcCalls.find((x) => x.method === LP.LOOP_TICKETS_UPDATE);
  expect(createRpc).toBeDefined();
  expect(updateRpc).toBeDefined();
  expect(createRpc?.params.actor).toBe("agent:dev@example.com");
  expect(updateRpc?.params.actor).toBe("agent:dev@example.com");
  expect(typeof createRpc?.params.idempotencyKey).toBe("string");
  expect(String(createRpc?.params.idempotencyKey ?? "").length).toBeGreaterThan(0);
});

test("update_ticket requires expectedUpdatedAt and rejects missing or stale token with conflict", async () => {
  const { store, host, events } = setup();
  store.seed({
    key: "CYC-60",
    title: "Initial",
    column: "Backlog",
    stateType: "backlog",
    inBacklog: true,
    body: "Original body",
    type: "Feature",
    priority: null,
    labels: [],
    updatedAt: "2026-12-10T00:00:00.000Z",
  });

  const missingToken = await callTool(host, "sess-1", "update_ticket", {
    key: "CYC-60",
    title: "Overwrite without token",
  });
  expect(missingToken.result?.isError).toBe(true);
  expect(missingToken.result?.content?.[0]?.text).toContain("conflict");

  // Simulate user editing the ticket on the board after agent read it.
  const firstRead = parseToolJson<TicketDetail>(
    await callTool(host, "sess-1", "read_ticket", { key: "CYC-60" }),
  );
  store.seed({
    key: "CYC-60",
    title: "User board edit",
    column: "Backlog",
    stateType: "backlog",
    inBacklog: true,
    body: "User edited body",
    type: "Feature",
    priority: "high",
    labels: [],
    updatedAt: "2026-12-10T00:05:00.000Z",
  });

  const staleToken = await callTool(host, "sess-1", "update_ticket", {
    key: "CYC-60",
    title: "Agent stale edit",
    expectedUpdatedAt: firstRead.updatedAt,
  });
  expect(staleToken.result?.isError).toBe(true);
  expect(staleToken.result?.content?.[0]?.text).toContain("conflict");
  expect(store.updateCalls).toEqual([]);
  expect(events).toEqual([]);
});

test("create_ticket generates default idempotencyKey and swallows onChange errors after write succeeds", async () => {
  const store = new InMemoryTicketsStore();
  const failedWrites: Array<{ sessionId: string; action: "create" | "update" }> = [];
  const host: TicketsHost = {
    store,
    onChange: async () => {
      throw new Error("notification sink exploded");
    },
    onWriteFailed: (ev) => {
      failedWrites.push(ev);
    },
  };

  const created = parseToolJson<LP.LoopTicketChangeRecord>(
    await callTool(host, "sess-1", "create_ticket", { title: "Auto idempotency" }),
  );
  expect(created.kind).toBe("created");
  expect(typeof store.createCalls[0]?.idempotencyKey).toBe("string");
  expect((store.createCalls[0]?.idempotencyKey ?? "").length).toBeGreaterThan(0);

  const read = parseToolJson<TicketDetail>(
    await callTool(host, "sess-1", "read_ticket", { key: created.key }),
  );
  const updated = parseToolJson<LP.LoopTicketChangeRecord>(
    await callTool(host, "sess-1", "update_ticket", {
      key: created.key,
      title: "Updated despite onChange error",
      expectedUpdatedAt: read.updatedAt,
    }),
  );
  expect(updated.kind).toBe("updated");
  expect(failedWrites).toEqual([]);
});

test("onWriteFailed fires on failed create_ticket and update_ticket without firing on read/list", async () => {
  const store = new InMemoryTicketsStore();
  const failedWrites: Array<{ sessionId: string; action: "create" | "update" }> = [];
  const host: TicketsHost = {
    store,
    onWriteFailed: (ev) => {
      failedWrites.push(ev);
    },
  };

  store.createFailure = "forbidden";
  const createErr = await callTool(host, "sess-1", "create_ticket", { title: "Denied" });
  expect(createErr.result?.isError).toBe(true);

  const updateErr = await callTool(host, "sess-1", "update_ticket", {
    key: "CYC-404",
    title: "Missing",
    expectedUpdatedAt: null,
  });
  expect(updateErr.result?.isError).toBe(true);

  const readErr = await callTool(host, "sess-1", "read_ticket", { key: "CYC-404" });
  expect(readErr.result?.isError).toBe(true);

  expect(failedWrites).toEqual([
    { sessionId: "sess-1", action: "create" },
    { sessionId: "sess-1", action: "update" },
  ]);
});

test("list_tickets excludes completed/canceled by default and caps results with limit/total/truncated", async () => {
  const { store, host } = setup();
  store.seed({
    key: "CYC-70",
    title: "Open backlog",
    column: "Backlog",
    stateType: "backlog",
    inBacklog: true,
    body: "",
    type: "Feature",
    priority: null,
    labels: [],
    updatedAt: "2026-12-10T00:00:00.000Z",
  });
  store.seed({
    key: "CYC-71",
    title: "Done item",
    column: "Done",
    stateType: "completed",
    inBacklog: false,
    body: "",
    type: "Feature",
    priority: null,
    labels: [],
    updatedAt: "2026-12-10T00:00:00.000Z",
  });
  store.seed({
    key: "CYC-72",
    title: "Canceled item",
    column: "Canceled",
    stateType: "canceled",
    inBacklog: false,
    body: "",
    type: "Feature",
    priority: null,
    labels: [],
    updatedAt: "2026-12-10T00:00:00.000Z",
  });

  const defaultList = parseToolJson<{
    project: string;
    tickets: TicketSummary[];
    total: number;
    truncated: boolean;
  }>(await callTool(host, "sess-1", "list_tickets", {}));
  expect(defaultList.tickets.map((t) => t.key)).toEqual(["CYC-70"]);
  expect(defaultList.total).toBe(1);
  expect(defaultList.truncated).toBe(false);

  const withClosed = parseToolJson<{
    project: string;
    tickets: TicketSummary[];
    total: number;
    truncated: boolean;
  }>(await callTool(host, "sess-1", "list_tickets", { includeClosed: true }));
  expect(withClosed.tickets.map((t) => t.key)).toEqual(["CYC-70", "CYC-71", "CYC-72"]);

  const explicitDone = parseToolJson<{
    project: string;
    tickets: TicketSummary[];
  }>(await callTool(host, "sess-1", "list_tickets", { column: "Done" }));
  expect(explicitDone.tickets.map((t) => t.key)).toEqual(["CYC-71"]);

  const capped = parseToolJson<{
    project: string;
    tickets: TicketSummary[];
    total: number;
    truncated: boolean;
  }>(await callTool(host, "sess-1", "list_tickets", { includeClosed: true, limit: 2 }));
  expect(capped.tickets.map((t) => t.key)).toEqual(["CYC-70", "CYC-71"]);
  expect(capped.total).toBe(3);
  expect(capped.truncated).toBe(true);
});

test("ConnectorService runs documents and tickets canExpose checks in parallel", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cycle-tickets-parallel-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const service = await ConnectorService.load(dataDir);
  cleanups.push(() => service.close());

  let docsStarted = false;
  let ticketsStarted = false;
  let releaseDocs: (() => void) | undefined;
  let releaseTickets: (() => void) | undefined;

  service.useDocuments({
    store: {} as never,
    canExpose: () =>
      new Promise<boolean>((resolve) => {
        docsStarted = true;
        releaseDocs = () => resolve(true);
      }),
  });
  service.useTickets({
    store: new InMemoryTicketsStore(),
    canExpose: () =>
      new Promise<boolean>((resolve) => {
        ticketsStarted = true;
        releaseTickets = () => resolve(true);
      }),
  });

  const pending = service.serversFor("s-par", dataDir, new Set(), "codex");
  await Bun.sleep(10);
  expect(docsStarted).toBe(true);
  expect(ticketsStarted).toBe(true);
  releaseDocs?.();
  releaseTickets?.();
  const servers = await pending;
  expect(servers.map((s) => s.name)).toContain(TICKETS_SERVER_NAME);
});

test("SessionIndex tolerates unknown future session origin kinds when loading persisted rows", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cycle-origin-compat-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const db = CycleDb.open(dataDir);
  cleanups.push(() => db.close());

  db.putSession(
    "sess-future-origin",
    "2026-12-10T00:00:00.000Z",
    JSON.stringify({
      agent: "codex",
      agentSessionId: "agent-1",
      cwd: dataDir,
      origin: { kind: "future_origin_kind", extra: "value" },
      createdAt: "2026-12-10T00:00:00.000Z",
    }),
  );

  const index = new SessionIndex(db);
  const loaded = index.get("sess-future-origin");
  expect(loaded).toBeDefined();
  expect(loaded?.origin).toBeUndefined();
});
