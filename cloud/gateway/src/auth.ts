import { type SigningKey, verifyJwt } from "./keys.ts";
import { ACCESS_TOKEN_AUDIENCE, sha256Hex } from "./oidc-broker.ts";
import type { GatewayStore, User } from "./store/types.ts";

export const GATEWAY_TOKEN_PREFIX = "cyc_gw_";

export type AuthContext = {
  user: User;
  authKind: "session" | "gateway_token";
  /** Set when authKind is "gateway_token". */
  tokenId?: number;
  scopes?: string[];
};

export type Authenticator = {
  /** The caller, or null for any missing/invalid/revoked credential or non-active user. */
  authenticate(request: Request): AuthContext | null;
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
  return {
    authenticate(request) {
      const token = bearerOf(request);
      if (!token) return null;
      if (token.startsWith(GATEWAY_TOKEN_PREFIX)) {
        // Lookup is by SHA-256 of the token through a unique index; the plaintext is never stored.
        const record = store.getGatewayTokenByHash(sha256Hex(token));
        if (!record || record.revokedAt !== null) return null;
        const user = store.getUserById(record.userId);
        if (user?.status !== "active") return null;
        store.touchGatewayToken(record.id);
        return { user, authKind: "gateway_token", tokenId: record.id, scopes: record.scopes };
      }
      const claims = verifyJwt(key, token, {
        issuer: baseUrl,
        audience: ACCESS_TOKEN_AUDIENCE,
        nowSeconds: Math.floor(now() / 1000),
      });
      if (claims?.typ !== "access" || typeof claims.sub !== "string") return null;
      const user = store.getUserById(claims.sub);
      if (user?.status !== "active") return null;
      return { user, authKind: "session" };
    },
  };
}
