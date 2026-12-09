import { expect, test } from "bun:test";
import {
  DOCUMENTS_CONNECTOR_ID,
  DOCUMENTS_SERVER_NAME,
  type DocumentChangeEvent,
  type DocumentsHost,
  handleDocumentsMcp,
} from "../src/connectors/documents-mcp.ts";
import {
  DOCUMENT_TITLE_MAX_LENGTH,
  type DocumentStore,
  DocumentStoreError,
} from "../src/documents/store.ts";
import { InMemoryDocumentStore } from "./document-store-fake.ts";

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

const setup = (store: DocumentStore = new InMemoryDocumentStore()) => {
  const events: DocumentChangeEvent[] = [];
  const host: DocumentsHost = {
    store,
    onChange: (event) => {
      events.push(event);
    },
  };
  return { store, host, events };
};

const rpc = async (
  host: DocumentsHost,
  sid: string,
  method: string,
  params?: Record<string, unknown>,
  id: string | number = 1,
): Promise<RpcResponse> => {
  const res = await handleDocumentsMcp(
    host,
    sid,
    new Request(`http://127.0.0.1/mcp/${DOCUMENTS_CONNECTOR_ID}`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as RpcResponse;
};

const callTool = (host: DocumentsHost, sid: string, name: string, args: Record<string, unknown>) =>
  rpc(host, sid, "tools/call", { name, arguments: args });

const parseToolJson = <T>(res: RpcResponse): T => {
  expect(res.error).toBeUndefined();
  expect(res.result?.isError).toBeUndefined();
  const text = res.result?.content?.[0]?.text;
  expect(typeof text).toBe("string");
  return JSON.parse(text as string) as T;
};

test("initialize returns instructions and tools/list exposes create, update, and read tools", async () => {
  const { host } = setup();

  const init = await rpc(host, "sess-1", "initialize", { protocolVersion: "2025-06-18" });
  expect(init.result?.serverInfo).toEqual({ name: DOCUMENTS_SERVER_NAME, version: "1" });
  expect(init.result?.protocolVersion).toBe("2025-06-18");
  expect(init.result?.capabilities).toEqual({ tools: {} });
  expect(init.result?.instructions).toBeTruthy();
  expect(init.result?.instructions?.toLowerCase()).toContain("artifact");
  expect(init.result?.instructions?.toLowerCase()).toContain("title");

  const listed = await rpc(host, "sess-1", "tools/list", {});
  const tools = listed.result?.tools ?? [];
  expect(tools.map((t) => t.name)).toEqual(["create_document", "update_document", "read_document"]);
  for (const tool of tools) {
    expect(tool.description.length).toBeGreaterThan(10);
    expect(tool.description.toLowerCase()).toContain("artifact");
  }
  const updateTool = tools.find((t) => t.name === "update_document");
  expect(updateTool?.inputSchema.required).toEqual(["documentId", "content", "baseVersion"]);
});

test("create_document returns documentId and version 1 with matching content and notifies host", async () => {
  const { host, events } = setup();
  const body = "# Report\n\nSummary of findings.\n";

  const createdRes = await callTool(host, "sess-1", "create_document", {
    title: "Q4 Report",
    content: body,
  });
  const created = parseToolJson<{ documentId: string; version: number; title: string }>(createdRes);
  expect(created.documentId.length).toBeGreaterThan(0);
  expect(created.version).toBe(1);
  expect(created.title).toBe("Q4 Report");

  const readRes = await callTool(host, "sess-1", "read_document", {
    documentId: created.documentId,
  });
  const doc = parseToolJson<{ title: string; version: number; content: string }>(readRes);
  expect(doc).toEqual({ title: "Q4 Report", version: 1, content: body });

  expect(events).toEqual([
    {
      sessionId: "sess-1",
      documentId: created.documentId,
      title: "Q4 Report",
      version: 1,
      kind: "created",
    },
  ]);
});

test("update_document with latest baseVersion produces version 2 while version 1 remains readable", async () => {
  const { host, events } = setup();
  const created = parseToolJson<{ documentId: string; version: number; title: string }>(
    await callTool(host, "sess-1", "create_document", {
      title: "Design Doc",
      content: "v1 content",
    }),
  );

  const updated = parseToolJson<{ documentId: string; version: number }>(
    await callTool(host, "sess-1", "update_document", {
      documentId: created.documentId,
      content: "v2 content",
      baseVersion: 1,
    }),
  );
  expect(updated).toEqual({ documentId: created.documentId, version: 2 });

  const latest = parseToolJson<{ title: string; version: number; content: string }>(
    await callTool(host, "sess-1", "read_document", { documentId: created.documentId }),
  );
  expect(latest).toEqual({ title: "Design Doc", version: 2, content: "v2 content" });

  const v1 = parseToolJson<{ title: string; version: number; content: string }>(
    await callTool(host, "sess-1", "read_document", {
      documentId: created.documentId,
      version: 1,
    }),
  );
  expect(v1).toEqual({ title: "Design Doc", version: 1, content: "v1 content" });

  expect(events).toEqual([
    {
      sessionId: "sess-1",
      documentId: created.documentId,
      title: "Design Doc",
      version: 1,
      kind: "created",
    },
    {
      sessionId: "sess-1",
      documentId: created.documentId,
      title: "Design Doc",
      version: 2,
      kind: "updated",
    },
  ]);
});

test("update_document with stale baseVersion is refused without modifying document or notifying", async () => {
  const { host, events } = setup();
  const created = parseToolJson<{ documentId: string }>(
    await callTool(host, "sess-1", "create_document", { title: "Plan", content: "v1" }),
  );
  await callTool(host, "sess-1", "update_document", {
    documentId: created.documentId,
    content: "v2",
    baseVersion: 1,
  });
  const eventsBefore = events.length;

  const stale = await callTool(host, "sess-1", "update_document", {
    documentId: created.documentId,
    content: "stale overwrite",
    baseVersion: 1,
  });
  expect(stale.result?.isError).toBe(true);
  expect(stale.result?.content?.[0]?.text).toContain("version 2");
  expect(events.length).toBe(eventsBefore);

  const current = parseToolJson<{ version: number; content: string }>(
    await callTool(host, "sess-1", "read_document", { documentId: created.documentId }),
  );
  expect(current.version).toBe(2);
  expect(current.content).toBe("v2");
});

test("another session cannot update or read a document it did not create", async () => {
  const { host, events } = setup();
  const created = parseToolJson<{ documentId: string }>(
    await callTool(host, "sess-a", "create_document", {
      title: "Private Notes",
      content: "original",
    }),
  );

  const readDenied = await callTool(host, "sess-b", "read_document", {
    documentId: created.documentId,
  });
  expect(readDenied.result?.isError).toBe(true);
  expect(readDenied.result?.content?.[0]?.text).toContain("another session");

  const updateDenied = await callTool(host, "sess-b", "update_document", {
    documentId: created.documentId,
    content: "tampered",
    baseVersion: 1,
  });
  expect(updateDenied.result?.isError).toBe(true);
  expect(updateDenied.result?.content?.[0]?.text).toContain("another session");

  expect(events).toHaveLength(1);
  const intact = parseToolJson<{ version: number; content: string }>(
    await callTool(host, "sess-a", "read_document", { documentId: created.documentId }),
  );
  expect(intact.version).toBe(1);
  expect(intact.content).toBe("original");
});

test("unavailable or unauthenticated store returns isError with reason and emits no notification", async () => {
  const store = new InMemoryDocumentStore({ failure: { code: "unauthenticated" } });
  const { host, events } = setup(store);

  const unauth = await callTool(host, "sess-1", "create_document", {
    title: "Doc",
    content: "body",
  });
  expect(unauth.result?.isError).toBe(true);
  expect(unauth.result?.content?.[0]?.text).toContain("Not signed in");
  expect(events).toEqual([]);

  store.setFailure({ code: "unavailable", message: "Cloud document service unreachable" });
  const down = await callTool(host, "sess-1", "create_document", {
    title: "Doc",
    content: "body",
  });
  expect(down.result?.isError).toBe(true);
  expect(down.result?.content?.[0]?.text).toContain("unreachable");
  expect(events).toEqual([]);
});

test("content exceeding maxContentBytes is rejected with the byte limit on create and update", async () => {
  const store = new InMemoryDocumentStore({ maxContentBytes: 12 });
  const { host, events } = setup(store);

  const tooBigCreate = await callTool(host, "sess-1", "create_document", {
    title: "Large",
    content: "0123456789abc",
  });
  expect(tooBigCreate.result?.isError).toBe(true);
  expect(tooBigCreate.result?.content?.[0]?.text).toContain("12");
  expect(events).toEqual([]);

  const created = parseToolJson<{ documentId: string }>(
    await callTool(host, "sess-1", "create_document", {
      title: "Small",
      content: "0123456789",
    }),
  );

  const tooBigUpdate = await callTool(host, "sess-1", "update_document", {
    documentId: created.documentId,
    content: "你好世界!",
    baseVersion: 1,
  });
  expect(tooBigUpdate.result?.isError).toBe(true);
  expect(tooBigUpdate.result?.content?.[0]?.text).toContain("12");
  expect(events).toHaveLength(1);
});

test("invalid arguments and HTTP/JSON-RPC edge cases are handled cleanly", async () => {
  const { host, events } = setup();

  const emptyTitle = await callTool(host, "sess-1", "create_document", {
    title: "   ",
    content: "ok",
  });
  expect(emptyTitle.result?.isError).toBe(true);

  const longTitle = await callTool(host, "sess-1", "create_document", {
    title: "a".repeat(DOCUMENT_TITLE_MAX_LENGTH + 1),
    content: "ok",
  });
  expect(longTitle.result?.isError).toBe(true);

  const badBaseVersion = await callTool(host, "sess-1", "update_document", {
    documentId: "doc-1",
    content: "ok",
    baseVersion: 0,
  });
  expect(badBaseVersion.result?.isError).toBe(true);
  expect(events).toEqual([]);

  const unknownTool = await callTool(host, "sess-1", "delete_document", {});
  expect(unknownTool.error?.code).toBe(-32602);

  const del = await handleDocumentsMcp(
    host,
    "sess-1",
    new Request("http://127.0.0.1/mcp/cycle-documents", { method: "DELETE" }),
  );
  expect(del.status).toBe(204);

  const get = await handleDocumentsMcp(
    host,
    "sess-1",
    new Request("http://127.0.0.1/mcp/cycle-documents", { method: "GET" }),
  );
  expect(get.status).toBe(405);

  const notif = await handleDocumentsMcp(
    host,
    "sess-1",
    new Request("http://127.0.0.1/mcp/cycle-documents", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }),
  );
  expect(notif.status).toBe(202);

  const batch = await handleDocumentsMcp(
    host,
    "sess-1",
    new Request("http://127.0.0.1/mcp/cycle-documents", {
      method: "POST",
      body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]),
    }),
  );
  expect(((await batch.json()) as RpcResponse).error?.code).toBe(-32600);
});

test("connector enforces size cap and ownership on read and update even against a minimal store", async () => {
  let updateCalled = false;
  const minimalStore: DocumentStore = {
    maxContentBytes: 5,
    create: async () => {
      throw new Error("should not reach store when over size cap");
    },
    update: async () => {
      updateCalled = true;
      throw new DocumentStoreError("unavailable", "");
    },
    read: async () => ({
      documentId: "doc-x",
      title: "Other",
      version: 1,
      content: "secret",
      createdBySessionId: "sess-other",
    }),
    list: async () => [],
    versions: async () => [],
  };
  const { host } = setup(minimalStore);

  const oversized = await callTool(host, "sess-1", "create_document", {
    title: "Too Big",
    content: "123456",
  });
  expect(oversized.result?.isError).toBe(true);
  expect(oversized.result?.content?.[0]?.text).toContain("Artifact content");
  expect(oversized.result?.content?.[0]?.text).toContain("5");

  const leakedRead = await callTool(host, "sess-1", "read_document", { documentId: "doc-x" });
  expect(leakedRead.result?.isError).toBe(true);
  expect(leakedRead.result?.content?.[0]?.text).toContain("Artifact doc-x");
  expect(leakedRead.result?.content?.[0]?.text).toContain("another session");

  const hijackedUpdate = await callTool(host, "sess-1", "update_document", {
    documentId: "doc-x",
    content: "ok",
    baseVersion: 1,
  });
  expect(hijackedUpdate.result?.isError).toBe(true);
  expect(hijackedUpdate.result?.content?.[0]?.text).toContain("Artifact doc-x");
  expect(hijackedUpdate.result?.content?.[0]?.text).toContain("another session");
  expect(updateCalled).toBe(false);
});
