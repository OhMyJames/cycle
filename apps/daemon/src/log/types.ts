export type RecordKind = "update" | "request" | "response" | "aborted" | "meta";

export type NewRecord = { kind: RecordKind; data: unknown };

export type LogRecord = NewRecord & {
  seq: number;
  ts: string;
  merged?: number;
};

export type ReadRange = {
  after?: number;
  upTo?: number;
};

export interface SessionLog {
  readonly sessionId: string;
  lastSeq(): number;
  updatedAt(): string | undefined;
  lastCommands(): string | undefined;
  append(record: NewRecord): Promise<LogRecord>;
  read(range?: ReadRange, options?: { stored?: boolean }): Promise<LogRecord[]>;
  subscribe(listener: (record: LogRecord) => void): () => void;
  summary?(): Promise<
    { lastSeq: number; updatedAt: string | undefined; logStamp: string } | undefined
  >;
  close(): Promise<void>;
}

export interface LogStore {
  open(sessionId: string, mode?: "create" | "existing"): Promise<SessionLog>;
  remove(sessionId: string): Promise<void>;
  exists(sessionId: string): Promise<boolean>;
  stamp?(sessionId: string): Promise<string | undefined>;
}
