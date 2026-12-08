import { expect, test } from "bun:test";
import { methods } from "@agentclientprotocol/sdk/experimental/v2";
import * as P from "@cycle/protocol";
import { DOCUMENTS_CONNECTOR_ID, DOCUMENTS_SERVER_NAME } from "../src/connectors/documents-mcp.ts";
import { Daemon } from "../src/index.ts";
import { connectClient, until } from "./client.ts";
import { InMemoryDocumentStore } from "./document-store-fake.ts";
import { fakeAgent } from "./fake-agent.ts";
import { daemonHarness } from "./support.ts";

let dir: string;
const open = daemonHarness<Daemon>((made) => {
  dir = made;
});

type HttpMcpServer = {
  type: "http";
  name: string;
  url: string;
  headers: { name: string; value: string }[];
};

const start = async (opts: { mcpHttp?: boolean; documentStore?: InMemoryDocumentStore } = {}) => {
  const fake = fakeAgent({}, { mcpHttp: opts.mcpHttp ?? true });
  const daemon = await Daemon.start({
    dataDir: dir,
    agents: [fake.definition],
    ...(opts.documentStore ? { documentStore: opts.documentStore } : {}),
  });
  open.push(daemon);
  return { daemon, fake };
};

const mcpServersOf = (record: Record<string, unknown> | undefined): HttpMcpServer[] =>
  ((record?.mcpServers as HttpMcpServer[] | undefined) ?? []).filter(
    (s): s is HttpMcpServer => typeof s === "object" && s !== null,
  );

const findDocsServer = (record: Record<string, unknown> | undefined): HttpMcpServer | undefined =>
  mcpServersOf(record).find((s) => s.name === DOCUMENTS_SERVER_NAME);

const mcpCall = async (
  server: HttpMcpServer,
  method: string,
  params: Record<string, unknown> = {},
) => {
  const headers = Object.fromEntries(server.headers.map((h) => [h.name, h.value]));
  const res = await fetch(server.url, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) return { status: res.status, body: await res.text() };
  return {
    status: res.status,
    json: (await res.json()) as {
      result?: { content?: { type: string; text: string }[]; isError?: boolean; tools?: unknown[] };
      error?: { code: number; message: string };
    },
  };
};

const parseToolJson = (res: Awaited<ReturnType<typeof mcpCall>>) => {
  expect(res.status).toBe(200);
  expect(res.json?.error).toBeUndefined();
  expect(res.json?.result?.isError).toBeUndefined();
  return JSON.parse(res.json?.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
};

const watchDocumentChanges = async (daemon: Daemon) => {
  const notifications: P.DocumentChanged[] = [];
  const { client } = await import("@agentclientprotocol/sdk/experimental/v2");
  let agent: Awaited<ReturnType<typeof connectClient>>["agent"] | undefined;
  const app = client({ name: "doc-watcher" })
    .onConnect((conn) => {
      agent = conn.agent;
    })
    .onNotification(
      P.DOCUMENT_CHANGED,
      (p: unknown) => P.DocumentChangedSchema.parse(p),
      ({ params }) => {
        notifications.push(params);
      },
    );
  const handle = daemon.acceptApp(app);
  if (!agent) throw new Error("watcher client did not connect");
  const init = await agent.request(methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: "doc-watcher", version: "0" },
  });
  return { agent, init, notifications, close: () => handle.close() };
};

test("mcpHttp agent receives cycle-documents on new and resume, emits notifications on both, and capability bit reflects store", async () => {
  const store = new InMemoryDocumentStore();
  const { daemon, fake } = await start({ mcpHttp: true, documentStore: store });
  const c = await connectClient(daemon);
  const watcher = await watchDocumentChanges(daemon);
  try {
    const caps = c.init._meta?.[P.META.capabilities] as Record<string, unknown> | undefined;
    expect(caps?.documents).toBe(true);

    const { sessionId } = await c.agent.request(methods.agent.session.new, { cwd: dir });
    const onNew = findDocsServer(fake.log.news[0]);
    expect(onNew).toBeDefined();
    expect(onNew?.type).toBe("http");
    expect(onNew?.url).toContain(`/mcp/${DOCUMENTS_CONNECTOR_ID}`);

    const created = parseToolJson(
      await mcpCall(onNew as HttpMcpServer, "tools/call", {
        name: "create_document",
        arguments: { title: "Plan", content: "# v1" },
      }),
    );
    expect(created).toMatchObject({ title: "Plan", version: 1 });
    await until(() => watcher.notifications.length === 1, "created notification on new");
    expect(watcher.notifications[0]).toEqual({
      sessionId,
      documentId: created.documentId as string,
      title: "Plan",
      version: 1,
      kind: "created",
    });

    const announced = c.listChanged();
    fake.crash();
    await until(() => c.listChanged() > announced, "the agent exit to be announced");
    await c.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text: "revise" }],
    });
    await until(() => fake.log.resumes.length === 1, "the session to resume");

    const onResume = findDocsServer(fake.log.resumes[0]);
    expect(onResume).toBeDefined();
    expect(onResume?.url).toContain(`/mcp/${DOCUMENTS_CONNECTOR_ID}`);

    const updated = parseToolJson(
      await mcpCall(onResume as HttpMcpServer, "tools/call", {
        name: "update_document",
        arguments: {
          documentId: created.documentId,
          content: "# v2",
          baseVersion: 1,
        },
      }),
    );
    expect(updated).toEqual({ documentId: created.documentId, version: 2 });
    await until(() => watcher.notifications.length === 2, "updated notification on resume");
    expect(watcher.notifications[1]).toEqual({
      sessionId,
      documentId: created.documentId as string,
      title: "Plan",
      version: 2,
      kind: "updated",
    });
  } finally {
    await watcher.close();
  }
});

test("loop sessions, non-mcpHttp agents, and daemons without a store do not get cycle-documents", async () => {
  const store = new InMemoryDocumentStore();

  const withStore = await start({ mcpHttp: true, documentStore: store });
  const c1 = await connectClient(withStore.daemon);
  await c1.agent.request(methods.agent.session.new, {
    cwd: dir,
    _meta: {
      [P.META.origin]: {
        kind: "loop",
        runId: "run-1",
        itemId: "CYC-633",
        role: "dev",
      },
    },
  });
  expect(findDocsServer(withStore.fake.log.news[0])).toBeUndefined();

  const noHttp = await start({ mcpHttp: false, documentStore: store });
  const c2 = await connectClient(noHttp.daemon);
  await c2.agent.request(methods.agent.session.new, { cwd: dir });
  expect(findDocsServer(noHttp.fake.log.news[0])).toBeUndefined();

  const noStore = await start({ mcpHttp: true });
  const c3 = await connectClient(noStore.daemon);
  const caps = c3.init._meta?.[P.META.capabilities] as Record<string, unknown> | undefined;
  expect(caps?.documents).toBeUndefined();
  await c3.agent.request(methods.agent.session.new, { cwd: dir });
  expect(findDocsServer(noStore.fake.log.news[0])).toBeUndefined();
});

test("user-configured server named cycle-documents is not overwritten", async () => {
  const store = new InMemoryDocumentStore();
  const { daemon, fake } = await start({ mcpHttp: true, documentStore: store });
  const c = await connectClient(daemon);

  // Case 1: passed directly in session/new mcpServers
  await c.agent.request(methods.agent.session.new, {
    cwd: dir,
    mcpServers: [
      {
        type: "http",
        name: DOCUMENTS_SERVER_NAME,
        url: "https://user.example/mcp",
        headers: [],
      },
    ],
  } as never);
  const sessionMatches = mcpServersOf(fake.log.news[0]).filter(
    (s) => s.name === DOCUMENTS_SERVER_NAME,
  );
  expect(sessionMatches).toHaveLength(1);
  expect(sessionMatches[0]?.url).toBe("https://user.example/mcp");

  // Case 2: configured in the daemon's connector catalog
  await c.agent.request(P.connectorsAdd.name, {
    name: DOCUMENTS_SERVER_NAME,
    transport: { type: "http", url: "https://catalog.example/mcp" },
    auth: { type: "none" },
  });
  await c.agent.request(methods.agent.session.new, { cwd: dir });
  const catalogMatches = mcpServersOf(fake.log.news[1]).filter(
    (s) => s.name === DOCUMENTS_SERVER_NAME,
  );
  expect(catalogMatches).toHaveLength(1);
  expect(catalogMatches[0]?.url).not.toContain(`/mcp/${DOCUMENTS_CONNECTOR_ID}`);
});

test("create and update emit _cycle/documents/changed notifications; failures emit none", async () => {
  const store = new InMemoryDocumentStore();
  const { daemon, fake } = await start({ mcpHttp: true, documentStore: store });
  const watcher = await watchDocumentChanges(daemon);
  try {
    const { sessionId } = await watcher.agent.request(methods.agent.session.new, { cwd: dir });
    const docsServer = findDocsServer(fake.log.news[0]);
    expect(docsServer).toBeDefined();

    const created = parseToolJson(
      await mcpCall(docsServer as HttpMcpServer, "tools/call", {
        name: "create_document",
        arguments: { title: "Design Doc", content: "# Hello" },
      }),
    );
    await until(() => watcher.notifications.length === 1, "created notification");
    expect(watcher.notifications[0]).toEqual({
      sessionId,
      documentId: created.documentId as string,
      title: "Design Doc",
      version: 1,
      kind: "created",
    });

    const updated = parseToolJson(
      await mcpCall(docsServer as HttpMcpServer, "tools/call", {
        name: "update_document",
        arguments: {
          documentId: created.documentId,
          content: "# Hello v2",
          baseVersion: 1,
        },
      }),
    );
    expect(updated.version).toBe(2);
    await until(() => watcher.notifications.length === 2, "updated notification");
    expect(watcher.notifications[1]).toEqual({
      sessionId,
      documentId: created.documentId as string,
      title: "Design Doc",
      version: 2,
      kind: "updated",
    });

    // Stale baseVersion fails and emits no notification.
    const stale = await mcpCall(docsServer as HttpMcpServer, "tools/call", {
      name: "update_document",
      arguments: {
        documentId: created.documentId,
        content: "# Stale",
        baseVersion: 1,
      },
    });
    expect(stale.json?.result?.isError).toBe(true);

    // Unavailable store fails and emits no notification.
    store.setFailure({ code: "unavailable" });
    const failedCreate = await mcpCall(docsServer as HttpMcpServer, "tools/call", {
      name: "create_document",
      arguments: { title: "Offline", content: "# Offline" },
    });
    expect(failedCreate.json?.result?.isError).toBe(true);

    await Bun.sleep(30);
    expect(watcher.notifications).toHaveLength(2);
  } finally {
    await watcher.close();
  }
});

test("closing a session revokes its gateway grant and rejects subsequent requests", async () => {
  const store = new InMemoryDocumentStore();
  const { daemon, fake } = await start({ mcpHttp: true, documentStore: store });
  const c = await connectClient(daemon);
  const { sessionId } = await c.agent.request(methods.agent.session.new, { cwd: dir });
  const docsServer = findDocsServer(fake.log.news[0]) as HttpMcpServer;
  expect(docsServer).toBeDefined();

  const beforeClose = await mcpCall(docsServer, "tools/list", {});
  expect(beforeClose.status).toBe(200);
  expect(beforeClose.json?.result?.tools).toHaveLength(3);

  const announced = c.listChanged();
  await c.agent.request(methods.agent.session.close, { sessionId });
  await until(() => c.listChanged() > announced, "the session close to be announced");

  const afterClose = await mcpCall(docsServer, "tools/list", {});
  expect(afterClose.status).toBe(401);
});

test("create and update persist document notifications in session log for replay on resume", async () => {
  const store = new InMemoryDocumentStore();
  const { daemon, fake } = await start({ mcpHttp: true, documentStore: store });
  const c1 = await connectClient(daemon);
  const { sessionId } = await c1.agent.request(methods.agent.session.new, { cwd: dir });
  const docsServer = findDocsServer(fake.log.news[0]) as HttpMcpServer;
  expect(docsServer).toBeDefined();

  const created = parseToolJson(
    await mcpCall(docsServer, "tools/call", {
      name: "create_document",
      arguments: { title: "Replay Spec", content: "# v1" },
    }),
  );
  const updated = parseToolJson(
    await mcpCall(docsServer, "tools/call", {
      name: "update_document",
      arguments: {
        documentId: created.documentId,
        content: "# v2",
        baseVersion: 1,
      },
    }),
  );
  expect(updated.version).toBe(2);

  const c2 = await connectClient(daemon);
  await c2.agent.request(methods.agent.session.resume, {
    sessionId,
    cwd: dir,
    replayFrom: { type: "start" },
  });
  await until(
    () =>
      c2.seen.some(
        (u) => (u.update as { sessionUpdate?: string }).sessionUpdate === "replay_complete",
      ),
    "replay_complete after resume",
  );

  const docUpdates = c2.seen
    .map((u) => u.update as Record<string, unknown>)
    .filter((u) => u.sessionUpdate === P.DOCUMENT_CHANGED);
  expect(docUpdates).toEqual([
    {
      sessionUpdate: P.DOCUMENT_CHANGED,
      documentId: created.documentId as string,
      title: "Replay Spec",
      version: 1,
      kind: "created",
    },
    {
      sessionUpdate: P.DOCUMENT_CHANGED,
      documentId: created.documentId as string,
      title: "Replay Spec",
      version: 2,
      kind: "updated",
    },
  ]);
});

test("document notification persists even when session is not yet loaded in memory", async () => {
  const { ConnectorService } = await import("../src/connectors/service.ts");
  const store = new InMemoryDocumentStore();
  const { daemon: firstDaemon } = await start({ mcpHttp: true, documentStore: store });
  const c1 = await connectClient(firstDaemon);
  const { sessionId } = await c1.agent.request(methods.agent.session.new, { cwd: dir });
  await firstDaemon.close();
  open.pop();

  // Restart daemon on the same dataDir: session exists on disk, NOT loaded in #sessions.
  const connectors = await ConnectorService.load(dir);
  const fake = fakeAgent({}, { mcpHttp: true });
  const restarted = await Daemon.start({
    dataDir: dir,
    agents: [fake.definition],
    connectors,
    documentStore: store,
  });
  open.push(restarted);

  const servers = (await connectors.serversFor(sessionId, dir, new Set())) as HttpMcpServer[];
  const docsServer = servers.find((s) => s.name === DOCUMENTS_SERVER_NAME);
  expect(docsServer).toBeDefined();

  const created = parseToolJson(
    await mcpCall(docsServer as HttpMcpServer, "tools/call", {
      name: "create_document",
      arguments: { title: "Unloaded Session Doc", content: "# v1" },
    }),
  );

  const c2 = await connectClient(restarted);
  await c2.agent.request(methods.agent.session.resume, {
    sessionId,
    cwd: dir,
    replayFrom: { type: "start" },
  });
  await until(
    () =>
      c2.seen.some(
        (u) => (u.update as { sessionUpdate?: string }).sessionUpdate === "replay_complete",
      ),
    "replay_complete after resume",
  );

  const docUpdates = c2.seen
    .map((u) => u.update as Record<string, unknown>)
    .filter((u) => u.sessionUpdate === P.DOCUMENT_CHANGED);
  expect(docUpdates).toEqual([
    {
      sessionUpdate: P.DOCUMENT_CHANGED,
      documentId: created.documentId as string,
      title: "Unloaded Session Doc",
      version: 1,
      kind: "created",
    },
  ]);
});
