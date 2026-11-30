import { type SigningKey, verifyJwt } from "./keys.ts";
import { ACCESS_TOKEN_AUDIENCE, sha256Hex } from "./oidc-broker.ts";
import type { GatewayStore, User } from "./store/types.ts";

export const GATEWAY_TOKEN_PREFIX = "cyc_gw_";

/** Privileged Loop scopes (e.g. `loop:executor`) may only be used on `/loop/executor`. */
export const isPrivilegedLoopScope = (scope: string): boolean =>
  scope.trim().toLowerCase().startsWith("loop:");

export type AuthContext = {
  user: User;
  authKind: "session" | "gateway_token";
  /** Set when authKind is "gateway_token". */
  tokenId?: number;
  scopes?: string[];
};

export type AuthFailureReason =
  | "missing"
  | "invalid"
  | "revoked"
  | "account_disabled"
  | "forbidden_scope";

export type AuthAttempt = { ok: true; ctx: AuthContext } | { ok: false; reason: AuthFailureReason };

export type AuthOptions = {
  /** Only `/loop/executor` may accept gateway tokens carrying `loop:*` scopes. */
  allowExecutorToken?: boolean;
};

export type Authenticator = {
  /** The caller, or null for any missing/invalid/revoked credential, non-active user, or executor-only token. */
  authenticate(request: Request): AuthContext | null;
  /** Same check as `authenticate`, distinguishing why authentication failed. */
  authenticateDetailed(request: Request, options?: AuthOptions): AuthAttempt;
};

export function bearerOf(request: Request): string | null {
  const header = request.headers.get("authorization");
  const match = header ? /^Bearer +(\S+)$/i.exec(header) : null;
  return match?.[1] ?? null;
}

/** Every call re-reads the user, so disabling or changing the role takes effect immediately. */
export function createAuthenticator(deps: {
  store: GatewayStore;
  key: SigningKey;
  baseUrl: string;
  now?: () => number;
}): Authenticator {
  const { store, key, baseUrl } = deps;
  const now = deps.now ?? Date.now;
  const authenticateDetailed = (request: Request, options?: AuthOptions): AuthAttempt => {
    const token = bearerOf(request);
    if (!token) return { ok: false, reason: "missing" };
    if (token.startsWith(GATEWAY_TOKEN_PREFIX)) {
      // Lookup is by SHA-256 of the token through a unique index; the plaintext is never stored.
      const record = store.getGatewayTokenByHash(sha256Hex(token));
      if (!record) return { ok: false, reason: "invalid" };
      const user = store.getUserById(record.userId);
      if (!user) return { ok: false, reason: "invalid" };
      // Disabling a user cascades token revocation; report account_disabled before revoked.
      if (user.status !== "active") return { ok: false, reason: "account_disabled" };
      if (record.revokedAt !== null) return { ok: false, reason: "revoked" };
      if (record.scopes.some(isPrivilegedLoopScope) && options?.allowExecutorToken !== true) {
        return { ok: false, reason: "forbidden_scope" };
      }
      store.touchGatewayToken(record.id);
      return {
        ok: true,
        ctx: { user, authKind: "gateway_token", tokenId: record.id, scopes: record.scopes },
      };
    }
    const claims = verifyJwt(key, token, {
      issuer: baseUrl,
      audience: ACCESS_TOKEN_AUDIENCE,
      nowSeconds: Math.floor(now() / 1000),
    });
    if (claims?.typ !== "access" || typeof claims.sub !== "string") {
      return { ok: false, reason: "invalid" };
    }
    const user = store.getUserById(claims.sub);
    if (!user) return { ok: false, reason: "invalid" };
    if (user.status !== "active") return { ok: false, reason: "account_disabled" };
    return { ok: true, ctx: { user, authKind: "session" } };
  };

  return {
    authenticate(request) {
      const attempt = authenticateDetailed(request);
      return attempt.ok ? attempt.ctx : null;
    },
    authenticateDetailed,
  };
}
