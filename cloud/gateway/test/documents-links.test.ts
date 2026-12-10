import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Authenticator, createAuthenticator } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { createDocumentsApi, type DocumentsApi } from "../src/documents.ts";
import { MemoryObjectStore } from "../src/documents-objects.ts";
import { buildProjectScope, type DocumentScope } from "../src/documents-scope.ts";
import { sha256Hex } from "../src/http.ts";
import { generateSigningKey, signJwt } from "../src/keys.ts";
import { ACCESS_TOKEN_AUDIENCE } from "../src/oidc-broker.ts";
import { createGatewayHandler } from "../src/server.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";
import type {
  DocumentRecord,
  DocumentTicketLinkRecord,
  DocumentVersionRecord,
  ProjectInput,
  TicketDocumentRecord,
  User,
} from "../src/store/types.ts";
import { EXECUTOR_TOKEN_SCOPE, generateGatewayToken } from "../src/tokens.ts";

type FirstParam<F> = F extends (first: infer A, ...rest: never[]) => unknown ? A : never;
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

const _scopeChecks: [
  AssertExact<FirstParam<SqliteGatewayStore["attachDocumentToTicket"]>, DocumentScope>,
  AssertExact<FirstParam<SqliteGatewayStore["detachDocumentFromTicket"]>, DocumentScope>,
  AssertExact<FirstParam<SqliteGatewayStore["listTicketDocuments"]>, DocumentScope>,
  AssertExact<FirstParam<SqliteGatewayStore["listDocumentTickets"]>, DocumentScope>,
  AssertExact<FirstParam<SqliteGatewayStore["createDocumentForTicket"]>, DocumentScope>,
] = [true, true, true, true, true];
void _scopeChecks;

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

const accessJwt = (userId: string) => {
  const iat = Math.floor(clock / 1000);
  return signJwt(key, {
    iss: BASE,
    sub: userId,
    aud: ACCESS_TOKEN_AUDIENCE,
    typ: "access",
    iat,
    exp: iat + 3600,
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

const call = (method: string, pathAndQuery: string, bearer?: string, body?: unknown) => {
  const [path] = pathAndQuery.split("?") as [string, string?];
  return api.handle(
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

const createDoc = async (
  projectKey: string,
  token: string,
  docPath: string,
  content = "# Doc\n",
): Promise<DocumentRecord> => {
  const res = await call("POST", `/v1/projects/${projectKey}/documents`, token, {
    path: docPath,
    content,
    contentType: "text/markdown",
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { document: DocumentRecord }).document;
};

beforeEach(() => {
  clock = Date.parse("2026-01-01T00:00:00Z");
  key = generateSigningKey();
  store = new SqliteGatewayStore(":memory:", { now: () => new Date(clock) });
  auth = createAuthenticator({ store, key, baseUrl: BASE, now: () => clock });
  objects = new MemoryObjectStore();
  api = createDocumentsApi({ store, auth, objectStore: objects });
});

afterEach(() => store.close());

describe("document-ticket links: attach, detach, list both directions", () => {
  test("attaches many-to-many links, lists by ticket and by document, and is idempotent", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const intentDoc = await createDoc("alpha", token, "docs/intent.md", "# Intent");
    const specDoc = await createDoc("alpha", token, "docs/spec.md", "# Spec");

    const emptyTicket = await call("GET", "/v1/projects/alpha/tickets/CYC-1/documents", token);
    expect(emptyTicket.status).toBe(200);
    expect(await emptyTicket.json()).toEqual({ documents: [] });

    const emptyDoc = await call(
      "GET",
      `/v1/projects/alpha/documents/${intentDoc.id}/tickets`,
      token,
    );
    expect(emptyDoc.status).toBe(200);
    expect(await emptyDoc.json()).toEqual({ tickets: [] });

    const attach1 = await call("POST", "/v1/projects/alpha/tickets/CYC-1/documents", token, {
      documentId: intentDoc.id,
    });
    expect(attach1.status).toBe(201);
    const body1 = (await attach1.json()) as {
      link: DocumentTicketLinkRecord;
      document: DocumentRecord;
    };
    expect(body1.link).toEqual({
      projectKey: "alpha",
      ticketKey: "CYC-1",
      documentId: intentDoc.id,
      createdBy: alice.id,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(body1.document.id).toBe(intentDoc.id);

    tick(5000);
    const attachDup = await call("POST", "/v1/projects/alpha/tickets/CYC-1/documents", token, {
      documentId: intentDoc.id,
    });
    expect(attachDup.status).toBe(200);
    const bodyDup = (await attachDup.json()) as {
      link: DocumentTicketLinkRecord;
      document: DocumentRecord;
    };
    expect(bodyDup.link).toEqual(body1.link);

    const attach2 = await call("POST", "/v1/projects/alpha/tickets/CYC-1/documents", token, {
      documentId: specDoc.id,
    });
    expect(attach2.status).toBe(201);

    const attachOtherTicket = await call(
      "POST",
      "/v1/projects/alpha/tickets/CYC-2/documents",
      token,
      { documentId: intentDoc.id },
    );
    expect(attachOtherTicket.status).toBe(201);

    const byTicket1 = await call("GET", "/v1/projects/alpha/tickets/CYC-1/documents", token);
    expect(byTicket1.status).toBe(200);
    const ticket1Docs = (await byTicket1.json()) as { documents: TicketDocumentRecord[] };
    expect(ticket1Docs.documents.map((d) => d.path)).toEqual(["docs/intent.md", "docs/spec.md"]);
    expect(ticket1Docs.documents[0]).toMatchObject({
      id: intentDoc.id,
      projectKey: "alpha",
      path: "docs/intent.md",
      linkedBy: alice.id,
      linkedAt: "2026-01-01T00:00:00.000Z",
    });

    const byIntent = await call(
      "GET",
      `/v1/projects/alpha/documents/${intentDoc.id}/tickets`,
      token,
    );
    expect(byIntent.status).toBe(200);
    const intentTickets = (await byIntent.json()) as { tickets: DocumentTicketLinkRecord[] };
    expect(intentTickets.tickets.map((t) => t.ticketKey)).toEqual(["CYC-1", "CYC-2"]);

    const bySpec = await call("GET", `/v1/projects/alpha/documents/${specDoc.id}/tickets`, token);
    expect(bySpec.status).toBe(200);
    const specTickets = (await bySpec.json()) as { tickets: DocumentTicketLinkRecord[] };
    expect(specTickets.tickets.map((t) => t.ticketKey)).toEqual(["CYC-1"]);
  });

  test("detach removes only the link and keeps the document and other links intact", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const doc = await createDoc("alpha", token, "docs/plan.md", "# Plan content");
    await call("POST", "/v1/projects/alpha/tickets/CYC-10/documents", token, {
      documentId: doc.id,
    });
    await call("POST", "/v1/projects/alpha/tickets/CYC-11/documents", token, {
      documentId: doc.id,
    });

    const detach = await call(
      "DELETE",
      `/v1/projects/alpha/tickets/CYC-10/documents/${doc.id}`,
      token,
    );
    expect(detach.status).toBe(200);
    expect(await detach.json()).toEqual({ detached: true });

    const detachAgain = await call(
      "DELETE",
      `/v1/projects/alpha/tickets/CYC-10/documents/${doc.id}`,
      token,
    );
    expect(detachAgain.status).toBe(200);
    expect(await detachAgain.json()).toEqual({ detached: false });

    const ticket10Docs = (await (
      await call("GET", "/v1/projects/alpha/tickets/CYC-10/documents", token)
    ).json()) as { documents: TicketDocumentRecord[] };
    expect(ticket10Docs.documents).toEqual([]);

    const docTickets = (await (
      await call("GET", `/v1/projects/alpha/documents/${doc.id}/tickets`, token)
    ).json()) as { tickets: DocumentTicketLinkRecord[] };
    expect(docTickets.tickets.map((t) => t.ticketKey)).toEqual(["CYC-11"]);

    const readDoc = await call("GET", `/v1/projects/alpha/documents/${doc.id}`, token);
    expect(readDoc.status).toBe(200);
    const readBody = (await readDoc.json()) as { content: string; document: DocumentRecord };
    expect(readBody.content).toBe("# Plan content");
    expect(readBody.document.id).toBe(doc.id);
  });

  test("store methods enforce project scope directly", () => {
    const alice = login("alice");
    const bob = login("bob");
    store.createProject(makeProject("alpha"));
    store.createProject(makeProject("beta"));
    store.addProjectMember("alpha", alice.id);
    store.addProjectMember("beta", bob.id);

    const aliceScope = buildProjectScope(store, alice);
    const bobScope = buildProjectScope(store, bob);

    const created = store.createDocument(aliceScope, {
      projectKey: "alpha",
      path: "notes.md",
      size: 5,
      sha256: "abc",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const attached = store.attachDocumentToTicket(
      aliceScope,
      "alpha",
      "CYC-1",
      created.document.id,
    );
    expect(attached.ok).toBe(true);
    if (attached.ok) expect(attached.created).toBe(true);

    const dup = store.attachDocumentToTicket(aliceScope, "alpha", "CYC-1", created.document.id);
    expect(dup.ok).toBe(true);
    if (dup.ok) expect(dup.created).toBe(false);

    expect(store.listTicketDocuments(bobScope, "alpha", "CYC-1")).toBeNull();
    expect(store.listDocumentTickets(bobScope, "alpha", created.document.id)).toBeNull();
    expect(store.attachDocumentToTicket(bobScope, "alpha", "CYC-1", created.document.id)).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(store.detachDocumentFromTicket(bobScope, "alpha", "CYC-1", created.document.id)).toEqual(
      { ok: false, reason: "not_found" },
    );
  });
});

describe("document-ticket links: membership, cross-project rejection, auth", () => {
  test("non-member gets identical 404 as nonexistent project on all link operations", async () => {
    const alice = login("alice");
    const bob = login("bob");
    store.createProject(makeProject("alpha"));
    store.createProject(makeProject("beta"));
    store.addProjectMember("alpha", alice.id);
    store.addProjectMember("beta", bob.id);

    const aliceToken = accessJwt(alice.id);
    const bobToken = accessJwt(bob.id);

    const alphaDoc = await createDoc("alpha", aliceToken, "secret.md", "secret");
    await call("POST", "/v1/projects/alpha/tickets/CYC-99/documents", aliceToken, {
      documentId: alphaDoc.id,
    });

    const assertSameAsNotFound = async (nonMemberRes: Response, missingRes: Response) => {
      expect(nonMemberRes.status).toBe(404);
      expect(missingRes.status).toBe(404);
      expect(await nonMemberRes.text()).toBe(await missingRes.text());
    };

    await assertSameAsNotFound(
      await call("GET", "/v1/projects/alpha/tickets/CYC-99/documents", bobToken),
      await call("GET", "/v1/projects/ghost/tickets/CYC-99/documents", bobToken),
    );
    await assertSameAsNotFound(
      await call("GET", `/v1/projects/alpha/documents/${alphaDoc.id}/tickets`, bobToken),
      await call("GET", "/v1/projects/beta/documents/nonexistent-id/tickets", bobToken),
    );
    await assertSameAsNotFound(
      await call("POST", "/v1/projects/alpha/tickets/CYC-99/documents", bobToken, {
        documentId: alphaDoc.id,
      }),
      await call("POST", "/v1/projects/ghost/tickets/CYC-99/documents", bobToken, {
        documentId: alphaDoc.id,
      }),
    );
    await assertSameAsNotFound(
      await call("DELETE", `/v1/projects/alpha/tickets/CYC-99/documents/${alphaDoc.id}`, bobToken),
      await call("DELETE", `/v1/projects/ghost/tickets/CYC-99/documents/${alphaDoc.id}`, bobToken),
    );

    const stillLinked = (await (
      await call("GET", "/v1/projects/alpha/tickets/CYC-99/documents", aliceToken)
    ).json()) as { documents: TicketDocumentRecord[] };
    expect(stillLinked.documents.map((d) => d.id)).toEqual([alphaDoc.id]);
  });

  test("rejects attaching a document from another project for both members and admins", async () => {
    const admin = login("boss", ["boss@x.io"]);
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.createProject(makeProject("beta"));
    store.addProjectMember("alpha", alice.id);
    store.addProjectMember("beta", alice.id);

    const adminToken = accessJwt(admin.id);
    const aliceToken = accessJwt(alice.id);

    const betaDoc = await createDoc("beta", adminToken, "beta-only.md", "beta");

    const missingRes = await call(
      "POST",
      "/v1/projects/alpha/tickets/CYC-1/documents",
      adminToken,
      {
        documentId: "missing-doc-id",
      },
    );
    const missingBody = await missingRes.text();
    expect(missingRes.status).toBe(404);

    const crossAdmin = await call(
      "POST",
      "/v1/projects/alpha/tickets/CYC-1/documents",
      adminToken,
      {
        documentId: betaDoc.id,
      },
    );
    expect(crossAdmin.status).toBe(404);
    expect(await crossAdmin.text()).toBe(missingBody);

    const crossMember = await call(
      "POST",
      "/v1/projects/alpha/tickets/CYC-1/documents",
      aliceToken,
      { documentId: betaDoc.id },
    );
    expect(crossMember.status).toBe(404);
    expect(await crossMember.text()).toBe(missingBody);

    const crossList = await call(
      "GET",
      `/v1/projects/alpha/documents/${betaDoc.id}/tickets`,
      adminToken,
    );
    expect(crossList.status).toBe(404);

    const alphaTicketDocs = (await (
      await call("GET", "/v1/projects/alpha/tickets/CYC-1/documents", adminToken)
    ).json()) as { documents: TicketDocumentRecord[] };
    expect(alphaTicketDocs.documents).toEqual([]);
  });

  test("rejects unauthenticated requests, executor tokens, invalid inputs, and bad methods", async () => {
    const admin = login("boss", ["boss@x.io"]);
    store.createProject(makeProject("alpha"));
    const adminToken = accessJwt(admin.id);
    const doc = await createDoc("alpha", adminToken, "doc.md", "hi");

    expect((await call("GET", "/v1/projects/alpha/tickets/CYC-1/documents")).status).toBe(401);
    expect(
      (
        await call("POST", "/v1/projects/alpha/tickets/CYC-1/documents", undefined, {
          documentId: doc.id,
        })
      ).status,
    ).toBe(401);
    expect(
      (await call("DELETE", `/v1/projects/alpha/tickets/CYC-1/documents/${doc.id}`)).status,
    ).toBe(401);
    expect((await call("GET", `/v1/projects/alpha/documents/${doc.id}/tickets`)).status).toBe(401);

    const execToken = mintToken(admin.id, "runner", [EXECUTOR_TOKEN_SCOPE]);
    expect(
      (await call("GET", "/v1/projects/alpha/tickets/CYC-1/documents", execToken)).status,
    ).toBe(403);
    expect(
      (
        await call("POST", "/v1/projects/alpha/tickets/CYC-1/documents", execToken, {
          documentId: doc.id,
        })
      ).status,
    ).toBe(403);
    expect(
      (await call("DELETE", `/v1/projects/alpha/tickets/CYC-1/documents/${doc.id}`, execToken))
        .status,
    ).toBe(403);
    expect(
      (await call("GET", `/v1/projects/alpha/documents/${doc.id}/tickets`, execToken)).status,
    ).toBe(403);

    expect(
      (await call("POST", "/v1/projects/alpha/tickets/CYC-1/documents", adminToken, {})).status,
    ).toBe(400);
    expect(
      (await call("GET", "/v1/projects/alpha/tickets/%20CYC-1/documents", adminToken)).status,
    ).toBe(400);
    for (const badTicket of ["not-a-ticket", "foo", "CYC-0", "CYC-abc", "123"]) {
      expect(
        (await call("GET", `/v1/projects/alpha/tickets/${badTicket}/documents`, adminToken)).status,
      ).toBe(400);
      expect(
        (
          await call("POST", `/v1/projects/alpha/tickets/${badTicket}/documents`, adminToken, {
            documentId: doc.id,
          })
        ).status,
      ).toBe(400);
    }
    for (const validTicket of ["CYCL-57", "infra.CYC-653"]) {
      expect(
        (await call("GET", `/v1/projects/alpha/tickets/${validTicket}/documents`, adminToken))
          .status,
      ).toBe(200);
    }

    expect(
      (await call("DELETE", "/v1/projects/alpha/tickets/CYC-1/documents", adminToken)).status,
    ).toBe(405);
    expect(
      (await call("GET", `/v1/projects/alpha/tickets/CYC-1/documents/${doc.id}`, adminToken))
        .status,
    ).toBe(405);
    expect(
      (await call("POST", `/v1/projects/alpha/documents/${doc.id}/tickets`, adminToken, {})).status,
    ).toBe(405);
  });

  test("gateway handler routes document-ticket links under basePath", async () => {
    const admin = login("boss", ["boss@x.io"]);
    store.createProject(makeProject("alpha"));
    const token = accessJwt(admin.id);

    const config = loadConfig(
      {
        CYCLE_GATEWAY_BASE_URL: BASE,
        CYCLE_GATEWAY_DATA_DIR: "/tmp/cycle-gw-links-test",
        CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://idp.test",
        CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
        CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "csec",
        CYCLE_GATEWAY_DOCS_S3_BUCKET: "test-bucket",
      },
      { mkdir: false },
    );
    const handler = createGatewayHandler({
      config,
      store,
      key,
      documentsObjectStore: objects,
      now: () => clock,
    });

    const createRes = await handler(
      new Request(`${BASE}/v1/projects/alpha/documents`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ path: "tickets/CYC-653/spec.md", content: "# Spec" }),
      }),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { document: DocumentRecord };

    const attachRes = await handler(
      new Request(`${BASE}/v1/projects/alpha/tickets/CYC-653/documents`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ documentId: created.document.id }),
      }),
    );
    expect(attachRes.status).toBe(201);

    const listRes = await handler(
      new Request(`${BASE}/v1/projects/alpha/tickets/CYC-653/documents`, {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { documents: TicketDocumentRecord[] };
    expect(listed.documents.map((d) => d.id)).toEqual([created.document.id]);
  });
});

describe("document-ticket links: create and attach in one step", () => {
  test("creates a document under tickets/<ticketKey>/ and attaches it atomically", async () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const token = accessJwt(alice.id);

    const res1 = await call("POST", "/v1/projects/alpha/tickets/CYC-653/documents", token, {
      path: "spec.md",
      content: "# Spec\n",
      contentType: "text/markdown",
      via: "desktop",
    });
    expect(res1.status).toBe(201);
    const body1 = (await res1.json()) as {
      document: DocumentRecord;
      version: DocumentVersionRecord;
      link: DocumentTicketLinkRecord;
    };
    expect(body1.document).toMatchObject({
      projectKey: "alpha",
      path: "tickets/CYC-653/spec.md",
      createdBy: alice.id,
      latestVersion: 1,
    });
    expect(body1.version).toMatchObject({
      documentId: body1.document.id,
      version: 1,
      contentType: "text/markdown",
      via: "desktop",
    });
    expect(body1.link).toEqual({
      projectKey: "alpha",
      ticketKey: "CYC-653",
      documentId: body1.document.id,
      createdBy: alice.id,
      createdAt: body1.document.createdAt,
    });

    const res2 = await call("POST", "/v1/projects/alpha/tickets/CYC-653/documents", token, {
      path: "tickets/CYC-653/design/v1.md",
      content: "# Design\n",
      contentType: "text/markdown",
    });
    expect(res2.status).toBe(201);
    const body2 = (await res2.json()) as { document: DocumentRecord };
    expect(body2.document.path).toBe("tickets/CYC-653/design/v1.md");

    const byTicket = (await (
      await call("GET", "/v1/projects/alpha/tickets/CYC-653/documents", token)
    ).json()) as { documents: TicketDocumentRecord[] };
    expect(byTicket.documents.map((d) => d.path)).toEqual([
      "tickets/CYC-653/design/v1.md",
      "tickets/CYC-653/spec.md",
    ]);

    const byProject = (await (await call("GET", "/v1/projects/alpha/documents", token)).json()) as {
      documents: DocumentRecord[];
    };
    expect(byProject.documents.map((d) => d.path)).toEqual([
      "tickets/CYC-653/design/v1.md",
      "tickets/CYC-653/spec.md",
    ]);

    const readBack = await call("GET", `/v1/projects/alpha/documents/${body1.document.id}`, token);
    expect(readBack.status).toBe(200);
    expect(((await readBack.json()) as { content: string }).content).toBe("# Spec\n");

    const dup = await call("POST", "/v1/projects/alpha/tickets/CYC-653/documents", token, {
      path: "spec.md",
      content: "# Duplicate\n",
    });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ error: "document_exists" });

    const conflict = await call("POST", "/v1/projects/alpha/tickets/CYC-653/documents", token, {
      path: "spec.md/nested.md",
      content: "# Conflict\n",
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "path_conflict" });
  });

  test("enforces membership, auth, and path validation on create-and-attach", async () => {
    const alice = login("alice");
    const bob = login("bob");
    store.createProject(makeProject("alpha"));
    store.createProject(makeProject("beta"));
    store.addProjectMember("alpha", alice.id);
    store.addProjectMember("beta", bob.id);
    const aliceToken = accessJwt(alice.id);
    const bobToken = accessJwt(bob.id);

    const nonMember = await call("POST", "/v1/projects/alpha/tickets/CYC-653/documents", bobToken, {
      path: "secret.md",
      content: "nope",
    });
    const missingProj = await call(
      "POST",
      "/v1/projects/ghost/tickets/CYC-653/documents",
      bobToken,
      { path: "secret.md", content: "nope" },
    );
    expect(nonMember.status).toBe(404);
    expect(missingProj.status).toBe(404);
    expect(await nonMember.text()).toBe(await missingProj.text());
    expect(objects.keys()).toEqual([]);

    expect(
      (
        await call("POST", "/v1/projects/alpha/tickets/CYC-653/documents", undefined, {
          path: "spec.md",
          content: "hi",
        })
      ).status,
    ).toBe(401);

    const execToken = mintToken(alice.id, "runner", [EXECUTOR_TOKEN_SCOPE]);
    expect(
      (
        await call("POST", "/v1/projects/alpha/tickets/CYC-653/documents", execToken, {
          path: "spec.md",
          content: "hi",
        })
      ).status,
    ).toBe(403);

    for (const badPath of [
      "",
      "   ",
      "/abs.md",
      "../escape.md",
      "dir/",
      "tickets/CYC-653",
      "tickets/CYC-653/",
    ]) {
      const res = await call("POST", "/v1/projects/alpha/tickets/CYC-653/documents", aliceToken, {
        path: badPath,
        content: "hi",
      });
      expect(res.status).toBe(400);
    }

    const ambiguous = await call(
      "POST",
      "/v1/projects/alpha/tickets/CYC-653/documents",
      aliceToken,
      {
        documentId: "some-id",
        path: "spec.md",
        content: "hi",
      },
    );
    expect(ambiguous.status).toBe(400);

    const bobScope = buildProjectScope(store, bob);
    expect(
      store.createDocumentForTicket(bobScope, "CYC-653", {
        projectKey: "alpha",
        path: "tickets/CYC-653/x.md",
        size: 2,
        sha256: "ab",
      }),
    ).toEqual({ ok: false, reason: "not_found" });
  });
});
