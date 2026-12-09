import type * as P from "@cycle/protocol";
import { INTERNAL_ERROR, INVALID_PARAMS, RESOURCE_NOT_FOUND, RpcError } from "../errors.ts";
import {
  DOCUMENT_TITLE_MAX_LENGTH,
  type DocumentStore,
  DocumentStoreError,
  isReviewCompanionPath,
} from "./store.ts";

const docError = (code: number, reason: P.DocumentErrorReason, message: string): RpcError =>
  new RpcError(code, message, { reason });

const normalizeTitle = (raw: string, fallbackId: string): string => {
  const trimmed = raw.trim();
  const candidate = trimmed.length > 0 ? trimmed : fallbackId.trim() || "document";
  return candidate.slice(0, DOCUMENT_TITLE_MAX_LENGTH);
};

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
    const needsVersions =
      snap.path === undefined || snap.latestVersion === undefined || snap.updatedAt === undefined;
    const sorted = needsVersions
      ? [...(await active.versions(snap.documentId))].sort((a, b) => a.version - b.version)
      : undefined;
    const latest = sorted?.at(-1);
    const latestVersion = Math.max(snap.latestVersion ?? 0, latest?.version ?? 0, snap.version);
    const path = snap.path ?? sorted?.find((v) => v.path)?.path ?? `${snap.documentId}.md`;
    if (isReviewCompanionPath(path)) {
      throw docError(RESOURCE_NOT_FOUND, "not_found", `Document ${snap.documentId} not found`);
    }
    const updatedAt = snap.updatedAt ?? latest?.createdAt;
    if (!updatedAt) {
      throw docError(
        INTERNAL_ERROR,
        "unavailable",
        `Document ${snap.documentId} is missing version metadata`,
      );
    }
    return {
      documentId: snap.documentId,
      title: normalizeTitle(snap.title, snap.documentId),
      path,
      version: snap.version,
      latestVersion,
      content: snap.content,
      updatedAt,
      ...(sorted && sorted.length > 0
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
    const documents = entries
      .filter((entry) => !isReviewCompanionPath(entry.path))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((entry) => ({
        documentId: entry.documentId,
        title: normalizeTitle(entry.title, entry.documentId),
        path: entry.path,
        latestVersion: entry.latestVersion,
        updatedAt: entry.updatedAt,
      }));
    return { documents };
  } catch (error) {
    return mapDocumentError(error);
  }
};
