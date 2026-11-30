import { randomBytes } from "node:crypto";
import { z } from "zod";
import { type Authenticator, GATEWAY_TOKEN_PREFIX, isPrivilegedLoopScope } from "./auth.ts";
import { sha256Hex } from "./oidc-broker.ts";
import type { GatewayStore, GatewayTokenRecord } from "./store/types.ts";

export const EXECUTOR_TOKEN_SCOPE = "loop:executor";

export const generateGatewayToken = (): string =>
  `${GATEWAY_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;

const MintBody = z.object({
  label: z.string().min(1).max(100),
  scopes: z.array(z.string().min(1).max(100)).max(50).optional(),
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
const unauthorized = () =>
  new Response(JSON.stringify({ error: "unauthorized" }), {
    status: 401,
    headers: {
      "content-type": "application/json",
      "www-authenticate": 'Bearer realm="cycle-gateway"',
      "cache-control": "no-store",
    },
  });

/** Public metadata only: never the plaintext or the hash. */
const meta = (t: GatewayTokenRecord) => ({
  id: t.id,
  label: t.label,
  scopes: t.scopes,
  createdAt: t.createdAt,
  lastUsedAt: t.lastUsedAt,
  revokedAt: t.revokedAt,
});

export type TokensApi = {
  /** `path` has the base path stripped. Null when it is not a /v1 route. */
  handle(request: Request, path: string): Promise<Response | null>;
};

export function createTokensApi(deps: { store: GatewayStore; auth: Authenticator }): TokensApi {
  const { store, auth } = deps;
  return {
    async handle(request, path) {
      if (path !== "/v1/me" && path !== "/v1/tokens" && !/^\/v1\/tokens\/[^/]+$/.test(path))
        return null;
      const attempt = auth.authenticateDetailed(request);
      if (!attempt.ok) {
        return attempt.reason === "forbidden_scope"
          ? json(403, { error: "forbidden" })
          : unauthorized();
      }
      const { ctx } = attempt;
      const { user } = ctx;
      const method = request.method;

      if (path === "/v1/me") {
        if (method !== "GET") return json(405, { error: "method_not_allowed" });
        return json(200, {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          status: user.status,
          authKind: ctx.authKind,
        });
      }

      if (path === "/v1/tokens") {
        if (method === "GET") {
          return json(200, {
            tokens: store.listGatewayTokens({ userId: user.id, includeRevoked: true }).map(meta),
          });
        }
        if (method === "POST") {
          let raw: unknown;
          try {
            raw = await request.json();
          } catch {
            return json(400, { error: "invalid_request" });
          }
          const parsed = MintBody.safeParse(raw);
          if (!parsed.success) return json(400, { error: "invalid_request" });
          const scopes = parsed.data.scopes ?? [];
          if (scopes.some(isPrivilegedLoopScope)) return json(403, { error: "forbidden_scope" });
          const token = generateGatewayToken();
          const { token: record, revokedCount } = store.mintGatewayTokenReplacingLabel({
            userId: user.id,
            label: parsed.data.label,
            tokenHash: sha256Hex(token),
            scopes,
          });
          store.addAuditLog({
            actorUserId: user.id,
            action: "token.minted",
            targetType: "gateway_token",
            targetId: String(record.id),
            meta: { label: record.label, scopes: record.scopes, replaced: revokedCount },
          });
          return json(201, {
            id: record.id,
            label: record.label,
            token,
            scopes: record.scopes,
            createdAt: record.createdAt,
          });
        }
        return json(405, { error: "method_not_allowed" });
      }

      if (method !== "DELETE") return json(405, { error: "method_not_allowed" });
      const idText = path.slice("/v1/tokens/".length);
      if (!/^\d{1,15}$/.test(idText)) return json(404, { error: "not_found" });
      const id = Number(idText);
      // Ownership is enforced in the store call; another user's token looks the same as a missing one.
      if (!store.revokeGatewayToken(id, user.id)) return json(404, { error: "not_found" });
      store.addAuditLog({
        actorUserId: user.id,
        action: "token.revoked",
        targetType: "gateway_token",
        targetId: String(id),
      });
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    },
  };
}
