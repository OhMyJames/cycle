export const DEFAULT_DOCUMENT_MAX_BYTES = 1024 * 1024;
export const DOCUMENT_TITLE_MAX_LENGTH = 255;
export const REVIEW_COMPANION_SUFFIX = ".review.yaml";

export const isReviewCompanionPath = (path: string | undefined): boolean =>
  typeof path === "string" && path.toLowerCase().endsWith(REVIEW_COMPANION_SUFFIX);

export type DocumentStoreErrorCode =
  | "not_found"
  | "forbidden"
  | "version_conflict"
  | "too_large"
  | "unauthenticated"
  | "unavailable";

export class DocumentStoreError extends Error {
  readonly code: DocumentStoreErrorCode;

  constructor(code: DocumentStoreErrorCode, message: string) {
    super(message);
    this.name = "DocumentStoreError";
    this.code = code;
  }
}

export type CreateDocumentInput = {
  sessionId: string;
  title: string;
  content: string;
  cwd?: string;
  projectKey?: string;
  path?: string;
};

export type UpdateDocumentInput = {
  sessionId: string;
  documentId: string;
  content: string;
  baseVersion: number;
  cwd?: string;
};

export type ReadDocumentInput = {
  sessionId?: string;
  documentId: string;
  version?: number;
  cwd?: string;
};

export type DocumentSummary = {
  documentId: string;
  title: string;
  version: number;
};

export type DocumentSnapshot = {
  documentId: string;
  title: string;
  version: number;
  content: string;
  createdBySessionId: string;
  projectKey?: string;
  path?: string;
  latestVersion?: number;
  updatedAt?: string;
};

export type DocumentListEntry = {
  documentId: string;
  title: string;
  path: string;
  latestVersion: number;
  updatedAt: string;
};

export type DocumentVersionInfo = {
  documentId: string;
  version: number;
  createdAt: string;
  path?: string;
};

export interface DocumentStore {
  readonly maxContentBytes: number;
  create(input: CreateDocumentInput): Promise<DocumentSummary>;
  update(input: UpdateDocumentInput): Promise<DocumentSummary>;
  read(input: ReadDocumentInput): Promise<DocumentSnapshot>;
  list(projectKey: string): Promise<DocumentListEntry[]>;
  versions(documentId: string): Promise<DocumentVersionInfo[]>;
}
