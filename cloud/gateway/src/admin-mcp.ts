import { z } from "zod";
import type { Authenticator } from "./auth.ts";
import { sha256Hex } from "./oidc-broker.ts";
import type { GatewayStore, GatewayTokenRecord, GuardError } from "./store/types.ts";
import { EXECUTOR_TOKEN_SCOPE, generateGatewayToken } from "./tokens.ts";

export const MCP_PROTOCOL_VERSION = "2025-03-26";

const noStore = { "cache-control": "no-store" };
const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...noStore, ...extra },
  });

const RpcRequest = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string(),
  params: z.unknown().optional(),
});

const Status = z.enum(["active", "disabled"]);
const Role = z.enum(["admin", "member"]);
const Id = z.number().int().positive();

type Tool = {
  name: string;
  description: string;
  schema: z.ZodType;
  inputSchema: Record<string, unknown>;
};

const defineTool = <S extends z.ZodType>(name: string, description: string, schema: S): Tool => ({
  name,
  description,
  schema,
  inputSchema: z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>,
});

const TOOLS = {
  list_users: defineTool(
    "list_users",
    "List users with role, status, number of active gateway tokens and last seen time. Optional filters: status, q (substring of email or name).",
    z.object({ status: Status.optional(), q: z.string().max(200).optional() }),
  ),
  set_user_status: defineTool(
    "set_user_status",
    "Enable (active) or disable a user. Disabling also revokes all of the user's login sessions and gateway tokens. The last active admin cannot be disabled.",
    z.object({ userId: z.string().min(1), status: Status }),
  ),
  set_user_role: defineTool(
    "set_user_role",
    "Set a user's role to admin or member. The last active admin cannot be demoted.",
    z.object({ userId: z.string().min(1), role: Role }),
  ),
  list_tokens: defineTool(
    "list_tokens",
    "List gateway tokens (metadata only, never plaintext or hash). Optional: userId, includeRevoked (default false).",
    z.object({ userId: z.string().min(1).optional(), includeRevoked: z.boolean().optional() }),
  ),
  revoke_token: defineTool(
    "revoke_token",
    "Revoke any gateway token by its numeric id.",
    z.object({ tokenId: Id }),
  ),
  revoke_user_tokens: defineTool(
    "revoke_user_tokens",
    "Revoke all active gateway tokens and login sessions of one user.",
    z.object({ userId: z.string().min(1) }),
  ),
  list_audit_logs: defineTool(
    "list_audit_logs",
    "Query recent audit logs, newest first. Optional: userId (actor), action, limit (default 50, max 200).",
    z.object({
      userId: z.string().min(1).optional(),
      action: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }),
  ),
  mint_executor_token: defineTool(
    "mint_executor_token",
    "Mint a privileged loop:executor gateway token for an executor daemon. Replaces any existing active token of the calling admin with the same label.",
    z.object({ label: z.string().trim().min(1).max(100) }),
  ),
  list_executors: defineTool(
    "list_executors",
    "List loop:executor tokens with owner eligibility and connection status (metadata only, never plaintext or hash). Optional: includeRevoked (default false).",
    z.object({ includeRevoked: z.boolean().optional() }),
  ),
} as const;

type ToolName = keyof typeof TOOLS;

const tokenMeta = (t: GatewayTokenRecord) => ({
  id: t.id,
  userId: t.userId,
  label: t.label,
  scopes: t.scopes,
  createdAt: t.createdAt,
  lastUsedAt: t.lastUsedAt,
  revokedAt: t.revokedAt,
});

const guardMessage = (g: GuardError, userId: string) =>
  g === "not_found"
    ? `user ${userId} not found`
    : "refused: this would leave the gateway without an active admin";

export type AdminMcp = {
  /** `path` has the base path stripped. Null when it is not /mcp. */
  handle(request: Request, path: string): Promise<Response | null>;
};

export function createAdminMcp(deps: {
  store: GatewayStore;
  auth: Authenticator;
  listConnectedExecutors?: () => readonly {
    tokenId: number;
    connectedAt: string;
    queued?: boolean;
  }[];
  listDegradedProjects?: () => readonly { projectKey: string; reason: string; at: string }[];
}): AdminMcp {
  const { store, auth } = deps;

  type Outcome = { result: unknown; isError?: boolean };
  const fail = (message: string): Outcome => ({ result: { error: message }, isError: true });

  const run = (name: ToolName, args: unknown, actor: string): Outcome => {
    switch (name) {
      case "list_users": {
        const a = TOOLS.list_users.schema.parse(args) as {
          status?: "active" | "disabled";
          q?: string;
        };
        return {
          result: {
            users: store.listUsers(a).map((u) => ({
              id: u.id,
              email: u.email,
              name: u.name,
              role: u.role,
              status: u.status,
              activeTokenCount: u.activeTokenCount,
              lastSeenAt: u.lastSeenAt,
              createdAt: u.createdAt,
            })),
          },
        };
      }
      case "set_user_status": {
        const a = TOOLS.set_user_status.schema.parse(args) as {
          userId: string;
          status: "active" | "disabled";
        };
        const r = store.setUserStatus(a.userId, a.status);
        if (typeof r === "string") return fail(guardMessage(r, a.userId));
        store.addAuditLog({
          actorUserId: actor,
          action: "user.status_set",
          targetType: "user",
          targetId: a.userId,
          meta: {
            status: a.status,
            revokedSessions: r.revokedSessions,
            revokedTokens: r.revokedTokens,
          },
        });
        return {
          result: {
            id: r.user.id,
            status: r.user.status,
            revokedSessions: r.revokedSessions,
            revokedTokens: r.revokedTokens,
          },
        };
      }
      case "set_user_role": {
        const a = TOOLS.set_user_role.schema.parse(args) as {
          userId: string;
          role: "admin" | "member";
        };
        const r = store.setUserRole(a.userId, a.role);
        if (typeof r === "string") return fail(guardMessage(r, a.userId));
        store.addAuditLog({
          actorUserId: actor,
          action: "user.role_set",
          targetType: "user",
          targetId: a.userId,
          meta: { role: a.role },
        });
        return { result: { id: r.id, role: r.role } };
      }
      case "list_tokens": {
        const a = TOOLS.list_tokens.schema.parse(args) as {
          userId?: string;
          includeRevoked?: boolean;
        };
        return {
          result: {
            tokens: store
              .listGatewayTokens({
                ...(a.userId ? { userId: a.userId } : {}),
                includeRevoked: a.includeRevoked ?? false,
              })
              .map(tokenMeta),
          },
        };
      }
      case "revoke_token": {
        const a = TOOLS.revoke_token.schema.parse(args) as { tokenId: number };
        const existing = store.getGatewayToken(a.tokenId);
        if (!store.revokeGatewayToken(a.tokenId))
          return fail(`token ${a.tokenId} not found or already revoked`);
        store.addAuditLog({
          actorUserId: actor,
          action: "token.revoked",
          targetType: "gateway_token",
          targetId: String(a.tokenId),
          meta: { byAdmin: true, ownerUserId: existing?.userId ?? null },
        });
        return { result: { tokenId: a.tokenId, revoked: true } };
      }
      case "revoke_user_tokens": {
        const a = TOOLS.revoke_user_tokens.schema.parse(args) as { userId: string };
        if (!store.getUserById(a.userId)) return fail(`user ${a.userId} not found`);
        const revokedTokens = store.revokeUserGatewayTokens(a.userId);
        const revokedSessions = store.revokeUserSessions(a.userId);
        store.addAuditLog({
          actorUserId: actor,
          action: "user.tokens_revoked",
          targetType: "user",
          targetId: a.userId,
          meta: { revokedTokens, revokedSessions },
        });
        return { result: { userId: a.userId, revokedTokens, revokedSessions } };
      }
      case "list_audit_logs": {
        const a = TOOLS.list_audit_logs.schema.parse(args) as {
          userId?: string;
          action?: string;
          limit?: number;
        };
        return { result: { logs: store.listAuditLogs({ ...a, limit: a.limit ?? 50 }) } };
      }
      case "mint_executor_token": {
        const a = TOOLS.mint_executor_token.schema.parse(args) as { label: string };
        const token = generateGatewayToken();
        const { token: record, revokedCount } = store.mintGatewayTokenReplacingLabel({
          userId: actor,
          label: a.label,
          tokenHash: sha256Hex(token),
          scopes: [EXECUTOR_TOKEN_SCOPE],
        });
        store.addAuditLog({
          actorUserId: actor,
          action: "token.executor_minted",
          targetType: "gateway_token",
          targetId: String(record.id),
          meta: { label: record.label, scopes: record.scopes, replaced: revokedCount },
        });
        return {
          result: {
            id: record.id,
            label: record.label,
            token,
            scopes: record.scopes,
            createdAt: record.createdAt,
            replaced: revokedCount,
          },
        };
      }
      case "list_executors": {
        const a = TOOLS.list_executors.schema.parse(args) as { includeRevoked?: boolean };
        const liveByTokenId = new Map(
          (deps.listConnectedExecutors?.() ?? []).map((entry) => [entry.tokenId, entry]),
        );
        const owners = new Map<string, ReturnType<GatewayStore["getUserById"]>>();
        const ownerOf = (userId: string) => {
          if (!owners.has(userId)) owners.set(userId, store.getUserById(userId));
          return owners.get(userId) ?? null;
        };
        const executors = store
          .listGatewayTokens({ includeRevoked: a.includeRevoked ?? false })
          .filter((t) => t.scopes.includes(EXECUTOR_TOKEN_SCOPE))
          .map((t) => {
            const owner = ownerOf(t.userId);
            const live = liveByTokenId.get(t.id);
            return {
              ...tokenMeta(t),
              ownerEmail: owner?.email ?? null,
              ownerRole: owner?.role ?? null,
              ownerStatus: owner?.status ?? null,
              eligible:
                t.revokedAt === null && owner?.status === "active" && owner?.role === "admin",
              connected: live !== undefined,
              ...(live ? { connectedAt: live.connectedAt } : {}),
              ...(live?.queued ? { queued: true } : {}),
            };
          });
        return {
          result: {
            executors,
            ...(deps.listDegradedProjects !== undefined
              ? { degradedProjects: deps.listDegradedProjects() }
              : {}),
          },
        };
      }
    }
  };

  const callTool = (params: unknown, actor: string) => {
    const p = z.object({ name: z.string(), arguments: z.unknown().optional() }).safeParse(params);
    if (!p.success) return { error: { code: -32602, message: "invalid params" } };
    if (!Object.hasOwn(TOOLS, p.data.name))
      return { error: { code: -32602, message: `unknown tool: ${p.data.name}` } };
    let outcome: Outcome;
    try {
      outcome = run(p.data.name as ToolName, p.data.arguments ?? {}, actor);
    } catch (error) {
      if (error instanceof z.ZodError) {
        outcome = fail(
          `invalid arguments: ${error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
        );
      } else {
        console.error("admin mcp tool failed", p.data.name);
        outcome = fail("internal error");
      }
    }
    return {
      result: {
        content: [{ type: "text", text: JSON.stringify(outcome.result, null, 2) }],
        ...(outcome.isError ? { isError: true } : {}),
      },
    };
  };

  return {
    async handle(request, path) {
      if (path !== "/mcp") return null;
      if (request.method !== "POST")
        return new Response(null, { status: 405, headers: { allow: "POST", ...noStore } });
      const attempt = auth.authenticateDetailed(request);
      if (!attempt.ok) {
        if (attempt.reason === "forbidden_scope") return json(403, { error: "forbidden" });
        return json(
          401,
          { error: "unauthorized" },
          { "www-authenticate": 'Bearer realm="cycle-gateway"' },
        );
      }
      const { ctx } = attempt;
      if (ctx.user.role !== "admin") return json(403, { error: "forbidden" });

      let raw: unknown;
      try {
        raw = await request.json();
      } catch {
        return json(400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "parse error" },
        });
      }
      const rpc = RpcRequest.safeParse(raw);
      if (!rpc.success)
        return json(400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "invalid request" },
        });
      const { id, method, params } = rpc.data;
      if (id === undefined) return new Response(null, { status: 202, headers: noStore });

      const reply = (body: { result: unknown } | { error: { code: number; message: string } }) =>
        json(200, { jsonrpc: "2.0", id, ...body });

      switch (method) {
        case "initialize":
          return reply({
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: "cycle-gateway-admin", version: "0.1.0" },
            },
          });
        case "ping":
          return reply({ result: {} });
        case "tools/list":
          return reply({
            result: {
              tools: Object.values(TOOLS).map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema,
              })),
            },
          });
        case "tools/call":
          return reply(callTool(params, ctx.user.id));
        default:
          return reply({ error: { code: -32601, message: `method not found: ${method}` } });
      }
    },
  };
}
