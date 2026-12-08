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
});
