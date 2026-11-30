import { z } from "zod";
import { cycleMethod } from "./method.ts";

/**
 * Comments on a Markdown document in the session's `cwd` (docs/protocol.md §8 "文档批注"). They live in a file beside
 * the document (`<name>.md.review.yaml`, MRSF); the daemon writes it, so a client that closes does not lose an answer.
 */
export const DOC_LIMITS = {
  /** Bytes of a document given whole. */
  bytes: 1024 * 1024,
  /** Characters of one comment. */
  text: 4_000,
  /** Characters of the selected text a client sends. */
  quote: 2_000,
} as const;

/** The `data.reason` of an `-32602` the doc methods refuse with. `outside` and `invalid_path` are `_cycle/fs/*`'s too. */
export const DocErrorReasonSchema = z.enum([
  "outside",
  "invalid_path",
  "not_markdown",
  "too_large",
  "stale",
  "conflict_markers",
  "no_session",
]);
export type DocErrorReason = z.infer<typeof DocErrorReasonSchema>;

/** What a person asks of a stretch of text: to be told something, or to have it changed. */
export const DocIntentSchema = z.enum(["ask", "edit"]);
export type DocIntent = z.infer<typeof DocIntentSchema>;

/**
 * Where a comment points in the document's source. Lines count from 1, columns from 0 and the end column is not
 * included (MRSF's). `quote` is the text as the person saw it drawn, which is not always the source's text.
 */
export const DocAnchorSchema = z.object({
  startLine: z.number().int().min(1),
  startColumn: z.number().int().min(0),
  endLine: z.number().int().min(1),
  endColumn: z.number().int().min(0),
  quote: z.string().max(DOC_LIMITS.quote),
});
export type DocAnchor = z.infer<typeof DocAnchorSchema>;

export const DocCommentSchema = z.object({
  id: z.string(),
  author: z.string(),
  authorKind: z.enum(["human", "agent"]),
  /** Said by the one who started the thread; a reply has none of its own. */
  intent: DocIntentSchema.optional(),
  text: z.string(),
  /** ISO time. */
  timestamp: z.string(),
});
export type DocComment = z.infer<typeof DocCommentSchema>;

/** A first comment and what was said after it. */
export const DocThreadSchema = z.object({
  id: z.string(),
  resolved: z.boolean(),
  anchor: DocAnchorSchema.extend({
    /** The text the comment was about is not found in the document any more; the thread is kept. */
    lost: z.boolean(),
  }),
  comments: z.array(DocCommentSchema),
});
export type DocThread = z.infer<typeof DocThreadSchema>;

/** The document as it is, and the threads on it. `version` is the SHA-256 of its bytes, in hex. */
export const DocReadSchema = z.object({
  path: z.string(),
  text: z.string(),
  version: z.string(),
  threads: z.array(DocThreadSchema),
});
export type DocRead = z.infer<typeof DocReadSchema>;

/** A path inside the session's `cwd`, relative to it, `/`-separated; the same rule as `_cycle/fs/read`. */
const RelativePath = z.string().max(4096);

export const docRead = cycleMethod(
  "_cycle/doc/read",
  z.object({ sessionId: z.string(), path: RelativePath }),
  DocReadSchema,
);

/**
 * Starts a thread on the document and gives it to the session's agent. The answer comes when the comment is on record,
 * not when the agent has answered: that is told by `_cycle/doc/changed`.
 */
export const docComment = cycleMethod(
  "_cycle/doc/comment",
  z.object({
    sessionId: z.string(),
    path: RelativePath,
    /** The `version` of the document the person was looking at. */
    version: z.string(),
    anchor: DocAnchorSchema,
    intent: DocIntentSchema,
    text: z.string().min(1).max(DOC_LIMITS.text),
  }),
  z.object({ commentId: z.string() }),
);

/** How the agent's turn on a comment ended: it answered, it changed the document (and the thread is resolved), or not. */
export const DocOutcomeSchema = z.enum(["answered", "edited", "failed", "cancelled"]);
export type DocOutcome = z.infer<typeof DocOutcomeSchema>;

/** Sent to every client when a document's comments, or the document, changed because of a turn. */
export const DOC_CHANGED = "_cycle/doc/changed";
export const DocChangedSchema = z.object({
  sessionId: z.string(),
  path: z.string(),
  version: z.string(),
  /** The comment whose turn has ended, if that is why. */
  comment: z.object({ commentId: z.string(), outcome: DocOutcomeSchema }).optional(),
});
export type DocChanged = z.infer<typeof DocChangedSchema>;

/**
 * What a prompt carries so that the daemon writes the agent's answer where the comment is: the document, the
 * comment, and what was asked. Held in the queue with the prompt it belongs to (docs/protocol.md §8).
 */
export const DocJobSchema = z.object({
  path: z.string(),
  commentId: z.string(),
  intent: DocIntentSchema,
});
export type DocJob = z.infer<typeof DocJobSchema>;
