// Comments on a Markdown document of a session's folder (docs/protocol.md §8 "文档批注"). They are kept in a file beside
// the document, in the MRSF format (`@mrsf/cli`). Nothing outside this file knows MRSF: it takes and gives the protocol's
// types, so the format can be read and written by something else later. The library is used for what it does on text
// (parse, anchor again, write out); every read and write of a file goes through `fs.ts`, which keeps it in the folder.
import { createHash } from "node:crypto";
import { userInfo } from "node:os";
import { basename, relative, sep } from "node:path";
import {
  DOC_LIMITS,
  type DocAnchor,
  type DocComment,
  type DocIntent,
  type DocRead,
  type DocThread,
} from "@cycle/protocol";
import {
  addComment,
  applyReanchorResults,
  type Comment,
  getGitUserName,
  getThreads,
  type MrsfDocument,
  parseSidecarContent,
  populateSelectedText,
  reanchorDocumentText,
  resolveComment,
  toYaml,
} from "@mrsf/cli";
import { INVALID_PARAMS, RESOURCE_NOT_FOUND, RpcError } from "./errors.ts";
import { confineDoc, readTextInside, writeSidecarInside } from "./fs.ts";

/** Bytes of a file of comments read; it grows with every comment, so it is allowed more than a document. */
const SIDECAR_BYTES = 4 * 1024 * 1024;
/** A merge that left its marks in the file: it is not written over. */
const CONFLICT = /^(<{7}|={7}|>{7})( |$)/m;

const refused = (path: string, reason: string, message: string) =>
  new RpcError(INVALID_PARAMS, message, { path, reason });

const versionOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export type Author = { name: string; kind: "human" | "agent" };

type Loaded = {
  text: string;
  version: string;
  /** The file of comments as it is on disk, or a new one. */
  doc: MrsfDocument;
  /** The sidecar exists and holds comments written by someone. */
  existed: boolean;
};

const emptyDoc = (path: string): MrsfDocument => ({
  mrsf_version: "1.0",
  document: basename(path),
  comments: [],
});

/** Parses a file of comments, or says why it cannot be: the daemon writes nothing over what it cannot read. */
const parse = (path: string, yaml: string): MrsfDocument => {
  if (CONFLICT.test(yaml))
    throw refused(path, "conflict_markers", "The comments file has merge conflicts");
  try {
    return parseSidecarContent(yaml, `${basename(path)}.review.yaml`);
  } catch {
    throw refused(path, "conflict_markers", "The comments file cannot be read");
  }
};

const lost = (c: Comment): boolean => c.x_reanchor_status === "orphaned";

/** The threads of a file of comments, as the protocol gives them. */
const threadsOf = (doc: MrsfDocument): DocThread[] => {
  const byId = new Map(doc.comments.map((c) => [c.id, c]));
  const threads: DocThread[] = [];
  for (const [rootId, members] of getThreads(doc.comments)) {
    const root = byId.get(rootId);
    if (root === undefined) continue;
    threads.push({
      id: root.id,
      resolved: root.resolved,
      anchor: {
        startLine: root.line ?? 1,
        startColumn: root.start_column ?? 0,
        endLine: root.end_line ?? root.line ?? 1,
        endColumn: root.end_column ?? 0,
        quote: typeof root.x_quote === "string" ? root.x_quote : (root.selected_text ?? ""),
        lost: lost(root),
      },
      comments: members.map(commentOf),
    });
  }
  return threads;
};

const commentOf = (c: Comment): DocComment => {
  const intent = c.x_intent;
  return {
    id: c.id,
    author: c.author,
    authorKind: c.x_author_kind === "agent" ? "agent" : "human",
    ...(intent === "ask" || intent === "edit" ? { intent } : {}),
    text: c.text,
    timestamp: c.timestamp,
  };
};

/** Anchors the comments of `doc` to `text` again, in place: what moved is followed, what is not found is kept as it was, marked. */
const reanchor = (doc: MrsfDocument, text: string): void => {
  if (doc.comments.length === 0) return;
  // MRSF keeps a match farther than five lines in place and flags it. A document of ours is one file, and what a person
  // picks is a stretch of it that is rarely twice there: a match anywhere is the text, nearest first when it is twice.
  const results = reanchorDocumentText(doc, text, { proximityWindow: Number.MAX_SAFE_INTEGER });
  applyReanchorResults(doc, results, { updateText: true });
};

export class Docs {
  /** The end of the last thing queued for each file of comments: one writer at a time. */
  readonly #queue = new Map<string, Promise<unknown>>();

  /** `fn` after what was queued for `key`; a failure of one is not another's. */
  #serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const last = this.#queue.get(key) ?? Promise.resolve();
    const next = last.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.#queue.set(key, tail);
    void tail.then(() => {
      if (this.#queue.get(key) === tail) this.#queue.delete(key);
    });
    return next;
  }

  async #load(cwd: string, path: string): Promise<Loaded & { sidecar: string }> {
    const { root, sidecar } = await confineDoc(cwd, path);
    // Beside the document's real file, where it is written: a document opened through a link has its comments there.
    const sidecarPath = relative(root, sidecar).split(sep).join("/");
    const { text, bytes } = await readTextInside(cwd, path, DOC_LIMITS.bytes, "too_large");
    let yaml: string | undefined;
    try {
      yaml = (await readTextInside(cwd, sidecarPath, SIDECAR_BYTES, "too_large")).text;
    } catch (error) {
      // No file of comments yet: the document has none. Anything else is why it cannot be read.
      if (!(error instanceof RpcError && error.code === RESOURCE_NOT_FOUND)) throw error;
    }
    const doc = yaml === undefined ? emptyDoc(path) : parse(path, yaml);
    return { text, version: versionOf(bytes), doc, existed: yaml !== undefined, sidecar };
  }

  /** The document and its threads, anchored to the document as it is now (nothing is written). */
  read(cwd: string, path: string): Promise<DocRead> {
    return confineDoc(cwd, path).then(({ sidecar }) =>
      this.#serial(sidecar, async () => {
        const { text, version, doc } = await this.#load(cwd, path);
        reanchor(doc, text);
        return { path, text, version, threads: threadsOf(doc) };
      }),
    );
  }

  /** A person's comment on `anchor`, as a new thread; `version` is the document they were looking at. */
  addThread(
    cwd: string,
    path: string,
    input: { version: string; anchor: DocAnchor; intent: DocIntent; text: string; author: Author },
  ): Promise<{ commentId: string }> {
    return confineDoc(cwd, path).then(({ sidecar }) =>
      this.#serial(sidecar, async () => {
        const { text, version, doc } = await this.#load(cwd, path);
        if (input.version !== version)
          throw refused(path, "stale", "The document has changed since it was read");
        const lines = text.split("\n");
        const { anchor } = input;
        const first = lines[anchor.startLine - 1];
        const last = lines[anchor.endLine - 1];
        if (
          first === undefined ||
          last === undefined ||
          anchor.endLine < anchor.startLine ||
          anchor.startColumn > first.length ||
          anchor.endColumn > last.length ||
          (anchor.endLine === anchor.startLine && anchor.endColumn < anchor.startColumn)
        )
          throw refused(path, "stale", "The text is not where the comment says");
        const added = await addComment(doc, {
          text: input.text,
          author: input.author.name,
          line: anchor.startLine,
          end_line: anchor.endLine,
          start_column: anchor.startColumn,
          end_column: anchor.endColumn,
          type: input.intent === "ask" ? "question" : "suggestion",
          extensions: {
            x_intent: input.intent,
            x_author_kind: input.author.kind,
            x_quote: anchor.quote,
          },
        });
        populateSelectedText(added, lines);
        await writeSidecarInside(cwd, path, toYaml(doc));
        return { commentId: added.id };
      }),
    );
  }

  /**
   * What the agent said to a thread. `resolve` marks the thread resolved, and the comments are anchored to the document
   * as it is now (the agent may have changed it). Returns the version of the document.
   */
  reply(
    cwd: string,
    path: string,
    threadId: string,
    input: { text: string; author: Author; resolve: boolean },
  ): Promise<{ version: string }> {
    return confineDoc(cwd, path).then(({ sidecar }) =>
      this.#serial(sidecar, async () => {
        const { text, version, doc } = await this.#load(cwd, path);
        if (!doc.comments.some((c) => c.id === threadId && c.reply_to === undefined))
          throw refused(path, "stale", "That thread is not there");
        await addComment(doc, {
          text: input.text,
          author: input.author.name,
          reply_to: threadId,
          extensions: { x_author_kind: input.author.kind },
        });
        if (input.resolve) resolveComment(doc, threadId);
        reanchor(doc, text);
        await writeSidecarInside(cwd, path, toYaml(doc));
        return { version };
      }),
    );
  }

  /** The text and version of a document: what a prompt about it quotes. */
  async text(cwd: string, path: string): Promise<{ text: string; version: string }> {
    const { text, bytes } = await readTextInside(cwd, path, DOC_LIMITS.bytes, "too_large");
    return { text, version: versionOf(bytes) };
  }

  /** The version of a document, or nothing when it cannot be read. */
  versionOrUndefined(cwd: string, path: string): Promise<string | undefined> {
    return this.text(cwd, path).then(
      (r) => r.version,
      () => undefined,
    );
  }

  /** The thread's comments in order, as a prompt gives them to the agent. */
  async thread(cwd: string, path: string, threadId: string): Promise<DocThread | undefined> {
    return (await this.read(cwd, path)).threads.find((t) => t.id === threadId);
  }
}

/** Who a person's comment is from: the name Git has for the folder, or the one they are signed in to the machine with. */
export const humanAuthor = async (cwd: string): Promise<Author> => ({
  name: (await getGitUserName(cwd)) ?? userInfo().username,
  kind: "human",
});
