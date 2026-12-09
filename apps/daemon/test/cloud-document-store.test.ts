import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk/experimental/v2";
import * as P from "@cycle/protocol";
import { CloudDocumentStore } from "../src/cloud-document-store.ts";
import { loadConfig } from "../src/config.ts";
import { DOCUMENTS_SERVER_NAME } from "../src/connectors/documents-mcp.ts";
import {
  type CloudProjectEntry,
  DocumentProjectResolver,
} from "../src/documents/project-resolver.ts";
import {
  DEFAULT_DOCUMENT_MAX_BYTES,
  DocumentStoreError,
  type DocumentStoreErrorCode,
} from "../src/documents/store.ts";
import { gitEnv } from "../src/git.ts";
import { Daemon } from "../src/index.ts";
import { connectClient, until } from "./client.ts";
import { fakeAgent } from "./fake-agent.ts";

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
  projectKeys?: string[];
  projects?: CloudProjectEntry[];
  basePath?: string;
  now?: () => Date;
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
  const allowedProjects = new Set<string>(
    options.projectKeys ?? [
      ...(options.projectKey !== undefined
        ? [options.projectKey]
        : options.projects === undefined
          ? ["cycle"]
          : []),
      ...(options.projects?.map((p) => p.key) ?? []),
    ],
  );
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

      if (routePath === "/v1/projects" && req.method === "GET" && options.projects !== undefined) {
        return json(200, { projects: options.projects });
      }

      const collectionMatch = /^\/v1\/projects\/([^/]+)\/documents$/.exec(routePath);
      if (collectionMatch && req.method === "GET") {
        const projectKey = decodeURIComponent(collectionMatch[1] ?? "");
        if (!allowedProjects.has(projectKey)) return json(404, { error: "not_found" });
        const list = [...docs.values()]
          .filter((e) => e.record.projectKey === projectKey)
          .map((e) => e.record)
          .sort((a, b) => a.path.localeCompare(b.path));
        return json(200, { documents: list });
      }
      if (collectionMatch && req.method === "POST") {
        const projectKey = decodeURIComponent(collectionMatch[1] ?? "");
        if (!allowedProjects.has(projectKey)) return json(404, { error: "not_found" });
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
        const now = (options.now ? options.now() : new Date()).toISOString();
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
        if (!allowedProjects.has(projectKey)) return json(404, { error: "not_found" });
        const entry = docs.get(documentId);
        if (!entry || entry.record.projectKey !== projectKey) {
          return json(404, { error: "not_found" });
        }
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
        if (!allowedProjects.has(projectKey)) return json(404, { error: "not_found" });
        const entry = docs.get(documentId);
        if (!entry || entry.record.projectKey !== projectKey) {
          return json(404, { error: "not_found" });
        }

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
          const now = (options.now ? options.now() : new Date()).toISOString();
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

const initGitRepoWithRemote = async (repoDir: string, remoteUrl?: string) => {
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
  if (remoteUrl !== undefined) {
    await run(["remote", "add", "origin", remoteUrl]);
  }
};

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
      latestVersion: 2,
      projectKey: "cycle",
      path: expect.stringMatching(/^sessions\/sess-1\/Architecture Notes\.[0-9a-f]{8}\.md$/),
      updatedAt: expect.any(String),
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
      latestVersion: 2,
      projectKey: "cycle",
      path: expect.stringMatching(/^sessions\/sess-1\/Architecture Notes\.[0-9a-f]{8}\.md$/),
      updatedAt: expect.any(String),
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

  test("honors explicit path on create and maps duplicate explicit path (409) to version_conflict", async () => {
    const token = "cyc_gw_explicit_path_token";
    const gw = await startFakeGateway({ token, projectKey: "cycle" });
    cleanups.push(gw.stop);

    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      projectKey: "cycle",
      getToken: () => token,
    });

    const created = await store.create({
      sessionId: "sess-1",
      title: "a.md.review.yaml",
      content: "mrsf_version: '1.0'\ncomments: []\n",
      path: "reports/a.md.review.yaml",
    });
    const read = await store.read({ documentId: created.documentId });
    expect(read.path).toBe("reports/a.md.review.yaml");

    const dupErr = await captureError(() =>
      store.create({
        sessionId: "sess-1",
        title: "a.md.review.yaml",
        content: "mrsf_version: '1.0'\ncomments: []\n",
        path: "reports/a.md.review.yaml",
      }),
    );
    expect(dupErr.code).toBe("version_conflict");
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

  test("returns a clear error without calling gateway when projectKey is not configured", async () => {
    const token = "cyc_gw_no_project_token";
    const gw = await startFakeGateway({ token, projectKey: "cycle" });
    cleanups.push(gw.stop);

    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      getToken: () => token,
    });

    const createErr = await captureError(() =>
      store.create({ sessionId: "sess-1", title: "Spec", content: "body" }),
    );
    expect(createErr.code).toBe("unavailable");
    expect(createErr.message.toLowerCase()).toContain("project");
    expect(gw.requests.length).toBe(0);

    const readErr = await captureError(() =>
      store.read({ sessionId: "sess-1", documentId: "doc-1" }),
    );
    expect(readErr.code).toBe("unavailable");
    expect(readErr.message.toLowerCase()).toContain("project");
    expect(gw.requests.length).toBe(0);

    const cfgDir = await mkdtemp(join(tmpdir(), "cycle-doc-cfg-"));
    cleanups.push(() => rm(cfgDir, { recursive: true, force: true }));
    const cfgPath = join(cfgDir, "config.json");
    await Bun.write(cfgPath, JSON.stringify({ documents: { projectKey: "infra" } }));
    const parsed = await loadConfig(cfgPath);
    expect((parsed as { documents?: { projectKey?: string } }).documents?.projectKey).toBe("infra");
  });

  test("distinct titles that sanitize to the same segment get distinct hashed paths without 409 collision", async () => {
    const token = "cyc_gw_hash_token";
    const gw = await startFakeGateway({ token, projectKey: "cycle" });
    cleanups.push(gw.stop);

    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      projectKey: "cycle",
      getToken: () => token,
    });

    const first = await store.create({ sessionId: "sess-1", title: "a/b", content: "slash" });
    const second = await store.create({ sessionId: "sess-1", title: "a\\b", content: "backslash" });
    expect(first.documentId).not.toBe(second.documentId);
    const createReqs = gw.requests.filter(
      (r) => r.method === "POST" && r.pathname.endsWith("/documents"),
    );
    expect(createReqs.length).toBe(2);
    const p1 = (JSON.parse(createReqs[0]?.bodyText ?? "{}") as { path?: string }).path;
    const p2 = (JSON.parse(createReqs[1]?.bodyText ?? "{}") as { path?: string }).path;
    expect(p1).toBeDefined();
    expect(p2).toBeDefined();
    expect(p1).not.toBe(p2);
  });

  test("enforces session ownership on update and read, and recovers title and creator from version 1 after restart", async () => {
    const token = "cyc_gw_owner_token";
    const gw = await startFakeGateway({ token, projectKey: "cycle" });
    cleanups.push(gw.stop);

    const store1 = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      projectKey: "cycle",
      getToken: () => token,
    });

    const v1 = await store1.create({
      sessionId: "sess-owner",
      title: "Architecture Notes",
      content: "v1 body",
    });
    await store1.update({
      sessionId: "sess-owner",
      documentId: v1.documentId,
      content: "v2 body",
      baseVersion: 1,
    });

    const reqCountBeforeAttack = gw.requests.length;
    expect(
      await errorCode(() =>
        store1.update({
          sessionId: "sess-intruder",
          documentId: v1.documentId,
          content: "hijacked",
          baseVersion: 2,
        }),
      ),
    ).toBe("forbidden");
    expect(
      gw.requests
        .slice(reqCountBeforeAttack)
        .filter((r) => r.method === "POST" && r.pathname.endsWith("/versions")).length,
    ).toBe(0);

    expect(
      await errorCode(() =>
        store1.read({
          sessionId: "sess-intruder",
          documentId: v1.documentId,
        }),
      ),
    ).toBe("forbidden");

    const freshStore = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      projectKey: "cycle",
      getToken: () => token,
    });

    expect(
      await errorCode(() =>
        freshStore.update({
          sessionId: "sess-intruder",
          documentId: v1.documentId,
          content: "hijacked after restart",
          baseVersion: 2,
        }),
      ),
    ).toBe("forbidden");

    const afterRestart = await freshStore.read({
      sessionId: "sess-owner",
      documentId: v1.documentId,
    });
    expect(afterRestart).toEqual({
      documentId: v1.documentId,
      title: "Architecture Notes",
      version: 2,
      latestVersion: 2,
      projectKey: "cycle",
      path: expect.stringMatching(/^sessions\/sess-owner\/Architecture Notes\.[0-9a-f]{8}\.md$/),
      updatedAt: expect.any(String),
      content: "v2 body",
      createdBySessionId: "sess-owner",
    });
  });

  test("resolves project per session via projectResolver, beats fallback config, falls back on no match, and caches project list", async () => {
    const token = "cyc_gw_resolver_token";
    const projects: CloudProjectEntry[] = [
      {
        key: "proj.A",
        name: "Project A",
        repo: { forge: "github", url: "https://github.com/org/repo-a.git" },
      },
      {
        key: "proj.B",
        name: "Project B",
        repo: { forge: "github", url: "https://github.com/org/repo-b.git" },
      },
    ];
    const gw = await startFakeGateway({
      token,
      projectKey: "cfg.FALLBACK",
      projects,
    });
    cleanups.push(gw.stop);

    const repoA = join(gw.tempDir, "repo-a");
    const repoB = join(gw.tempDir, "repo-b");
    const repoOther = join(gw.tempDir, "repo-other");
    await initGitRepoWithRemote(repoA, "https://github.com/org/repo-a.git");
    await initGitRepoWithRemote(repoB, "git@github.com:org/repo-b.git");
    await initGitRepoWithRemote(repoOther, "https://github.com/org/unmatched.git");

    const resolver = new DocumentProjectResolver({
      baseUrl: gw.baseUrl,
      getToken: () => token,
      fallbackProjectKey: "cfg.FALLBACK",
      trusts: () => true,
    });
    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      getToken: () => token,
      projectResolver: resolver,
    });

    const docA = await store.create({
      sessionId: "sess-a",
      cwd: repoA,
      title: "Doc A",
      content: "body A v1",
    });
    const docB = await store.create({
      sessionId: "sess-b",
      cwd: repoB,
      title: "Doc B",
      content: "body B v1",
    });
    const docOther = await store.create({
      sessionId: "sess-other",
      cwd: repoOther,
      title: "Doc Fallback",
      content: "fallback v1",
    });

    await store.update({
      sessionId: "sess-a",
      cwd: repoA,
      documentId: docA.documentId,
      content: "body A v2",
      baseVersion: 1,
    });
    const readA = await store.read({
      sessionId: "sess-a",
      cwd: repoA,
      documentId: docA.documentId,
    });
    expect(readA.content).toBe("body A v2");

    const readB = await store.read({
      sessionId: "sess-b",
      cwd: repoB,
      documentId: docB.documentId,
    });
    expect(readB.content).toBe("body B v1");

    const readOther = await store.read({
      sessionId: "sess-other",
      cwd: repoOther,
      documentId: docOther.documentId,
    });
    expect(readOther.content).toBe("fallback v1");

    const projectsReqs = gw.requests.filter(
      (r) => r.method === "GET" && r.pathname === "/v1/projects",
    );
    expect(projectsReqs).toHaveLength(1);

    expect(
      gw.requests.some(
        (r) => r.method === "POST" && r.pathname === "/v1/projects/proj.A/documents",
      ),
    ).toBe(true);
    expect(
      gw.requests.some(
        (r) =>
          r.method === "POST" &&
          r.pathname === `/v1/projects/proj.A/documents/${docA.documentId}/versions`,
      ),
    ).toBe(true);
    expect(
      gw.requests.some(
        (r) => r.method === "POST" && r.pathname === "/v1/projects/proj.B/documents",
      ),
    ).toBe(true);
    expect(
      gw.requests.some(
        (r) => r.method === "POST" && r.pathname === "/v1/projects/cfg.FALLBACK/documents",
      ),
    ).toBe(true);

    // listVersions for a created document uses its resolved project even without sessionId/cwd.
    const versionsA = await store.listVersions(docA.documentId);
    expect(versionsA.map((v) => v.version)).toEqual([1, 2]);
  });

  test("keeps resolved project stable within a session on update and read even if resolver later fails", async () => {
    const token = "cyc_gw_stable_token";
    let failRpc = false;
    const gw = await startFakeGateway({
      token,
      projects: [
        {
          key: "proj.STABLE",
          name: "Stable",
          repo: { forge: "github", url: "https://github.com/org/stable.git" },
        },
      ],
      onRequest: (_req, url) => {
        if (failRpc && url.pathname === "/v1/projects") {
          return json(503, { error: "unavailable" });
        }
        return undefined;
      },
    });
    cleanups.push(gw.stop);

    const repoDir = join(gw.tempDir, "stable-repo");
    await initGitRepoWithRemote(repoDir, "https://github.com/org/stable.git");

    const resolver = new DocumentProjectResolver({
      baseUrl: gw.baseUrl,
      getToken: () => token,
      trusts: () => true,
    });
    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      getToken: () => token,
      projectResolver: resolver,
    });

    const v1 = await store.create({
      sessionId: "sess-stable",
      cwd: repoDir,
      title: "Spec",
      content: "v1",
    });

    // Simulate resolver cache invalidation + transient RPC outage mid-session.
    failRpc = true;
    resolver.clearCache();

    const v2 = await store.update({
      sessionId: "sess-stable",
      cwd: repoDir,
      documentId: v1.documentId,
      content: "v2",
      baseVersion: 1,
    });
    expect(v2.version).toBe(2);

    const readBack = await store.read({
      sessionId: "sess-stable",
      cwd: repoDir,
      documentId: v1.documentId,
    });
    expect(readBack.content).toBe("v2");
  });

  test("throws unavailable without calling documents API when resolver finds no match and no fallback exists", async () => {
    const token = "cyc_gw_nomatch_token";
    const gw = await startFakeGateway({
      token,
      projects: [
        {
          key: "proj.OTHER",
          name: "Other",
          repo: { forge: "github", url: "https://github.com/org/other.git" },
        },
      ],
    });
    cleanups.push(gw.stop);

    const repoDir = join(gw.tempDir, "unmatched-repo");
    await initGitRepoWithRemote(repoDir, "https://github.com/org/none.git");

    const resolver = new DocumentProjectResolver({
      baseUrl: gw.baseUrl,
      getToken: () => token,
      trusts: () => true,
    });
    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      getToken: () => token,
      projectResolver: resolver,
    });

    const err = await captureError(() =>
      store.create({ sessionId: "sess-none", cwd: repoDir, title: "T", content: "c" }),
    );
    expect(err.code).toBe("unavailable");
    expect(
      gw.requests.filter((r) => r.method === "GET" && r.pathname === "/v1/projects"),
    ).toHaveLength(1);
    expect(gw.requests.filter((r) => r.pathname.includes("/documents"))).toHaveLength(0);
  });

  test("clearCache and forgetSession drop cached session and document project mappings", async () => {
    const token = "cyc_gw_cache_clear_token";
    let activeProject = "proj.A";
    const gw = await startFakeGateway({
      token,
      projectKey: "proj.A",
      projects: [
        {
          key: "proj.A",
          name: "A",
          repo: { forge: "github", url: "https://github.com/org/a.git" },
        },
        {
          key: "proj.B",
          name: "B",
          repo: { forge: "github", url: "https://github.com/org/b.git" },
        },
        {
          key: "proj.C",
          name: "C",
          repo: { forge: "github", url: "https://github.com/org/c.git" },
        },
      ],
    });
    cleanups.push(gw.stop);

    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      getToken: () => token,
      projectResolver: {
        resolve: async () => activeProject,
      },
    });

    const doc1 = await store.create({
      sessionId: "sess-1",
      title: "First",
      content: "v1",
    });
    expect(
      gw.requests.some(
        (r) => r.method === "POST" && r.pathname === "/v1/projects/proj.A/documents",
      ),
    ).toBe(true);

    // Changing resolver output while session is cached still uses proj.A.
    activeProject = "proj.B";
    await store.create({
      sessionId: "sess-1",
      title: "Second",
      content: "v1",
    });
    expect(
      gw.requests.some(
        (r) => r.method === "POST" && r.pathname === "/v1/projects/proj.B/documents",
      ),
    ).toBe(false);

    // forgetSession drops the cached session mapping so next call resolves to proj.B.
    store.forgetSession("sess-1");
    await store.create({
      sessionId: "sess-1",
      title: "Third",
      content: "v1",
    });
    expect(
      gw.requests.some(
        (r) => r.method === "POST" && r.pathname === "/v1/projects/proj.B/documents",
      ),
    ).toBe(true);

    // clearCache drops both session and document project caches.
    activeProject = "proj.C";
    store.clearCache();
    await store.listVersions(doc1.documentId).catch(() => undefined);
    expect(
      gw.requests.some(
        (r) =>
          r.method === "GET" &&
          r.pathname === `/v1/projects/proj.C/documents/${doc1.documentId}/versions`,
      ),
    ).toBe(true);
  });
});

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

const callMcpTool = async (server: HttpMcpServer, name: string, args: Record<string, unknown>) => {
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
  const json = (await res.json()) as {
    result?: { content?: { type: string; text: string }[]; isError?: boolean };
  };
  return {
    isError: json.result?.isError === true,
    text: json.result?.content?.[0]?.text ?? "",
  };
};

describe("Daemon cloud document store registration", () => {
  test("does not register store when unauthenticated; registers and opens connector after gateway login, and unregisters on logout", async () => {
    const token = "cyc_gw_daemon_secret_token_999";
    const gw = await startFakeGateway({ token, projectKey: "cycle" });
    cleanups.push(gw.stop);

    const dataDir = await mkdtemp(join(tmpdir(), "cycle-daemon-cloud-docs-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const fake = fakeAgent({}, { mcpHttp: true });
    const daemon = await Daemon.start({
      dataDir,
      agents: [fake.definition],
      documentProjectKey: "cycle",
    });
    cleanups.push(() => daemon.close());

    const c1 = await connectClient(daemon);
    const capsBefore = c1.init._meta?.[P.META.capabilities] as Record<string, unknown> | undefined;
    expect(capsBefore?.documents).toBeUndefined();

    await c1.agent.request(methods.agent.session.new, { cwd: dataDir });
    expect(findDocsServer(fake.log.news[0])).toBeUndefined();

    await c1.agent.request(P.gatewaySet.name as `_${string}`, {
      baseUrl: gw.baseUrl,
      token,
      userId: "user-1",
      label: "desktop",
    });

    const c2 = await connectClient(daemon);
    const capsAfter = c2.init._meta?.[P.META.capabilities] as Record<string, unknown> | undefined;
    expect(capsAfter?.documents).toBe(true);

    await c2.agent.request(methods.agent.session.new, { cwd: dataDir });
    const docsServer = findDocsServer(fake.log.news[1]);
    expect(docsServer).toBeDefined();
    expect(JSON.stringify(docsServer)).not.toContain(token);

    const created = await callMcpTool(docsServer as HttpMcpServer, "create_document", {
      title: "Launch Plan",
      content: "# Launch\n\nv1",
    });
    expect(created.isError).toBe(false);
    const createdBody = JSON.parse(created.text) as {
      documentId: string;
      version: number;
      title: string;
    };
    expect(createdBody).toEqual({
      documentId: "doc-1",
      version: 1,
      title: "Launch Plan",
    });
    expect(gw.requests.some((r) => r.authorization === `Bearer ${token}`)).toBe(true);

    const updated = await callMcpTool(docsServer as HttpMcpServer, "update_document", {
      documentId: createdBody.documentId,
      content: "# Launch\n\nv2",
      baseVersion: 1,
    });
    expect(updated.isError).toBe(false);
    expect(JSON.parse(updated.text)).toEqual({
      documentId: createdBody.documentId,
      version: 2,
    });

    const readV1 = await callMcpTool(docsServer as HttpMcpServer, "read_document", {
      documentId: createdBody.documentId,
      version: 1,
    });
    expect(readV1.isError).toBe(false);
    expect(JSON.parse(readV1.text)).toEqual({
      title: "Launch Plan",
      version: 1,
      content: "# Launch\n\nv1",
    });

    await c2.agent.request(P.gatewayClear.name as `_${string}`, {});
    const reqCountAfterClear = gw.requests.length;
    const afterLogoutCreate = await callMcpTool(docsServer as HttpMcpServer, "create_document", {
      title: "After Logout",
      content: "# Nope",
    });
    expect(afterLogoutCreate.isError).toBe(true);
    expect(afterLogoutCreate.text.toLowerCase()).toContain("not signed in");
    expect(gw.requests.length).toBe(reqCountAfterClear);

    const c3 = await connectClient(daemon);
    const capsCleared = c3.init._meta?.[P.META.capabilities] as Record<string, unknown> | undefined;
    expect(capsCleared?.documents).toBeUndefined();
    await c3.agent.request(methods.agent.session.new, { cwd: dataDir });
    expect(findDocsServer(fake.log.news[2])).toBeUndefined();
  });

  test("notifies already-connected clients on login and logout and updates session connector availability without reconnecting", async () => {
    const token = "cyc_gw_notify_cap_token";
    const gw = await startFakeGateway({ token, projectKey: "cycle" });
    cleanups.push(gw.stop);

    const dataDir = await mkdtemp(join(tmpdir(), "cycle-daemon-cap-notify-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const fake = fakeAgent({}, { mcpHttp: true });
    const daemon = await Daemon.start({
      dataDir,
      agents: [fake.definition],
      documentProjectKey: "cycle",
    });
    cleanups.push(() => daemon.close());

    const c1 = await connectClient(daemon);
    const noticesBefore = c1.connectorsChanged();
    expect(
      (c1.init._meta?.[P.META.capabilities] as Record<string, unknown> | undefined)?.documents,
    ).toBeUndefined();

    await c1.agent.request(P.gatewaySet.name as `_${string}`, {
      baseUrl: gw.baseUrl,
      token,
      userId: "user-1",
      label: "desktop",
    });

    await Bun.sleep(20);
    const noticesAfterLogin = c1.connectorsChanged();
    expect(noticesAfterLogin).toBeGreaterThan(noticesBefore);

    await c1.agent.request(methods.agent.session.new, { cwd: dataDir });
    const docsServer = findDocsServer(fake.log.news[0]);
    expect(docsServer).toBeDefined();

    const created = await callMcpTool(docsServer as HttpMcpServer, "create_document", {
      title: "a/b",
      content: "v1",
    });
    expect(created.isError).toBe(false);
    const { documentId } = JSON.parse(created.text) as { documentId: string };

    await c1.agent.request(P.gatewaySet.name as `_${string}`, {
      baseUrl: gw.baseUrl,
      token,
      userId: "user-1",
      label: "desktop-relogin",
    });
    const afterRelogin = await callMcpTool(docsServer as HttpMcpServer, "read_document", {
      documentId,
    });
    expect(afterRelogin.isError).toBe(false);
    expect(JSON.parse(afterRelogin.text)).toEqual({
      title: "a/b",
      version: 1,
      content: "v1",
    });

    await c1.agent.request(P.gatewayClear.name as `_${string}`, {});
    await Bun.sleep(20);
    const noticesAfterLogout = c1.connectorsChanged();
    expect(noticesAfterLogout).toBeGreaterThan(noticesAfterLogin);

    await c1.agent.request(methods.agent.session.new, { cwd: dataDir });
    expect(findDocsServer(fake.log.news[1])).toBeUndefined();
  });

  test("executor daemon does not register cloud document store even when gateway credential exists", async () => {
    const token = "cyc_gw_exec_daemon_token";
    const gw = await startFakeGateway({ token, projectKey: "cycle" });
    cleanups.push(gw.stop);

    const dataDir = await mkdtemp(join(tmpdir(), "cycle-daemon-exec-docs-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const fake = fakeAgent({}, { mcpHttp: true });
    const daemon = await Daemon.start({
      dataDir,
      agents: [fake.definition],
      executor: true,
      documentProjectKey: "cycle",
    });
    cleanups.push(() => daemon.close());

    const c1 = await connectClient(daemon);
    await c1.agent.request(P.gatewaySet.name as `_${string}`, {
      baseUrl: gw.baseUrl,
      token,
      userId: "user-1",
      label: "desktop",
    });

    const c2 = await connectClient(daemon);
    const caps = c2.init._meta?.[P.META.capabilities] as Record<string, unknown> | undefined;
    expect(caps?.documents).toBeUndefined();

    await c2.agent.request(methods.agent.session.new, { cwd: dataDir });
    expect(findDocsServer(fake.log.news[0])).toBeUndefined();
    expect(gw.requests.filter((r) => r.pathname.includes("/documents")).length).toBe(0);
  });

  test("registers cloud document store immediately on startup when gateway credential is already stored", async () => {
    const token = "cyc_gw_persisted_login_token";
    const gw = await startFakeGateway({ token, projectKey: "cycle" });
    cleanups.push(gw.stop);

    const dataDir = await mkdtemp(join(tmpdir(), "cycle-daemon-persisted-docs-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const fake1 = fakeAgent({}, { mcpHttp: true });
    const firstDaemon = await Daemon.start({
      dataDir,
      agents: [fake1.definition],
      documentProjectKey: "cycle",
    });
    const c1 = await connectClient(firstDaemon);
    await c1.agent.request(P.gatewaySet.name as `_${string}`, {
      baseUrl: gw.baseUrl,
      token,
      userId: "user-1",
      label: "desktop",
    });
    await firstDaemon.close();

    const fake2 = fakeAgent({}, { mcpHttp: true });
    const restarted = await Daemon.start({
      dataDir,
      agents: [fake2.definition],
      documentProjectKey: "cycle",
    });
    cleanups.push(() => restarted.close());

    const c2 = await connectClient(restarted);
    const caps = c2.init._meta?.[P.META.capabilities] as Record<string, unknown> | undefined;
    expect(caps?.documents).toBe(true);
    await c2.agent.request(methods.agent.session.new, { cwd: dataDir });
    expect(findDocsServer(fake2.log.news[0])).toBeDefined();
  });

  test("routes session documents to repo-matched project over configured fallback and falls back for unmatched repos", async () => {
    const token = "cyc_gw_daemon_repo_match_token";
    const gw = await startFakeGateway({
      token,
      projectKey: "cfg.FALLBACK",
      projects: [
        {
          key: "infra.CYC",
          name: "Cycle",
          repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
        },
      ],
    });
    cleanups.push(gw.stop);

    const dataDir = await mkdtemp(join(tmpdir(), "cycle-daemon-repo-docs-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const matchedRepo = join(dataDir, "cycle-repo");
    const unmatchedRepo = join(dataDir, "other-repo");
    await initGitRepoWithRemote(matchedRepo, "https://github.com/OhMyJames/cycle.git");
    await initGitRepoWithRemote(unmatchedRepo, "https://github.com/other/repo.git");

    const fake = fakeAgent({}, { mcpHttp: true });
    const daemon = await Daemon.start({
      dataDir,
      agents: [fake.definition],
      documentProjectKey: "cfg.FALLBACK",
    });
    cleanups.push(() => daemon.close());

    const c1 = await connectClient(daemon);
    await c1.agent.request(P.gatewaySet.name as `_${string}`, {
      baseUrl: gw.baseUrl,
      token,
      userId: "user-1",
      label: "desktop",
    });
    await c1.agent.request(P.trustSet.name as `_${string}`, {
      path: matchedRepo,
      trusted: true,
    });
    await c1.agent.request(P.trustSet.name as `_${string}`, {
      path: unmatchedRepo,
      trusted: true,
    });

    await c1.agent.request(methods.agent.session.new, { cwd: matchedRepo });
    const matchedDocsServer = findDocsServer(fake.log.news[0]) as HttpMcpServer;
    expect(matchedDocsServer).toBeDefined();

    const createdMatched = await callMcpTool(matchedDocsServer, "create_document", {
      title: "Matched Plan",
      content: "# Matched v1",
    });
    expect(createdMatched.isError).toBe(false);
    const matchedDoc = JSON.parse(createdMatched.text) as { documentId: string; version: number };

    const updatedMatched = await callMcpTool(matchedDocsServer, "update_document", {
      documentId: matchedDoc.documentId,
      content: "# Matched v2",
      baseVersion: 1,
    });
    expect(updatedMatched.isError).toBe(false);

    const readMatched = await callMcpTool(matchedDocsServer, "read_document", {
      documentId: matchedDoc.documentId,
    });
    expect(readMatched.isError).toBe(false);
    expect(JSON.parse(readMatched.text)).toEqual({
      title: "Matched Plan",
      version: 2,
      content: "# Matched v2",
    });

    await c1.agent.request(methods.agent.session.new, { cwd: unmatchedRepo });
    const fallbackDocsServer = findDocsServer(fake.log.news[1]) as HttpMcpServer;
    expect(fallbackDocsServer).toBeDefined();

    const createdFallback = await callMcpTool(fallbackDocsServer, "create_document", {
      title: "Fallback Plan",
      content: "# Fallback v1",
    });
    expect(createdFallback.isError).toBe(false);

    expect(
      gw.requests.some(
        (r) => r.method === "POST" && r.pathname === "/v1/projects/infra.CYC/documents",
      ),
    ).toBe(true);
    expect(
      gw.requests.some(
        (r) =>
          r.method === "POST" &&
          r.pathname === `/v1/projects/infra.CYC/documents/${matchedDoc.documentId}/versions`,
      ),
    ).toBe(true);
    expect(
      gw.requests.some(
        (r) => r.method === "POST" && r.pathname === "/v1/projects/cfg.FALLBACK/documents",
      ),
    ).toBe(true);
    expect(
      gw.requests.filter((r) => r.method === "GET" && r.pathname === "/v1/projects"),
    ).toHaveLength(1);
  });

  test("list uses configured project key consistently, uses latest version timestamp for updatedAt, and cold-cache read returns real path in one round trip", async () => {
    let tick = Date.UTC(2026, 11, 8, 10, 0, 0);
    const gw = await startFakeGateway({
      token: "tok-list",
      projectKey: "cycle",
      now: () => {
        tick += 60_000;
        return new Date(tick);
      },
    });
    cleanups.push(gw.stop);

    const store = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      getToken: () => "tok-list",
      projectKey: "cycle",
    });

    const docA = await store.create({ sessionId: "s1", title: "Alpha", content: "a1" });
    const docB = await store.create({ sessionId: "s1", title: "Beta", content: "b1" });
    await store.update({
      sessionId: "s1",
      documentId: docA.documentId,
      content: "a2",
      baseVersion: 1,
    });

    // Different project key does not query another project or return unopenable docs.
    const reqsBeforeOther = gw.requests.length;
    expect(await store.list("other-project")).toEqual([]);
    expect(gw.requests.length).toBe(reqsBeforeOther);

    // Matching project key returns latest version timestamp and newest-first order.
    const listed = await store.list("cycle");
    expect(listed.map((d) => d.documentId)).toEqual([docA.documentId, docB.documentId]);
    expect(listed[0]?.updatedAt).toBe("2026-12-08T10:03:00.000Z");
    expect(listed[1]?.updatedAt).toBe("2026-12-08T10:02:00.000Z");

    // Cold-cache store (simulating restart) reads in a single round trip with real path & metadata.
    const coldStore = new CloudDocumentStore({
      baseUrl: gw.baseUrl,
      getToken: () => "tok-list",
      projectKey: "cycle",
    });
    const reqsBeforeRead = gw.requests.length;
    const snap = await coldStore.read({ documentId: docA.documentId });
    expect(gw.requests.length - reqsBeforeRead).toBe(1);
    expect(snap.path).toBe(listed[0]?.path);
    expect(snap.latestVersion).toBe(2);
    expect(snap.updatedAt).toBe("2026-12-08T10:03:00.000Z");
  });

  test("daemon keeps cloud store after sign-out so documents/read and documents/list return unauthenticated instead of not_configured", async () => {
    const token = "cyc_gw_signout_docs_token";
    const gw = await startFakeGateway({ token, projectKey: "cycle" });
    cleanups.push(gw.stop);

    const dataDir = await mkdtemp(join(tmpdir(), "cycle-daemon-signout-docs-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const fake = fakeAgent({}, { mcpHttp: true });
    const daemon = await Daemon.start({
      dataDir,
      agents: [fake.definition],
      documentProjectKey: "cycle",
    });
    cleanups.push(() => daemon.close());

    const c = await connectClient(daemon);
    const rpcReason = async (run: () => Promise<unknown>) => {
      try {
        await run();
        return "ok";
      } catch (e) {
        return (e as { data?: { reason?: string } }).data?.reason;
      }
    };

    // Before sign-in, with documentProjectKey configured: unauthenticated.
    expect(
      await rpcReason(() =>
        c.agent.request(P.documentsList.name as `_${string}`, { projectKey: "cycle" }),
      ),
    ).toBe("unauthenticated");
    expect(
      await rpcReason(() =>
        c.agent.request(P.documentsRead.name as `_${string}`, { documentId: "doc-1" }),
      ),
    ).toBe("unauthenticated");

    // Sign in, then sign out: still unauthenticated, not not_configured.
    await c.agent.request(P.gatewaySet.name as `_${string}`, {
      baseUrl: gw.baseUrl,
      token,
      userId: "user-1",
      label: "desktop",
    });
    await c.agent.request(P.gatewayClear.name as `_${string}`, {});

    expect(
      await rpcReason(() =>
        c.agent.request(P.documentsList.name as `_${string}`, { projectKey: "cycle" }),
      ),
    ).toBe("unauthenticated");
    expect(
      await rpcReason(() =>
        c.agent.request(P.documentsRead.name as `_${string}`, { documentId: "doc-1" }),
      ),
    ).toBe("unauthenticated");
  });

  test("repo-matched document remains readable via _cycle/documents/read after gateway cache clear and daemon restart", async () => {
    const token = "cyc_gw_persist_doc_project_token";
    const gw = await startFakeGateway({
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

    const dataDir = await mkdtemp(join(tmpdir(), "cycle-daemon-persist-doc-proj-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const matchedRepo = join(dataDir, "cycle-repo");
    await initGitRepoWithRemote(matchedRepo, "https://github.com/OhMyJames/cycle.git");

    const fake1 = fakeAgent({}, { mcpHttp: true });
    const daemon1 = await Daemon.start({
      dataDir,
      agents: [fake1.definition],
    });

    let matchedDocId: string;
    try {
      const c1 = await connectClient(daemon1);
      await c1.agent.request(P.gatewaySet.name as `_${string}`, {
        baseUrl: gw.baseUrl,
        token,
        userId: "user-1",
        label: "desktop",
      });
      await c1.agent.request(P.trustSet.name as `_${string}`, {
        path: matchedRepo,
        trusted: true,
      });

      await c1.agent.request(methods.agent.session.new, { cwd: matchedRepo });
      const docsServer = findDocsServer(fake1.log.news[0]) as HttpMcpServer;
      expect(docsServer).toBeDefined();

      const created = await callMcpTool(docsServer, "create_document", {
        title: "Persisted Plan",
        content: "# Plan v1",
      });
      expect(created.isError).toBe(false);
      matchedDocId = (JSON.parse(created.text) as { documentId: string }).documentId;

      const updated = await callMcpTool(docsServer, "update_document", {
        documentId: matchedDocId,
        content: "# Plan v2",
        baseVersion: 1,
      });
      expect(updated.isError).toBe(false);

      // Trigger gateway.onChange -> cloudStore.clearCache() without restart.
      await c1.agent.request(P.gatewaySet.name as `_${string}`, {
        baseUrl: gw.baseUrl,
        token,
        userId: "user-1",
        label: "desktop-refreshed",
      });

      const afterClear = (await c1.agent.request(P.documentsRead.name as `_${string}`, {
        documentId: matchedDocId,
      })) as P.DocumentReadResult;
      expect(afterClear.content).toBe("# Plan v2");
      expect(afterClear.version).toBe(2);
    } finally {
      await daemon1.close();
    }

    // Restart daemon with no configured fallback projectKey: read still resolves infra.CYC from cycle.db.
    const fake2 = fakeAgent({}, { mcpHttp: true });
    const daemon2 = await Daemon.start({
      dataDir,
      agents: [fake2.definition],
    });
    try {
      const c2 = await connectClient(daemon2);
      const latest = (await c2.agent.request(P.documentsRead.name as `_${string}`, {
        documentId: matchedDocId,
      })) as P.DocumentReadResult;
      expect(latest.content).toBe("# Plan v2");
      expect(latest.version).toBe(2);
      expect(latest.latestVersion).toBe(2);

      const v1 = (await c2.agent.request(P.documentsRead.name as `_${string}`, {
        documentId: matchedDocId,
        version: 1,
      })) as P.DocumentReadResult;
      expect(v1.content).toBe("# Plan v1");
      expect(v1.version).toBe(1);
    } finally {
      await daemon2.close();
    }

    // Restart daemon with a different configured fallback projectKey: persisted project still wins over fallback.
    const fake3 = fakeAgent({}, { mcpHttp: true });
    const daemon3 = await Daemon.start({
      dataDir,
      agents: [fake3.definition],
      documentProjectKey: "cfg.FALLBACK",
    });
    cleanups.push(() => daemon3.close());

    const c3 = await connectClient(daemon3);
    const withFallback = (await c3.agent.request(P.documentsRead.name as `_${string}`, {
      documentId: matchedDocId,
    })) as P.DocumentReadResult;
    expect(withFallback.content).toBe("# Plan v2");
    expect(withFallback.version).toBe(2);
  });

  test("_cycle/documents/list serves repo-matched projects with or without config fallback and returns empty list for unknown projects", async () => {
    const token = "cyc_gw_list_matched_proj_token";
    const gw = await startFakeGateway({
      token,
      projectKey: "cfg.FALLBACK",
      projects: [
        {
          key: "infra.CYC",
          name: "Cycle",
          repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
        },
      ],
    });
    cleanups.push(gw.stop);

    const dataDir = await mkdtemp(join(tmpdir(), "cycle-daemon-list-matched-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const matchedRepo = join(dataDir, "cycle-repo");
    await initGitRepoWithRemote(matchedRepo, "https://github.com/OhMyJames/cycle.git");

    const fake1 = fakeAgent({}, { mcpHttp: true });
    const daemon1 = await Daemon.start({
      dataDir,
      agents: [fake1.definition],
    });

    let matchedDocId: string;
    try {
      const c1 = await connectClient(daemon1);
      await c1.agent.request(P.gatewaySet.name as `_${string}`, {
        baseUrl: gw.baseUrl,
        token,
        userId: "user-1",
        label: "desktop",
      });
      await c1.agent.request(P.trustSet.name as `_${string}`, {
        path: matchedRepo,
        trusted: true,
      });

      await c1.agent.request(methods.agent.session.new, { cwd: matchedRepo });
      const docsServer = findDocsServer(fake1.log.news[0]) as HttpMcpServer;
      expect(docsServer).toBeDefined();

      const created = await callMcpTool(docsServer, "create_document", {
        title: "Listed Plan",
        content: "# Listed v1",
      });
      expect(created.isError).toBe(false);
      matchedDocId = (JSON.parse(created.text) as { documentId: string }).documentId;

      const listedMatched = (await c1.agent.request(P.documentsList.name as `_${string}`, {
        projectKey: "infra.CYC",
      })) as P.DocumentListResult;
      expect(listedMatched.documents.map((d) => d.documentId)).toEqual([matchedDocId]);

      const listedUnknown = (await c1.agent.request(P.documentsList.name as `_${string}`, {
        projectKey: "unknown.PROJ",
      })) as P.DocumentListResult;
      expect(listedUnknown).toEqual({ documents: [] });
    } finally {
      await daemon1.close();
    }

    // With a different configured fallback projectKey, both the repo-matched project and fallback are listable.
    const fake2 = fakeAgent({}, { mcpHttp: true });
    const daemon2 = await Daemon.start({
      dataDir,
      agents: [fake2.definition],
      documentProjectKey: "cfg.FALLBACK",
    });
    cleanups.push(() => daemon2.close());

    const c2 = await connectClient(daemon2);
    const listedMatchedWithFallback = (await c2.agent.request(
      P.documentsList.name as `_${string}`,
      { projectKey: "infra.CYC" },
    )) as P.DocumentListResult;
    expect(listedMatchedWithFallback.documents.map((d) => d.documentId)).toEqual([matchedDocId]);

    const listedFallback = (await c2.agent.request(P.documentsList.name as `_${string}`, {
      projectKey: "cfg.FALLBACK",
    })) as P.DocumentListResult;
    expect(listedFallback).toEqual({ documents: [] });

    const listedUnknownWithFallback = (await c2.agent.request(
      P.documentsList.name as `_${string}`,
      { projectKey: "unknown.PROJ" },
    )) as P.DocumentListResult;
    expect(listedUnknownWithFallback).toEqual({ documents: [] });

    // Signed-in user with no config and no cloud projects gets empty list instead of unavailable.
    const emptyGw = await startFakeGateway({ token, projects: [] });
    cleanups.push(emptyGw.stop);
    const emptyDir = await mkdtemp(join(tmpdir(), "cycle-daemon-list-empty-"));
    cleanups.push(() => rm(emptyDir, { recursive: true, force: true }));
    const emptyDaemon = await Daemon.start({
      dataDir: emptyDir,
      agents: [fakeAgent({}, { mcpHttp: true }).definition],
    });
    cleanups.push(() => emptyDaemon.close());
    const cEmpty = await connectClient(emptyDaemon);
    await cEmpty.agent.request(P.gatewaySet.name as `_${string}`, {
      baseUrl: emptyGw.baseUrl,
      token,
      userId: "user-1",
      label: "desktop",
    });
    const emptyRes = (await cEmpty.agent.request(P.documentsList.name as `_${string}`, {
      projectKey: "any.PROJ",
    })) as P.DocumentListResult;
    expect(emptyRes).toEqual({ documents: [] });
  });

  test("session MCP read_document and update_document use persisted document project after cache clear or restart when /v1/projects status flips", async () => {
    const token = "cyc_gw_mcp_doc_routing_token";
    let failProjects = false;
    const gw = await startFakeGateway({
      token,
      projectKey: "cfg.FALLBACK",
      projects: [
        {
          key: "infra.CYC",
          name: "Cycle",
          repo: { forge: "github", url: "https://github.com/OhMyJames/cycle.git" },
        },
      ],
      onRequest: (_req, url) => {
        if (url.pathname === "/v1/projects" && failProjects) {
          return json(503, { error: "unavailable" });
        }
        return undefined;
      },
    });
    cleanups.push(gw.stop);

    const dataDir = await mkdtemp(join(tmpdir(), "cycle-daemon-mcp-doc-routing-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const matchedRepo = join(dataDir, "cycle-repo");
    await initGitRepoWithRemote(matchedRepo, "https://github.com/OhMyJames/cycle.git");

    // 1) Forward scenario: create in repo-matched project (infra.CYC), then clearCache + /v1/projects fails with fallback configured.
    const fake1 = fakeAgent({}, { mcpHttp: true });
    const daemon1 = await Daemon.start({
      dataDir,
      agents: [fake1.definition],
      documentProjectKey: "cfg.FALLBACK",
    });

    let matchedSessionId: string;
    let matchedDocId: string;
    try {
      const c1 = await connectClient(daemon1);
      await c1.agent.request(P.gatewaySet.name as `_${string}`, {
        baseUrl: gw.baseUrl,
        token,
        userId: "user-1",
        label: "desktop",
      });
      await c1.agent.request(P.trustSet.name as `_${string}`, {
        path: matchedRepo,
        trusted: true,
      });

      const createdSess = await c1.agent.request(methods.agent.session.new, { cwd: matchedRepo });
      matchedSessionId = createdSess.sessionId;
      const docsServer1 = findDocsServer(fake1.log.news[0]) as HttpMcpServer;
      expect(docsServer1).toBeDefined();

      const created = await callMcpTool(docsServer1, "create_document", {
        title: "Repo Matched Doc",
        content: "# v1 in infra.CYC",
      });
      expect(created.isError).toBe(false);
      matchedDocId = (JSON.parse(created.text) as { documentId: string }).documentId;

      // Clear in-memory caches via gatewaySet while /v1/projects is failing, then resume session so session cache binds to cfg.FALLBACK.
      failProjects = true;
      await c1.agent.request(P.gatewaySet.name as `_${string}`, {
        baseUrl: gw.baseUrl,
        token,
        userId: "user-1",
        label: "desktop-refreshed",
      });

      const readAfterClear = await callMcpTool(docsServer1, "read_document", {
        documentId: matchedDocId,
      });
      expect(readAfterClear.isError).toBe(false);
      expect(JSON.parse(readAfterClear.text)).toMatchObject({
        version: 1,
        content: "# v1 in infra.CYC",
      });

      const updatedAfterClear = await callMcpTool(docsServer1, "update_document", {
        documentId: matchedDocId,
        content: "# v2 after clear",
        baseVersion: 1,
      });
      expect(updatedAfterClear.isError).toBe(false);
      expect(JSON.parse(updatedAfterClear.text)).toMatchObject({
        documentId: matchedDocId,
        version: 2,
      });
    } finally {
      await daemon1.close();
    }

    // Restart daemon while /loop/rpc is still failing and fallback config is set.
    // Resuming the session pins the session to cfg.FALLBACK, yet MCP read/update on matchedDocId must still route to infra.CYC.
    const fake2 = fakeAgent({}, { mcpHttp: true });
    const daemon2 = await Daemon.start({
      dataDir,
      agents: [fake2.definition],
      documentProjectKey: "cfg.FALLBACK",
    });

    let fallbackSessionId: string;
    let fallbackDocId: string;
    try {
      const c2 = await connectClient(daemon2);
      await c2.agent.request(methods.agent.session.resume, {
        sessionId: matchedSessionId,
        cwd: matchedRepo,
      });
      await c2.agent.request(methods.agent.session.prompt, {
        sessionId: matchedSessionId,
        prompt: [{ type: "text", text: "continue" }],
      });
      await until(() => fake2.log.resumes.length === 1, "matched session to resume on daemon2");
      const resumedServer = findDocsServer(fake2.log.resumes[0]) as HttpMcpServer;
      expect(resumedServer).toBeDefined();

      const readAfterRestart = await callMcpTool(resumedServer, "read_document", {
        documentId: matchedDocId,
      });
      expect(readAfterRestart.isError).toBe(false);
      expect(JSON.parse(readAfterRestart.text)).toMatchObject({
        version: 2,
        content: "# v2 after clear",
      });

      const updatedAfterRestart = await callMcpTool(resumedServer, "update_document", {
        documentId: matchedDocId,
        content: "# v3 after restart",
        baseVersion: 2,
      });
      expect(updatedAfterRestart.isError).toBe(false);
      expect(JSON.parse(updatedAfterRestart.text)).toMatchObject({
        documentId: matchedDocId,
        version: 3,
      });

      // 2) Reverse scenario: while /loop/rpc is failing, create a doc in cfg.FALLBACK.
      const fallbackSess = await c2.agent.request(methods.agent.session.new, { cwd: matchedRepo });
      fallbackSessionId = fallbackSess.sessionId;
      const fallbackServer = findDocsServer(fake2.log.news[0]) as HttpMcpServer;
      expect(fallbackServer).toBeDefined();

      const createdFallback = await callMcpTool(fallbackServer, "create_document", {
        title: "Fallback Doc",
        content: "# v1 in cfg.FALLBACK",
      });
      expect(createdFallback.isError).toBe(false);
      fallbackDocId = (JSON.parse(createdFallback.text) as { documentId: string }).documentId;
    } finally {
      await daemon2.close();
    }

    // Restart daemon after /loop/rpc recovers: resuming fallbackSessionId pins the session to infra.CYC,
    // yet MCP read/update on fallbackDocId must still route to cfg.FALLBACK.
    failProjects = false;
    const fake3 = fakeAgent({}, { mcpHttp: true });
    const daemon3 = await Daemon.start({
      dataDir,
      agents: [fake3.definition],
      documentProjectKey: "cfg.FALLBACK",
    });
    cleanups.push(() => daemon3.close());

    const c3 = await connectClient(daemon3);
    await c3.agent.request(methods.agent.session.resume, {
      sessionId: fallbackSessionId,
      cwd: matchedRepo,
    });
    await c3.agent.request(methods.agent.session.prompt, {
      sessionId: fallbackSessionId,
      prompt: [{ type: "text", text: "continue after recovery" }],
    });
    await until(() => fake3.log.resumes.length === 1, "fallback session to resume on daemon3");
    const recoveredServer = findDocsServer(fake3.log.resumes[0]) as HttpMcpServer;
    expect(recoveredServer).toBeDefined();

    const readFallback = await callMcpTool(recoveredServer, "read_document", {
      documentId: fallbackDocId,
    });
    expect(readFallback.isError).toBe(false);
    expect(JSON.parse(readFallback.text)).toMatchObject({
      version: 1,
      content: "# v1 in cfg.FALLBACK",
    });

    const updatedFallback = await callMcpTool(recoveredServer, "update_document", {
      documentId: fallbackDocId,
      content: "# v2 in cfg.FALLBACK after recovery",
      baseVersion: 1,
    });
    expect(updatedFallback.isError).toBe(false);
    expect(JSON.parse(updatedFallback.text)).toMatchObject({
      documentId: fallbackDocId,
      version: 2,
    });

    // Session ownership is still enforced across sessions even when documentId is persisted.
    const otherSess = await c3.agent.request(methods.agent.session.new, { cwd: matchedRepo });
    expect(otherSess.sessionId).not.toBe(fallbackSessionId);
    const otherServer = findDocsServer(fake3.log.news[0]) as HttpMcpServer;
    expect(otherServer).toBeDefined();
    const deniedRead = await callMcpTool(otherServer, "read_document", {
      documentId: fallbackDocId,
    });
    expect(deniedRead.isError).toBe(true);
    expect(deniedRead.text).toContain("another session");
    const deniedUpdate = await callMcpTool(otherServer, "update_document", {
      documentId: fallbackDocId,
      content: "# hijacked",
      baseVersion: 2,
    });
    expect(deniedUpdate.isError).toBe(true);
    expect(deniedUpdate.text).toContain("another session");
  });
});
