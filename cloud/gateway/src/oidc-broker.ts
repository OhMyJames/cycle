import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type GatewayConfig, LOOPBACK } from "./config.ts";
import * as H from "./http.ts";
import { type Jwks, jwksOf, type SigningKey, signJwt } from "./keys.ts";
import type { GatewayStore, User } from "./store/types.ts";

export const sha256Hex = H.sha256Hex;
export const ACCESS_TOKEN_AUDIENCE = "cycle-gateway";
export type BrokerFetch = (input: string, init?: RequestInit) => Promise<Response>;
export type OidcBroker = { handle(req: Request, path: string): Promise<Response | null> };
type TxnCore = {
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
  nonce: string;
};
type Txn = TxnCore & { upNonce: string; upVerifier: string; expires: number };
type Code = TxnCore & { userId: string; expires: number };
type Endpoints = { authorization: string; token: string };
const desktopRedirect = (raw: string): boolean => {
  try {
    const u = new URL(raw);
    return (
      u.protocol === "http:" &&
      u.hostname === "127.0.0.1" &&
      u.port !== "" &&
      Number(u.port) >= 1 &&
      Number(u.port) <= 65535 &&
      u.pathname === "/callback" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    );
  } catch {
    return false;
  }
};
const extraRedirect = (raw: string): boolean => {
  try {
    const u = new URL(raw);
    return (
      u.protocol === "http:" &&
      (u.hostname === "127.0.0.1" || u.hostname === "localhost") &&
      u.port !== "" &&
      Number(u.port) >= 1 &&
      Number(u.port) <= 65535 &&
      u.pathname.length > 0 &&
      u.pathname.length <= 64 &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    );
  } catch {
    return false;
  }
};
const rnd = (n = 32) => randomBytes(n).toString("base64url");
const s256 = (v: string) => createHash("sha256").update(v).digest("base64url");
const oJson = (s: number, b: unknown) => H.json(s, b, { pragma: "no-cache" });
const oErr = (s: number, error: string, d?: string) =>
  oJson(s, { error, ...(d ? { error_description: d } : {}) });
const redir = (u: URL) => H.empty(302, { location: u.href, pragma: "no-cache" });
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
type Core = { config: GatewayConfig; store: GatewayStore; key: SigningKey };
type Hooks = { fetch?: BrokerFetch; now?: () => number; log?: (m: string) => void };
export function createOidcBroker(deps: Core & Hooks): OidcBroker {
  const { config, store, key, fetch: doFetch = (u, i) => fetch(u, i), now = Date.now } = deps;
  const log = deps.log ?? ((m: string) => console.error(m));
  const audit = (actorUserId: string, action: string, targetType: string, targetId: string) =>
    store.addAuditLog({ actorUserId, action, targetType, targetId });
  const [txns, codes] = [new Map<string, Txn>(), new Map<string, Code>()];
  let upstream: Promise<Endpoints> | undefined;
  const ep = (p: string) => `${config.baseUrl}${p}`;
  const upCb = ep("/oauth/callback");
  const d0 = { issuer: config.baseUrl, authorization_endpoint: ep("/oauth/authorize") };
  const d1 = { token_endpoint: ep("/oauth/token"), revocation_endpoint: ep("/oauth/revoke") };
  const d2 = { jwks_uri: ep("/.well-known/jwks.json"), response_types_supported: ["code"] };
  const d3 = { grant_types_supported: ["authorization_code", "refresh_token"] };
  const d4 = { code_challenge_methods_supported: ["S256"], subject_types_supported: ["public"] };
  const d5 = { id_token_signing_alg_values_supported: ["EdDSA"] };
  const scopes = ["openid", "profile", "email", "offline_access"];
  const disco = { ...d0, ...d1, ...d2, ...d3, ...d4, ...d5, scopes_supported: scopes };
  const resourceMetadata = {
    resource: config.baseUrl,
    authorization_servers: [config.baseUrl],
    scopes_supported: scopes,
    bearer_methods_supported: ["header"],
  };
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
  const toClient = (t: Txn, params: Record<string, string>) => {
    const u = new URL(t.redirectUri);
    for (const [k, v] of Object.entries({ ...params, state: t.state })) u.searchParams.set(k, v);
    return redir(u);
  };
  const authorize = async (url: URL): Promise<Response> => {
    const q = url.searchParams;
    const clientId = q.get("client_id") ?? "";
    const redirectUri = q.get("redirect_uri") ?? "";
    const isExtra = config.extraClientIds.includes(clientId);
    const validRedirect =
      clientId === config.clientId
        ? desktopRedirect(redirectUri)
        : isExtra && extraRedirect(redirectUri);
    if (!validRedirect)
      return oErr(400, "invalid_request", "redirect_uri is not registered for this client");
    const [state, challenge] = [q.get("state") ?? "", q.get("code_challenge") ?? ""];
    if (clientId !== config.clientId && !isExtra) return oErr(400, "invalid_client");
    if (q.get("response_type") !== "code") return oErr(400, "unsupported_response_type");
    if (q.get("code_challenge_method") !== "S256" || !challenge || !state)
      return oErr(400, "invalid_request", "PKCE S256 and state are required");
    let eps: Endpoints;
    try {
      eps = await discover();
    } catch (e) {
      log(`oidc broker upstream discovery failed: ${errName(e)}`);
      return oErr(502, "temporarily_unavailable", "upstream sign-in is unavailable");
    }
    const [ts, upState, upVerifier, upNonce] = [now(), rnd(), rnd(), rnd()];
    prune(txns, ts);
    const tc = { clientId, redirectUri, state, challenge, nonce: q.get("nonce") ?? "" };
    txns.set(upState, { ...tc, upNonce, upVerifier, expires: ts + 600_000 });
    const u = new URL(eps.authorization);
    const p0 = { response_type: "code", client_id: config.upstream.clientId, redirect_uri: upCb };
    const p1 = { scope: "openid profile email", state: upState, nonce: upNonce };
    const qp = { ...p0, ...p1, code_challenge: s256(upVerifier), code_challenge_method: "S256" };
    for (const [k, v] of Object.entries(qp)) u.searchParams.set(k, v);
    return redir(u);
  };
  const callback = async (url: URL): Promise<Response> => {
    const q = url.searchParams;
    const upState = q.get("state") ?? "";
    const txn = txns.get(upState);
    txns.delete(upState);
    if (!txn || txn.expires <= now())
      return oErr(400, "invalid_request", "unknown or expired sign-in");
    const upErr = q.get("error");
    if (upErr !== null) {
      log(`oidc broker upstream authorize error: ${word(upErr)}`);
      return toClient(txn, { error: upErr === "access_denied" ? "access_denied" : "server_error" });
    }
    const code = q.get("code");
    if (!code) return toClient(txn, { error: "invalid_request" });
    let id: ReturnType<typeof verifyUpstreamId>;
    try {
      const eps = await discover();
      const { clientId: client_id, clientSecret: client_secret } = config.upstream;
      const f0 = { grant_type: "authorization_code", client_id, client_secret, code };
      const body = new URLSearchParams({
        ...f0,
        redirect_uri: upCb,
        code_verifier: txn.upVerifier,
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
      id = verifyUpstreamId(b.id_token, txn.upNonce);
    } catch (e) {
      log(`oidc broker upstream exchange failed: ${errName(e)}`);
      return toClient(txn, { error: "server_error" });
    }
    const ident = { provider: "authentik", subject: id.sub, email: id.email, name: id.name };
    const user = store.upsertIdentityUser({ ...ident, adminEmails: config.adminEmails });
    if (user.status !== "active") {
      audit(user.id, "user.login_denied", "user", user.id);
      return toClient(txn, { error: "access_denied" });
    }
    const [ts, ac] = [now(), `cyc_ac_${rnd()}`];
    prune(codes, ts);
    const { clientId, redirectUri, state, challenge, nonce } = txn;
    codes.set(ac, {
      userId: user.id,
      clientId,
      redirectUri,
      state,
      challenge,
      nonce,
      expires: ts + 60_000,
    });
    return toClient(txn, { code: ac });
  };
  const issue = (u: User, clientId: string, nonce: string, refresh_token: string) => {
    const iat = Math.floor(now() / 1000);
    const base = { iss: config.baseUrl, sub: u.id, iat, exp: iat + 3600 };
    const acEx = { aud: ACCESS_TOKEN_AUDIENCE, typ: "access", jti: rnd(12), role: u.role };
    const idEx = { aud: clientId, email: u.email, name: u.name, jti: rnd(12) };
    const access_token = signJwt(key, { ...base, ...acEx });
    const id_token = signJwt(key, { ...base, ...idEx, ...(nonce ? { nonce } : {}) });
    const b0 = { token_type: "Bearer", expires_in: 3600, access_token, id_token };
    return oJson(200, { ...b0, refresh_token });
  };
  const newRt = () => {
    const token = `cyc_rt_${rnd()}`;
    const expiresAt = new Date(now() + 30 * 86400_000).toISOString();
    return { token, hash: sha256Hex(token), expiresAt };
  };
  const readForm = async (req: Request): Promise<URLSearchParams | Response> => {
    const b = await H.readBoundedBytes(req, 64 * 1024);
    if (b === "too_large") return oJson(413, { error: "payload_too_large" });
    return b === "read_error" ? oErr(400, "invalid_request") : new URLSearchParams(H.decodeUtf8(b));
  };
  const tokenEp = async (req: Request): Promise<Response> => {
    const f = await readForm(req);
    if (f instanceof Response) return f;
    const clientId = f.get("client_id") ?? "";
    if (clientId !== config.clientId && !config.extraClientIds.includes(clientId))
      return oErr(400, "invalid_client");
    const grant = f.get("grant_type");
    if (grant === "authorization_code") {
      const [code, ver] = [f.get("code") ?? "", f.get("code_verifier") ?? ""];
      const e = codes.get(code);
      codes.delete(code);
      const ok =
        e &&
        e.expires > now() &&
        e.clientId === clientId &&
        e.redirectUri === f.get("redirect_uri") &&
        ver;
      if (!ok || !eq(s256(ver), e.challenge)) return oErr(400, "invalid_grant");
      const user = store.getUserById(e.userId);
      if (user?.status !== "active") return oErr(400, "invalid_grant");
      const rt = newRt();
      store.transaction(() => {
        store.createSession({
          userId: user.id,
          refreshTokenHash: rt.hash,
          expiresAt: rt.expiresAt,
          clientId,
        });
        audit(user.id, "user.login", "user", user.id);
      });
      return issue(user, clientId, e.nonce, rt.token);
    }
    if (grant === "refresh_token") {
      const raw = f.get("refresh_token") ?? "";
      if (!raw) return oErr(400, "invalid_grant");
      const rt = newRt();
      const r0 = { refreshTokenHash: sha256Hex(raw), newRefreshTokenHash: rt.hash, clientId };
      const r = store.rotateRefreshSession({ ...r0, newExpiresAt: rt.expiresAt });
      return r.ok ? issue(r.user, clientId, "", rt.token) : oErr(400, "invalid_grant");
    }
    return oErr(400, "unsupported_grant_type");
  };
  const revokeEp = async (req: Request): Promise<Response> => {
    const f = await readForm(req);
    if (f instanceof Response) return f;
    const raw = f.get("token") ?? "";
    if (raw)
      store.transaction(() => {
        const s = store.revokeSessionByHash(sha256Hex(raw));
        if (s) audit(s.userId, "session.revoked", "auth_session", s.id);
      });
    return H.empty(200, { ...H.NO_STORE, pragma: "no-cache" });
  };
  const pub = { "cache-control": "public, max-age=300" };
  const GETS: Record<string, (u: URL) => Response | Promise<Response>> = {
    "/.well-known/openid-configuration": () => H.json(200, disco, pub),
    "/.well-known/oauth-authorization-server": () => H.json(200, disco, pub),
    "/.well-known/oauth-protected-resource": () => H.json(200, resourceMetadata, pub),
    "/.well-known/jwks.json": () => H.json(200, jwksOf(key) satisfies Jwks, pub),
    "/oauth/authorize": authorize,
    "/oauth/callback": callback,
  };
  const POSTS: Record<string, (r: Request) => Promise<Response>> = {
    "/oauth/token": tokenEp,
    "/oauth/revoke": revokeEp,
  };
  return {
    async handle(req, path) {
      const g = Object.hasOwn(GETS, path) ? GETS[path] : undefined;
      if (g) return req.method === "GET" ? g(new URL(req.url)) : H.methodNotAllowed("GET");
      const p = Object.hasOwn(POSTS, path) ? POSTS[path] : undefined;
      return p ? (req.method === "POST" ? p(req) : H.methodNotAllowed("POST")) : null;
    },
  };
}
