import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";

export type LedgerEntry = { run: string | undefined; unknown: boolean };

export type Listed = { task_id?: unknown; run_id?: string };

export class TaskLedger<E extends LedgerEntry> {
  readonly #entries = new Map<string, E>();
  readonly #listed: (entry: E) => boolean;

  constructor(listed: (entry: E) => boolean = () => true) {
    this.#listed = listed;
  }

  get(id: string): E | undefined {
    return this.#entries.get(id);
  }

  has(id: string): boolean {
    return this.#entries.has(id);
  }

  set(id: string, entry: E): void {
    this.#entries.set(id, entry);
  }

  delete(id: string): void {
    this.#entries.delete(id);
  }

  some(match: (entry: E) => boolean = () => true): boolean {
    for (const entry of this.#entries.values()) if (!entry.unknown && match(entry)) return true;
    return false;
  }

  stale(id: string, run: string | undefined): boolean {
    const known = this.#entries.get(id)?.run;
    return !!known && !!run && run < known;
  }

  ofRun(id: string, run: string | undefined): E | undefined {
    const known = this.#entries.get(id);
    if (known === undefined) return undefined;
    if (known.run && run && known.run !== run) return undefined;
    return known;
  }

  reconcile<T extends Listed & { task_id: string }>(
    tasks: readonly Listed[],
    accepts: (task: Listed) => task is T,
    announce: (task: T) => SessionUpdate | undefined,
    lost: (id: string) => SessionUpdate,
  ): SessionUpdate[] {
    const updates: SessionUpdate[] = [];
    const live = new Set<string>();
    for (const task of tasks) {
      if (!accepts(task)) continue;
      live.add(task.task_id);
      if (this.stale(task.task_id, task.run_id)) continue;
      const known = this.#entries.get(task.task_id);
      if (
        known !== undefined &&
        this.#listed(known) &&
        !known.unknown &&
        (!task.run_id || known.run === task.run_id)
      )
        continue;
      const update = announce(task);
      if (update !== undefined) updates.push(update);
    }
    for (const [id, known] of this.#entries) {
      if (!this.#listed(known) || known.unknown || live.has(id)) continue;
      known.unknown = true;
      updates.push(lost(id));
    }
    return updates;
  }

  endAll(): string[] {
    const ended = [...this.#entries.entries()]
      .filter(([, entry]) => !entry.unknown)
      .map(([id]) => id);
    this.#entries.clear();
    return ended;
  }
}
