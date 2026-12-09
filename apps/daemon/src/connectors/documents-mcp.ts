import {
  DOCUMENT_TITLE_MAX_LENGTH,
  type DocumentStore,
  DocumentStoreError,
  type DocumentStoreErrorCode,
  isReviewCompanionPath,
} from "../documents/store.ts";

export const DOCUMENTS_CONNECTOR_ID = "cycle-documents";
export const DOCUMENTS_SERVER_NAME = "cycle-documents";

export type DocumentChangeEvent = {
  sessionId: string;
  documentId: string;
  title: string;
  version: number;
  kind: "created" | "updated";
};

export type DocumentsHost = {
  store: DocumentStore;
  onChange?: (event: DocumentChangeEvent) => void | Promise<void>;
  canExpose?: (sessionId: string, cwd: string) => boolean | Promise<boolean>;
  canExposeFallback?: boolean;
};

class ToolRefusal extends Error {}

const INSTRUCTIONS =
  "Use these tools to create and revise Markdown artifacts when the user asks for an artifact, report, plan, spec, or similar deliverable, not for ordinary chat answers. " +
  "After creating or updating an artifact, refer to it by title in your reply and do not paste the full body into chat. " +
  "To revise an artifact created in this session, call update_document with the latest baseVersion (call read_document first if unsure) rather than creating a second artifact.";

const CREATE_DESC =
  "Create a new Markdown artifact for this session (version 1). Use when the user asks for an artifact, report, plan, or other written deliverable.";
const UPDATE_DESC =
  "Replace the Markdown content of an existing artifact created by this session, producing a new version while preserving prior versions. Requires baseVersion matching the latest version.";
const READ_DESC =
  "Read a Markdown artifact created by this session. Returns the latest version by default, or a specific historical version when version is provided.";

const TOOLS = [
  {
    name: "create_document",
    description: CREATE_DESC,
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          minLength: 1,
          maxLength: DOCUMENT_TITLE_MAX_LENGTH,
          description: `Artifact title (1-${DOCUMENT_TITLE_MAX_LENGTH} characters).`,
        },
        content: {
          type: "string",
          description: "Full Markdown content of the artifact.",
        },
      },
      required: ["title", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "update_document",
    description: UPDATE_DESC,
    inputSchema: {
      type: "object",
      properties: {
        documentId: {
          type: "string",
          minLength: 1,
          description: "Identifier of the artifact to update.",
        },
        content: {
          type: "string",
          description: "Full replacement Markdown content for the new version.",
        },
        baseVersion: {
          type: "integer",
          minimum: 1,
          description: "Latest version number you observed; update is refused if stale.",
        },
      },
      required: ["documentId", "content", "baseVersion"],
      additionalProperties: false,
    },
  },
  {
    name: "read_document",
    description: READ_DESC,
    inputSchema: {
      type: "object",
      properties: {
        documentId: {
          type: "string",
          minLength: 1,
          description: "Identifier of the artifact to read.",
        },
        version: {
          type: "integer",
          minimum: 1,
          description: "Optional version number to read; defaults to the latest version.",
        },
      },
      required: ["documentId"],
      additionalProperties: false,
    },
  },
] as const;

type Rpc = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const result = (id: Rpc["id"], value: unknown) =>
  json({ jsonrpc: "2.0", id: id ?? null, result: value });
const failure = (id: Rpc["id"], code: number, message: string) =>
  json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const text = (v: unknown, isError = false) => ({
  content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

const defaultStoreMessage = (code: DocumentStoreErrorCode): string => {
  switch (code) {
    case "not_found":
      return "Artifact not found";
    case "forbidden":
      return "Artifact was created by another session";
    case "version_conflict":
      return "Artifact version is stale; read the artifact first";
    case "too_large":
      return "Artifact content exceeds the maximum allowed size";
    case "unauthenticated":
      return "Not signed in to Cycle cloud";
    case "unavailable":
      return "Artifact store is unavailable";
  }
};

const formatError = (err: unknown): string => {
  if (err instanceof DocumentStoreError) {
    return err.message.trim() || defaultStoreMessage(err.code);
  }
  if (err instanceof Error) {
    return err.message.trim() || "Artifact operation failed";
  }
  return String(err);
};

const requireTitle = (value: unknown): string => {
  if (typeof value !== "string") throw new ToolRefusal("title must be a string");
  const title = value.trim();
  if (title.length === 0) throw new ToolRefusal("title must not be empty");
  if (title.length > DOCUMENT_TITLE_MAX_LENGTH) {
    throw new ToolRefusal(`title must be at most ${DOCUMENT_TITLE_MAX_LENGTH} characters`);
  }
  return title;
};

const requireDocumentId = (value: unknown): string => {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ToolRefusal("documentId must be a non-empty string");
  }
  return value.trim();
};

const requireContent = (value: unknown, maxBytes: number): string => {
  if (typeof value !== "string") throw new ToolRefusal("content must be a string");
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > maxBytes) {
    throw new ToolRefusal(`Artifact content (${bytes} bytes) exceeds the ${maxBytes}-byte limit`);
  }
  return value;
};

const requirePositiveInt = (value: unknown, field: string): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ToolRefusal(`${field} must be a positive integer`);
  }
  return value;
};

export const handleDocumentsMcp = async (
  host: DocumentsHost | undefined,
  sid: string,
  req: Request,
): Promise<Response> => {
  if (req.method === "DELETE") return new Response(null, { status: 204 });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  let msg: Rpc;
  try {
    msg = (await req.json()) as Rpc;
  } catch {
    return failure(null, -32700, "Parse error");
  }
  if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
    return failure(null, -32600, "Invalid request");
  }
  if (msg.id === undefined) return new Response(null, { status: 202 });
  switch (msg.method) {
    case "initialize": {
      const protocolVersion =
        typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18";
      return result(msg.id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: DOCUMENTS_SERVER_NAME, version: "1" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return result(msg.id, {});
    case "tools/list":
      return result(msg.id, { tools: TOOLS });
    case "tools/call": {
      const name = msg.params?.name;
      const rawArgs = msg.params?.arguments ?? {};
      try {
        if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
          throw new ToolRefusal("arguments must be an object");
        }
        const args = rawArgs as Record<string, unknown>;
        if (name !== "create_document" && name !== "update_document" && name !== "read_document") {
          return failure(msg.id, -32602, `Unknown tool ${String(name)}`);
        }
        if (!host) {
          throw new DocumentStoreError("unauthenticated", "Not signed in to Cycle cloud");
        }
        if (name === "create_document") {
          const title = requireTitle(args.title);
          const content = requireContent(args.content, host.store.maxContentBytes);
          const created = await host.store.create({ sessionId: sid, title, content });
          await host.onChange?.({
            sessionId: sid,
            documentId: created.documentId,
            title: created.title,
            version: created.version,
            kind: "created",
          });
          return result(
            msg.id,
            text({
              documentId: created.documentId,
              version: created.version,
              title: created.title,
            }),
          );
        }
        if (name === "update_document") {
          const documentId = requireDocumentId(args.documentId);
          const content = requireContent(args.content, host.store.maxContentBytes);
          const baseVersion = requirePositiveInt(args.baseVersion, "baseVersion");
          const existing = await host.store.read({ sessionId: sid, documentId });
          if (isReviewCompanionPath(existing.path)) {
            throw new DocumentStoreError("not_found", `Artifact ${documentId} not found`);
          }
          if (existing.createdBySessionId !== sid) {
            throw new DocumentStoreError(
              "forbidden",
              `Artifact ${documentId} was created by another session`,
            );
          }
          const updated = await host.store.update({
            sessionId: sid,
            documentId,
            content,
            baseVersion,
          });
          await host.onChange?.({
            sessionId: sid,
            documentId: updated.documentId,
            title: updated.title,
            version: updated.version,
            kind: "updated",
          });
          return result(
            msg.id,
            text({
              documentId: updated.documentId,
              version: updated.version,
            }),
          );
        }
        const documentId = requireDocumentId(args.documentId);
        const version =
          args.version !== undefined ? requirePositiveInt(args.version, "version") : undefined;
        const doc = await host.store.read({
          sessionId: sid,
          documentId,
          ...(version !== undefined ? { version } : {}),
        });
        if (isReviewCompanionPath(doc.path)) {
          throw new DocumentStoreError("not_found", `Artifact ${documentId} not found`);
        }
        if (doc.createdBySessionId !== sid) {
          throw new DocumentStoreError(
            "forbidden",
            `Artifact ${documentId} was created by another session`,
          );
        }
        return result(
          msg.id,
          text({
            title: doc.title,
            version: doc.version,
            content: doc.content,
          }),
        );
      } catch (err) {
        return result(msg.id, text(formatError(err), true));
      }
    }
    default:
      return failure(msg.id, -32601, "Method not found");
  }
};
