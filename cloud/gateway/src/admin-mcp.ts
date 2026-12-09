import { z } from "zod";
import { type Authenticator, requireAuth } from "./auth.ts";
import * as H from "./http.ts";
import * as LC from "./loop-control.ts";
import { scrub } from "./models/compat.ts";
import type { BrokerFetch } from "./oidc-broker.ts";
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
const MEMBER_TOOL_NAMES = new Set<Name>(["create_project", "update_project", "delete_project"]);
const MEMBER_TOOLS = TOOLS.filter((t) => MEMBER_TOOL_NAMES.has(t.name));
const ITSAPLAN_VERIFY_TIMEOUT_MS = 15_000;
const parseMcpMessage = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {}
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .join("\n");
    if (!data) continue;
    try {
      const msg: unknown = JSON.parse(data);
      if (H.isRecord(msg) && msg.id === 1) return msg;
    } catch {}
  }
  return null;
};
const matchesProjectKey = (data: Record<string, unknown>, requested: string): boolean => {
  const key = typeof data.key === "string" ? data.key : undefined;
  const ref = typeof data.ref === "string" ? data.ref : undefined;
  if (ref === requested || key === requested) return true;
  const dot = requested.indexOf(".");
  if (dot === -1) return false;
  const [team, shortKey] = [requested.slice(0, dot), requested.slice(dot + 1)];
  const teamSlug =
    typeof data.teamSlug === "string"
      ? data.teamSlug
      : H.isRecord(data.team) && typeof data.team.slug === "string"
        ? data.team.slug
        : undefined;
  return key === shortKey && teamSlug === team;
};
const normalizePlanUrl = (raw: string): string | null => {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password || u.search || u.hash) return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
};
async function verifyItsaplanOwner(opts: {
  key: string;
  planKey: string;
  planUrl: string;
  fetchFn: BrokerFetch;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { key, planKey, planUrl, fetchFn } = opts;
  if (!normalizePlanUrl(planUrl)) return { ok: false, reason: "invalid planUrl" };
  let res: Response;
  try {
    res = await fetchFn(planUrl, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(ITSAPLAN_VERIFY_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${planKey}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_project", arguments: { projectKey: key } },
      }),
    });
  } catch {
    return { ok: false, reason: "failed to verify itsaplan project ownership" };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      reason: `itsaplan rejected the credential or request (HTTP ${res.status})`,
    };
  }
  let bodyText: string;
  try {
    bodyText = await res.text();
  } catch {
    return { ok: false, reason: "failed to read itsaplan response" };
  }
  const msg = parseMcpMessage(bodyText);
  if (!H.isRecord(msg)) return { ok: false, reason: "unexpected response from itsaplan" };
  if (msg.error !== undefined)
    return { ok: false, reason: "itsaplan rejected get_project request" };
  const result = H.isRecord(msg.result) ? msg.result : null;
  const content = result && Array.isArray(result.content) ? result.content : [];
  const first = content[0];
  const text = H.isRecord(first) && typeof first.text === "string" ? first.text : "";
  if (result?.isError === true) return { ok: false, reason: "itsaplan get_project failed" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "unexpected get_project response from itsaplan" };
  }
  if (!H.isRecord(parsed))
    return { ok: false, reason: "unexpected get_project response from itsaplan" };
  if (parsed.ok === false) return { ok: false, reason: "itsaplan get_project failed" };
  const data = H.isRecord(parsed.data) ? parsed.data : parsed;
  if (!matchesProjectKey(data, key))
    return { ok: false, reason: `itsaplan returned a different project than ${key}` };
  const role =
    H.isRecord(data.viewer) && typeof data.viewer.role === "string" ? data.viewer.role : null;
  if (role !== "owner")
    return {
      ok: false,
      reason: `only the itsaplan project owner can manage a Cycle Project for ${key}`,
    };
  return { ok: true };
}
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
type McpDeps = Mcp0 &
  Mcp1 & {
    listDegradedProjects?: () => readonly LC.DegradedProject[];
    fetch?: BrokerFetch;
    planUrl?: string;
  };
export function createAdminMcp(deps: McpDeps): AdminMcp {
  const {
    store,
    auth,
    fetch: fetchFn = fetch,
    planUrl: trustedPlanUrl = LC.DEFAULT_PLAN_URL,
  } = deps;
  const trustedPlanNorm = normalizePlanUrl(trustedPlanUrl);
  const checkMemberPlanUrl = (raw: string | undefined): string | null => {
    if (raw === undefined) return null;
    return trustedPlanNorm && normalizePlanUrl(raw) === trustedPlanNorm
      ? null
      : "non-admin users can only use the gateway itsaplan URL";
  };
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
    actor: T.User,
    inp: T.ProjectInput,
    isNew: boolean,
    m: Record<string, unknown>,
  ) => {
    try {
      LC.configFileOf(inp);
    } catch (e) {
      return fail(scrub(H.errMsg(e), [inp.planKey, inp.repo.token]));
    }
    const autoMerge = (inp.settings as { repo?: { autoMerge?: unknown } } | null)?.repo?.autoMerge;
    if (isNew && inp.repo.forge === "gitlab" && typeof autoMerge !== "boolean")
      return fail(
        "settings.repo.autoMerge is required for a GitLab Project: false leaves each merge to a person, true lets the Loop merge",
      );
    const isAdmin = actor.role === "admin";
    const r = isNew
      ? store.createProject(inp)
      : isAdmin
        ? store.updateProject(inp)
        : store.updateProjectByCreator(inp, actor.id);
    if (r === "forbidden")
      return fail(`forbidden: only the creator or an admin can update project ${k}`);
    if (typeof r === "string")
      return fail(`project ${k} ${r === "exists" ? "already exists" : "not found"}`);
    const action = isNew
      ? isAdmin
        ? "project.created"
        : "project.create_by_owner"
      : isAdmin
        ? "project.updated"
        : "project.update_by_owner";
    audit(actor.id, action, "project", k, m);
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
  const run: { [K in Name]: (a: Args<K>, actor: T.User) => Out } = {
    list_users: (a) => {
      const f = { ...(a.status ? { status: a.status } : {}), ...(a.q ? { q: a.q } : {}) };
      return ok({ users: store.listUsers(f).map(({ updatedAt: _u, ...u }) => u) });
    },
    set_user_status: (a, actor) => {
      const r = store.setUserStatus(a.userId, a.status);
      if (typeof r === "string") return fail(guardMsg(r, a.userId));
      const c = { revokedSessions: r.revokedSessions, revokedTokens: r.revokedTokens };
      audit(actor.id, "user.status_set", "user", a.userId, { status: a.status, ...c });
      return ok({ id: r.user.id, status: r.user.status, ...c });
    },
    set_user_role: (a, actor) => {
      const r = store.setUserRole(a.userId, a.role);
      if (typeof r === "string") return fail(guardMsg(r, a.userId));
      audit(actor.id, "user.role_set", "user", a.userId, { role: a.role });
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
      audit(actor.id, "token.revoked", "gateway_token", String(a.tokenId), m);
      return ok({ tokenId: a.tokenId, revoked: true });
    },
    revoke_user_tokens: (a, actor) => {
      if (!store.getUserById(a.userId)) return fail(`user ${a.userId} not found`);
      const [rt, rs] = [
        store.revokeUserGatewayTokens(a.userId),
        store.revokeUserSessions(a.userId),
      ];
      const c = { revokedTokens: rt, revokedSessions: rs };
      audit(actor.id, "user.tokens_revoked", "user", a.userId, c);
      return ok({ userId: a.userId, ...c });
    },
    list_audit_logs: (a) => {
      const uOpt = a.userId ? { userId: a.userId } : {};
      const f = { ...uOpt, ...(a.action ? { action: a.action } : {}), limit: a.limit ?? 50 };
      return ok({ logs: store.listAuditLogs(f) });
    },
    mint_executor_token: (a, actor) => {
      const [token, scopes] = [generateGatewayToken(), [EXECUTOR_TOKEN_SCOPE]];
      const inp = { userId: actor.id, label: a.label, tokenHash: H.sha256Hex(token), scopes };
      const m = store.mintGatewayTokenReplacingLabel(inp);
      const meta = { label: m.token.label, scopes, replaced: m.revokedCount };
      audit(actor.id, "token.executor_minted", "gateway_token", String(m.token.id), meta);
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
      saveProj(a.key, actor, { ...buildProj(a), createdByUserId: actor.id }, true, {
        forge: a.repo.forge,
      }),
    update_project: (a, actor) => {
      const cur = store.getProject(a.key);
      if (!cur) return fail(`project ${a.key} not found`);
      if (actor.role !== "admin" && cur.createdByUserId !== actor.id)
        return fail(`forbidden: only the creator or an admin can update project ${a.key}`);
      const top = (["name", "planKey", "planUrl", "settings"] as const).filter(
        (k) => a[k] !== undefined,
      );
      const changed = [...top, ...Object.keys(a.repo ?? {}).map((k) => `repo.${k}`)];
      return saveProj(a.key, actor, buildProj(a, cur), false, { changed });
    },
    delete_project: (a, actor) => {
      if (actor.role === "admin") {
        if (!store.deleteProject(a.key)) return fail(`project ${a.key} not found`);
        audit(actor.id, "project.deleted", "project", a.key);
      } else {
        const r = store.deleteProjectByCreator(a.key, actor.id);
        if (r === "not_found") return fail(`project ${a.key} not found`);
        if (r === "forbidden")
          return fail(`forbidden: only the creator or an admin can delete project ${a.key}`);
        audit(actor.id, "project.delete_by_owner", "project", a.key);
      }
      notifyProj = a.key;
      return ok({ key: a.key, deleted: true });
    },
    add_project_member: (a, actor) => memOp(a, actor.id, true),
    remove_project_member: (a, actor) => memOp(a, actor.id, false),
  };
  const runMemberCreate = async (a: Args<"create_project">, actor: T.User): Promise<Out> => {
    const urlErr = checkMemberPlanUrl(a.planUrl);
    if (urlErr) return fail(urlErr);
    const check = await verifyItsaplanOwner({
      key: a.key,
      planKey: a.planKey,
      planUrl: trustedPlanUrl,
      fetchFn,
    });
    return check.ok
      ? store.transaction(() => run.create_project({ ...a, planUrl: trustedPlanUrl }, actor))
      : fail(check.reason);
  };
  const runMemberUpdate = async (a: Args<"update_project">, actor: T.User): Promise<Out> => {
    const cur = store.getProject(a.key);
    if (!cur) return fail(`project ${a.key} not found`);
    if (cur.createdByUserId !== actor.id)
      return fail(`forbidden: only the creator or an admin can update project ${a.key}`);
    const urlErr = checkMemberPlanUrl(a.planUrl);
    if (urlErr) return fail(urlErr);
    const check = await verifyItsaplanOwner({
      key: a.key,
      planKey: a.planKey ?? cur.planKey,
      planUrl: trustedPlanUrl,
      fetchFn,
    });
    if (!check.ok) return fail(check.reason);
    const updArgs = a.planUrl !== undefined ? { ...a, planUrl: trustedPlanUrl } : a;
    return store.transaction(() => run.update_project(updArgs, actor));
  };
  const callTool = async (params: unknown, actor: T.User) => {
    const p = o({ name: z.string(), arguments: z.unknown().optional() }).safeParse(params);
    if (!p.success) return { error: { code: -32602, message: "invalid params" } };
    if (!Object.hasOwn(DEFS, p.data.name))
      return { error: { code: -32602, message: `unknown tool: ${p.data.name}` } };
    const [name, isList] = [p.data.name as Name, p.data.name.startsWith("list_")];
    if (actor.role !== "admin" && !MEMBER_TOOL_NAMES.has(name)) return "forbidden" as const;
    notifyProj = undefined;
    let out: Out;
    try {
      const parsed = DEFS[name][0].parse(p.data.arguments ?? {});
      const invoke = () => (run[name] as (a: unknown, actor: T.User) => Out)(parsed, actor);
      if (name === "create_project" && actor.role !== "admin") {
        out = await runMemberCreate(parsed as Args<"create_project">, actor);
      } else if (name === "update_project" && actor.role !== "admin") {
        out = await runMemberUpdate(parsed as Args<"update_project">, actor);
      } else {
        out = isList ? invoke() : store.transaction(invoke);
      }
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
  };
  return {
    async handle(req, path) {
      if (path !== "/mcp") return null;
      if (req.method !== "POST") return H.methodNotAllowed("POST");
      const ctx = requireAuth(req, auth, false);
      if (ctx instanceof Response) return ctx;
      const rpc = await H.parseJsonRpcRequest(req, 1024 * 1024);
      if (rpc instanceof Response) return rpc;
      if (rpc.id === undefined) return H.empty(202);
      const reply = (b: { result: unknown } | { error: { code: number; message: string } }) =>
        H.json(200, { jsonrpc: "2.0", id: rpc.id, ...b });
      if (Object.hasOwn(STATIC, rpc.method)) return reply({ result: STATIC[rpc.method] });
      if (rpc.method === "tools/list")
        return reply({ result: { tools: ctx.user.role === "admin" ? TOOLS : MEMBER_TOOLS } });
      if (rpc.method === "tools/call") {
        const res = await callTool(rpc.params, ctx.user);
        return res === "forbidden" ? H.forbidden() : reply(res);
      }
      return reply({ error: { code: -32601, message: `method not found: ${rpc.method}` } });
    },
  };
}
