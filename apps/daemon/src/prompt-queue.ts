import { CycleErrorCode, QUEUE_LIMIT, type QueueEntry } from "@cycle/protocol";
import { queueFull, RpcError } from "./errors.ts";

export class PromptQueue {
  #entries: QueueEntry[] = [];

  get length(): number {
    return this.#entries.length;
  }

  get holdsUpdate(): boolean {
    return this.#entries.some((entry) => entry.hold === "update");
  }

  snapshot(): QueueEntry[] {
    return [...this.#entries];
  }

  restore(entries: QueueEntry[]): void {
    this.#entries = [...entries];
  }

  async enqueue(sessionId: string, entry: QueueEntry, persist: () => Promise<void>): Promise<void> {
    if (this.length >= QUEUE_LIMIT) throw queueFull(sessionId, QUEUE_LIMIT);
    this.#entries.push(entry);
    try {
      await persist();
    } catch (error) {
      const index = this.#entries.indexOf(entry);
      if (index < 0) return;
      this.#entries.splice(index, 1);
      throw error;
    }
  }

  async dequeue(
    sessionId: string,
    queueId: string,
    persist: () => Promise<void>,
  ): Promise<QueueEntry> {
    const index = this.#entries.findIndex((entry) => entry.queueId === queueId);
    const entry = index < 0 ? undefined : this.#entries.splice(index, 1)[0];
    if (!entry)
      throw new RpcError(CycleErrorCode.NotQueued, "That prompt is not waiting", {
        sessionId,
        queueId,
      });
    try {
      await persist();
      return entry;
    } catch (error) {
      this.#entries.splice(index, 0, entry);
      throw error;
    }
  }

  takeNext(): QueueEntry | undefined {
    return this.#entries.shift();
  }

  retry(entry: QueueEntry): void {
    if (!entry.doc) this.#entries.unshift(entry);
  }

  takeAll(): QueueEntry[] {
    const entries = this.#entries;
    this.#entries = [];
    return entries;
  }

  resumeUpdate(returnInterrupted: () => void): number {
    const held = this.#entries.filter((entry) => entry.hold === "update");
    if (held.length) {
      this.#entries = this.#entries.filter((entry) => entry.hold !== "update");
      returnInterrupted();
      this.#entries.unshift(...held);
    }
    return held.length;
  }
}
