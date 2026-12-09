import { createHash, randomBytes } from "node:crypto";
import {
  type DocumentProjectResolver,
  normalizeGatewayBaseUrl,
  type ProjectResolution,
} from "./documents/project-resolver.ts";
import {
  type CreateDocumentInput,
  DEFAULT_DOCUMENT_MAX_BYTES,
  DOCUMENT_TITLE_MAX_LENGTH,
  type DocumentListEntry,
  type DocumentSnapshot,
  type DocumentStore,
  DocumentStoreError,
  type DocumentSummary,
  type DocumentVersionInfo,
  type ReadDocumentInput,
  type UpdateDocumentInput,
} from "./documents/store.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_CREATE_COLLISION_RETRIES = 3;
const MAX_PATH_SEGMENT_LENGTH = 120;
const MAX_PROJECT_CACHE_ENTRIES = 1_000;
const MAX_EXTRA_PROJECT_PROBES = 5;

const setBounded = <V>(
  map: Map<string, V>,
  key: string,
  value: V,
  limit = MAX_PROJECT_CACHE_ENTRIES,
): void => {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
};

const GATEWAY_DOCS_API = {
  collectionPath: (projectKey: string) =>
    `/v1/projects/${encodeURIComponent(projectKey)}/documents`,
  itemPath: (projectKey: string, documentId: string) =>
    `/v1/projects/${encodeURIComponent(projectKey)}/documents/${encodeURIComponent(documentId)}`,
  versionsPath: (projectKey: string, documentId: string) =>
    `/v1/projects/${encodeURIComponent(projectKey)}/documents/${encodeURIComponent(documentId)}/versions`,
  contentType: "text/markdown; charset=utf-8",
  encoding: "utf8",
  via: "daemon",
} as const;

type GatewayDocumentRecord = {
  id: string;
  projectKey: string;
  path: string;
  createdBy: string;
  createdAt: string;
  latestVersion: number;
  updatedAt?: string;
};

export type CloudDocumentVersion = {
  documentId: string;
  version: number;
  size: number;
  sha256: string;
  contentType: string;
  createdBy: string;
  sessionId: string | null;
  createdAt: string;
  via: string;
};

type GatewayWriteResponse = {
  document: GatewayDocumentRecord;
  version: CloudDocumentVersion;
};

type GatewayReadResponse = {
  document: GatewayDocumentRecord;
  version: CloudDocumentVersion;
  encoding: "utf8" | "base64";
  content: string;
};

type GatewayVersionsResponse = {
  versions: CloudDocumentVersion[];
};

type GatewayErrorBody = {
  error?: string;
  message?: string;
  latestVersion?: number;
  maxBytes?: number;
};

export type DocumentProjectEntry = {
  documentId: string;
  projectKey: string;
  updatedAt: number;
};

export type DocumentProjectStore = {
  get: (documentId: string) => string | undefined;
  set: (documentId: string, projectKey: string) => void;
  delete?: (documentId: string) => void;
  list?: () => readonly DocumentProjectEntry[];
  clear?: () => void;
};

export type CloudDocumentStoreOptions = {
  baseUrl: string | (() => string | undefined | Promise<string | undefined>);
  getToken: () => string | undefined | Promise<string | undefined>;
  projectKey?: string | (() => string | undefined | Promise<string | undefined>);
  projectResolver?: Pick<DocumentProjectResolver, "resolve"> &
    Partial<Pick<DocumentProjectResolver, "listProjects" | "resolveOutcome" | "forgetSession">>;
  resolveSessionCwd?: (sessionId: string) => string | undefined;
  documentProjects?: DocumentProjectStore;
  maxDocumentProjects?: number;
  maxContentBytes?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
};

type CachedDocMeta = {
  title: string;
  path: string;
  createdBySessionId: string;
};

const redactToken = (text: string, token: string | undefined): string => {
  if (!token) return text;
  return text.split(token).join("[redacted]");
};

const isUnsafePathChar = (code: number): boolean =>
  code <= 0x1f || code === 0x7f || code === 0x2f || code === 0x5c;

const sanitizeSegment = (raw: string, fallback: string): string => {
  let out = "";
  let prevDash = false;
  for (let i = 0; i < raw.length; i++) {
    if (isUnsafePathChar(raw.charCodeAt(i))) {
      if (!prevDash) {
        out += "-";
        prevDash = true;
      }
    } else {
      out += raw[i];
      prevDash = false;
    }
  }
  const cleaned = out
    .trim()
    .replace(/^\.+/, "")
    .replace(/\s+/g, " ")
    .slice(0, MAX_PATH_SEGMENT_LENGTH)
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned;
};

const titleHash = (title: string): string =>
  createHash("sha256").update(title, "utf8").digest("hex").slice(0, 8);

const buildDocumentPath = (sessionId: string, title: string, suffix?: string): string => {
  const safeSession = sanitizeSegment(sessionId, "session");
  const safeTitle = sanitizeSegment(title, "document").replace(/\.md$/i, "") || "document";
  const hash = titleHash(title);
  const filename = suffix ? `${safeTitle}.${hash}.${suffix}.md` : `${safeTitle}.${hash}.md`;
  return `sessions/${safeSession}/${filename}`;
};

const titleFromPath = (path: string, fallbackId: string): string => {
  const base = path.split("/").pop() ?? path;
  const withoutExt = base.replace(/\.md$/i, "");
  const withoutSuffix = withoutExt.replace(/\.[0-9a-f]{8}(?:\.[0-9a-f]{8})?$/, "");
  const raw = (withoutSuffix || withoutExt || base).trim();
  return (raw || fallbackId).slice(0, DOCUMENT_TITLE_MAX_LENGTH);
};

const normalizeBaseUrl = (raw: string): string => {
  const normalized = normalizeGatewayBaseUrl(raw);
  if (!normalized) {
    throw new DocumentStoreError("unavailable", "Invalid cloud gateway URL");
  }
  return normalized;
};

const parseErrorBody = async (res: Response): Promise<GatewayErrorBody> => {
  try {
    const raw = (await res.json()) as unknown;
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      return raw as GatewayErrorBody;
    }
  } catch {}
  return {};
};

const isDocumentRecord = (value: unknown): value is GatewayDocumentRecord => {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.path === "string" &&
    typeof v.createdAt === "string" &&
    typeof v.latestVersion === "number"
  );
};

const isVersionRecord = (value: unknown): value is CloudDocumentVersion => {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.documentId === "string" &&
    typeof v.version === "number" &&
    typeof v.size === "number" &&
    typeof v.sha256 === "string" &&
    typeof v.contentType === "string" &&
    typeof v.createdBy === "string" &&
    (v.sessionId === null || typeof v.sessionId === "string") &&
    typeof v.createdAt === "string" &&
    typeof v.via === "string"
  );
};

export class CloudDocumentStore implements DocumentStore {
  readonly maxContentBytes: number;
  readonly #baseUrl: CloudDocumentStoreOptions["baseUrl"];
  readonly #getToken: CloudDocumentStoreOptions["getToken"];
  readonly #projectKey: CloudDocumentStoreOptions["projectKey"];
  readonly #projectResolver: CloudDocumentStoreOptions["projectResolver"];
  readonly #resolveSessionCwd: CloudDocumentStoreOptions["resolveSessionCwd"];
  readonly #documentProjects: DocumentProjectStore | undefined;
  readonly #maxDocumentProjects: number;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #metaCache = new Map<string, CachedDocMeta>();
  readonly #sessionProjects = new Map<string, string>();
  readonly #docProjects = new Map<string, { projectKey: string; touch: number }>();
  readonly #pendingSessionResolves = new Map<string, Set<symbol>>();
  #docTouchSeq = 0;
  #cacheGen = 0;

  constructor(options: CloudDocumentStoreOptions) {
    this.maxContentBytes = options.maxContentBytes ?? DEFAULT_DOCUMENT_MAX_BYTES;
    this.#baseUrl = options.baseUrl;
    this.#getToken = options.getToken;
    this.#projectKey = options.projectKey;
    this.#projectResolver = options.projectResolver;
    this.#resolveSessionCwd = options.resolveSessionCwd;
    this.#documentProjects = options.documentProjects;
    this.#maxDocumentProjects = Math.max(
      1,
      Math.floor(options.maxDocumentProjects ?? MAX_PROJECT_CACHE_ENTRIES),
    );
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  clearCache(options?: { clearPersisted?: boolean }): void {
    this.#cacheGen += 1;
    this.#sessionProjects.clear();
    this.#docProjects.clear();
    this.#pendingSessionResolves.clear();
    if (options?.clearPersisted) {
      this.#documentProjects?.clear?.();
    }
  }

  forgetSession(sessionId: string): void {
    this.#sessionProjects.delete(sessionId);
    this.#pendingSessionResolves.delete(sessionId);
    this.#projectResolver?.forgetSession?.(sessionId);
  }

  async resolveOutcomeForSession(sessionId: string, cwd?: string): Promise<ProjectResolution> {
    return this.#resolveProjectOutcome(sessionId, cwd);
  }

  async resolveProjectForSession(sessionId: string, cwd?: string): Promise<string | undefined> {
    const outcome = await this.#resolveProjectOutcome(sessionId, cwd);
    return outcome.status === "resolved" ? outcome.projectKey : undefined;
  }

  async create(input: CreateDocumentInput): Promise<DocumentSummary> {
    this.#assertSize(input.content);
    await this.#resolveConnection();
    const explicitProjectKey = input.projectKey?.trim();
    let projectKey: string;
    if (explicitProjectKey) {
      if (!(await this.#canListProject(explicitProjectKey))) {
        throw new DocumentStoreError(
          "forbidden",
          `Project ${explicitProjectKey} is not accessible for document creation`,
        );
      }
      projectKey = explicitProjectKey;
    } else {
      projectKey = await this.#resolveProjectKey(input.sessionId, input.cwd);
    }
    const path = GATEWAY_DOCS_API.collectionPath(projectKey);
    const explicitPath = input.path;

    for (let attempt = 0; attempt <= MAX_CREATE_COLLISION_RETRIES; attempt++) {
      const suffix = attempt === 0 ? undefined : randomBytes(4).toString("hex");
      const docPath = explicitPath ?? buildDocumentPath(input.sessionId, input.title, suffix);
      const res = await this.#send("POST", path, {
        path: docPath,
        content: input.content,
        encoding: GATEWAY_DOCS_API.encoding,
        contentType: GATEWAY_DOCS_API.contentType,
        sessionId: input.sessionId,
        via: GATEWAY_DOCS_API.via,
      });

      if (res.status === 409) {
        const errBody = await parseErrorBody(res);
        if (explicitPath !== undefined) {
          if (errBody.error === "document_exists" || errBody.error === "path_conflict") {
            throw new DocumentStoreError(
              "version_conflict",
              `Document already exists at path ${explicitPath}`,
            );
          }
          throw this.#mapHttpError(res.status, errBody, res.token);
        }
        if (attempt < MAX_CREATE_COLLISION_RETRIES) {
          if (errBody.error === "document_exists" || errBody.error === "path_conflict") {
            continue;
          }
          throw this.#mapHttpError(res.status, errBody, res.token);
        }
      }

      const data = await this.#expectJson<GatewayWriteResponse>(res);
      if (!isDocumentRecord(data.document) || !isVersionRecord(data.version)) {
        throw new DocumentStoreError(
          "unavailable",
          "Cloud document service returned an invalid create response",
        );
      }
      this.#rememberDocumentProject(data.document.id, projectKey);
      this.#metaCache.set(this.#cacheKey(res.baseUrl, projectKey, data.document.id), {
        title: input.title,
        path: data.document.path,
        createdBySessionId: input.sessionId,
      });
      return {
        documentId: data.document.id,
        title: input.title,
        version: data.version.version,
      };
    }

    throw new DocumentStoreError("unavailable", "Failed to allocate a unique cloud document path");
  }

  async update(input: UpdateDocumentInput): Promise<DocumentSummary> {
    this.#assertSize(input.content);
    const { baseUrl } = await this.#resolveConnection();
    const projectKey = await this.#resolveProjectKey(input.sessionId, input.cwd, input.documentId);
    const createdBySessionId = await this.#resolveCreatedBySessionId(
      baseUrl,
      projectKey,
      input.documentId,
    );
    if (createdBySessionId !== input.sessionId) {
      throw new DocumentStoreError(
        "forbidden",
        `Document ${input.documentId} was created by another session`,
      );
    }
    const path = GATEWAY_DOCS_API.versionsPath(projectKey, input.documentId);
    const res = await this.#send("POST", path, {
      baseVersion: input.baseVersion,
      content: input.content,
      encoding: GATEWAY_DOCS_API.encoding,
      contentType: GATEWAY_DOCS_API.contentType,
      sessionId: input.sessionId,
      via: GATEWAY_DOCS_API.via,
    });
    const data = await this.#expectJson<GatewayWriteResponse>(res);
    if (!isDocumentRecord(data.document) || !isVersionRecord(data.version)) {
      throw new DocumentStoreError(
        "unavailable",
        "Cloud document service returned an invalid update response",
      );
    }
    this.#rememberDocumentProject(data.document.id, projectKey);
    const key = this.#cacheKey(res.baseUrl, projectKey, data.document.id);
    const title =
      this.#metaCache.get(key)?.title ?? titleFromPath(data.document.path, data.document.id);
    if (!this.#metaCache.has(key)) {
      this.#metaCache.set(key, { title, path: data.document.path, createdBySessionId });
    }
    return {
      documentId: data.document.id,
      title,
      version: data.version.version,
    };
  }

  async read(input: ReadDocumentInput): Promise<DocumentSnapshot> {
    if (input.version !== undefined && (!Number.isInteger(input.version) || input.version < 1)) {
      throw new DocumentStoreError(
        "not_found",
        `Document ${input.documentId} has no version ${input.version}`,
      );
    }
    await this.#resolveConnection();
    const query = new URLSearchParams({ encoding: GATEWAY_DOCS_API.encoding });
    if (input.version !== undefined) query.set("version", String(input.version));
    const {
      projectKey,
      result: { data, baseUrl },
    } = await this.#withDocumentProject(
      {
        documentId: input.documentId,
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      },
      async (candidateProjectKey) => {
        const path = `${GATEWAY_DOCS_API.itemPath(candidateProjectKey, input.documentId)}?${query.toString()}`;
        const res = await this.#send("GET", path);
        const parsed = await this.#expectJson<GatewayReadResponse>(res);
        return { data: parsed, baseUrl: res.baseUrl };
      },
    );
    if (
      !isDocumentRecord(data.document) ||
      !isVersionRecord(data.version) ||
      typeof data.content !== "string"
    ) {
      throw new DocumentStoreError(
        "unavailable",
        "Cloud document service returned an invalid read response",
      );
    }
    const content =
      data.encoding === "base64"
        ? Buffer.from(data.content, "base64").toString("utf8")
        : data.content;
    this.#rememberDocumentProject(data.document.id, projectKey);
    const key = this.#cacheKey(baseUrl, projectKey, data.document.id);
    const cached = this.#metaCache.get(key);
    const title = cached?.title ?? titleFromPath(data.document.path, data.document.id);
    let createdBySessionId = cached?.createdBySessionId;
    if (createdBySessionId === undefined) {
      if (input.sessionId !== undefined || data.version.version === 1) {
        createdBySessionId = await this.#resolveCreatedBySessionId(
          baseUrl,
          projectKey,
          data.document.id,
          data.version,
        );
        this.#metaCache.set(key, { title, path: data.document.path, createdBySessionId });
      } else {
        createdBySessionId = "";
      }
    }
    if (input.sessionId !== undefined && createdBySessionId !== input.sessionId) {
      throw new DocumentStoreError(
        "forbidden",
        `Document ${input.documentId} was created by another session`,
      );
    }
    const updatedAt =
      typeof data.document.updatedAt === "string" && data.document.updatedAt.trim().length > 0
        ? data.document.updatedAt
        : data.version.createdAt;
    return {
      documentId: data.document.id,
      title,
      version: data.version.version,
      content,
      createdBySessionId,
      projectKey: data.document.projectKey?.trim() || projectKey,
      path: data.document.path,
      latestVersion: data.document.latestVersion,
      updatedAt,
    };
  }

  async list(projectKey: string): Promise<DocumentListEntry[]> {
    const trimmed = projectKey.trim();
    if (!trimmed) {
      throw new DocumentStoreError("not_found", "Project key is required");
    }
    await this.#resolveConnection();
    if (!(await this.#canListProject(trimmed))) {
      return [];
    }
    const path = GATEWAY_DOCS_API.collectionPath(trimmed);
    const res = await this.#send("GET", path);
    const data = await this.#expectJson<{ documents?: unknown }>(res);
    if (!Array.isArray(data.documents) || !data.documents.every(isDocumentRecord)) {
      throw new DocumentStoreError(
        "unavailable",
        "Cloud document service returned an invalid list response",
      );
    }
    let wroteMapping = false;
    const batchIds = new Set<string>();
    for (const doc of data.documents) {
      batchIds.add(doc.id);
      if (this.#rememberDocumentProject(doc.id, trimmed, { prune: false })) {
        wroteMapping = true;
      }
    }
    if (wroteMapping) {
      this.#prunePersistedDocumentProjects(batchIds);
    }
    const entries = await Promise.all(
      data.documents.map(async (doc) => {
        const updatedAt = await this.#resolveUpdatedAt(doc, trimmed);
        return {
          documentId: doc.id,
          title:
            this.#metaCache.get(this.#cacheKey(res.baseUrl, trimmed, doc.id))?.title ??
            titleFromPath(doc.path, doc.id),
          path: doc.path,
          latestVersion: doc.latestVersion,
          updatedAt,
        };
      }),
    );
    return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async versions(documentId: string): Promise<DocumentVersionInfo[]> {
    const { baseUrl } = await this.#resolveConnection();
    const { projectKey, result: list } = await this.#withDocumentProject({ documentId }, (key) =>
      this.#fetchVersions(key, documentId),
    );
    this.#rememberDocumentProject(documentId, projectKey);
    const cachedPath = this.#metaCache.get(this.#cacheKey(baseUrl, projectKey, documentId))?.path;
    return list.map((v) => ({
      documentId: v.documentId,
      version: v.version,
      createdAt: v.createdAt,
      ...(cachedPath ? { path: cachedPath } : {}),
    }));
  }

  async listVersions(
    documentId: string,
    options?: { sessionId?: string; cwd?: string },
  ): Promise<CloudDocumentVersion[]> {
    await this.#resolveConnection();
    const { projectKey, result } = await this.#withDocumentProject(
      {
        documentId,
        ...(options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
      },
      (key) => this.#fetchVersions(key, documentId),
    );
    this.#rememberDocumentProject(documentId, projectKey);
    return result;
  }

  async #fetchVersions(projectKey: string, documentId: string): Promise<CloudDocumentVersion[]> {
    const path = GATEWAY_DOCS_API.versionsPath(projectKey, documentId);
    const res = await this.#send("GET", path);
    const data = await this.#expectJson<GatewayVersionsResponse>(res);
    if (!Array.isArray(data.versions) || !data.versions.every(isVersionRecord)) {
      throw new DocumentStoreError(
        "unavailable",
        "Cloud document service returned an invalid versions response",
      );
    }
    return data.versions;
  }

  #assertSize(content: string): void {
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > this.maxContentBytes) {
      throw new DocumentStoreError(
        "too_large",
        `Document content (${bytes} bytes) exceeds the ${this.maxContentBytes}-byte limit`,
      );
    }
  }

  #cacheKey(baseUrl: string, projectKey: string, documentId: string): string {
    return `${baseUrl}\0${projectKey}\0${documentId}`;
  }

  async #resolveUpdatedAt(doc: GatewayDocumentRecord, projectKey: string): Promise<string> {
    if (typeof doc.updatedAt === "string" && doc.updatedAt.trim().length > 0) {
      return doc.updatedAt;
    }
    if (doc.latestVersion <= 1) {
      return doc.createdAt;
    }
    const versions = await this.#fetchVersions(projectKey, doc.id);
    const latest =
      versions.find((v) => v.version === doc.latestVersion) ??
      versions.reduce<CloudDocumentVersion | undefined>(
        (best, v) => (!best || v.version > best.version ? v : best),
        undefined,
      );
    return latest?.createdAt ?? doc.createdAt;
  }

  async #resolveCreatedBySessionId(
    baseUrl: string,
    projectKey: string,
    documentId: string,
    knownVersion?: CloudDocumentVersion,
  ): Promise<string> {
    const cached = this.#metaCache.get(this.#cacheKey(baseUrl, projectKey, documentId));
    if (cached) return cached.createdBySessionId;
    if (knownVersion && knownVersion.version === 1) {
      return knownVersion.sessionId ?? "";
    }
    const versions = await this.#fetchVersions(projectKey, documentId);
    const v1 = versions.find((v) => v.version === 1);
    return v1?.sessionId ?? "";
  }

  #lookupDocumentProject(documentId: string): string | undefined {
    const cached = this.#docProjects.get(documentId)?.projectKey;
    const projectKey = cached ?? this.#documentProjects?.get(documentId)?.trim();
    if (!projectKey) return undefined;
    this.#docTouchSeq += 1;
    setBounded(
      this.#docProjects,
      documentId,
      { projectKey, touch: this.#docTouchSeq },
      this.#maxDocumentProjects,
    );
    return projectKey;
  }

  #rememberDocumentProject(
    documentId: string,
    projectKey: string,
    options?: { prune?: boolean },
  ): boolean {
    const store = this.#documentProjects;
    if (
      store
        ? store.get(documentId)?.trim() === projectKey
        : this.#docProjects.get(documentId)?.projectKey === projectKey
    ) {
      return false;
    }
    this.#docTouchSeq += 1;
    setBounded(
      this.#docProjects,
      documentId,
      { projectKey, touch: this.#docTouchSeq },
      this.#maxDocumentProjects,
    );
    if (!store) return false;
    store.set(documentId, projectKey);
    if (options?.prune !== false) {
      this.#prunePersistedDocumentProjects(new Set([documentId]));
    }
    return true;
  }

  #prunePersistedDocumentProjects(keepIds?: ReadonlySet<string>): void {
    const store = this.#documentProjects;
    if (!store?.list || !store.delete) return;
    const entries = store.list();
    const excess = entries.length - this.#maxDocumentProjects;
    if (excess <= 0) return;
    const sorted = [...entries].sort((a, b) => {
      const touchA = this.#docProjects.get(a.documentId)?.touch ?? 0;
      const touchB = this.#docProjects.get(b.documentId)?.touch ?? 0;
      if (touchA !== touchB) return touchA - touchB;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
      const keepA = keepIds?.has(a.documentId) ? 1 : 0;
      const keepB = keepIds?.has(b.documentId) ? 1 : 0;
      if (keepA !== keepB) return keepA - keepB;
      return a.documentId.localeCompare(b.documentId);
    });
    for (let i = 0; i < excess; i++) {
      const victim = sorted[i];
      if (!victim) break;
      store.delete(victim.documentId);
      this.#docProjects.delete(victim.documentId);
    }
  }

  async #withDocumentProject<T>(
    input: { sessionId?: string; cwd?: string; documentId: string },
    run: (projectKey: string) => Promise<T>,
  ): Promise<{ projectKey: string; result: T }> {
    const known = this.#lookupDocumentProject(input.documentId);
    if (known !== undefined) {
      return { projectKey: known, result: await run(known) };
    }

    const primary = await this.#resolveProjectOutcome(input.sessionId, input.cwd);
    const tried = new Set<string>();
    let lastMiss: DocumentStoreError | undefined;

    const tryProject = async (key: string): Promise<{ ok: true; result: T } | { ok: false }> => {
      tried.add(key);
      try {
        return { ok: true, result: await run(key) };
      } catch (err) {
        if (
          err instanceof DocumentStoreError &&
          (err.code === "not_found" || err.code === "forbidden")
        ) {
          if (!lastMiss || err.code === "not_found") lastMiss = err;
          return { ok: false };
        }
        throw err;
      }
    };

    if (primary.status === "resolved") {
      const attempt = await tryProject(primary.projectKey);
      if (attempt.ok) return { projectKey: primary.projectKey, result: attempt.result };
    }

    if (input.sessionId !== undefined) {
      const fallback = await this.#resolveFallbackProjectKey();
      if (fallback && !tried.has(fallback)) {
        const attempt = await tryProject(fallback);
        if (attempt.ok) return { projectKey: fallback, result: attempt.result };
      }
    } else if (this.#projectResolver?.listProjects) {
      const projects = await this.#projectResolver.listProjects();
      let probes = 0;
      for (const project of projects) {
        if (probes >= MAX_EXTRA_PROJECT_PROBES) break;
        const key = project.key.trim();
        if (!key || tried.has(key)) continue;
        probes += 1;
        const attempt = await tryProject(key);
        if (attempt.ok) return { projectKey: key, result: attempt.result };
      }
    }

    if (lastMiss) throw lastMiss;
    throw new DocumentStoreError(
      "unavailable",
      primary.status === "unavailable"
        ? primary.reason
        : "Cloud document project is not configured; match a repository project or set documents.projectKey in daemon config",
    );
  }

  async #resolveFallbackProjectKey(): Promise<string | undefined> {
    if (this.#projectResolver) {
      const candidate = (await this.#projectResolver.resolve({}))?.trim();
      if (candidate) return candidate;
    }
    if (this.#projectKey !== undefined) {
      const raw =
        typeof this.#projectKey === "function" ? await this.#projectKey() : this.#projectKey;
      const trimmed = raw?.trim();
      if (trimmed) return trimmed;
    }
    return undefined;
  }

  async #canListProject(projectKey: string): Promise<boolean> {
    const fallback = await this.#resolveFallbackProjectKey();
    if (fallback === projectKey) return true;
    if (this.#projectResolver?.listProjects) {
      const projects = await this.#projectResolver.listProjects();
      if (projects.some((p) => p.key.trim() === projectKey)) {
        return true;
      }
    }
    return false;
  }

  async #resolveProjectOutcome(
    sessionId?: string,
    cwd?: string,
    documentId?: string,
  ): Promise<ProjectResolution> {
    if (documentId !== undefined) {
      const known = this.#lookupDocumentProject(documentId);
      if (known !== undefined) {
        return { status: "resolved", projectKey: known, source: "repo" };
      }
    }

    if (sessionId !== undefined) {
      const cached = this.#sessionProjects.get(sessionId);
      if (cached !== undefined) {
        return { status: "resolved", projectKey: cached, source: "repo" };
      }
    }

    const gen = this.#cacheGen;
    let resolveToken: symbol | undefined;
    if (sessionId !== undefined) {
      resolveToken = Symbol();
      let set = this.#pendingSessionResolves.get(sessionId);
      if (!set) {
        set = new Set();
        this.#pendingSessionResolves.set(sessionId, set);
      }
      set.add(resolveToken);
    }
    try {
      const effectiveCwd =
        cwd ?? (sessionId !== undefined ? this.#resolveSessionCwd?.(sessionId) : undefined);

      let outcome: ProjectResolution | undefined;
      if (this.#projectResolver) {
        const resolveInput = {
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
        };
        if (this.#projectResolver.resolveOutcome) {
          const candidate = await this.#projectResolver.resolveOutcome(resolveInput);
          if (candidate.status === "resolved") {
            const trimmed = candidate.projectKey.trim();
            if (trimmed) {
              outcome = {
                status: "resolved",
                projectKey: trimmed,
                source: candidate.source,
                ...(candidate.transient ? { transient: true as const } : {}),
              };
            }
          } else {
            outcome = candidate;
          }
        } else {
          const candidate = (await this.#projectResolver.resolve(resolveInput))?.trim();
          if (candidate) {
            outcome = { status: "resolved", projectKey: candidate, source: "repo" };
          }
        }
      }

      if ((!outcome || outcome.status === "unavailable") && this.#projectKey !== undefined) {
        const raw =
          typeof this.#projectKey === "function" ? await this.#projectKey() : this.#projectKey;
        const fallback = raw?.trim();
        if (fallback) {
          outcome = {
            status: "resolved",
            projectKey: fallback,
            source: "fallback",
            ...(outcome?.transient ? { transient: true as const } : {}),
          };
        }
      }

      if (!outcome) {
        return {
          status: "unavailable",
          reason:
            "Cloud document project is not configured; match a repository project or set documents.projectKey in daemon config",
        };
      }

      if (
        outcome.status === "resolved" &&
        !outcome.transient &&
        sessionId !== undefined &&
        resolveToken !== undefined &&
        this.#cacheGen === gen &&
        this.#pendingSessionResolves.get(sessionId)?.has(resolveToken)
      ) {
        setBounded(this.#sessionProjects, sessionId, outcome.projectKey);
      }
      return outcome;
    } finally {
      if (sessionId !== undefined && resolveToken !== undefined) {
        const set = this.#pendingSessionResolves.get(sessionId);
        set?.delete(resolveToken);
        if (set?.size === 0) this.#pendingSessionResolves.delete(sessionId);
      }
    }
  }

  async #resolveProjectKey(sessionId?: string, cwd?: string, documentId?: string): Promise<string> {
    const outcome = await this.#resolveProjectOutcome(sessionId, cwd, documentId);
    if (outcome.status !== "resolved") {
      throw new DocumentStoreError("unavailable", outcome.reason);
    }
    return outcome.projectKey;
  }

  async #resolveConnection(): Promise<{ baseUrl: string; token: string }> {
    const token = (await this.#getToken())?.trim();
    if (!token) {
      throw new DocumentStoreError("unauthenticated", "Not signed in to Cycle cloud");
    }
    const rawBaseUrl = typeof this.#baseUrl === "function" ? await this.#baseUrl() : this.#baseUrl;
    if (!rawBaseUrl || rawBaseUrl.trim().length === 0) {
      throw new DocumentStoreError("unauthenticated", "Not signed in to Cycle cloud");
    }
    return { baseUrl: normalizeBaseUrl(rawBaseUrl), token };
  }

  async #send(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<Response & { token: string; baseUrl: string }> {
    const { baseUrl, token } = await this.#resolveConnection();
    const url = `${baseUrl}${path}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: "application/json",
    };
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(this.#timeoutMs),
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await this.#fetch(url, init);
    } catch (err) {
      const rawCause = err instanceof Error ? err.message : String(err);
      const cause = redactToken(rawCause, token);
      const isTimeout = err instanceof Error && err.name === "TimeoutError";
      throw new DocumentStoreError(
        "unavailable",
        isTimeout
          ? `Cloud document service request timed out after ${this.#timeoutMs}ms`
          : `Network error reaching cloud document service: ${cause}`,
      );
    }
    return Object.assign(response, { token, baseUrl });
  }

  async #expectJson<T>(res: Response & { token: string }): Promise<T> {
    if (!res.ok) {
      const errBody = await parseErrorBody(res);
      throw this.#mapHttpError(res.status, errBody, res.token);
    }
    try {
      return (await res.json()) as T;
    } catch {
      throw new DocumentStoreError(
        "unavailable",
        "Cloud document service returned invalid JSON response",
      );
    }
  }

  #mapHttpError(status: number, body: GatewayErrorBody, token: string): DocumentStoreError {
    const detail = redactToken(
      (typeof body.message === "string" && body.message.trim()) ||
        (typeof body.error === "string" && body.error.trim()) ||
        "",
      token,
    );

    if (status === 401) {
      return new DocumentStoreError(
        "unauthenticated",
        detail
          ? `Cloud authentication failed: ${detail}`
          : "Cloud authentication failed; please sign in again",
      );
    }
    if (status === 403) {
      return new DocumentStoreError(
        "forbidden",
        detail ? `Access to cloud document denied: ${detail}` : "Access to cloud document denied",
      );
    }
    if (status === 404) {
      return new DocumentStoreError("not_found", detail || "Document not found");
    }
    if (status === 409) {
      if (body.error === "version_conflict") {
        const latest =
          typeof body.latestVersion === "number"
            ? ` (latest version is ${body.latestVersion})`
            : "";
        return new DocumentStoreError(
          "version_conflict",
          `Document version conflict${latest}; read the document first`,
        );
      }
      return new DocumentStoreError(
        "version_conflict",
        detail || "Document conflict in cloud document service",
      );
    }
    if (status === 413) {
      const limit = typeof body.maxBytes === "number" ? ` (max ${body.maxBytes} bytes)` : "";
      return new DocumentStoreError(
        "too_large",
        detail || `Document content exceeds cloud size limit${limit}`,
      );
    }
    if (status >= 500) {
      return new DocumentStoreError(
        "unavailable",
        detail
          ? `Cloud document service error (HTTP ${status}): ${detail}`
          : `Cloud document service error (HTTP ${status})`,
      );
    }
    return new DocumentStoreError(
      "unavailable",
      detail
        ? `Cloud document request failed (HTTP ${status}): ${detail}`
        : `Cloud document request failed (HTTP ${status})`,
    );
  }
}
