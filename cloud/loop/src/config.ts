// What the Loop's RPC answers about its Projects: name, key, repository and the tracker key (docs/protocol.md §17).
// `cloud/gateway` builds it from the Projects it stores (CYC-610).

import { LoopForgeSchema } from "@cycle/protocol/loop";
import { z } from "zod";

export const ConfigSchema = z.object({
  projects: z
    .array(
      z.object({
        name: z.string().min(1),
        projectKey: z.string().min(1),
        repo: z.object({ url: z.string().min(1), forge: LoopForgeSchema }),
        token: z.string().min(1),
      }),
    )
    .refine(
      (projects) => new Set(projects.map((p) => p.projectKey)).size === projects.length,
      "projectKey must be unique",
    ),
});
export type Config = z.infer<typeof ConfigSchema>;
