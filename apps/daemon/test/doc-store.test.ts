import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DocAnchor } from "@cycle/protocol";
import { Docs } from "../src/docs.ts";
import { writeSidecarInside } from "../src/fs.ts";
import { tempDir } from "./support.ts";

let work: string;
let outside: string;
let disposeWork: () => Promise<void>;
let disposeOutside: () => Promise<void>;
beforeEach(async () => {
  ({ dir: work, dispose: disposeWork } = await tempDir());
  ({ dir: outside, dispose: disposeOutside } = await tempDir());
  work = await realpath(work);
  outside = await realpath(outside);
});
afterEach(async () => {
  await disposeWork();
  await disposeOutside();
});

const human = { name: "Ann", kind: "human" as const };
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

test("a thread is written beside the document, with what it was about, and the document is not touched", async () => {
  await writeFile(join(work, "a.md"), DOC);
  const docs = new Docs();
  const read = await docs.read(work, "a.md");
  expect(read.threads).toEqual([]);
  const { commentId } = await docs.addThread(work, "a.md", {
    version: read.version,
    anchor: where(3, 6, 15, "paragraph"),
    intent: "ask",
    text: "What is this?",
    author: human,
  });
  expect(await readFile(join(work, "a.md"), "utf8")).toBe(DOC);
  const yaml = await readFile(join(work, "a.md.review.yaml"), "utf8");
  expect(yaml).toContain("x_intent: ask");
  expect(yaml).toContain("selected_text: paragraph");
  const after = await docs.read(work, "a.md");
  expect(after.threads).toHaveLength(1);
  const [thread] = after.threads;
  expect(thread?.id).toBe(commentId);
  expect(thread?.resolved).toBe(false);
  expect(thread?.anchor).toMatchObject({
    startLine: 3,
    startColumn: 6,
    endColumn: 15,
    lost: false,
  });
  expect(thread?.comments[0]).toMatchObject({ author: "Ann", authorKind: "human", intent: "ask" });
});

test("reading writes nothing", async () => {
  await writeFile(join(work, "a.md"), DOC);
  await new Docs().read(work, "a.md");
  expect((await readdir(work)).sort()).toEqual(["a.md"]);
});

test("a reply from the agent that resolves the thread, and the thread follows the text when the document moves", async () => {
  await writeFile(join(work, "a.md"), DOC);
  const docs = new Docs();
  const { version } = await docs.read(work, "a.md");
  const { commentId } = await docs.addThread(work, "a.md", {
    version,
    anchor: where(5, 0, 27, "Second paragraph says this."),
    intent: "edit",
    text: "Shorter",
    author: human,
  });
  // The agent adds three lines above, then answers.
  await writeFile(
    join(work, "a.md"),
    `# Title\n\nNew one.\n\nNew two.\n\nNew three.\n\n${DOC.split("\n").slice(2).join("\n")}`,
  );
  await docs.reply(work, "a.md", commentId, { text: "Done.", author: agent, resolve: true });
  const after = await docs.read(work, "a.md");
  const [thread] = after.threads;
  expect(thread?.resolved).toBe(true);
  expect(thread?.comments.map((c) => c.author)).toEqual(["Ann", "claude"]);
  expect(thread?.comments[1]?.authorKind).toBe("agent");
  expect(thread?.anchor.startLine).toBe(11);
  expect(thread?.anchor.lost).toBe(false);
});

test("a thread whose text is gone is kept, and marked lost", async () => {
  await writeFile(join(work, "a.md"), DOC);
  const docs = new Docs();
  const { version } = await docs.read(work, "a.md");
  await docs.addThread(work, "a.md", {
    version,
    anchor: where(5, 0, 27, "Second paragraph says this."),
    intent: "ask",
    text: "Why?",
    author: human,
  });
  await writeFile(
    join(work, "a.md"),
    "# Title\n\nCompletely different words now, nothing alike.\n",
  );
  const after = await docs.read(work, "a.md");
  expect(after.threads).toHaveLength(1);
  expect(after.threads[0]?.anchor.lost).toBe(true);
});

test("a comment on a document that has changed since it was read, or on text that is not there, is refused", async () => {
  await writeFile(join(work, "a.md"), DOC);
  const docs = new Docs();
  const { version } = await docs.read(work, "a.md");
  expect(
    await reason(() =>
      docs.addThread(work, "a.md", {
        version: "0".repeat(64),
        anchor: where(3, 0, 5, "First"),
        intent: "ask",
        text: "x",
        author: human,
      }),
    ),
  ).toBe("stale");
  expect(
    await reason(() =>
      docs.addThread(work, "a.md", {
        version,
        anchor: where(99, 0, 5, "x"),
        intent: "ask",
        text: "x",
        author: human,
      }),
    ),
  ).toBe("stale");
  expect((await readdir(work)).sort()).toEqual(["a.md"]);
});

test("a comments file with merge conflicts is not read through, and not written over", async () => {
  await writeFile(join(work, "a.md"), DOC);
  const conflicted = "<<<<<<< HEAD\nmrsf_version: '1.0'\n=======\nx\n>>>>>>> branch\n";
  await writeFile(join(work, "a.md.review.yaml"), conflicted);
  const docs = new Docs();
  expect(await reason(() => docs.read(work, "a.md"))).toBe("conflict_markers");
  expect(
    await reason(() =>
      docs.addThread(work, "a.md", {
        version: "x",
        anchor: where(3, 0, 5, "First"),
        intent: "ask",
        text: "x",
        author: human,
      }),
    ),
  ).toBe("conflict_markers");
  expect(await readFile(join(work, "a.md.review.yaml"), "utf8")).toBe(conflicted);
});

test("twenty replies at once are all there, each once", async () => {
  await writeFile(join(work, "a.md"), DOC);
  const docs = new Docs();
  const { version } = await docs.read(work, "a.md");
  const { commentId } = await docs.addThread(work, "a.md", {
    version,
    anchor: where(3, 0, 5, "First"),
    intent: "ask",
    text: "root",
    author: human,
  });
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      docs.reply(work, "a.md", commentId, { text: `reply ${i}`, author: agent, resolve: false }),
    ),
  );
  const [thread] = (await docs.read(work, "a.md")).threads;
  expect(thread?.comments).toHaveLength(21);
  expect(new Set(thread?.comments.map((c) => c.id)).size).toBe(21);
  expect(new Set(thread?.comments.slice(1).map((c) => c.text)).size).toBe(20);
});

test("only Markdown, inside the folder, is taken", async () => {
  await writeFile(join(work, "a.txt"), "x");
  await writeFile(join(outside, "secret.md"), "# secret\n");
  await symlink(join(outside, "secret.md"), join(work, "link.md"));
  await symlink(outside, join(work, "dir"));
  await mkdir(join(work, "sub"));
  const docs = new Docs();
  expect(await reason(() => docs.read(work, "a.txt"))).toBe("not_markdown");
  expect(await reason(() => docs.read(work, "link.md"))).toBe("outside");
  expect(await reason(() => docs.read(work, "dir/secret.md"))).toBe("outside");
  expect(await reason(() => docs.read(work, "../x.md"))).toBe("invalid_path");
  expect(await reason(() => docs.read(work, "/etc/x.md"))).toBe("invalid_path");
  expect(await reason(() => docs.read(work, "sub.md"))).toBeUndefined();
});

test("a document over a megabyte, or not text, is refused", async () => {
  await writeFile(join(work, "big.md"), "x".repeat(1024 * 1024 + 1));
  await writeFile(join(work, "bin.md"), new Uint8Array([0xff, 0xfe, 0x00, 0x80]));
  const docs = new Docs();
  expect(await reason(() => docs.read(work, "big.md"))).toBe("too_large");
  expect(await reason(() => docs.read(work, "bin.md"))).toBe("not_markdown");
});

test("the write is only ever the file beside a Markdown document", async () => {
  await writeFile(join(work, "a.md"), DOC);
  // Not a document, a document that is not there, a way out of the folder.
  expect(await reason(() => writeSidecarInside(work, "a.txt", "x"))).toBe("not_markdown");
  expect(await reason(() => writeSidecarInside(work, "../a.md", "x"))).toBe("invalid_path");
  await expect(writeSidecarInside(work, "nope.md", "x")).rejects.toThrow();
  // A link in the place of the target is never followed, and what it leads to is not written.
  await writeFile(join(outside, "victim"), "keep");
  await symlink(join(outside, "victim"), join(work, "a.md.review.yaml"));
  expect(await reason(() => writeSidecarInside(work, "a.md", "owned"))).toBe("outside");
  expect(await readFile(join(outside, "victim"), "utf8")).toBe("keep");
  // A document that is a link out of the folder.
  await writeFile(join(outside, "b.md"), "# b\n");
  await symlink(join(outside, "b.md"), join(work, "b.md"));
  expect(await reason(() => writeSidecarInside(work, "b.md", "owned"))).toBe("outside");
  expect(await readdir(outside)).not.toContain("b.md.review.yaml");
  // The document itself is never what is written.
  expect(await readFile(join(work, "a.md"), "utf8")).toBe(DOC);
});

test("a write leaves no temporary file behind", async () => {
  await writeFile(join(work, "a.md"), DOC);
  await writeSidecarInside(work, "a.md", "mrsf_version: '1.0'\n");
  await writeSidecarInside(work, "a.md", "mrsf_version: '1.0'\ncomments: []\n");
  expect((await readdir(work)).sort()).toEqual(["a.md", "a.md.review.yaml"]);
  expect(await readFile(join(work, "a.md.review.yaml"), "utf8")).toContain("comments: []");
});
