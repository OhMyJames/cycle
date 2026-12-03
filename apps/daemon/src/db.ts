import { Database, type Statement } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  GatewaySetParamsSchema,
  PROVIDER_APIS,
  ProviderModelSchema,
  SessionOriginSchema,
  SessionUsageSchema,
  WorktreeSummarySchema,
} from "@cycle/protocol";
import { z } from "zod";
import { commandsKey, isCommandsData } from "./commands-update.ts";
import {
  CatalogEntrySchema,
  ConnectorFileUnreadableError,
  CredentialsSchema,
} from "./connectors/store.ts";
import {
  dbPath,
  defaultsPath,
  gatewayPath,
  indexPath,
  optionsCachePath,
  providersPath,
  sessionsDir,
  trustPath,
} from "./data-dir.ts";
import { logUnavailable } from "./errors.ts";
import { compactChunks } from "./log/compact.ts";
import type { LogRecord, LogStore, NewRecord, ReadRange, SessionLog } from "./log/types.ts";
import { isUserMessage } from "./turns.ts";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export const SessionEntrySchema = z.object({
  agent: z.string(),
  agentSessionId: z.string(),
  cwd: z.string(),
  title: z.string().optional(),
  titleFromAgent: z.boolean().optional(),
  additionalDirectories: z.array(z.string()).optional(),
  mcpServers: z.array(z.unknown()).optional(),
  systemPrompt: z.unknown().optional(),
  environment: z.unknown().optional(),
  plugins: z.array(z.string()).optional(),
  origin: SessionOriginSchema.optional(),
  worktree: WorktreeSummarySchema.optional(),
  usage: SessionUsageSchema.optional(),
  archived: z.boolean().optional(),
  queued: z.boolean().optional(),
  readSeq: z.number().int().nonnegative().optional(),
  attentionSeq: z.number().int().nonnegative().optional(),
  hadTurn: z.boolean().optional(),
  prompted: z.boolean().optional(),
  turnOpen: z.boolean().optional(),
  lastSeq: z.number().int().nonnegative().optional(),
  updatedAt: z.string().optional(),
  logStamp: z.string().optional(),
  config: z.record(z.string(), z.string()).optional(),
  createdAt: z.string(),
});
export type SessionEntry = z.infer<typeof SessionEntrySchema>;

export class IndexUnreadableError extends Error {
  constructor(path: string, detail: string) {
    super(
      `The session index at ${path} cannot be read (${detail}). Fix or move it; it is not replaced.`,
    );
    this.name = "IndexUnreadableError";
  }
}

export class DefaultsUnreadableError extends Error {
  constructor(path: string, detail: string) {
    super(
      `The agent defaults at ${path} cannot be read (${detail}). Fix or move it; it is not replaced.`,
    );
    this.name = "DefaultsUnreadableError";
  }
}

export class TrustUnreadableError extends Error {
  constructor(path: string, detail: string) {
    super(
      `The folder trust at ${path} cannot be read (${detail}). Fix or move it; it is not replaced.`,
    );
    this.name = "TrustUnreadableError";
  }
}

export class ProvidersUnreadableError extends Error {
  constructor(path: string, detail: string) {
    super(
      `The model providers at ${path} cannot be read (${detail}). Fix or move it; it is not replaced.`,
    );
    this.name = "ProvidersUnreadableError";
  }
}

const LegacyIndexSchema = z.object({
  version: z.literal(1),
  sessions: z.record(z.string(), SessionEntrySchema),
});

const LegacyDefaultsSchema = z.object({
  version: z.literal(1),
  agents: z.record(z.string(), z.record(z.string(), z.string())),
});

const LegacyOptionsCacheSchema = z.object({
  version: z.literal(1),
  agents: z.record(
    z.string(),
    z.record(
      z.string(),
      z.array(
        z.object({
          const: z.string(),
          title: z.string(),
          description: z.string().optional(),
          efforts: z.array(z.string()).optional(),
        }),
      ),
    ),
  ),
});

const LegacyTrustSchema = z.object({
  version: z.literal(1),
  folders: z.record(z.string(), z.boolean()),
});

const LegacyProvidersSchema = z.object({
  version: z.literal(1),
  providers: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      kind: z.string(),
      api: z.enum(PROVIDER_APIS).nullable(),
      baseUrl: z.string().nullable(),
      apiKey: z.string().nullable(),
      models: z.array(ProviderModelSchema),
    }),
  ),
});

const isRecord = (value: unknown): value is LogRecord =>
  typeof value === "object" &&
  value !== null &&
  Number.isInteger((value as LogRecord).seq) &&
  typeof (value as LogRecord).ts === "string" &&
  typeof (value as LogRecord).kind === "string" &&
  ((value as LogRecord).merged === undefined ||
    ((value as LogRecord).kind === "update" &&
      Number.isInteger((value as LogRecord).merged) &&
      ((value as LogRecord).merged as number) >= 2));

export const parseLegacyLog = (sessionId: string, text: string): LogRecord[] => {
  const end = text.lastIndexOf("\n") + 1;
  const records: LogRecord[] = [];
  if (end <= 0) return records;
  const lines = text.slice(0, end - 1).split("\n");
  let last = 0;
  for (const [index, line] of lines.entries()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw logUnavailable(sessionId, `line ${index + 1} is not JSON`);
    }
    if (!isRecord(parsed)) throw logUnavailable(sessionId, `line ${index + 1} is not a record`);
    if (parsed.seq !== last + (parsed.merged ?? 1)) {
      throw logUnavailable(sessionId, `line ${index + 1} has seq ${parsed.seq}`);
    }
    last = parsed.seq;
    records.push(parsed);
  }
  return records;
};

const isChunkRecord = (record: LogRecord): boolean => {
  if (record.kind !== "update" || record.merged !== undefined) return false;
  const data = record.data as { sessionUpdate?: unknown } | null;
  return (
    typeof data === "object" &&
    data !== null &&
    (data.sessionUpdate === "agent_message_chunk" || data.sessionUpdate === "agent_thought_chunk")
  );
};

const settledSeqOf = (records: readonly LogRecord[], baseSeq: number): number => {
  let i = records.length - 1;
  while (i >= 0 && isChunkRecord(records[i] as LogRecord)) i--;
  return i >= 0 ? (records[i] as LogRecord).seq : baseSeq;
};

const readStrictLegacy = <S extends z.ZodType>(
  path: string,
  schema: S,
  makeError: (detail: string) => Error,
): z.infer<S> | undefined => {
  if (!existsSync(path)) return undefined;
  try {
    return schema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    throw makeError(error instanceof Error ? error.message : String(error));
  }
};

const secureSqliteFiles = (file: string): void => {
  for (const candidate of [file, `${file}-wal`, `${file}-shm`]) {
    if (existsSync(candidate)) chmodSync(candidate, 0o600);
  }
};

const validateAndReadLegacy = (dataDir: string) => {
  const idxFile = indexPath(dataDir);
  const defFile = defaultsPath(dataDir);
  const optFile = optionsCachePath(dataDir);
  const trFile = trustPath(dataDir);
  const provFile = providersPath(dataDir);
  const catFile = join(dataDir, "connectors", "catalog.json");
  const credFile = join(dataDir, "connectors", "credentials.json");
  const gwFile = gatewayPath(dataDir);

  const hasAny =
    existsSync(idxFile) ||
    existsSync(defFile) ||
    existsSync(optFile) ||
    existsSync(trFile) ||
    existsSync(provFile) ||
    existsSync(catFile) ||
    existsSync(credFile) ||
    existsSync(gwFile);
  if (!hasAny) return undefined;

  const index = readStrictLegacy(
    idxFile,
    LegacyIndexSchema,
    (d) => new IndexUnreadableError(idxFile, d),
  );
  const defaults = readStrictLegacy(
    defFile,
    LegacyDefaultsSchema,
    (d) => new DefaultsUnreadableError(defFile, d),
  );
  const trust = readStrictLegacy(
    trFile,
    LegacyTrustSchema,
    (d) => new TrustUnreadableError(trFile, d),
  );
  const providers = readStrictLegacy(
    provFile,
    LegacyProvidersSchema,
    (d) => new ProvidersUnreadableError(provFile, d),
  );
  const catalog = readStrictLegacy(
    catFile,
    z.object({ version: z.literal(1), items: z.record(z.string(), CatalogEntrySchema) }),
    (d) => new ConnectorFileUnreadableError(catFile, d),
  );
  const credentials = readStrictLegacy(
    credFile,
    z.object({ version: z.literal(1), items: z.record(z.string(), CredentialsSchema) }),
    (d) => new ConnectorFileUnreadableError(credFile, d),
  );

  let optionsCache: z.infer<typeof LegacyOptionsCacheSchema> | undefined;
  if (existsSync(optFile)) {
    try {
      optionsCache = LegacyOptionsCacheSchema.parse(JSON.parse(readFileSync(optFile, "utf8")));
    } catch {}
  }

  let gateway: Record<string, unknown> | undefined;
  if (existsSync(gwFile)) {
    try {
      const raw = JSON.parse(readFileSync(gwFile, "utf8")) as Record<string, unknown>;
      const parsed = GatewaySetParamsSchema.safeParse(raw);
      if (parsed.success && raw.version === 1 && typeof raw.updatedAt === "string") {
        gateway = {
          version: 1,
          ...parsed.data,
          ...(parsed.data.email === undefined ? {} : { email: parsed.data.email }),
          updatedAt: raw.updatedAt,
        };
      }
    } catch {}
  }

  return {
    index,
    defaults,
    optionsCache,
    trust,
    providers,
    catalog,
    credentials,
    gateway,
    files: { idxFile, defFile, optFile, trFile, provFile, catFile, credFile, gwFile },
  };
};

export type LogMetaRow = {
  lastSeq: number;
  updatedAt: string | undefined;
  lastCommands: string | undefined;
  compactedSeq: number;
  historyFailed: boolean;
};

export class CycleDb {
  readonly sqlite: Database;
  readonly dataDir: string | undefined;
  #closed = false;

  readonly #kvGetStmt: Statement;
  readonly #kvListStmt: Statement;
  readonly #kvSetStmt: Statement;
  readonly #kvDelStmt: Statement;
  readonly #sessionListStmt: Statement;
  readonly #sessionPutStmt: Statement;
  readonly #sessionDelStmt: Statement;
  readonly #logGetStmt: Statement;
  readonly #logEnsureStmt: Statement;
  readonly #logUpdateStmt: Statement;
  readonly #logCompactSeqStmt: Statement;
  readonly #logFailStmt: Statement;
  readonly #logDelStmt: Statement;
  readonly #recInsertStmt: Statement;
  readonly #recRangeStmt: Statement;
  readonly #recAfterStmt: Statement;
  readonly #recDelAfterStmt: Statement;
  readonly #recDelAllStmt: Statement;

  private constructor(sqlite: Database, dataDir: string | undefined) {
    this.sqlite = sqlite;
    this.dataDir = dataDir;
    this.#kvGetStmt = sqlite.query(
      "SELECT value_json, revision FROM kv_state WHERE namespace = ? AND key = ?",
    );
    this.#kvListStmt = sqlite.query(
      "SELECT key, value_json, revision FROM kv_state WHERE namespace = ? ORDER BY key ASC",
    );
    this.#kvSetStmt = sqlite.query(
      "INSERT INTO kv_state (namespace, key, value_json, revision) VALUES (?, ?, ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET value_json = excluded.value_json, revision = excluded.revision",
    );
    this.#kvDelStmt = sqlite.query("DELETE FROM kv_state WHERE namespace = ? AND key = ?");

    this.#sessionListStmt = sqlite.query("SELECT id, entry_json FROM sessions");
    this.#sessionPutStmt = sqlite.query(
      "INSERT INTO sessions (id, created_at, entry_json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at, entry_json = excluded.entry_json",
    );
    this.#sessionDelStmt = sqlite.query("DELETE FROM sessions WHERE id = ?");

    this.#logGetStmt = sqlite.query(
      "SELECT last_seq, updated_at, last_commands, compacted_seq, history_failed FROM session_logs WHERE session_id = ?",
    );
    this.#logEnsureStmt = sqlite.query(
      "INSERT OR IGNORE INTO session_logs (session_id) VALUES (?)",
    );
    this.#logUpdateStmt = sqlite.query(
      "UPDATE session_logs SET last_seq = ?, updated_at = ?, last_commands = ? WHERE session_id = ?",
    );
    this.#logCompactSeqStmt = sqlite.query(
      "UPDATE session_logs SET compacted_seq = ? WHERE session_id = ?",
    );
    this.#logFailStmt = sqlite.query(
      "INSERT INTO session_logs (session_id, history_failed) VALUES (?, 1) ON CONFLICT(session_id) DO UPDATE SET history_failed = 1",
    );
    this.#logDelStmt = sqlite.query("DELETE FROM session_logs WHERE session_id = ?");

    this.#recInsertStmt = sqlite.query(
      "INSERT INTO session_records (session_id, seq, ts, kind, merged, data_json) VALUES (?, ?, ?, ?, ?, ?)",
    );
    this.#recRangeStmt = sqlite.query(
      "SELECT seq, ts, kind, merged, data_json FROM session_records WHERE session_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC",
    );
    this.#recAfterStmt = sqlite.query(
      "SELECT seq, ts, kind, merged, data_json FROM session_records WHERE session_id = ? AND seq > ? ORDER BY seq ASC",
    );
    this.#recDelAfterStmt = sqlite.query(
      "DELETE FROM session_records WHERE session_id = ? AND seq > ?",
    );
    this.#recDelAllStmt = sqlite.query("DELETE FROM session_records WHERE session_id = ?");
  }

  static open(dataDirOrMemory = ":memory:"): CycleDb {
    if (dataDirOrMemory === ":memory:") {
      const sqlite = new Database(":memory:");
      CycleDb.#initSchema(sqlite);
      return new CycleDb(sqlite, undefined);
    }
    const legacy = validateAndReadLegacy(dataDirOrMemory);
    mkdirSync(dataDirOrMemory, { recursive: true, mode: 0o700 });
    const file = dbPath(dataDirOrMemory);
    const sqlite = new Database(file, { create: true });
    try {
      sqlite.exec(
        "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;",
      );
      secureSqliteFiles(file);
      CycleDb.#initSchema(sqlite);
      const db = new CycleDb(sqlite, dataDirOrMemory);
      if (legacy !== undefined) db.#applyLegacyMigration(dataDirOrMemory, legacy);
      secureSqliteFiles(file);
      return db;
    } catch (error) {
      sqlite.close();
      throw error;
    }
  }

  static #initSchema(sqlite: Database): void {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        entry_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions(created_at DESC, id ASC);

      CREATE TABLE IF NOT EXISTS session_logs (
        session_id TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT,
        last_commands TEXT,
        compacted_seq INTEGER NOT NULL DEFAULT 0,
        history_failed INTEGER NOT NULL DEFAULT 0
      ) STRICT;

      CREATE TABLE IF NOT EXISTS session_records (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts TEXT NOT NULL,
        kind TEXT NOT NULL,
        merged INTEGER,
        data_json TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS kv_state (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (namespace, key)
      ) STRICT;
    `);
  }

  #applyLegacyMigration(
    dataDir: string,
    legacy: NonNullable<ReturnType<typeof validateAndReadLegacy>>,
  ): void {
    const migratedLogs: string[] = [];
    const sessDir = sessionsDir(dataDir);

    this.transaction(() => {
      if (legacy.index !== undefined) {
        for (const [id, rawEntry] of Object.entries(legacy.index.sessions)) {
          const logFile = SAFE_ID.test(id) ? join(sessDir, `${id}.jsonl`) : undefined;
          if (logFile === undefined || !existsSync(logFile)) {
            const { logStamp: _s, lastSeq: _l, ...clean } = rawEntry;
            this.putSession(id, clean.createdAt, JSON.stringify(clean));
            this.markHistoryFailed(id);
            continue;
          }
          let rawRecords: LogRecord[];
          try {
            rawRecords = parseLegacyLog(id, readFileSync(logFile, "utf8"));
          } catch {
            const { logStamp: _s, lastSeq: _l, ...clean } = rawEntry;
            this.putSession(id, clean.createdAt, JSON.stringify(clean));
            this.markHistoryFailed(id);
            continue;
          }
          const updatedAt =
            rawRecords.findLast((r) => r.kind !== "meta")?.ts ?? rawEntry.updatedAt ?? undefined;
          const compacted = compactChunks(rawRecords);
          const lastSeq = compacted.at(-1)?.seq ?? 0;
          const cmd = compacted.findLast((r) => r.kind === "update" && isCommandsData(r.data));
          const lastCommands = cmd !== undefined ? commandsKey(cmd.data) : null;
          const compactedSeq = settledSeqOf(compacted, 0);
          const { logStamp: _stamp, ...rest } = rawEntry;
          const migratedEntry: SessionEntry = {
            ...rest,
            ...(rest.prompted === undefined ? { prompted: rawRecords.some(isUserMessage) } : {}),
            lastSeq,
            ...(updatedAt !== undefined ? { updatedAt } : {}),
          };
          this.putSession(id, migratedEntry.createdAt, JSON.stringify(migratedEntry));
          this.#logEnsureStmt.run(id);
          this.#logUpdateStmt.run(lastSeq, updatedAt ?? null, lastCommands, id);
          this.#logCompactSeqStmt.run(compactedSeq, id);
          for (const rec of compacted) {
            this.#recInsertStmt.run(
              id,
              rec.seq,
              rec.ts,
              rec.kind,
              rec.merged ?? null,
              JSON.stringify(rec.data),
            );
          }
          migratedLogs.push(logFile);
        }
      }

      if (legacy.defaults !== undefined) {
        for (const [agent, config] of Object.entries(legacy.defaults.agents)) {
          if (Object.keys(config).length > 0) {
            this.kvSet("agent_defaults", agent, JSON.stringify(config));
          }
        }
      }

      if (legacy.optionsCache !== undefined) {
        for (const [agent, map] of Object.entries(legacy.optionsCache.agents)) {
          this.kvSet("agent_options", agent, JSON.stringify(map));
        }
      }

      if (legacy.trust !== undefined) {
        for (const [folder, trusted] of Object.entries(legacy.trust.folders)) {
          this.kvSet("folder_trust", folder, JSON.stringify(trusted));
        }
      }

      if (legacy.providers !== undefined) {
        this.kvSet("providers", "list", JSON.stringify(legacy.providers.providers));
      }

      if (legacy.catalog !== undefined) {
        for (const [id, item] of Object.entries(legacy.catalog.items)) {
          this.kvSet("connector_catalog", id, JSON.stringify(item));
        }
      }

      if (legacy.credentials !== undefined) {
        for (const [id, item] of Object.entries(legacy.credentials.items)) {
          this.kvSet("connector_vault", id, JSON.stringify(item));
        }
      }

      if (legacy.gateway !== undefined) {
        this.kvSet("gateway", "credential", JSON.stringify(legacy.gateway));
      }
    });

    const { idxFile, defFile, optFile, trFile, provFile, catFile, credFile, gwFile } = legacy.files;
    for (const file of [
      ...(legacy.index !== undefined ? [idxFile, ...migratedLogs] : []),
      ...(legacy.defaults !== undefined ? [defFile] : []),
      ...(existsSync(optFile) ? [optFile] : []),
      ...(legacy.trust !== undefined ? [trFile] : []),
      ...(legacy.providers !== undefined ? [provFile] : []),
      ...(legacy.catalog !== undefined ? [catFile] : []),
      ...(legacy.credentials !== undefined ? [credFile] : []),
      ...(legacy.gateway !== undefined ? [gwFile] : []),
    ]) {
      try {
        unlinkSync(file);
      } catch {}
    }
    for (const folder of [sessDir, join(dataDir, "connectors")]) {
      try {
        if (existsSync(folder) && readdirSync(folder).length === 0) rmdirSync(folder);
      } catch {}
    }
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  transaction<T>(fn: () => T): T {
    return this.sqlite.transaction(fn)();
  }

  kvGet(namespace: string, key: string): { valueJson: string; revision: number } | undefined {
    const row = this.#kvGetStmt.get(namespace, key) as {
      value_json: string;
      revision: number;
    } | null;
    return row === null ? undefined : { valueJson: row.value_json, revision: row.revision };
  }

  kvList(namespace: string): { key: string; valueJson: string; revision: number }[] {
    const rows = this.#kvListStmt.all(namespace) as {
      key: string;
      value_json: string;
      revision: number;
    }[];
    return rows.map((r) => ({ key: r.key, valueJson: r.value_json, revision: r.revision }));
  }

  kvSet(namespace: string, key: string, valueJson: string, revision = 1): void {
    this.#kvSetStmt.run(namespace, key, valueJson, revision);
  }

  kvDelete(namespace: string, key: string): void {
    this.#kvDelStmt.run(namespace, key);
  }

  sessionRows(): { id: string; entryJson: string }[] {
    const rows = this.#sessionListStmt.all() as { id: string; entry_json: string }[];
    return rows.map((r) => ({ id: r.id, entryJson: r.entry_json }));
  }

  putSession(id: string, createdAt: string, entryJson: string): void {
    this.#sessionPutStmt.run(id, createdAt, entryJson);
  }

  deleteSession(id: string): void {
    this.#sessionDelStmt.run(id);
  }

  logMeta(sessionId: string): LogMetaRow | undefined {
    const row = this.#logGetStmt.get(sessionId) as {
      last_seq: number;
      updated_at: string | null;
      last_commands: string | null;
      compacted_seq: number;
      history_failed: number;
    } | null;
    if (row === null) return undefined;
    return {
      lastSeq: row.last_seq,
      updatedAt: row.updated_at ?? undefined,
      lastCommands: row.last_commands ?? undefined,
      compactedSeq: row.compacted_seq,
      historyFailed: row.history_failed !== 0,
    };
  }

  ensureLog(sessionId: string): void {
    this.#logEnsureStmt.run(sessionId);
  }

  markHistoryFailed(sessionId: string): void {
    this.#logFailStmt.run(sessionId);
  }

  appendRecords(
    sessionId: string,
    records: readonly LogRecord[],
    lastSeq: number,
    updatedAt: string | undefined,
    lastCommands: string | undefined,
  ): void {
    this.transaction(() => {
      for (const rec of records) {
        this.#recInsertStmt.run(
          sessionId,
          rec.seq,
          rec.ts,
          rec.kind,
          rec.merged ?? null,
          JSON.stringify(rec.data),
        );
      }
      this.#logUpdateStmt.run(lastSeq, updatedAt ?? null, lastCommands ?? null, sessionId);
    });
  }

  readRecords(sessionId: string, after: number, upTo: number): LogRecord[] {
    const rows = this.#recRangeStmt.all(sessionId, after, upTo) as {
      seq: number;
      ts: string;
      kind: LogRecord["kind"];
      merged: number | null;
      data_json: string;
    }[];
    return rows.map((r) => ({
      seq: r.seq,
      ts: r.ts,
      kind: r.kind,
      ...(r.merged !== null ? { merged: r.merged } : {}),
      data: JSON.parse(r.data_json),
    }));
  }

  compactTail(sessionId: string, meta: LogMetaRow, minSaving: number): void {
    if (meta.compactedSeq >= meta.lastSeq) return;
    const rows = this.#recAfterStmt.all(sessionId, meta.compactedSeq) as {
      seq: number;
      ts: string;
      kind: LogRecord["kind"];
      merged: number | null;
      data_json: string;
    }[];
    if (rows.length === 0) return;
    const tail: LogRecord[] = rows.map((r) => ({
      seq: r.seq,
      ts: r.ts,
      kind: r.kind,
      ...(r.merged !== null ? { merged: r.merged } : {}),
      data: JSON.parse(r.data_json),
    }));
    const compacted = compactChunks(tail);
    const nextSettled = settledSeqOf(compacted, meta.compactedSeq);
    if (tail.length - compacted.length < minSaving) {
      if (nextSettled > meta.compactedSeq) {
        this.#logCompactSeqStmt.run(nextSettled, sessionId);
      }
      return;
    }
    this.transaction(() => {
      this.#recDelAfterStmt.run(sessionId, meta.compactedSeq);
      for (const rec of compacted) {
        this.#recInsertStmt.run(
          sessionId,
          rec.seq,
          rec.ts,
          rec.kind,
          rec.merged ?? null,
          JSON.stringify(rec.data),
        );
      }
      this.#logCompactSeqStmt.run(nextSettled, sessionId);
    });
  }

  removeLog(sessionId: string): void {
    this.transaction(() => {
      this.#recDelAllStmt.run(sessionId);
      this.#logDelStmt.run(sessionId);
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.sqlite.close();
  }
}

export const resolveDb = (input: CycleDb | string): { db: CycleDb; owned: boolean } => {
  if (input instanceof CycleDb) return { db: input, owned: false };
  const target =
    input === ":memory:"
      ? ":memory:"
      : input.endsWith(".json") || input.endsWith(".db")
        ? dirname(input)
        : input;
  return { db: CycleDb.open(target), owned: true };
};

export class AgentDefaults {
  readonly #db: CycleDb;
  readonly #agents = new Map<string, Record<string, string>>();

  constructor(db: CycleDb) {
    this.#db = db;
    for (const row of db.kvList("agent_defaults")) {
      try {
        this.#agents.set(row.key, JSON.parse(row.valueJson) as Record<string, string>);
      } catch {}
    }
  }

  static async load(dbOrDir: CycleDb | string): Promise<AgentDefaults> {
    return new AgentDefaults(resolveDb(dbOrDir).db);
  }

  get(agent: string): Record<string, string> {
    return { ...(this.#agents.get(agent) ?? {}) };
  }

  async set(agent: string, config: Record<string, string>): Promise<void> {
    if (Object.keys(config).length === 0) {
      this.#db.kvDelete("agent_defaults", agent);
      this.#agents.delete(agent);
    } else {
      const next = { ...config };
      this.#db.kvSet("agent_defaults", agent, JSON.stringify(next));
      this.#agents.set(agent, next);
    }
  }
}

type PendingAppend = {
  record: NewRecord;
  resolve: (stored: LogRecord) => void;
  reject: (error: unknown) => void;
};

class SqliteSessionLog implements SessionLog {
  readonly sessionId: string;
  readonly #db: CycleDb;
  readonly #now: () => Date;
  readonly #listeners = new Set<(record: LogRecord) => void>();
  #pending: PendingAppend[] = [];
  #draining: Promise<void> | undefined;
  #last: number;
  #updated: string | undefined;
  #commands: string | undefined;
  #closed = false;

  constructor(sessionId: string, db: CycleDb, meta: LogMetaRow, now: () => Date) {
    this.sessionId = sessionId;
    this.#db = db;
    this.#last = meta.lastSeq;
    this.#updated = meta.updatedAt;
    this.#commands = meta.lastCommands;
    this.#now = now;
  }

  lastCommands(): string | undefined {
    return this.#commands;
  }

  lastSeq(): number {
    return this.#last;
  }

  updatedAt(): string | undefined {
    return this.#updated;
  }

  append(record: NewRecord): Promise<LogRecord> {
    return new Promise<LogRecord>((resolve, reject) => {
      this.#pending.push({ record, resolve, reject });
      this.#draining ??= Promise.resolve().then(() => this.#drain());
    });
  }

  async #drain(): Promise<void> {
    try {
      while (this.#pending.length > 0) {
        const batch = this.#pending.splice(0);
        if (this.#closed || this.#db.isClosed) {
          const err = logUnavailable(this.sessionId, "the log is closed");
          for (const item of batch) item.reject(err);
          continue;
        }
        const staged: LogRecord[] = [];
        let nextSeq = this.#last;
        let nextUpdated = this.#updated;
        let nextCommands = this.#commands;
        for (const item of batch) {
          nextSeq += 1;
          const stored: LogRecord = {
            seq: nextSeq,
            ts: this.#now().toISOString(),
            kind: item.record.kind,
            data: item.record.data,
          };
          if (stored.kind !== "meta") nextUpdated = stored.ts;
          if (stored.kind === "update" && isCommandsData(stored.data)) {
            nextCommands = commandsKey(stored.data);
          }
          staged.push(stored);
        }
        try {
          this.#db.appendRecords(this.sessionId, staged, nextSeq, nextUpdated, nextCommands);
        } catch (error) {
          const wrapped = logUnavailable(this.sessionId, String(error));
          for (const item of batch) item.reject(wrapped);
          continue;
        }
        this.#last = nextSeq;
        this.#updated = nextUpdated;
        this.#commands = nextCommands;
        for (let i = 0; i < staged.length; i++) {
          const stored = staged[i] as LogRecord;
          for (const listener of [...this.#listeners]) listener(stored);
          (batch[i] as PendingAppend).resolve(stored);
        }
      }
    } finally {
      this.#draining = undefined;
    }
  }

  async read(range: ReadRange = {}): Promise<LogRecord[]> {
    const after = range.after ?? 0;
    const upTo = Math.min(range.upTo ?? this.#last, this.#last);
    if (after >= this.#last || upTo <= after) return [];
    return this.#db.readRecords(this.sessionId, after, upTo);
  }

  subscribe(listener: (record: LogRecord) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async close(): Promise<void> {
    while (this.#draining !== undefined) await this.#draining;
    this.#closed = true;
    this.#listeners.clear();
  }
}

export type SqliteStoreOptions = {
  db: CycleDb;
  now?: () => Date;
  minSaving?: number;
};

export class SqliteLogStore implements LogStore {
  readonly #db: CycleDb;
  readonly #now: () => Date;
  readonly #minSaving: number;
  readonly #open = new Set<string>();

  constructor(options: SqliteStoreOptions) {
    this.#db = options.db;
    this.#now = options.now ?? (() => new Date());
    this.#minSaving = options.minSaving ?? 32;
  }

  #checkId(sessionId: string): void {
    if (!SAFE_ID.test(sessionId)) throw logUnavailable(sessionId, "not a usable session id");
  }

  async exists(sessionId: string): Promise<boolean> {
    this.#checkId(sessionId);
    const meta = this.#db.logMeta(sessionId);
    return meta !== undefined && !meta.historyFailed;
  }

  async open(sessionId: string, mode: "create" | "existing" = "create"): Promise<SessionLog> {
    this.#checkId(sessionId);
    if (this.#open.has(sessionId)) throw logUnavailable(sessionId, "the log is already open");
    this.#open.add(sessionId);
    try {
      let meta = this.#db.logMeta(sessionId);
      if (meta?.historyFailed) {
        throw logUnavailable(sessionId, "the session history is unreadable");
      }
      if (mode === "create") {
        if (meta === undefined) {
          this.#db.ensureLog(sessionId);
          meta = this.#db.logMeta(sessionId);
        }
      } else {
        if (meta === undefined) {
          throw logUnavailable(sessionId, "the history file is missing");
        }
        this.#db.compactTail(sessionId, meta, this.#minSaving);
        meta = this.#db.logMeta(sessionId);
      }
      if (meta === undefined) throw logUnavailable(sessionId, "the log could not be opened");
      const log = new SqliteSessionLog(sessionId, this.#db, meta, this.#now);
      const innerClose = log.close.bind(log);
      log.close = async () => {
        await innerClose();
        this.#open.delete(sessionId);
      };
      return log;
    } catch (error) {
      this.#open.delete(sessionId);
      throw error;
    }
  }

  async remove(sessionId: string): Promise<void> {
    this.#checkId(sessionId);
    if (this.#open.has(sessionId)) throw logUnavailable(sessionId, "the log is open");
    this.#db.removeLog(sessionId);
  }
}
