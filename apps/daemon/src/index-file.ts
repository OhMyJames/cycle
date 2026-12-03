import {
  type CycleDb,
  IndexUnreadableError,
  resolveDb,
  type SessionEntry,
  SessionEntrySchema,
} from "./db.ts";

export { IndexUnreadableError, type SessionEntry, SessionEntrySchema };

export type SessionPosition = readonly [createdAt: string, sessionId: string];

export const comparePosition = (
  [time, id]: SessionPosition,
  [otherTime, otherId]: SessionPosition,
): number =>
  time > otherTime ? -1 : time < otherTime ? 1 : id < otherId ? -1 : id > otherId ? 1 : 0;

const sameField = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
};

export class SessionIndex {
  readonly #db: CycleDb;
  #sessions = new Map<string, SessionEntry>();
  #createdOrder: { of: ReadonlyMap<string, SessionEntry>; order: [string, string][] } | undefined;

  constructor(db: CycleDb) {
    this.#db = db;
    for (const row of db.sessionRows()) {
      this.#sessions.set(row.id, SessionEntrySchema.parse(JSON.parse(row.entryJson)));
    }
  }

  static async load(dbOrPath: CycleDb | string): Promise<SessionIndex> {
    return new SessionIndex(resolveDb(dbOrPath).db);
  }

  get db(): CycleDb {
    return this.#db;
  }

  get(sessionId: string): SessionEntry | undefined {
    return this.#sessions.get(sessionId);
  }

  list(): [string, SessionEntry][] {
    return [...this.#sessions.entries()];
  }

  createdOrder(): ReadonlyArray<readonly [string, string]> {
    const sessions = this.#sessions;
    if (this.#createdOrder?.of !== sessions) {
      const order = [...sessions.entries()]
        .map(([id, e]): [string, string] => [e.createdAt, id])
        .sort(comparePosition);
      this.#createdOrder = { of: sessions, order };
    }
    return this.#createdOrder.order;
  }

  async put(sessionId: string, entry: SessionEntry): Promise<void> {
    const parsed = SessionEntrySchema.parse(entry);
    this.#db.putSession(sessionId, parsed.createdAt, JSON.stringify(parsed));
    const next = new Map(this.#sessions);
    next.set(sessionId, parsed);
    this.#sessions = next;
  }

  async update(
    sessionId: string,
    change: Partial<SessionEntry> | ((entry: SessionEntry) => Partial<SessionEntry>),
  ): Promise<void> {
    const entry = this.#sessions.get(sessionId);
    if (entry === undefined) throw new Error(`No session ${sessionId} in the index`);
    const patch = typeof change === "function" ? change(entry) : change;
    const keys = Object.keys(patch) as (keyof SessionEntry)[];
    if (keys.every((key) => sameField(entry[key], patch[key]))) return;
    const nextEntry = SessionEntrySchema.parse({ ...entry, ...patch });
    this.#db.putSession(sessionId, nextEntry.createdAt, JSON.stringify(nextEntry));
    const next = new Map(this.#sessions);
    next.set(sessionId, nextEntry);
    if (this.#createdOrder?.of === this.#sessions && nextEntry.createdAt === entry.createdAt) {
      this.#createdOrder = { of: next, order: this.#createdOrder.order };
    }
    this.#sessions = next;
  }

  async flush(): Promise<void> {}

  async delete(sessionId: string): Promise<void> {
    if (!this.#sessions.has(sessionId)) return;
    this.#db.deleteSession(sessionId);
    const next = new Map(this.#sessions);
    next.delete(sessionId);
    if (this.#createdOrder?.of === this.#sessions) {
      this.#createdOrder = {
        of: next,
        order: this.#createdOrder.order.filter(([, id]) => id !== sessionId),
      };
    }
    this.#sessions = next;
  }
}
