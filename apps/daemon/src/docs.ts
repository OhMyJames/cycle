import { userInfo } from "node:os";
import { basename } from "node:path";
import type { DocAnchor, DocComment, DocIntent, DocRead, DocThread } from "@cycle/protocol";
import {
  addComment,
  applyReanchorResults,
  type Comment,
  getGitUserName,
  getThreads,
  type MrsfDocument,
  newCommentId,
  parseSidecarContent,
  populateSelectedText,
  reanchorDocumentText,
  resolveComment,
  toYaml,
  unresolveComment,
} from "@mrsf/cli";
import {
  type DocAdapter,
  type DocTextResult,
  fsDocAdapter,
  isDocVersionConflict,
} from "./documents/doc-adapter.ts";
import { INVALID_PARAMS, RpcError } from "./errors.ts";

const CONFLICT = /^(<{7}|={7}|>{7})( |$)/m;
const DEFAULT_MAX_CONFLICT_RETRIES = 8;

export type Author = { name: string; kind: "human" | "agent" };

export type AddThreadInput = {
  version: string | number;
  anchor: DocAnchor;
  intent: DocIntent;
  text: string;
  author: Author;
};

export type ReplyInput = {
  text: string;
  author: Author;
  resolve?: boolean;
  reopen?: boolean;
  intent?: DocIntent;
};

export type DocsOptions = {
  maxConflictRetries?: number;
};

const sanitizeSegment = (raw: string, fallback: string): string => {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "");
  return cleaned.length > 0 && cleaned !== "." && cleaned !== ".." ? cleaned : fallback;
};

export const materializedDocRelPath = (documentId: string, docPath: string): string => {
  const safeId = sanitizeSegment(documentId, "doc");
  const safeBase = sanitizeSegment(basename(docPath), `${safeId}.md`);
  return `.cycle/docs/${safeId}/${safeBase}`;
};

export const docPrompt = (input: {
  path: string;
  anchor: DocAnchor;
  intent: DocIntent;
  text: string;
}): string => {
  const { path, anchor, intent, text } = input;
  const lines = anchor.quote.split("\n");
  const quoted = [
    ...lines.slice(0, 12).map((l) => `> ${l}`),
    ...(lines.length > 12 ? ["> …"] : []),
  ].join("\n");
  const where =
    anchor.startLine === anchor.endLine
      ? `line ${anchor.startLine}`
      : `lines ${anchor.startLine}–${anchor.endLine}`;
  const rest =
    intent === "ask"
      ? [
          "This is a question about that text:",
          "",
          text,
          "",
          "Answer it. Do not change any file: this is a question, not a request to edit.",
        ]
      : [
          "This is a request to change that text:",
          "",
          text,
          "",
          `Make the change in \`${path}\` and nowhere else, as small as it can be, leaving the rest of the document as it is. Then say in a sentence or two what you changed.`,
        ];
  return [
    `A comment on \`${path}\`, ${where}. The text it is about:\n\n${quoted}\n`,
    ...rest,
    "",
    "Your last message of this turn is saved as the reply to the comment, so write it as the reply itself, in the language the comment is written in, with no account of the steps you took.",
  ].join("\n");
};

const refused = (path: string, reason: string, message: string) =>
  new RpcError(INVALID_PARAMS, message, { path, reason });

const emptyDoc = (path: string): MrsfDocument => ({
  mrsf_version: "1.0",
  document: basename(path),
  comments: [],
});

const parse = (path: string, yaml: string): MrsfDocument => {
  if (CONFLICT.test(yaml))
    throw refused(path, "conflict_markers", "The comments file has merge conflicts");
  try {
    return parseSidecarContent(yaml, `${basename(path)}.review.yaml`);
  } catch {
    throw refused(path, "conflict_markers", "The comments file cannot be read");
  }
};

const commentOf = (c: Comment): DocComment => ({
  id: c.id,
  author: c.author,
  authorKind: c.x_author_kind === "agent" ? "agent" : "human",
  ...(c.x_intent === "ask" || c.x_intent === "edit" ? { intent: c.x_intent } : {}),
  text: c.text,
  timestamp: c.timestamp,
});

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
        lost: root.x_reanchor_status === "orphaned",
      },
      comments: members.map(commentOf),
    });
  }
  return threads;
};

const reanchor = (doc: MrsfDocument, text: string): void => {
  if (doc.comments.length === 0) return;
  applyReanchorResults(
    doc,
    reanchorDocumentText(doc, text, { proximityWindow: Number.MAX_SAFE_INTEGER }),
    { updateText: true },
  );
};

export class Docs {
  readonly #queue = new Map<string, Promise<unknown>>();
  readonly #maxConflictRetries: number;

  constructor(options: DocsOptions = {}) {
    this.#maxConflictRetries = Math.max(
      0,
      options.maxConflictRetries ?? DEFAULT_MAX_CONFLICT_RETRIES,
    );
  }

  #serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.#queue.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = next.catch(() => undefined);
    this.#queue.set(key, tail);
    void tail.then(() => {
      if (this.#queue.get(key) === tail) this.#queue.delete(key);
    });
    return next;
  }

  async #withConflictRetry<T>(
    adapter: DocAdapter,
    mutate: (loaded: Awaited<ReturnType<DocAdapter["load"]>>, doc: MrsfDocument) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const loaded = await adapter.load();
      const doc =
        loaded.sidecarYaml === undefined
          ? emptyDoc(loaded.path)
          : parse(loaded.path, loaded.sidecarYaml);
      const result = await mutate(loaded, doc);
      try {
        await adapter.writeSidecar(toYaml(doc), loaded.sidecarVersion);
        return result;
      } catch (error) {
        if (!isDocVersionConflict(error)) throw error;
        if (attempt >= this.#maxConflictRetries) {
          throw refused(
            loaded.path,
            "version_conflict",
            "Could not save comments after repeated version conflicts",
          );
        }
      }
    }
  }

  async readAdapter(adapter: DocAdapter): Promise<DocRead> {
    const key = await adapter.queueKey();
    return this.#serial(key, async () => {
      const loaded = await adapter.load();
      const doc =
        loaded.sidecarYaml === undefined
          ? emptyDoc(loaded.path)
          : parse(loaded.path, loaded.sidecarYaml);
      reanchor(doc, loaded.text);
      return {
        path: loaded.path,
        text: loaded.text,
        version: loaded.version,
        threads: threadsOf(doc),
        ...(loaded.documentId !== undefined ? { documentId: loaded.documentId } : {}),
        ...(loaded.documentVersion !== undefined
          ? { documentVersion: loaded.documentVersion }
          : {}),
        ...(loaded.latestVersion !== undefined ? { latestVersion: loaded.latestVersion } : {}),
      };
    });
  }

  read(cwd: string, path: string): Promise<DocRead> {
    return this.readAdapter(fsDocAdapter(cwd, path));
  }

  async addThreadAdapter(
    adapter: DocAdapter,
    input: AddThreadInput,
  ): Promise<{ commentId: string }> {
    const commentId = newCommentId();
    const timestamp = new Date().toISOString();
    const key = await adapter.queueKey();
    return this.#serial(key, () =>
      this.#withConflictRetry(adapter, async (loaded, doc) => {
        if (String(input.version) !== loaded.version)
          throw refused(loaded.path, "stale", "The document has changed since it was read");
        const lines = loaded.text.split("\n");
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
          throw refused(loaded.path, "stale", "The text is not where the comment says");
        if (!doc.comments.some((c) => c.id === commentId)) {
          const added = await addComment(doc, {
            id: commentId,
            timestamp,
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
              ...(loaded.documentVersion !== undefined
                ? { x_doc_version: loaded.documentVersion }
                : {}),
            },
          });
          populateSelectedText(added, lines);
        }
        return { commentId };
      }),
    );
  }

  addThread(cwd: string, path: string, input: AddThreadInput): Promise<{ commentId: string }> {
    return this.addThreadAdapter(fsDocAdapter(cwd, path), input);
  }

  async replyAdapter(
    adapter: DocAdapter,
    threadId: string,
    input: ReplyInput,
  ): Promise<{ commentId: string; version: string }> {
    const commentId = newCommentId();
    const timestamp = new Date().toISOString();
    const key = await adapter.queueKey();
    return this.#serial(key, () =>
      this.#withConflictRetry(adapter, async (loaded, doc) => {
        if (!doc.comments.some((c) => c.id === threadId && c.reply_to === undefined))
          throw refused(loaded.path, "stale", "That thread is not there");
        if (!doc.comments.some((c) => c.id === commentId)) {
          await addComment(doc, {
            id: commentId,
            timestamp,
            text: input.text,
            author: input.author.name,
            reply_to: threadId,
            ...(input.intent ? { type: input.intent === "ask" ? "question" : "suggestion" } : {}),
            extensions: {
              x_author_kind: input.author.kind,
              ...(input.intent ? { x_intent: input.intent } : {}),
              ...(loaded.documentVersion !== undefined
                ? { x_doc_version: loaded.documentVersion }
                : {}),
            },
          });
        }
        if (input.resolve) {
          resolveComment(doc, threadId);
        } else if (input.reopen || input.author.kind === "human") {
          unresolveComment(doc, threadId);
        }
        reanchor(doc, loaded.text);
        return { commentId, version: loaded.version };
      }),
    );
  }

  reply(
    cwd: string,
    path: string,
    threadId: string,
    input: ReplyInput,
  ): Promise<{ commentId: string; version: string }> {
    return this.replyAdapter(fsDocAdapter(cwd, path), threadId, input);
  }

  textAdapter(adapter: DocAdapter): Promise<DocTextResult> {
    return adapter.readText();
  }

  async text(cwd: string, path: string): Promise<{ text: string; version: string }> {
    const { text, version } = await this.textAdapter(fsDocAdapter(cwd, path));
    return { text, version };
  }

  versionOrUndefinedAdapter(adapter: DocAdapter): Promise<string | undefined> {
    return this.textAdapter(adapter).then(
      (r) => r.version,
      () => undefined,
    );
  }

  versionOrUndefined(cwd: string, path: string): Promise<string | undefined> {
    return this.versionOrUndefinedAdapter(fsDocAdapter(cwd, path));
  }

  async threadAdapter(adapter: DocAdapter, threadId: string): Promise<DocThread | undefined> {
    return (await this.readAdapter(adapter)).threads.find((t) => t.id === threadId);
  }

  thread(cwd: string, path: string, threadId: string): Promise<DocThread | undefined> {
    return this.threadAdapter(fsDocAdapter(cwd, path), threadId);
  }
}

export const humanAuthor = async (cwd: string): Promise<Author> => ({
  name: (await getGitUserName(cwd)) ?? userInfo().username,
  kind: "human",
});
