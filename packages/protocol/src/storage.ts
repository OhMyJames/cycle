import { z } from "zod";
import { cycleMethod } from "./method.ts";

export const StorageItemSchema = z.object({
  id: z.string().min(1).max(64),
  kind: z.enum(["cache", "history"]),
  bytes: z.number().int().nonnegative(),
});
export type StorageItem = z.infer<typeof StorageItemSchema>;

export const StorageAgentSchema = z.object({
  agent: z.string().min(1).max(64),
  name: z.string().max(128),
  managed: z.boolean(),
  items: z.array(StorageItemSchema).max(32),
});
export type StorageAgent = z.infer<typeof StorageAgentSchema>;

export const storageRead = cycleMethod(
  "_cycle/storage/read",
  z.object({}),
  z.object({ agents: z.array(StorageAgentSchema).max(32) }),
);

export const StorageCleanProblemSchema = z.enum(["busy", "unmanaged", "unknown_agent", "failed"]);
export type StorageCleanProblem = z.infer<typeof StorageCleanProblemSchema>;

export const storageClean = cycleMethod(
  "_cycle/storage/clean",
  z.object({ agent: z.string().min(1).max(64) }),
  z.union([
    z.object({ cleaned: z.literal(true), freedBytes: z.number().int().nonnegative() }),
    z.object({
      cleaned: z.literal(false),
      problem: StorageCleanProblemSchema,
      message: z.string().max(500),
    }),
  ]),
);
