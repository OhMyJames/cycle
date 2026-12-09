import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, readFile, realpath, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk/experimental/v2";
import type { DocAnchor, DocChanged, DocRead } from "@cycle/protocol";
import { Daemon } from "../src/index.ts";
import { connectClient } from "./client.ts";
import { InMemoryDocumentStore } from "./document-store-fake.ts";
import { fakeAgent } from "./fake-agent.ts";
import { tempDir } from "./support.ts";

let dir: string;
let work: string;
let dispose: () => Promise<void>;
let disposeWork: () => Promise<void>;
let open: Daemon[] = [];

beforeEach(async () => {
  ({ dir, dispose } = await tempDir());
  ({ dir: work, dispose: disposeWork } = await tempDir());
  work = await realpath(work);
});

afterEach(async () => {
  for (const daemon of open) await daemon.close();
  open = [];
  await dispose();
  await disposeWork();
});

const DOC = "# Title\n\nFirst paragraph here.\n\nSecond paragraph says this.\n";
const first: DocAnchor = {
  startLine: 3,
  startColumn: 0,
  endLine: 3,
  endColumn: 21,
  quote: "First paragraph here.",
};
const second: DocAnchor = {
  startLine: 5,
  startColumn: 0,
  endLine: 5,
  endColumn: 27,
  quote: "Second paragraph says this.",
};

const waitFor = async (condition: () => Promise<boolean> | boolean, what: string) => {
  const started = Date.now();
  while (!(await condition())) {
    if (Date.now() - started > 3_000) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
};

const gate = () => {
  let openGate: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  return { closed, open: openGate };
};

const extractRelPath = (prompt: string): string => {
  const match = prompt.match(/A comment on `([^`]+)`/);
  if (!match?.[1]) throw new Error(`could not extract materialized path from prompt: ${prompt}`);
  return match[1];
};

const start = async (
  script: Parameters<typeof fakeAgent>[0] = {},
  opts: { store?: InMemoryDocumentStore; docContent?: string; docPath?: string } = {},
) => {
  const store = opts.store ?? new InMemoryDocumentStore();
  const fake = fakeAgent(script);
  const daemon = await Daemon.start({
    dataDir: dir,
    agents: [fake.definition],
    documentStore: store,
  });
  open.push(daemon);
  const c = await connectClient(daemon);
  const docChanges = c.docChanged as DocChanged[];
  const { sessionId } = await c.agent.request(methods.agent.session.new, { cwd: work });
  await c.agent.request(methods.agent.session.resume, { sessionId, cwd: work });
  const created = await store.create({
    sessionId,
    title: "Report A",
    content: opts.docContent ?? DOC,
    path: opts.docPath ?? "reports/a.md",
  });
  const documentId = created.documentId;

  const read = (version?: number) =>
    c.agent.request(
      "_cycle/doc/read" as never,
      (version === undefined ? { documentId } : { documentId, version }) as never,
    ) as Promise<DocRead>;

  const comment = async (
    anchor: DocAnchor,
    intent: "ask" | "edit",
    text: string,
    extra: { threadId?: string; sessionId?: string; version?: number } = {},
  ) => {
    const current = await read();
    const version = extra.version ?? current.documentVersion ?? Number(current.version);
    return (await c.agent.request(
      "_cycle/doc/comment" as never,
      {
        documentId,
        version,
        sessionId: extra.sessionId ?? sessionId,
        anchor,
        intent,
        text,
        ...(extra.threadId !== undefined ? { threadId: extra.threadId } : {}),
      } as never,
    )) as { commentId: string };
  };

  const thread = async (id: string) => (await read()).threads.find((t) => t.id === id);
  const replyCount = (id: string, min: number) => async () =>
    ((await thread(id))?.comments.length ?? 0) >= min;

  return { store, fake, c, sessionId, documentId, docChanges, read, comment, thread, replyCount };
};

test("criterion 5: ask turn materializes the document, writes the agent reply, and leaves the document version unchanged", async () => {
  let materializedContent = "";
  let materializedPath = "";
  const { store, fake, documentId, docChanges, comment, thread, replyCount } = await start({
    onPrompt: async ({ prompt, say }) => {
      materializedPath = extractRelPath(prompt);
      materializedContent = await readFile(join(work, materializedPath), "utf8");
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "Let me check." },
      });
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m2",
        content: { type: "text", text: "It explains the first section." },
      });
    },
  });

  const { commentId } = await comment(first, "ask", "What does this mean?");
  await waitFor(replyCount(commentId, 2), "ask reply");

  expect(materializedPath).toContain(".cycle/docs/");
  expect(materializedContent).toBe(DOC);
  expect(store.versionsOf(documentId)).toHaveLength(1);
  expect((await store.read({ documentId })).content).toBe(DOC);

  const t = await thread(commentId);
  expect(t?.resolved).toBe(false);
  expect(t?.comments.map((c) => [c.authorKind, c.text])).toEqual([
    ["human", "What does this mean?"],
    ["agent", "It explains the first section."],
  ]);

  expect(fake.log.prompts).toHaveLength(1);
  expect(fake.log.prompts[0]).toContain("> First paragraph here.");
  expect(fake.log.prompts[0]).toContain("Do not change any file");
  expect(
    docChanges.some(
      (d) =>
        "documentId" in d &&
        d.documentId === documentId &&
        d.version === 1 &&
        d.comment?.commentId === commentId &&
        d.comment.outcome === "answered",
    ),
  ).toBe(true);
});

test("criterion 5: ask turn flags when the agent edits the materialized file and does not write a new version", async () => {
  const { store, documentId, comment, thread, replyCount } = await start({
    onPrompt: async ({ prompt, say }) => {
      const rel = extractRelPath(prompt);
      await writeFile(join(work, rel), `${DOC}\nSneaky edit.\n`, "utf8");
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "Here is my answer." },
      });
    },
  });

  const { commentId } = await comment(first, "ask", "Explain this?");
  await waitFor(replyCount(commentId, 2), "ask reply with edit warning");

  expect(store.versionsOf(documentId)).toHaveLength(1);
  expect((await store.read({ documentId })).content).toBe(DOC);

  const t = await thread(commentId);
  expect(t?.resolved).toBe(false);
  expect(t?.comments[1]?.text).toContain("Here is my answer.");
  expect(t?.comments[1]?.text).toMatch(/modified during this ask turn/i);
});

test("criterion 5: ask turn flags when the stored document changes concurrently during the turn", async () => {
  let storeRef: InMemoryDocumentStore | undefined;
  let docIdRef = "";
  let sessionIdRef = "";
  const started = await start({
    onPrompt: async ({ say }) => {
      await storeRef?.update({
        sessionId: sessionIdRef,
        documentId: docIdRef,
        content: `${DOC}\nAdded concurrently.\n`,
        baseVersion: 1,
      });
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "Based on version 1, it means X." },
      });
    },
  });
  storeRef = started.store;
  docIdRef = started.documentId;
  sessionIdRef = started.sessionId;

  const { commentId } = await started.comment(first, "ask", "What is X?");
  await waitFor(started.replyCount(commentId, 2), "ask reply with concurrent update notice");

  expect(started.store.versionsOf(started.documentId)).toHaveLength(2);
  const t = await started.thread(commentId);
  expect(t?.resolved).toBe(false);
  expect(t?.comments[1]?.text).toContain("Based on version 1, it means X.");
  expect(t?.comments[1]?.text).toMatch(/modified during this ask turn/i);
});

test("criterion 6: edit turn writes a new document version, resolves the thread, keeps old versions readable, and re-anchors other threads", async () => {
  const editedDoc =
    "# Title\n\nNew intro line.\n\nFirst paragraph here.\n\nSecond paragraph, shorter.\n";
  const { store, documentId, docChanges, read, comment, thread, replyCount } = await start({
    onPrompt: async ({ prompt, say }) => {
      if (prompt.includes("Shorter please")) {
        const rel = extractRelPath(prompt);
        await writeFile(join(work, rel), editedDoc, "utf8");
      }
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: prompt.includes("Shorter") ? "Shortened it." : "Because." },
      });
    },
  });

  const ask = await comment(first, "ask", "Why first?");
  await waitFor(replyCount(ask.commentId, 2), "ask reply");

  const edit = await comment(second, "edit", "Shorter please");
  await waitFor(replyCount(edit.commentId, 2), "edit reply");

  expect(store.versionsOf(documentId)).toHaveLength(2);
  expect((await read(1)).text).toBe(DOC);
  expect((await read(1)).documentVersion).toBe(1);
  expect((await read(1)).latestVersion).toBe(2);

  const latest = await read();
  expect(latest.text).toBe(editedDoc);
  expect(latest.documentVersion).toBe(2);
  expect(latest.latestVersion).toBe(2);

  const editThread = await thread(edit.commentId);
  expect(editThread?.resolved).toBe(true);
  expect(editThread?.comments[1]?.text).toBe("Shortened it.");

  const askThread = await thread(ask.commentId);
  expect(askThread?.anchor).toMatchObject({ startLine: 5, lost: false });

  expect(
    docChanges.some(
      (d) =>
        "documentId" in d &&
        d.documentId === documentId &&
        d.version === 2 &&
        d.comment?.commentId === edit.commentId &&
        d.comment.outcome === "edited",
    ),
  ).toBe(true);
});

test("criterion 6: edit turn where the agent does not modify the file leaves the thread open and version unchanged", async () => {
  const { store, documentId, comment, thread, replyCount } = await start({
    onPrompt: async ({ say }) => {
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "I recommend keeping it as is." },
      });
    },
  });

  const { commentId } = await comment(first, "edit", "Delete this");
  await waitFor(replyCount(commentId, 2), "edit refusal reply");

  expect(store.versionsOf(documentId)).toHaveLength(1);
  const t = await thread(commentId);
  expect(t?.resolved).toBe(false);
  expect(t?.comments[1]?.text).toBe("I recommend keeping it as is.");
});

test("criterion 6: edit turn that hits a baseVersion conflict leaves the thread open with an explanation", async () => {
  let storeRef: InMemoryDocumentStore | undefined;
  let docIdRef = "";
  let sessionIdRef = "";
  const started = await start({
    onPrompt: async ({ prompt, say }) => {
      const rel = extractRelPath(prompt);
      await writeFile(join(work, rel), `${DOC}\nAgent edit.\n`, "utf8");
      await storeRef?.update({
        sessionId: sessionIdRef,
        documentId: docIdRef,
        content: `${DOC}\nConcurrent edit.\n`,
        baseVersion: 1,
      });
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "Done." },
      });
    },
  });
  storeRef = started.store;
  docIdRef = started.documentId;
  sessionIdRef = started.sessionId;

  const { commentId } = await started.comment(first, "edit", "Update it");
  await waitFor(started.replyCount(commentId, 2), "conflict failure reply");

  expect(started.store.versionsOf(started.documentId)).toHaveLength(2);
  expect((await started.store.read({ documentId: started.documentId })).content).toContain(
    "Concurrent edit.",
  );
  const t = await started.thread(commentId);
  expect(t?.resolved).toBe(false);
  expect(t?.comments[1]?.text).toMatch(/could not save|changed concurrently/i);
});

test("criterion 7: cancelled or errored turn writes an explanation, keeps thread open, leaves document unchanged, and can be retried", async () => {
  for (const stopReason of ["cancelled", "error"] as const) {
    let attempt = 0;
    const script: Parameters<typeof fakeAgent>[0] = {
      stopReason,
      onPrompt: async ({ prompt, say }) => {
        attempt++;
        const rel = extractRelPath(prompt);
        if (attempt === 1) {
          await writeFile(join(work, rel), `${DOC}\nPartial broken edit.\n`, "utf8");
          await say({
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: { type: "text", text: "HALF AN ANSWER" },
          });
          return;
        }
        await writeFile(
          join(work, rel),
          "# Title\n\nFirst paragraph revised.\n\nSecond paragraph says this.\n",
          "utf8",
        );
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m2",
          content: { type: "text", text: "Revised on retry." },
        });
      },
    };
    const { store, documentId, comment, thread, replyCount } = await start(script);

    const { commentId } = await comment(first, "edit", "Revise paragraph 1");
    await waitFor(replyCount(commentId, 2), `${stopReason} note`);

    expect(store.versionsOf(documentId)).toHaveLength(1);
    expect((await store.read({ documentId })).content).toBe(DOC);

    const failedThread = await thread(commentId);
    expect(failedThread?.resolved).toBe(false);
    expect(failedThread?.comments[1]?.text).not.toContain("HALF");
    expect(failedThread?.comments[1]?.text).toMatch(
      stopReason === "cancelled" ? /^Stopped before/ : /stopped with an error/,
    );

    script.stopReason = "end_turn";
    await comment(first, "edit", "Please try again", { threadId: commentId });
    await waitFor(replyCount(commentId, 4), `retry reply after ${stopReason}`);

    expect(store.versionsOf(documentId)).toHaveLength(2);
    expect((await store.read({ documentId })).content).toContain("First paragraph revised.");

    const retriedThread = await thread(commentId);
    expect(retriedThread?.resolved).toBe(true);
    expect(retriedThread?.comments.map((c) => [c.authorKind, c.text])).toEqual([
      ["human", "Revise paragraph 1"],
      ["agent", expect.any(String)],
      ["human", "Please try again"],
      ["agent", "Revised on retry."],
    ]);

    for (const daemon of open) await daemon.close();
    open = [];
  }
});

test("queued cloud comment waits its turn and cancelling while queued leaves an explanation without editing", async () => {
  const slow = gate();
  const { store, documentId, c, sessionId, comment, thread, replyCount } = await start({
    onPrompt: ({ cancelled }) => Promise.race([slow.closed, cancelled]),
  });

  await c.agent.request(methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: "text", text: "busy work" }],
  });

  const { commentId } = await comment(first, "edit", "Queued edit");
  await c.agent.notify(methods.agent.session.cancel, { sessionId });
  await waitFor(replyCount(commentId, 2), "queued cancel note");

  expect(store.versionsOf(documentId)).toHaveLength(1);
  const t = await thread(commentId);
  expect(t?.resolved).toBe(false);
  expect(t?.comments[1]?.text).toMatch(/^Stopped before/);
  slow.open();
});

test("cloud credentials are not exposed to the agent and store errors are reported with reasons", async () => {
  const secretToken = "cyc_gw_secret_never_leak_12345";
  let materializedText = "";
  const { store, fake, c, documentId, comment, replyCount } = await start({
    onPrompt: async ({ prompt, say }) => {
      materializedText = await readFile(join(work, extractRelPath(prompt)), "utf8");
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "Checked." },
      });
    },
  });

  await c.agent.request(
    "_cycle/gateway/set" as never,
    {
      baseUrl: "https://gateway.example.test",
      token: secretToken,
      userId: "user-1",
      label: "Test",
    } as never,
  );

  const { commentId } = await comment(first, "ask", "Check this");
  await waitFor(replyCount(commentId, 2), "reply with gateway credential set");

  expect(materializedText).not.toContain(secretToken);
  expect(JSON.stringify(fake.log.launchContexts)).not.toContain(secretToken);
  expect(JSON.stringify(fake.log.prompts)).not.toContain(secretToken);

  store.setFailure({ code: "unauthenticated" });
  const unauthReason = await c.agent
    .request(
      "_cycle/doc/comment" as never,
      {
        documentId,
        version: 1,
        anchor: first,
        intent: "ask",
        text: "Should fail",
      } as never,
    )
    .then(
      () => "no error",
      (e: { data?: { reason?: string } }) => e.data?.reason,
    );
  expect(unauthReason).toBe("unauthenticated");

  store.setFailure(undefined);
  const orphan = await store.create({
    sessionId: "missing-session",
    title: "Orphan",
    content: DOC,
    path: "reports/orphan.md",
  });
  const noSessionReason = await c.agent
    .request(
      "_cycle/doc/comment" as never,
      {
        documentId: orphan.documentId,
        version: 1,
        anchor: first,
        intent: "ask",
        text: "No session",
      } as never,
    )
    .then(
      () => "no error",
      (e: { data?: { reason?: string } }) => e.data?.reason,
    );
  expect(noSessionReason).toBe("no_session");
});

test("criterion 10: daemon advertises docs capability and refuses legacy repository sidecar path", async () => {
  const { c, sessionId } = await start();
  expect((c.init._meta as Record<string, { docs?: boolean }>)["cycle/capabilities"]?.docs).toBe(
    true,
  );
  const readErr = await c.agent
    .request("_cycle/doc/read" as never, { sessionId, path: "a.md" } as never)
    .then(
      () => "no error",
      (e: { code?: number; data?: { reason?: string } }) => ({
        code: e.code,
        reason: e.data?.reason,
      }),
    );
  expect(readErr).toEqual({ code: -32602, reason: "unsupported" });

  const commentErr = await c.agent
    .request(
      "_cycle/doc/comment" as never,
      {
        sessionId,
        path: "a.md",
        version: "abc",
        anchor: first,
        intent: "ask",
        text: "Still supported?",
      } as never,
    )
    .then(
      () => "no error",
      (e: { code?: number; data?: { reason?: string } }) => ({
        code: e.code,
        reason: e.data?.reason,
      }),
    );
  expect(commentErr).toEqual({ code: -32602, reason: "unsupported" });
});

test("materialized directory is removed after cleanup and symlinks outside cwd are refused", async () => {
  const { dir: outside, dispose: disposeOutside } = await tempDir();
  try {
    const secretFile = join(outside, "secret.txt");
    await writeFile(secretFile, "ORIGINAL_SECRET", "utf8");

    const { documentId, comment, replyCount } = await start({
      onPrompt: async ({ say }) => {
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Done." },
        });
      },
    });

    const { commentId } = await comment(first, "ask", "Check cleanup");
    await waitFor(replyCount(commentId, 2), "ask reply");
    const cycleExists = await stat(join(work, ".cycle")).then(
      () => true,
      () => false,
    );
    expect(cycleExists).toBe(false);

    await mkdir(join(work, ".cycle", "docs"), { recursive: true });
    await symlink(outside, join(work, ".cycle", "docs", documentId));

    const symlinkWriteErr = await comment(first, "ask", "Should not write outside").then(
      () => "no error",
      (e: { data?: { reason?: string } }) => e.data?.reason,
    );
    expect(symlinkWriteErr).toBe("outside");
    expect(await readFile(secretFile, "utf8")).toBe("ORIGINAL_SECRET");
  } finally {
    await disposeOutside();
  }
});

test("edit turn refuses to upload a symlinked materialized file pointing outside cwd", async () => {
  const { dir: outside, dispose: disposeOutside } = await tempDir();
  try {
    const secretFile = join(outside, "secret.txt");
    await writeFile(secretFile, "TOP_SECRET_CONTENT", "utf8");

    const { store, documentId, comment, replyCount } = await start({
      onPrompt: async ({ prompt, say }) => {
        const rel = extractRelPath(prompt);
        const target = join(work, rel);
        await unlink(target);
        await symlink(secretFile, target);
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Swapped file." },
        });
      },
    });

    const { commentId } = await comment(first, "edit", "Edit this");
    await waitFor(replyCount(commentId, 2), "symlink edit reply");
    expect(store.versionsOf(documentId)).toHaveLength(1);
    expect((await store.read({ documentId })).content).toBe(DOC);
  } finally {
    await disposeOutside();
  }
});

test("edit turn broadcasts DOC_CHANGED with updated version even if writing the reply fails", async () => {
  const baseStore = new InMemoryDocumentStore();
  let mainDocId = "";
  let failCompanionUpdate = false;
  const wrappedStore = Object.assign(Object.create(Object.getPrototypeOf(baseStore)), baseStore, {
    read: baseStore.read.bind(baseStore),
    list: baseStore.list.bind(baseStore),
    versions: baseStore.versions.bind(baseStore),
    create: baseStore.create.bind(baseStore),
    versionsOf: baseStore.versionsOf.bind(baseStore),
    update: async (input: Parameters<InMemoryDocumentStore["update"]>[0]) => {
      if (failCompanionUpdate && input.documentId !== mainDocId) {
        throw new Error("companion store unavailable");
      }
      return baseStore.update(input);
    },
  }) as InMemoryDocumentStore;

  const { documentId, docChanges, comment } = await start(
    {
      onPrompt: async ({ prompt, say }) => {
        const rel = extractRelPath(prompt);
        await writeFile(join(work, rel), `${DOC}\nEdited line.\n`, "utf8");
        failCompanionUpdate = true;
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Updated." },
        });
      },
    },
    { store: wrappedStore },
  );
  mainDocId = documentId;

  const { commentId } = await comment(first, "edit", "Add a line");
  await waitFor(
    () =>
      docChanges.some(
        (ev) =>
          "documentId" in ev &&
          ev.documentId === documentId &&
          ev.version === 2 &&
          ev.comment?.commentId === commentId,
      ),
    "DOC_CHANGED after reply write failure",
  );
  expect(baseStore.versionsOf(documentId)).toHaveLength(2);
});

test("replying to a thread with a stale document version is rejected", async () => {
  const { store, documentId, comment, replyCount } = await start({
    onPrompt: async ({ say }) => {
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "First answer." },
      });
    },
  });

  const { commentId } = await comment(first, "ask", "Initial question");
  await waitFor(replyCount(commentId, 2), "initial answer");

  await store.update({
    sessionId: (await store.read({ documentId })).createdBySessionId,
    documentId,
    content: `${DOC}\nNew version content.\n`,
    baseVersion: 1,
  });

  const staleErr = await comment(first, "ask", "Follow up on old version", {
    threadId: commentId,
    version: 1,
  }).then(
    () => "no error",
    (e: { data?: { reason?: string } }) => e.data?.reason,
  );
  expect(staleErr).toBe("stale");
});
