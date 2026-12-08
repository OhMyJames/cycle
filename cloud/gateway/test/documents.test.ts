import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { type Authenticator, createAuthenticator } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { createDocumentsApi, type DocumentsApi } from "../src/documents.ts";
import {
  buildDocumentObjectKey,
  MemoryObjectStore,
  type ObjectPutOptions,
  type ObjectStore,
  ObjectStoreError,
} from "../src/documents-objects.ts";
import { sha256Hex } from "../src/http.ts";
import { generateSigningKey, signJwt } from "../src/keys.ts";
import { ACCESS_TOKEN_AUDIENCE } from "../src/oidc-broker.ts";
import { createGatewayHandler } from "../src/server.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";
import type { ProjectInput, User } from "../src/store/types.ts";
import { EXECUTOR_TOKEN_SCOPE, generateGatewayToken } from "../src/tokens.ts";

const BASE = "https://cycle.test/gateway";
let clock = Date.parse("2026-01-01T00:00:00Z");
let store: SqliteGatewayStore;
let key = generateSigningKey();
let auth: Authenticator;
let objects: MemoryObjectStore;
let api: DocumentsApi;

const tick = (ms = 1000) => {
  clock += ms;
};

const makeProject = (keyName: string): ProjectInput => ({
  key: keyName,
  name: `Project ${keyName}`,
  planUrl: "https://plan.example.com",
  planKey: keyName.toUpperCase(),
  repo: {
    forge: "github",
    url: `https://github.com/org/${keyName}`,
    defaultBranch: "main",
    token: null,
  },
  settings: {},
});

const login = (sub: string, admins: string[] = []): User =>
  store.upsertIdentityUser({
    provider: "authentik",
    subject: sub,
    email: `${sub}@x.io`,
    name: sub,
    adminEmails: admins,
  });

const accessJwt = (userId: string, over: Record<string, unknown> = {}) => {
  const iat = Math.floor(clock / 1000);
  return signJwt(key, {
    iss: BASE,
    sub: userId,
    aud: ACCESS_TOKEN_AUDIENCE,
    typ: "access",
    iat,
    exp: iat + 3600,
    ...over,
  });
};

const mintToken = (userId: string, label: string, scopes: string[] = []) => {
  const raw = generateGatewayToken();
  store.mintGatewayTokenReplacingLabel({
    userId,
    label,
    tokenHash: sha256Hex(raw),
    scopes,
  });
  return raw;
};

const callWith = (
  target: DocumentsApi,
  method: string,
  pathAndQuery: string,
  bearer?: string,
  body?: unknown,
) => {
  const [path] = pathAndQuery.split("?") as [string, string?];
  return target.handle(
    new Request(`${BASE}${pathAndQuery}`, {
      method,
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? null : JSON.stringify(body),
    }),
    path,
  ) as Promise<Response>;
};

const call = (method: string, pathAndQuery: string, bearer?: string, body?: unknown) =>
  callWith(api, method, pathAndQuery, bearer, body);

beforeEach(() => {
  clock = Date.parse("2026-01-01T00:00:00Z");
  key = generateSigningKey();
  store = new SqliteGatewayStore(":memory:", { now: () => new Date(clock) });
  auth = createAuthenticator({ store, key, baseUrl: BASE, now: () => clock });
  objects = new MemoryObjectStore();
  api = createDocumentsApi({ store, auth, objectStore: objects });
});

afterEach(() => store.close());

describe("documents API: create, read, list, versions (criteria 1-4)", () => {
  test("creates a document and reads back identical UTF-8 and binary content", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const text = "# Spec\n\n你好世界\n";
    const createdRes = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "docs/spec.md",
      content: text,
      contentType: "text/markdown",
      sessionId: "sess-1",
      via: "http",
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as {
      document: {
        id: string;
        projectKey: string;
        path: string;
        createdBy: string;
        createdAt: string;
        latestVersion: number;
      };
      version: {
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
    };

    const expectedBytes = new TextEncoder().encode(text);
    const expectedHash = createHash("sha256").update(expectedBytes).digest("hex");
    expect(created.document.id).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(created.document.id.includes("spec")).toBe(false);
    expect(created.document.projectKey).toBe("alpha");
    expect(created.document.path).toBe("docs/spec.md");
    expect(created.document.createdBy).toBe(alice.id);
    expect(created.document.latestVersion).toBe(1);
    expect(created.version).toMatchObject({
      documentId: created.document.id,
      version: 1,
      size: expectedBytes.byteLength,
      sha256: expectedHash,
      contentType: "text/markdown",
      createdBy: alice.id,
      sessionId: "sess-1",
      via: "http",
    });

    const readRes = await call("GET", `/v1/projects/alpha/documents/${created.document.id}`, token);
    expect(readRes.status).toBe(200);
    const read = (await readRes.json()) as {
      document: typeof created.document;
      version: typeof created.version;
      encoding: string;
      content: string;
    };
    expect(read.document).toEqual(created.document);
    expect(read.version).toEqual(created.version);
    expect(read.encoding).toBe("utf8");
    expect(read.content).toBe(text);

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00]);
    const pngBase64 = Buffer.from(pngBytes).toString("base64");
    const binCreate = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "assets/logo.png",
      content: pngBase64,
      encoding: "base64",
      contentType: "image/png",
    });
    expect(binCreate.status).toBe(201);
    const binDoc = (await binCreate.json()) as { document: { id: string } };
    const binRead = await call("GET", `/v1/projects/alpha/documents/${binDoc.document.id}`, token);
    expect(binRead.status).toBe(200);
    const binBody = (await binRead.json()) as {
      encoding: string;
      content: string;
      version: { size: number; contentType: string };
    };
    expect(binBody.encoding).toBe("base64");
    expect(binBody.content).toBe(pngBase64);
    expect(binBody.version.size).toBe(pngBytes.byteLength);
    expect(binBody.version.contentType).toBe("image/png");
  });

  test("appends version 2 with baseVersion=1, lists versions and directory, reads v1 and v2", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const c1 = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "plans/a.md",
      content: "version one",
      contentType: "text/markdown",
    });
    expect(c1.status).toBe(201);
    const docId = ((await c1.json()) as { document: { id: string } }).document.id;

    const c2 = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "plans2/b.md",
      content: "other dir",
    });
    expect(c2.status).toBe(201);

    tick();
    const v2Res = await call("POST", `/v1/projects/alpha/documents/${docId}/versions`, token, {
      baseVersion: 1,
      content: "version two",
      contentType: "text/markdown",
    });
    expect(v2Res.status).toBe(201);
    const v2 = (await v2Res.json()) as {
      document: { latestVersion: number };
      version: { version: number };
    };
    expect(v2.document.latestVersion).toBe(2);
    expect(v2.version.version).toBe(2);

    const readV1 = await call("GET", `/v1/projects/alpha/documents/${docId}?version=1`, token);
    expect(readV1.status).toBe(200);
    expect(((await readV1.json()) as { content: string }).content).toBe("version one");

    const readV2 = await call("GET", `/v1/projects/alpha/documents/${docId}?version=2`, token);
    expect(readV2.status).toBe(200);
    expect(((await readV2.json()) as { content: string }).content).toBe("version two");

    const readLatest = await call("GET", `/v1/projects/alpha/documents/${docId}`, token);
    expect(readLatest.status).toBe(200);
    expect(((await readLatest.json()) as { content: string }).content).toBe("version two");

    const versionsRes = await call("GET", `/v1/projects/alpha/documents/${docId}/versions`, token);
    expect(versionsRes.status).toBe(200);
    const versions = (await versionsRes.json()) as { versions: { version: number }[] };
    expect(versions.versions.map((v) => v.version)).toEqual([1, 2]);

    const listAll = await call("GET", "/v1/projects/alpha/documents", token);
    expect(listAll.status).toBe(200);
    expect(
      ((await listAll.json()) as { documents: { path: string }[] }).documents.map((d) => d.path),
    ).toEqual(["plans/a.md", "plans2/b.md"]);

    const listPrefixed = await call("GET", "/v1/projects/alpha/documents?prefix=plans", token);
    expect(listPrefixed.status).toBe(200);
    expect(
      ((await listPrefixed.json()) as { documents: { path: string }[] }).documents.map(
        (d) => d.path,
      ),
    ).toEqual(["plans/a.md"]);

    const cUpper = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "Plans/upper.md",
      content: "upper dir",
    });
    expect(cUpper.status).toBe(201);
    const listUpper = await call("GET", "/v1/projects/alpha/documents?prefix=Plans", token);
    expect(listUpper.status).toBe(200);
    expect(
      ((await listUpper.json()) as { documents: { path: string }[] }).documents.map((d) => d.path),
    ).toEqual(["Plans/upper.md"]);
    const listLower = await call("GET", "/v1/projects/alpha/documents?prefix=plans", token);
    expect(
      ((await listLower.json()) as { documents: { path: string }[] }).documents.map((d) => d.path),
    ).toEqual(["plans/a.md"]);
  });

  test("rejects stale baseVersion with 409 conflict and leaves latest version unchanged", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const c = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "notes.md",
      content: "v1",
    });
    const docId = ((await c.json()) as { document: { id: string } }).document.id;

    const v2 = await call("POST", `/v1/projects/alpha/documents/${docId}/versions`, token, {
      baseVersion: 1,
      content: "v2",
    });
    expect(v2.status).toBe(201);

    const stale = await call("POST", `/v1/projects/alpha/documents/${docId}/versions`, token, {
      baseVersion: 1,
      content: "stale write",
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "version_conflict", latestVersion: 2 });

    const latest = await call("GET", `/v1/projects/alpha/documents/${docId}`, token);
    const body = (await latest.json()) as {
      document: { latestVersion: number };
      content: string;
    };
    expect(body.document.latestVersion).toBe(2);
    expect(body.content).toBe("v2");
  });

  test("concurrent writers with same baseVersion: only one wins and object matches committed sha256", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const slowObjects = new MemoryObjectStore();
    const origPut = slowObjects.put.bind(slowObjects);
    slowObjects.put = async (k: string, bytes: Uint8Array, opts?: ObjectPutOptions) => {
      await Bun.sleep(15);
      return origPut(k, bytes, opts);
    };
    const slowApi = createDocumentsApi({ store, auth, objectStore: slowObjects });

    const c = await callWith(slowApi, "POST", "/v1/projects/alpha/documents", token, {
      path: "race.md",
      content: "v1",
    });
    const docId = ((await c.json()) as { document: { id: string } }).document.id;

    const [r1, r2] = await Promise.all([
      callWith(slowApi, "POST", `/v1/projects/alpha/documents/${docId}/versions`, token, {
        baseVersion: 1,
        content: "writer-A",
      }),
      callWith(slowApi, "POST", `/v1/projects/alpha/documents/${docId}/versions`, token, {
        baseVersion: 1,
        content: "writer-B",
      }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);

    const latest = await callWith(slowApi, "GET", `/v1/projects/alpha/documents/${docId}`, token);
    const body = (await latest.json()) as {
      document: { latestVersion: number };
      version: { sha256: string };
      content: string;
    };
    expect(body.document.latestVersion).toBe(2);
    const actualSha = createHash("sha256")
      .update(new TextEncoder().encode(body.content))
      .digest("hex");
    expect(actualSha).toBe(body.version.sha256);
  });

  test("re-checks latest_version after object put if DB advanced in between", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const c = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "db-race.md",
      content: "v1",
    });
    const docId = ((await c.json()) as { document: { id: string } }).document.id;

    let injected = false;
    const racingObjects: ObjectStore = {
      async put(k, bytes, opts) {
        await objects.put(k, bytes, opts);
        if (!injected) {
          injected = true;
          const scope = {
            kind: "project" as const,
            userId: alice.id,
            admin: false,
            projectKeys: new Set(["alpha"]),
          };
          store.appendDocumentVersion(scope, {
            documentId: docId,
            projectKey: "alpha",
            baseVersion: 1,
            size: 2,
            sha256: "a".repeat(64),
          });
        }
      },
      get: (k) => objects.get(k),
      head: (k) => objects.head(k),
    };
    const racingApi = createDocumentsApi({ store, auth, objectStore: racingObjects });
    const res = await callWith(
      racingApi,
      "POST",
      `/v1/projects/alpha/documents/${docId}/versions`,
      token,
      { baseVersion: 1, content: "v2-late" },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "version_conflict", latestVersion: 2 });
  });

  test("rejects duplicate path in the same project, allows same path in another project", async () => {
    const admin = login("boss", ["boss@x.io"]);
    store.createProject(makeProject("alpha"));
    store.createProject(makeProject("beta"));
    const token = accessJwt(admin.id);

    const first = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "readme.md",
      content: "alpha",
    });
    expect(first.status).toBe(201);

    const dup = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "readme.md",
      content: "alpha duplicate",
    });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ error: "document_exists" });

    const otherProject = await call("POST", "/v1/projects/beta/documents", token, {
      path: "readme.md",
      content: "beta",
    });
    expect(otherProject.status).toBe(201);

    const fileThenChild = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "notes",
      content: "file",
    });
    expect(fileThenChild.status).toBe(201);
    const childCollision = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "notes/todo.md",
      content: "child",
    });
    expect(childCollision.status).toBe(409);

    const dirChild = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "specs/sub/a.md",
      content: "nested",
    });
    expect(dirChild.status).toBe(201);
    const parentCollision = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "specs/sub",
      content: "conflict",
    });
    expect(parentCollision.status).toBe(409);
    const rootDirCollision = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "specs",
      content: "conflict",
    });
    expect(rootDirCollision.status).toBe(409);
  });
});

describe("documents API: scope, membership, admin, auth (criteria 5-7)", () => {
  test("non-member gets identical status and body as nonexistent document/project on all operations", async () => {
    const alice = login("alice");
    const bob = login("bob");
    store.createProject(makeProject("alpha"));
    store.createProject(makeProject("beta"));
    store.addProjectMember("alpha", alice.id);
    store.addProjectMember("beta", bob.id);

    const aliceToken = accessJwt(alice.id);
    const bobToken = accessJwt(bob.id);

    const c = await call("POST", "/v1/projects/alpha/documents", aliceToken, {
      path: "secret.md",
      content: "top secret",
    });
    expect(c.status).toBe(201);
    const docId = ((await c.json()) as { document: { id: string } }).document.id;

    const assertSameAsNotFound = async (nonMemberRes: Response, missingRes: Response) => {
      expect(nonMemberRes.status).toBe(404);
      expect(missingRes.status).toBe(404);
      expect(await nonMemberRes.text()).toBe(await missingRes.text());
    };

    await assertSameAsNotFound(
      await call("GET", `/v1/projects/alpha/documents/${docId}`, bobToken),
      await call("GET", "/v1/projects/beta/documents/nonexistent-id", bobToken),
    );
    await assertSameAsNotFound(
      await call("GET", `/v1/projects/alpha/documents/${docId}?version=1`, bobToken),
      await call("GET", "/v1/projects/beta/documents/nonexistent-id?version=1", bobToken),
    );
    await assertSameAsNotFound(
      await call("GET", "/v1/projects/alpha/documents", bobToken),
      await call("GET", "/v1/projects/ghost/documents", bobToken),
    );
    await assertSameAsNotFound(
      await call("GET", `/v1/projects/alpha/documents/${docId}/versions`, bobToken),
      await call("GET", "/v1/projects/beta/documents/nonexistent-id/versions", bobToken),
    );
    await assertSameAsNotFound(
      await call("POST", `/v1/projects/alpha/documents/${docId}/versions`, bobToken, {
        baseVersion: 99,
        content: "hijack",
      }),
      await call("POST", "/v1/projects/beta/documents/nonexistent-id/versions", bobToken, {
        baseVersion: 99,
        content: "hijack",
      }),
    );
    await assertSameAsNotFound(
      await call("POST", "/v1/projects/alpha/documents", bobToken, {
        path: "secret.md",
        content: "probe",
      }),
      await call("POST", "/v1/projects/ghost/documents", bobToken, {
        path: "secret.md",
        content: "probe",
      }),
    );
  });

  test("admin accesses any project; member only own project; cross-project document id returns 404", async () => {
    const admin = login("boss", ["boss@x.io"]);
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.createProject(makeProject("beta"));
    store.addProjectMember("alpha", alice.id);

    const adminToken = accessJwt(admin.id);
    const aliceToken = accessJwt(alice.id);

    const betaCreate = await call("POST", "/v1/projects/beta/documents", adminToken, {
      path: "design.md",
      content: "beta design",
    });
    expect(betaCreate.status).toBe(201);
    const betaDocId = ((await betaCreate.json()) as { document: { id: string } }).document.id;

    expect((await call("GET", `/v1/projects/beta/documents/${betaDocId}`, adminToken)).status).toBe(
      200,
    );
    expect((await call("GET", "/v1/projects/beta/documents", adminToken)).status).toBe(200);

    const crossAdmin = await call("GET", `/v1/projects/alpha/documents/${betaDocId}`, adminToken);
    const missingAdmin = await call("GET", "/v1/projects/alpha/documents/missing-doc", adminToken);
    const missingBody = await missingAdmin.text();
    expect(crossAdmin.status).toBe(404);
    expect(await crossAdmin.text()).toBe(missingBody);

    const crossAlice = await call("GET", `/v1/projects/alpha/documents/${betaDocId}`, aliceToken);
    expect(crossAlice.status).toBe(404);
    expect(await crossAlice.text()).toBe(missingBody);

    expect(
      (await call("GET", `/v1/projects/alpha/documents/${betaDocId}/versions`, adminToken)).status,
    ).toBe(404);
    expect(
      (
        await call("POST", `/v1/projects/alpha/documents/${betaDocId}/versions`, adminToken, {
          baseVersion: 1,
          content: "wrong project",
        })
      ).status,
    ).toBe(404);
  });

  test("rejects unauthenticated requests with 401 and executor tokens with 403", async () => {
    const admin = login("boss", ["boss@x.io"]);
    store.createProject(makeProject("alpha"));

    const adminToken = accessJwt(admin.id);
    const created = await call("POST", "/v1/projects/alpha/documents", adminToken, {
      path: "doc.md",
      content: "hello",
    });
    const docId = ((await created.json()) as { document: { id: string } }).document.id;

    expect((await call("GET", "/v1/projects/alpha/documents")).status).toBe(401);
    expect((await call("GET", `/v1/projects/alpha/documents/${docId}`, "invalid-jwt")).status).toBe(
      401,
    );
    expect(
      (
        await call("POST", "/v1/projects/alpha/documents", undefined, {
          path: "x.md",
          content: "x",
        })
      ).status,
    ).toBe(401);

    const execToken = mintToken(admin.id, "runner", [EXECUTOR_TOKEN_SCOPE]);
    expect((await call("GET", "/v1/projects/alpha/documents", execToken)).status).toBe(403);
    expect((await call("GET", `/v1/projects/alpha/documents/${docId}`, execToken)).status).toBe(
      403,
    );
    expect(
      (await call("GET", `/v1/projects/alpha/documents/${docId}/versions`, execToken)).status,
    ).toBe(403);
    expect(
      (
        await call("POST", "/v1/projects/alpha/documents", execToken, {
          path: "from-exec.md",
          content: "nope",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("POST", `/v1/projects/alpha/documents/${docId}/versions`, execToken, {
          baseVersion: 1,
          content: "nope",
        })
      ).status,
    ).toBe(403);

    const normalGatewayToken = mintToken(admin.id, "cli", []);
    expect(
      (await call("GET", `/v1/projects/alpha/documents/${docId}`, normalGatewayToken)).status,
    ).toBe(200);
  });
});

describe("documents API: object store failures & partial failures (criterion 9)", () => {
  test("object store put failure returns 503 with reason and inserts no DB row", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    let failPut = true;
    const flakyStore: ObjectStore = {
      async put(k, bytes, opts) {
        if (failPut)
          throw new ObjectStoreError(
            "put",
            "ServiceUnavailable",
            "bucket secret-bucket at https://s3.internal unreachable",
          );
        return objects.put(k, bytes, opts);
      },
      get: (k) => objects.get(k),
      head: (k) => objects.head(k),
    };
    const flakyApi = createDocumentsApi({ store, auth, objectStore: flakyStore });
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const createFail = await callWith(flakyApi, "POST", "/v1/projects/alpha/documents", token, {
        path: "doc.md",
        content: "v1",
      });
      expect(createFail.status).toBe(503);
      const createFailBody = (await createFail.json()) as { error: string; message: string };
      expect(createFailBody.error).toBe("object_store_unavailable");
      expect(createFailBody.message.length).toBeGreaterThan(0);
      expect(createFailBody.message).not.toContain("secret-bucket");
      expect(createFailBody.message).not.toContain("s3.internal");
      expect(errSpy).toHaveBeenCalled();

      const listAfterCreateFail = await callWith(
        flakyApi,
        "GET",
        "/v1/projects/alpha/documents",
        token,
      );
      expect(((await listAfterCreateFail.json()) as { documents: unknown[] }).documents).toEqual(
        [],
      );

      failPut = false;
      const createOk = await callWith(flakyApi, "POST", "/v1/projects/alpha/documents", token, {
        path: "doc.md",
        content: "v1",
      });
      expect(createOk.status).toBe(201);
      const docId = ((await createOk.json()) as { document: { id: string } }).document.id;

      failPut = true;
      const appendFail = await callWith(
        flakyApi,
        "POST",
        `/v1/projects/alpha/documents/${docId}/versions`,
        token,
        { baseVersion: 1, content: "v2" },
      );
      expect(appendFail.status).toBe(503);
      const appendFailBody = (await appendFail.json()) as { error: string; message: string };
      expect(appendFailBody.error).toBe("object_store_unavailable");
      expect(appendFailBody.message.length).toBeGreaterThan(0);
      expect(appendFailBody.message).not.toContain("secret-bucket");
      expect(appendFailBody.message).not.toContain("s3.internal");

      const versions = await callWith(
        flakyApi,
        "GET",
        `/v1/projects/alpha/documents/${docId}/versions`,
        token,
      );
      expect(((await versions.json()) as { versions: { version: number }[] }).versions.length).toBe(
        1,
      );

      const readLatest = await callWith(
        flakyApi,
        "GET",
        `/v1/projects/alpha/documents/${docId}`,
        token,
      );
      expect(readLatest.status).toBe(200);
      expect(((await readLatest.json()) as { content: string }).content).toBe("v1");
    } finally {
      errSpy.mockRestore();
    }
  });

  test("object store put succeeds then DB write fails: logs orphan trace and does not break reads", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const c = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "doc.md",
      content: "v1",
    });
    const docId = ((await c.json()) as { document: { id: string } }).document.id;

    const origAppend = store.appendDocumentVersion.bind(store);
    const origCreate = store.createDocument.bind(store);
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    store.appendDocumentVersion = () => {
      throw new Error("simulated sqlite write failure");
    };
    store.createDocument = () => {
      throw new Error("simulated sqlite create failure");
    };

    try {
      const failCreate = await call("POST", "/v1/projects/alpha/documents", token, {
        path: "orphan.md",
        content: "v1-orphan",
      });
      expect(failCreate.status).toBe(500);

      const failRes = await call("POST", `/v1/projects/alpha/documents/${docId}/versions`, token, {
        baseVersion: 1,
        content: "v2-orphan",
      });
      expect(failRes.status).toBe(500);

      const logged = errSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
      expect(logged).toContain("simulated sqlite create failure");
      expect(logged).toContain("simulated sqlite write failure");
      expect(logged).toContain(buildDocumentObjectKey("alpha", docId, 2));
    } finally {
      store.appendDocumentVersion = origAppend;
      store.createDocument = origCreate;
      errSpy.mockRestore();
    }

    const orphanKey = buildDocumentObjectKey("alpha", docId, 2);
    expect(objects.keys()).toContain(orphanKey);

    const read = await call("GET", `/v1/projects/alpha/documents/${docId}`, token);
    expect(read.status).toBe(200);
    const body = (await read.json()) as {
      document: { latestVersion: number };
      content: string;
    };
    expect(body.document.latestVersion).toBe(1);
    expect(body.content).toBe("v1");
  });

  test("object store get failure returns 503 with fixed reason and logs detail", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const failingGet: ObjectStore = {
      put: (k, bytes, opts) => objects.put(k, bytes, opts),
      async get() {
        throw new ObjectStoreError("get", "NetworkError", "connection reset to internal-s3-host");
      },
      head: (k) => objects.head(k),
    };
    const flakyApi = createDocumentsApi({ store, auth, objectStore: failingGet });

    const c = await callWith(flakyApi, "POST", "/v1/projects/alpha/documents", token, {
      path: "doc.md",
      content: "v1",
    });
    const docId = ((await c.json()) as { document: { id: string } }).document.id;

    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await callWith(flakyApi, "GET", `/v1/projects/alpha/documents/${docId}`, token);
      expect(r.status).toBe(503);
      const body = (await r.json()) as { error: string; message: string };
      expect(body.error).toBe("object_store_unavailable");
      expect(body.message.length).toBeGreaterThan(0);
      expect(body.message).not.toContain("internal-s3-host");
      expect(errSpy).toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("documents API: size limit and path validation (criterion 10)", () => {
  test("rejects content exceeding maxBytes with 413 stating the limit", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const smallApi = createDocumentsApi({ store, auth, objectStore: objects, maxBytes: 16 });

    const tooBigCreate = await callWith(smallApi, "POST", "/v1/projects/alpha/documents", token, {
      path: "big.txt",
      content: "0123456789abcdefX",
    });
    expect(tooBigCreate.status).toBe(413);
    const body1 = (await tooBigCreate.json()) as {
      error: string;
      maxBytes: number;
      message: string;
    };
    expect(body1.error).toBe("payload_too_large");
    expect(body1.maxBytes).toBe(16);
    expect(body1.message).toContain("16");

    const okCreate = await callWith(smallApi, "POST", "/v1/projects/alpha/documents", token, {
      path: "ok.txt",
      content: "0123456789abcdef",
    });
    expect(okCreate.status).toBe(201);
    const docId = ((await okCreate.json()) as { document: { id: string } }).document.id;

    const tooBigAppend = await callWith(
      smallApi,
      "POST",
      `/v1/projects/alpha/documents/${docId}/versions`,
      token,
      {
        baseVersion: 1,
        content: Buffer.alloc(17, 0x41).toString("base64"),
        encoding: "base64",
      },
    );
    expect(tooBigAppend.status).toBe(413);
    const body2 = (await tooBigAppend.json()) as {
      error: string;
      maxBytes: number;
      message: string;
    };
    expect(body2.error).toBe("payload_too_large");
    expect(body2.maxBytes).toBe(16);
    expect(body2.message).toContain("16");
  });

  test("accepts newline-heavy and control-char UTF-8 documents up to maxBytes despite JSON escaping expansion", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const limit = 100_000;
    const boundedApi = createDocumentsApi({ store, auth, objectStore: objects, maxBytes: limit });

    const newlines = "\n".repeat(limit);
    const okCreate = await callWith(boundedApi, "POST", "/v1/projects/alpha/documents", token, {
      path: "newlines.txt",
      content: newlines,
    });
    expect(okCreate.status).toBe(201);
    const docId = ((await okCreate.json()) as { document: { id: string } }).document.id;

    const readBack = await callWith(
      boundedApi,
      "GET",
      `/v1/projects/alpha/documents/${docId}`,
      token,
    );
    expect(readBack.status).toBe(200);
    expect(((await readBack.json()) as { content: string }).content).toBe(newlines);

    const tooManyNewlines = "\n".repeat(limit + 1);
    const tooBig = await callWith(
      boundedApi,
      "POST",
      `/v1/projects/alpha/documents/${docId}/versions`,
      token,
      { baseVersion: 1, content: tooManyNewlines },
    );
    expect(tooBig.status).toBe(413);
  });

  test("rejects invalid contentType and requires maxBytes >= 1", async () => {
    expect(() => createDocumentsApi({ store, auth, objectStore: objects, maxBytes: 0 })).toThrow();
    expect(() => createDocumentsApi({ store, auth, objectStore: objects, maxBytes: -5 })).toThrow();

    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const badTypes = [
      "text",
      "text/",
      "/plain",
      "text/plain\r\nX-Injected: 1",
      "text/plain\x00",
      "text/plain; badparam",
      "text /plain",
    ];
    for (const contentType of badTypes) {
      const res = await call("POST", "/v1/projects/alpha/documents", token, {
        path: "ct.txt",
        content: "hi",
        contentType,
      });
      expect(res.status).toBe(400);
    }

    const okRes = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "ct.json",
      content: "{}",
      contentType: 'application/vnd.api+json; charset="utf-8"',
    });
    expect(okRes.status).toBe(201);
    const docId = ((await okRes.json()) as { document: { id: string } }).document.id;

    const badAppend = await call("POST", `/v1/projects/alpha/documents/${docId}/versions`, token, {
      baseVersion: 1,
      content: "{}",
      contentType: "text/plain\nX-Bad: 1",
    });
    expect(badAppend.status).toBe(400);
  });

  test("rejects invalid paths (.., absolute, empty segments, dot segments, backslashes)", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const badPaths = [
      "",
      "/",
      "/abs/file.md",
      "../escape.md",
      "a/../b.md",
      "a/..",
      "a//b.md",
      "a/",
      "./a.md",
      "a/./b.md",
      "a\\b.md",
    ];
    for (const path of badPaths) {
      const res = await call("POST", "/v1/projects/alpha/documents", token, {
        path,
        content: "x",
      });
      expect(res.status).toBe(400);
    }

    const badPrefixes = ["/", "/abs", "../a", "a/../b", "a//b", "a//", "./a"];
    for (const prefix of badPrefixes) {
      const res = await call(
        "GET",
        `/v1/projects/alpha/documents?prefix=${encodeURIComponent(prefix)}`,
        token,
      );
      expect(res.status).toBe(400);
    }
  });

  test("handles routing boundaries, invalid version query, invalid base64, and method not allowed", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const unmatched = await api.handle(new Request(`${BASE}/v1/other`), "/v1/other");
    expect(unmatched).toBeNull();

    expect((await call("DELETE", "/v1/projects/alpha/documents", token)).status).toBe(405);
    expect((await call("POST", "/v1/projects/alpha/documents/some-id", token, {})).status).toBe(
      405,
    );
    expect(
      (await call("DELETE", "/v1/projects/alpha/documents/some-id/versions", token)).status,
    ).toBe(405);

    const badB64 = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "bad.bin",
      content: "not!valid!base64",
      encoding: "base64",
    });
    expect(badB64.status).toBe(400);

    const c = await call("POST", "/v1/projects/alpha/documents", token, {
      path: "ok.md",
      content: "v1",
    });
    const docId = ((await c.json()) as { document: { id: string } }).document.id;

    expect(
      (await call("GET", `/v1/projects/alpha/documents/${docId}?version=0`, token)).status,
    ).toBe(400);
    expect(
      (await call("GET", `/v1/projects/alpha/documents/${docId}?version=abc`, token)).status,
    ).toBe(400);
    expect(
      (await call("GET", `/v1/projects/alpha/documents/${docId}?version=99`, token)).status,
    ).toBe(404);
  });
});

describe("gateway wiring: documents routes", () => {
  const gatewayEnv = (extra: Record<string, string> = {}) => ({
    CYCLE_GATEWAY_BASE_URL: BASE,
    CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://auth.example/application/o/cycle/",
    CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
    CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "sec",
    ...extra,
  });

  test("unconfigured gateway does not register document routes and returns 404", async () => {
    const admin = login("boss", ["boss@x.io"]);
    store.createProject(makeProject("alpha"));
    const adminToken = accessJwt(admin.id);

    const handler = createGatewayHandler({
      config: loadConfig(gatewayEnv(), { mkdir: false }),
      store,
      key,
      now: () => clock,
    });

    const requests = [
      new Request(`${BASE}/v1/projects/alpha/documents`, {
        headers: { authorization: `Bearer ${adminToken}` },
      }),
      new Request(`${BASE}/v1/projects/alpha/documents`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ path: "a.md", content: "hello" }),
      }),
      new Request(`${BASE}/v1/projects/alpha/documents/doc123`, {
        headers: { authorization: `Bearer ${adminToken}` },
      }),
      new Request(`${BASE}/v1/projects/alpha/documents/doc123/versions`, {
        headers: { authorization: `Bearer ${adminToken}` },
      }),
      new Request(`${BASE}/v1/projects/alpha/documents/doc123/versions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ baseVersion: 1, content: "v2" }),
      }),
      new Request(`${BASE}/v1/projects/alpha/documents`),
    ];

    for (const req of requests) {
      const res = await handler(req);
      expect(res.status).toBe(404);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });

  test("configured gateway serves documents under basePath, applies maxBytes, and rejects unauth/executor before scope", async () => {
    const admin = login("boss", ["boss@x.io"]);
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const aliceToken = accessJwt(alice.id);
    const execToken = mintToken(admin.id, "runner", [EXECUTOR_TOKEN_SCOPE]);

    const mem = new MemoryObjectStore();
    const handler = createGatewayHandler({
      config: loadConfig(
        gatewayEnv({
          CYCLE_GATEWAY_DOCS_S3_BUCKET: "cycle-docs",
          CYCLE_GATEWAY_DOCS_MAX_BYTES: "16",
        }),
        { mkdir: false },
      ),
      store,
      key,
      now: () => clock,
      documentsObjectStore: mem,
    });

    const scopeSpy = spyOn(store, "listProjectKeysOfMember");
    try {
      const unauth = await handler(new Request(`${BASE}/v1/projects/alpha/documents`));
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("x-content-type-options")).toBe("nosniff");

      const execRes = await handler(
        new Request(`${BASE}/v1/projects/alpha/documents`, {
          headers: { authorization: `Bearer ${execToken}` },
        }),
      );
      expect(execRes.status).toBe(403);
      expect(execRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(scopeSpy).not.toHaveBeenCalled();
    } finally {
      scopeSpy.mockRestore();
    }

    const wrongBase = await handler(
      new Request("https://cycle.test/v1/projects/alpha/documents", {
        headers: { authorization: `Bearer ${aliceToken}` },
      }),
    );
    expect(wrongBase.status).toBe(404);

    const tooBig = await handler(
      new Request(`${BASE}/v1/projects/alpha/documents`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${aliceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ path: "big.txt", content: "0123456789abcdefX" }),
      }),
    );
    expect(tooBig.status).toBe(413);
    expect(tooBig.headers.get("x-content-type-options")).toBe("nosniff");

    const createdRes = await handler(
      new Request(`${BASE}/v1/projects/alpha/documents`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${aliceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ path: "ok.md", content: "hello" }),
      }),
    );
    expect(createdRes.status).toBe(201);
    expect(createdRes.headers.get("x-content-type-options")).toBe("nosniff");
    const created = (await createdRes.json()) as { document: { id: string } };

    const readRes = await handler(
      new Request(`${BASE}/v1/projects/alpha/documents/${created.document.id}`, {
        headers: { authorization: `Bearer ${aliceToken}` },
      }),
    );
    expect(readRes.status).toBe(200);
    expect(((await readRes.json()) as { content: string }).content).toBe("hello");
  });

  test("configured gateway without injected objectStore requires S3 credential env vars", () => {
    const config = loadConfig(
      gatewayEnv({
        CYCLE_GATEWAY_DOCS_S3_BUCKET: "cycle-docs",
        CYCLE_GATEWAY_DOCS_S3_ACCESS_KEY_ID_ENV: "TEST_GW_S3_KEY",
        CYCLE_GATEWAY_DOCS_S3_SECRET_ACCESS_KEY_ENV: "TEST_GW_S3_SECRET",
      }),
      { mkdir: false },
    );
    expect(() =>
      createGatewayHandler({
        config,
        store,
        key,
        env: { TEST_GW_S3_KEY: "AKIA_ONLY_KEY" },
      }),
    ).toThrow(/TEST_GW_S3_SECRET/);
  });
});
