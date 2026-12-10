import type * as LP from "@cycle/protocol/loop";
import { z } from "zod";
import {
  type DocumentProjectResolver,
  normalizeGatewayBaseUrl,
  type ProjectFetch,
  type ProjectResolution,
} from "../documents/project-resolver.ts";
import {
  type TicketDetail,
  type TicketSummary,
  type TicketsStore,
  TicketsStoreError,
  type TicketsStoreErrorCode,
} from "./tickets-mcp.ts";

const DEFAULT_TIMEOUT_MS = 20_000;
const LOOP_BOARD_GET = "loop/board/get";
const LOOP_TICKET_GET = "loop/ticket/get";
const LOOP_TICKETS_CREATE = "loop/tickets/create";
const LOOP_TICKETS_UPDATE = "loop/tickets/update";

const WriteFailReasonSchema = z.enum([
  "offline",
  "forbidden",
  "conflict",
  "refused",
  "not_found",
  "not_allowed",
] as const satisfies readonly LP.LoopTicketWriteFailReason[]);

const ColumnStateTypeSchema = z.enum([
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
] as const satisfies readonly LP.LoopColumn["stateType"][]);

const BoardSchema = z.object({
  columns: z.array(
    z.object({
      name: z.string(),
      stateType: ColumnStateTypeSchema,
      cards: z.array(
        z.object({
          key: z.string().min(1),
          title: z.string(),
          type: z.string().nullable(),
          priority: z.string().nullable(),
          labels: z.array(z.string()),
        }),
      ),
    }),
  ),
});

const TicketDetailSchema = z.object({
  identifier: z.string().min(1),
  title: z.string(),
  column: z.string(),
  body: z.string(),
  priority: z.string().nullable(),
  updatedAt: z.string().min(1).nullable().optional(),
});

const CreateResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), key: z.string().min(1) }),
  z.object({ status: z.literal("failed"), reason: WriteFailReasonSchema }),
]);

const UpdateResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    key: z.string().min(1),
    updatedAt: z.string().min(1).nullable().optional(),
  }),
  z.object({ status: z.literal("failed"), reason: WriteFailReasonSchema }),
]);

export type CloudTicketsStoreOptions = {
  baseUrl: string | (() => string | undefined | Promise<string | undefined>);
  getToken: () => string | undefined | Promise<string | undefined>;
  getActor?: () => string | undefined | Promise<string | undefined>;
  projectResolver: Pick<DocumentProjectResolver, "resolve" | "resolveOutcome">;
  resolveSessionCwd: (sessionId: string) => string | undefined;
  resolveSessionProject?: (sessionId: string) => string | undefined;
  fetch?: ProjectFetch;
  timeoutMs?: number;
};

type LoopRpcResponse = {
  result?: unknown;
  error?: {
    code?: unknown;
    message?: unknown;
    data?: { reason?: unknown };
  };
};

const toFailReason = (raw: unknown): TicketsStoreErrorCode | undefined => {
  const parsed = WriteFailReasonSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
};

export class CloudTicketsStore implements TicketsStore {
  readonly #baseUrl: CloudTicketsStoreOptions["baseUrl"];
  readonly #getToken: CloudTicketsStoreOptions["getToken"];
  readonly #getActor: CloudTicketsStoreOptions["getActor"];
  readonly #projectResolver: CloudTicketsStoreOptions["projectResolver"];
  readonly #resolveSessionCwd: CloudTicketsStoreOptions["resolveSessionCwd"];
  readonly #resolveSessionProject: CloudTicketsStoreOptions["resolveSessionProject"];
  readonly #fetch: ProjectFetch;
  readonly #timeoutMs: number;

  constructor(opts: CloudTicketsStoreOptions) {
    this.#baseUrl = opts.baseUrl;
    this.#getToken = opts.getToken;
    this.#getActor = opts.getActor;
    this.#projectResolver = opts.projectResolver;
    this.#resolveSessionCwd = opts.resolveSessionCwd;
    this.#resolveSessionProject = opts.resolveSessionProject;
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = Math.max(1, Math.floor(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  }

  resolveOutcomeForSession = async (
    sessionId: string,
    cwd?: string,
  ): Promise<ProjectResolution> => {
    const explicit = this.#resolveSessionProject?.(sessionId)?.trim();
    if (explicit) return { status: "resolved", projectKey: explicit, source: "fallback" };
    const resolvedCwd = cwd ?? this.#resolveSessionCwd(sessionId);
    return this.#projectResolver.resolveOutcome({
      sessionId,
      ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
    });
  };

  resolveProject = async (sessionId: string): Promise<string | undefined> => {
    const explicit = this.#resolveSessionProject?.(sessionId)?.trim();
    if (explicit) return explicit;
    const cwd = this.#resolveSessionCwd(sessionId);
    return this.#projectResolver.resolve({
      sessionId,
      ...(cwd !== undefined ? { cwd } : {}),
    });
  };

  async #actor(): Promise<string> {
    const raw = (await this.#getActor?.())?.trim();
    return (raw && raw.length > 0 ? `agent:${raw}` : "agent").slice(0, 100);
  }

  async #rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const rawBase = typeof this.#baseUrl === "function" ? await this.#baseUrl() : this.#baseUrl;
    const baseUrl = rawBase ? normalizeGatewayBaseUrl(rawBase) : undefined;
    const token = await this.#getToken();
    if (!baseUrl || !token) {
      throw new TicketsStoreError("unauthenticated", "Not signed in to Cycle cloud");
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.#timeoutMs);
    let res: Response;
    try {
      res = await this.#fetch(`${baseUrl}/loop/rpc`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: ctrl.signal,
      });
    } catch {
      throw new TicketsStoreError("offline", "offline: loop server is unreachable");
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401) {
      throw new TicketsStoreError("unauthenticated", "Not signed in to Cycle cloud");
    }
    if (res.status === 403) {
      throw new TicketsStoreError("forbidden", "forbidden: permission denied");
    }
    if (!res.ok) {
      throw new TicketsStoreError("offline", `offline: loop server returned HTTP ${res.status}`);
    }
    let body: LoopRpcResponse;
    try {
      body = (await res.json()) as LoopRpcResponse;
    } catch {
      throw new TicketsStoreError("unavailable", "unavailable: invalid response from loop server");
    }
    if (!body || typeof body !== "object") {
      throw new TicketsStoreError("unavailable", "unavailable: invalid response from loop server");
    }
    if (body.error !== undefined) {
      const reason = toFailReason(body.error.data?.reason);
      const message =
        typeof body.error.message === "string" && body.error.message.trim().length > 0
          ? body.error.message.trim()
          : undefined;
      throw new TicketsStoreError(reason ?? "refused", message);
    }
    return body.result;
  }

  listTickets = async (input: {
    sessionId: string;
    project: string;
    column?: string | undefined;
  }): Promise<TicketSummary[]> => {
    const raw = await this.#rpc(LOOP_BOARD_GET, { project: input.project });
    const parsed = BoardSchema.safeParse(raw);
    if (!parsed.success) {
      throw new TicketsStoreError("unavailable", "unavailable: unexpected board payload");
    }
    const filter = input.column?.trim().toLowerCase();
    const out: TicketSummary[] = [];
    for (const col of parsed.data.columns) {
      if (filter && col.name.toLowerCase() !== filter) continue;
      for (const card of col.cards) {
        out.push({
          key: card.key,
          title: card.title,
          column: col.name,
          stateType: col.stateType,
          type: card.type,
          priority: card.priority,
          labels: [...card.labels],
        });
      }
    }
    return out;
  };

  readTicket = async (input: {
    sessionId: string;
    project: string;
    key: string;
  }): Promise<TicketDetail | undefined> => {
    let rawTicket: unknown;
    try {
      rawTicket = await this.#rpc(LOOP_TICKET_GET, {
        project: input.project,
        key: input.key,
      });
    } catch (err) {
      if (err instanceof TicketsStoreError && err.code === "not_found") return undefined;
      throw err;
    }
    const parsed = TicketDetailSchema.safeParse(rawTicket);
    if (!parsed.success) {
      throw new TicketsStoreError("unavailable", "unavailable: unexpected ticket payload");
    }
    const detail = parsed.data;
    let stateType: LP.LoopColumn["stateType"] | undefined;
    try {
      const rawBoard = await this.#rpc(LOOP_BOARD_GET, { project: input.project });
      const board = BoardSchema.safeParse(rawBoard);
      if (board.success) {
        stateType = board.data.columns.find((c) => c.name === detail.column)?.stateType;
      }
    } catch {}
    const inBacklog =
      stateType !== undefined
        ? stateType === "backlog"
        : detail.column.trim().toLowerCase() === "backlog";
    return {
      key: detail.identifier,
      title: detail.title,
      column: detail.column,
      ...(stateType !== undefined ? { stateType } : {}),
      inBacklog,
      body: detail.body,
      priority: detail.priority,
      updatedAt: detail.updatedAt ?? null,
    };
  };

  createTicket = async (input: {
    sessionId: string;
    project: string;
    title: string;
    body: string;
    type: LP.LoopTicketType;
    priority?: LP.LoopTicketPriority | null | undefined;
    idempotencyKey?: string | undefined;
  }): Promise<LP.LoopTicketsCreateResult> => {
    const raw = await this.#rpc(LOOP_TICKETS_CREATE, {
      project: input.project,
      title: input.title,
      body: input.body,
      type: input.type,
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      actor: await this.#actor(),
      actorKind: "desktop",
    });
    const parsed = CreateResultSchema.safeParse(raw);
    if (!parsed.success) {
      return { status: "failed", reason: "refused" };
    }
    return parsed.data;
  };

  updateTicket = async (input: {
    sessionId: string;
    project: string;
    key: string;
    title?: string | undefined;
    body?: string | undefined;
    priority?: LP.LoopTicketPriority | null | undefined;
    expectedUpdatedAt: string | null;
  }): Promise<LP.LoopTicketsUpdateResult> => {
    const raw = await this.#rpc(LOOP_TICKETS_UPDATE, {
      project: input.project,
      key: input.key,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      expectedUpdatedAt: input.expectedUpdatedAt,
      actor: await this.#actor(),
      actorKind: "desktop",
    });
    const parsed = UpdateResultSchema.safeParse(raw);
    if (!parsed.success) {
      return { status: "failed", reason: "refused" };
    }
    return parsed.data;
  };
}
