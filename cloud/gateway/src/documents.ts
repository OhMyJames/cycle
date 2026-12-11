import { createHash } from "node:crypto";
import { z } from "zod";
import { type Authenticator, isPrivilegedLoopScope, requireAuth } from "./auth.ts";
import { DEFAULT_MAX_DOCUMENT_BYTES } from "./config.ts";
import { buildDocumentObjectKey, type ObjectStore } from "./documents-objects.ts";
import { buildProjectScope, type DocumentScope } from "./documents-scope.ts";
import { errMsg, forbidden, json, readBoundedJson } from "./http.ts";
import type { DocumentRecord, DocumentVersionRecord, GatewayStore } from "./store/types.ts";

const MAX_PATH_LENGTH = 1024;
const MAX_TICKET_KEY_LENGTH = 128;
const JSON_ENVELOPE_OVERHEAD_BYTES = 64 * 1024;

const utf8Encoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const POSITIVE_INT_RE = /^[1-9]\d{0,9}$/;
const TICKET_KEY_RE = /^(?:[A-Za-z0-9_-]{1,32}\.)?[A-Za-z][A-Za-z0-9_-]{0,31}-[1-9]\d{0,8}$/;
const MEDIA_TYPE_RE =
  /^[A-Za-z0-9!#$%&'*+.^_`|~-]+\/[A-Za-z0-9!#$%&'*+.^_`|~-]+(?:\s*;\s*[A-Za-z0-9!#$%&'*+.^_`|~-]+=(?:[A-Za-z0-9!#$%&'*+.^_`|~-]+|"(?:[ \x21\x23-\x5b\x5d-\x7e]|\\[ \x21-\x7e])*"))*$/;

const COLLECTION_RE = /^\/v1\/projects\/([^/]+)\/documents$/;
const ITEM_RE = /^\/v1\/projects\/([^/]+)\/documents\/([^/]+)$/;
const VERSIONS_RE = /^\/v1\/projects\/([^/]+)\/documents\/([^/]+)\/versions$/;
const DOC_TICKETS_RE = /^\/v1\/projects\/([^/]+)\/documents\/([^/]+)\/tickets$/;
const TICKET_DOCS_RE = /^\/v1\/projects\/([^/]+)\/tickets\/([^/]+)\/documents$/;
const TICKET_DOC_PINS_RE = /^\/v1\/projects\/([^/]+)\/tickets\/([^/]+)\/documents\/pins$/;
const TICKET_DOC_ITEM_RE = /^\/v1\/projects\/([^/]+)\/tickets\/([^/]+)\/documents\/([^/]+)$/;
const TICKET_DOC_CONTENT_RE =
  /^\/v1\/projects\/([^/]+)\/tickets\/([^/]+)\/documents\/([^/]+)\/content$/;

const TEXT_APPLICATION_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/javascript",
  "application/typescript",
]);

const ContentEncodingSchema = z.enum(["utf8", "base64"]);
const CommonWriteFields = {
  content: z.string(),
  encoding: ContentEncodingSchema.optional(),
  contentType: z.string().min(1).max(255).optional(),
  sessionId: z.string().trim().min(1).max(255).nullable().optional(),
  via: z.string().trim().min(1).max(64).optional(),
};
const CreateBodySchema = z.object({ path: z.string(), ...CommonWriteFields });
const AppendVersionBodySchema = z.object({
  baseVersion: z.number().int().min(1),
  ...CommonWriteFields,
});
const AttachTicketDocumentBodySchema = z.object({
  documentId: z.string().trim().min(1).max(255),
});
const PinTicketDocumentsBodySchema = z.object({
  pins: z
    .array(
      z.object({
        documentId: z.string().trim().min(1).max(255),
        version: z.number().int().min(1),
      }),
    )
    .max(200)
    .optional(),
});

export type DocumentsApi = {
  handle(req: Request, path: string): Promise<Response | null>;
};

export type DocumentsApiDeps = {
  store: GatewayStore;
  auth: Authenticator;
  objectStore: ObjectStore;
  maxBytes?: number;
};

const notFound = (): Response => json(404, { error: "not_found" });
const badRequest = (message: string): Response => json(400, { error: "invalid_request", message });
const badMethod = (allow: string): Response =>
  json(405, { error: "method_not_allowed" }, { allow });
const payloadTooLarge = (maxBytes: number): Response =>
  json(413, {
    error: "payload_too_large",
    maxBytes,
    message: `document content exceeds maximum size of ${maxBytes} bytes`,
  });
const errorName = (err: unknown): string => (err instanceof Error ? err.name : "Error");
const objectStoreUnavailable = (operation: "put" | "get", err: unknown): Response => {
  console.error(`[documents] object store ${operation} failed (${errorName(err)}): ${errMsg(err)}`);
  return json(503, {
    error: "object_store_unavailable",
    message: "document object store is unavailable",
  });
};
const metadataWriteFailed = (key: string, err: unknown): Response => {
  console.error(
    `[documents] failed to record document metadata after object put (${key}): ${errorName(err)}: ${errMsg(err)}`,
  );
  return json(500, { error: "server_error", message: "failed to record document metadata" });
};
const createConflictResponse = (reason: "not_found" | "exists" | "path_conflict"): Response => {
  if (reason === "exists") return json(409, { error: "document_exists" });
  if (reason === "path_conflict") return json(409, { error: "path_conflict" });
  return notFound();
};

function decodeParam(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validateTicketKey(
  raw: string,
): { ok: true; ticketKey: string } | { ok: false; message: string } {
  if (!raw || raw.trim() !== raw) {
    return { ok: false, message: "ticketKey must be a non-empty trimmed string" };
  }
  if (raw.length > MAX_TICKET_KEY_LENGTH) {
    return { ok: false, message: `ticketKey exceeds ${MAX_TICKET_KEY_LENGTH} characters` };
  }
  if (!TICKET_KEY_RE.test(raw)) {
    return { ok: false, message: "ticketKey must match <PROJECT>-<NUMBER>" };
  }
  return { ok: true, ticketKey: raw };
}

export function validateDocumentPath(
  raw: string,
): { ok: true; path: string } | { ok: false; message: string } {
  if (!raw) return { ok: false, message: "document path must not be empty" };
  if (raw.length > MAX_PATH_LENGTH) {
    return { ok: false, message: `document path exceeds ${MAX_PATH_LENGTH} characters` };
  }
  if (hasControlChar(raw) || raw.includes("\\")) {
    return { ok: false, message: "document path contains invalid characters" };
  }
  if (raw.startsWith("/")) return { ok: false, message: "document path must be relative" };
  if (raw.endsWith("/")) return { ok: false, message: "document path must not end with '/'" };
  const segments = raw.split("/");
  for (const seg of segments) {
    if (seg.length === 0) return { ok: false, message: "document path contains empty segment" };
    if (seg === "." || seg === "..") {
      return { ok: false, message: "document path must not contain '.' or '..' segments" };
    }
  }
  return { ok: true, path: raw };
}

export function normalizeTicketDocumentPath(
  ticketKey: string,
  raw: string,
): { ok: true; path: string } | { ok: false; message: string } {
  const checked = validateDocumentPath(raw.trim());
  if (!checked.ok) return checked;
  const ticketDir = `tickets/${ticketKey}`;
  if (checked.path === ticketDir) {
    return {
      ok: false,
      message: "document path must include a file name under tickets/<ticketKey>/",
    };
  }
  const prefix = `${ticketDir}/`;
  const full = checked.path.startsWith(prefix) ? checked.path : `${prefix}${checked.path}`;
  return validateDocumentPath(full);
}

function validateListPrefix(
  raw: string,
): { ok: true; prefix?: string } | { ok: false; message: string } {
  if (!raw) return { ok: true };
  if (raw.startsWith("/")) return { ok: false, message: "prefix must be relative" };
  const stripped = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const checked = validateDocumentPath(stripped);
  return checked.ok ? { ok: true, prefix: checked.path } : checked;
}

function isTextContentType(contentType: string): boolean {
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mediaType.startsWith("text/")) return true;
  if (TEXT_APPLICATION_TYPES.has(mediaType)) return true;
  return mediaType.endsWith("+json") || mediaType.endsWith("+xml");
}

function decodeWritePayload(
  data: {
    content: string;
    encoding?: "utf8" | "base64" | undefined;
    contentType?: string | undefined;
  },
  maxBytes: number,
):
  | { ok: true; bytes: Uint8Array; sha256: string; contentType: string }
  | { ok: false; response: Response } {
  const encoding = data.encoding ?? "utf8";
  let bytes: Uint8Array;
  if (encoding === "base64") {
    if (!BASE64_RE.test(data.content)) {
      return { ok: false, response: badRequest("invalid base64 content") };
    }
    bytes = new Uint8Array(Buffer.from(data.content, "base64"));
  } else {
    bytes = utf8Encoder.encode(data.content);
  }
  if (bytes.byteLength > maxBytes) {
    return { ok: false, response: payloadTooLarge(maxBytes) };
  }
  let contentType: string;
  if (data.contentType !== undefined) {
    const trimmed = data.contentType.trim();
    if (hasControlChar(data.contentType) || !MEDIA_TYPE_RE.test(trimmed)) {
      return { ok: false, response: badRequest("invalid contentType") };
    }
    contentType = trimmed;
  } else {
    contentType = encoding === "utf8" ? "text/plain; charset=utf-8" : "application/octet-stream";
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { ok: true, bytes, sha256, contentType };
}

export function encodeDocumentBytes(
  bytes: Uint8Array,
  contentType: string,
): { encoding: "utf8" | "base64"; content: string } {
  if (isTextContentType(contentType)) {
    try {
      return { encoding: "utf8", content: fatalUtf8Decoder.decode(bytes) };
    } catch {
      return { encoding: "base64", content: Buffer.from(bytes).toString("base64") };
    }
  }
  return { encoding: "base64", content: Buffer.from(bytes).toString("base64") };
}

function encodeContentForRead(
  bytes: Uint8Array,
  contentType: string,
  requestedEncoding: string | null,
): { ok: true; encoding: "utf8" | "base64"; content: string } | { ok: false; response: Response } {
  if (requestedEncoding === "base64") {
    return { ok: true, encoding: "base64", content: Buffer.from(bytes).toString("base64") };
  }
  if (requestedEncoding === "utf8") {
    try {
      return { ok: true, encoding: "utf8", content: fatalUtf8Decoder.decode(bytes) };
    } catch {
      return { ok: false, response: badRequest("document content is not valid utf8") };
    }
  }
  if (requestedEncoding !== null) {
    return { ok: false, response: badRequest("encoding must be 'utf8' or 'base64'") };
  }
  return { ok: true, ...encodeDocumentBytes(bytes, contentType) };
}

type RouteMatch =
  | { kind: "collection"; projectKey: string }
  | { kind: "item"; projectKey: string; documentId: string }
  | { kind: "versions"; projectKey: string; documentId: string }
  | { kind: "doc_tickets"; projectKey: string; documentId: string }
  | { kind: "ticket_docs"; projectKey: string; ticketKey: string }
  | { kind: "ticket_doc_pins"; projectKey: string; ticketKey: string }
  | { kind: "ticket_doc_item"; projectKey: string; ticketKey: string; documentId: string }
  | { kind: "ticket_doc_content"; projectKey: string; ticketKey: string; documentId: string };

function matchRoute(path: string): RouteMatch | "invalid_param" | null {
  const col = COLLECTION_RE.exec(path);
  if (col) {
    const projectKey = decodeParam(col[1] ?? "");
    return projectKey ? { kind: "collection", projectKey } : "invalid_param";
  }
  const item = ITEM_RE.exec(path);
  if (item) {
    const projectKey = decodeParam(item[1] ?? "");
    const documentId = decodeParam(item[2] ?? "");
    return projectKey && documentId ? { kind: "item", projectKey, documentId } : "invalid_param";
  }
  const ver = VERSIONS_RE.exec(path);
  if (ver) {
    const projectKey = decodeParam(ver[1] ?? "");
    const documentId = decodeParam(ver[2] ?? "");
    return projectKey && documentId
      ? { kind: "versions", projectKey, documentId }
      : "invalid_param";
  }
  const docTickets = DOC_TICKETS_RE.exec(path);
  if (docTickets) {
    const projectKey = decodeParam(docTickets[1] ?? "");
    const documentId = decodeParam(docTickets[2] ?? "");
    return projectKey && documentId
      ? { kind: "doc_tickets", projectKey, documentId }
      : "invalid_param";
  }
  const ticketDocs = TICKET_DOCS_RE.exec(path);
  if (ticketDocs) {
    const projectKey = decodeParam(ticketDocs[1] ?? "");
    const ticketKey = decodeParam(ticketDocs[2] ?? "");
    return projectKey && ticketKey
      ? { kind: "ticket_docs", projectKey, ticketKey }
      : "invalid_param";
  }
  const ticketDocPins = TICKET_DOC_PINS_RE.exec(path);
  if (ticketDocPins) {
    const projectKey = decodeParam(ticketDocPins[1] ?? "");
    const ticketKey = decodeParam(ticketDocPins[2] ?? "");
    return projectKey && ticketKey
      ? { kind: "ticket_doc_pins", projectKey, ticketKey }
      : "invalid_param";
  }
  const ticketDocItem = TICKET_DOC_ITEM_RE.exec(path);
  if (ticketDocItem) {
    const projectKey = decodeParam(ticketDocItem[1] ?? "");
    const ticketKey = decodeParam(ticketDocItem[2] ?? "");
    const documentId = decodeParam(ticketDocItem[3] ?? "");
    return projectKey && ticketKey && documentId
      ? { kind: "ticket_doc_item", projectKey, ticketKey, documentId }
      : "invalid_param";
  }
  const ticketDocContent = TICKET_DOC_CONTENT_RE.exec(path);
  if (ticketDocContent) {
    const projectKey = decodeParam(ticketDocContent[1] ?? "");
    const ticketKey = decodeParam(ticketDocContent[2] ?? "");
    const documentId = decodeParam(ticketDocContent[3] ?? "");
    return projectKey && ticketKey && documentId
      ? { kind: "ticket_doc_content", projectKey, ticketKey, documentId }
      : "invalid_param";
  }
  return null;
}

function createKeyedLock() {
  const tails = new Map<string, Promise<void>>();
  return async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    tails.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

export function createDocumentsApi(deps: DocumentsApiDeps): DocumentsApi {
  const { store, auth, objectStore } = deps;
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new Error("maxBytes must be a positive integer");
  }
  const maxJsonBodyBytes = maxBytes * 6 + JSON_ENVELOPE_OVERHEAD_BYTES;
  const withLock = createKeyedLock();

  async function handleList(req: Request, scope: DocumentScope, projectKey: string) {
    const rawPrefix = new URL(req.url).searchParams.get("prefix");
    let prefix: string | undefined;
    if (rawPrefix !== null) {
      const checked = validateListPrefix(rawPrefix);
      if (!checked.ok) return badRequest(checked.message);
      prefix = checked.prefix;
    }
    const documents = store.listDocuments(scope, projectKey, prefix);
    return documents === null ? notFound() : json(200, { documents });
  }

  async function createAndStoreDocument(
    scope: DocumentScope,
    projectKey: string,
    docPath: string,
    data: z.infer<typeof CreateBodySchema>,
    ticketKey?: string,
  ): Promise<Response> {
    const decoded = decodeWritePayload(data, maxBytes);
    if (!decoded.ok) return decoded.response;
    const { bytes, sha256, contentType } = decoded;

    return withLock(`create:${projectKey}:${docPath}`, async () => {
      const prep = store.prepareDocumentCreate(scope, projectKey, docPath);
      if (!prep.ok) return createConflictResponse(prep.reason);
      const key = buildDocumentObjectKey(projectKey, prep.id, 1);
      try {
        await objectStore.put(key, bytes, { contentType });
      } catch (err) {
        return objectStoreUnavailable("put", err);
      }
      const createInput = {
        id: prep.id,
        projectKey,
        path: docPath,
        size: bytes.byteLength,
        sha256,
        contentType,
        sessionId: data.sessionId ?? null,
        ...(data.via !== undefined ? { via: data.via } : {}),
      };
      if (ticketKey !== undefined) {
        let created: ReturnType<GatewayStore["createDocumentForTicket"]>;
        try {
          created = store.createDocumentForTicket(scope, ticketKey, createInput);
        } catch (err) {
          return metadataWriteFailed(key, err);
        }
        if (!created.ok) return createConflictResponse(created.reason);
        return json(201, {
          document: created.document,
          version: created.version,
          link: created.link,
        });
      }
      let created: ReturnType<GatewayStore["createDocument"]>;
      try {
        created = store.createDocument(scope, createInput);
      } catch (err) {
        return metadataWriteFailed(key, err);
      }
      if (!created.ok) return createConflictResponse(created.reason);
      return json(201, { document: created.document, version: created.version });
    });
  }

  async function handleCreate(req: Request, scope: DocumentScope, projectKey: string) {
    const parsedJson = await readBoundedJson(req, maxJsonBodyBytes);
    if (parsedJson === "too_large") return payloadTooLarge(maxBytes);
    if (parsedJson === "invalid") return badRequest("invalid json body");
    const parsed = CreateBodySchema.safeParse(parsedJson.value);
    if (!parsed.success) return badRequest("invalid request body");

    const pathCheck = validateDocumentPath(parsed.data.path);
    if (!pathCheck.ok) return badRequest(pathCheck.message);

    return createAndStoreDocument(scope, projectKey, pathCheck.path, parsed.data);
  }

  async function readVersionContent(
    req: Request,
    document: DocumentRecord,
    version: DocumentVersionRecord,
  ): Promise<
    { ok: true; encoding: "utf8" | "base64"; content: string } | { ok: false; response: Response }
  > {
    const key = buildDocumentObjectKey(document.projectKey, document.id, version.version);
    let bytes: Uint8Array | null;
    try {
      bytes = await objectStore.get(key);
    } catch (err) {
      return { ok: false, response: objectStoreUnavailable("get", err) };
    }
    if (bytes === null) {
      return {
        ok: false,
        response: json(503, {
          error: "object_store_unavailable",
          message: "document content missing from object store",
        }),
      };
    }
    return encodeContentForRead(
      bytes,
      version.contentType,
      new URL(req.url).searchParams.get("encoding"),
    );
  }

  async function handleRead(
    req: Request,
    scope: DocumentScope,
    projectKey: string,
    documentId: string,
  ) {
    const params = new URL(req.url).searchParams;
    const rawVersion = params.get("version");
    let versionNum: number | undefined;
    if (rawVersion !== null) {
      if (!POSITIVE_INT_RE.test(rawVersion)) {
        return badRequest("version must be a positive integer");
      }
      versionNum = Number(rawVersion);
    }
    const found = store.getDocumentVersion(scope, documentId, {
      projectKey,
      ...(versionNum !== undefined ? { version: versionNum } : {}),
    });
    if (!found) return notFound();

    const encoded = await readVersionContent(req, found.document, found.version);
    if (!encoded.ok) return encoded.response;
    return json(200, {
      document: found.document,
      version: found.version,
      encoding: encoded.encoding,
      content: encoded.content,
    });
  }

  async function handleListVersions(scope: DocumentScope, projectKey: string, documentId: string) {
    const versions = store.listDocumentVersions(scope, documentId, projectKey);
    return versions === null ? notFound() : json(200, { versions });
  }

  async function handleAppendVersion(
    req: Request,
    scope: DocumentScope,
    projectKey: string,
    documentId: string,
  ) {
    const parsedJson = await readBoundedJson(req, maxJsonBodyBytes);
    if (parsedJson === "too_large") return payloadTooLarge(maxBytes);
    if (parsedJson === "invalid") return badRequest("invalid json body");
    const parsed = AppendVersionBodySchema.safeParse(parsedJson.value);
    if (!parsed.success) return badRequest("invalid request body");

    const decoded = decodeWritePayload(parsed.data, maxBytes);
    if (!decoded.ok) return decoded.response;
    const { bytes, sha256, contentType } = decoded;

    return withLock(`doc:${projectKey}:${documentId}`, async () => {
      const prep = store.prepareDocumentVersion(
        scope,
        documentId,
        parsed.data.baseVersion,
        projectKey,
      );
      if (!prep.ok) {
        return prep.reason === "conflict"
          ? json(409, { error: "version_conflict", latestVersion: prep.latestVersion })
          : notFound();
      }
      const key = buildDocumentObjectKey(
        prep.document.projectKey,
        prep.document.id,
        prep.nextVersion,
      );
      try {
        await objectStore.put(key, bytes, { contentType });
      } catch (err) {
        return objectStoreUnavailable("put", err);
      }
      let appended: ReturnType<GatewayStore["appendDocumentVersion"]>;
      try {
        appended = store.appendDocumentVersion(scope, {
          documentId: prep.document.id,
          projectKey: prep.document.projectKey,
          baseVersion: parsed.data.baseVersion,
          size: bytes.byteLength,
          sha256,
          contentType,
          sessionId: parsed.data.sessionId ?? null,
          ...(parsed.data.via !== undefined ? { via: parsed.data.via } : {}),
        });
      } catch (err) {
        return metadataWriteFailed(key, err);
      }
      if (!appended.ok) {
        return appended.reason === "conflict"
          ? json(409, { error: "version_conflict", latestVersion: appended.latestVersion })
          : notFound();
      }
      return json(201, { document: appended.document, version: appended.version });
    });
  }

  async function handleListTicketDocuments(
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
  ) {
    const checked = validateTicketKey(ticketKey);
    if (!checked.ok) return badRequest(checked.message);
    const documents = store.listTicketDocuments(scope, projectKey, checked.ticketKey);
    return documents === null ? notFound() : json(200, { documents });
  }

  async function handlePostTicketDocument(
    req: Request,
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
  ) {
    const checked = validateTicketKey(ticketKey);
    if (!checked.ok) return badRequest(checked.message);
    const parsedJson = await readBoundedJson(req, maxJsonBodyBytes);
    if (parsedJson === "too_large") return payloadTooLarge(maxBytes);
    if (parsedJson === "invalid") return badRequest("invalid json body");
    const body = parsedJson.value;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return badRequest("invalid request body");
    }
    const hasDocId = "documentId" in body;
    const hasCreateFields = "path" in body || "content" in body;
    if (hasDocId && hasCreateFields) return badRequest("invalid request body");
    if (hasCreateFields) {
      const parsed = CreateBodySchema.safeParse(body);
      if (!parsed.success) return badRequest("invalid request body");
      const pathCheck = normalizeTicketDocumentPath(checked.ticketKey, parsed.data.path);
      if (!pathCheck.ok) return badRequest(pathCheck.message);
      return createAndStoreDocument(
        scope,
        projectKey,
        pathCheck.path,
        parsed.data,
        checked.ticketKey,
      );
    }
    const parsed = AttachTicketDocumentBodySchema.safeParse(body);
    if (!parsed.success) return badRequest("invalid request body");
    const attached = store.attachDocumentToTicket(
      scope,
      projectKey,
      checked.ticketKey,
      parsed.data.documentId,
    );
    if (!attached.ok) return notFound();
    return json(attached.created ? 201 : 200, {
      link: attached.link,
      document: attached.document,
    });
  }

  async function handleDetachTicketDocument(
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
    documentId: string,
  ) {
    const checked = validateTicketKey(ticketKey);
    if (!checked.ok) return badRequest(checked.message);
    const detached = store.detachDocumentFromTicket(
      scope,
      projectKey,
      checked.ticketKey,
      documentId,
    );
    return detached.ok ? json(200, { detached: detached.detached }) : notFound();
  }

  async function handleListDocumentTickets(
    scope: DocumentScope,
    projectKey: string,
    documentId: string,
  ) {
    const tickets = store.listDocumentTickets(scope, projectKey, documentId);
    return tickets === null ? notFound() : json(200, { tickets });
  }

  async function handleListTicketDocumentPins(
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
  ) {
    const checked = validateTicketKey(ticketKey);
    if (!checked.ok) return badRequest(checked.message);
    const pins = store.listTicketDocumentPins(scope, projectKey, checked.ticketKey);
    return pins === null ? notFound() : json(200, { pins });
  }

  async function handlePinTicketDocuments(
    req: Request,
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
  ) {
    const checked = validateTicketKey(ticketKey);
    if (!checked.ok) return badRequest(checked.message);
    const parsedJson = await readBoundedJson(req, maxJsonBodyBytes);
    if (parsedJson === "too_large") return payloadTooLarge(maxBytes);
    if (parsedJson === "invalid") return badRequest("invalid json body");
    const parsed = PinTicketDocumentsBodySchema.safeParse(parsedJson.value);
    if (!parsed.success) return badRequest("invalid request body");
    if (parsed.data.pins) {
      const seen = new Set<string>();
      for (const pin of parsed.data.pins) {
        if (seen.has(pin.documentId)) return badRequest("duplicate documentId in pins");
        seen.add(pin.documentId);
      }
    }
    const pinned = store.pinTicketDocuments(scope, projectKey, checked.ticketKey, parsed.data.pins);
    if (!pinned.ok) {
      if (pinned.reason === "not_linked") {
        return json(409, { error: "document_not_linked", documentId: pinned.documentId });
      }
      if (pinned.reason === "version_not_found") {
        return json(404, {
          error: "version_not_found",
          documentId: pinned.documentId,
          version: pinned.version,
        });
      }
      return notFound();
    }
    return json(200, { pins: pinned.pins });
  }

  async function handleReleaseTicketDocumentPins(
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
  ) {
    const checked = validateTicketKey(ticketKey);
    if (!checked.ok) return badRequest(checked.message);
    const released = store.releaseTicketDocumentPins(scope, projectKey, checked.ticketKey);
    return released.ok ? json(200, { released: released.released }) : notFound();
  }

  async function handleReadTicketDocumentContent(
    req: Request,
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
    documentId: string,
  ) {
    const checked = validateTicketKey(ticketKey);
    if (!checked.ok) return badRequest(checked.message);
    const rawVersion = new URL(req.url).searchParams.get("version");
    let versionNum: number | undefined;
    if (rawVersion !== null) {
      if (!POSITIVE_INT_RE.test(rawVersion)) {
        return badRequest("version must be a positive integer");
      }
      versionNum = Number(rawVersion);
    }
    const found = store.getTicketPinnedDocumentVersion(
      scope,
      projectKey,
      checked.ticketKey,
      documentId,
      versionNum,
    );
    if (!found.ok) {
      if (found.reason === "version_not_found") {
        return json(404, {
          error: "version_not_found",
          documentId: found.documentId,
          version: found.version,
          message: `pinned version ${found.version} not found for document ${found.documentId}`,
        });
      }
      return notFound();
    }
    const encoded = await readVersionContent(req, found.document, found.version);
    if (!encoded.ok) return encoded.response;
    return json(200, {
      pin: found.pin,
      document: found.document,
      version: found.version,
      encoding: encoded.encoding,
      content: encoded.content,
    });
  }

  return {
    async handle(req, path) {
      const route = matchRoute(path);
      if (route === null) return null;
      const ctx = requireAuth(req, auth, { allowWebCookie: req.method === "GET" });
      if (ctx instanceof Response) return ctx;
      if (ctx.scopes?.some(isPrivilegedLoopScope)) return forbidden();
      if (route === "invalid_param") return badRequest("invalid path parameter");

      const scope = buildProjectScope(store, ctx.user);

      if (route.kind === "collection") {
        if (req.method === "GET") return handleList(req, scope, route.projectKey);
        if (req.method === "POST") return handleCreate(req, scope, route.projectKey);
        return badMethod("GET, POST");
      }
      if (route.kind === "item") {
        if (req.method === "GET") return handleRead(req, scope, route.projectKey, route.documentId);
        return badMethod("GET");
      }
      if (route.kind === "versions") {
        if (req.method === "GET") {
          return handleListVersions(scope, route.projectKey, route.documentId);
        }
        if (req.method === "POST") {
          return handleAppendVersion(req, scope, route.projectKey, route.documentId);
        }
        return badMethod("GET, POST");
      }
      if (route.kind === "doc_tickets") {
        if (req.method === "GET") {
          return handleListDocumentTickets(scope, route.projectKey, route.documentId);
        }
        return badMethod("GET");
      }
      if (route.kind === "ticket_docs") {
        if (req.method === "GET") {
          return handleListTicketDocuments(scope, route.projectKey, route.ticketKey);
        }
        if (req.method === "POST") {
          return handlePostTicketDocument(req, scope, route.projectKey, route.ticketKey);
        }
        return badMethod("GET, POST");
      }
      if (route.kind === "ticket_doc_pins") {
        if (req.method === "GET") {
          return handleListTicketDocumentPins(scope, route.projectKey, route.ticketKey);
        }
        if (req.method === "POST") {
          return handlePinTicketDocuments(req, scope, route.projectKey, route.ticketKey);
        }
        if (req.method === "DELETE") {
          return handleReleaseTicketDocumentPins(scope, route.projectKey, route.ticketKey);
        }
        return badMethod("GET, POST, DELETE");
      }
      if (route.kind === "ticket_doc_content") {
        if (req.method === "GET") {
          return handleReadTicketDocumentContent(
            req,
            scope,
            route.projectKey,
            route.ticketKey,
            route.documentId,
          );
        }
        return badMethod("GET");
      }
      if (req.method === "DELETE") {
        return handleDetachTicketDocument(
          scope,
          route.projectKey,
          route.ticketKey,
          route.documentId,
        );
      }
      return badMethod("DELETE");
    },
  };
}
