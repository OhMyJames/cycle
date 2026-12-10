import { Database, type Statement } from "bun:sqlite";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import * as P from "@cycle/protocol";
import { z } from "zod";
import * as CS from "./connectors/store.ts";
import * as dd from "./data-dir.ts";
import { logUnavailable } from "./errors.ts";
import type { LogRecord, LogStore, NewRecord, ReadRange, SessionLog } from "./log/types.ts";
import { errorText, type Logger } from "./logger.ts";
import { isUserMessage } from "./turns.ts";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CHUNKS = new Set(["agent_message_chunk", "agent_thought_chunk"]);

export const isCommandsData = (d: unknown): boolean =>
  typeof d === "object" &&
  d !== null &&
  (d as { sessionUpdate?: unknown }).sessionUpdate === "available_commands_update";
export const commandsKey = (data: unknown): string => JSON.stringify(data);

const sOpt = z.string().optional();
const bOpt = z.boolean().optional();
const seqOpt = z.number().int().nonnegative().optional();
export const SessionEntrySchema = z.object({
  agent: z.string(),
  agentSessionId: z.string(),
  cwd: z.string(),
  title: sOpt,
  titleFromAgent: bOpt,
  additionalDirectories: z.array(z.string()).optional(),
  mcpServers: z.array(z.unknown()).optional(),
  systemPrompt: z.unknown().optional(),
  environment: z.unknown().optional(),
  plugins: z.array(z.string()).optional(),
  origin: P.SessionOriginSchema.optional().catch(undefined),
  worktree: P.WorktreeSummarySchema.optional(),
  usage: P.SessionUsageSchema.optional(),
  archived: bOpt,
  queued: bOpt,
  readSeq: seqOpt,
  attentionSeq: seqOpt,
  hadTurn: bOpt,
  prompted: bOpt,
  turnOpen: bOpt,
  lastSeq: seqOpt,
  updatedAt: sOpt,
  logStamp: sOpt,
  config: z.record(z.string(), z.string()).optional(),
  createdAt: z.string(),
});
export type SessionEntry = z.infer<typeof SessionEntrySchema>;

const unreadableError = (label: string, name: string) =>
  class extends Error {
    constructor(path: string, detail: string) {
      super(
        `The ${label} at ${path} cannot be read (${detail}). Fix or move it; it is not replaced.`,
      );
      this.name = name;
    }
  };

export const IndexUnreadableError = unreadableError("session index", "IndexUnreadableError");
export const DefaultsUnreadableError = unreadableError("agent defaults", "DefaultsUnreadableError");
export const TrustUnreadableError = unreadableError("folder trust", "TrustUnreadableError");
export const ProvidersUnreadableError = unreadableError(
  "model providers",
  "ProvidersUnreadableError",
);
export type IndexUnreadableError = InstanceType<typeof IndexUnreadableError>;
export type DefaultsUnreadableError = InstanceType<typeof DefaultsUnreadableError>;
export type TrustUnreadableError = InstanceType<typeof TrustUnreadableError>;
export type ProvidersUnreadableError = InstanceType<typeof ProvidersUnreadableError>;

const OptChoice = z.object({
  const: z.string(),
  title: z.string(),
  description: sOpt,
  efforts: z.array(z.string()).optional(),
});
const LegacyProv = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  api: z.enum(P.PROVIDER_APIS).nullable(),
  baseUrl: z.string().nullable(),
  apiKey: z.string().nullable(),
  models: z.array(P.ProviderModelSchema),
});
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
  agents: z.record(z.string(), z.record(z.string(), z.array(OptChoice))),
});
const LegacyTrustSchema = z.object({
  version: z.literal(1),
  folders: z.record(z.string(), z.boolean()),
});
const LegacyProvidersSchema = z.object({ version: z.literal(1), providers: z.array(LegacyProv) });

type Chunk = { update: Record<string, unknown>; text: string; rest: string };

const chunkOf = (rec: LogRecord): Chunk | undefined => {
  if (rec.kind !== "update" || rec.merged !== undefined) return undefined;
  const u = rec.data as Record<string, unknown> | null;
  if (
    typeof u !== "object" ||
    u === null ||
    typeof u.sessionUpdate !== "string" ||
    !CHUNKS.has(u.sessionUpdate)
  )
    return undefined;
  const c = u.content as Record<string, unknown> | null | undefined;
  if (typeof c !== "object" || c === null || c.type !== "text" || typeof c.text !== "string")
    return undefined;
  for (const k in c) if (k !== "type" && k !== "text") return undefined;
  let extra = false;
  for (const k in u)
    if (k !== "sessionUpdate" && k !== "content" && k !== "messageId") extra = true;
  if (!extra && (u.messageId === undefined || typeof u.messageId === "string"))
    return {
      update: u,
      text: c.text,
      rest: u.messageId === undefined ? u.sessionUpdate : `${u.sessionUpdate}\0${u.messageId}`,
    };
  const { content: _c, ...others } = u;
  return { update: u, text: c.text, rest: JSON.stringify(others) };
};

export const compactChunks = (records: readonly LogRecord[]): LogRecord[] => {
  const out: LogRecord[] = [];
  for (let i = 0; i < records.length; ) {
    const first = records[i] as LogRecord;
    const head = chunkOf(first);
    let end = i + 1;
    if (head) {
      while (end < records.length) {
        const next = chunkOf(records[end] as LogRecord);
        if (!next || next.rest !== head.rest) break;
        end++;
      }
    }
    if (!head || end - i < 4 || end === records.length) out.push(...records.slice(i, end));
    else {
      const mid = records.slice(i + 1, end - 1);
      const data = {
        ...head.update,
        content: { type: "text", text: mid.map((r) => (chunkOf(r) as Chunk).text).join("") },
      };
      out.push(
        first,
        {
          seq: (mid[mid.length - 1] as LogRecord).seq,
          ts: (mid[0] as LogRecord).ts,
          kind: "update",
          merged: mid.length,
          data,
        },
        records[end - 1] as LogRecord,
      );
    }
    i = end;
  }
  return out;
};

const isRecord = (v: unknown): v is LogRecord => {
  const r = v as LogRecord | null;
  return (
    typeof r === "object" &&
    r !== null &&
    Number.isInteger(r.seq) &&
    typeof r.ts === "string" &&
    typeof r.kind === "string" &&
    (r.merged === undefined || (r.kind === "update" && Number.isInteger(r.merged) && r.merged >= 2))
  );
};

export const parseLegacyLog = (sessionId: string, text: string): LogRecord[] => {
  const end = text.lastIndexOf("\n") + 1;
  if (end <= 0) return [];
  const records: LogRecord[] = [];
  let last = 0;
  for (const [idx, line] of text
    .slice(0, end - 1)
    .split("\n")
    .entries()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw logUnavailable(sessionId, `line ${idx + 1} is not JSON`);
    }
    if (!isRecord(parsed)) throw logUnavailable(sessionId, `line ${idx + 1} is not a record`);
    if (parsed.seq !== last + (parsed.merged ?? 1))
      throw logUnavailable(sessionId, `line ${idx + 1} has seq ${parsed.seq}`);
    last = parsed.seq;
    records.push(parsed);
  }
  return records;
};

const isChunkRec = (r: LogRecord): boolean =>
  r.kind === "update" &&
  r.merged === undefined &&
  typeof r.data === "object" &&
  r.data !== null &&
  CHUNKS.has(String((r.data as { sessionUpdate?: unknown }).sessionUpdate));

const settledSeqOf = (records: readonly LogRecord[], baseSeq: number): number => {
  let i = records.length - 1;
  while (i >= 0 && isChunkRec(records[i] as LogRecord)) i--;
  return i >= 0 ? (records[i] as LogRecord).seq : baseSeq;
};

const readStrictLegacy = <S extends z.ZodType>(
  path: string,
  schema: S,
  mkErr: (d: string) => Error,
): z.infer<S> | undefined => {
  if (!fs.existsSync(path)) return undefined;
  try {
    return schema.parse(JSON.parse(fs.readFileSync(path, "utf8")));
  } catch (e) {
    throw mkErr(e instanceof Error ? e.message : String(e));
  }
};

const secureSqliteFiles = (file: string): void => {
  for (const c of [file, `${file}-wal`, `${file}-shm`])
    if (fs.existsSync(c)) fs.chmodSync(c, 0o600);
};

const LEGACY_NS = "migration";
const LEGACY_KEY = "legacy_files";

const legacyFiles = (dataDir: string) => ({
  idxFile: dd.indexPath(dataDir),
  defFile: dd.defaultsPath(dataDir),
  optFile: dd.optionsCachePath(dataDir),
  trFile: dd.trustPath(dataDir),
  provFile: dd.providersPath(dataDir),
  catFile: join(dataDir, "connectors", "catalog.json"),
  credFile: join(dataDir, "connectors", "credentials.json"),
  gwFile: dd.gatewayPath(dataDir),
});

const legacyStamp = (dataDir: string): string => {
  const st = fs.statSync(dd.indexPath(dataDir), { throwIfNoEntry: false });
  return JSON.stringify(st ? `${st.size}:${st.mtimeMs}` : null);
};

const validateAndReadLegacy = (dataDir: string, sessionsOnly = false) => {
  const files = legacyFiles(dataDir);
  if (!(sessionsOnly ? [files.idxFile] : Object.values(files)).some(fs.existsSync))
    return undefined;
  const index = readStrictLegacy(
    files.idxFile,
    LegacyIndexSchema,
    (d) => new IndexUnreadableError(files.idxFile, d),
  );
  if (sessionsOnly) return { index };
  const defaults = readStrictLegacy(
    files.defFile,
    LegacyDefaultsSchema,
    (d) => new DefaultsUnreadableError(files.defFile, d),
  );
  const trust = readStrictLegacy(
    files.trFile,
    LegacyTrustSchema,
    (d) => new TrustUnreadableError(files.trFile, d),
  );
  const providers = readStrictLegacy(
    files.provFile,
    LegacyProvidersSchema,
    (d) => new ProvidersUnreadableError(files.provFile, d),
  );
  const CatWrap = z.object({
    version: z.literal(1),
    items: z.record(z.string(), CS.CatalogEntrySchema),
  });
  const CredWrap = z.object({
    version: z.literal(1),
    items: z.record(z.string(), CS.CredentialsSchema),
  });
  const catalog = readStrictLegacy(
    files.catFile,
    CatWrap,
    (d) => new CS.ConnectorFileUnreadableError(files.catFile, d),
  );
  const credentials = readStrictLegacy(
    files.credFile,
    CredWrap,
    (d) => new CS.ConnectorFileUnreadableError(files.credFile, d),
  );
  let optionsCache: z.infer<typeof LegacyOptionsCacheSchema> | undefined;
  if (fs.existsSync(files.optFile)) {
    try {
      optionsCache = LegacyOptionsCacheSchema.parse(
        JSON.parse(fs.readFileSync(files.optFile, "utf8")),
      );
    } catch {}
  }
  let gateway: Record<string, unknown> | undefined;
  if (fs.existsSync(files.gwFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(files.gwFile, "utf8")) as Record<string, unknown>;
      const parsed = P.GatewaySetParamsSchema.safeParse(raw);
      if (parsed.success && raw.version === 1 && typeof raw.updatedAt === "string")
        gateway = {
          version: 1,
          ...parsed.data,
          ...(parsed.data.email === undefined ? {} : { email: parsed.data.email }),
          updatedAt: raw.updatedAt,
        };
    } catch {}
  }
  return { index, defaults, optionsCache, trust, providers, catalog, credentials, gateway, files };
};

export type LogMetaRow = {
  lastSeq: number;
  updatedAt: string | undefined;
  lastCommands: string | undefined;
  compactedSeq: number;
  historyFailed: boolean;
};
type RecRow = {
  seq: number;
  ts: string;
  kind: LogRecord["kind"];
  merged: number | null;
  data_json: string;
};

const toLogRecord = (r: RecRow): LogRecord => ({
  seq: r.seq,
  ts: r.ts,
  kind: r.kind,
  ...(r.merged !== null ? { merged: r.merged } : {}),
  data: JSON.parse(r.data_json),
});

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, entry_json TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions(created_at DESC, id ASC);
CREATE TABLE IF NOT EXISTS session_logs (session_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL DEFAULT 0, updated_at TEXT, last_commands TEXT, compacted_seq INTEGER NOT NULL DEFAULT 0, history_failed INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE IF NOT EXISTS session_records (session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts TEXT NOT NULL, kind TEXT NOT NULL, merged INTEGER, data_json TEXT NOT NULL, PRIMARY KEY (session_id, seq)) STRICT;
CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (namespace, key)) STRICT;
CREATE TABLE IF NOT EXISTS host_settings (namespace TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (namespace, key)) STRICT;
CREATE TABLE IF NOT EXISTS workspace_settings (cwd TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (cwd, key)) STRICT;
`;

const SQL_KV_SET =
  "INSERT INTO kv_state (namespace, key, value_json, revision) VALUES (?, ?, ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET value_json = excluded.value_json, revision = excluded.revision";
const SQL_HOST_SET =
  "INSERT INTO host_settings (namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at";
const SQL_WS_SET =
  "INSERT INTO workspace_settings (cwd, key, value_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(cwd, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at";
const SQL_SESS_PUT =
  "INSERT INTO sessions (id, created_at, entry_json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at, entry_json = excluded.entry_json";
const SQL_REC_INS =
  "INSERT INTO session_records (session_id, seq, ts, kind, merged, data_json) VALUES (?, ?, ?, ?, ?, ?)";

export const DEFAULT_DB_BUSY_TIMEOUT_MS = 5_000;
export const DEFAULT_DB_OPEN_TIMEOUT_MS = 5_000;
export const DEFAULT_DB_OPEN_BACKOFF_MS = 50;
export const DEFAULT_DB_OPEN_MAX_BACKOFF_MS = 250;

export type CycleDbOpenOptions = {
  busyTimeoutMs?: number;
};

export type CycleDbRetryOptions = {
  timeoutMs?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
  busyTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: Logger;
};

export const isDatabaseLockedError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const { code, errno } = error as Error & { code?: unknown; errno?: unknown };
  if (typeof code === "string" && code.startsWith("SQLITE_BUSY")) return true;
  if (errno === 5) return true;
  return error.message.toLowerCase().includes("database is locked");
};

export class DatabaseLockedTimeoutError extends Error {
  readonly elapsedMs: number;
  readonly timeoutMs: number;
  readonly attempts: number;

  constructor(elapsedMs: number, timeoutMs: number, attempts: number, cause: unknown) {
    super(
      `database is locked after ${elapsedMs}ms (${attempts} attempts, limit ${timeoutMs}ms): ${errorText(cause)}`,
      { cause },
    );
    this.name = "DatabaseLockedTimeoutError";
    this.elapsedMs = elapsedMs;
    this.timeoutMs = timeoutMs;
    this.attempts = attempts;
  }
}

export class CycleDb {
  readonly sqlite: Database;
  readonly dataDir: string | undefined;
  readonly #stmts = new Map<string, Statement>();
  #closed = false;

  private constructor(sqlite: Database, dataDir: string | undefined) {
    this.sqlite = sqlite;
    this.dataDir = dataDir;
  }

  #q(sql: string): Statement {
    let st = this.#stmts.get(sql);
    if (!st) {
      st = this.sqlite.query(sql);
      this.#stmts.set(sql, st);
    }
    return st;
  }

  static open(dataDirOrMemory = ":memory:", options?: CycleDbOpenOptions): CycleDb {
    if (dataDirOrMemory === ":memory:") {
      const sqlite = new Database(":memory:");
      CycleDb.#initSchema(sqlite);
      return new CycleDb(sqlite, undefined);
    }
    fs.mkdirSync(dataDirOrMemory, { recursive: true, mode: 0o700 });
    const file = dd.dbPath(dataDirOrMemory);
    const busyTimeoutMs = Math.max(
      0,
      Math.floor(options?.busyTimeoutMs ?? DEFAULT_DB_BUSY_TIMEOUT_MS),
    );
    const sqlite = new Database(file, { create: true });
    try {
      sqlite.exec(
        `PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;`,
      );
      secureSqliteFiles(file);
      CycleDb.#initSchema(sqlite);
      const db = new CycleDb(sqlite, dataDirOrMemory);
      db.#importLegacy(dataDirOrMemory);
      secureSqliteFiles(file);
      return db;
    } catch (e) {
      sqlite.close();
      throw e;
    }
  }

  static async openWithRetry(
    dataDirOrMemory = ":memory:",
    options: CycleDbRetryOptions = {},
  ): Promise<CycleDb> {
    if (dataDirOrMemory === ":memory:") return CycleDb.open(":memory:");
    const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_DB_OPEN_TIMEOUT_MS);
    const baseBackoffMs = Math.max(1, options.backoffMs ?? DEFAULT_DB_OPEN_BACKOFF_MS);
    const maxBackoffMs = Math.max(
      baseBackoffMs,
      options.maxBackoffMs ?? DEFAULT_DB_OPEN_MAX_BACKOFF_MS,
    );
    const runtimeBusyTimeoutMs = Math.max(
      0,
      Math.floor(options.busyTimeoutMs ?? DEFAULT_DB_BUSY_TIMEOUT_MS),
    );
    const now = options.now ?? Date.now;
    const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
    const startedAt = now();
    let attempts = 0;
    let delay = baseBackoffMs;
    for (;;) {
      attempts++;
      try {
        const db = CycleDb.open(dataDirOrMemory, { busyTimeoutMs: 0 });
        db.sqlite.exec(`PRAGMA busy_timeout = ${runtimeBusyTimeoutMs};`);
        if (attempts > 1) {
          options.log?.info("db_open_recovered", { attempts, elapsedMs: now() - startedAt });
        }
        return db;
      } catch (e) {
        if (!isDatabaseLockedError(e)) throw e;
        const elapsedMs = now() - startedAt;
        const remainingMs = timeoutMs - elapsedMs;
        if (remainingMs <= 0) {
          options.log?.error("db_open_locked_timeout", {
            reason: "database is locked",
            attempts,
            elapsedMs,
            timeoutMs,
            error: errorText(e),
          });
          throw new DatabaseLockedTimeoutError(elapsedMs, timeoutMs, attempts, e);
        }
        await sleep(Math.min(delay, remainingMs));
        delay = Math.min(delay * 2, maxBackoffMs);
      }
    }
  }

  static #initSchema(sqlite: Database): void {
    sqlite.exec(SCHEMA_SQL);
    const now = Date.now();
    sqlite.run(
      "INSERT OR IGNORE INTO workspace_settings (cwd, key, value_json, updated_at) SELECT key, 'trusted', value_json, ? FROM kv_state WHERE namespace = 'folder_trust'",
      [now],
    );
    sqlite.run(
      "INSERT OR IGNORE INTO host_settings (namespace, key, value_json, updated_at) SELECT namespace, key, value_json, ? FROM kv_state WHERE namespace != 'folder_trust'",
      [now],
    );
  }

  #importLegacy(dataDir: string): void {
    const mark = this.hostGet(LEGACY_NS, LEGACY_KEY)?.valueJson;
    const stamp = legacyStamp(dataDir);
    if (mark === stamp) return;
    const topUp = mark !== undefined;
    const legacy = validateAndReadLegacy(dataDir, topUp);
    this.transaction(() => {
      if (legacy) this.#applyLegacyMigration(dataDir, legacy, topUp);
      this.hostSet(LEGACY_NS, LEGACY_KEY, stamp);
    });
  }

  #applyLegacyMigration(
    dataDir: string,
    legacy: NonNullable<ReturnType<typeof validateAndReadLegacy>>,
    topUp: boolean,
  ): void {
    const sessDir = dd.sessionsDir(dataDir);
    const known = this.#q("SELECT 1 FROM sessions WHERE id = ?");
    for (const [id, rawEntry] of Object.entries(legacy.index?.sessions ?? {})) {
      if (known.get(id) !== null) continue;
      const logFile = SAFE_ID.test(id) ? join(sessDir, `${id}.jsonl`) : undefined;
      let rawRecords: LogRecord[] | undefined;
      if (logFile && fs.existsSync(logFile)) {
        try {
          rawRecords = parseLegacyLog(id, fs.readFileSync(logFile, "utf8"));
        } catch {}
      }
      if (!rawRecords || !logFile) {
        const { logStamp: _s, lastSeq: _l, ...clean } = rawEntry;
        this.putSession(id, clean.createdAt, JSON.stringify(clean));
        this.markHistoryFailed(id);
        continue;
      }
      const updatedAt =
        rawRecords.findLast((r) => r.kind !== "meta")?.ts ?? rawEntry.updatedAt ?? undefined;
      const compacted = compactChunks(rawRecords);
      const [lastSeq, cmd] = [
        compacted.at(-1)?.seq ?? 0,
        compacted.findLast((r) => r.kind === "update" && isCommandsData(r.data)),
      ];
      const { logStamp: _stamp, ...rest } = rawEntry;
      const migrated: SessionEntry = {
        ...rest,
        ...(rest.prompted === undefined ? { prompted: rawRecords.some(isUserMessage) } : {}),
        lastSeq,
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      };
      this.putSession(id, migrated.createdAt, JSON.stringify(migrated));
      this.ensureLog(id);
      this.#q(
        "UPDATE session_logs SET last_seq = ?, updated_at = ?, last_commands = ? WHERE session_id = ?",
      ).run(lastSeq, updatedAt ?? null, cmd ? commandsKey(cmd.data) : null, id);
      this.#q("UPDATE session_logs SET compacted_seq = ? WHERE session_id = ?").run(
        settledSeqOf(compacted, 0),
        id,
      );
      const ins = this.#q(SQL_REC_INS);
      for (const rec of compacted)
        ins.run(id, rec.seq, rec.ts, rec.kind, rec.merged ?? null, JSON.stringify(rec.data));
    }
    if (topUp) return;
    for (const [agent, cfg] of Object.entries(legacy.defaults?.agents ?? {}))
      if (Object.keys(cfg).length > 0) this.hostSet("agent_defaults", agent, JSON.stringify(cfg));
    for (const [agent, map] of Object.entries(legacy.optionsCache?.agents ?? {}))
      this.hostSet("agent_options", agent, JSON.stringify(map));
    for (const [folder, trusted] of Object.entries(legacy.trust?.folders ?? {}))
      this.workspaceSet(folder, "trusted", JSON.stringify(trusted));
    if (legacy.providers)
      this.hostSet("providers", "list", JSON.stringify(legacy.providers.providers));
    for (const [id, item] of Object.entries(legacy.catalog?.items ?? {}))
      this.hostSet("connector_catalog", id, JSON.stringify(item));
    for (const [id, item] of Object.entries(legacy.credentials?.items ?? {}))
      this.hostSet("connector_vault", id, JSON.stringify(item));
    if (legacy.gateway) this.hostSet("gateway", "credential", JSON.stringify(legacy.gateway));
  }

  removeMigratedLegacy(): void {
    const dataDir = this.dataDir;
    if (dataDir === undefined) return;
    if (this.hostGet(LEGACY_NS, LEGACY_KEY)?.valueJson !== legacyStamp(dataDir)) return;
    const sessDir = dd.sessionsDir(dataDir);
    const failed = new Set(
      (
        this.#q("SELECT session_id FROM session_logs WHERE history_failed = 1").all() as {
          session_id: string;
        }[]
      ).map((r) => r.session_id),
    );
    const logs = fs.existsSync(sessDir)
      ? fs
          .readdirSync(sessDir)
          .filter((n) => n.endsWith(".jsonl") && !failed.has(n.slice(0, -6)))
          .map((n) => join(sessDir, n))
      : [];
    for (const file of [...Object.values(legacyFiles(dataDir)), ...logs]) {
      try {
        fs.unlinkSync(file);
      } catch {}
    }
    for (const dir of [sessDir, join(dataDir, "connectors")]) {
      try {
        if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch {}
    }
    this.hostSet(LEGACY_NS, LEGACY_KEY, legacyStamp(dataDir));
  }

  get isClosed(): boolean {
    return this.#closed;
  }
  transaction = <T>(fn: () => T): T => this.sqlite.transaction(fn)();

  hostGet(ns: string, key: string): { valueJson: string; updatedAt: number } | undefined {
    const r = this.#q(
      "SELECT value_json, updated_at FROM host_settings WHERE namespace = ? AND key = ?",
    ).get(ns, key) as { value_json: string; updated_at: number } | null;
    return r === null ? undefined : { valueJson: r.value_json, updatedAt: r.updated_at };
  }

  hostList(ns: string): { key: string; valueJson: string; updatedAt: number }[] {
    const rows = this.#q(
      "SELECT key, value_json, updated_at FROM host_settings WHERE namespace = ? ORDER BY key ASC",
    ).all(ns) as { key: string; value_json: string; updated_at: number }[];
    return rows.map((r) => ({ key: r.key, valueJson: r.value_json, updatedAt: r.updated_at }));
  }

  hostSet(ns: string, key: string, valueJson: string, updatedAt = Date.now()): void {
    this.#q(SQL_HOST_SET).run(ns, key, valueJson, updatedAt);
    this.#q(SQL_KV_SET).run(ns, key, valueJson, 1);
  }

  hostDelete(ns: string, key: string): void {
    this.#q("DELETE FROM host_settings WHERE namespace = ? AND key = ?").run(ns, key);
    this.#q("DELETE FROM kv_state WHERE namespace = ? AND key = ?").run(ns, key);
  }

  workspaceGet(cwd: string, key: string): { valueJson: string; updatedAt: number } | undefined {
    const r = this.#q(
      "SELECT value_json, updated_at FROM workspace_settings WHERE cwd = ? AND key = ?",
    ).get(cwd, key) as { value_json: string; updated_at: number } | null;
    return r === null ? undefined : { valueJson: r.value_json, updatedAt: r.updated_at };
  }

  workspaceList(
    key?: string,
  ): { cwd: string; key: string; valueJson: string; updatedAt: number }[] {
    const rows = (
      key === undefined
        ? this.#q(
            "SELECT cwd, key, value_json, updated_at FROM workspace_settings ORDER BY cwd ASC, key ASC",
          ).all()
        : this.#q(
            "SELECT cwd, key, value_json, updated_at FROM workspace_settings WHERE key = ? ORDER BY cwd ASC",
          ).all(key)
    ) as { cwd: string; key: string; value_json: string; updated_at: number }[];
    return rows.map((r) => ({
      cwd: r.cwd,
      key: r.key,
      valueJson: r.value_json,
      updatedAt: r.updated_at,
    }));
  }

  workspaceSet(cwd: string, key: string, valueJson: string, updatedAt = Date.now()): void {
    this.#q(SQL_WS_SET).run(cwd, key, valueJson, updatedAt);
    if (key === "trusted") this.#q(SQL_KV_SET).run("folder_trust", cwd, valueJson, 1);
  }

  workspaceDelete(cwd: string, key: string): void {
    this.#q("DELETE FROM workspace_settings WHERE cwd = ? AND key = ?").run(cwd, key);
    if (key === "trusted")
      this.#q("DELETE FROM kv_state WHERE namespace = ? AND key = ?").run("folder_trust", cwd);
  }

  kvGet(ns: string, key: string): { valueJson: string; revision: number } | undefined {
    const r = this.#q(
      "SELECT value_json, revision FROM kv_state WHERE namespace = ? AND key = ?",
    ).get(ns, key) as { value_json: string; revision: number } | null;
    if (r !== null) return { valueJson: r.value_json, revision: r.revision };
    const t = ns === "folder_trust" ? this.workspaceGet(key, "trusted") : this.hostGet(ns, key);
    return t === undefined ? undefined : { valueJson: t.valueJson, revision: 1 };
  }

  kvList(ns: string): { key: string; valueJson: string; revision: number }[] {
    const rows = this.#q(
      "SELECT key, value_json, revision FROM kv_state WHERE namespace = ? ORDER BY key ASC",
    ).all(ns) as { key: string; value_json: string; revision: number }[];
    if (rows.length > 0)
      return rows.map((r) => ({ key: r.key, valueJson: r.value_json, revision: r.revision }));
    return ns === "folder_trust"
      ? this.workspaceList("trusted").map((r) => ({
          key: r.cwd,
          valueJson: r.valueJson,
          revision: 1,
        }))
      : this.hostList(ns).map((r) => ({ key: r.key, valueJson: r.valueJson, revision: 1 }));
  }

  kvSet(ns: string, key: string, valueJson: string, revision = 1): void {
    const now = Date.now();
    this.#q(SQL_KV_SET).run(ns, key, valueJson, revision);
    if (ns === "folder_trust") this.#q(SQL_WS_SET).run(key, "trusted", valueJson, now);
    else this.#q(SQL_HOST_SET).run(ns, key, valueJson, now);
  }

  kvDelete(ns: string, key: string): void {
    this.#q("DELETE FROM kv_state WHERE namespace = ? AND key = ?").run(ns, key);
    if (ns === "folder_trust")
      this.#q("DELETE FROM workspace_settings WHERE cwd = ? AND key = ?").run(key, "trusted");
    else this.#q("DELETE FROM host_settings WHERE namespace = ? AND key = ?").run(ns, key);
  }

  sessionRows = (): { id: string; entryJson: string }[] =>
    (
      this.#q("SELECT id, entry_json FROM sessions").all() as { id: string; entry_json: string }[]
    ).map((r) => ({ id: r.id, entryJson: r.entry_json }));
  putSession = (id: string, createdAt: string, entryJson: string): void => {
    this.#q(SQL_SESS_PUT).run(id, createdAt, entryJson);
  };
  deleteSession = (id: string): void => {
    this.#q("DELETE FROM sessions WHERE id = ?").run(id);
  };
  ensureLog = (sid: string): void => {
    this.#q("INSERT OR IGNORE INTO session_logs (session_id) VALUES (?)").run(sid);
  };
  markHistoryFailed = (sid: string): void => {
    this.#q(
      "INSERT INTO session_logs (session_id, history_failed) VALUES (?, 1) ON CONFLICT(session_id) DO UPDATE SET history_failed = 1",
    ).run(sid);
  };
  readRecords = (sid: string, after: number, upTo: number): LogRecord[] =>
    (
      this.#q(
        "SELECT seq, ts, kind, merged, data_json FROM session_records WHERE session_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC",
      ).all(sid, after, upTo) as RecRow[]
    ).map(toLogRecord);

  logMeta(sid: string): LogMetaRow | undefined {
    const r = this.#q(
      "SELECT last_seq, updated_at, last_commands, compacted_seq, history_failed FROM session_logs WHERE session_id = ?",
    ).get(sid) as {
      last_seq: number;
      updated_at: string | null;
      last_commands: string | null;
      compacted_seq: number;
      history_failed: number;
    } | null;
    if (!r) return undefined;
    return {
      lastSeq: r.last_seq,
      updatedAt: r.updated_at ?? undefined,
      lastCommands: r.last_commands ?? undefined,
      compactedSeq: r.compacted_seq,
      historyFailed: r.history_failed !== 0,
    };
  }

  appendRecords(
    sid: string,
    records: readonly LogRecord[],
    lastSeq: number,
    updatedAt: string | undefined,
    lastCommands: string | undefined,
  ): void {
    this.transaction(() => {
      const ins = this.#q(SQL_REC_INS);
      for (const r of records)
        ins.run(sid, r.seq, r.ts, r.kind, r.merged ?? null, JSON.stringify(r.data));
      this.#q(
        "UPDATE session_logs SET last_seq = ?, updated_at = ?, last_commands = ? WHERE session_id = ?",
      ).run(lastSeq, updatedAt ?? null, lastCommands ?? null, sid);
    });
  }

  compactTail(sid: string, meta: LogMetaRow, minSaving: number): void {
    if (meta.compactedSeq >= meta.lastSeq) return;
    const rows = this.#q(
      "SELECT seq, ts, kind, merged, data_json FROM session_records WHERE session_id = ? AND seq > ? ORDER BY seq ASC",
    ).all(sid, meta.compactedSeq) as RecRow[];
    if (!rows.length) return;
    const tail = rows.map(toLogRecord);
    const compacted = compactChunks(tail);
    const nextSettled = settledSeqOf(compacted, meta.compactedSeq);
    const updStmt = this.#q("UPDATE session_logs SET compacted_seq = ? WHERE session_id = ?");
    if (tail.length - compacted.length < minSaving) {
      if (nextSettled > meta.compactedSeq) updStmt.run(nextSettled, sid);
      return;
    }
    this.transaction(() => {
      this.#q("DELETE FROM session_records WHERE session_id = ? AND seq > ?").run(
        sid,
        meta.compactedSeq,
      );
      const ins = this.#q(SQL_REC_INS);
      for (const r of compacted)
        ins.run(sid, r.seq, r.ts, r.kind, r.merged ?? null, JSON.stringify(r.data));
      updStmt.run(nextSettled, sid);
    });
  }

  removeLog = (sid: string): void =>
    this.transaction(() => {
      this.#q("DELETE FROM session_records WHERE session_id = ?").run(sid);
      this.#q("DELETE FROM session_logs WHERE session_id = ?").run(sid);
    });

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.sqlite.close();
  }
}

export const resolveDb = (inp: CycleDb | string): { db: CycleDb; owned: boolean } => {
  if (inp instanceof CycleDb) return { db: inp, owned: false };
  const target =
    inp === ":memory:"
      ? ":memory:"
      : inp.endsWith(".json") || inp.endsWith(".db")
        ? dirname(inp)
        : inp;
  return { db: CycleDb.open(target), owned: true };
};

export class AgentDefaults {
  readonly #db: CycleDb;
  readonly #agents = new Map<string, Record<string, string>>();

  constructor(db: CycleDb) {
    this.#db = db;
    for (const r of db.hostList("agent_defaults")) {
      try {
        this.#agents.set(r.key, JSON.parse(r.valueJson) as Record<string, string>);
      } catch {}
    }
  }

  static load = async (dbOrDir: CycleDb | string): Promise<AgentDefaults> =>
    new AgentDefaults(resolveDb(dbOrDir).db);
  get = (agent: string): Record<string, string> => ({ ...(this.#agents.get(agent) ?? {}) });

  async set(agent: string, config: Record<string, string>): Promise<void> {
    if (Object.keys(config).length === 0) {
      this.#db.hostDelete("agent_defaults", agent);
      this.#agents.delete(agent);
    } else {
      const next = { ...config };
      this.#db.hostSet("agent_defaults", agent, JSON.stringify(next));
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

  lastCommands = (): string | undefined => this.#commands;
  lastSeq = (): number => this.#last;
  updatedAt = (): string | undefined => this.#updated;
  subscribe = (fn: (r: LogRecord) => void): (() => void) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };

  append = (record: NewRecord): Promise<LogRecord> =>
    new Promise<LogRecord>((resolve, reject) => {
      this.#pending.push({ record, resolve, reject });
      this.#draining ??= Promise.resolve().then(() => this.#drain());
    });

  async #drain(): Promise<void> {
    try {
      while (this.#pending.length > 0) {
        const batch = this.#pending.splice(0);
        if (this.#closed || this.#db.isClosed) {
          const e = logUnavailable(this.sessionId, "the log is closed");
          for (const it of batch) it.reject(e);
          continue;
        }
        const staged: LogRecord[] = [];
        let [nextSeq, nextUpdated, nextCommands] = [this.#last, this.#updated, this.#commands];
        for (const it of batch) {
          const stored: LogRecord = {
            seq: ++nextSeq,
            ts: this.#now().toISOString(),
            kind: it.record.kind,
            data: it.record.data,
          };
          if (stored.kind !== "meta") nextUpdated = stored.ts;
          if (stored.kind === "update" && isCommandsData(stored.data))
            nextCommands = commandsKey(stored.data);
          staged.push(stored);
        }
        try {
          this.#db.appendRecords(this.sessionId, staged, nextSeq, nextUpdated, nextCommands);
        } catch (e) {
          const wrapped = logUnavailable(this.sessionId, String(e));
          for (const it of batch) it.reject(wrapped);
          continue;
        }
        [this.#last, this.#updated, this.#commands] = [nextSeq, nextUpdated, nextCommands];
        for (let i = 0; i < staged.length; i++) {
          const stored = staged[i] as LogRecord;
          for (const fn of [...this.#listeners]) fn(stored);
          (batch[i] as PendingAppend).resolve(stored);
        }
      }
    } finally {
      this.#draining = undefined;
    }
  }

  async read(range: ReadRange = {}): Promise<LogRecord[]> {
    const [after, upTo] = [range.after ?? 0, Math.min(range.upTo ?? this.#last, this.#last)];
    return after >= this.#last || upTo <= after
      ? []
      : this.#db.readRecords(this.sessionId, after, upTo);
  }

  async close(): Promise<void> {
    while (this.#draining) await this.#draining;
    this.#closed = true;
    this.#listeners.clear();
  }
}

export type SqliteStoreOptions = { db: CycleDb; now?: () => Date; minSaving?: number };

export class SqliteLogStore implements LogStore {
  readonly #db: CycleDb;
  readonly #now: () => Date;
  readonly #minSaving: number;
  readonly #open = new Set<string>();

  constructor(opts: SqliteStoreOptions) {
    this.#db = opts.db;
    this.#now = opts.now ?? (() => new Date());
    this.#minSaving = opts.minSaving ?? 32;
  }

  #checkId(sid: string): void {
    if (!SAFE_ID.test(sid)) throw logUnavailable(sid, "not a usable session id");
  }

  async exists(sid: string): Promise<boolean> {
    this.#checkId(sid);
    const meta = this.#db.logMeta(sid);
    return meta !== undefined && !meta.historyFailed;
  }

  async open(sid: string, mode: "create" | "existing" = "create"): Promise<SessionLog> {
    this.#checkId(sid);
    if (this.#open.has(sid)) throw logUnavailable(sid, "the log is already open");
    this.#open.add(sid);
    try {
      let meta = this.#db.logMeta(sid);
      if (meta?.historyFailed) throw logUnavailable(sid, "the session history is unreadable");
      if (mode === "create") {
        if (!meta) {
          this.#db.ensureLog(sid);
          meta = this.#db.logMeta(sid);
        }
      } else {
        if (!meta) throw logUnavailable(sid, "the history file is missing");
        this.#db.compactTail(sid, meta, this.#minSaving);
        meta = this.#db.logMeta(sid);
      }
      if (!meta) throw logUnavailable(sid, "the log could not be opened");
      const log = new SqliteSessionLog(sid, this.#db, meta, this.#now);
      const innerClose = log.close.bind(log);
      log.close = async () => {
        await innerClose();
        this.#open.delete(sid);
      };
      return log;
    } catch (e) {
      this.#open.delete(sid);
      throw e;
    }
  }

  async remove(sid: string): Promise<void> {
    this.#checkId(sid);
    if (this.#open.has(sid)) throw logUnavailable(sid, "the log is open");
    this.#db.removeLog(sid);
  }
}
