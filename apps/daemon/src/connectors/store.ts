import * as P from "@cycle/protocol";
import { z } from "zod";
import type { CycleDb } from "../db.ts";

const StrRec = z.record(z.string(), z.string());
const OriginSchema = z.object({
  type: z.literal("plugin"),
  agentId: z.string(),
  pluginId: z.string(),
  pluginName: z.string().optional(),
  server: z.string(),
  agentName: z.string(),
  headers: StrRec,
});

export const CatalogEntrySchema = z.object({
  id: z.string(),
  name: P.ConnectorNameSchema,
  enabled: z.boolean(),
  transport: P.ConnectorTransportSchema,
  auth: P.ConnectorAuthSchema,
  createdAt: z.string(),
  origin: OriginSchema.optional(),
});
export type CatalogEntry = z.infer<typeof CatalogEntrySchema>;

const AuthMethodSchema = z.enum(["none", "client_secret_post", "client_secret_basic"]);
const ClientSchema = z.object({
  clientId: z.string(),
  clientSecret: z.string().optional(),
  redirectUri: z.string().optional(),
  registered: z.boolean(),
  tokenEndpointAuthMethod: AuthMethodSchema.optional(),
});
const TokensSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string().optional(),
  expiresAt: z.number().optional(),
});
const OAuthSchema = z.object({
  issuer: z.string().optional(),
  authorizationEndpoint: z.string(),
  tokenEndpoint: z.string(),
  revocationEndpoint: z.string().optional(),
  resource: z.string().optional(),
  client: ClientSchema,
  tokens: TokensSchema.optional(),
});

export const CredentialsSchema = z.object({
  headers: StrRec,
  env: StrRec,
  oauth: OAuthSchema.optional(),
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
  list = async (): Promise<CatalogEntry[]> =>
    this.#db
      .kvList("connector_catalog")
      .map((r) => CatalogEntrySchema.parse(JSON.parse(r.valueJson)))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  get = async (id: string): Promise<CatalogEntry | undefined> => {
    const r = this.#db.kvGet("connector_catalog", id);
    return r === undefined ? undefined : CatalogEntrySchema.parse(JSON.parse(r.valueJson));
  };
  put = async (e: CatalogEntry): Promise<void> =>
    this.#db.kvSet("connector_catalog", e.id, JSON.stringify(e));
  remove = async (id: string): Promise<void> => this.#db.kvDelete("connector_catalog", id);
}

export class SqliteCredentialVault implements CredentialVault {
  readonly #db: CycleDb;
  constructor(db: CycleDb) {
    this.#db = db;
  }
  get = async (id: string): Promise<Credentials> => {
    const r = this.#db.kvGet("connector_vault", id);
    return r === undefined ? emptyCredentials() : CredentialsSchema.parse(JSON.parse(r.valueJson));
  };
  put = async (id: string, c: Credentials): Promise<void> =>
    this.#db.kvSet("connector_vault", id, JSON.stringify(c));
  remove = async (id: string): Promise<void> => this.#db.kvDelete("connector_vault", id);
}
