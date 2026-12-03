import { z } from "zod";
import { DocJobSchema } from "./doc.ts";
import { cycleMethod } from "./method.ts";

export const QUEUE_LIMIT = 8;

export const QUEUE_UPDATE = "_cycle/queue_update";

export const QueueEntrySchema = z.object({
  queueId: z.string(),
  prompt: z.array(z.unknown()),
  hold: z.literal("update").optional(),
  doc: DocJobSchema.optional(),
});
export type QueueEntry = z.infer<typeof QueueEntrySchema>;

export const QueueReasonSchema = z.enum(["cancelled", "error", "closed", "interrupted"]);
export type QueueReason = z.infer<typeof QueueReasonSchema>;

export const QueueUpdateSchema = z.object({
  sessionUpdate: z.literal(QUEUE_UPDATE),
  entries: z.array(QueueEntrySchema),
  dispatching: QueueEntrySchema.optional(),
  returnId: z.string().optional(),
  returned: z.array(QueueEntrySchema).optional(),
  reason: QueueReasonSchema.optional(),
  hold: z.literal("update").optional(),
});
export type QueueUpdate = z.infer<typeof QueueUpdateSchema>;

export const promptDequeue = cycleMethod(
  "_cycle/prompt/dequeue",
  z.object({ sessionId: z.string(), queueId: z.string() }),
  z.object({ prompt: z.array(z.unknown()) }),
);

export const promptAckReturn = cycleMethod(
  "_cycle/prompt/ack_return",
  z.object({ sessionId: z.string(), returnId: z.string() }),
  z.object({ acknowledged: z.boolean() }),
);
