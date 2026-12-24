import { randomBytes, randomUUID } from "node:crypto";
import type { GatewayConfig } from "./config.ts";
import * as H from "./http.ts";
import { type SigningKey, signJwt, verifyJwt } from "./keys.ts";
import { type McpProjectAccess, matchesMcpRedirect } from "./mcp-config.ts";
import { createMcpProjectsClient } from "./mcp-projects-client.ts";
import type { GatewayStore, User } from "./store/types.ts";
import {
  parseCookies,
  resolveWebSession,
  verifyWebCsrf,
  WEB_SESSION_COOKIE,
} from "./web-session.ts";
export type McpRequest = {
  clientId: string;
  resource: string;
  scopes: string[];
  projectAccess?: McpProjectAccess;
};
export type McpGrant = McpRequest & {
  id: string;
  userId: string;
  projects: string[];
  expiresAt: number;
};
type Core = {
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
  nonce: string;
  mcp?: McpRequest;
  grantId?: string;
};
type Pending = {
  projects: string[];
  core: Core;
  userId: string;
  csrf: string;
  sessionHash: string;
  expires: number;
};
const rnd = () => randomBytes(32).toString("base64url");
const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
const json = (status: number, body: unknown) =>
  H.json(status, body, { "cache-control": "no-store" });
const unavailable = () => json(503, { error: "temporarily_unavailable" });
const validScopes = (scopes: string[]) =>
  scopes.includes("cycle:read") && scopes.every((s) => s === "cycle:read" || s === "cycle:write");
const hasProjects = (params: URLSearchParams) => params.has("project") || params.has("projects");
const htmlHeaders = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
export function createMcpDelegation(
  deps: {
    config: GatewayConfig;
    store: GatewayStore;
    key: SigningKey;
    now?: () => number;
    fetch?: (u: string, i?: RequestInit) => Promise<Response>;
  },
  complete: (core: Core, userId: string) => Response,
) {
  const { config, store, key, now = Date.now, fetch: request = fetch } = deps;
  const pending = new Map<string, Pending>();
  const web = (req: Request) =>
    resolveWebSession(store, req, { now, sessionTtlMs: config.web.sessionTtlMs });
  const projectList = createMcpProjectsClient({ baseUrl: config.baseUrl, key, now, request });
  const findClient = (id: string) => config.mcp?.clients.find((c) => c.clientId === id);
  const grant = (id: string | undefined): McpGrant | null => {
    if (!config.mcp || !id) return null;
    const row = store.getMcpGrant(id);
    if (!row || row.revokedAt) return null;
    const g = JSON.parse(row.data) as McpGrant;
    const client = findClient(g.clientId);
    return g.expiresAt > now() / 1000 &&
      g.resource === config.mcp.resource &&
      client &&
      (g.projectAccess === undefined ||
        (g.projectAccess === "member" &&
          client.projectAccess === "member" &&
          validScopes(g.scopes) &&
          new Set(g.scopes).size === g.scopes.length &&
          g.projects.length === 0)) &&
      store.getUserById(g.userId)?.status === "active"
      ? g
      : null;
  };
  const claims = (raw: string) =>
    config.mcp
      ? verifyJwt(key, raw, {
          issuer: config.baseUrl,
          audience: config.mcp.resource,
          nowSeconds: Math.floor(now() / 1000),
        })
      : null;
  const approve = (core: Core, mcp: McpRequest, userId: string, projects: string[]) => {
    const g: McpGrant = {
      ...mcp,
      projects,
      id: randomUUID(),
      userId,
      expiresAt: Math.floor(now() / 1000) + 30 * 86400,
    };
    store.transaction(() => {
      store.putMcpGrant(g.id, g.userId, JSON.stringify(g));
      store.addAuditLog({
        actorUserId: g.userId,
        action: "mcp.granted",
        targetType: "mcp_grant",
        targetId: g.id,
      });
    });
    return complete({ ...core, grantId: g.id }, userId);
  };
  return {
    projectList,
    grant,
    parse(q: URLSearchParams): McpRequest | null {
      if ([...q.keys()].some((k) => q.getAll(k).length !== 1)) return null;
      const clientId = q.get("client_id") ?? "";
      const client = findClient(clientId);
      const requested = (q.get("scope") ?? "").split(" ").filter(Boolean);
      const scopes = [...new Set(requested)];
      if (
        !client ||
        !matchesMcpRedirect(client, q.get("redirect_uri") ?? "") ||
        q.getAll("resource").length !== 1 ||
        q.get("resource") !== config.mcp?.resource ||
        !validScopes(scopes)
      )
        return null;
      if (client.projectAccess === "member")
        return requested.length === scopes.length && !hasProjects(q)
          ? { clientId, resource: config.mcp.resource, scopes, projectAccess: client.projectAccess }
          : null;
      return { clientId, resource: config.mcp.resource, scopes };
    },
    async authorizeUser(req: Request, user: User, core: Core): Promise<Response> {
      if (!config.mcp || !core.mcp) return unavailable();
      const client = findClient(core.mcp.clientId);
      if (!client || client.projectAccess !== core.mcp.projectAccess) return unavailable();
      const member = core.mcp.projectAccess === "member";
      let projects: string[] = [];
      if (!member) {
        try {
          projects = await projectList(user.id);
        } catch {
          return unavailable();
        }
      }
      const previous = web(req);
      if (parseCookies(req)[WEB_SESSION_COOKIE] && (!previous || previous.user.id !== user.id))
        return json(409, { error: "account_mismatch" });
      if (member) return approve(core, core.mcp, user.id, []);
      let session = previous?.session;
      let cookie: string | undefined;
      if (!session) {
        const raw = rnd();
        session = store.createWebSession({
          userId: user.id,
          sessionHash: H.sha256Hex(raw),
          csrfToken: rnd(),
          expiresAt: new Date(now() + config.web.sessionTtlMs).toISOString(),
          maxExpiresAt: new Date(now() + config.web.sessionMaxTtlMs).toISOString(),
        });
        cookie = `${WEB_SESSION_COOKIE}=${raw}; Path=${config.basePath || "/"}; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(config.web.sessionTtlMs / 1000)}`;
      }
      for (const [id, item] of pending) if (item.expires <= now()) pending.delete(id);
      if (pending.size >= 1000) return unavailable();
      const id = rnd();
      pending.set(id, {
        projects,
        core,
        userId: user.id,
        csrf: session.csrfToken,
        sessionHash: session.sessionHash,
        expires: now() + 300_000,
      });
      const checks = (name: string, values: string[]) =>
        values
          .map(
            (v) =>
              `<label><input type="checkbox" name="${name}" value="${esc(v)}" checked>${esc(v)}</label><br>`,
          )
          .join("");
      const body = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>授权 Cycle MCP</title><h1>授权 ${esc(client.name)}</h1><p>当前账号：${esc(user.name || user.email)}</p><p>仅允许本次选择的权限和项目。创建草稿不会派工，验收与合并仍须人工确认。</p><form method="post" action="${esc(`${config.baseUrl}/oauth/mcp/consent`)}"><input type="hidden" name="request" value="${id}"><input type="hidden" name="csrf" value="${esc(session.csrfToken)}"><h2>权限</h2>${checks("scope", core.mcp.scopes)}<h2>项目</h2>${checks("project", projects)}<button name="decision" value="allow">同意授权</button><button name="decision" value="deny">拒绝</button></form></html>`;
      const headers: Record<string, string> = {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      };
      if (cookie) headers["set-cookie"] = cookie;
      return new Response(body, { headers });
    },
    issue(g: McpGrant, refresh_token: string) {
      const iat = Math.floor(now() / 1000);
      const exp = Math.min(iat + 3600, g.expiresAt);
      const access_token = signJwt(key, {
        iss: config.baseUrl,
        sub: g.userId,
        aud: g.resource,
        typ: "mcp_access",
        iat,
        exp,
        jti: rnd(),
        grant_id: g.id,
        client_id: g.clientId,
      });
      return json(200, {
        token_type: "Bearer",
        expires_in: exp - iat,
        access_token,
        refresh_token,
        scope: g.scopes.join(" "),
      });
    },
    revokeAccess(raw: string, clientId: string) {
      const c = claims(raw);
      const g =
        c?.typ === "mcp_access" && typeof c.grant_id === "string" ? grant(c.grant_id) : null;
      if (g && g.clientId === clientId) store.revokeMcpGrant(g.id, g.userId);
    },
    async handle(req: Request, path: string): Promise<Response | null> {
      if (
        ![
          "/oauth/mcp/consent",
          "/v1/mcp/authorization",
          "/web/mcp/grants",
          "/web/mcp/apps",
          "/web/mcp/apps/revoke",
        ].includes(path) &&
        !path.startsWith("/web/mcp/grants/")
      )
        return null;
      if (!config.mcp) return json(404, { error: "not_found" });
      if (path === "/v1/mcp/authorization") {
        if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
        const raw = /^Bearer +(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
        const c = claims(raw);
        const g =
          c?.typ === "mcp_access" && typeof c.grant_id === "string" ? grant(c.grant_id) : null;
        if (
          !g ||
          c?.sub !== g.userId ||
          c?.client_id !== g.clientId ||
          !store.hasActiveMcpFamily(g.id)
        )
          return json(401, { active: false });
        const body = await H.readBoundedJson(req, 4096);
        if (
          typeof body === "string" ||
          !H.isRecord(body.value) ||
          body.value.resource !== g.resource
        )
          return json(401, { active: false });
        const member = g.projectAccess === "member";
        let visible: string[] = [];
        if (!member) {
          try {
            visible = await projectList(g.userId);
          } catch {
            return unavailable();
          }
        }
        const user = store.getUserById(g.userId);
        if (
          user?.status !== "active" ||
          !claims(raw) ||
          !grant(g.id) ||
          !store.hasActiveMcpFamily(g.id)
        )
          return json(401, { active: false });
        return json(200, {
          active: true,
          iss: config.baseUrl,
          aud: g.resource,
          exp: c?.exp,
          scope: g.scopes.join(" "),
          client_id: g.clientId,
          grant_id: g.id,
          ...(member ? { project_access: g.projectAccess } : {}),
          projects: member ? [] : g.projects.filter((p) => visible.includes(p)),
          user: { id: user.id, name: user.name, role: user.role, status: user.status },
        });
      }
      const resolved = web(req);
      if (!resolved) return json(401, { error: "unauthorized" });
      if (path === "/web/mcp/apps") {
        if (req.method !== "GET") return json(405, { error: "method_not_allowed" });
        const rows = store
          .listMcpGrants(resolved.user.id)
          .map((row) => {
            const g = JSON.parse(row.data) as McpGrant;
            const name =
              config.mcp?.clients.find((c) => c.clientId === g.clientId)?.name ?? g.clientId;
            const status =
              row.revokedAt || !store.hasActiveMcpFamily(g.id)
                ? "已撤销或会话失效"
                : g.expiresAt <= now() / 1000
                  ? "已到期"
                  : g.projectAccess === "member" && !grant(g.id)
                    ? "已失效"
                    : "有效";
            const projects =
              g.projectAccess === "member" ? "当前及未来加入的项目" : g.projects.join("、") || "无";
            return `<article><h2>${esc(name)}</h2><p>客户端：${esc(g.clientId)}</p><p>权限：${esc(g.scopes.join(" "))}</p><p>项目：${esc(projects)}</p><p>到期：${esc(new Date(g.expiresAt * 1000).toISOString())} · ${status}</p><form method="post" action="${esc(`${config.baseUrl}/web/mcp/apps/revoke`)}"><input type="hidden" name="csrf" value="${esc(resolved.session.csrfToken)}"><input type="hidden" name="id" value="${esc(g.id)}"><button>撤销此应用授权</button></form></article>`;
          })
          .join("");
        return new Response(
          `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>已授权应用</title><h1>已授权的 Cycle MCP 应用</h1><p>当前账号：${esc(resolved.user.name)}</p>${rows || "<p>尚无应用授权。</p>"}</html>`,
          { headers: htmlHeaders },
        );
      }
      if (path === "/web/mcp/apps/revoke") {
        if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
        const bytes = await H.readBoundedBytes(req, 4096);
        if (typeof bytes === "string") return json(400, { error: "invalid_request" });
        const f = new URLSearchParams(H.decodeUtf8(bytes));
        if (
          f.getAll("csrf").length !== 1 ||
          f.getAll("id").length !== 1 ||
          f.get("csrf") !== resolved.session.csrfToken ||
          req.headers.get("origin") !== new URL(config.baseUrl).origin
        )
          return json(403, { error: "forbidden" });
        const id = f.get("id") ?? "";
        const ok = store.transaction(() => {
          if (!store.revokeMcpGrant(id, resolved.user.id)) return false;
          store.addAuditLog({
            actorUserId: resolved.user.id,
            action: "mcp.revoked",
            targetType: "mcp_grant",
            targetId: id,
          });
          return true;
        });
        return ok
          ? new Response(null, {
              status: 303,
              headers: { location: `${config.baseUrl}/web/mcp/apps`, "cache-control": "no-store" },
            })
          : json(404, { error: "not_found" });
      }
      if (path === "/oauth/mcp/consent") {
        if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
        const bytes = await H.readBoundedBytes(req, 64 * 1024);
        if (typeof bytes === "string") return json(400, { error: "invalid_request" });
        const f = new URLSearchParams(H.decodeUtf8(bytes));
        if (["request", "csrf", "decision"].some((k) => f.getAll(k).length !== 1))
          return json(400, { error: "invalid_request" });
        const id = f.get("request") ?? "";
        const p = pending.get(id);
        if (
          !p ||
          p.expires <= now() ||
          p.userId !== resolved.user.id ||
          p.sessionHash !== resolved.session.sessionHash ||
          f.get("csrf") !== p.csrf ||
          req.headers.get("origin") !== new URL(config.baseUrl).origin
        )
          return json(403, { error: "forbidden" });
        pending.delete(id);
        if (f.get("decision") !== "allow") {
          const u = new URL(p.core.redirectUri);
          u.searchParams.set("error", "access_denied");
          u.searchParams.set("state", p.core.state);
          return new Response(null, {
            status: 302,
            headers: { location: u.href, "cache-control": "no-store" },
          });
        }
        const mcp = p.core.mcp;
        if (!mcp) return unavailable();
        const client = findClient(mcp.clientId);
        if (!client || client.projectAccess !== undefined || mcp.projectAccess !== undefined)
          return json(400, { error: "invalid_request" });
        let visible: string[];
        try {
          visible = await projectList(p.userId);
        } catch {
          return unavailable();
        }
        const scopes = [...new Set(f.getAll("scope"))];
        const projects = [...new Set(f.getAll("project"))];
        if (
          !scopes.includes("cycle:read") ||
          scopes.some((s) => !mcp.scopes.includes(s)) ||
          projects.some((pr) => !p.projects.includes(pr) || !visible.includes(pr)) ||
          p.expires <= now() ||
          !web(req)
        )
          return json(400, { error: "invalid_request" });
        return approve(p.core, { ...mcp, scopes }, p.userId, projects);
      }
      if (path === "/web/mcp/grants" && req.method === "GET")
        return json(200, {
          grants: store
            .listMcpGrants(resolved.user.id)
            .map((r) => ({ ...JSON.parse(r.data), revokedAt: r.revokedAt })),
        });
      if (!path.startsWith("/web/mcp/grants/") || req.method !== "DELETE")
        return json(405, { error: "method_not_allowed" });
      if (!verifyWebCsrf(req, resolved.session.csrfToken, new URL(config.baseUrl).origin))
        return json(403, { error: "forbidden" });
      const id = path.slice("/web/mcp/grants/".length);
      const ok = store.transaction(() => {
        if (!store.revokeMcpGrant(id, resolved.user.id)) return false;
        store.addAuditLog({
          actorUserId: resolved.user.id,
          action: "mcp.revoked",
          targetType: "mcp_grant",
          targetId: id,
        });
        return true;
      });
      return json(ok ? 200 : 404, { revoked: ok });
    },
  };
}
