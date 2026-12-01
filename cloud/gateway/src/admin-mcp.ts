import { z } from "zod";
import type { Authenticator } from "./auth.ts";
import {
  configFileOf,
  DEFAULT_PLAN_URL,
  type LoopControlPlane,
  PROJECT_KEY_PATTERN,
} from "./loop-control.ts";
import { sha256Hex } from "./oidc-broker.ts";
import type {
  GatewayStore,
  GatewayTokenRecord,
  GuardError,
  ProjectInput,
  ProjectRecord,
} from "./store/types.ts";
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
/** An itsaplan project key: `CYC`, or `<team>.KEY` when the bare key is ambiguous. */
const ProjectKey = z
  .string()
  .trim()
  .regex(PROJECT_KEY_PATTERN, "not an itsaplan project key")
  .max(64);
const Forge = z.enum(["github", "gitlab"]);
const Secret = z.string().trim().min(1).max(4096);
const Settings = z.record(z.string(), z.unknown());
const SETTINGS_HELP =
  "settings: every other loop setting as written in a loop.json entry (devAgent, qaAgent, reviewAgent, models and efforts, workers, research, design, planning, prReview, operator, concurrency, tuning, daemonUpdateHoldMinutes, autoLabel, featureType, bugType, repo.mergeMethod, repo.ciChecks, repo.autoMerge (required for a new GitLab Project: false leaves the merge to a person), verification, delivery.moveToDoneOnMerge, graphFromIssueBody); left out means the defaults.";

/**
 * D4.2 / D23 N3: a new GitLab Project must say whether the Loop merges (`settings.repo.autoMerge`). One made before
 * this was asked is let be: it merges as before (`update_project` does not ask).
 */
const autoMergeUnsaid = (input: ProjectInput): string | null => {
  if (input.repo.forge !== "gitlab") return null;
  const repo = (input.settings as { repo?: { autoMerge?: unknown } } | null)?.repo;
  return typeof repo?.autoMerge === "boolean"
    ? null
    : "settings.repo.autoMerge is required for a GitLab Project: false leaves each merge to a person, true lets the Loop merge";
};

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
  list_projects: defineTool(
    "list_projects",
    "List Projects with their itsaplan link, repository, settings, members and whether the Loop is running them. Never returns the itsaplan key or the repository token, only whether they are set.",
    z.object({}),
  ),
  create_project: defineTool(
    "create_project",
    `Link an existing itsaplan project as a Cycle Project; the Loop starts running it at once. key is the itsaplan project key. planKey is an itsaplan API key for that project (kept on the server, never returned). repo.token is required for GitLab. ${SETTINGS_HELP}`,
    z.object({
      key: ProjectKey,
      name: z.string().trim().min(1).max(100),
      planKey: Secret,
      planUrl: z.url().optional(),
      repo: z.object({
        forge: Forge,
        url: z.string().trim().min(1).max(500),
        defaultBranch: z.string().trim().min(1).max(200).optional(),
        token: Secret.optional(),
      }),
      settings: Settings.optional(),
    }),
  ),
  update_project: defineTool(
    "update_project",
    `Change a Project. Only the fields given change; settings, when given, replaces the whole settings object (read it with list_projects first). repo.token: null removes it. The Loop picks up a change when the Project's current step ends; a change to settings.tuning only applies from the next step without a restart. ${SETTINGS_HELP}`,
    z.object({
      key: ProjectKey,
      name: z.string().trim().min(1).max(100).optional(),
      planKey: Secret.optional(),
      planUrl: z.url().optional(),
      repo: z
        .object({
          forge: Forge.optional(),
          url: z.string().trim().min(1).max(500).optional(),
          defaultBranch: z.string().trim().min(1).max(200).optional(),
          token: Secret.nullable().optional(),
        })
        .optional(),
      settings: Settings.optional(),
    }),
  ),
  delete_project: defineTool(
    "delete_project",
    "Remove a Project and its members from Cycle. The Loop stops it when its current step ends. The itsaplan project and the Loop's run history are kept; creating the same key again picks the history up.",
    z.object({ key: ProjectKey }),
  ),
  add_project_member: defineTool(
    "add_project_member",
    "Let a user see a Project (its board, runs and timeline). Admins see every Project without being members.",
    z.object({ key: ProjectKey, userId: z.string().min(1) }),
  ),
  remove_project_member: defineTool(
    "remove_project_member",
    "Stop a user from seeing a Project. Takes effect on their next request.",
    z.object({ key: ProjectKey, userId: z.string().min(1) }),
  ),
} as const;

type ToolName = keyof typeof TOOLS;

/** Checks a Project the way the Loop will read it; the message never holds the keys. */
const checkProject = (input: ProjectInput): string | null => {
  try {
    configFileOf(input);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : "invalid project";
  }
};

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
  loop?: Pick<LoopControlPlane, "projectsChanged" | "runningProjects" | "degradedProjects">;
}): AdminMcp {
  const { store, auth } = deps;

  /** What an admin sees of a Project: never the itsaplan key or the repository token. */
  const projectView = (p: ProjectRecord) => {
    const running = new Set(deps.loop?.runningProjects() ?? []);
    const degraded = deps.loop?.degradedProjects().find((d) => d.projectKey === p.key);
    return {
      key: p.key,
      name: p.name,
      planUrl: p.planUrl,
      hasPlanKey: p.planKey !== "",
      repo: {
        forge: p.repo.forge,
        url: p.repo.url,
        defaultBranch: p.repo.defaultBranch,
        hasToken: p.repo.token !== null,
      },
      settings: p.settings,
      members: store.listProjectMembers(p.key).map((m) => {
        const user = store.getUserById(m.userId);
        return { userId: m.userId, email: user?.email ?? null, name: user?.name ?? null };
      }),
      running: running.has(p.key),
      ...(degraded !== undefined ? { problem: degraded.reason, problemAt: degraded.at } : {}),
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  };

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
      case "list_projects": {
        TOOLS.list_projects.schema.parse(args);
        return { result: { projects: store.listProjects().map(projectView) } };
      }
      case "create_project": {
        const a = TOOLS.create_project.schema.parse(args) as {
          key: string;
          name: string;
          planKey: string;
          planUrl?: string;
          repo: { forge: "github" | "gitlab"; url: string; defaultBranch?: string; token?: string };
          settings?: Record<string, unknown>;
        };
        const input: ProjectInput = {
          key: a.key,
          name: a.name,
          planKey: a.planKey,
          planUrl: a.planUrl ?? DEFAULT_PLAN_URL,
          repo: {
            forge: a.repo.forge,
            url: a.repo.url,
            defaultBranch: a.repo.defaultBranch ?? "main",
            token: a.repo.token ?? null,
          },
          settings: a.settings ?? {},
        };
        const problem = checkProject(input) ?? autoMergeUnsaid(input);
        if (problem !== null) return fail(problem);
        const created = store.createProject(input);
        if (created === "exists") return fail(`project ${a.key} already exists`);
        store.addAuditLog({
          actorUserId: actor,
          action: "project.created",
          targetType: "project",
          targetId: a.key,
          meta: { forge: input.repo.forge },
        });
        deps.loop?.projectsChanged(a.key);
        return { result: projectView(created) };
      }
      case "update_project": {
        const a = TOOLS.update_project.schema.parse(args) as {
          key: string;
          name?: string;
          planKey?: string;
          planUrl?: string;
          repo?: {
            forge?: "github" | "gitlab";
            url?: string;
            defaultBranch?: string;
            token?: string | null;
          };
          settings?: Record<string, unknown>;
        };
        const current = store.getProject(a.key);
        if (current === null) return fail(`project ${a.key} not found`);
        const input: ProjectInput = {
          key: current.key,
          name: a.name ?? current.name,
          planKey: a.planKey ?? current.planKey,
          planUrl: a.planUrl ?? current.planUrl,
          repo: {
            forge: a.repo?.forge ?? current.repo.forge,
            url: a.repo?.url ?? current.repo.url,
            defaultBranch: a.repo?.defaultBranch ?? current.repo.defaultBranch,
            token: a.repo?.token === undefined ? current.repo.token : a.repo.token,
          },
          settings: a.settings ?? current.settings,
        };
        const problem = checkProject(input);
        if (problem !== null) return fail(problem);
        const updated = store.updateProject(input);
        if (updated === "not_found") return fail(`project ${a.key} not found`);
        // Names of what changed, never the values: two of them are secrets.
        const changed = [
          ...(a.name !== undefined ? ["name"] : []),
          ...(a.planKey !== undefined ? ["planKey"] : []),
          ...(a.planUrl !== undefined ? ["planUrl"] : []),
          ...Object.keys(a.repo ?? {}).map((k) => `repo.${k}`),
          ...(a.settings !== undefined ? ["settings"] : []),
        ];
        store.addAuditLog({
          actorUserId: actor,
          action: "project.updated",
          targetType: "project",
          targetId: a.key,
          meta: { changed },
        });
        deps.loop?.projectsChanged(a.key);
        return { result: projectView(updated) };
      }
      case "delete_project": {
        const a = TOOLS.delete_project.schema.parse(args) as { key: string };
        if (!store.deleteProject(a.key)) return fail(`project ${a.key} not found`);
        store.addAuditLog({
          actorUserId: actor,
          action: "project.deleted",
          targetType: "project",
          targetId: a.key,
        });
        deps.loop?.projectsChanged(a.key);
        return { result: { key: a.key, deleted: true } };
      }
      case "add_project_member": {
        const a = TOOLS.add_project_member.schema.parse(args) as { key: string; userId: string };
        const r = store.addProjectMember(a.key, a.userId);
        if (r === "project_not_found") return fail(`project ${a.key} not found`);
        if (r === "user_not_found") return fail(`user ${a.userId} not found`);
        store.addAuditLog({
          actorUserId: actor,
          action: "project.member_added",
          targetType: "project",
          targetId: a.key,
          meta: { userId: a.userId },
        });
        return { result: { key: a.key, userId: a.userId, member: true } };
      }
      case "remove_project_member": {
        const a = TOOLS.remove_project_member.schema.parse(args) as {
          key: string;
          userId: string;
        };
        if (store.getProject(a.key) === null) return fail(`project ${a.key} not found`);
        if (!store.removeProjectMember(a.key, a.userId))
          return fail(`user ${a.userId} is not a member of ${a.key}`);
        store.addAuditLog({
          actorUserId: actor,
          action: "project.member_removed",
          targetType: "project",
          targetId: a.key,
          meta: { userId: a.userId },
        });
        return { result: { key: a.key, userId: a.userId, member: false } };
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
