import { expect, test } from "bun:test";
import {
  DEFAULT_DOCUMENT_MAX_BYTES,
  DocumentStoreError,
  type DocumentStoreErrorCode,
} from "../src/documents/store.ts";
import { InMemoryDocumentStore } from "./document-store-fake.ts";

const errorCode = async (run: () => Promise<unknown>): Promise<DocumentStoreErrorCode | "none"> => {
  try {
    await run();
  } catch (error) {
    if (error instanceof DocumentStoreError) return error.code;
    throw error;
  }
  return "none";
};

test("create stores version 1 and read returns title, content, version, and creator session", async () => {
  const store = new InMemoryDocumentStore();
  expect(store.maxContentBytes).toBe(DEFAULT_DOCUMENT_MAX_BYTES);

  const created = await store.create({
    sessionId: "sess-1",
    title: "Architecture Notes",
    content: "# Architecture\n\nInitial draft.\n",
  });
  expect(created.documentId.length).toBeGreaterThan(0);
  expect(created.version).toBe(1);
  expect(created.title).toBe("Architecture Notes");

  const snap = await store.read({ sessionId: "sess-1", documentId: created.documentId });
  expect(snap).toEqual({
    documentId: created.documentId,
    title: "Architecture Notes",
    version: 1,
    latestVersion: 1,
    projectKey: "default",
    path: `sessions/sess-1/${created.documentId}.md`,
    updatedAt: expect.any(String),
    content: "# Architecture\n\nInitial draft.\n",
    createdBySessionId: "sess-1",
  });
});

test("update with current baseVersion creates a new version while preserving prior versions", async () => {
  const store = new InMemoryDocumentStore();
  const v1 = await store.create({
    sessionId: "sess-1",
    title: "Report",
    content: "v1 body",
  });

  const v2 = await store.update({
    sessionId: "sess-1",
    documentId: v1.documentId,
    content: "v2 body",
    baseVersion: 1,
  });
  expect(v2).toEqual({ documentId: v1.documentId, title: "Report", version: 2 });

  const latest = await store.read({ sessionId: "sess-1", documentId: v1.documentId });
  expect(latest.version).toBe(2);
  expect(latest.content).toBe("v2 body");

  const historic = await store.read({
    sessionId: "sess-1",
    documentId: v1.documentId,
    version: 1,
  });
  expect(historic.version).toBe(1);
  expect(historic.content).toBe("v1 body");

  expect(store.versionsOf(v1.documentId).map((v) => v.content)).toEqual(["v1 body", "v2 body"]);
});

test("update with stale or invalid baseVersion is rejected and leaves document unchanged", async () => {
  const store = new InMemoryDocumentStore();
  const v1 = await store.create({ sessionId: "sess-1", title: "Plan", content: "v1" });
  await store.update({
    sessionId: "sess-1",
    documentId: v1.documentId,
    content: "v2",
    baseVersion: 1,
  });

  expect(
    await errorCode(() =>
      store.update({
        sessionId: "sess-1",
        documentId: v1.documentId,
        content: "stale write",
        baseVersion: 1,
      }),
    ),
  ).toBe("version_conflict");

  expect(
    await errorCode(() =>
      store.update({
        sessionId: "sess-1",
        documentId: v1.documentId,
        content: "future write",
        baseVersion: 3,
      }),
    ),
  ).toBe("version_conflict");

  const latest = await store.read({ sessionId: "sess-1", documentId: v1.documentId });
  expect(latest.version).toBe(2);
  expect(latest.content).toBe("v2");
});

test("another session cannot read or update a document it did not create", async () => {
  const store = new InMemoryDocumentStore();
  const v1 = await store.create({ sessionId: "sess-a", title: "Private", content: "original" });

  expect(
    await errorCode(() => store.read({ sessionId: "sess-b", documentId: v1.documentId })),
  ).toBe("forbidden");

  expect(
    await errorCode(() =>
      store.update({
        sessionId: "sess-b",
        documentId: v1.documentId,
        content: "hijacked",
        baseVersion: 1,
      }),
    ),
  ).toBe("forbidden");

  const intact = await store.read({ sessionId: "sess-a", documentId: v1.documentId });
  expect(intact.version).toBe(1);
  expect(intact.content).toBe("original");
});

test("unknown document or unknown version throws not_found", async () => {
  const store = new InMemoryDocumentStore();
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

  const v1 = await store.create({ sessionId: "sess-1", title: "Doc", content: "v1" });
  expect(
    await errorCode(() =>
      store.read({ sessionId: "sess-1", documentId: v1.documentId, version: 2 }),
    ),
  ).toBe("not_found");
  expect(
    await errorCode(() =>
      store.read({ sessionId: "sess-1", documentId: v1.documentId, version: 0 }),
    ),
  ).toBe("not_found");
});

test("content exceeding maxContentBytes is rejected by UTF-8 byte length on create and update", async () => {
  const store = new InMemoryDocumentStore({ maxContentBytes: 10 });

  let createError: unknown;
  try {
    await store.create({ sessionId: "sess-1", title: "Big", content: "你好世界!" });
  } catch (err) {
    createError = err;
  }
  expect(createError).toBeInstanceOf(DocumentStoreError);
  expect((createError as DocumentStoreError).code).toBe("too_large");
  expect((createError as DocumentStoreError).message).toContain("10");

  const v1 = await store.create({ sessionId: "sess-1", title: "Small", content: "0123456789" });
  expect(
    await errorCode(() =>
      store.update({
        sessionId: "sess-1",
        documentId: v1.documentId,
        content: "01234567890",
        baseVersion: 1,
      }),
    ),
  ).toBe("too_large");

  const intact = await store.read({ sessionId: "sess-1", documentId: v1.documentId });
  expect(intact.version).toBe(1);
  expect(intact.content).toBe("0123456789");
});

test("simulated unavailable and unauthenticated failures reject operations until cleared", async () => {
  const store = new InMemoryDocumentStore({ failure: { code: "unauthenticated" } });
  expect(
    await errorCode(() => store.create({ sessionId: "sess-1", title: "A", content: "a" })),
  ).toBe("unauthenticated");

  store.setFailure({ code: "unavailable", message: "cloud offline" });
  let unavailableError: unknown;
  try {
    await store.create({ sessionId: "sess-1", title: "A", content: "a" });
  } catch (err) {
    unavailableError = err;
  }
  expect(unavailableError).toBeInstanceOf(DocumentStoreError);
  expect((unavailableError as DocumentStoreError).code).toBe("unavailable");
  expect((unavailableError as DocumentStoreError).message).toBe("cloud offline");

  store.setFailure(undefined);
  const v1 = await store.create({ sessionId: "sess-1", title: "A", content: "a" });
  expect(v1.version).toBe(1);

  store.setFailure({ code: "unavailable" });
  expect(
    await errorCode(() =>
      store.update({
        sessionId: "sess-1",
        documentId: v1.documentId,
        content: "b",
        baseVersion: 1,
      }),
    ),
  ).toBe("unavailable");
  expect(
    await errorCode(() => store.read({ sessionId: "sess-1", documentId: v1.documentId })),
  ).toBe("unavailable");
  expect(await errorCode(() => store.list("CYC"))).toBe("unavailable");
  expect(await errorCode(() => store.versions(v1.documentId))).toBe("unavailable");
});

test("list returns documents for a project newest first and excludes other projects", async () => {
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
    content: "# Alpha v1",
  });
  await store.create({
    sessionId: "sess-2",
    projectKey: "PROJ-B",
    path: "docs/other.md",
    title: "Other Project",
    content: "# Other",
  });
  const b = await store.create({
    sessionId: "sess-1",
    projectKey: "PROJ-A",
    path: "docs/beta.md",
    title: "Beta",
    content: "# Beta v1",
  });
  await store.update({
    sessionId: "sess-1",
    documentId: a.documentId,
    content: "# Alpha v2",
    baseVersion: 1,
  });

  const projA = await store.list("PROJ-A");
  expect(projA.map((d) => d.documentId)).toEqual([a.documentId, b.documentId]);
  expect(projA[0]).toEqual({
    documentId: a.documentId,
    title: "Alpha",
    path: "docs/alpha.md",
    latestVersion: 2,
    updatedAt: "2026-12-08T10:04:00.000Z",
  });
  expect(projA[1]).toEqual({
    documentId: b.documentId,
    title: "Beta",
    path: "docs/beta.md",
    latestVersion: 1,
    updatedAt: "2026-12-08T10:03:00.000Z",
  });

  const projB = await store.list("PROJ-B");
  expect(projB.map((d) => d.title)).toEqual(["Other Project"]);
  expect(await store.list("EMPTY")).toEqual([]);
});

test("versions returns ordered version metadata and throws not_found for unknown document", async () => {
  let tick = Date.UTC(2026, 11, 8, 12, 0, 0);
  const store = new InMemoryDocumentStore({
    now: () => {
      tick += 1_000;
      return new Date(tick);
    },
  });

  const doc = await store.create({
    sessionId: "sess-1",
    projectKey: "PROJ-A",
    path: "docs/spec.md",
    title: "Spec",
    content: "v1",
  });
  await store.update({
    sessionId: "sess-1",
    documentId: doc.documentId,
    content: "v2",
    baseVersion: 1,
  });

  expect(await store.versions(doc.documentId)).toEqual([
    {
      documentId: doc.documentId,
      version: 1,
      createdAt: "2026-12-08T12:00:01.000Z",
      path: "docs/spec.md",
    },
    {
      documentId: doc.documentId,
      version: 2,
      createdAt: "2026-12-08T12:00:02.000Z",
      path: "docs/spec.md",
    },
  ]);

  expect(await errorCode(() => store.versions("missing"))).toBe("not_found");
});

test("read without sessionId allows reading any existing document and version", async () => {
  const store = new InMemoryDocumentStore();
  const doc = await store.create({
    sessionId: "sess-a",
    projectKey: "PROJ-A",
    title: "Shared",
    content: "v1",
  });
  await store.update({
    sessionId: "sess-a",
    documentId: doc.documentId,
    content: "v2",
    baseVersion: 1,
  });

  const latest = await store.read({ documentId: doc.documentId });
  expect(latest.version).toBe(2);
  expect(latest.content).toBe("v2");

  const v1 = await store.read({ documentId: doc.documentId, version: 1 });
  expect(v1.version).toBe(1);
  expect(v1.content).toBe("v1");
});
