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

const SIDECAR_BYTES = 4 * 1024 * 1024;
const CONFLICT = /^(<{7}|={7}|>{7})( |$)/m;

export type Author = { name: string; kind: "human" | "agent" };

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
const versionOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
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

  #serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.#queue.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = next.catch(() => undefined);
    this.#queue.set(key, tail);
    void tail.then(() => {
      if (this.#queue.get(key) === tail) this.#queue.delete(key);
    });
    return next;
  }

  async #load(cwd: string, path: string) {
    const { root, sidecar } = await confineDoc(cwd, path);
    const sidecarPath = relative(root, sidecar).split(sep).join("/");
    const { text, bytes } = await readTextInside(cwd, path, DOC_LIMITS.bytes, "too_large");
    let yaml: string | undefined;
    try {
      yaml = (await readTextInside(cwd, sidecarPath, SIDECAR_BYTES, "too_large")).text;
    } catch (error) {
      if (!(error instanceof RpcError && error.code === RESOURCE_NOT_FOUND)) throw error;
    }
    return {
      text,
      version: versionOf(bytes),
      doc: yaml === undefined ? emptyDoc(path) : parse(path, yaml),
      sidecar,
    };
  }

  read(cwd: string, path: string): Promise<DocRead> {
    return confineDoc(cwd, path).then(({ sidecar }) =>
      this.#serial(sidecar, async () => {
        const { text, version, doc } = await this.#load(cwd, path);
        reanchor(doc, text);
        return { path, text, version, threads: threadsOf(doc) };
      }),
    );
  }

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

  async text(cwd: string, path: string): Promise<{ text: string; version: string }> {
    const { text, bytes } = await readTextInside(cwd, path, DOC_LIMITS.bytes, "too_large");
    return { text, version: versionOf(bytes) };
  }

  versionOrUndefined(cwd: string, path: string): Promise<string | undefined> {
    return this.text(cwd, path).then(
      (r) => r.version,
      () => undefined,
    );
  }

  async thread(cwd: string, path: string, threadId: string): Promise<DocThread | undefined> {
    return (await this.read(cwd, path)).threads.find((t) => t.id === threadId);
  }
}

export const humanAuthor = async (cwd: string): Promise<Author> => ({
  name: (await getGitUserName(cwd)) ?? userInfo().username,
  kind: "human",
});
