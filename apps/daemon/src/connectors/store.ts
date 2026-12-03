import {
  ConnectorAuthSchema,
  ConnectorNameSchema,
  ConnectorTransportSchema,
} from "@cycle/protocol";
import { z } from "zod";
import type { CycleDb } from "../db.ts";

export const CatalogEntrySchema = z.object({
  id: z.string(),
  name: ConnectorNameSchema,
  enabled: z.boolean(),
  transport: ConnectorTransportSchema,
  auth: ConnectorAuthSchema,
  createdAt: z.string(),
  origin: z
    .object({
      type: z.literal("plugin"),
      agentId: z.string(),
      pluginId: z.string(),
      pluginName: z.string().optional(),
      server: z.string(),
      agentName: z.string(),
      headers: z.record(z.string(), z.string()),
    })
    .optional(),
});
export type CatalogEntry = z.infer<typeof CatalogEntrySchema>;

export const CredentialsSchema = z.object({
  headers: z.record(z.string(), z.string()),
  env: z.record(z.string(), z.string()),
  oauth: z
    .object({
      issuer: z.string().optional(),
      authorizationEndpoint: z.string(),
      tokenEndpoint: z.string(),
      revocationEndpoint: z.string().optional(),
      resource: z.string().optional(),
      client: z.object({
        clientId: z.string(),
        clientSecret: z.string().optional(),
        redirectUri: z.string().optional(),
        registered: z.boolean(),
        tokenEndpointAuthMethod: z
          .enum(["none", "client_secret_post", "client_secret_basic"])
          .optional(),
      }),
      tokens: z
        .object({
          accessToken: z.string(),
          refreshToken: z.string().optional(),
          expiresAt: z.number().optional(),
        })
        .optional(),
    })
    .optional(),
});
export type Credentials = z.infer<typeof CredentialsSchema>;

export const emptyCredentials = (): Credentials => ({ headers: {}, env: {} });

export interface ConnectorCatalog {
  list(): Promise<CatalogEntry[]>;
  get(id: string): Promise<CatalogEntry | undefined>;
  put(entry: CatalogEntry): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface CredentialVault {
  get(id: string): Promise<Credentials>;
  put(id: string, credentials: Credentials): Promise<void>;
  remove(id: string): Promise<void>;
}

export class ConnectorFileUnreadableError extends Error {
  constructor(path: string, detail: string) {
    super(`${path} cannot be read (${detail}). Fix or move it; it is not replaced.`);
    this.name = "ConnectorFileUnreadableError";
  }
}

export class SqliteConnectorCatalog implements ConnectorCatalog {
  readonly #db: CycleDb;

  constructor(db: CycleDb) {
    this.#db = db;
  }

  async list(): Promise<CatalogEntry[]> {
    return this.#db
      .kvList("connector_catalog")
      .map((row) => CatalogEntrySchema.parse(JSON.parse(row.valueJson)))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(id: string): Promise<CatalogEntry | undefined> {
    const row = this.#db.kvGet("connector_catalog", id);
    return row === undefined ? undefined : CatalogEntrySchema.parse(JSON.parse(row.valueJson));
  }

  async put(entry: CatalogEntry): Promise<void> {
    this.#db.kvSet("connector_catalog", entry.id, JSON.stringify(entry));
  }

  async remove(id: string): Promise<void> {
    this.#db.kvDelete("connector_catalog", id);
  }
}

export class SqliteCredentialVault implements CredentialVault {
  readonly #db: CycleDb;

  constructor(db: CycleDb) {
    this.#db = db;
  }

  async get(id: string): Promise<Credentials> {
    const row = this.#db.kvGet("connector_vault", id);
    return row === undefined
      ? emptyCredentials()
      : CredentialsSchema.parse(JSON.parse(row.valueJson));
  }

  async put(id: string, credentials: Credentials): Promise<void> {
    this.#db.kvSet("connector_vault", id, JSON.stringify(credentials));
  }

  async remove(id: string): Promise<void> {
    this.#db.kvDelete("connector_vault", id);
  }
}
