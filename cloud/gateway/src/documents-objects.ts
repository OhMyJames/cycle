import { createHash } from "node:crypto";
import { S3Client } from "bun";

export const DEFAULT_S3_REGION = "us-east-1";
export const DEFAULT_S3_ACCESS_KEY_ID_ENV = "CYCLE_GATEWAY_DOCS_S3_ACCESS_KEY_ID";
export const DEFAULT_S3_SECRET_ACCESS_KEY_ENV = "CYCLE_GATEWAY_DOCS_S3_SECRET_ACCESS_KEY";
export const DEFAULT_S3_SESSION_TOKEN_ENV = "CYCLE_GATEWAY_DOCS_S3_SESSION_TOKEN";

export type ObjectOperation = "put" | "get" | "head";

export type ObjectPutOptions = {
  readonly contentType?: string;
};

export type ObjectHeadResult = {
  readonly size: number;
  readonly etag?: string;
  readonly contentType?: string;
};

export interface ObjectStore {
  put(key: string, bytes: Uint8Array, options?: ObjectPutOptions): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  head(key: string): Promise<ObjectHeadResult | null>;
}

export class ObjectStoreError extends Error {
  readonly operation: ObjectOperation;
  readonly code: string;

  constructor(operation: ObjectOperation, code: string, message: string) {
    super(message);
    this.name = "ObjectStoreError";
    this.operation = operation;
    this.code = code;
  }
}

const SAFE_KEY_SEGMENT = /^[A-Za-z0-9._-]+$/;

function assertKeySegment(value: string, label: string): void {
  if (!value || value === "." || value === ".." || !SAFE_KEY_SEGMENT.test(value)) {
    throw new Error(`invalid ${label} for document object key`);
  }
}

export function buildDocumentObjectKey(
  projectKey: string,
  documentId: string,
  version: number,
): string {
  assertKeySegment(projectKey, "projectKey");
  assertKeySegment(documentId, "documentId");
  if (!Number.isInteger(version) || version < 1) {
    throw new Error("invalid version for document object key");
  }
  return `docs/${projectKey}/${documentId}/v${version}`;
}

type MemoryEntry = {
  readonly bytes: Uint8Array;
  readonly etag: string;
  readonly contentType?: string;
};

export class MemoryObjectStore implements ObjectStore {
  readonly #entries = new Map<string, MemoryEntry>();

  async put(key: string, bytes: Uint8Array, options?: ObjectPutOptions): Promise<void> {
    const copy = new Uint8Array(bytes);
    const etag = `"${createHash("sha256").update(copy).digest("hex")}"`;
    const entry: MemoryEntry =
      options?.contentType !== undefined
        ? { bytes: copy, etag, contentType: options.contentType }
        : { bytes: copy, etag };
    this.#entries.set(key, entry);
  }

  async get(key: string): Promise<Uint8Array | null> {
    const entry = this.#entries.get(key);
    return entry ? new Uint8Array(entry.bytes) : null;
  }

  async head(key: string): Promise<ObjectHeadResult | null> {
    const entry = this.#entries.get(key);
    if (!entry) return null;
    return entry.contentType !== undefined
      ? { size: entry.bytes.byteLength, etag: entry.etag, contentType: entry.contentType }
      : { size: entry.bytes.byteLength, etag: entry.etag };
  }

  keys(): string[] {
    return [...this.#entries.keys()];
  }
}

export type S3ObjectStoreOptions = {
  readonly bucket: string;
  readonly endpoint?: string;
  readonly region?: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly virtualHostedStyle?: boolean;
};

export type S3ObjectStoreEnvConfig = {
  readonly bucket: string;
  readonly endpoint?: string;
  readonly region?: string;
  readonly accessKeyIdEnv?: string;
  readonly secretAccessKeyEnv?: string;
  readonly sessionTokenEnv?: string;
  readonly virtualHostedStyle?: boolean;
};

const NOT_FOUND_CODES = new Set(["NoSuchKey", "NotFound", "ERR_S3_NO_SUCH_KEY", "NoSuchObject"]);

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = "code" in err && typeof err.code === "string" ? err.code : "";
  return NOT_FOUND_CODES.has(code);
}

function collectSecrets(opts: S3ObjectStoreOptions): readonly string[] {
  const raw = [opts.accessKeyId, opts.secretAccessKey, opts.sessionToken].filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );
  const expanded = new Set<string>();
  for (const s of raw) {
    expanded.add(s);
    const encoded = encodeURIComponent(s);
    if (encoded !== s) expanded.add(encoded);
  }
  return [...expanded].sort((a, b) => b.length - a.length);
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    out = out.replaceAll(secret, "[REDACTED]");
  }
  out = out
    .replace(/Credential=[^/,\s&]+/gi, "Credential=[REDACTED]")
    .replace(/Signature=[0-9a-fA-F]+/gi, "Signature=[REDACTED]")
    .replace(/X-Amz-Security-Token=[^&\s]+/gi, "X-Amz-Security-Token=[REDACTED]");
  return out;
}

export class S3ObjectStore implements ObjectStore {
  readonly #client: S3Client;
  readonly #secrets: readonly string[];

  constructor(options: S3ObjectStoreOptions) {
    const bucket = options.bucket.trim();
    if (!bucket) throw new Error("S3 bucket must not be empty");
    if (!options.accessKeyId.trim() || !options.secretAccessKey.trim()) {
      throw new Error("S3 credentials must not be empty");
    }
    this.#secrets = collectSecrets(options);
    this.#client = new S3Client({
      bucket,
      ...(options.endpoint !== undefined ? { endpoint: options.endpoint } : {}),
      region: options.region ?? DEFAULT_S3_REGION,
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
      ...(options.virtualHostedStyle !== undefined
        ? { virtualHostedStyle: options.virtualHostedStyle }
        : {}),
    });
  }

  async put(key: string, bytes: Uint8Array, options?: ObjectPutOptions): Promise<void> {
    try {
      await this.#client.write(
        key,
        bytes,
        options?.contentType ? { type: options.contentType } : undefined,
      );
    } catch (err) {
      throw this.#toError("put", err);
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      return await this.#client.file(key).bytes();
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw this.#toError("get", err);
    }
  }

  async head(key: string): Promise<ObjectHeadResult | null> {
    try {
      const stat = await this.#client.stat(key);
      return {
        size: stat.size,
        ...(stat.etag ? { etag: stat.etag } : {}),
        ...(stat.type ? { contentType: stat.type } : {}),
      };
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw this.#toError("head", err);
    }
  }

  #toError(operation: ObjectOperation, err: unknown): ObjectStoreError {
    const rawCode =
      err && typeof err === "object" && "code" in err && typeof err.code === "string"
        ? err.code
        : "ObjectStoreFailure";
    const rawMessage = err instanceof Error ? err.message : String(err);
    const code = redactSecrets(rawCode, this.#secrets);
    const detail = redactSecrets(rawMessage, this.#secrets);
    return new ObjectStoreError(
      operation,
      code,
      `object store ${operation} failed (${code}): ${detail}`,
    );
  }
}

export function createS3ObjectStoreFromEnv(
  config: S3ObjectStoreEnvConfig,
  env: Record<string, string | undefined> = process.env,
): S3ObjectStore {
  const bucket = config.bucket.trim();
  if (!bucket) throw new Error("S3 bucket must not be empty");
  const accessKeyIdEnv = config.accessKeyIdEnv ?? DEFAULT_S3_ACCESS_KEY_ID_ENV;
  const secretAccessKeyEnv = config.secretAccessKeyEnv ?? DEFAULT_S3_SECRET_ACCESS_KEY_ENV;
  const sessionTokenEnv = config.sessionTokenEnv ?? DEFAULT_S3_SESSION_TOKEN_ENV;

  const accessKeyId = env[accessKeyIdEnv]?.trim() ?? "";
  const secretAccessKey = env[secretAccessKeyEnv]?.trim() ?? "";
  const sessionToken = env[sessionTokenEnv]?.trim() || undefined;

  const missing: string[] = [];
  if (!accessKeyId) missing.push(accessKeyIdEnv);
  if (!secretAccessKey) missing.push(secretAccessKeyEnv);
  if (missing.length > 0) {
    throw new Error(`missing required S3 credential environment: ${missing.join(", ")}`);
  }

  return new S3ObjectStore({
    bucket,
    ...(config.endpoint !== undefined ? { endpoint: config.endpoint } : {}),
    ...(config.region !== undefined ? { region: config.region } : {}),
    accessKeyId,
    secretAccessKey,
    ...(sessionToken !== undefined ? { sessionToken } : {}),
    ...(config.virtualHostedStyle !== undefined
      ? { virtualHostedStyle: config.virtualHostedStyle }
      : {}),
  });
}
