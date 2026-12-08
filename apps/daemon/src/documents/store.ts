export const DEFAULT_DOCUMENT_MAX_BYTES = 1024 * 1024;
export const DOCUMENT_TITLE_MAX_LENGTH = 255;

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
};

export type UpdateDocumentInput = {
  sessionId: string;
  documentId: string;
  content: string;
  baseVersion: number;
};

export type ReadDocumentInput = {
  sessionId: string;
  documentId: string;
  version?: number;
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
};

export interface DocumentStore {
  readonly maxContentBytes: number;
  create(input: CreateDocumentInput): Promise<DocumentSummary>;
  update(input: UpdateDocumentInput): Promise<DocumentSummary>;
  read(input: ReadDocumentInput): Promise<DocumentSnapshot>;
}
