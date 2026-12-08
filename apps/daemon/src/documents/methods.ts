import type * as P from "@cycle/protocol";
import { INTERNAL_ERROR, INVALID_PARAMS, RESOURCE_NOT_FOUND, RpcError } from "../errors.ts";
import { type DocumentStore, DocumentStoreError } from "./store.ts";

const docError = (code: number, reason: P.DocumentErrorReason, message: string): RpcError =>
  new RpcError(code, message, { reason });

const requireStore = (store: DocumentStore | undefined): DocumentStore => {
  if (!store) {
    throw docError(INTERNAL_ERROR, "not_configured", "Document store is not configured");
  }
  return store;
};

const mapDocumentError = (error: unknown): never => {
  if (error instanceof RpcError) throw error;
  if (error instanceof DocumentStoreError) {
    switch (error.code) {
      case "not_found":
        throw docError(RESOURCE_NOT_FOUND, "not_found", error.message);
      case "forbidden":
        throw docError(INVALID_PARAMS, "forbidden", error.message);
      case "unauthenticated":
        throw docError(INTERNAL_ERROR, "unauthenticated", error.message);
      default:
        throw docError(INTERNAL_ERROR, "unavailable", error.message);
    }
  }
  throw docError(
    INTERNAL_ERROR,
    "unavailable",
    error instanceof Error && error.message ? error.message : "Document store is unavailable",
  );
};

export const readDocument = async (
  store: DocumentStore | undefined,
  params: P.ParamsOf<typeof P.documentsRead>,
): Promise<P.DocumentReadResult> => {
  const active = requireStore(store);
  try {
    const snap = await active.read({
      documentId: params.documentId,
      ...(params.version !== undefined ? { version: params.version } : {}),
    });
    const rawVersions = await active.versions(snap.documentId);
    const sorted = [...rawVersions].sort((a, b) => a.version - b.version);
    const latest = sorted.at(-1);
    const latestVersion = latest ? Math.max(latest.version, snap.version) : snap.version;
    const path = sorted.find((v) => v.path)?.path ?? `${snap.documentId}.md`;
    const updatedAt = latest?.createdAt ?? new Date(0).toISOString();
    return {
      documentId: snap.documentId,
      title: snap.title,
      path,
      version: snap.version,
      latestVersion,
      content: snap.content,
      updatedAt,
      ...(sorted.length > 0
        ? { versions: sorted.map((v) => ({ version: v.version, createdAt: v.createdAt })) }
        : {}),
    };
  } catch (error) {
    return mapDocumentError(error);
  }
};

export const listDocuments = async (
  store: DocumentStore | undefined,
  params: P.ParamsOf<typeof P.documentsList>,
): Promise<P.DocumentListResult> => {
  const active = requireStore(store);
  try {
    const entries = await active.list(params.projectKey);
    const documents = [...entries]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((entry) => ({
        documentId: entry.documentId,
        title: entry.title,
        path: entry.path,
        latestVersion: entry.latestVersion,
        updatedAt: entry.updatedAt,
      }));
    return { documents };
  } catch (error) {
    return mapDocumentError(error);
  }
};
