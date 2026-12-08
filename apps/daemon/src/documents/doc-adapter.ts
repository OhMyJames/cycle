import { createHash } from "node:crypto";
import { basename, relative, sep } from "node:path";
import { DOC_LIMITS } from "@cycle/protocol";
import { INTERNAL_ERROR, INVALID_PARAMS, RESOURCE_NOT_FOUND, RpcError } from "../errors.ts";
import { confineDoc, readTextInside, writeSidecarInside } from "../fs.ts";
import { type DocumentStore, DocumentStoreError } from "./store.ts";

const SIDECAR_BYTES = 4 * 1024 * 1024;
const DEFAULT_PROJECT_KEY = "default";
const DEFAULT_ANNOTATION_SESSION_ID = "doc-annotations";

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

export type DocTextResult = {
  text: string;
  version: string;
  documentId?: string;
  documentVersion?: number;
  latestVersion?: number;
};

export interface DocAdapter {
  queueKey(): Promise<string>;
  load(): Promise<LoadedDoc>;
  writeSidecar(yaml: string, baseVersion: number): Promise<void>;
  readText(): Promise<DocTextResult>;
}

export type CloudDocTarget = {
  documentId: string;
  version?: number;
  projectKey?: string;
  sessionId?: string;
};

export const isDocVersionConflict = (error: unknown): boolean =>
  error instanceof DocumentStoreError && error.code === "version_conflict";

const versionOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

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

export const fsDocAdapter = (cwd: string, path: string): DocAdapter => ({
  queueKey: () => confineDoc(cwd, path).then(({ sidecar }) => sidecar),

  async load(): Promise<LoadedDoc> {
    const { root, sidecar } = await confineDoc(cwd, path);
    const sidecarPath = relative(root, sidecar).split(sep).join("/");
    const { text, bytes } = await readTextInside(cwd, path, DOC_LIMITS.bytes, "too_large");
    let sidecarYaml: string | undefined;
    try {
      sidecarYaml = (await readTextInside(cwd, sidecarPath, SIDECAR_BYTES, "too_large")).text;
    } catch (error) {
      if (!(error instanceof RpcError && error.code === RESOURCE_NOT_FOUND)) throw error;
    }
    return {
      path,
      text,
      version: versionOf(bytes),
      ...(sidecarYaml !== undefined ? { sidecarYaml } : {}),
      sidecarVersion: 0,
    };
  },

  async writeSidecar(yaml: string): Promise<void> {
    await writeSidecarInside(cwd, path, yaml);
  },

  async readText(): Promise<DocTextResult> {
    const { text, bytes } = await readTextInside(cwd, path, DOC_LIMITS.bytes, "too_large");
    return { text, version: versionOf(bytes) };
  },
});

export const documentStoreDocAdapter = (
  store: DocumentStore,
  target: CloudDocTarget,
): DocAdapter => {
  const projectKey = target.projectKey ?? DEFAULT_PROJECT_KEY;
  let lastCompanion: { documentId?: string; sessionId: string; companionPath: string } | undefined;

  return {
    queueKey: () => Promise.resolve(`cloud:${projectKey}:${target.documentId}`),

    async load(): Promise<LoadedDoc> {
      try {
        const snap = await store.read({
          documentId: target.documentId,
          ...(target.version !== undefined ? { version: target.version } : {}),
        });
        const docPath = snap.path ?? `${snap.documentId}.md`;
        const companionPath = `${docPath}.review.yaml`;
        const entries = await store.list(projectKey);
        const found = entries.find((entry) => entry.path === companionPath);
        let sidecarYaml: string | undefined;
        let sidecarVersion = 0;
        let companionId: string | undefined;
        let companionSessionId =
          target.sessionId ?? (snap.createdBySessionId || DEFAULT_ANNOTATION_SESSION_ID);

        if (found) {
          try {
            const comp = await store.read({ documentId: found.documentId });
            sidecarYaml = comp.content;
            sidecarVersion = comp.version;
            companionId = comp.documentId;
            companionSessionId = comp.createdBySessionId || companionSessionId;
          } catch (error) {
            if (!(error instanceof DocumentStoreError && error.code === "not_found")) throw error;
          }
        }

        lastCompanion = {
          ...(companionId !== undefined ? { documentId: companionId } : {}),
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
          await store.create({
            sessionId: lastCompanion.sessionId,
            title: basename(lastCompanion.companionPath),
            content: yaml,
            projectKey,
            path: lastCompanion.companionPath,
          });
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

    async readText(): Promise<DocTextResult> {
      try {
        const snap = await store.read({
          documentId: target.documentId,
          ...(target.version !== undefined ? { version: target.version } : {}),
        });
        return {
          text: snap.content,
          version: String(snap.version),
          documentId: snap.documentId,
          documentVersion: snap.version,
          latestVersion: snap.latestVersion ?? snap.version,
        };
      } catch (error) {
        return mapStoreError(error);
      }
    },
  };
};
