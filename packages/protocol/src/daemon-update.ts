import { z } from "zod";
import { cycleMethod } from "./method.ts";

export const DaemonUpdateStateSchema = z.object({
  version: z.string(),
  updates: z.enum(["on", "off"]),
  pending: z
    .object({
      version: z.string(),
      state: z.enum(["waiting", "draining"]).optional(),
      since: z.string().optional(),
      forceAt: z.string().optional(),
    })
    .optional(),
});
export type DaemonUpdateState = z.infer<typeof DaemonUpdateStateSchema>;

export const daemonUpdateRead = cycleMethod(
  "_cycle/daemon/update/read",
  z.object({}),
  DaemonUpdateStateSchema,
);
