import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  buildPersonalScope,
  buildProjectScope,
  type DocumentScope,
  isVisibleInScope,
} from "../src/documents-scope.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";
import type { ProjectInput, User } from "../src/store/types.ts";

type FirstParam<F> = F extends (first: infer A, ...rest: never[]) => unknown ? A : never;
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

const _scopeRequiredChecks: [
  AssertExact<FirstParam<SqliteGatewayStore["prepareDocumentCreate"]>, DocumentScope>,
  AssertExact<FirstParam<SqliteGatewayStore["createDocument"]>, DocumentScope>,
  AssertExact<FirstParam<SqliteGatewayStore["getDocument"]>, DocumentScope>,
  AssertExact<FirstParam<SqliteGatewayStore["getDocumentByPath"]>, DocumentScope>,
  AssertExact<FirstParam<SqliteGatewayStore["listDocuments"]>, DocumentScope>,
  AssertExact<FirstParam<SqliteGatewayStore["getDocumentVersion"]>, DocumentScope>,
  AssertExact<FirstParam<SqliteGatewayStore["listDocumentVersions"]>, DocumentScope>,
  AssertExact<FirstParam<SqliteGatewayStore["prepareDocumentVersion"]>, DocumentScope>,
  AssertExact<FirstParam<SqliteGatewayStore["appendDocumentVersion"]>, DocumentScope>,
] = [true, true, true, true, true, true, true, true, true];
void _scopeRequiredChecks;

let clock = Date.parse("2026-01-01T00:00:00Z");
let store: SqliteGatewayStore;
const tick = (ms = 1000) => {
  clock += ms;
};

const login = (sub: string, admins: string[] = []): User =>
  store.upsertIdentityUser({
    provider: "authentik",
    subject: sub,
    email: `${sub}@x.io`,
    name: sub,
    adminEmails: admins,
  });

const makeProject = (key: string): ProjectInput => ({
  key,
  name: `Project ${key}`,
  planUrl: "https://plan.example.com",
  planKey: key.toUpperCase(),
  repo: {
    forge: "github",
    url: `https://github.com/org/${key}`,
    defaultBranch: "main",
    token: null,
  },
  settings: {},
});

beforeEach(() => {
  clock = Date.parse("2026-01-01T00:00:00Z");
  store = new SqliteGatewayStore(":memory:", { now: () => new Date(clock) });
});

afterEach(() => store.close());

describe("isVisibleInScope predicate", () => {
  test("admin project scope sees any project and rejects personal targets", () => {
    const scope: DocumentScope = {
      kind: "project",
      userId: "admin-1",
      admin: true,
      projectKeys: new Set(),
    };
    expect(isVisibleInScope(scope, { projectKey: "alpha" })).toBe(true);
    expect(isVisibleInScope(scope, { projectKey: "beta" })).toBe(true);
    expect(isVisibleInScope(scope, { ownerUserId: "admin-1" })).toBe(false);
  });

  test("member project scope sees only its own projectKeys", () => {
    const scope: DocumentScope = {
      kind: "project",
      userId: "u1",
      admin: false,
      projectKeys: new Set(["alpha"]),
    };
    expect(isVisibleInScope(scope, { projectKey: "alpha" })).toBe(true);
    expect(isVisibleInScope(scope, { projectKey: "beta" })).toBe(false);
    expect(isVisibleInScope(scope, { ownerUserId: "u1" })).toBe(false);
  });

  test("empty member project scope sees no projects", () => {
    const scope: DocumentScope = {
      kind: "project",
      userId: "u1",
      admin: false,
      projectKeys: new Set(),
    };
    expect(isVisibleInScope(scope, { projectKey: "alpha" })).toBe(false);
  });

  test("personal scope sees only its own ownerUserId and no project targets", () => {
    const scope = buildPersonalScope("u1", true);
    expect(isVisibleInScope(scope, { ownerUserId: "u1" })).toBe(true);
    expect(isVisibleInScope(scope, { ownerUserId: "u2" })).toBe(false);
    expect(isVisibleInScope(scope, { projectKey: "alpha" })).toBe(false);
  });

  test("buildProjectScope derives admin flag and projectKeys from store", () => {
    const admin = login("boss", ["boss@x.io"]);
    const member = login("alice");
    store.createProject(makeProject("alpha"));
    store.createProject(makeProject("beta"));
    store.addProjectMember("alpha", member.id);

    const adminScope = buildProjectScope(store, admin);
    expect(adminScope.admin).toBe(true);
    expect(adminScope.userId).toBe(admin.id);
    expect(isVisibleInScope(adminScope, { projectKey: "beta" })).toBe(true);

    const memberScope = buildProjectScope(store, member);
    expect(memberScope.admin).toBe(false);
    expect(memberScope.userId).toBe(member.id);
    expect([...memberScope.projectKeys]).toEqual(["alpha"]);
    expect(isVisibleInScope(memberScope, { projectKey: "alpha" })).toBe(true);
    expect(isVisibleInScope(memberScope, { projectKey: "beta" })).toBe(false);
  });
});

describe("documents store with mandatory Scope", () => {
  test("member can create, read, list with prefix boundary, and append versions", () => {
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const scope = buildProjectScope(store, alice);

    const prep = store.prepareDocumentCreate(scope, "alpha", "docs/spec.md");
    expect(prep.ok).toBe(true);
    if (!prep.ok) throw new Error("expected ok");
    expect(prep.id).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(prep.id.includes("docs")).toBe(false);
    expect(prep.id.includes("spec")).toBe(false);

    const created = store.createDocument(scope, {
      id: prep.id,
      projectKey: "alpha",
      path: "docs/spec.md",
      size: 12,
      sha256: "a".repeat(64),
      contentType: "text/markdown",
      sessionId: "sess-1",
      via: "http",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected ok");
    expect(created.document.id).toBe(prep.id);
    expect(created.document.projectKey).toBe("alpha");
    expect(created.document.path).toBe("docs/spec.md");
    expect(created.document.createdBy).toBe(alice.id);
    expect(created.document.latestVersion).toBe(1);
    expect(created.version).toEqual({
      documentId: prep.id,
      version: 1,
      size: 12,
      sha256: "a".repeat(64),
      contentType: "text/markdown",
      createdBy: alice.id,
      sessionId: "sess-1",
      createdAt: created.document.createdAt,
      via: "http",
    });

    expect(store.prepareDocumentCreate(scope, "alpha", "docs/spec.md")).toEqual({
      ok: false,
      reason: "exists",
    });
    expect(
      store.createDocument(scope, {
        projectKey: "alpha",
        path: "docs/spec.md",
        size: 5,
        sha256: "b".repeat(64),
      }),
    ).toEqual({ ok: false, reason: "exists" });

    store.createDocument(scope, {
      projectKey: "alpha",
      path: "docs2/other.md",
      size: 3,
      sha256: "c".repeat(64),
    });

    expect(store.getDocument(scope, prep.id)).toEqual(created.document);
    expect(store.getDocumentByPath(scope, "alpha", "docs/spec.md")).toEqual(created.document);
    expect(store.listDocuments(scope, "alpha")?.map((d) => d.path)).toEqual([
      "docs/spec.md",
      "docs2/other.md",
    ]);
    expect(store.listDocuments(scope, "alpha", "docs")?.map((d) => d.path)).toEqual([
      "docs/spec.md",
    ]);
    expect(store.listDocuments(scope, "alpha", "docs/")?.map((d) => d.path)).toEqual([
      "docs/spec.md",
    ]);

    store.createDocument(scope, {
      projectKey: "alpha",
      path: "Docs/upper.md",
      size: 4,
      sha256: "f".repeat(64),
    });
    expect(store.listDocuments(scope, "alpha", "docs")?.map((d) => d.path)).toEqual([
      "docs/spec.md",
    ]);
    expect(store.listDocuments(scope, "alpha", "Docs")?.map((d) => d.path)).toEqual([
      "Docs/upper.md",
    ]);

    expect(store.prepareDocumentCreate(scope, "alpha", "docs")).toEqual({
      ok: false,
      reason: "path_conflict",
    });
    expect(
      store.createDocument(scope, {
        projectKey: "alpha",
        path: "docs",
        size: 1,
        sha256: "1".repeat(64),
      }),
    ).toEqual({ ok: false, reason: "path_conflict" });
    expect(store.prepareDocumentCreate(scope, "alpha", "docs/spec.md/child.md")).toEqual({
      ok: false,
      reason: "path_conflict",
    });
    expect(
      store.createDocument(scope, {
        projectKey: "alpha",
        path: "docs/spec.md/child.md",
        size: 1,
        sha256: "2".repeat(64),
      }),
    ).toEqual({ ok: false, reason: "path_conflict" });

    tick();
    expect(store.prepareDocumentVersion(scope, prep.id, 1)).toEqual({
      ok: true,
      document: created.document,
      nextVersion: 2,
    });
    expect(store.prepareDocumentVersion(scope, prep.id, 0)).toEqual({
      ok: false,
      reason: "conflict",
      latestVersion: 1,
    });

    const v2 = store.appendDocumentVersion(scope, {
      documentId: prep.id,
      baseVersion: 1,
      size: 20,
      sha256: "d".repeat(64),
      contentType: "text/markdown",
    });
    expect(v2.ok).toBe(true);
    if (!v2.ok) throw new Error("expected ok");
    expect(v2.document.latestVersion).toBe(2);
    expect(v2.version.version).toBe(2);
    expect(v2.version.sessionId).toBeNull();

    expect(
      store.appendDocumentVersion(scope, {
        documentId: prep.id,
        baseVersion: 1,
        size: 99,
        sha256: "e".repeat(64),
      }),
    ).toEqual({ ok: false, reason: "conflict", latestVersion: 2 });

    expect(store.getDocumentVersion(scope, prep.id)?.version.version).toBe(2);
    expect(store.getDocumentVersion(scope, prep.id, { version: 1 })?.version.sha256).toBe(
      "a".repeat(64),
    );
    expect(store.getDocumentVersion(scope, prep.id, { version: 2 })?.version.sha256).toBe(
      "d".repeat(64),
    );
    expect(store.getDocumentVersion(scope, prep.id, { version: 3 })).toBeNull();
    expect(store.listDocumentVersions(scope, prep.id)?.map((v) => v.version)).toEqual([1, 2]);
  });

  test("non-member gets identical not-found results as nonexistent documents/projects", () => {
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
      path: "secret.md",
      size: 10,
      sha256: "a".repeat(64),
    });
    if (!created.ok) throw new Error("expected ok");
    const docId = created.document.id;

    expect(store.getDocument(bobScope, docId)).toBeNull();
    expect(store.getDocument(bobScope, "nonexistent-id")).toBeNull();
    expect(store.getDocumentByPath(bobScope, "alpha", "secret.md")).toBeNull();
    expect(store.getDocumentByPath(bobScope, "ghost", "secret.md")).toBeNull();
    expect(store.listDocuments(bobScope, "alpha")).toBeNull();
    expect(store.listDocuments(bobScope, "ghost")).toBeNull();
    expect(store.getDocumentVersion(bobScope, docId)).toBeNull();
    expect(store.getDocumentVersion(bobScope, docId, { version: 1 })).toBeNull();
    expect(store.listDocumentVersions(bobScope, docId)).toBeNull();
    expect(store.prepareDocumentCreate(bobScope, "alpha", "new.md")).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(
      store.createDocument(bobScope, {
        projectKey: "alpha",
        path: "new.md",
        size: 1,
        sha256: "b".repeat(64),
      }),
    ).toEqual({ ok: false, reason: "not_found" });
    expect(store.prepareDocumentVersion(bobScope, docId, 1)).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(
      store.appendDocumentVersion(bobScope, {
        documentId: docId,
        baseVersion: 1,
        size: 1,
        sha256: "b".repeat(64),
      }),
    ).toEqual({ ok: false, reason: "not_found" });
  });

  test("admin can access any project; cross-project document id under wrong project returns not found", () => {
    const admin = login("boss", ["boss@x.io"]);
    const alice = login("alice");
    store.createProject(makeProject("alpha"));
    store.createProject(makeProject("beta"));
    store.addProjectMember("alpha", alice.id);

    const adminScope = buildProjectScope(store, admin);
    const aliceScope = buildProjectScope(store, alice);

    const betaDoc = store.createDocument(adminScope, {
      projectKey: "beta",
      path: "plan.md",
      size: 7,
      sha256: "f".repeat(64),
    });
    expect(betaDoc.ok).toBe(true);
    if (!betaDoc.ok) throw new Error("expected ok");

    expect(store.getDocument(adminScope, betaDoc.document.id)?.projectKey).toBe("beta");
    expect(store.listDocuments(adminScope, "beta")?.map((d) => d.id)).toEqual([
      betaDoc.document.id,
    ]);

    expect(store.getDocument(adminScope, betaDoc.document.id, "alpha")).toBeNull();
    expect(
      store.getDocumentVersion(adminScope, betaDoc.document.id, { projectKey: "alpha" }),
    ).toBeNull();
    expect(store.listDocumentVersions(adminScope, betaDoc.document.id, "alpha")).toBeNull();
    expect(store.prepareDocumentVersion(adminScope, betaDoc.document.id, 1, "alpha")).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(
      store.appendDocumentVersion(adminScope, {
        documentId: betaDoc.document.id,
        projectKey: "alpha",
        baseVersion: 1,
        size: 8,
        sha256: "0".repeat(64),
      }),
    ).toEqual({ ok: false, reason: "not_found" });

    expect(store.getDocument(aliceScope, betaDoc.document.id)).toBeNull();
    expect(store.getDocument(aliceScope, betaDoc.document.id, "alpha")).toBeNull();
    expect(store.getDocument(aliceScope, betaDoc.document.id, "beta")).toBeNull();
  });

  test("personal scope cannot access project documents", () => {
    const admin = login("boss", ["boss@x.io"]);
    store.createProject(makeProject("alpha"));
    const adminScope = buildProjectScope(store, admin);
    const created = store.createDocument(adminScope, {
      projectKey: "alpha",
      path: "a.md",
      size: 1,
      sha256: "a".repeat(64),
    });
    if (!created.ok) throw new Error("expected ok");

    const personal = buildPersonalScope(admin.id, true);
    expect(store.getDocument(personal, created.document.id)).toBeNull();
    expect(store.listDocuments(personal, "alpha")).toBeNull();
    expect(store.listDocumentVersions(personal, created.document.id)).toBeNull();
  });
});
