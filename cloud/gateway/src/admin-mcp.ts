import { z } from "zod";
import { type Authenticator, requireAuth } from "./auth.ts";
import * as H from "./http.ts";
import * as LC from "./loop-control.ts";
import type * as T from "./store/types.ts";
import { EXECUTOR_TOKEN_SCOPE, generateGatewayToken } from "./tokens.ts";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export type AdminMcp = { handle(req: Request, path: string): Promise<Response | null> };
type Out = { result: unknown; isError?: boolean };
const [o, trim] = [z.object, (n: number) => z.string().trim().min(1).max(n)];
const [Status, Role] = [z.enum(["active", "disabled"]), z.enum(["admin", "member"])];
const Forge = z.enum(["github", "gitlab"]);
const Key = z.string().trim().regex(LC.PROJECT_KEY_PATTERN, "not an itsaplan project key").max(64);
const [Secret, S1, S100, S200] = [trim(4096), z.string().min(1), trim(100), trim(200).optional()];
const CRepo = o({ forge: Forge, url: trim(500), defaultBranch: S200, token: Secret.optional() });
const URepo = CRepo.partial().extend({ token: Secret.nullable().optional() }).optional();
const PBase = o({ key: Key, name: S100, planKey: Secret, planUrl: z.url().optional() });
const CreateProj = PBase.extend({
  repo: CRepo,
  settings: z.record(z.string(), z.unknown()).optional(),
});
const UpdateProj = CreateProj.partial().extend({ key: Key, repo: URepo });
const Lim = z.number().int().min(1).max(200).optional();
const TokFilter = o({ userId: S1.optional(), includeRevoked: z.boolean().optional() });
const AudFilter = o({ userId: S1.optional(), action: S1.optional(), limit: Lim });
const DEFS = {
  list_users: [o({ status: Status.optional(), q: z.string().max(200).optional() }), "List users"],
  set_user_status: [o({ userId: S1, status: Status }), "Set user status"],
  set_user_role: [o({ userId: S1, role: Role }), "Set user role"],
  list_tokens: [TokFilter, "List tokens"],
  revoke_token: [o({ tokenId: z.number().int().positive() }), "Revoke token by id"],
  revoke_user_tokens: [o({ userId: S1 }), "Revoke user tokens and sessions"],
  list_audit_logs: [AudFilter, "List audit logs"],
  mint_executor_token: [o({ label: S100 }), "Mint loop:executor token"],
  list_executors: [o({ includeRevoked: z.boolean().optional() }), "List executors"],
  list_projects: [o({}), "List Cycle Projects"],
  create_project: [CreateProj, "Create Cycle Project"],
  update_project: [UpdateProj, "Update Cycle Project"],
  delete_project: [o({ key: Key }), "Delete Cycle Project"],
  add_project_member: [o({ key: Key, userId: S1 }), "Add Project member"],
  remove_project_member: [o({ key: Key, userId: S1 }), "Remove Project member"],
} as const;
type Name = keyof typeof DEFS;
type Args<K extends Name> = z.infer<(typeof DEFS)[K][0]>;
const toSchema = (n: Name) => z.toJSONSchema(DEFS[n][0], { io: "input" });
const TOOLS = (Object.keys(DEFS) as Name[]).map((n) => ({
  name: n,
  description: DEFS[n][1],
  inputSchema: toSchema(n),
}));
const tokMeta = ({ tokenHash: _h, ...r }: T.GatewayTokenRecord) => r;
const LAST_ADM = "refused: this would leave the gateway without an active admin";
const guardMsg = (g: T.GuardError, id: string) =>
  g === "not_found" ? `user ${id} not found` : LAST_ADM;
const buildProj = (a: Args<"update_project">, cur?: T.ProjectRecord): T.ProjectInput => {
  const [r, cr] = [a.repo, cur?.repo];
  const token = r?.token === undefined ? (cr?.token ?? null) : r.token;
  const [forge, br] = [
    r?.forge ?? cr?.forge ?? "github",
    r?.defaultBranch ?? cr?.defaultBranch ?? "main",
  ];
  const repo = { forge, url: r?.url ?? cr?.url ?? "", defaultBranch: br, token };
  const [name, planKey] = [a.name ?? cur?.name ?? a.key, a.planKey ?? cur?.planKey ?? ""];
  const planUrl = a.planUrl ?? cur?.planUrl ?? LC.DEFAULT_PLAN_URL;
  return { key: a.key, name, planKey, planUrl, repo, settings: a.settings ?? cur?.settings ?? {} };
};
type LiveExec = { tokenId: number; connectedAt: string; queued?: boolean };
type LoopK = "projectsChanged" | "runningProjects" | "degradedProjects";
type Mcp0 = { store: T.GatewayStore; auth: Authenticator; loop?: Pick<LC.LoopControlPlane, LoopK> };
type Mcp1 = { listConnectedExecutors?: () => readonly LiveExec[]; onMutate?: () => void };
type McpDeps = Mcp0 & Mcp1 & { listDegradedProjects?: () => readonly LC.DegradedProject[] };
export function createAdminMcp(deps: McpDeps): AdminMcp {
  const { store, auth } = deps;
  const ok = (result: unknown): Out => ({ result });
  const fail = (error: string): Out => ({ result: { error }, isError: true });
  let notifyProj: string | undefined;
  const audit = (
    act: string,
    action: string,
    t: string,
    id: string,
    m?: Record<string, unknown>,
  ) => {
    const ex = m ? { meta: m } : {};
    store.addAuditLog({ actorUserId: act, action, targetType: t, targetId: id, ...ex });
  };
  const fmtProj = (
    p: T.ProjectRecord,
    m: T.ProjectMemberDetail[],
    rSet: Set<string>,
    g?: LC.DegradedProject,
  ) => {
    const { forge, url, defaultBranch, token } = p.repo;
    const repo = { forge, url, defaultBranch, hasToken: token !== null };
    const h = { key: p.key, name: p.name, planUrl: p.planUrl, hasPlanKey: p.planKey !== "", repo };
    const d = g ? { problem: g.reason, problemAt: g.at } : {};
    const ts = { createdAt: p.createdAt, updatedAt: p.updatedAt };
    return { ...h, settings: p.settings, members: m, running: rSet.has(p.key), ...d, ...ts };
  };
  const viewProjs = (list: T.ProjectRecord[], key?: string) => {
    const [m, rSet] = [
      store.listProjectMemberDetails(key),
      new Set(deps.loop?.runningProjects() ?? []),
    ];
    const deg = new Map((deps.loop?.degradedProjects() ?? []).map((d) => [d.projectKey, d]));
    return list.map((p) => fmtProj(p, m.get(p.key) ?? [], rSet, deg.get(p.key)));
  };
  const saveProj = (
    k: string,
    act: string,
    inp: T.ProjectInput,
    isNew: boolean,
    m: Record<string, unknown>,
  ) => {
    try {
      LC.configFileOf(inp);
    } catch (e) {
      return fail(H.errMsg(e));
    }
    const autoMerge = (inp.settings as { repo?: { autoMerge?: unknown } } | null)?.repo?.autoMerge;
    if (isNew && inp.repo.forge === "gitlab" && typeof autoMerge !== "boolean")
      return fail(
        "settings.repo.autoMerge is required for a GitLab Project: false leaves each merge to a person, true lets the Loop merge",
      );
    const r = isNew ? store.createProject(inp) : store.updateProject(inp);
    if (typeof r === "string")
      return fail(`project ${k} ${r === "exists" ? "already exists" : "not found"}`);
    audit(act, isNew ? "project.created" : "project.updated", "project", k, m);
    notifyProj = k;
    return ok(viewProjs([r], k)[0]);
  };
  const memOp = (a: { key: string; userId: string }, actor: string, add: boolean) => {
    const r = add
      ? store.addProjectMember(a.key, a.userId)
      : !store.getProject(a.key)
        ? "project_not_found"
        : store.removeProjectMember(a.key, a.userId)
          ? "ok"
          : "not_member";
    if (r === "project_not_found") return fail(`project ${a.key} not found`);
    if (r === "user_not_found") return fail(`user ${a.userId} not found`);
    if (r === "not_member") return fail(`user ${a.userId} is not a member of ${a.key}`);
    const action = add ? "project.member_added" : "project.member_removed";
    audit(actor, action, "project", a.key, { userId: a.userId });
    return ok({ key: a.key, userId: a.userId, member: add });
  };
  const run: { [K in Name]: (a: Args<K>, actor: string) => Out } = {
    list_users: (a) => {
      const f = { ...(a.status ? { status: a.status } : {}), ...(a.q ? { q: a.q } : {}) };
      return ok({ users: store.listUsers(f).map(({ updatedAt: _u, ...u }) => u) });
    },
    set_user_status: (a, actor) => {
      const r = store.setUserStatus(a.userId, a.status);
      if (typeof r === "string") return fail(guardMsg(r, a.userId));
      const c = { revokedSessions: r.revokedSessions, revokedTokens: r.revokedTokens };
      audit(actor, "user.status_set", "user", a.userId, { status: a.status, ...c });
      return ok({ id: r.user.id, status: r.user.status, ...c });
    },
    set_user_role: (a, actor) => {
      const r = store.setUserRole(a.userId, a.role);
      if (typeof r === "string") return fail(guardMsg(r, a.userId));
      audit(actor, "user.role_set", "user", a.userId, { role: a.role });
      return ok({ id: r.id, role: r.role });
    },
    list_tokens: (a) => {
      const uOpt = a.userId ? { userId: a.userId } : {};
      const f = { ...uOpt, includeRevoked: a.includeRevoked ?? false };
      return ok({ tokens: store.listGatewayTokens(f).map(tokMeta) });
    },
    revoke_token: (a, actor) => {
      const prev = store.getGatewayToken(a.tokenId);
      if (!store.revokeGatewayToken(a.tokenId))
        return fail(`token ${a.tokenId} not found or already revoked`);
      const m = { byAdmin: true, ownerUserId: prev?.userId ?? null };
      audit(actor, "token.revoked", "gateway_token", String(a.tokenId), m);
      return ok({ tokenId: a.tokenId, revoked: true });
    },
    revoke_user_tokens: (a, actor) => {
      if (!store.getUserById(a.userId)) return fail(`user ${a.userId} not found`);
      const [rt, rs] = [
        store.revokeUserGatewayTokens(a.userId),
        store.revokeUserSessions(a.userId),
      ];
      const c = { revokedTokens: rt, revokedSessions: rs };
      audit(actor, "user.tokens_revoked", "user", a.userId, c);
      return ok({ userId: a.userId, ...c });
    },
    list_audit_logs: (a) => {
      const uOpt = a.userId ? { userId: a.userId } : {};
      const f = { ...uOpt, ...(a.action ? { action: a.action } : {}), limit: a.limit ?? 50 };
      return ok({ logs: store.listAuditLogs(f) });
    },
    mint_executor_token: (a, actor) => {
      const [token, scopes] = [generateGatewayToken(), [EXECUTOR_TOKEN_SCOPE]];
      const inp = { userId: actor, label: a.label, tokenHash: H.sha256Hex(token), scopes };
      const m = store.mintGatewayTokenReplacingLabel(inp);
      const meta = { label: m.token.label, scopes, replaced: m.revokedCount };
      audit(actor, "token.executor_minted", "gateway_token", String(m.token.id), meta);
      const { id, label, createdAt } = m.token;
      return ok({ id, label, token, scopes, createdAt, replaced: m.revokedCount });
    },
    list_executors: (a) => {
      const live = new Map((deps.listConnectedExecutors?.() ?? []).map((e) => [e.tokenId, e]));
      const rows = store.listExecutorTokens(a.includeRevoked ?? false);
      const executors = rows.map(({ tokenHash: _h, ...t }) => {
        const l = live.get(t.id);
        const cOpt = l ? { connectedAt: l.connectedAt, ...(l.queued ? { queued: true } : {}) } : {};
        const okOwner = t.ownerStatus === "active" && t.ownerRole === "admin";
        return {
          ...t,
          eligible: t.revokedAt === null && okOwner,
          connected: l !== undefined,
          ...cOpt,
        };
      });
      const d = deps.listDegradedProjects ? { degradedProjects: deps.listDegradedProjects() } : {};
      return ok({ executors, ...d });
    },
    list_projects: () => ok({ projects: viewProjs(store.listProjects()) }),
    create_project: (a, actor) =>
      saveProj(a.key, actor, buildProj(a), true, { forge: a.repo.forge }),
    update_project: (a, actor) => {
      const cur = store.getProject(a.key);
      if (!cur) return fail(`project ${a.key} not found`);
      const top = (["name", "planKey", "planUrl", "settings"] as const).filter(
        (k) => a[k] !== undefined,
      );
      const changed = [...top, ...Object.keys(a.repo ?? {}).map((k) => `repo.${k}`)];
      return saveProj(a.key, actor, buildProj(a, cur), false, { changed });
    },
    delete_project: (a, actor) => {
      if (!store.deleteProject(a.key)) return fail(`project ${a.key} not found`);
      audit(actor, "project.deleted", "project", a.key);
      notifyProj = a.key;
      return ok({ key: a.key, deleted: true });
    },
    add_project_member: (a, actor) => memOp(a, actor, true),
    remove_project_member: (a, actor) => memOp(a, actor, false),
  };
  const callTool = (params: unknown, actor: string) => {
    const p = o({ name: z.string(), arguments: z.unknown().optional() }).safeParse(params);
    if (!p.success) return { error: { code: -32602, message: "invalid params" } };
    if (!Object.hasOwn(DEFS, p.data.name))
      return { error: { code: -32602, message: `unknown tool: ${p.data.name}` } };
    const [name, isList] = [p.data.name as Name, p.data.name.startsWith("list_")];
    notifyProj = undefined;
    let out: Out;
    try {
      const parsed = DEFS[name][0].parse(p.data.arguments ?? {});
      const invoke = () => (run[name] as (a: unknown, actor: string) => Out)(parsed, actor);
      out = isList ? invoke() : store.transaction(invoke);
    } catch (e) {
      if (e instanceof z.ZodError) {
        const msg = e.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
        out = fail(`invalid arguments: ${msg}`);
      } else {
        console.error("admin mcp tool failed", name);
        out = fail("internal error");
      }
    }
    if (!out.isError && notifyProj) deps.loop?.projectsChanged(notifyProj);
    if (!out.isError && !isList) deps.onMutate?.();
    const content = [{ type: "text", text: JSON.stringify(out.result, null, 2) }];
    return { result: { content, ...(out.isError ? { isError: true } : {}) } };
  };
  const serverInfo = { name: "cycle-gateway-admin", version: "0.1.0" };
  const info = { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo };
  const STATIC: Record<string, unknown> = {
    initialize: info,
    ping: {},
    "tools/list": { tools: TOOLS },
  };
  return {
    async handle(req, path) {
      if (path !== "/mcp") return null;
      if (req.method !== "POST") return H.methodNotAllowed("POST");
      const ctx = requireAuth(req, auth, true);
      if (ctx instanceof Response) return ctx;
      const rpc = await H.parseJsonRpcRequest(req, 1024 * 1024);
      if (rpc instanceof Response) return rpc;
      if (rpc.id === undefined) return H.empty(202);
      const reply = (b: { result: unknown } | { error: { code: number; message: string } }) =>
        H.json(200, { jsonrpc: "2.0", id: rpc.id, ...b });
      if (Object.hasOwn(STATIC, rpc.method)) return reply({ result: STATIC[rpc.method] });
      if (rpc.method === "tools/call") return reply(callTool(rpc.params, ctx.user.id));
      return reply({ error: { code: -32601, message: `method not found: ${rpc.method}` } });
    },
  };
}
