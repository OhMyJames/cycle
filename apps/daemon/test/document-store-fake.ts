import {
  type CreateDocumentInput,
  DEFAULT_DOCUMENT_MAX_BYTES,
  type DocumentListEntry,
  type DocumentSnapshot,
  type DocumentStore,
  DocumentStoreError,
  type DocumentSummary,
  type DocumentVersionInfo,
  type ReadDocumentInput,
  type UpdateDocumentInput,
} from "../src/documents/store.ts";

export type FakeDocumentStoreFailure = {
  code: "unavailable" | "unauthenticated";
  message?: string;
};

export type InMemoryDocumentStoreOptions = {
  maxContentBytes?: number;
  failure?: FakeDocumentStoreFailure;
  defaultProjectKey?: string;
  now?: () => Date;
};

type StoredVersion = {
  content: string;
  createdAt: string;
};

type StoredDocument = {
  documentId: string;
  projectKey: string;
  path: string;
  title: string;
  createdBySessionId: string;
  versions: StoredVersion[];
};

const defaultFailureMessage = (code: FakeDocumentStoreFailure["code"]): string =>
  code === "unauthenticated" ? "Not signed in to Cycle cloud" : "Document store is unavailable";

export class InMemoryDocumentStore implements DocumentStore {
  readonly maxContentBytes: number;
  readonly #docs = new Map<string, StoredDocument>();
  readonly #defaultProjectKey: string;
  readonly #now: (() => Date) | undefined;
  #seq = 0;
  #lastTimestampMs = 0;
  #failure: FakeDocumentStoreFailure | undefined;

  constructor(options: InMemoryDocumentStoreOptions = {}) {
    this.maxContentBytes = options.maxContentBytes ?? DEFAULT_DOCUMENT_MAX_BYTES;
    this.#failure = options.failure;
    this.#defaultProjectKey = options.defaultProjectKey ?? "default";
    this.#now = options.now;
  }

  setFailure(failure: FakeDocumentStoreFailure | undefined): void {
    this.#failure = failure;
  }

  versionsOf(documentId: string): DocumentSnapshot[] {
    const doc = this.#docs.get(documentId);
    if (!doc) return [];
    return doc.versions.map((entry, index) => ({
      documentId: doc.documentId,
      title: doc.title,
      version: index + 1,
      content: entry.content,
      createdBySessionId: doc.createdBySessionId,
    }));
  }

  async create(input: CreateDocumentInput): Promise<DocumentSummary> {
    this.#assertAvailable();
    this.#assertSize(input.content);
    const documentId = `doc-${++this.#seq}`;
    const createdAt = this.#nextTimestamp();
    this.#docs.set(documentId, {
      documentId,
      projectKey: input.projectKey ?? this.#defaultProjectKey,
      path: input.path ?? `sessions/${input.sessionId}/${documentId}.md`,
      title: input.title,
      createdBySessionId: input.sessionId,
      versions: [{ content: input.content, createdAt }],
    });
    return { documentId, title: input.title, version: 1 };
  }

  async update(input: UpdateDocumentInput): Promise<DocumentSummary> {
    this.#assertAvailable();
    const doc = this.#ownedDoc(input.documentId, input.sessionId);
    this.#assertSize(input.content);
    const latest = doc.versions.length;
    if (input.baseVersion !== latest) {
      throw new DocumentStoreError(
        "version_conflict",
        `Document ${input.documentId} is at version ${latest}, not ${input.baseVersion}. Read the document first.`,
      );
    }
    doc.versions.push({ content: input.content, createdAt: this.#nextTimestamp() });
    return { documentId: doc.documentId, title: doc.title, version: doc.versions.length };
  }

  async read(input: ReadDocumentInput): Promise<DocumentSnapshot> {
    this.#assertAvailable();
    const doc =
      input.sessionId !== undefined
        ? this.#ownedDoc(input.documentId, input.sessionId)
        : this.#getDoc(input.documentId);
    const version = input.version ?? doc.versions.length;
    if (!Number.isInteger(version) || version < 1 || version > doc.versions.length) {
      throw new DocumentStoreError(
        "not_found",
        `Document ${input.documentId} has no version ${version}`,
      );
    }
    const entry = doc.versions[version - 1] as StoredVersion;
    const latest = doc.versions.at(-1) as StoredVersion;
    return {
      documentId: doc.documentId,
      title: doc.title,
      version,
      content: entry.content,
      createdBySessionId: doc.createdBySessionId,
      projectKey: doc.projectKey,
      path: doc.path,
      latestVersion: doc.versions.length,
      updatedAt: latest.createdAt,
    };
  }

  async list(projectKey: string): Promise<DocumentListEntry[]> {
    this.#assertAvailable();
    const items: DocumentListEntry[] = [];
    for (const doc of this.#docs.values()) {
      if (doc.projectKey !== projectKey) continue;
      const latest = doc.versions.at(-1) as StoredVersion;
      items.push({
        documentId: doc.documentId,
        title: doc.title,
        path: doc.path,
        latestVersion: doc.versions.length,
        updatedAt: latest.createdAt,
      });
    }
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async versions(documentId: string): Promise<DocumentVersionInfo[]> {
    this.#assertAvailable();
    const doc = this.#getDoc(documentId);
    return doc.versions.map((entry, index) => ({
      documentId: doc.documentId,
      version: index + 1,
      createdAt: entry.createdAt,
      path: doc.path,
    }));
  }

  #nextTimestamp(): string {
    if (this.#now) return this.#now().toISOString();
    const ms = Math.max(Date.now(), this.#lastTimestampMs + 1);
    this.#lastTimestampMs = ms;
    return new Date(ms).toISOString();
  }

  #assertAvailable(): void {
    if (!this.#failure) return;
    throw new DocumentStoreError(
      this.#failure.code,
      this.#failure.message ?? defaultFailureMessage(this.#failure.code),
    );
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

  #getDoc(documentId: string): StoredDocument {
    const doc = this.#docs.get(documentId);
    if (!doc) {
      throw new DocumentStoreError("not_found", `Document ${documentId} not found`);
    }
    return doc;
  }

  #ownedDoc(documentId: string, sessionId: string): StoredDocument {
    const doc = this.#getDoc(documentId);
    if (doc.createdBySessionId !== sessionId) {
      throw new DocumentStoreError(
        "forbidden",
        `Document ${documentId} was created by another session`,
      );
    }
    return doc;
  }
}
