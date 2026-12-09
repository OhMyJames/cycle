import { basename } from "node:path";
import { INTERNAL_ERROR, INVALID_PARAMS, RESOURCE_NOT_FOUND, RpcError } from "../errors.ts";
import {
  type DocumentStore,
  DocumentStoreError,
  isReviewCompanionPath,
  REVIEW_COMPANION_SUFFIX,
} from "./store.ts";

const DEFAULT_ANNOTATION_SESSION_ID = "doc-annotations";
const companionIds = new WeakMap<DocumentStore, Map<string, string>>();

const cacheFor = (store: DocumentStore): Map<string, string> => {
  let map = companionIds.get(store);
  if (!map) {
    map = new Map();
    companionIds.set(store, map);
  }
  return map;
};

const companionCacheKey = (projectKey: string, companionPath: string): string =>
  `${projectKey}\0${companionPath}`;

export type LoadedDoc = {
  path: string;
  text: string;
  version: string;
  sidecarYaml?: string;
  sidecarVersion: number;
  documentId?: string;
  documentVersion?: number;
  latestVersion?: number;
};

export interface DocAdapter {
  queueKey(): Promise<string>;
  load(): Promise<LoadedDoc>;
  writeSidecar(yaml: string, baseVersion: number): Promise<void>;
}

export type CloudDocTarget = {
  documentId: string;
  version?: number;
  projectKey?: string;
  sessionId?: string;
};

export const isDocVersionConflict = (error: unknown): boolean =>
  error instanceof DocumentStoreError && error.code === "version_conflict";

const mapStoreError = (error: unknown, path?: string): never => {
  if (error instanceof RpcError || isDocVersionConflict(error)) throw error;
  const data = (reason: string) => (path ? { path, reason } : { reason });
  if (error instanceof DocumentStoreError) {
    switch (error.code) {
      case "not_found":
        throw new RpcError(RESOURCE_NOT_FOUND, error.message, data("not_found"));
      case "forbidden":
        throw new RpcError(INVALID_PARAMS, error.message, data("forbidden"));
      case "too_large":
        throw new RpcError(INVALID_PARAMS, error.message, data("too_large"));
      case "unauthenticated":
        throw new RpcError(INTERNAL_ERROR, error.message, data("unauthenticated"));
      default:
        throw new RpcError(INTERNAL_ERROR, error.message, data("unavailable"));
    }
  }
  throw new RpcError(
    INTERNAL_ERROR,
    error instanceof Error && error.message ? error.message : "Document store is unavailable",
    data("unavailable"),
  );
};

export const documentStoreDocAdapter = (
  store: DocumentStore,
  target: CloudDocTarget,
): DocAdapter => {
  let lastCompanion:
    | { documentId?: string; projectKey: string; sessionId: string; companionPath: string }
    | undefined;

  return {
    queueKey: () =>
      Promise.resolve(
        target.projectKey !== undefined
          ? `cloud:${target.projectKey}:${target.documentId}`
          : `cloud:${target.documentId}`,
      ),

    async load(): Promise<LoadedDoc> {
      try {
        const snap = await store.read({
          documentId: target.documentId,
          ...(target.version !== undefined ? { version: target.version } : {}),
        });
        const docPath = snap.path ?? `${snap.documentId}.md`;
        if (isReviewCompanionPath(docPath)) {
          throw new RpcError(INVALID_PARAMS, "Annotation companion files cannot be commented on", {
            path: docPath,
            reason: "not_markdown",
          });
        }
        const projectKey = snap.projectKey ?? target.projectKey;
        if (!projectKey) {
          throw new RpcError(INTERNAL_ERROR, "Document project key is not configured", {
            path: docPath,
            reason: "not_configured",
          });
        }
        const companionPath = `${docPath}${REVIEW_COMPANION_SUFFIX}`;
        const cache = cacheFor(store);
        const cacheKey = companionCacheKey(projectKey, companionPath);
        let sidecarYaml: string | undefined;
        let sidecarVersion = 0;
        let companionId = cache.get(cacheKey);
        let companionSessionId =
          target.sessionId ?? (snap.createdBySessionId || DEFAULT_ANNOTATION_SESSION_ID);

        if (companionId !== undefined) {
          try {
            const comp = await store.read({ documentId: companionId });
            sidecarYaml = comp.content;
            sidecarVersion = comp.version;
            companionId = comp.documentId;
            companionSessionId = comp.createdBySessionId || companionSessionId;
          } catch (error) {
            if (error instanceof DocumentStoreError && error.code === "not_found") {
              cache.delete(cacheKey);
              companionId = undefined;
            } else {
              throw error;
            }
          }
        }

        if (companionId === undefined) {
          const entries = await store.list(projectKey);
          const found = entries.find((entry) => entry.path === companionPath);
          if (found) {
            try {
              const comp = await store.read({ documentId: found.documentId });
              sidecarYaml = comp.content;
              sidecarVersion = comp.version;
              companionId = comp.documentId;
              companionSessionId = comp.createdBySessionId || companionSessionId;
              cache.set(cacheKey, companionId);
            } catch (error) {
              if (!(error instanceof DocumentStoreError && error.code === "not_found")) throw error;
            }
          }
        }

        lastCompanion = {
          ...(companionId !== undefined ? { documentId: companionId } : {}),
          projectKey,
          sessionId: companionSessionId,
          companionPath,
        };

        return {
          path: docPath,
          text: snap.content,
          version: String(snap.version),
          ...(sidecarYaml !== undefined ? { sidecarYaml } : {}),
          sidecarVersion,
          documentId: snap.documentId,
          documentVersion: snap.version,
          latestVersion: snap.latestVersion ?? snap.version,
        };
      } catch (error) {
        return mapStoreError(error);
      }
    },

    async writeSidecar(yaml: string, baseVersion: number): Promise<void> {
      if (!lastCompanion) {
        throw new RpcError(INTERNAL_ERROR, "Companion metadata not loaded before write", {
          reason: "unavailable",
        });
      }
      try {
        if (baseVersion === 0) {
          const created = await store.create({
            sessionId: lastCompanion.sessionId,
            title: basename(lastCompanion.companionPath),
            content: yaml,
            projectKey: lastCompanion.projectKey,
            path: lastCompanion.companionPath,
          });
          cacheFor(store).set(
            companionCacheKey(lastCompanion.projectKey, lastCompanion.companionPath),
            created.documentId,
          );
          lastCompanion = { ...lastCompanion, documentId: created.documentId };
        } else {
          if (!lastCompanion.documentId) {
            throw new RpcError(INTERNAL_ERROR, "Companion document id missing for update", {
              reason: "unavailable",
            });
          }
          await store.update({
            sessionId: lastCompanion.sessionId,
            documentId: lastCompanion.documentId,
            content: yaml,
            baseVersion,
          });
        }
      } catch (error) {
        mapStoreError(error, lastCompanion.companionPath);
      }
    },
  };
};
