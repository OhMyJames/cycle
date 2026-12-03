import { META, SessionPageSchema } from "@cycle/protocol";
import {
  type CycleDb,
  IndexUnreadableError,
  resolveDb,
  type SessionEntry,
  SessionEntrySchema,
} from "./db.ts";
import { INVALID_PARAMS, RpcError } from "./errors.ts";

export { IndexUnreadableError, type SessionEntry, SessionEntrySchema };

export type SessionPosition = readonly [createdAt: string, sessionId: string];

export const comparePosition = (
  [time, id]: SessionPosition,
  [otherTime, otherId]: SessionPosition,
): number =>
  time > otherTime ? -1 : time < otherTime ? 1 : id < otherId ? -1 : id > otherId ? 1 : 0;

const sameField = (a: unknown, b: unknown): boolean =>
  Object.is(a, b) ||
  (typeof a === "object" &&
    a !== null &&
    typeof b === "object" &&
    b !== null &&
    JSON.stringify(a) === JSON.stringify(b));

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
      this.#createdOrder = {
        of: sessions,
        order: [...sessions.entries()]
          .map(([id, e]): [string, string] => [e.createdAt, id])
          .sort(comparePosition),
      };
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
    if ((Object.keys(patch) as (keyof SessionEntry)[]).every((k) => sameField(entry[k], patch[k])))
      return;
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

const decodeCursor = (cursor: string): SessionPosition => {
  try {
    const bytes = Buffer.from(cursor, "base64url");
    const key = JSON.parse(bytes.toString("utf8"));
    if (
      bytes.toString("base64url") === cursor &&
      Array.isArray(key) &&
      key.length === 2 &&
      typeof key[0] === "string" &&
      typeof key[1] === "string"
    )
      return [key[0], key[1]];
  } catch {}
  throw new RpcError(INVALID_PARAMS, "Invalid session list cursor");
};

export const sessionPage = (
  index: SessionIndex,
  params: { cwd?: string | null; cursor?: string | null; _meta?: Record<string, unknown> | null },
  allow?: (entry: SessionEntry) => boolean,
): { entries: [string, SessionEntry][]; nextCursor?: string } => {
  const raw = params._meta?.[META.page];
  if (raw === undefined && params.cursor == null) {
    return {
      entries: index
        .list()
        .filter(
          ([, e]) =>
            (params.cwd == null || e.cwd === params.cwd) && (allow === undefined || allow(e)),
        ),
    };
  }
  const options = SessionPageSchema.safeParse(raw);
  if (!options.success) throw new RpcError(INVALID_PARAMS, "Invalid session list page options");
  const { limit, agent, createdFrom, createdBefore } = options.data;
  const from = createdFrom && new Date(createdFrom).toISOString();
  const before = createdBefore && new Date(createdBefore).toISOString();
  const after = params.cursor == null ? undefined : decodeCursor(params.cursor);
  const order = index.createdOrder();
  let start = 0;
  if (after !== undefined) {
    for (let end = order.length; start < end; ) {
      const mid = (start + end) >> 1;
      const key = order[mid];
      if (key && comparePosition(key, after) <= 0) start = mid + 1;
      else end = mid;
    }
  }
  const entries: [string, SessionEntry][] = [];
  let last: SessionPosition | undefined;
  for (let i = start; i < order.length; i++) {
    const key = order[i];
    if (!key) continue;
    const [createdAt, id] = key;
    if (from && createdAt < from) break;
    if (before && createdAt >= before) continue;
    const e = index.get(id);
    if (
      !e ||
      (allow !== undefined && !allow(e)) ||
      (agent !== undefined && e.agent !== agent) ||
      (params.cwd != null && e.cwd !== params.cwd)
    )
      continue;
    if (entries.length === limit && last) {
      return { entries, nextCursor: Buffer.from(JSON.stringify(last)).toString("base64url") };
    }
    entries.push([id, e]);
    last = key;
  }
  return { entries };
};
