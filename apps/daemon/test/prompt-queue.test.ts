import { expect, test } from "bun:test";
import { QUEUE_LIMIT, type QueueEntry } from "@cycle/protocol";
import { PromptQueue } from "../src/prompt-queue.ts";

const saved = async () => {};
const diskError = async () => {
  throw new Error("disk full");
};
const entry = (id: number): QueueEntry => ({ queueId: String(id), prompt: [] });

test("update recovery preserves FIFO on each side of every possible held/waiting partition", () => {
  for (let length = 0; length <= QUEUE_LIMIT; length++) {
    for (let mask = 0; mask < 2 ** length; mask++) {
      const entries = Array.from({ length }, (_, i) => ({
        ...entry(i),
        ...(mask & (1 << i) ? { hold: "update" as const } : {}),
      }));
      const queue = new PromptQueue();
      queue.restore(entries);
      let interrupted: QueueEntry[] = [];
      const count = queue.resumeUpdate((returned) => {
        interrupted = returned;
        expect(queue.snapshot()).toEqual(entries.filter((e) => e.hold));
      });
      const held = entries.filter((e) => e.hold);
      expect(count).toBe(held.length);
      expect(queue.snapshot()).toEqual(count ? held : entries);
      expect(interrupted).toEqual(count ? entries.filter((e) => !e.hold) : []);
    }
  }
});

test("a failed queue write restores the FIFO at every position and supported length", async () => {
  for (let length = 0; length <= QUEUE_LIMIT; length++) {
    const entries = Array.from({ length }, (_, i) => entry(i));
    const queue = new PromptQueue();
    for (const value of entries) await queue.enqueue("s", value, saved);
    await expect(queue.enqueue("s", entry(length), diskError)).rejects.toThrow();
    expect(queue.snapshot()).toEqual(entries);
    for (const value of entries) {
      await expect(queue.dequeue("s", value.queueId, diskError)).rejects.toThrow("disk full");
      expect(queue.snapshot()).toEqual(entries);
    }
  }
});
