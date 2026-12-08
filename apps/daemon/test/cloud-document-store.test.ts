import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudDocumentStore } from "../src/cloud-document-store.ts";
import {
  DEFAULT_DOCUMENT_MAX_BYTES,
  DocumentStoreError,
  type DocumentStoreErrorCode,
} from "../src/documents/store.ts";

type FakeDocumentRecord = {
  id: string;
  projectKey: string;
  path: string;
  createdBy: string;
  createdAt: string;
  latestVersion: number;
};

type FakeDocumentVersionRecord = {
  documentId: string;
  version: number;
  size: number;
  sha256: string;
  contentType: string;
  createdBy: string;
  sessionId: string | null;
  createdAt: string;
  via: string;
};

type RecordedRequest = {
  method: string;
  pathname: string;
  search: string;
  authorization: string | null;
  bodyText: string;
};

type FakeGatewayOptions = {
  token?: string;
  projectKey?: string;
  basePath?: string;
  onRequest?: (req: Request, url: URL) => Response | undefined;
};

type FakeGateway = {
  baseUrl: string;
  tempDir: string;
  requests: RecordedRequest[];
  stop: () => Promise<void>;
};

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const startFakeGateway = async (options: FakeGatewayOptions = {}): Promise<FakeGateway> => {
  const expectedToken = options.token ?? "cyc_gw_secret_token_do_not_leak";
  const expectedProjectKey = options.projectKey ?? "cycle";
  const basePath = (options.basePath ?? "").replace(/\/+$/, "");
  const tempDir = await mkdtemp(join(tmpdir(), "cycle-cloud-doc-test-"));
  const requests: RecordedRequest[] = [];

  const docs = new Map<
    string,
    {
      record: FakeDocumentRecord;
      versions: Array<{ meta: FakeDocumentVersionRecord; content: string }>;
    }
  >();
  const pathIndex = new Set<string>();
  let seq = 0;

  const stripBase = (pathname: string): string | null => {
    if (!basePath) return pathname;
    if (pathname === basePath) return "/";
    if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length);
    return null;
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const bodyText = req.method === "POST" ? await req.text() : "";
      requests.push({
        method: req.method,
        pathname: url.pathname,
        search: url.search,
        authorization: req.headers.get("authorization"),
        bodyText,
      });

      const override = options.onRequest?.(req, url);
      if (override) return override;

      const auth = req.headers.get("authorization");
      if (auth !== `Bearer ${expectedToken}`) {
        return json(401, { error: "unauthorized", message: "invalid gateway token" });
      }

      const routePath = stripBase(url.pathname);
      if (routePath === null) return json(404, { error: "not_found" });

      const collectionMatch = /^\/v1\/projects\/([^/]+)\/documents$/.exec(routePath);
      if (collectionMatch && req.method === "POST") {
        const projectKey = decodeURIComponent(collectionMatch[1] ?? "");
        if (projectKey !== expectedProjectKey) return json(404, { error: "not_found" });
        const body = JSON.parse(bodyText) as {
          path: string;
          content: string;
          encoding?: string;
          contentType?: string;
          sessionId?: string | null;
          via?: string;
        };
        const fullKey = `${projectKey}:${body.path}`;
        if (pathIndex.has(fullKey)) {
          return json(409, { error: "document_exists" });
        }
        const id = `doc-${++seq}`;
        const now = new Date().toISOString();
        const bytes = Buffer.from(body.content, "utf8");
        const record: FakeDocumentRecord = {
          id,
          projectKey,
          path: body.path,
          createdBy: "user-1",
          createdAt: now,
          latestVersion: 1,
        };
        const meta: FakeDocumentVersionRecord = {
          documentId: id,
          version: 1,
          size: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          contentType: body.contentType ?? "text/markdown; charset=utf-8",
          createdBy: "user-1",
          sessionId: body.sessionId ?? null,
          createdAt: now,
          via: body.via ?? "api",
        };
        docs.set(id, { record, versions: [{ meta, content: body.content }] });
        pathIndex.add(fullKey);
        return json(201, { document: record, version: meta });
      }

      const itemMatch = /^\/v1\/projects\/([^/]+)\/documents\/([^/]+)$/.exec(routePath);
      if (itemMatch && req.method === "GET") {
        const projectKey = decodeURIComponent(itemMatch[1] ?? "");
        const documentId = decodeURIComponent(itemMatch[2] ?? "");
        if (projectKey !== expectedProjectKey) return json(404, { error: "not_found" });
        const entry = docs.get(documentId);
        if (!entry) return json(404, { error: "not_found" });
        const rawVer = url.searchParams.get("version");
        const targetVersion = rawVer === null ? entry.record.latestVersion : Number(rawVer);
        const found = entry.versions.find((v) => v.meta.version === targetVersion);
        if (!found) return json(404, { error: "not_found" });
        return json(200, {
          document: entry.record,
          version: found.meta,
          encoding: "utf8",
          content: found.content,
        });
      }

      const versionsMatch = /^\/v1\/projects\/([^/]+)\/documents\/([^/]+)\/versions$/.exec(
        routePath,
      );
      if (versionsMatch) {
        const projectKey = decodeURIComponent(versionsMatch[1] ?? "");
        const documentId = decodeURIComponent(versionsMatch[2] ?? "");
        if (projectKey !== expectedProjectKey) return json(404, { error: "not_found" });
        const entry = docs.get(documentId);
        if (!entry) return json(404, { error: "not_found" });

        if (req.method === "GET") {
          return json(200, { versions: entry.versions.map((v) => v.meta) });
        }
        if (req.method === "POST") {
          const body = JSON.parse(bodyText) as {
            baseVersion: number;
            content: string;
            encoding?: string;
            contentType?: string;
            sessionId?: string | null;
            via?: string;
          };
          if (body.baseVersion !== entry.record.latestVersion) {
            return json(409, {
              error: "version_conflict",
              latestVersion: entry.record.latestVersion,
            });
          }
          const nextVersion = entry.record.latestVersion + 1;
          const now = new Date().toISOString();
          const bytes = Buffer.from(body.content, "utf8");
          const meta: FakeDocumentVersionRecord = {
            documentId,
            version: nextVersion,
            size: bytes.byteLength,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            contentType: body.contentType ?? "text/markdown; charset=utf-8",
            createdBy: "user-1",
            sessionId: body.sessionId ?? null,
            createdAt: now,
            via: body.via ?? "api",
          };
          entry.record = { ...entry.record, latestVersion: nextVersion };
          entry.versions.push({ meta, content: body.content });
          return json(201, { document: entry.record, version: meta });
        }
      }

      return json(404, { error: "not_found" });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}${basePath}`,
    tempDir,
    requests,
    stop: async () => {
      server.stop(true);
      await rm(tempDir, { recursive: true, force: true });
    },
  };
};

const captureError = async (run: () => Promise<unknown>): Promise<DocumentStoreError> => {
  try {
    await run();
  } catch (err) {
    expect(err).toBeInstanceOf(DocumentStoreError);
    return err as DocumentStoreError;
  }
  throw new Error("Expected DocumentStoreError but operation succeeded");
};

const errorCode = async (run: () => Promise<unknown>): Promise<DocumentStoreErrorCode> =>
  (await captureError(run)).code;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("CloudDocumentStore", () => {
  test("creates, updates with baseVersion, reads latest and older versions, and lists versions", async () => {
    const token = "cyc_gw_test_token_12345";
    const gw = await startFakeGateway({ token, projectKey: "cycle" });
    cleanups.push(gw.stop);

    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      projectKey: "cycle",
      getToken: () => token,
    });
    expect(store.maxContentBytes).toBe(DEFAULT_DOCUMENT_MAX_BYTES);

    const v1 = await store.create({
      sessionId: "sess-1",
      title: "Architecture Notes",
      content: "# Architecture\n\nVersion 1.\n",
    });
    expect(v1).toEqual({
      documentId: "doc-1",
      title: "Architecture Notes",
      version: 1,
    });

    const v2 = await store.update({
      sessionId: "sess-1",
      documentId: v1.documentId,
      content: "# Architecture\n\nVersion 2.\n",
      baseVersion: 1,
    });
    expect(v2).toEqual({
      documentId: "doc-1",
      title: "Architecture Notes",
      version: 2,
    });

    const latest = await store.read({
      sessionId: "sess-1",
      documentId: v1.documentId,
    });
    expect(latest).toEqual({
      documentId: "doc-1",
      title: "Architecture Notes",
      version: 2,
      content: "# Architecture\n\nVersion 2.\n",
      createdBySessionId: "sess-1",
    });

    const historic = await store.read({
      sessionId: "sess-1",
      documentId: v1.documentId,
      version: 1,
    });
    expect(historic).toEqual({
      documentId: "doc-1",
      title: "Architecture Notes",
      version: 1,
      content: "# Architecture\n\nVersion 1.\n",
      createdBySessionId: "sess-1",
    });

    const versions = await store.listVersions(v1.documentId);
    expect(versions.map((v) => v.version)).toEqual([1, 2]);
    expect(versions[0]?.sessionId).toBe("sess-1");
    expect(versions[1]?.sessionId).toBe("sess-1");

    for (const r of gw.requests) {
      expect(r.authorization).toBe(`Bearer ${token}`);
      expect(r.pathname).not.toContain(token);
      expect(r.search).not.toContain(token);
      expect(r.bodyText).not.toContain(token);
    }
  });

  test("preserves gateway baseUrl path prefix across all operations", async () => {
    const token = "cyc_gw_prefix_token";
    const gw = await startFakeGateway({
      token,
      projectKey: "infra",
      basePath: "/gateway",
    });
    cleanups.push(gw.stop);

    const store = new CloudDocumentStore({
      baseUrl: `${gw.baseUrl}/`,
      projectKey: "infra",
      getToken: async () => token,
    });

    const created = await store.create({
      sessionId: "sess-prefix",
      title: "Design",
      content: "hello",
    });
    await store.read({ sessionId: "sess-prefix", documentId: created.documentId });
    await store.listVersions(created.documentId);

    expect(
      gw.requests.every((r) => r.pathname.startsWith("/gateway/v1/projects/infra/documents")),
    ).toBe(true);
  });

  test("handles duplicate titles in the same session without colliding", async () => {
    const token = "cyc_gw_dup_token";
    const gw = await startFakeGateway({ token, projectKey: "cycle" });
    cleanups.push(gw.stop);

    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      projectKey: "cycle",
      getToken: () => token,
    });

    const first = await store.create({ sessionId: "sess-1", title: "Plan", content: "first" });
    const second = await store.create({ sessionId: "sess-1", title: "Plan", content: "second" });
    expect(first.documentId).not.toBe(second.documentId);
    expect((await store.read({ sessionId: "sess-1", documentId: first.documentId })).content).toBe(
      "first",
    );
    expect((await store.read({ sessionId: "sess-1", documentId: second.documentId })).content).toBe(
      "second",
    );
  });

  test("maps version conflict (409) to version_conflict error", async () => {
    const token = "cyc_gw_conflict_token";
    const gw = await startFakeGateway({ token, projectKey: "cycle" });
    cleanups.push(gw.stop);

    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      projectKey: "cycle",
      getToken: () => token,
    });

    const v1 = await store.create({ sessionId: "sess-1", title: "Spec", content: "v1" });
    await store.update({
      sessionId: "sess-1",
      documentId: v1.documentId,
      content: "v2",
      baseVersion: 1,
    });

    const err = await captureError(() =>
      store.update({
        sessionId: "sess-1",
        documentId: v1.documentId,
        content: "stale",
        baseVersion: 1,
      }),
    );
    expect(err.code).toBe("version_conflict");
    expect(err.message).toContain("2");
    expect(err.message).not.toContain(token);
  });

  test("maps missing document or missing version (404) to not_found error", async () => {
    const token = "cyc_gw_notfound_token";
    const gw = await startFakeGateway({ token, projectKey: "cycle" });
    cleanups.push(gw.stop);

    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      projectKey: "cycle",
      getToken: () => token,
    });

    expect(await errorCode(() => store.read({ sessionId: "sess-1", documentId: "missing" }))).toBe(
      "not_found",
    );
    expect(
      await errorCode(() =>
        store.update({
          sessionId: "sess-1",
          documentId: "missing",
          content: "x",
          baseVersion: 1,
        }),
      ),
    ).toBe("not_found");
    expect(await errorCode(() => store.listVersions("missing"))).toBe("not_found");

    const v1 = await store.create({ sessionId: "sess-1", title: "Doc", content: "v1" });
    expect(
      await errorCode(() =>
        store.read({ sessionId: "sess-1", documentId: v1.documentId, version: 9 }),
      ),
    ).toBe("not_found");
    expect(
      await errorCode(() =>
        store.read({ sessionId: "sess-1", documentId: v1.documentId, version: 0 }),
      ),
    ).toBe("not_found");
  });

  test("maps missing token, 401, 403, and 413/oversize to interface error codes without leaking token", async () => {
    const secretToken = "cyc_gw_super_secret_xyz";
    let mode: "ok" | "401" | "403" | "413" = "ok";
    const gw = await startFakeGateway({
      token: secretToken,
      projectKey: "cycle",
      onRequest: () => {
        if (mode === "401") {
          return json(401, {
            error: "unauthorized",
            message: `bad token ${secretToken}`,
          });
        }
        if (mode === "403") {
          return json(403, { error: "forbidden", message: "executor token rejected" });
        }
        if (mode === "413") {
          return json(413, { error: "payload_too_large", maxBytes: 100 });
        }
        return undefined;
      },
    });
    cleanups.push(gw.stop);

    const noTokenStore = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      projectKey: "cycle",
      getToken: () => undefined,
    });
    expect(
      await errorCode(() => noTokenStore.create({ sessionId: "sess-1", title: "T", content: "c" })),
    ).toBe("unauthenticated");

    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      projectKey: "cycle",
      getToken: () => secretToken,
      maxContentBytes: 10,
    });

    const oversizeErr = await captureError(() =>
      store.create({ sessionId: "sess-1", title: "Big", content: "01234567890" }),
    );
    expect(oversizeErr.code).toBe("too_large");

    mode = "401";
    const unauthErr = await captureError(() =>
      store.create({ sessionId: "sess-1", title: "T", content: "ok" }),
    );
    expect(unauthErr.code).toBe("unauthenticated");
    expect(unauthErr.message).not.toContain(secretToken);

    mode = "403";
    const forbidErr = await captureError(() =>
      store.create({ sessionId: "sess-1", title: "T", content: "ok" }),
    );
    expect(forbidErr.code).toBe("forbidden");

    mode = "413";
    const tooLargeErr = await captureError(() =>
      store.create({ sessionId: "sess-1", title: "T", content: "ok" }),
    );
    expect(tooLargeErr.code).toBe("too_large");
  });

  test("maps 5xx server errors to unavailable with clear cause and no token leakage", async () => {
    const secretToken = "cyc_gw_5xx_secret";
    let status = 500;
    const gw = await startFakeGateway({
      token: secretToken,
      projectKey: "cycle",
      onRequest: () =>
        json(status, {
          error: status === 503 ? "object_store_unavailable" : "server_error",
          message:
            status === 503
              ? "document object store is unavailable"
              : `internal failure for ${secretToken}`,
        }),
    });
    cleanups.push(gw.stop);

    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      projectKey: "cycle",
      getToken: () => secretToken,
    });

    const err500 = await captureError(() =>
      store.create({ sessionId: "sess-1", title: "T", content: "body" }),
    );
    expect(err500.code).toBe("unavailable");
    expect(err500.message).toContain("500");
    expect(err500.message).not.toContain(secretToken);

    status = 503;
    const err503 = await captureError(() => store.listVersions("doc-1"));
    expect(err503.code).toBe("unavailable");
    expect(err503.message).toContain("503");
    expect(err503.message).toContain("document object store is unavailable");
  });

  test("maps network failures to unavailable with clear cause", async () => {
    const secretToken = "cyc_gw_net_secret";
    const gw = await startFakeGateway({ token: secretToken, projectKey: "cycle" });
    const deadBaseUrl = gw.baseUrl;
    await gw.stop();

    const store = new CloudDocumentStore({
      baseUrl: deadBaseUrl,
      projectKey: "cycle",
      getToken: () => secretToken,
      timeoutMs: 2_000,
    });

    const err = await captureError(() =>
      store.create({ sessionId: "sess-1", title: "T", content: "body" }),
    );
    expect(err.code).toBe("unavailable");
    expect(err.message.toLowerCase()).toContain("network");
    expect(err.message).not.toContain(secretToken);
  });
});
