import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { GatewayConfig } from "./config.ts";
import { type Jwks, jwksOf, type SigningKey, signJwt } from "./keys.ts";
import type { GatewayStore, User } from "./store/types.ts";

export const ACCESS_TOKEN_AUDIENCE = "cycle-gateway";
const TOKEN_TTL_S = 3600;
const REFRESH_TTL_MS = 30 * 86400_000;
const TXN_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 60_000;
const MAX_PENDING = 1000;
const UPSTREAM_TIMEOUT_MS = 15_000;
const REDIRECT_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}\/callback$/;

export type BrokerFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type OidcBroker = {
  /** Handle a request whose path (basePath already stripped) is `path`; null when it is not an OIDC route. */
  handle(request: Request, path: string): Promise<Response | null>;
};

type Txn = {
  clientRedirectUri: string;
  clientState: string;
  clientChallenge: string;
  clientNonce: string;
  upstreamNonce: string;
  upstreamVerifier: string;
  expires: number;
};
type AuthCode = {
  userId: string;
  redirectUri: string;
  challenge: string;
  nonce: string;
  expires: number;
};
type UpstreamEndpoints = { authorization: string; token: string };

export const sha256Hex = (value: string): string =>
  createHash("sha256").update(value).digest("hex");
const random = (bytes = 32) => randomBytes(bytes).toString("base64url");
const noStore = { "cache-control": "no-store", pragma: "no-cache" };

const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...noStore, ...extra },
  });
const oauthError = (status: number, error: string, description?: string) =>
  json(status, { error, ...(description ? { error_description: description } : {}) });
const redirect = (url: URL) =>
  new Response(null, { status: 302, headers: { location: url.href, ...noStore } });

const safeEqual = (a: string, b: string) => {
  const l = Buffer.from(a);
  const r = Buffer.from(b);
  return l.length === r.length && timingSafeEqual(l, r);
};
const safeWord = (v: unknown): string =>
  typeof v === "string" && /^[a-z0-9_.-]{1,64}$/i.test(v) ? v : "unknown";
const slashed = (s: string) => (s.endsWith("/") ? s : `${s}/`);
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A controlled upstream error whose message is safe to log (never contains secrets, tokens, codes or free text). */
class UpstreamFailure extends Error {}

const reasonOf = (error: unknown): string =>
  error instanceof UpstreamFailure
    ? error.message
    : error instanceof Error
      ? error.name
      : "unknown";

/** Drop expired entries, then the oldest ones past the cap. */
function prune<T extends { expires: number }>(map: Map<string, T>, now: number) {
  for (const [k, v] of map) if (v.expires <= now) map.delete(k);
  while (map.size >= MAX_PENDING) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

export function createOidcBroker(deps: {
  config: GatewayConfig;
  store: GatewayStore;
  key: SigningKey;
  /** Used for the upstream (Authentik) calls only. */
  fetch?: BrokerFetch;
  now?: () => number;
  /** Non-sensitive diagnostic logger (never given tokens, codes, secrets or free-text upstream descriptions). */
  log?: (message: string) => void;
}): OidcBroker {
  const { config, store, key } = deps;
  const doFetch: BrokerFetch = deps.fetch ?? ((u, i) => fetch(u, i));
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message: string) => console.error(message));
  const txns = new Map<string, Txn>();
  const codes = new Map<string, AuthCode>();
  let upstream: Promise<UpstreamEndpoints> | undefined;
  const upstreamCallback = `${config.baseUrl}/oauth/callback`;

  const discoverUpstream = (): Promise<UpstreamEndpoints> => {
    upstream ??= (async () => {
      const res = await doFetch(
        new URL(".well-known/openid-configuration", slashed(config.upstream.issuer)).href,
        {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        },
      );
      // A proxy's HTML 5xx is not JSON: the status is what the log should say, not a SyntaxError.
      const body: unknown = await res.json().catch(() => undefined);
      if (!res.ok || !isObject(body))
        throw new UpstreamFailure(`upstream discovery failed (http ${res.status})`);
      if (slashed(String(body.issuer ?? "")) !== slashed(config.upstream.issuer))
        throw new UpstreamFailure("upstream discovery names another issuer");
      const authorization = body.authorization_endpoint;
      const token = body.token_endpoint;
      if (typeof authorization !== "string" || typeof token !== "string")
        throw new UpstreamFailure("upstream discovery has no endpoints");
      return { authorization, token };
    })();
    // A failed discovery is retried next time.
    upstream.catch(() => {
      upstream = undefined;
    });
    return upstream;
  };

  const configuration = () => ({
    issuer: config.baseUrl,
    authorization_endpoint: `${config.baseUrl}/oauth/authorize`,
    token_endpoint: `${config.baseUrl}/oauth/token`,
    revocation_endpoint: `${config.baseUrl}/oauth/revoke`,
    jwks_uri: `${config.baseUrl}/.well-known/jwks.json`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["EdDSA"],
    scopes_supported: ["openid", "profile", "email", "offline_access"],
  });

  const authorize = async (url: URL): Promise<Response> => {
    const q = url.searchParams;
    const redirectUri = q.get("redirect_uri") ?? "";
    if (!REDIRECT_RE.test(redirectUri) || Number(new URL(redirectUri).port) > 65535)
      return oauthError(
        400,
        "invalid_request",
        "redirect_uri must be http://127.0.0.1:<port>/callback",
      );
    const state = q.get("state") ?? "";
    const challenge = q.get("code_challenge") ?? "";
    if (q.get("client_id") !== config.clientId) return oauthError(400, "invalid_client");
    if (q.get("response_type") !== "code") return oauthError(400, "unsupported_response_type");
    if (q.get("code_challenge_method") !== "S256" || challenge === "" || state === "")
      return oauthError(400, "invalid_request", "PKCE S256 and state are required");

    let endpoints: UpstreamEndpoints;
    try {
      endpoints = await discoverUpstream();
    } catch (error) {
      log(`oidc broker upstream discovery failed: ${reasonOf(error)}`);
      return oauthError(502, "temporarily_unavailable", "upstream sign-in is unavailable");
    }
    const upstreamState = random();
    const upstreamVerifier = random();
    const upstreamNonce = random();
    prune(txns, now());
    txns.set(upstreamState, {
      clientRedirectUri: redirectUri,
      clientState: state,
      clientChallenge: challenge,
      clientNonce: q.get("nonce") ?? "",
      upstreamNonce,
      upstreamVerifier,
      expires: now() + TXN_TTL_MS,
    });
    const target = new URL(endpoints.authorization);
    const params: Record<string, string> = {
      response_type: "code",
      client_id: config.upstream.clientId,
      redirect_uri: upstreamCallback,
      // Gateway only reads the upstream id_token and mints its own refresh tokens.
      scope: "openid profile email",
      state: upstreamState,
      nonce: upstreamNonce,
      code_challenge: createHash("sha256").update(upstreamVerifier).digest("base64url"),
      code_challenge_method: "S256",
    };
    for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
    return redirect(target);
  };

  /** The upstream ID token's claims after the OIDC Core 3.1.3.7 checks (signature: TLS, direct from the token endpoint). */
  const checkUpstreamIdToken = (idToken: string, nonce: string) => {
    const payload = idToken.split(".")[1];
    if (payload === undefined) throw new UpstreamFailure("unreadable id_token");
    const c: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!isObject(c)) throw new UpstreamFailure("unreadable id_token");
    const aud = c.aud;
    const audOk =
      aud === config.upstream.clientId ||
      (Array.isArray(aud) && aud.includes(config.upstream.clientId));
    if (slashed(String(c.iss ?? "")) !== slashed(config.upstream.issuer))
      throw new UpstreamFailure("bad iss");
    if (!audOk) throw new UpstreamFailure("bad aud");
    if (typeof c.exp !== "number" || c.exp * 1000 + 60_000 < now())
      throw new UpstreamFailure("expired");
    if (typeof c.nonce !== "string" || !safeEqual(c.nonce, nonce))
      throw new UpstreamFailure("bad nonce");
    if (typeof c.sub !== "string" || c.sub === "") throw new UpstreamFailure("no sub");
    const text = (v: unknown) => (typeof v === "string" ? v : "");
    const email = text(c.email);
    return { sub: c.sub, email, name: text(c.name) || text(c.preferred_username) || email };
  };

  const backToClient = (txn: Txn, params: Record<string, string>) => {
    const target = new URL(txn.clientRedirectUri);
    for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
    target.searchParams.set("state", txn.clientState);
    return redirect(target);
  };

  const callback = async (url: URL): Promise<Response> => {
    const q = url.searchParams;
    const upstreamState = q.get("state") ?? "";
    const txn = txns.get(upstreamState);
    txns.delete(upstreamState); // one use
    if (!txn || txn.expires <= now())
      return oauthError(400, "invalid_request", "unknown or expired sign-in");
    const upstreamError = q.get("error");
    if (upstreamError !== null) {
      log(`oidc broker upstream authorize error: ${safeWord(upstreamError)}`);
      return backToClient(txn, {
        error: upstreamError === "access_denied" ? "access_denied" : "server_error",
      });
    }
    const code = q.get("code");
    if (!code) return backToClient(txn, { error: "invalid_request" });

    let identity: ReturnType<typeof checkUpstreamIdToken>;
    try {
      const endpoints = await discoverUpstream();
      const res = await doFetch(endpoints.token, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: config.upstream.clientId,
          client_secret: config.upstream.clientSecret,
          code,
          redirect_uri: upstreamCallback,
          code_verifier: txn.upstreamVerifier,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      const body: unknown = await res.json().catch(() => undefined);
      if (!res.ok) {
        const word = isObject(body) ? safeWord(body.error) : "unknown";
        throw new UpstreamFailure(`upstream token exchange failed (http ${res.status}, ${word})`);
      }
      if (!isObject(body) || typeof body.id_token !== "string")
        throw new UpstreamFailure("upstream token response missing id_token");
      identity = checkUpstreamIdToken(body.id_token, txn.upstreamNonce);
    } catch (error) {
      log(`oidc broker upstream exchange failed: ${reasonOf(error)}`);
      return backToClient(txn, { error: "server_error" });
    }

    const user = store.upsertIdentityUser({
      provider: "authentik",
      subject: identity.sub,
      email: identity.email,
      name: identity.name,
      adminEmails: config.adminEmails,
    });
    if (user.status !== "active") {
      store.addAuditLog({
        actorUserId: user.id,
        action: "user.login_denied",
        targetType: "user",
        targetId: user.id,
      });
      return backToClient(txn, { error: "access_denied" });
    }
    const ourCode = `cyc_ac_${random()}`;
    prune(codes, now());
    codes.set(ourCode, {
      userId: user.id,
      redirectUri: txn.clientRedirectUri,
      challenge: txn.clientChallenge,
      nonce: txn.clientNonce,
      expires: now() + CODE_TTL_MS,
    });
    return backToClient(txn, { code: ourCode });
  };

  const issue = (user: User, nonce: string, refreshToken: string) => {
    const iat = Math.floor(now() / 1000);
    const exp = iat + TOKEN_TTL_S;
    const idClaims: Record<string, unknown> = {
      iss: config.baseUrl,
      sub: user.id,
      aud: config.clientId,
      email: user.email,
      name: user.name,
      iat,
      exp,
      jti: random(12),
    };
    if (nonce !== "") idClaims.nonce = nonce;
    return json(200, {
      token_type: "Bearer",
      expires_in: TOKEN_TTL_S,
      access_token: signJwt(key, {
        iss: config.baseUrl,
        sub: user.id,
        aud: ACCESS_TOKEN_AUDIENCE,
        typ: "access",
        jti: random(12),
        role: user.role,
        iat,
        exp,
      }),
      id_token: signJwt(key, idClaims),
      refresh_token: refreshToken,
    });
  };

  const newRefreshToken = () => {
    const token = `cyc_rt_${random()}`;
    return {
      token,
      hash: sha256Hex(token),
      expiresAt: new Date(now() + REFRESH_TTL_MS).toISOString(),
    };
  };

  const token = async (request: Request): Promise<Response> => {
    const form = new URLSearchParams(await request.text());
    if (form.get("client_id") !== config.clientId) return oauthError(400, "invalid_client");
    const grant = form.get("grant_type");

    if (grant === "authorization_code") {
      const code = form.get("code") ?? "";
      const entry = codes.get(code);
      codes.delete(code); // one use, even when the checks below fail
      const verifier = form.get("code_verifier") ?? "";
      if (
        !entry ||
        entry.expires <= now() ||
        entry.redirectUri !== form.get("redirect_uri") ||
        verifier === "" ||
        !safeEqual(createHash("sha256").update(verifier).digest("base64url"), entry.challenge)
      )
        return oauthError(400, "invalid_grant");
      const user = store.getUserById(entry.userId);
      if (user?.status !== "active") return oauthError(400, "invalid_grant");
      const rt = newRefreshToken();
      store.createSession({ userId: user.id, refreshTokenHash: rt.hash, expiresAt: rt.expiresAt });
      store.addAuditLog({
        actorUserId: user.id,
        action: "user.login",
        targetType: "user",
        targetId: user.id,
      });
      return issue(user, entry.nonce, rt.token);
    }

    if (grant === "refresh_token") {
      const presented = form.get("refresh_token") ?? "";
      if (presented === "") return oauthError(400, "invalid_grant");
      const rt = newRefreshToken();
      const result = store.rotateRefreshSession({
        refreshTokenHash: sha256Hex(presented),
        newRefreshTokenHash: rt.hash,
        newExpiresAt: rt.expiresAt,
      });
      if (!result.ok) return oauthError(400, "invalid_grant");
      return issue(result.user, "", rt.token);
    }
    return oauthError(400, "unsupported_grant_type");
  };

  const revoke = async (request: Request): Promise<Response> => {
    const form = new URLSearchParams(await request.text());
    const presented = form.get("token") ?? "";
    if (presented !== "") {
      const session = store.revokeSessionByHash(sha256Hex(presented));
      if (session)
        store.addAuditLog({
          actorUserId: session.userId,
          action: "session.revoked",
          targetType: "auth_session",
          targetId: session.id,
        });
    }
    return new Response(null, { status: 200, headers: noStore });
  };

  return {
    async handle(request, path) {
      const method = request.method;
      const url = new URL(request.url);
      const allow = (m: string, run: () => Response | Promise<Response>) =>
        method === m ? run() : new Response(null, { status: 405, headers: { allow: m } });
      switch (path) {
        case "/.well-known/openid-configuration":
          return allow("GET", () =>
            json(200, configuration(), { "cache-control": "public, max-age=300" }),
          );
        case "/.well-known/jwks.json":
          return allow("GET", () =>
            json(200, jwksOf(key) satisfies Jwks, { "cache-control": "public, max-age=300" }),
          );
        case "/oauth/authorize":
          return allow("GET", () => authorize(url));
        case "/oauth/callback":
          return allow("GET", () => callback(url));
        case "/oauth/token":
          return allow("POST", () => token(request));
        case "/oauth/revoke":
          return allow("POST", () => revoke(request));
        default:
          return null;
      }
    },
  };
}
