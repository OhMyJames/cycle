import { expect, test } from "bun:test";
import type { DocAnchor } from "@cycle/protocol";
import { Docs } from "../src/docs.ts";
import { documentStoreDocAdapter } from "../src/documents/doc-adapter.ts";
import { type DocumentStore, DocumentStoreError } from "../src/documents/store.ts";
import { InMemoryDocumentStore } from "./document-store-fake.ts";

const human = { name: "Ann", kind: "human" as const };
const otherHuman = { name: "Ben", kind: "human" as const };
const agent = { name: "claude", kind: "agent" as const };
const DOC = "# Title\n\nFirst paragraph here.\n\nSecond paragraph says this.\n";

const where = (line: number, from: number, to: number, quote: string): DocAnchor => ({
  startLine: line,
  startColumn: from,
  endLine: line,
  endColumn: to,
  quote,
});

const reason = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return (error as { data?: { reason?: unknown } }).data?.reason;
  }
  return "no error";
};

const createDoc = async (store: InMemoryDocumentStore, path = "reports/a.md", content = DOC) =>
  store.create({
    sessionId: "sess-1",
    title: "Report A",
    content,
    path,
  });

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

test("criterion 2: adding a thread creates and versions the companion document without touching the main document", async () => {
  const store = new InMemoryDocumentStore();
  const created = await createDoc(store);
  const docs = new Docs();
  const adapter = documentStoreDocAdapter(store, { documentId: created.documentId });

  const initial = await docs.readAdapter(adapter);
  expect(initial.path).toBe("reports/a.md");
  expect(initial.documentId).toBe(created.documentId);
  expect(initial.documentVersion).toBe(1);
  expect(initial.latestVersion).toBe(1);
  expect(initial.version).toBe("1");
  expect(initial.threads).toEqual([]);
  expect(await store.list("default")).toHaveLength(1);

  const first = await docs.addThreadAdapter(adapter, {
    version: initial.version,
    anchor: where(3, 6, 15, "paragraph"),
    intent: "ask",
    text: "What is this?",
    author: human,
  });

  expect(store.versionsOf(created.documentId)).toHaveLength(1);
  const entriesAfterFirst = await store.list("default");
  const companion = entriesAfterFirst.find((e) => e.path === "reports/a.md.review.yaml");
  expect(companion).toBeDefined();
  if (!companion) throw new Error("expected companion document");
  expect(companion.latestVersion).toBe(1);

  const second = await docs.addThreadAdapter(adapter, {
    version: 1,
    anchor: where(5, 0, 27, "Second paragraph says this."),
    intent: "edit",
    text: "Make it shorter",
    author: human,
  });

  const companionVersions = store.versionsOf(companion.documentId);
  expect(companionVersions).toHaveLength(2);

  const after = await docs.readAdapter(adapter);
  expect(after.threads).toHaveLength(2);
  const firstThread = after.threads.find((t) => t.id === first.commentId);
  const secondThread = after.threads.find((t) => t.id === second.commentId);
  expect(firstThread).toBeDefined();
  expect(firstThread?.resolved).toBe(false);
  expect(firstThread?.anchor).toMatchObject({
    startLine: 3,
    startColumn: 6,
    endLine: 3,
    endColumn: 15,
    quote: "paragraph",
    lost: false,
  });
  expect(firstThread?.comments[0]).toMatchObject({
    id: first.commentId,
    author: "Ann",
    authorKind: "human",
    intent: "ask",
    text: "What is this?",
  });
  expect(secondThread?.anchor).toMatchObject({
    startLine: 5,
    startColumn: 0,
    endLine: 5,
    endColumn: 27,
    quote: "Second paragraph says this.",
    lost: false,
  });
  expect(secondThread?.comments[0]).toMatchObject({
    id: second.commentId,
    intent: "edit",
    text: "Make it shorter",
  });
});

test("criterion 3: follow-up appends to the thread and reopens a resolved thread", async () => {
  const store = new InMemoryDocumentStore();
  const created = await createDoc(store);
  const docs = new Docs();
  const adapter = documentStoreDocAdapter(store, { documentId: created.documentId });

  const { commentId: threadId } = await docs.addThreadAdapter(adapter, {
    version: 1,
    anchor: where(3, 0, 21, "First paragraph here."),
    intent: "edit",
    text: "Tighten wording",
    author: human,
  });

  await docs.replyAdapter(adapter, threadId, {
    text: "Updated the first paragraph.",
    author: agent,
    resolve: true,
  });

  let after = await docs.readAdapter(adapter);
  expect(after.threads[0]?.resolved).toBe(true);
  expect(after.threads[0]?.comments).toHaveLength(2);

  const followUp = await docs.replyAdapter(adapter, threadId, {
    text: "Can you also clarify the second sentence?",
    author: human,
    intent: "ask",
    resolve: false,
  });

  after = await docs.readAdapter(adapter);
  const [thread] = after.threads;
  expect(thread?.resolved).toBe(false);
  expect(thread?.comments).toHaveLength(3);
  expect(thread?.comments[2]).toMatchObject({
    id: followUp.commentId,
    author: "Ann",
    authorKind: "human",
    intent: "ask",
    text: "Can you also clarify the second sentence?",
  });
});

test("criterion 4: two concurrent writers based on the same companion version both succeed without losing either comment", async () => {
  const store = new InMemoryDocumentStore();
  const created = await createDoc(store);
  const seedDocs = new Docs();
  const seedAdapter = documentStoreDocAdapter(store, { documentId: created.documentId });

  const { commentId: rootId } = await seedDocs.addThreadAdapter(seedAdapter, {
    version: 1,
    anchor: where(3, 0, 21, "First paragraph here."),
    intent: "ask",
    text: "Initial question",
    author: human,
  });

  const companion = (await store.list("default")).find(
    (e) => e.path === "reports/a.md.review.yaml",
  );
  if (!companion) throw new Error("expected companion document");
  expect(companion.latestVersion).toBe(1);

  const bothRead = deferred();
  let companionReadsAtV1 = 0;
  let conflictCount = 0;

  const racingStore: DocumentStore = {
    maxContentBytes: store.maxContentBytes,
    create: (input) => store.create(input),
    list: (projectKey) => store.list(projectKey),
    versions: (documentId) => store.versions(documentId),
    read: async (input) => {
      const snap = await store.read(input);
      if (input.documentId === companion.documentId && snap.version === 1) {
        companionReadsAtV1++;
        if (companionReadsAtV1 === 2) bothRead.resolve();
        await bothRead.promise;
      }
      return snap;
    },
    update: async (input) => {
      try {
        return await store.update(input);
      } catch (error) {
        if (error instanceof DocumentStoreError && error.code === "version_conflict") {
          conflictCount++;
        }
        throw error;
      }
    },
  };

  const writerA = new Docs();
  const writerB = new Docs();
  const adapterA = documentStoreDocAdapter(racingStore, { documentId: created.documentId });
  const adapterB = documentStoreDocAdapter(racingStore, { documentId: created.documentId });

  const [resA, resB] = await Promise.all([
    writerA.replyAdapter(adapterA, rootId, {
      text: "Follow-up from writer A",
      author: human,
      resolve: false,
    }),
    writerB.addThreadAdapter(adapterB, {
      version: 1,
      anchor: where(5, 0, 27, "Second paragraph says this."),
      intent: "ask",
      text: "Question from writer B",
      author: otherHuman,
    }),
  ]);

  expect(conflictCount).toBe(1);
  expect(store.versionsOf(companion.documentId)).toHaveLength(3);

  const after = await seedDocs.readAdapter(seedAdapter);
  expect(after.threads).toHaveLength(2);
  const thread1 = after.threads.find((t) => t.id === rootId);
  const thread2 = after.threads.find((t) => t.id === resB.commentId);
  expect(thread1?.comments.map((c) => c.id)).toEqual([rootId, resA.commentId]);
  expect(thread1?.comments[1]?.text).toBe("Follow-up from writer A");
  expect(thread2?.comments[0]?.text).toBe("Question from writer B");
});

test("criterion 4: initial companion creation conflict retries and merges both comments", async () => {
  const store = new InMemoryDocumentStore();
  const created = await createDoc(store);
  const bothListed = deferred();
  let emptyLists = 0;

  const createdPaths = new Set<string>();
  let createConflicts = 0;

  const uniquePathStore: DocumentStore = {
    maxContentBytes: store.maxContentBytes,
    read: (input) => store.read(input),
    update: (input) => store.update(input),
    versions: (documentId) => store.versions(documentId),
    list: async (projectKey) => {
      const entries = await store.list(projectKey);
      if (!entries.some((e) => e.path === "reports/a.md.review.yaml")) {
        emptyLists++;
        if (emptyLists === 2) bothListed.resolve();
        await bothListed.promise;
      }
      return entries;
    },
    create: async (input) => {
      const key = `${input.projectKey ?? "default"}\0${input.path ?? ""}`;
      if (input.path && createdPaths.has(key)) {
        createConflicts++;
        throw new DocumentStoreError("version_conflict", `Path ${input.path} already exists`);
      }
      if (input.path) createdPaths.add(key);
      return store.create(input);
    },
  };

  const writerA = new Docs();
  const writerB = new Docs();
  const [a, b] = await Promise.all([
    writerA.addThreadAdapter(
      documentStoreDocAdapter(uniquePathStore, { documentId: created.documentId }),
      {
        version: 1,
        anchor: where(3, 0, 5, "First"),
        intent: "ask",
        text: "Thread A",
        author: human,
      },
    ),
    writerB.addThreadAdapter(
      documentStoreDocAdapter(uniquePathStore, { documentId: created.documentId }),
      {
        version: 1,
        anchor: where(5, 0, 6, "Second"),
        intent: "ask",
        text: "Thread B",
        author: otherHuman,
      },
    ),
  ]);

  expect(createConflicts).toBe(1);
  const after = await writerA.readAdapter(
    documentStoreDocAdapter(store, { documentId: created.documentId }),
  );
  expect(after.threads.map((t) => t.id).sort()).toEqual([a.commentId, b.commentId].sort());
});

test("criterion 4: conflict retries are bounded and fail cleanly when conflicts persist", async () => {
  const store = new InMemoryDocumentStore();
  const created = await createDoc(store);
  let attempts = 0;

  const alwaysConflictStore: DocumentStore = {
    maxContentBytes: store.maxContentBytes,
    read: (input) => store.read(input),
    list: (projectKey) => store.list(projectKey),
    versions: (documentId) => store.versions(documentId),
    create: async () => {
      attempts++;
      throw new DocumentStoreError("version_conflict", "Always conflicts");
    },
    update: async () => {
      attempts++;
      throw new DocumentStoreError("version_conflict", "Always conflicts");
    },
  };

  const docs = new Docs({ maxConflictRetries: 2 });
  const adapter = documentStoreDocAdapter(alwaysConflictStore, { documentId: created.documentId });

  expect(
    await reason(() =>
      docs.addThreadAdapter(adapter, {
        version: 1,
        anchor: where(3, 0, 5, "First"),
        intent: "ask",
        text: "Will fail",
        author: human,
      }),
    ),
  ).toBe("version_conflict");
  expect(attempts).toBe(3);
});

test("criterion 8: inserting lines above keeps anchor on original sentence, and deleting original marks anchor lost", async () => {
  const store = new InMemoryDocumentStore();
  const created = await createDoc(store);
  const docs = new Docs();
  const adapter = documentStoreDocAdapter(store, { documentId: created.documentId });

  await docs.addThreadAdapter(adapter, {
    version: 1,
    anchor: where(5, 0, 27, "Second paragraph says this."),
    intent: "ask",
    text: "Keep track of this sentence",
    author: human,
  });

  await store.update({
    sessionId: "sess-1",
    documentId: created.documentId,
    baseVersion: 1,
    content: `# Title\n\nNew one.\n\nNew two.\n\nNew three.\n\n${DOC.split("\n").slice(2).join("\n")}`,
  });

  const moved = await docs.readAdapter(adapter);
  expect(moved.documentVersion).toBe(2);
  expect(moved.threads).toHaveLength(1);
  expect(moved.threads[0]?.anchor.startLine).toBe(11);
  expect(moved.threads[0]?.anchor.quote).toBe("Second paragraph says this.");
  expect(moved.threads[0]?.anchor.lost).toBe(false);

  await store.update({
    sessionId: "sess-1",
    documentId: created.documentId,
    baseVersion: 2,
    content: "# Title\n\nCompletely different words now, nothing alike.\n",
  });

  const deleted = await docs.readAdapter(adapter);
  expect(deleted.documentVersion).toBe(3);
  expect(deleted.threads).toHaveLength(1);
  expect(deleted.threads[0]?.anchor.lost).toBe(true);
});

test("stale document version and unavailable store are reported cleanly", async () => {
  const store = new InMemoryDocumentStore();
  const created = await createDoc(store);
  const docs = new Docs();
  const adapter = documentStoreDocAdapter(store, { documentId: created.documentId });

  expect(
    await reason(() =>
      docs.addThreadAdapter(adapter, {
        version: 99,
        anchor: where(3, 0, 5, "First"),
        intent: "ask",
        text: "Stale",
        author: human,
      }),
    ),
  ).toBe("stale");

  store.setFailure({ code: "unauthenticated" });
  expect(await reason(() => docs.readAdapter(adapter))).toBe("unauthenticated");

  store.setFailure({ code: "unavailable" });
  expect(await reason(() => docs.readAdapter(adapter))).toBe("unavailable");
});

test("review companion documents cannot be commented on and companion lookup is cached without falling back to default project key", async () => {
  const store = new InMemoryDocumentStore({ defaultProjectKey: "PROJ-X" });
  const created = await store.create({
    sessionId: "sess-1",
    projectKey: "PROJ-X",
    title: "Report A",
    content: DOC,
    path: "reports/a.md",
  });
  let listCalls = 0;
  const countingStore: DocumentStore = {
    maxContentBytes: store.maxContentBytes,
    create: (input) => store.create(input),
    update: (input) => store.update(input),
    read: (input) => store.read(input),
    versions: (id) => store.versions(id),
    list: async (projectKey) => {
      listCalls++;
      return store.list(projectKey);
    },
  };

  const docs = new Docs();
  const adapter = documentStoreDocAdapter(countingStore, { documentId: created.documentId });
  await docs.addThreadAdapter(adapter, {
    version: 1,
    anchor: where(3, 0, 5, "First"),
    intent: "ask",
    text: "Question",
    author: human,
  });
  const callsAfterCreate = listCalls;
  const reread = await docs.readAdapter(adapter);
  expect(reread.threads).toHaveLength(1);
  expect(listCalls).toBe(callsAfterCreate);

  const companion = (await store.list("PROJ-X")).find(
    (entry) => entry.path === "reports/a.md.review.yaml",
  );
  expect(companion).toBeDefined();
  if (!companion) throw new Error("expected companion");

  const companionAdapter = documentStoreDocAdapter(countingStore, {
    documentId: companion.documentId,
  });
  expect(await reason(() => docs.readAdapter(companionAdapter))).toBe("not_markdown");
  expect(
    await reason(() =>
      docs.addThreadAdapter(companionAdapter, {
        version: 1,
        anchor: where(1, 0, 4, "mrsf"),
        intent: "ask",
        text: "Nested?",
        author: human,
      }),
    ),
  ).toBe("not_markdown");

  const missingProjectStore: DocumentStore = {
    ...countingStore,
    read: async (input) => {
      const snap = await store.read(input);
      const { projectKey: _ignored, ...rest } = snap;
      return rest;
    },
  };
  const unknownProjectAdapter = documentStoreDocAdapter(missingProjectStore, {
    documentId: created.documentId,
  });
  expect(await reason(() => docs.readAdapter(unknownProjectAdapter))).toBe("not_configured");
});
