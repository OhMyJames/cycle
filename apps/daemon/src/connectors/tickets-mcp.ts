import type * as LP from "@cycle/protocol/loop";

export const TICKETS_CONNECTOR_ID = "cycle-tickets";
export const TICKETS_SERVER_NAME = "cycle-tickets";
export const TICKET_TITLE_MAX_LENGTH = 300;
const TICKET_IDEMPOTENCY_MAX_LENGTH = 128;

export type TicketsStoreErrorCode =
  | LP.LoopTicketWriteFailReason
  | "unauthenticated"
  | "unavailable";

export class TicketsStoreError extends Error {
  readonly code: TicketsStoreErrorCode;

  constructor(code: TicketsStoreErrorCode, message?: string) {
    super(message ?? "");
    this.name = "TicketsStoreError";
    this.code = code;
  }
}

export type TicketChangeEvent = LP.LoopTicketChangeRecord & {
  sessionId: string;
};

export type TicketSummary = {
  key: string;
  title: string;
  column: string;
  stateType: LP.LoopColumn["stateType"];
  type: string | null;
  priority: string | null;
  labels: string[];
};

export type TicketDetail = {
  key: string;
  title: string;
  column: string;
  stateType?: LP.LoopColumn["stateType"] | undefined;
  inBacklog: boolean;
  body: string;
  priority: string | null;
  updatedAt: string | null;
};

export type TicketsStore = {
  resolveProject: (sessionId: string) => string | undefined | Promise<string | undefined>;
  listTickets: (input: {
    sessionId: string;
    project: string;
    column?: string | undefined;
  }) => Promise<TicketSummary[]>;
  readTicket: (input: {
    sessionId: string;
    project: string;
    key: string;
  }) => Promise<TicketDetail | undefined>;
  createTicket: (input: {
    sessionId: string;
    project: string;
    title: string;
    body: string;
    type: LP.LoopTicketType;
    priority?: LP.LoopTicketPriority | null | undefined;
    idempotencyKey?: string | undefined;
  }) => Promise<LP.LoopTicketsCreateResult>;
  updateTicket: (input: {
    sessionId: string;
    project: string;
    key: string;
    title?: string | undefined;
    body?: string | undefined;
    priority?: LP.LoopTicketPriority | null | undefined;
    expectedUpdatedAt: string | null;
  }) => Promise<LP.LoopTicketsUpdateResult>;
};

export type TicketsHost = {
  store: TicketsStore;
  onChange?: (event: TicketChangeEvent) => void | Promise<void>;
  canExpose?: (sessionId: string, cwd: string) => boolean | Promise<boolean>;
  canExposeFallback?: boolean;
};

class ToolRefusal extends Error {}

const TICKET_TYPES = [
  "Feature",
  "Bug",
  "Design",
  "Research",
] as const satisfies readonly LP.LoopTicketType[];
const TICKET_TYPE_SET = new Set<string>(TICKET_TYPES);
const TICKET_PRIORITIES = [
  "urgent",
  "high",
  "medium",
  "low",
] as const satisfies readonly LP.LoopTicketPriority[];
const TICKET_PRIORITY_SET = new Set<string>(TICKET_PRIORITIES);

const INSTRUCTIONS =
  "Use these tools to read, create, and revise tickets for the current project. " +
  "New tickets always land in Backlog, and only tickets currently in Backlog can be edited. " +
  "Epics cannot be created, and moving columns, setting auto, or approving tickets must be done by the user on the board.";

const TOOLS = [
  {
    name: "create_ticket",
    description:
      "Create a new ticket in Backlog for the current project. Epics are not allowed; new tickets always land in Backlog.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          minLength: 1,
          maxLength: TICKET_TITLE_MAX_LENGTH,
          description: `Ticket title (1-${TICKET_TITLE_MAX_LENGTH} characters).`,
        },
        body: {
          type: "string",
          description: "Markdown description and acceptance criteria.",
        },
        type: {
          type: "string",
          enum: [...TICKET_TYPES],
          description: "Ticket type (defaults to Feature). Epics are not supported.",
        },
        priority: {
          type: ["string", "null"],
          enum: [...TICKET_PRIORITIES, null],
          description: "Optional priority level or null to leave unset.",
        },
        idempotencyKey: {
          type: "string",
          minLength: 1,
          maxLength: TICKET_IDEMPOTENCY_MAX_LENGTH,
          description: "Optional idempotency key to avoid duplicate creation.",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "update_ticket",
    description:
      "Update an existing Backlog ticket (title, body, or priority). Tickets outside Backlog cannot be edited.",
    inputSchema: {
      type: "object",
      properties: {
        key: {
          type: "string",
          minLength: 1,
          description: "Ticket identifier (e.g. CYC-123).",
        },
        title: {
          type: "string",
          minLength: 1,
          maxLength: TICKET_TITLE_MAX_LENGTH,
          description: `Replacement title (1-${TICKET_TITLE_MAX_LENGTH} characters).`,
        },
        body: {
          type: "string",
          description: "Replacement Markdown description.",
        },
        priority: {
          type: ["string", "null"],
          enum: [...TICKET_PRIORITIES, null],
          description: "Replacement priority or null to clear.",
        },
        expectedUpdatedAt: {
          type: ["string", "null"],
          description:
            "Optional optimistic-concurrency timestamp; defaults to the ticket's latest updatedAt.",
        },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "read_ticket",
    description:
      "Read a ticket's full details including title, column, whether it is in Backlog, body, priority, and updatedAt.",
    inputSchema: {
      type: "object",
      properties: {
        key: {
          type: "string",
          minLength: 1,
          description: "Ticket identifier (e.g. CYC-123).",
        },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "list_tickets",
    description: "List tickets on the current project's board, optionally filtered by column name.",
    inputSchema: {
      type: "object",
      properties: {
        column: {
          type: "string",
          minLength: 1,
          description: "Optional column name filter (e.g. Backlog).",
        },
      },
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

const defaultWriteFailMessage = (code: TicketsStoreErrorCode): string => {
  switch (code) {
    case "offline":
      return "offline: ticket tracker is unreachable";
    case "forbidden":
      return "forbidden: permission denied for ticket operation";
    case "conflict":
      return "conflict: ticket was modified concurrently; read the latest ticket and retry";
    case "refused":
      return "refused: ticket operation was rejected";
    case "not_found":
      return "not_found: ticket not found";
    case "not_allowed":
      return "not_allowed: ticket is not in Backlog; only Backlog tickets can be edited";
    case "unauthenticated":
      return "Not signed in to Cycle cloud";
    case "unavailable":
      return "unavailable: ticket service is unavailable";
  }
};

const formatError = (err: unknown): string => {
  if (err instanceof TicketsStoreError) {
    return err.message.trim() || defaultWriteFailMessage(err.code);
  }
  if (err instanceof Error) {
    return err.message.trim() || "Ticket operation failed";
  }
  return String(err);
};

const requireTitle = (value: unknown): string => {
  if (typeof value !== "string") throw new ToolRefusal("title must be a string");
  const title = value.trim();
  if (title.length === 0) throw new ToolRefusal("title must not be empty");
  if (title.length > TICKET_TITLE_MAX_LENGTH) {
    throw new ToolRefusal(`title must be at most ${TICKET_TITLE_MAX_LENGTH} characters`);
  }
  return title;
};

const requireKey = (value: unknown): string => {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ToolRefusal("key must be a non-empty string");
  }
  return value.trim();
};

const requireBody = (value: unknown): string => {
  if (typeof value !== "string") throw new ToolRefusal("body must be a string");
  return value;
};

const parseTicketType = (value: unknown): LP.LoopTicketType => {
  if (value === undefined) return "Feature";
  if (typeof value !== "string" || !TICKET_TYPE_SET.has(value)) {
    throw new ToolRefusal(`type must be one of ${TICKET_TYPES.join(", ")} (Epics are not allowed)`);
  }
  return value as LP.LoopTicketType;
};

const parsePriority = (value: unknown): LP.LoopTicketPriority | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || !TICKET_PRIORITY_SET.has(value)) {
    throw new ToolRefusal(`priority must be one of ${TICKET_PRIORITIES.join(", ")} or null`);
  }
  return value as LP.LoopTicketPriority;
};

const parsePriorityOrNull = (value: string | null): LP.LoopTicketPriority | null => {
  if (value === null || !TICKET_PRIORITY_SET.has(value)) return null;
  return value as LP.LoopTicketPriority;
};

const parseIdempotencyKey = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ToolRefusal("idempotencyKey must be a string");
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > TICKET_IDEMPOTENCY_MAX_LENGTH) {
    throw new ToolRefusal(`idempotencyKey must be 1-${TICKET_IDEMPOTENCY_MAX_LENGTH} characters`);
  }
  return trimmed;
};

const parseExpectedUpdatedAt = (value: unknown): string | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ToolRefusal("expectedUpdatedAt must be a non-empty string or null");
  }
  return value;
};

const resolveSessionProject = async (host: TicketsHost, sid: string): Promise<string> => {
  const project = await host.store.resolveProject(sid);
  if (!project || project.trim().length === 0) {
    throw new TicketsStoreError("unavailable", "No project is resolved for this session");
  }
  return project.trim();
};

export const handleTicketsMcp = async (
  host: TicketsHost | undefined,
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
        serverInfo: { name: TICKETS_SERVER_NAME, version: "1" },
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
        if (
          name !== "create_ticket" &&
          name !== "update_ticket" &&
          name !== "read_ticket" &&
          name !== "list_tickets"
        ) {
          return failure(msg.id, -32602, `Unknown tool ${String(name)}`);
        }
        if (!host) {
          throw new TicketsStoreError("unauthenticated", "Not signed in to Cycle cloud");
        }
        const project = await resolveSessionProject(host, sid);
        if (name === "create_ticket") {
          const title = requireTitle(args.title);
          const body = args.body !== undefined ? requireBody(args.body) : "";
          const type = parseTicketType(args.type);
          const priority = parsePriority(args.priority);
          const idempotencyKey = parseIdempotencyKey(args.idempotencyKey);
          const created = await host.store.createTicket({
            sessionId: sid,
            project,
            title,
            body,
            type,
            ...(priority !== undefined ? { priority } : {}),
            ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          });
          if (created.status === "failed") {
            throw new TicketsStoreError(created.reason);
          }
          const changedFields: LP.LoopTicketChangeField[] = ["title", "type"];
          if (body.length > 0) changedFields.push("body");
          if (priority !== undefined && priority !== null) changedFields.push("priority");
          const record: LP.LoopTicketChangeRecord = {
            kind: "created",
            project,
            key: created.key,
            title,
            changedFields,
            type,
            ...(priority !== undefined ? { priority } : {}),
          };
          await host.onChange?.({ sessionId: sid, ...record });
          return result(msg.id, text(record));
        }
        if (name === "update_ticket") {
          const key = requireKey(args.key);
          const title = args.title !== undefined ? requireTitle(args.title) : undefined;
          const body = args.body !== undefined ? requireBody(args.body) : undefined;
          const priority = parsePriority(args.priority);
          const explicitExpectedUpdatedAt = parseExpectedUpdatedAt(args.expectedUpdatedAt);
          if (title === undefined && body === undefined && priority === undefined) {
            throw new ToolRefusal("At least one of title, body, or priority must be provided");
          }
          const existing = await host.store.readTicket({ sessionId: sid, project, key });
          if (!existing) {
            throw new TicketsStoreError("not_found", `not_found: Ticket ${key} not found`);
          }
          if (
            !existing.inBacklog ||
            (existing.stateType !== undefined && existing.stateType !== "backlog")
          ) {
            throw new TicketsStoreError(
              "not_allowed",
              `not_allowed: Ticket ${key} is in "${existing.column}", not in Backlog; only Backlog tickets can be edited`,
            );
          }
          const updated = await host.store.updateTicket({
            sessionId: sid,
            project,
            key,
            ...(title !== undefined ? { title } : {}),
            ...(body !== undefined ? { body } : {}),
            ...(priority !== undefined ? { priority } : {}),
            expectedUpdatedAt:
              explicitExpectedUpdatedAt !== undefined
                ? explicitExpectedUpdatedAt
                : existing.updatedAt,
          });
          if (updated.status === "failed") {
            throw new TicketsStoreError(updated.reason);
          }
          const changedFields: LP.LoopTicketChangeField[] = [];
          if (title !== undefined && title !== existing.title) changedFields.push("title");
          if (body !== undefined && body !== existing.body) changedFields.push("body");
          if (priority !== undefined && priority !== existing.priority)
            changedFields.push("priority");
          if (changedFields.length === 0) {
            if (title !== undefined) changedFields.push("title");
            if (body !== undefined) changedFields.push("body");
            if (priority !== undefined) changedFields.push("priority");
          }
          const record: LP.LoopTicketChangeRecord = {
            kind: "updated",
            project,
            key: updated.key,
            title: title ?? existing.title,
            ...(changedFields.includes("title") ? { previousTitle: existing.title } : {}),
            changedFields,
            ...(priority !== undefined ? { priority } : {}),
            ...(changedFields.includes("priority")
              ? { previousPriority: parsePriorityOrNull(existing.priority) }
              : {}),
            ...(updated.updatedAt !== undefined ? { updatedAt: updated.updatedAt } : {}),
          };
          await host.onChange?.({ sessionId: sid, ...record });
          return result(msg.id, text(record));
        }
        if (name === "read_ticket") {
          const key = requireKey(args.key);
          const ticket = await host.store.readTicket({ sessionId: sid, project, key });
          if (!ticket) {
            throw new TicketsStoreError("not_found", `not_found: Ticket ${key} not found`);
          }
          return result(msg.id, text(ticket));
        }
        const column =
          args.column !== undefined
            ? typeof args.column === "string" && args.column.trim().length > 0
              ? args.column.trim()
              : (() => {
                  throw new ToolRefusal("column must be a non-empty string");
                })()
            : undefined;
        const tickets = await host.store.listTickets({
          sessionId: sid,
          project,
          ...(column !== undefined ? { column } : {}),
        });
        return result(msg.id, text({ project, tickets }));
      } catch (err) {
        return result(msg.id, text(formatError(err), true));
      }
    }
    default:
      return failure(msg.id, -32601, "Method not found");
  }
};
