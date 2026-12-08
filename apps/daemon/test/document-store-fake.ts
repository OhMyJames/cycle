import {
  type CreateDocumentInput,
  DEFAULT_DOCUMENT_MAX_BYTES,
  type DocumentSnapshot,
  type DocumentStore,
  DocumentStoreError,
  type DocumentSummary,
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
};

type StoredDocument = {
  documentId: string;
  title: string;
  createdBySessionId: string;
  versions: string[];
};

const defaultFailureMessage = (code: FakeDocumentStoreFailure["code"]): string =>
  code === "unauthenticated" ? "Not signed in to Cycle cloud" : "Document store is unavailable";

export class InMemoryDocumentStore implements DocumentStore {
  readonly maxContentBytes: number;
  readonly #docs = new Map<string, StoredDocument>();
  #seq = 0;
  #failure: FakeDocumentStoreFailure | undefined;

  constructor(options: InMemoryDocumentStoreOptions = {}) {
    this.maxContentBytes = options.maxContentBytes ?? DEFAULT_DOCUMENT_MAX_BYTES;
    this.#failure = options.failure;
  }

  setFailure(failure: FakeDocumentStoreFailure | undefined): void {
    this.#failure = failure;
  }

  versionsOf(documentId: string): DocumentSnapshot[] {
    const doc = this.#docs.get(documentId);
    if (!doc) return [];
    return doc.versions.map((content, index) => ({
      documentId: doc.documentId,
      title: doc.title,
      version: index + 1,
      content,
      createdBySessionId: doc.createdBySessionId,
    }));
  }

  async create(input: CreateDocumentInput): Promise<DocumentSummary> {
    this.#assertAvailable();
    this.#assertSize(input.content);
    const documentId = `doc-${++this.#seq}`;
    this.#docs.set(documentId, {
      documentId,
      title: input.title,
      createdBySessionId: input.sessionId,
      versions: [input.content],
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
    doc.versions.push(input.content);
    return { documentId: doc.documentId, title: doc.title, version: doc.versions.length };
  }

  async read(input: ReadDocumentInput): Promise<DocumentSnapshot> {
    this.#assertAvailable();
    const doc = this.#ownedDoc(input.documentId, input.sessionId);
    const version = input.version ?? doc.versions.length;
    if (!Number.isInteger(version) || version < 1 || version > doc.versions.length) {
      throw new DocumentStoreError(
        "not_found",
        `Document ${input.documentId} has no version ${version}`,
      );
    }
    return {
      documentId: doc.documentId,
      title: doc.title,
      version,
      content: doc.versions[version - 1] as string,
      createdBySessionId: doc.createdBySessionId,
    };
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

  #ownedDoc(documentId: string, sessionId: string): StoredDocument {
    const doc = this.#docs.get(documentId);
    if (!doc) {
      throw new DocumentStoreError("not_found", `Document ${documentId} not found`);
    }
    if (doc.createdBySessionId !== sessionId) {
      throw new DocumentStoreError(
        "forbidden",
        `Document ${documentId} was created by another session`,
      );
    }
    return doc;
  }
}
