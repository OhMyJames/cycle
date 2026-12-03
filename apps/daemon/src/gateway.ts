import { type GatewaySetParams, GatewaySetParamsSchema, type GatewayStatus } from "@cycle/protocol";
import { type CycleDb, resolveDb } from "./db.ts";

export type StoredGatewayCredential = {
  version: 1;
  baseUrl: string;
  token: string;
  userId: string;
  email?: string | undefined;
  label: string;
  updatedAt: string;
};

export type GatewayCredentialChange = "set" | "clear";

type GatewayCredentialListener = (
  event: GatewayCredentialChange,
  credential?: StoredGatewayCredential,
) => void;

export class GatewayCredentialStore {
  readonly dataDir: string | undefined;
  readonly #db: CycleDb;
  private readonly listeners = new Set<GatewayCredentialListener>();

  constructor(dbOrDataDir: CycleDb | string) {
    const resolved = resolveDb(dbOrDataDir);
    this.#db = resolved.db;
    this.dataDir = resolved.db.dataDir;
  }

  onChange(listener: GatewayCredentialListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async readCredential(): Promise<StoredGatewayCredential | undefined> {
    const row = this.#db.kvGet("gateway", "credential");
    if (row === undefined) return undefined;
    try {
      const record = JSON.parse(row.valueJson) as Record<string, unknown>;
      const set = GatewaySetParamsSchema.safeParse(record);
      if (!set.success || record.version !== 1 || typeof record.updatedAt !== "string")
        return undefined;
      return {
        version: 1,
        ...set.data,
        ...(set.data.email === undefined ? {} : { email: set.data.email }),
        updatedAt: record.updatedAt,
      };
    } catch {
      return undefined;
    }
  }

  async readStatus(): Promise<GatewayStatus> {
    const credential = await this.readCredential();
    if (credential === undefined) return { configured: false };
    return {
      configured: true,
      baseUrl: credential.baseUrl,
      userId: credential.userId,
      ...(credential.email === undefined ? {} : { email: credential.email }),
      label: credential.label,
      updatedAt: credential.updatedAt,
    };
  }

  async set(input: GatewaySetParams): Promise<void> {
    const stored: StoredGatewayCredential = {
      version: 1,
      ...input,
      updatedAt: new Date().toISOString(),
    };
    this.#db.kvSet("gateway", "credential", JSON.stringify(stored));
    for (const listener of [...this.listeners]) listener("set", stored);
  }

  async clear(): Promise<void> {
    this.#db.kvDelete("gateway", "credential");
    for (const listener of [...this.listeners]) listener("clear");
  }
}
