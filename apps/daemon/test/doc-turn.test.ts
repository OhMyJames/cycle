import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk/experimental/v2";
import type { DocAnchor, DocRead, QueueUpdate } from "@cycle/protocol";
import { Daemon } from "../src/index.ts";
import { connectClient } from "./client.ts";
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
  let open: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { closed, open };
};

const start = async (script: Parameters<typeof fakeAgent>[0] = {}) => {
  await writeFile(join(work, "a.md"), DOC);
  const fake = fakeAgent(script);
  const daemon = await Daemon.start({ dataDir: dir, agents: [fake.definition] });
  open.push(daemon);
  const c = await connectClient(daemon);
  const { sessionId } = await c.agent.request(methods.agent.session.new, { cwd: work });
  await c.agent.request(methods.agent.session.resume, { sessionId, cwd: work });
  const read = () =>
    c.agent.request(
      "_cycle/doc/read" as never,
      { sessionId, path: "a.md" } as never,
    ) as Promise<DocRead>;
  const comment = async (anchor: DocAnchor, intent: "ask" | "edit", text: string) => {
    const { version } = await read();
    return (await c.agent.request(
      "_cycle/doc/comment" as never,
      { sessionId, path: "a.md", version, anchor, intent, text } as never,
    )) as { commentId: string };
  };
  const thread = async (id: string) => (await read()).threads.find((t) => t.id === id);
  const answered = (id: string) => async () => ((await thread(id))?.comments.length ?? 0) >= 2;
  return { fake, c, sessionId, read, comment, thread, answered };
};

test("a question is given to the agent and its last message is written as the reply, the document untouched", async () => {
  const { fake, comment, thread, answered } = await start({
    onPrompt: async ({ say }) => {
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "Let me look." },
      });
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m2",
        content: { type: "text", text: "It means " },
      });
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m2",
        content: { type: "text", text: "the first one." },
      });
    },
  });
  const { commentId } = await comment(first, "ask", "What is this?");
  await waitFor(answered(commentId), "the reply");
  const t = await thread(commentId);
  expect(t?.comments.map((c) => [c.author, c.authorKind, c.text])).toEqual([
    [expect.any(String), "human", "What is this?"],
    ["fake", "agent", "It means the first one."],
  ]);
  expect(t?.resolved).toBe(false);
  expect(await readFile(join(work, "a.md"), "utf8")).toBe(DOC);
  // What the agent was told: where, what, and that it is a question.
  expect(fake.log.prompts).toHaveLength(1);
  expect(fake.log.prompts[0]).toContain("`a.md`, line 3");
  expect(fake.log.prompts[0]).toContain("> First paragraph here.");
  expect(fake.log.prompts[0]).toContain("What is this?");
  expect(fake.log.prompts[0]).toContain("Do not change any file");
});

test("a change: the agent edits the document, the thread is resolved, and another thread stays on its text", async () => {
  const { comment, thread, answered, read } = await start({
    onPrompt: async ({ say, prompt }) => {
      if (prompt.includes("Shorter please"))
        await writeFile(
          join(work, "a.md"),
          "# Title\n\nNew intro line.\n\nFirst paragraph here.\n\nSecond paragraph, shorter.\n",
        );
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "Shortened it." },
      });
    },
  });
  const other = await comment(first, "ask", "Why first?");
  await waitFor(answered(other.commentId), "the first reply");
  const { commentId } = await comment(second, "edit", "Shorter please");
  await waitFor(answered(commentId), "the second reply");
  expect((await thread(commentId))?.resolved).toBe(true);
  expect((await thread(commentId))?.comments[1]?.text).toBe("Shortened it.");
  const after = await read();
  expect(after.text).toContain("Second paragraph, shorter.");
  // The other thread was about "First paragraph here.", which moved down one line with the new line above it.
  expect((await thread(other.commentId))?.anchor).toMatchObject({ startLine: 5, lost: false });
});

test("a change the agent did not make leaves the thread open: it only answered", async () => {
  const { comment, thread, answered } = await start({
    onPrompt: async ({ say }) => {
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "I would not: it is the point of the page." },
      });
    },
  });
  const { commentId } = await comment(first, "edit", "Remove this");
  await waitFor(answered(commentId), "the reply");
  expect((await thread(commentId))?.resolved).toBe(false);
});

test("a turn that was stopped or failed leaves a reason, not half an answer, and the thread waits", async () => {
  for (const stopReason of ["cancelled", "error"]) {
    const { comment, thread, answered } = await start({
      stopReason,
      onPrompt: async ({ say }) => {
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "HALF AN ANSWER" },
        });
      },
    });
    const { commentId } = await comment(first, "edit", "Change it");
    await waitFor(answered(commentId), `the note for ${stopReason}`);
    const t = await thread(commentId);
    expect(t?.resolved).toBe(false);
    expect(t?.comments[1]?.text).not.toContain("HALF");
    expect(t?.comments[1]?.text).toMatch(
      stopReason === "cancelled" ? /^Stopped before/ : /stopped with an error/,
    );
    for (const daemon of open) await daemon.close();
    open = [];
  }
});

test("a comment made while the agent is working waits its turn, then is answered as its own turn", async () => {
  const slow = gate();
  let turns = 0;
  const { fake, c, sessionId, comment, thread, answered } = await start({
    onPrompt: async ({ say }) => {
      turns++;
      if (turns === 1) await slow.closed;
      await say({
        sessionUpdate: "agent_message_chunk",
        messageId: `m${turns}`,
        content: { type: "text", text: `answer of turn ${turns}` },
      });
    },
  });
  await c.agent.request(methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: "text", text: "busy work" }],
  });
  await waitFor(() => fake.log.prompts.length === 1, "the first turn to start");
  const { commentId } = await comment(first, "ask", "While you work");
  const queued = c.seen
    .filter((s) => s.update.sessionUpdate === "_cycle/queue_update")
    .map((s) => s.update as unknown as QueueUpdate);
  expect(queued.at(-1)?.entries[0]?.doc).toMatchObject({ path: "a.md", commentId, intent: "ask" });
  slow.open();
  await waitFor(answered(commentId), "the reply to the queued comment");
  expect((await thread(commentId))?.comments[1]?.text).toBe("answer of turn 2");
  expect(fake.log.prompts).toHaveLength(2);
});

test("restarting at the dispatch of an edit leaves its original thread for the user", async () => {
  const firstTurn = gate();
  const editing = gate();
  const backup = await tempDir();
  const { fake, c, sessionId, comment, thread } = await start({
    onPrompt: ({ prompt }) => (prompt === "first" ? firstTurn.closed : editing.closed),
    beforePromptAck: async (prompt) => {
      if (prompt !== "first") await editing.closed;
    },
  });
  try {
    await c.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text: "first" }],
    });
    const { commentId } = await comment(first, "edit", "Change this");
    firstTurn.open();
    await waitFor(() => fake.log.prompts.length === 2, "the agent to receive the edit");
    const name = `${sessionId}.jsonl`;
    await mkdir(join(backup.dir, "sessions"));
    await copyFile(join(dir, "sessions", name), join(backup.dir, "sessions", name));
    await copyFile(join(dir, "index.json"), join(backup.dir, "index.json"));
    const restarted = fakeAgent();
    const daemon = await Daemon.start({ dataDir: backup.dir, agents: [restarted.definition] });
    try {
      const client = await connectClient(daemon);
      await client.agent.request(methods.agent.session.resume, { sessionId, cwd: work });
      expect(restarted.log.prompts).toEqual([]);
      expect((await thread(commentId))?.comments.map((c) => c.text)).toEqual(["Change this"]);
      expect(client.seen.flatMap(({ update }) => (update as QueueUpdate).returned ?? [])).toEqual(
        [],
      );
    } finally {
      await daemon.close();
    }
  } finally {
    firstTurn.open();
    editing.open();
    await backup.dispose();
  }
});

test("a stop does not hand a queued comment back as something to type: the thread is told it was stopped", async () => {
  const { c, sessionId, comment, thread, answered } = await start({
    onPrompt: ({ cancelled }) => cancelled,
  });
  await c.agent.request(methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: "text", text: "busy work" }],
  });
  const { commentId } = await comment(first, "ask", "Queued behind");
  await c.agent.notify(methods.agent.session.cancel, { sessionId });
  await waitFor(answered(commentId), "the thread to be told");
  expect((await thread(commentId))?.comments[1]?.text).toMatch(/^Stopped before/);
  const handedBack = c.seen
    .map((s) => s.update as unknown as QueueUpdate)
    .filter((u) => u.sessionUpdate === "_cycle/queue_update" && (u.returned?.length ?? 0) > 0);
  expect(handedBack).toEqual([]);
});

test("a comment on a document that changed since it was read, or outside the folder, is refused and writes nothing", async () => {
  const { c, sessionId, read } = await start();
  const { version } = await read();
  await writeFile(join(work, "a.md"), `${DOC}More.\n`);
  const refusal = async (params: object) => {
    try {
      await c.agent.request(
        "_cycle/doc/comment" as never,
        { sessionId, intent: "ask", text: "x", anchor: first, ...params } as never,
      );
    } catch (error) {
      return (error as { data?: { reason?: string } }).data?.reason;
    }
    return "no error";
  };
  expect(await refusal({ path: "a.md", version })).toBe("stale");
  expect(await refusal({ path: "../a.md", version })).toBe("invalid_path");
  expect((await read()).threads).toEqual([]);
});
