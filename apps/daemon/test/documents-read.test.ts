import { expect, test } from "bun:test";
import { join } from "node:path";
import { CycleClient, connectUnix } from "@cycle/client";
import * as P from "@cycle/protocol";
import { Daemon, listenUnix } from "../src/index.ts";
import { connectClient } from "./client.ts";
import { InMemoryDocumentStore } from "./document-store-fake.ts";
import { fakeAgent } from "./fake-agent.ts";
import { daemonHarness } from "./support.ts";

let dir: string;
const open = daemonHarness<Daemon>((made) => {
  dir = made;
});

const start = async (documentStore?: InMemoryDocumentStore) => {
  const daemon = await Daemon.start({
    dataDir: dir,
    agents: [fakeAgent().definition],
    ...(documentStore ? { documentStore } : {}),
  });
  open.push(daemon);
  const c = await connectClient(daemon);
  const read = (params: P.ParamsOf<typeof P.documentsRead>) =>
    c.agent.request(
      P.documentsRead.name as never,
      params as never,
    ) as Promise<P.DocumentReadResult>;
  const list = (params: P.ParamsOf<typeof P.documentsList>) =>
    c.agent.request(
      P.documentsList.name as never,
      params as never,
    ) as Promise<P.DocumentListResult>;
  return { daemon, c, read, list };
};

const rpcErrorOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    const e = error as { code?: number; message?: string; data?: { reason?: string } };
    return { code: e.code, message: e.message, reason: e.data?.reason };
  }
  return "no error";
};

test("documents/read returns latest version by default, specific version when requested, and not_found for missing id or version", async () => {
  let tick = Date.UTC(2026, 11, 8, 9, 0, 0);
  const store = new InMemoryDocumentStore({
    now: () => {
      tick += 60_000;
      return new Date(tick);
    },
  });
  const created = await store.create({
    sessionId: "sess-1",
    projectKey: "PROJ-A",
    path: "docs/plan.md",
    title: "Plan",
    content: "# Plan v1\n",
  });
  await store.update({
    sessionId: "sess-1",
    documentId: created.documentId,
    content: "# Plan v2\n",
    baseVersion: 1,
  });

  const { read } = await start(store);

  const latest = await read({ documentId: created.documentId });
  expect(latest).toEqual({
    documentId: created.documentId,
    title: "Plan",
    path: "docs/plan.md",
    version: 2,
    latestVersion: 2,
    content: "# Plan v2\n",
    updatedAt: "2026-12-08T09:02:00.000Z",
  });

  const v1 = await read({ documentId: created.documentId, version: 1 });
  expect(v1).toEqual({
    documentId: created.documentId,
    title: "Plan",
    path: "docs/plan.md",
    version: 1,
    latestVersion: 2,
    content: "# Plan v1\n",
    updatedAt: "2026-12-08T09:02:00.000Z",
  });

  const missingDoc = await rpcErrorOf(() => read({ documentId: "doc-missing" }));
  expect(missingDoc).toMatchObject({ code: -32002, reason: "not_found" });

  const missingVer = await rpcErrorOf(() => read({ documentId: created.documentId, version: 99 }));
  expect(missingVer).toMatchObject({ code: -32002, reason: "not_found" });
});

test("documents/list returns project documents newest first and excludes other projects", async () => {
  let tick = Date.UTC(2026, 11, 8, 10, 0, 0);
  const store = new InMemoryDocumentStore({
    now: () => {
      tick += 60_000;
      return new Date(tick);
    },
  });
  const a = await store.create({
    sessionId: "sess-1",
    projectKey: "PROJ-A",
    path: "docs/alpha.md",
    title: "Alpha",
    content: "a1",
  });
  await store.create({
    sessionId: "sess-2",
    projectKey: "PROJ-B",
    path: "docs/other.md",
    title: "Other",
    content: "other",
  });
  const b = await store.create({
    sessionId: "sess-1",
    projectKey: "PROJ-A",
    path: "docs/beta.md",
    title: "Beta",
    content: "b1",
  });
  await store.update({
    sessionId: "sess-1",
    documentId: a.documentId,
    content: "a2",
    baseVersion: 1,
  });

  const { list } = await start(store);

  const projA = await list({ projectKey: "PROJ-A" });
  expect(projA).toEqual({
    documents: [
      {
        documentId: a.documentId,
        title: "Alpha",
        path: "docs/alpha.md",
        latestVersion: 2,
        updatedAt: "2026-12-08T10:04:00.000Z",
      },
      {
        documentId: b.documentId,
        title: "Beta",
        path: "docs/beta.md",
        latestVersion: 1,
        updatedAt: "2026-12-08T10:03:00.000Z",
      },
    ],
  });

  const projB = await list({ projectKey: "PROJ-B" });
  expect(projB.documents.map((d) => d.title)).toEqual(["Other"]);

  const empty = await list({ projectKey: "PROJ-NONE" });
  expect(empty).toEqual({ documents: [] });
});

test("both methods return typed not_configured error when no document store is configured", async () => {
  const { read, list } = await start();

  const readErr = await rpcErrorOf(() => read({ documentId: "doc-1" }));
  expect(readErr).toMatchObject({ reason: "not_configured" });
  expect(typeof (readErr as { message?: string }).message).toBe("string");

  const listErr = await rpcErrorOf(() => list({ projectKey: "PROJ-A" }));
  expect(listErr).toMatchObject({ reason: "not_configured" });
  expect(typeof (listErr as { message?: string }).message).toBe("string");
});

test("both methods return typed unavailable and unauthenticated errors when store fails", async () => {
  const store = new InMemoryDocumentStore({
    failure: { code: "unavailable", message: "cloud offline" },
  });
  const { read, list } = await start(store);

  expect(await rpcErrorOf(() => read({ documentId: "doc-1" }))).toMatchObject({
    reason: "unavailable",
    message: "cloud offline",
  });
  expect(await rpcErrorOf(() => list({ projectKey: "PROJ-A" }))).toMatchObject({
    reason: "unavailable",
    message: "cloud offline",
  });

  store.setFailure({ code: "unauthenticated", message: "sign in required" });
  expect(await rpcErrorOf(() => read({ documentId: "doc-1" }))).toMatchObject({
    reason: "unauthenticated",
    message: "sign in required",
  });
  expect(await rpcErrorOf(() => list({ projectKey: "PROJ-A" }))).toMatchObject({
    reason: "unauthenticated",
    message: "sign in required",
  });
});

test("CycleClient bindings readDocument and listDocuments call the daemon methods", async () => {
  const store = new InMemoryDocumentStore();
  const created = await store.create({
    sessionId: "sess-1",
    projectKey: "PROJ-C",
    path: "docs/client.md",
    title: "Client Doc",
    content: "v1",
  });
  await store.update({
    sessionId: "sess-1",
    documentId: created.documentId,
    content: "v2",
    baseVersion: 1,
  });

  const daemon = await Daemon.start({
    dataDir: dir,
    agents: [fakeAgent().definition],
    documentStore: store,
  });
  open.push(daemon);

  const socket = join(dir, "docs.sock");
  const server = await listenUnix({
    path: socket,
    onConnection: ({ stream }) => void daemon.accept(stream),
  });
  const client = new CycleClient({ connect: () => connectUnix(socket) });
  try {
    await client.start();
    const listed = await client.listDocuments("PROJ-C");
    expect(listed.documents).toHaveLength(1);
    expect(listed.documents[0]?.documentId).toBe(created.documentId);

    const latest = await client.readDocument(created.documentId);
    expect(latest.version).toBe(2);
    expect(latest.content).toBe("v2");

    const historic = await client.readDocument(created.documentId, 1);
    expect(historic.version).toBe(1);
    expect(historic.content).toBe("v1");
  } finally {
    await client.close();
    server.close();
  }
});

test("readDocument rejects missing timestamps instead of inventing epoch, clamps/fallbacks titles, and avoids extra versions call when snapshot is complete", async () => {
  const { readDocument, listDocuments } = await import("../src/documents/methods.ts");
  const baseStore = new InMemoryDocumentStore();
  let versionsCalls = 0;

  // 1. Complete snapshot avoids extra versions() round trip and clamps/fallbacks title.
  const completeStore = {
    maxContentBytes: baseStore.maxContentBytes,
    create: baseStore.create.bind(baseStore),
    update: baseStore.update.bind(baseStore),
    read: async () => ({
      documentId: "doc-long",
      title: "x".repeat(300),
      version: 2,
      latestVersion: 2,
      path: "docs/long.md",
      updatedAt: "2026-12-08T11:00:00.000Z",
      content: "# hi",
      createdBySessionId: "s1",
    }),
    list: async () => [
      {
        documentId: "doc-empty-title",
        title: "   ",
        path: "docs/.md",
        latestVersion: 1,
        updatedAt: "2026-12-08T11:00:00.000Z",
      },
      {
        documentId: "doc-long-title",
        title: "y".repeat(300),
        path: "docs/y.md",
        latestVersion: 1,
        updatedAt: "2026-12-08T10:00:00.000Z",
      },
    ],
    versions: async () => {
      versionsCalls++;
      return [];
    },
  };

  const readRes = await readDocument(completeStore, { documentId: "doc-long" });
  expect(versionsCalls).toBe(0);
  expect(readRes.title.length).toBe(255);
  expect(readRes.path).toBe("docs/long.md");
  expect(readRes.latestVersion).toBe(2);
  expect(readRes.updatedAt).toBe("2026-12-08T11:00:00.000Z");

  const listRes = await listDocuments(completeStore, { projectKey: "PROJ" });
  expect(P.DocumentListResultSchema.safeParse(listRes).success).toBe(true);
  expect(listRes.documents[0]?.title).toBe("doc-empty-title");
  expect(listRes.documents[1]?.title.length).toBe(255);

  // 2. Document with no versions and no snapshot updatedAt fails instead of inventing 1970 epoch.
  const noVersionsStore = {
    ...completeStore,
    read: async () => ({
      documentId: "doc-empty-ver",
      title: "Empty",
      version: 1,
      content: "",
      createdBySessionId: "s1",
    }),
    versions: async () => [],
  };
  const err = await rpcErrorOf(() =>
    readDocument(noVersionsStore, { documentId: "doc-empty-ver" }),
  );
  expect(err).toMatchObject({ reason: "unavailable" });
});

test("review companion files are hidden from documents/list, documents/read, and MCP document tools", async () => {
  const { handleDocumentsMcp } = await import("../src/connectors/documents-mcp.ts");
  const store = new InMemoryDocumentStore();
  const main = await store.create({
    sessionId: "sess-1",
    projectKey: "PROJ-A",
    path: "docs/plan.md",
    title: "Plan",
    content: "# Plan\n",
  });
  const companion = await store.create({
    sessionId: "sess-1",
    projectKey: "PROJ-A",
    path: "docs/plan.md.review.yaml",
    title: "plan.md.review.yaml",
    content: "mrsf_version: '1.0'\ndocument: plan.md\ncomments: []\n",
  });

  const { read, list } = await start(store);
  const listed = await list({ projectKey: "PROJ-A" });
  expect(listed.documents.map((d) => d.documentId)).toEqual([main.documentId]);

  const readCompanion = await rpcErrorOf(() => read({ documentId: companion.documentId }));
  expect(readCompanion).toMatchObject({ code: -32002, reason: "not_found" });

  const mcpCall = async (name: string, args: Record<string, unknown>) => {
    const res = await handleDocumentsMcp(
      { store },
      "sess-1",
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
    );
    return (await res.json()) as { result: { isError?: boolean; content: [{ text: string }] } };
  };

  const mcpRead = await mcpCall("read_document", { documentId: companion.documentId });
  expect(mcpRead.result.isError).toBe(true);
  expect(mcpRead.result.content[0].text).toContain("not found");

  const mcpUpdate = await mcpCall("update_document", {
    documentId: companion.documentId,
    content: "tampered",
    baseVersion: 1,
  });
  expect(mcpUpdate.result.isError).toBe(true);
  expect(mcpUpdate.result.content[0].text).toContain("not found");
});
