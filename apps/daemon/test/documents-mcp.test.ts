import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk/experimental/v2";
import * as P from "@cycle/protocol";
import { CloudDocumentStore } from "../src/cloud-document-store.ts";
import {
  DOCUMENTS_CONNECTOR_ID,
  DOCUMENTS_SERVER_NAME,
  type DocumentChangeEvent,
  type DocumentsHost,
  handleDocumentsMcp,
} from "../src/connectors/documents-mcp.ts";
import { ConnectorService } from "../src/connectors/service.ts";
import { Docs } from "../src/docs.ts";
import { documentStoreDocAdapter } from "../src/documents/doc-adapter.ts";
import { readDocument } from "../src/documents/methods.ts";
import {
  type CloudProjectEntry,
  DocumentProjectResolver,
} from "../src/documents/project-resolver.ts";
import {
  DOCUMENT_TITLE_MAX_LENGTH,
  type DocumentStore,
  DocumentStoreError,
} from "../src/documents/store.ts";
import { gitEnv } from "../src/git.ts";
import { Daemon } from "../src/index.ts";
import { connectClient, until } from "./client.ts";
import { InMemoryDocumentStore } from "./document-store-fake.ts";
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

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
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

type FakeGatewayOpts = {
  token: string;
  projects?: CloudProjectEntry[];
  failProjects?: "http503" | "hang";
};

const startFakeGateway = (opts: FakeGatewayOpts) => {
  let projectsFetchCount = 0;
  let nextDocId = 1;
  const docs = new Map<
    string,
    {
      id: string;
      projectKey: string;
      path: string;
      versions: Array<{
        documentId: string;
        version: number;
        size: number;
        sha256: string;
        contentType: string;
        createdBy: string;
        sessionId: string | null;
        createdAt: string;
        via: string;
        content: string;
      }>;
    }
  >();
  const createdInProjects: string[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (req.headers.get("authorization") !== `Bearer ${opts.token}`) {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      if (url.pathname === "/v1/projects" && req.method === "GET") {
        projectsFetchCount += 1;
        if (opts.failProjects === "http503") {
          return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
        }
        if (opts.failProjects === "hang") {
          await new Promise<void>((resolve) => {
            req.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          return new Response(null, { status: 499 });
        }
        return Response.json({ projects: opts.projects ?? [] });
      }
      const collectionMatch = /^\/v1\/projects\/([^/]+)\/documents$/.exec(url.pathname);
      if (collectionMatch && req.method === "GET") {
        const projectKey = decodeURIComponent(collectionMatch[1] as string);
        const documents = [...docs.values()]
          .filter((doc) => doc.projectKey === projectKey)
          .map((doc) => {
            const first = doc.versions[0];
            const latest = doc.versions[doc.versions.length - 1];
            return {
              id: doc.id,
              projectKey: doc.projectKey,
              path: doc.path,
              createdBy: "user-1",
              createdAt: first?.createdAt ?? new Date().toISOString(),
              updatedAt: latest?.createdAt ?? new Date().toISOString(),
              latestVersion: doc.versions.length,
            };
          });
        return Response.json({ documents });
      }
      if (collectionMatch && req.method === "POST") {
        const projectKey = decodeURIComponent(collectionMatch[1] as string);
        const body = (await req.json()) as {
          path: string;
          content: string;
          contentType: string;
          sessionId?: string;
          via?: string;
        };
        const id = `doc-${nextDocId++}`;
        const version = {
          documentId: id,
          version: 1,
          size: Buffer.byteLength(body.content, "utf8"),
          sha256: "deadbeef",
          contentType: body.contentType,
          createdBy: "user-1",
          sessionId: body.sessionId ?? null,
          createdAt: new Date().toISOString(),
          via: body.via ?? "daemon",
          content: body.content,
        };
        docs.set(id, { id, projectKey, path: body.path, versions: [version] });
        createdInProjects.push(projectKey);
        return Response.json(
          {
            document: {
              id,
              projectKey,
              path: body.path,
              createdBy: "user-1",
              createdAt: version.createdAt,
              latestVersion: 1,
            },
            version,
          },
          { status: 201 },
        );
      }
      const versionsMatch = /^\/v1\/projects\/([^/]+)\/documents\/([^/]+)\/versions$/.exec(
        url.pathname,
      );
      if (versionsMatch && req.method === "POST") {
        const id = decodeURIComponent(versionsMatch[2] as string);
        const doc = docs.get(id);
        if (!doc) return Response.json({ error: "not_found" }, { status: 404 });
        const body = (await req.json()) as {
          baseVersion: number;
          content: string;
          contentType: string;
          sessionId?: string;
          via?: string;
        };
        const nextVer = doc.versions.length + 1;
        const version = {
          documentId: id,
          version: nextVer,
          size: Buffer.byteLength(body.content, "utf8"),
          sha256: "deadbeef",
          contentType: body.contentType,
          createdBy: "user-1",
          sessionId: body.sessionId ?? null,
          createdAt: new Date().toISOString(),
          via: body.via ?? "daemon",
          content: body.content,
        };
        doc.versions.push(version);
        return Response.json(
          {
            document: {
              id,
              projectKey: doc.projectKey,
              path: doc.path,
              createdBy: "user-1",
              createdAt: version.createdAt,
              latestVersion: nextVer,
            },
            version,
          },
          { status: 201 },
        );
      }
      const itemMatch = /^\/v1\/projects\/([^/]+)\/documents\/([^/]+)$/.exec(url.pathname);
      if (itemMatch && req.method === "GET") {
        const projectKey = decodeURIComponent(itemMatch[1] as string);
        const id = decodeURIComponent(itemMatch[2] as string);
        const doc = docs.get(id);
        if (!doc || doc.projectKey !== projectKey) {
          return Response.json({ error: "not_found" }, { status: 404 });
        }
        const version = doc.versions[doc.versions.length - 1];
        if (!version) return Response.json({ error: "not_found" }, { status: 404 });
        return Response.json({
          document: {
            id,
            projectKey: doc.projectKey,
            path: doc.path,
            createdBy: "user-1",
            createdAt: version.createdAt,
            latestVersion: doc.versions.length,
          },
          version,
          encoding: "utf8",
          content: version.content,
        });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    get projectsFetchCount() {
      return projectsFetchCount;
    },
    createdInProjects,
    stop: () => {
      server.stop(true);
    },
  };
};

type HttpMcpServer = {
  type: "http";
  name: string;
  url: string;
  headers: { name: string; value: string }[];
};

const findDocsServer = (record: Record<string, unknown> | undefined): HttpMcpServer | undefined =>
  ((record?.mcpServers as HttpMcpServer[] | undefined) ?? []).find(
    (s) => typeof s === "object" && s !== null && s.name === DOCUMENTS_SERVER_NAME,
  );

const callHttpMcpTool = async (
  server: HttpMcpServer,
  name: string,
  args: Record<string, unknown>,
) => {
  const headers = Object.fromEntries(server.headers.map((h) => [h.name, h.value]));
  const res = await fetch(server.url, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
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

test("project list is reused within a session across connector exposure and document tool calls", async () => {
  const token = "cyc_gw_reuse_token";
  const gw = startFakeGateway({
    token,
    projects: [
      {
        key: "infra.CYC",
        name: "Cycle",
        repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
      },
    ],
  });
  cleanups.push(gw.stop);

  const dataDir = await mkdtemp(join(tmpdir(), "cycle-docs-mcp-reuse-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const repoDir = join(dataDir, "cycle-repo");
  await initGitRepo(repoDir, "https://github.com/OhMyJames/cycle.git");

  const fake = fakeAgent({}, { mcpHttp: true });
  const daemon = await Daemon.start({
    dataDir,
    agents: [fake.definition],
  });
  cleanups.push(() => daemon.close());

  const c = await connectClient(daemon);
  await c.agent.request(P.gatewaySet.name as `_${string}`, {
    baseUrl: gw.baseUrl,
    token,
    userId: "user-1",
    label: "desktop",
  });
  await c.agent.request(P.trustSet.name as `_${string}`, {
    path: repoDir,
    trusted: true,
  });

  await c.agent.request(methods.agent.session.new, { cwd: repoDir });
  const docsServer = findDocsServer(fake.log.news[0]);
  expect(docsServer).toBeDefined();
  expect(gw.projectsFetchCount).toBe(1);

  const first = parseToolJson<{ documentId: string; version: number }>(
    await callHttpMcpTool(docsServer as HttpMcpServer, "create_document", {
      title: "First Doc",
      content: "# v1",
    }),
  );
  expect(first.version).toBe(1);

  const updated = parseToolJson<{ documentId: string; version: number }>(
    await callHttpMcpTool(docsServer as HttpMcpServer, "update_document", {
      documentId: first.documentId,
      content: "# v2",
      baseVersion: 1,
    }),
  );
  expect(updated.version).toBe(2);

  const second = parseToolJson<{ documentId: string; version: number }>(
    await callHttpMcpTool(docsServer as HttpMcpServer, "create_document", {
      title: "Second Doc",
      content: "# another",
    }),
  );
  expect(second.version).toBe(1);
  expect(gw.projectsFetchCount).toBe(1);
  expect(gw.createdInProjects).toEqual(["infra.CYC", "infra.CYC"]);
});

test("connector is absent without error when neither repo match nor config exists, and session still runs", async () => {
  const token = "cyc_gw_no_match_token";
  const gw = startFakeGateway({
    token,
    projects: [
      {
        key: "infra.CYC",
        name: "Cycle",
        repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
      },
    ],
  });
  cleanups.push(gw.stop);

  const dataDir = await mkdtemp(join(tmpdir(), "cycle-docs-mcp-nomatch-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const unmatchedRepo = join(dataDir, "unmatched-repo");
  await initGitRepo(unmatchedRepo, "https://github.com/other/repo.git");

  const fake = fakeAgent({}, { mcpHttp: true });
  const daemon = await Daemon.start({
    dataDir,
    agents: [fake.definition],
  });
  cleanups.push(() => daemon.close());

  const c = await connectClient(daemon);
  await c.agent.request(P.gatewaySet.name as `_${string}`, {
    baseUrl: gw.baseUrl,
    token,
    userId: "user-1",
    label: "desktop",
  });
  await c.agent.request(P.trustSet.name as `_${string}`, {
    path: unmatchedRepo,
    trusted: true,
  });

  const { sessionId } = await c.agent.request(methods.agent.session.new, { cwd: unmatchedRepo });
  expect(findDocsServer(fake.log.news[0])).toBeUndefined();
  expect(gw.projectsFetchCount).toBe(1);

  await c.agent.request(methods.agent.session.resume, { sessionId, cwd: unmatchedRepo });
  await c.agent.request(methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: "text", text: "hello" }],
  });
  await until(() => c.ended() >= 1, "prompt to complete normally");
  expect(fake.log.prompts).toEqual(["hello"]);
});

test("project-list fetch failure counts as no-match: falls back to config when set, omits connector when unset, session runs normally", async () => {
  const token = "cyc_gw_fail_list_token";
  const gw = startFakeGateway({
    token,
    failProjects: "http503",
  });
  cleanups.push(gw.stop);

  const dataDirNoCfg = await mkdtemp(join(tmpdir(), "cycle-docs-mcp-fail-nocfg-"));
  cleanups.push(() => rm(dataDirNoCfg, { recursive: true, force: true }));
  const repoDir1 = join(dataDirNoCfg, "repo");
  await initGitRepo(repoDir1, "https://github.com/OhMyJames/cycle.git");

  const fakeNoCfg = fakeAgent({}, { mcpHttp: true });
  const daemonNoCfg = await Daemon.start({
    dataDir: dataDirNoCfg,
    agents: [fakeNoCfg.definition],
  });
  cleanups.push(() => daemonNoCfg.close());

  const c1 = await connectClient(daemonNoCfg);
  await c1.agent.request(P.gatewaySet.name as `_${string}`, {
    baseUrl: gw.baseUrl,
    token,
    userId: "user-1",
    label: "desktop",
  });
  await c1.agent.request(P.trustSet.name as `_${string}`, {
    path: repoDir1,
    trusted: true,
  });

  const { sessionId } = await c1.agent.request(methods.agent.session.new, { cwd: repoDir1 });
  expect(findDocsServer(fakeNoCfg.log.news[0])).toBeUndefined();
  expect(gw.projectsFetchCount).toBe(1);

  // Second session within negative-cache window makes no new /v1/projects request.
  await c1.agent.request(methods.agent.session.new, { cwd: repoDir1 });
  expect(findDocsServer(fakeNoCfg.log.news[1])).toBeUndefined();
  expect(gw.projectsFetchCount).toBe(1);

  await c1.agent.request(methods.agent.session.resume, { sessionId, cwd: repoDir1 });
  await c1.agent.request(methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: "text", text: "still works" }],
  });
  await until(
    () => c1.ended() >= 1,
    "prompt to complete normally after project-list fetch failure",
  );
  expect(fakeNoCfg.log.prompts).toEqual(["still works"]);

  const dataDirWithCfg = await mkdtemp(join(tmpdir(), "cycle-docs-mcp-fail-cfg-"));
  cleanups.push(() => rm(dataDirWithCfg, { recursive: true, force: true }));
  const repoDir2 = join(dataDirWithCfg, "repo");
  await initGitRepo(repoDir2, "https://github.com/OhMyJames/cycle.git");

  const fakeWithCfg = fakeAgent({}, { mcpHttp: true });
  const daemonWithCfg = await Daemon.start({
    dataDir: dataDirWithCfg,
    agents: [fakeWithCfg.definition],
    documentProjectKey: "cfg.FALLBACK",
  });
  cleanups.push(() => daemonWithCfg.close());

  const c2 = await connectClient(daemonWithCfg);
  await c2.agent.request(P.gatewaySet.name as `_${string}`, {
    baseUrl: gw.baseUrl,
    token,
    userId: "user-1",
    label: "desktop",
  });
  await c2.agent.request(P.trustSet.name as `_${string}`, {
    path: repoDir2,
    trusted: true,
  });

  await c2.agent.request(methods.agent.session.new, { cwd: repoDir2 });
  const fallbackServer = findDocsServer(fakeWithCfg.log.news[0]);
  expect(fallbackServer).toBeDefined();
  expect(gw.projectsFetchCount).toBe(2);

  const created = parseToolJson<{ documentId: string; version: number }>(
    await callHttpMcpTool(fallbackServer as HttpMcpServer, "create_document", {
      title: "Fallback Doc",
      content: "# ok",
    }),
  );
  expect(created.version).toBe(1);
  expect(gw.createdInProjects).toEqual(["cfg.FALLBACK"]);
});

test("ConnectorService gates documents exposure asynchronously, bounds slow gateway by timeout, and swallows canExpose errors", async () => {
  const token = "cyc_gw_slow_token";
  const gw = startFakeGateway({
    token,
    failProjects: "hang",
  });
  cleanups.push(gw.stop);

  const dataDir = await mkdtemp(join(tmpdir(), "cycle-docs-mcp-slow-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const repoDir = join(dataDir, "repo");
  await initGitRepo(repoDir, "https://github.com/OhMyJames/cycle.git");

  const resolver = new DocumentProjectResolver({
    baseUrl: gw.baseUrl,
    getToken: () => token,
    timeoutMs: 60,
    trusts: () => true,
  });
  const store = new CloudDocumentStore({
    baseUrl: gw.baseUrl,
    getToken: () => token,
    projectResolver: resolver,
  });

  const service = await ConnectorService.load(dataDir);
  cleanups.push(() => service.close());

  service.useDocuments({
    store,
    canExpose: async (_sid, cwd) => (await resolver.resolve({ cwd })) !== undefined,
  });

  const startedAt = Date.now();
  const servers = await service.serversFor("sess-slow", repoDir, new Set());
  const elapsedMs = Date.now() - startedAt;
  expect(servers).toEqual([]);
  expect(elapsedMs).toBeLessThan(2_000);
  expect(gw.projectsFetchCount).toBe(1);

  // Timed-out fetch is negative-cached: a second session makes no new request.
  const secondStartedAt = Date.now();
  const secondServers = await service.serversFor("sess-slow-2", repoDir, new Set());
  expect(secondServers).toEqual([]);
  expect(Date.now() - secondStartedAt).toBeLessThan(500);
  expect(gw.projectsFetchCount).toBe(1);

  service.useDocuments({
    store,
    canExpose: async () => {
      throw new Error("boom");
    },
  });
  const afterThrow = await service.serversFor("sess-err", repoDir, new Set());
  expect(afterThrow).toEqual([]);
});

test("later session resolves matched project after an earlier transient project-list fetch failure once negative cache expires", async () => {
  const token = "cyc_gw_transient_token";
  let nowMs = 10_000;
  let failNext = true;
  const gw = startFakeGateway({
    token,
    projects: [
      {
        key: "infra.CYC",
        name: "Cycle",
        repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
      },
    ],
  });
  cleanups.push(gw.stop);

  // Wrap gateway with a transient 503 proxy on the first /v1/projects call.
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/projects" && failNext) {
        failNext = false;
        return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
      }
      return fetch(`${gw.baseUrl}${url.pathname}${url.search}`, {
        method: req.method,
        headers: req.headers,
        ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: await req.arrayBuffer() }),
      });
    },
  });
  cleanups.push(() => proxy.stop(true));

  const dataDir = await mkdtemp(join(tmpdir(), "cycle-docs-mcp-transient-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const repoDir = join(dataDir, "repo");
  await initGitRepo(repoDir, "https://github.com/OhMyJames/cycle.git");

  const fake = fakeAgent({}, { mcpHttp: true });
  const daemon = await Daemon.start({
    dataDir,
    agents: [fake.definition],
    now: () => nowMs,
  });
  cleanups.push(() => daemon.close());

  const c = await connectClient(daemon);
  await c.agent.request(P.gatewaySet.name as `_${string}`, {
    baseUrl: `http://127.0.0.1:${proxy.port}`,
    token,
    userId: "user-1",
    label: "desktop",
  });
  await c.agent.request(P.trustSet.name as `_${string}`, {
    path: repoDir,
    trusted: true,
  });

  // First session hits transient 503 -> no connector exposed.
  await c.agent.request(methods.agent.session.new, { cwd: repoDir });
  expect(findDocsServer(fake.log.news[0])).toBeUndefined();

  // Advance past short negative cache TTL; second session retries and gets the connector.
  nowMs += 20_000;
  await c.agent.request(methods.agent.session.new, { cwd: repoDir });
  const docsServer = findDocsServer(fake.log.news[1]);
  expect(docsServer).toBeDefined();
  const created = parseToolJson<{ documentId: string; version: number }>(
    await callHttpMcpTool(docsServer as HttpMcpServer, "create_document", {
      title: "Recovered",
      content: "# ok",
    }),
  );
  expect(created.version).toBe(1);
  expect(gw.createdInProjects).toEqual(["infra.CYC"]);
});

test("ConnectorService.serversFor does not register a session released or closed while canExpose is pending", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cycle-docs-mcp-race-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

  const service = await ConnectorService.load(dataDir);
  cleanups.push(() => service.close());

  const resolvers: Array<(ok: boolean) => void> = [];
  service.useDocuments({
    store: new InMemoryDocumentStore(),
    canExpose: () =>
      new Promise<boolean>((resolve) => {
        resolvers.push(resolve);
      }),
  });

  const pendingRelease = service.serversFor("sess-released", dataDir, new Set());
  await until(() => resolvers.length === 1, "canExpose to start");
  service.release("sess-released");
  resolvers.shift()?.(true);
  expect(await pendingRelease).toEqual([]);

  const pendingClose = service.serversFor("sess-closed", dataDir, new Set());
  await until(() => resolvers.length === 1, "canExpose to start before close");
  service.close();
  resolvers.shift()?.(true);
  expect(await pendingClose).toEqual([]);
});

test("session reuses project resolved at exposure across document calls even after resolver TTL expires", async () => {
  const token = "cyc_gw_ttl_reuse_token";
  let nowMs = 10_000;
  let failProjectsAfterFirst = false;
  const gw = startFakeGateway({
    token,
    projects: [
      {
        key: "infra.CYC",
        name: "Cycle",
        repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
      },
    ],
  });
  cleanups.push(gw.stop);

  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/projects" && failProjectsAfterFirst) {
        return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
      }
      return fetch(`${gw.baseUrl}${url.pathname}${url.search}`, {
        method: req.method,
        headers: req.headers,
        ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: await req.arrayBuffer() }),
      });
    },
  });
  cleanups.push(() => proxy.stop(true));

  const dataDir = await mkdtemp(join(tmpdir(), "cycle-docs-mcp-ttl-reuse-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const repoDir = join(dataDir, "cycle-repo");
  await initGitRepo(repoDir, "https://github.com/OhMyJames/cycle.git");

  const fake = fakeAgent({}, { mcpHttp: true });
  const daemon = await Daemon.start({
    dataDir,
    agents: [fake.definition],
    now: () => nowMs,
  });
  cleanups.push(() => daemon.close());

  const c = await connectClient(daemon);
  await c.agent.request(P.gatewaySet.name as `_${string}`, {
    baseUrl: `http://127.0.0.1:${proxy.port}`,
    token,
    userId: "user-1",
    label: "desktop",
  });
  await c.agent.request(P.trustSet.name as `_${string}`, {
    path: repoDir,
    trusted: true,
  });

  await c.agent.request(methods.agent.session.new, { cwd: repoDir });
  const docsServer = findDocsServer(fake.log.news[0]);
  expect(docsServer).toBeDefined();
  expect(gw.projectsFetchCount).toBe(1);

  // Advance past DocumentProjectResolver's 60s TTL and make /loop/rpc fail.
  nowMs += 120_000;
  failProjectsAfterFirst = true;

  const created = parseToolJson<{ documentId: string; version: number }>(
    await callHttpMcpTool(docsServer as HttpMcpServer, "create_document", {
      title: "After TTL",
      content: "# still uses session project",
    }),
  );
  expect(created.version).toBe(1);
  expect(gw.projectsFetchCount).toBe(1);
  expect(gw.createdInProjects).toEqual(["infra.CYC"]);
});

test("ConnectorService.serversFor rejects stale canExpose result when useDocuments is updated mid-flight with same host", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cycle-docs-mcp-host-race-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

  const service = await ConnectorService.load(dataDir);
  cleanups.push(() => service.close());

  let resolveExpose: ((ok: boolean) => void) | undefined;
  const host: DocumentsHost = {
    store: new InMemoryDocumentStore(),
    canExpose: () =>
      new Promise<boolean>((resolve) => {
        resolveExpose = resolve;
      }),
  };
  service.useDocuments(host);

  const pending = service.serversFor("sess-cred-change", dataDir, new Set());
  await until(() => resolveExpose !== undefined, "canExpose to start");

  // Simulate gateway credential rotation calling useDocuments(cloudHost) again with the same host object.
  service.useDocuments(host);
  resolveExpose?.(true);

  expect(await pending).toEqual([]);
});

test("CloudDocumentStore.forgetSession prevents an in-flight resolveProjectForSession from populating stale session memo", async () => {
  let resolveFirst: ((value: string | undefined) => void) | undefined;
  let calls = 0;
  const store = new CloudDocumentStore({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-1",
    projectResolver: {
      resolve: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<string | undefined>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve("proj.NEW");
      },
    },
  });

  const inFlight = store.resolveProjectForSession("sess-race", "/repo");
  await until(() => resolveFirst !== undefined, "first resolve to start");

  store.forgetSession("sess-race");
  resolveFirst?.("proj.STALE");
  expect(await inFlight).toBe("proj.STALE");

  // Subsequent lookup for the same session must not return the stale pre-forget value.
  expect(await store.resolveProjectForSession("sess-race", "/repo")).toBe("proj.NEW");
  expect(calls).toBe(2);
});

test("gateway credential change invalidates cached project list and session memo; clearing credentials disables documents connector", async () => {
  const token1 = "cyc_gw_cred_1";
  const token2 = "cyc_gw_cred_2";
  const gw1 = startFakeGateway({
    token: token1,
    projects: [
      {
        key: "team.ALPHA",
        name: "Alpha",
        repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
      },
    ],
  });
  cleanups.push(gw1.stop);

  const gw2 = startFakeGateway({
    token: token2,
    projects: [
      {
        key: "team.BETA",
        name: "Beta",
        repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
      },
    ],
  });
  cleanups.push(gw2.stop);

  const dataDir = await mkdtemp(join(tmpdir(), "cycle-docs-mcp-cred-switch-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const repoDir = join(dataDir, "cycle-repo");
  await initGitRepo(repoDir, "https://github.com/OhMyJames/cycle.git");

  const fake = fakeAgent({}, { mcpHttp: true });
  const daemon = await Daemon.start({
    dataDir,
    agents: [fake.definition],
  });
  cleanups.push(() => daemon.close());

  const c = await connectClient(daemon);
  await c.agent.request(P.gatewaySet.name as `_${string}`, {
    baseUrl: gw1.baseUrl,
    token: token1,
    userId: "user-1",
    label: "desktop",
  });
  await c.agent.request(P.trustSet.name as `_${string}`, {
    path: repoDir,
    trusted: true,
  });

  // Two sessions under the same credentials share the cached project list (only 1 fetch).
  await c.agent.request(methods.agent.session.new, { cwd: repoDir });
  const docsServer1 = findDocsServer(fake.log.news[0]);
  expect(docsServer1).toBeDefined();
  await c.agent.request(methods.agent.session.new, { cwd: repoDir });
  const docsServer2 = findDocsServer(fake.log.news[1]);
  expect(docsServer2).toBeDefined();
  expect(gw1.projectsFetchCount).toBe(1);

  parseToolJson<{ documentId: string; version: number }>(
    await callHttpMcpTool(docsServer1 as HttpMcpServer, "create_document", {
      title: "Under Cred 1",
      content: "# alpha",
    }),
  );
  expect(gw1.createdInProjects).toEqual(["team.ALPHA"]);

  // Switch gateway credentials to gw2: caches clear and next session resolves against gw2.
  await c.agent.request(P.gatewaySet.name as `_${string}`, {
    baseUrl: gw2.baseUrl,
    token: token2,
    userId: "user-2",
    label: "desktop",
  });

  await c.agent.request(methods.agent.session.new, { cwd: repoDir });
  const docsServer3 = findDocsServer(fake.log.news[2]);
  expect(docsServer3).toBeDefined();
  expect(gw2.projectsFetchCount).toBe(1);

  parseToolJson<{ documentId: string; version: number }>(
    await callHttpMcpTool(docsServer3 as HttpMcpServer, "create_document", {
      title: "Under Cred 2",
      content: "# beta",
    }),
  );
  expect(gw2.createdInProjects).toEqual(["team.BETA"]);

  // Clearing gateway credentials disables connector exposure for new sessions and rejects tool calls on existing sessions.
  await c.agent.request(P.gatewayClear.name as `_${string}`, {});

  const afterClearTool = await callHttpMcpTool(docsServer3 as HttpMcpServer, "create_document", {
    title: "After Signout",
    content: "# nope",
  });
  expect(afterClearTool.result?.isError).toBe(true);
  expect(afterClearTool.result?.content?.[0]?.text).toContain("Not signed in");

  await c.agent.request(methods.agent.session.new, { cwd: repoDir });
  expect(findDocsServer(fake.log.news[3])).toBeUndefined();
});

test("no repo match with configured documentProjectKey falls back to config without error", async () => {
  const token = "cyc_gw_nomatch_cfg_token";
  const gw = startFakeGateway({
    token,
    projects: [
      {
        key: "infra.OTHER",
        name: "Other",
        repo: { forge: "github", url: "https://github.com/other/repo.git" },
      },
    ],
  });
  cleanups.push(gw.stop);

  const dataDir = await mkdtemp(join(tmpdir(), "cycle-docs-mcp-nomatch-cfg-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const repoDir = join(dataDir, "cycle-repo");
  await initGitRepo(repoDir, "https://github.com/OhMyJames/cycle.git");

  const fake = fakeAgent({}, { mcpHttp: true });
  const daemon = await Daemon.start({
    dataDir,
    agents: [fake.definition],
    documentProjectKey: "cfg.FALLBACK",
  });
  cleanups.push(() => daemon.close());

  const c = await connectClient(daemon);
  await c.agent.request(P.gatewaySet.name as `_${string}`, {
    baseUrl: gw.baseUrl,
    token,
    userId: "user-1",
    label: "desktop",
  });
  await c.agent.request(P.trustSet.name as `_${string}`, {
    path: repoDir,
    trusted: true,
  });

  await c.agent.request(methods.agent.session.new, { cwd: repoDir });
  const docsServer = findDocsServer(fake.log.news[0]);
  expect(docsServer).toBeDefined();
  expect(gw.projectsFetchCount).toBe(1);

  const created = parseToolJson<{ documentId: string; version: number }>(
    await callHttpMcpTool(docsServer as HttpMcpServer, "create_document", {
      title: "Fallback Doc",
      content: "# ok",
    }),
  );
  expect(created.version).toBe(1);
  expect(gw.createdInProjects).toEqual(["cfg.FALLBACK"]);
});

test("persisted document-project mapping caps entries by pruning oldest and skips writes on unchanged list", async () => {
  let clock = 1_000;
  let setCalls = 0;
  const persisted = new Map<string, { projectKey: string; updatedAt: number }>();

  const listDocs = [
    {
      id: "doc-1",
      projectKey: "infra.CYC",
      path: "sessions/s1/one.aaaaaaaa.md",
      createdBy: "u1",
      createdAt: "2026-01-01T00:00:01.000Z",
      latestVersion: 1,
    },
    {
      id: "doc-2",
      projectKey: "infra.CYC",
      path: "sessions/s1/two.bbbbbbbb.md",
      createdBy: "u1",
      createdAt: "2026-01-01T00:00:02.000Z",
      latestVersion: 1,
    },
    {
      id: "doc-3",
      projectKey: "infra.CYC",
      path: "sessions/s1/three.cccccccc.md",
      createdBy: "u1",
      createdAt: "2026-01-01T00:00:03.000Z",
      latestVersion: 1,
    },
  ];
  let currentDocs = listDocs.slice(0, 2);

  const store = new CloudDocumentStore({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-cap",
    projectKey: "infra.CYC",
    maxDocumentProjects: 2,
    documentProjects: {
      get: (documentId) => persisted.get(documentId)?.projectKey,
      set: (documentId, projectKey) => {
        setCalls += 1;
        clock += 10;
        persisted.set(documentId, { projectKey, updatedAt: clock });
      },
      delete: (documentId) => {
        persisted.delete(documentId);
      },
      list: () =>
        [...persisted.entries()].map(([documentId, v]) => ({
          documentId,
          projectKey: v.projectKey,
          updatedAt: v.updatedAt,
        })),
    },
    fetch: (async () =>
      new Response(JSON.stringify({ documents: currentDocs }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch,
  });

  // First list writes doc-1 and doc-2.
  const first = await store.list("infra.CYC");
  expect(first.map((d) => d.documentId)).toEqual(["doc-2", "doc-1"]);
  expect(setCalls).toBe(2);
  expect([...persisted.keys()]).toEqual(["doc-1", "doc-2"]);

  // Second unchanged list does not write again, even after clearing in-memory cache.
  await store.list("infra.CYC");
  expect(setCalls).toBe(2);
  store.clearCache();
  await store.list("infra.CYC");
  expect(setCalls).toBe(2);

  // Adding a third document prunes the oldest (doc-1) to stay within the cap of 2.
  currentDocs = listDocs;
  await store.list("infra.CYC");
  expect(setCalls).toBe(3);
  expect([...persisted.keys()].sort()).toEqual(["doc-2", "doc-3"]);
});

test("CloudDocumentStore surfaces conflict explanation when multiple projects match and no config is set", async () => {
  const resolver = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-conflict",
    resolveRepo: async () => ({
      host: "github.com",
      path: "OhMyJames/cycle",
      canonical: "github.com/OhMyJames/cycle",
    }),
    fetch: async () =>
      new Response(
        JSON.stringify({
          projects: [
            {
              key: "infra.A",
              name: "A",
              repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
            },
            {
              key: "infra.B",
              name: "B",
              repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  const store = new CloudDocumentStore({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-conflict",
    projectResolver: resolver,
  });

  const outcome = await store.resolveOutcomeForSession("sess-conflict", "/repo");
  expect(outcome.status).toBe("unavailable");
  if (outcome.status === "unavailable") {
    expect(outcome.conflicts).toEqual(["infra.A", "infra.B"]);
    expect(outcome.reason).toContain("infra.A");
    expect(outcome.reason).toContain("infra.B");
  }

  await expect(
    store.create({ sessionId: "sess-conflict", cwd: "/repo", title: "Doc", content: "# hi" }),
  ).rejects.toThrow(/infra\.A.*infra\.B/);
});

test("CloudDocumentStore.create honors explicit input.projectKey for allowed projects including annotation companions", async () => {
  const token = "cyc_gw_explicit_proj";
  const gw = startFakeGateway({
    token,
    projects: [
      {
        key: "infra.DOC",
        name: "Annotated Doc Project",
        repo: { forge: "github", url: "https://github.com/OhMyJames/docs-repo.git" },
      },
      {
        key: "infra.SESS",
        name: "Session Project",
        repo: { forge: "github", url: "https://github.com/OhMyJames/session-repo.git" },
      },
    ],
  });
  cleanups.push(gw.stop);

  const resolver = new DocumentProjectResolver({
    baseUrl: gw.baseUrl,
    getToken: () => token,
    resolveRepo: async () => ({
      host: "github.com",
      path: "OhMyJames/session-repo",
      canonical: "github.com/OhMyJames/session-repo",
    }),
  });
  const store = new CloudDocumentStore({
    baseUrl: gw.baseUrl,
    getToken: () => token,
    projectResolver: resolver,
    resolveSessionCwd: () => "/session-repo",
  });

  // Create annotated document in infra.DOC explicitly (differs from session-resolved infra.SESS).
  const doc = await store.create({
    sessionId: "sess-a",
    projectKey: "infra.DOC",
    path: "reports/spec.md",
    title: "Spec",
    content: "# Spec\n\nParagraph to review.\n",
  });
  expect(gw.createdInProjects).toEqual(["infra.DOC"]);

  // Annotating via doc-adapter creates the companion .review.yaml in infra.DOC, not infra.SESS.
  const docs = new Docs();
  const adapter = documentStoreDocAdapter(store, {
    documentId: doc.documentId,
    projectKey: "infra.DOC",
    sessionId: "sess-a",
  });
  await docs.addThreadAdapter(adapter, {
    version: 1,
    anchor: {
      startLine: 3,
      startColumn: 0,
      endLine: 3,
      endColumn: 20,
      quote: "Paragraph to review.",
    },
    intent: "ask",
    text: "Check this",
    author: { name: "Ann", kind: "human" },
  });

  expect(gw.createdInProjects).toEqual(["infra.DOC", "infra.DOC"]);
  const listedInDoc = await store.list("infra.DOC");
  expect(listedInDoc.some((e) => e.path === "reports/spec.md.review.yaml")).toBe(true);
  const listedInSess = await store.list("infra.SESS");
  expect(listedInSess.some((e) => e.path === "reports/spec.md.review.yaml")).toBe(false);

  // Disallowed explicit projectKey is rejected.
  await expect(
    store.create({
      sessionId: "sess-a",
      projectKey: "secret.OTHER",
      title: "Nope",
      content: "# nope",
    }),
  ).rejects.toMatchObject({ code: "forbidden" });
});

test("CloudDocumentStore does not session-cache fallback outcome produced while project fetch failed", async () => {
  let nowMs = 10_000;
  let failProjects = true;
  const token = "cyc_gw_store_transient";
  const resolver = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => token,
    fallbackProjectKey: "cfg.FALLBACK",
    negativeCacheTtlMs: 15_000,
    now: () => nowMs,
    resolveRepo: async () => ({
      host: "github.com",
      path: "OhMyJames/cycle",
      canonical: "github.com/OhMyJames/cycle",
    }),
    fetch: async () => {
      if (failProjects) {
        return new Response(JSON.stringify({ error: "down" }), { status: 503 });
      }
      return new Response(
        JSON.stringify({
          projects: [
            {
              key: "infra.CYC",
              name: "Cycle",
              repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const store = new CloudDocumentStore({
    baseUrl: "https://gateway.example.test",
    getToken: () => token,
    projectKey: "cfg.FALLBACK",
    projectResolver: resolver,
    resolveSessionCwd: () => "/repo",
  });

  // First call during outage falls back to cfg.FALLBACK.
  expect(await store.resolveProjectForSession("sess-1", "/repo")).toBe("cfg.FALLBACK");

  // After negative cache expires and gateway recovers, the same session resolves infra.CYC.
  failProjects = false;
  nowMs += 16_000;
  expect(await store.resolveProjectForSession("sess-1", "/repo")).toBe("infra.CYC");
});

test("persisted document-project mapping tracks recency without rewriting on read, prunes once per batch, and clears on credential change", async () => {
  let clock = 1_000;
  let listCalls = 0;
  let setCalls = 0;
  const persisted = new Map<string, { projectKey: string; updatedAt: number }>();

  const makeDoc = (id: string) => ({
    id,
    projectKey: "infra.CYC",
    path: `sessions/s1/${id}.aaaaaaaa.md`,
    createdBy: "u1",
    createdAt: "2026-01-01T00:00:01.000Z",
    latestVersion: 1,
  });

  const batchDocs = [makeDoc("doc-1"), makeDoc("doc-2"), makeDoc("doc-3"), makeDoc("doc-4")];
  let currentDocs = batchDocs.slice(0, 2);

  const store = new CloudDocumentStore({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-lru",
    projectKey: "infra.CYC",
    maxDocumentProjects: 2,
    documentProjects: {
      get: (documentId) => persisted.get(documentId)?.projectKey,
      set: (documentId, projectKey) => {
        setCalls += 1;
        clock += 10;
        persisted.set(documentId, { projectKey, updatedAt: clock });
      },
      delete: (documentId) => {
        persisted.delete(documentId);
      },
      list: () => {
        listCalls += 1;
        return [...persisted.entries()].map(([documentId, v]) => ({
          documentId,
          projectKey: v.projectKey,
          updatedAt: v.updatedAt,
        }));
      },
      clear: () => {
        persisted.clear();
      },
    },
    fetch: (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/documents/doc-1")) {
        return new Response(
          JSON.stringify({
            document: makeDoc("doc-1"),
            version: {
              documentId: "doc-1",
              version: 1,
              size: 4,
              sha256: "abc",
              contentType: "text/markdown; charset=utf-8",
              createdBy: "u1",
              sessionId: "s1",
              createdAt: "2026-01-01T00:00:01.000Z",
              via: "daemon",
            },
            encoding: "utf8",
            content: "# v1",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ documents: currentDocs }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch,
  });

  // First batch of 2 documents prunes at most once.
  await store.list("infra.CYC");
  expect(listCalls).toBe(1);
  expect([...persisted.keys()].sort()).toEqual(["doc-1", "doc-2"]);

  // Use doc-1 so it becomes more recently used than doc-2 without rewriting persisted storage.
  const setsBeforeRead = setCalls;
  await store.read({ documentId: "doc-1" });
  expect(setCalls).toBe(setsBeforeRead);

  // Add doc-3: doc-2 (least recently used) should be evicted, keeping doc-1 and doc-3.
  currentDocs = batchDocs.slice(0, 3);
  await store.list("infra.CYC");
  expect([...persisted.keys()].sort()).toEqual(["doc-1", "doc-3"]);

  // Clearing persisted mappings wipes the store.
  store.clearCache({ clearPersisted: true });
  expect(persisted.size).toBe(0);
});

test("ConnectorService.serversFor bounds hanging canExpose with a short timeout", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cycle-docs-canexpose-bound-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const service = await ConnectorService.load(dataDir, { canExposeTimeoutMs: 50 });
  cleanups.push(() => service.close());

  service.useDocuments({
    store: new InMemoryDocumentStore(),
    canExpose: () => new Promise<boolean>(() => {}),
  });

  const startedAt = Date.now();
  const servers = await service.serversFor("sess-hang", dataDir, new Set());
  expect(servers).toEqual([]);
  expect(Date.now() - startedAt).toBeLessThan(500);
});

test("readDocument probes listProjects on a mapping miss when no documents.projectKey is configured", async () => {
  const token = "cyc_gw_probe_token";
  const gw = startFakeGateway({
    token,
    projects: [
      {
        key: "team.ALPHA",
        name: "Alpha",
        repo: { forge: "github", url: "https://github.com/OhMyJames/alpha.git" },
      },
      {
        key: "team.BETA",
        name: "Beta",
        repo: { forge: "github", url: "https://github.com/OhMyJames/beta.git" },
      },
    ],
  });
  cleanups.push(gw.stop);

  const resolver = new DocumentProjectResolver({
    baseUrl: gw.baseUrl,
    getToken: () => token,
  });
  const writer = new CloudDocumentStore({
    baseUrl: gw.baseUrl,
    getToken: () => token,
    projectResolver: resolver,
  });
  const created = await writer.create({
    sessionId: "sess-old",
    projectKey: "team.BETA",
    title: "Pre-existing Doc",
    content: "# Legacy",
  });

  // Fresh store with no persisted mapping and no configured fallback projectKey.
  const persisted = new Map<string, string>();
  const reader = new CloudDocumentStore({
    baseUrl: gw.baseUrl,
    getToken: () => token,
    projectResolver: resolver,
    documentProjects: {
      get: (id) => persisted.get(id),
      set: (id, key) => {
        persisted.set(id, key);
      },
    },
  });

  const doc = await readDocument(reader, { documentId: created.documentId });
  expect(doc.documentId).toBe(created.documentId);
  expect(doc.content).toBe("# Legacy");
  expect(persisted.get(created.documentId)).toBe("team.BETA");
});

test("annotating a repo-matched document creates the review companion in the matched project even when a different documentProjectKey fallback is configured", async () => {
  const token = "cyc_gw_annotate_matched_token";
  const gw = startFakeGateway({
    token,
    projects: [
      {
        key: "infra.CYC",
        name: "Cycle",
        repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
      },
    ],
  });
  cleanups.push(gw.stop);

  const dataDir = await mkdtemp(join(tmpdir(), "cycle-docs-mcp-annotate-matched-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const repoDir = join(dataDir, "cycle-repo");
  await initGitRepo(repoDir, "https://github.com/OhMyJames/cycle.git");

  const fake = fakeAgent({}, { mcpHttp: true });
  const daemon = await Daemon.start({
    dataDir,
    agents: [fake.definition],
    documentProjectKey: "cfg.FALLBACK",
  });
  cleanups.push(() => daemon.close());

  const c = await connectClient(daemon);
  await c.agent.request(P.gatewaySet.name as `_${string}`, {
    baseUrl: gw.baseUrl,
    token,
    userId: "user-1",
    label: "desktop",
  });
  await c.agent.request(P.trustSet.name as `_${string}`, {
    path: repoDir,
    trusted: true,
  });

  const { sessionId } = await c.agent.request(methods.agent.session.new, { cwd: repoDir });
  const docsServer = findDocsServer(fake.log.news[0]);
  expect(docsServer).toBeDefined();

  const created = parseToolJson<{ documentId: string; version: number }>(
    await callHttpMcpTool(docsServer as HttpMcpServer, "create_document", {
      title: "Matched Spec",
      content: "# Matched Spec\n\nParagraph to annotate.\n",
    }),
  );
  expect(gw.createdInProjects).toEqual(["infra.CYC"]);

  await c.agent.request(P.docComment.name as `_${string}`, {
    documentId: created.documentId,
    sessionId,
    version: 1,
    anchor: {
      startLine: 3,
      startColumn: 0,
      endLine: 3,
      endColumn: 22,
      quote: "Paragraph to annotate.",
    },
    intent: "ask",
    text: "Please clarify this",
  });

  expect(gw.createdInProjects).toEqual(["infra.CYC", "infra.CYC"]);

  const loaded = (await c.agent.request(P.docRead.name as `_${string}`, {
    documentId: created.documentId,
  })) as { threads: Array<{ comments: Array<{ text: string }> }> };
  expect(loaded.threads).toHaveLength(1);
  expect(loaded.threads[0]?.comments[0]?.text).toBe("Please clarify this");

  const fallbackDocs = (await c.agent.request(P.documentsList.name as `_${string}`, {
    projectKey: "cfg.FALLBACK",
  })) as { documents: unknown[] };
  expect(fallbackDocs.documents).toEqual([]);
});

test("hanging /v1/projects with configured documentProjectKey exposes cycle-documents and routes documents to the fallback project", async () => {
  const token = "cyc_gw_hang_fallback_token";
  const gw = startFakeGateway({
    token,
    failProjects: "hang",
  });
  cleanups.push(gw.stop);

  const dataDir = await mkdtemp(join(tmpdir(), "cycle-docs-mcp-hang-fallback-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const repoDir = join(dataDir, "cycle-repo");
  await initGitRepo(repoDir, "https://github.com/OhMyJames/cycle.git");

  const fake = fakeAgent({}, { mcpHttp: true });
  const daemon = await Daemon.start({
    dataDir,
    agents: [fake.definition],
    documentProjectKey: "cfg.FALLBACK",
  });
  cleanups.push(() => daemon.close());

  const c = await connectClient(daemon);
  await c.agent.request(P.gatewaySet.name as `_${string}`, {
    baseUrl: gw.baseUrl,
    token,
    userId: "user-1",
    label: "desktop",
  });
  await c.agent.request(P.trustSet.name as `_${string}`, {
    path: repoDir,
    trusted: true,
  });

  const startedAt = Date.now();
  await c.agent.request(methods.agent.session.new, { cwd: repoDir });
  expect(Date.now() - startedAt).toBeLessThan(2_000);

  const docsServer = findDocsServer(fake.log.news[0]);
  expect(docsServer).toBeDefined();

  const createStartedAt = Date.now();
  const created = parseToolJson<{ documentId: string; version: number }>(
    await callHttpMcpTool(docsServer as HttpMcpServer, "create_document", {
      title: "Fallback On Hang",
      content: "# ok",
    }),
  );
  expect(Date.now() - createStartedAt).toBeLessThan(2_000);
  expect(created.version).toBe(1);
  expect(gw.createdInProjects).toEqual(["cfg.FALLBACK"]);
  expect(gw.projectsFetchCount).toBe(1);
});

test("ConnectorService.serversFor honors canExposeFallback when canExpose times out", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cycle-docs-canexpose-fallback-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const service = await ConnectorService.load(dataDir, { canExposeTimeoutMs: 50 });
  cleanups.push(() => service.close());

  service.useDocuments({
    store: new InMemoryDocumentStore(),
    canExpose: () => new Promise<boolean>(() => {}),
    canExposeFallback: true,
  });

  const startedAt = Date.now();
  const servers = (await service.serversFor(
    "sess-hang-fallback",
    dataDir,
    new Set(),
  )) as HttpMcpServer[];
  expect(Date.now() - startedAt).toBeLessThan(500);
  expect(servers.some((s) => s.name === DOCUMENTS_SERVER_NAME)).toBe(true);
});

test("CloudDocumentStore falls back to configured projectKey on multi-project conflict even when outside matched set", async () => {
  const resolver = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-conflict-fallback",
    resolveRepo: async () => ({
      host: "github.com",
      path: "OhMyJames/cycle",
      canonical: "github.com/OhMyJames/cycle",
    }),
    fetch: async () =>
      new Response(
        JSON.stringify({
          projects: [
            {
              key: "infra.A",
              name: "A",
              repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
            },
            {
              key: "infra.B",
              name: "B",
              repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  const store = new CloudDocumentStore({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-conflict-fallback",
    projectKey: "cfg.OTHER",
    projectResolver: resolver,
  });

  expect(await store.resolveOutcomeForSession("sess-conflict-fb", "/repo")).toEqual({
    status: "resolved",
    projectKey: "cfg.OTHER",
    source: "fallback",
  });
});

test("CloudDocumentStore stops probing unrelated projects for session calls and caps probes for host calls", async () => {
  const probedProjects: string[] = [];
  const projects = Array.from({ length: 12 }, (_, i) => ({
    key: `team.P${i + 1}`,
    name: `Project ${i + 1}`,
    repo: { forge: "github" as const, url: `https://github.com/org/repo-${i + 1}.git` },
  }));

  const resolver = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-probe-cap",
    fallbackProjectKey: "team.P1",
    fetch: async () =>
      new Response(JSON.stringify({ projects }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });

  const store = new CloudDocumentStore({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-probe-cap",
    projectResolver: resolver,
    fetch: (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const match = /\/v1\/projects\/([^/]+)\/documents\//.exec(url);
      if (match?.[1]) probedProjects.push(decodeURIComponent(match[1]));
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    }) as unknown as typeof fetch,
  });

  // Session call with unknown doc ID only tries the session's resolved project (no fan-out).
  await expect(
    store.read({ sessionId: "sess-1", documentId: "doc-missing" }),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(probedProjects).toEqual(["team.P1"]);

  // Host call (no sessionId) caps probing instead of scanning all 12 projects.
  probedProjects.length = 0;
  await expect(store.read({ documentId: "doc-missing" })).rejects.toMatchObject({
    code: "not_found",
  });
  expect(probedProjects.length).toBeLessThanOrEqual(6);
  expect(probedProjects.length).toBeGreaterThan(1);
});
