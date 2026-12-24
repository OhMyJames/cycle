import { DEFAULT_WEB_SESSION_TTL_MS } from "./config.ts";
import { forbidden, sha256Hex, unauthorized } from "./http.ts";
import { type SigningKey, verifyJwt } from "./keys.ts";
import { ACCESS_TOKEN_AUDIENCE } from "./oidc-broker.ts";
import type { GatewayStore, User } from "./store/types.ts";
import { readWebSessionCookie, resolveWebSession, verifyWebCsrf } from "./web-session.ts";

export const GATEWAY_TOKEN_PREFIX = "cyc_gw_";
export const isPrivilegedLoopScope = (s: string) => s.trim().toLowerCase().startsWith("loop:");
type Kind = "session" | "gateway_token" | "web_cookie" | "mcp_projects";
export type AuthContext = { user: User; authKind: Kind; tokenId?: number; scopes?: string[] };
type Fail0 = "missing" | "invalid" | "revoked";
export type AuthFailureReason = Fail0 | "account_disabled" | "forbidden_scope" | "csrf_failed";
export type AuthAttempt = { ok: true; ctx: AuthContext } | { ok: false; reason: AuthFailureReason };
export type AuthOptions = { allowExecutorToken?: boolean; allowWebCookie?: boolean };
type RequireAuthOptions = { admin?: boolean; allowWebCookie?: boolean };
export type Authenticator = {
  authenticate(req: Request): AuthContext | null;
  authenticateDetailed(req: Request, opts?: AuthOptions): AuthAttempt;
};
export const bearerOf = (req: Request): string | null =>
  /^Bearer +(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
export const requireAuth = (
  req: Request,
  auth: Authenticator,
  adminOrOpts: boolean | RequireAuthOptions = false,
) => {
  const admin = typeof adminOrOpts === "boolean" ? adminOrOpts : Boolean(adminOrOpts.admin);
  const allowWebCookie =
    typeof adminOrOpts === "boolean" ? false : Boolean(adminOrOpts.allowWebCookie);
  const a = auth.authenticateDetailed(req, allowWebCookie ? { allowWebCookie: true } : undefined);
  if (!a.ok) {
    if (a.reason === "forbidden_scope") return forbidden();
    if (a.reason === "csrf_failed") return forbidden("csrf_failed");
    return unauthorized();
  }
  return admin && a.ctx.user.role !== "admin" ? forbidden() : a.ctx;
};
type AuthDeps = {
  store: GatewayStore;
  key: SigningKey;
  baseUrl: string;
  now?: () => number;
  webSessionTtlMs?: number;
};
export function createAuthenticator(deps: AuthDeps): Authenticator {
  const {
    store,
    key,
    baseUrl,
    now = Date.now,
    webSessionTtlMs = DEFAULT_WEB_SESSION_TTL_MS,
  } = deps;
  const allowedOrigin = new URL(baseUrl).origin;
  const fail = (reason: AuthFailureReason): AuthAttempt => ({ ok: false, reason });
  const authenticateDetailed = (req: Request, opts?: AuthOptions): AuthAttempt => {
    const token = bearerOf(req);
    if (!token) {
      if (!opts?.allowWebCookie || req.headers.has("authorization")) return fail("missing");
      if (!readWebSessionCookie(req)) return fail("missing");
      const resolved = resolveWebSession(store, req, { now, sessionTtlMs: webSessionTtlMs });
      if (!resolved) return fail("invalid");
      if (req.method !== "GET" && !verifyWebCsrf(req, resolved.session.csrfToken, allowedOrigin))
        return fail("csrf_failed");
      return { ok: true, ctx: { user: resolved.user, authKind: "web_cookie" } };
    }
    if (token.startsWith(GATEWAY_TOKEN_PREFIX)) {
      const hit = store.getGatewayTokenAuthByHash(sha256Hex(token));
      if (!hit) return fail("invalid");
      const { token: rec, user } = hit;
      if (user.status !== "active") return fail("account_disabled");
      if (rec.revokedAt !== null) return fail("revoked");
      if (rec.scopes.some(isPrivilegedLoopScope) && !opts?.allowExecutorToken)
        return fail("forbidden_scope");
      const last = rec.lastUsedAt === null ? Number.NaN : Date.parse(rec.lastUsedAt);
      if (!Number.isFinite(last) || now() - last >= 60_000) store.touchGatewayToken(rec.id);
      const authKind = "gateway_token" as const;
      return { ok: true, ctx: { user, authKind, tokenId: rec.id, scopes: rec.scopes } };
    }
    const nowSeconds = Math.floor(now() / 1000);
    const c = verifyJwt(key, token, {
      issuer: baseUrl,
      audience: ACCESS_TOKEN_AUDIENCE,
      nowSeconds,
    });
    const projects =
      c?.typ === "cycle_mcp_projects" &&
      new URL(req.url).pathname === new URL(`${baseUrl}/v1/me`).pathname &&
      req.method === "GET";
    const user =
      (c?.typ === "access" || projects) && typeof c?.sub === "string"
        ? store.getUserById(c.sub)
        : null;
    if (!user) return fail("invalid");
    return user.status === "active"
      ? { ok: true, ctx: { user, authKind: projects ? "mcp_projects" : "session" } }
      : fail("account_disabled");
  };
  const authenticate = (r: Request) => {
    const a = authenticateDetailed(r);
    return a.ok ? a.ctx : null;
  };
  return { authenticate, authenticateDetailed };
}
