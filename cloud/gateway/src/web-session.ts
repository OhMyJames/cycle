import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type GatewayConfig, LOOPBACK } from "./config.ts";
import * as H from "./http.ts";
import type { BrokerFetch } from "./oidc-broker.ts";
import type { GatewayStore, User, WebSession } from "./store/types.ts";

export const WEB_SESSION_COOKIE = "cycle_web_session";
export const WEB_LOGIN_COOKIE = "cycle_web_login";
export const WEB_CSRF_HEADER = "x-csrf-token";

export type WebSessionHandler = { handle(req: Request, path: string): Promise<Response | null> };
export type ResolvedWebSession = { session: WebSession; user: User };

type Endpoints = { authorization: string; token: string };
type LoginTxn = {
  verifier: string;
  nonce: string;
  bindHash: string;
  next: string;
  expires: number;
};

const rnd = (n = 32) => randomBytes(n).toString("base64url");
const s256 = (v: string) => createHash("sha256").update(v).digest("base64url");
const slash = (s: string) => (s.endsWith("/") ? s : `${s}/`);
const loopHttp = (u: URL) => u.protocol === "http:" && LOOPBACK.has(u.hostname);
const word = (v: unknown) =>
  typeof v === "string" && /^[a-z0-9_.-]{1,64}$/i.test(v) ? v : "unknown";
const eq = (a: string, b: string) => {
  const [l, r] = [Buffer.from(a), Buffer.from(b)];
  return l.length === r.length && timingSafeEqual(l, r);
};

class UpErr extends Error {}
const errName = (e: unknown) =>
  e instanceof UpErr ? e.message : e instanceof Error ? e.name : "unknown";
const must = (ok: boolean, msg: string) => {
  if (!ok) throw new UpErr(msg);
};
const tryUp = <R>(fn: () => R, msg: string): R => {
  try {
    return fn();
  } catch {
    throw new UpErr(msg);
  }
};

function prune<V extends { expires: number }>(map: Map<string, V>, ts: number) {
  for (const [k, v] of map) {
    if (v.expires <= ts || map.size >= 1000) map.delete(k);
    else break;
  }
}

function checkEp(raw: unknown, iss: URL): string {
  must(typeof raw === "string", "upstream discovery has no endpoints");
  const u = tryUp(() => new URL(raw as string), "upstream discovery invalid endpoint");
  const ok = (u.protocol === "https:" || (loopHttp(u) && loopHttp(iss))) && u.origin === iss.origin;
  must(ok && !u.username && !u.password && !u.hash, "upstream discovery untrusted endpoint");
  return u.href;
}

export function parseCookies(req: Request): Record<string, string> {
  const raw = req.headers.get("cookie");
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (name) out[name] = val;
  }
  return out;
}

export const readWebSessionCookie = (req: Request): string | null =>
  parseCookies(req)[WEB_SESSION_COOKIE] || null;

export function verifyWebCsrf(
  req: Request,
  expectedCsrfToken: string,
  allowedOrigin: string,
): boolean {
  const origin = req.headers.get("origin");
  if (!origin || origin !== allowedOrigin) return false;
  const header = req.headers.get(WEB_CSRF_HEADER);
  if (!header) return false;
  return eq(header, expectedCsrfToken);
}

export function resolveWebSession(
  store: GatewayStore,
  req: Request,
  opts: { now?: () => number; sessionTtlMs: number },
): ResolvedWebSession | null {
  const raw = readWebSessionCookie(req);
  if (!raw) return null;
  const hit = store.getWebSessionAuthByHash(H.sha256Hex(raw));
  if (hit?.user.status !== "active") return null;
  const ts = (opts.now ?? Date.now)();
  const expMs = Date.parse(hit.session.expiresAt);
  const maxMs = Date.parse(hit.session.maxExpiresAt);
  if (!Number.isFinite(expMs) || !Number.isFinite(maxMs) || expMs <= ts || maxMs <= ts) {
    store.deleteWebSessionByHash(hit.session.sessionHash);
    return null;
  }
  const targetMs = Math.min(ts + opts.sessionTtlMs, maxMs);
  if (targetMs - expMs >= 60_000) {
    const nextExp = new Date(targetMs).toISOString();
    store.touchWebSession(hit.session.id, nextExp);
    return { session: { ...hit.session, expiresAt: nextExp }, user: hit.user };
  }
  return hit;
}

function formatCookie(name: string, value: string, path: string, maxAgeSec: number): string {
  return `${name}=${value}; Path=${path}; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

function safeNextPath(raw: string | null, fallback: string): string {
  if (!raw || raw.length > 512 || !raw.startsWith("/") || raw.startsWith("//")) return fallback;
  if (raw.includes("\\")) return fallback;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return fallback;
  }
  return raw;
}

type WebSessionDeps = {
  config: GatewayConfig;
  store: GatewayStore;
  fetch?: BrokerFetch;
  now?: () => number;
  log?: (m: string) => void;
};

export function createWebSession(deps: WebSessionDeps): WebSessionHandler {
  const { config, store, fetch: doFetch = (u, i) => fetch(u, i), now = Date.now } = deps;
  const log = deps.log ?? ((m: string) => console.error(m));
  const cookiePath = config.basePath || "/";
  const defaultNext = `${config.basePath}/app`;
  const allowedOrigin = new URL(config.baseUrl).origin;
  const txns = new Map<string, LoginTxn>();
  let upstream: Promise<Endpoints> | undefined;

  const discover = (): Promise<Endpoints> => {
    upstream ??= (async () => {
      const iss = tryUp(() => new URL(slash(config.upstream.issuer)), "invalid upstream issuer");
      must(iss.protocol === "https:" || loopHttp(iss), "untrusted upstream issuer");
      const init = { headers: { accept: "application/json" }, redirect: "error" as const };
      const url = new URL(".well-known/openid-configuration", iss).href;
      const res = await doFetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
      const b: unknown = await res.json().catch(() => undefined);
      if (!res.ok || !H.isRecord(b))
        throw new UpErr(`upstream discovery failed (http ${res.status})`);
      const same = slash(String(b.issuer ?? "")) === slash(config.upstream.issuer);
      must(same, "upstream discovery names another issuer");
      return {
        authorization: checkEp(b.authorization_endpoint, iss),
        token: checkEp(b.token_endpoint, iss),
      };
    })();
    upstream.catch(() => {
      upstream = undefined;
    });
    return upstream;
  };

  const verifyUpstreamId = (jwt: string, nonce: string) => {
    const seg = jwt.split(".")[1];
    must(Boolean(seg), "unreadable id_token");
    const raw = Buffer.from(seg as string, "base64url").toString("utf8");
    const c = tryUp(() => JSON.parse(raw) as unknown, "unreadable id_token");
    if (!H.isRecord(c)) throw new UpErr("unreadable id_token");
    const [aud, azp, cid] = [c.aud, c.azp, config.upstream.clientId];
    must(slash(String(c.iss ?? "")) === slash(config.upstream.issuer), "bad iss");
    must(aud === cid || (Array.isArray(aud) && aud.includes(cid)), "bad aud");
    const needAzp = (Array.isArray(aud) && aud.length > 1) || azp !== undefined;
    must(!(needAzp && azp !== cid), "bad azp");
    must(typeof c.exp === "number" && c.exp * 1000 + 60_000 >= now(), "expired");
    must(typeof c.nonce === "string" && eq(c.nonce, nonce), "bad nonce");
    must(typeof c.sub === "string" && c.sub !== "", "no sub");
    const s = (v: unknown) => (typeof v === "string" ? v : "");
    const email = s(c.email);
    return { sub: c.sub as string, email, name: s(c.name) || s(c.preferred_username) || email };
  };

  const clearLoginErr = (status: number, error: string) =>
    H.json(
      status,
      { error },
      {
        pragma: "no-cache",
        "set-cookie": formatCookie(WEB_LOGIN_COOKIE, "", cookiePath, 0),
      },
    );

  const loginEp = async (req: Request): Promise<Response> => {
    let eps: Endpoints;
    try {
      eps = await discover();
    } catch (e) {
      log(`web session upstream discovery failed: ${errName(e)}`);
      return H.json(502, { error: "temporarily_unavailable" }, { pragma: "no-cache" });
    }
    const url = new URL(req.url);
    const next = safeNextPath(url.searchParams.get("next"), defaultNext);
    const [ts, state, verifier, nonce, bindToken] = [now(), rnd(), rnd(), rnd(), rnd()];
    prune(txns, ts);
    txns.set(state, {
      verifier,
      nonce,
      bindHash: H.sha256Hex(bindToken),
      next,
      expires: ts + 600_000,
    });
    const u = new URL(eps.authorization);
    const params = {
      response_type: "code",
      client_id: config.upstream.clientId,
      redirect_uri: config.web.callbackUrl,
      scope: "openid profile email",
      state,
      nonce,
      code_challenge: s256(verifier),
      code_challenge_method: "S256",
    };
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return H.empty(302, {
      location: u.href,
      pragma: "no-cache",
      "set-cookie": formatCookie(WEB_LOGIN_COOKIE, bindToken, cookiePath, 600),
    });
  };

  const callbackEp = async (req: Request): Promise<Response> => {
    const q = new URL(req.url).searchParams;
    const state = q.get("state") ?? "";
    const txn = txns.get(state);
    txns.delete(state);
    const cookies = parseCookies(req);
    const bindToken = cookies[WEB_LOGIN_COOKIE] ?? "";
    if (!txn || txn.expires <= now() || !bindToken || !eq(H.sha256Hex(bindToken), txn.bindHash))
      return clearLoginErr(400, "invalid_request");

    const upErr = q.get("error");
    if (upErr !== null) {
      log(`web session upstream authorize error: ${word(upErr)}`);
      return clearLoginErr(
        upErr === "access_denied" ? 403 : 502,
        upErr === "access_denied" ? "access_denied" : "server_error",
      );
    }
    const code = q.get("code");
    if (!code) return clearLoginErr(400, "invalid_request");

    let id: ReturnType<typeof verifyUpstreamId>;
    try {
      const eps = await discover();
      const { clientId: client_id, clientSecret: client_secret } = config.upstream;
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        client_id,
        client_secret,
        code,
        redirect_uri: config.web.callbackUrl,
        code_verifier: txn.verifier,
      });
      const headers = {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      };
      const init = { method: "POST", headers, body, redirect: "error" as const };
      const res = await doFetch(eps.token, { ...init, signal: AbortSignal.timeout(15_000) });
      const b: unknown = await res.json().catch(() => undefined);
      const tag = H.isRecord(b) ? word(b.error) : "unknown";
      if (!res.ok) throw new UpErr(`upstream token exchange failed (http ${res.status}, ${tag})`);
      if (!H.isRecord(b) || typeof b.id_token !== "string")
        throw new UpErr("upstream token response missing id_token");
      id = verifyUpstreamId(b.id_token, txn.nonce);
    } catch (e) {
      log(`web session upstream exchange failed: ${errName(e)}`);
      return clearLoginErr(502, "server_error");
    }

    const ident = { provider: "authentik", subject: id.sub, email: id.email, name: id.name };
    const user = store.upsertIdentityUser({ ...ident, adminEmails: config.adminEmails });
    if (user.status !== "active") {
      store.addAuditLog({
        actorUserId: user.id,
        action: "user.login_denied",
        targetType: "user",
        targetId: user.id,
      });
      return clearLoginErr(403, "access_denied");
    }

    const ts = now();
    const rawSessionId = rnd(32);
    const csrfToken = rnd(32);
    const sessionHash = H.sha256Hex(rawSessionId);
    const expiresAt = new Date(ts + config.web.sessionTtlMs).toISOString();
    const maxExpiresAt = new Date(ts + config.web.sessionMaxTtlMs).toISOString();
    const existingCookie = cookies[WEB_SESSION_COOKIE];

    store.transaction(() => {
      if (existingCookie) store.deleteWebSessionByHash(H.sha256Hex(existingCookie));
      store.pruneExpiredWebSessions(new Date(ts).toISOString());
      const session = store.createWebSession({
        userId: user.id,
        sessionHash,
        csrfToken,
        expiresAt,
        maxExpiresAt,
      });
      store.addAuditLog({
        actorUserId: user.id,
        action: "web_session.login",
        targetType: "web_session",
        targetId: session.id,
      });
    });

    const headers = new Headers({
      location: txn.next,
      "cache-control": "no-store",
      pragma: "no-cache",
    });
    const maxAgeSec = Math.floor(config.web.sessionMaxTtlMs / 1000);
    headers.append(
      "set-cookie",
      formatCookie(WEB_SESSION_COOKIE, rawSessionId, cookiePath, maxAgeSec),
    );
    headers.append("set-cookie", formatCookie(WEB_LOGIN_COOKIE, "", cookiePath, 0));
    return new Response(null, { status: 302, headers });
  };

  const sessionEp = (req: Request): Response => {
    const resolved = resolveWebSession(store, req, {
      now,
      sessionTtlMs: config.web.sessionTtlMs,
    });
    if (!resolved) return H.json(401, { error: "unauthorized" }, { pragma: "no-cache" });
    const { user, session } = resolved;
    return H.json(
      200,
      {
        user: { id: user.id, email: user.email, name: user.name, role: user.role },
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt,
      },
      { pragma: "no-cache" },
    );
  };

  const logoutEp = (req: Request): Response => {
    const resolved = resolveWebSession(store, req, {
      now,
      sessionTtlMs: config.web.sessionTtlMs,
    });
    if (!resolved) return H.json(401, { error: "unauthorized" }, { pragma: "no-cache" });
    if (!verifyWebCsrf(req, resolved.session.csrfToken, allowedOrigin))
      return H.forbidden("csrf_failed");

    store.transaction(() => {
      store.deleteWebSessionByHash(resolved.session.sessionHash);
      store.addAuditLog({
        actorUserId: resolved.user.id,
        action: "web_session.logout",
        targetType: "web_session",
        targetId: resolved.session.id,
      });
    });
    return H.json(
      200,
      { ok: true },
      {
        pragma: "no-cache",
        "set-cookie": formatCookie(WEB_SESSION_COOKIE, "", cookiePath, 0),
      },
    );
  };

  return {
    async handle(req, path) {
      if (path === "/web/login")
        return req.method === "GET" ? loginEp(req) : H.methodNotAllowed("GET");
      if (path === "/web/callback")
        return req.method === "GET" ? callbackEp(req) : H.methodNotAllowed("GET");
      if (path === "/web/session")
        return req.method === "GET" ? sessionEp(req) : H.methodNotAllowed("GET");
      if (path === "/web/logout")
        return req.method === "POST" ? logoutEp(req) : H.methodNotAllowed("POST");
      return null;
    },
  };
}
