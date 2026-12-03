import { z } from "zod";
import { cycleMethod } from "./method.ts";

export const DOC_LIMITS = {
  bytes: 1024 * 1024,
  text: 4_000,
  quote: 2_000,
} as const;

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

export const DocIntentSchema = z.enum(["ask", "edit"]);
export type DocIntent = z.infer<typeof DocIntentSchema>;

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
  intent: DocIntentSchema.optional(),
  text: z.string(),
  timestamp: z.string(),
});
export type DocComment = z.infer<typeof DocCommentSchema>;

export const DocThreadSchema = z.object({
  id: z.string(),
  resolved: z.boolean(),
  anchor: DocAnchorSchema.extend({
    lost: z.boolean(),
  }),
  comments: z.array(DocCommentSchema),
});
export type DocThread = z.infer<typeof DocThreadSchema>;

export const DocReadSchema = z.object({
  path: z.string(),
  text: z.string(),
  version: z.string(),
  threads: z.array(DocThreadSchema),
});
export type DocRead = z.infer<typeof DocReadSchema>;

const RelativePath = z.string().max(4096);

export const docRead = cycleMethod(
  "_cycle/doc/read",
  z.object({ sessionId: z.string(), path: RelativePath }),
  DocReadSchema,
);

export const docComment = cycleMethod(
  "_cycle/doc/comment",
  z.object({
    sessionId: z.string(),
    path: RelativePath,
    version: z.string(),
    anchor: DocAnchorSchema,
    intent: DocIntentSchema,
    text: z.string().min(1).max(DOC_LIMITS.text),
  }),
  z.object({ commentId: z.string() }),
);

export const DocOutcomeSchema = z.enum(["answered", "edited", "failed", "cancelled"]);
export type DocOutcome = z.infer<typeof DocOutcomeSchema>;

export const DOC_CHANGED = "_cycle/doc/changed";
export const DocChangedSchema = z.object({
  sessionId: z.string(),
  path: z.string(),
  version: z.string(),
  comment: z.object({ commentId: z.string(), outcome: DocOutcomeSchema }).optional(),
});
export type DocChanged = z.infer<typeof DocChangedSchema>;

export const DocJobSchema = z.object({
  path: z.string(),
  commentId: z.string(),
  intent: DocIntentSchema,
});
export type DocJob = z.infer<typeof DocJobSchema>;
