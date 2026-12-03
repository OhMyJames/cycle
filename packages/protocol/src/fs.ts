import { z } from "zod";
import { cycleMethod } from "./method.ts";

export const FS_LIMITS = {
  examined: 20_000,
  entries: 5_000,
  textChunk: 1024 * 1024,
  sniff: 8 * 1024,
  image: 10 * 1024 * 1024,
} as const;

const RelativePath = z.string().max(4096);

export const FsEntrySchema = z.object({
  name: z.string(),
  kind: z.enum(["file", "folder", "other"]),
  link: z.boolean().optional(),
  size: z.number().int().nonnegative().optional(),
  ignored: z.boolean().optional(),
});
export type FsEntry = z.infer<typeof FsEntrySchema>;

export const FsListSchema = z.object({
  root: z.string(),
  path: z.string(),
  entries: z.array(FsEntrySchema),
  truncated: z.boolean(),
});
export type FsList = z.infer<typeof FsListSchema>;

export const fsList = cycleMethod(
  "_cycle/fs/list",
  z.object({ sessionId: z.string(), path: RelativePath }),
  FsListSchema,
);

const FileHead = { path: z.string(), size: z.number().int().nonnegative(), mtimeMs: z.number() };

export const FsReadSchema = z.discriminatedUnion("kind", [
  z.object({
    ...FileHead,
    kind: z.literal("text"),
    text: z.string(),
    offset: z.number().int().nonnegative(),
    next: z.number().int().nonnegative().nullable(),
  }),
  z.object({
    ...FileHead,
    kind: z.literal("image"),
    mimeType: z.string(),
    data: z.string().optional(),
    tooLarge: z.boolean().optional(),
  }),
  z.object({ ...FileHead, kind: z.literal("binary") }),
]);
export type FsRead = z.infer<typeof FsReadSchema>;

export const FsReadScopeSchema = z.enum(["cwd", "artifact"]);
export type FsReadScope = z.infer<typeof FsReadScopeSchema>;

export const fsRead = cycleMethod(
  "_cycle/fs/read",
  z.object({
    sessionId: z.string(),
    path: RelativePath,
    offset: z.number().int().nonnegative().optional(),
    scope: FsReadScopeSchema.optional(),
  }),
  FsReadSchema,
);
