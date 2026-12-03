import { randomBytes } from "node:crypto";
import { z } from "zod";
import * as A from "./auth.ts";
import { empty, forbidden, json, readBoundedJson, sha256Hex } from "./http.ts";
import type { GatewayStore, GatewayTokenRecord } from "./store/types.ts";

export const EXECUTOR_TOKEN_SCOPE = "loop:executor";
export const generateGatewayToken = () =>
  `${A.GATEWAY_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
export type TokensApi = { handle(req: Request, path: string): Promise<Response | null> };
const Scopes = z.array(z.string().min(1).max(100)).max(50).optional();
const MintBody = z.object({ label: z.string().trim().min(1).max(100), scopes: Scopes });
const meta = ({ tokenHash: _h, userId: _u, ...rest }: GatewayTokenRecord) => rest;
const badMethod = (allow: string) => json(405, { error: "method_not_allowed" }, { allow });
export function createTokensApi(deps: { store: GatewayStore; auth: A.Authenticator }): TokensApi {
  const { store, auth } = deps;
  const audit = (act: string, action: string, id: number, m?: Record<string, unknown>) => {
    const a0 = { actorUserId: act, action, targetType: "gateway_token", targetId: String(id) };
    store.addAuditLog(m ? { ...a0, meta: m } : a0);
  };
  return {
    async handle(req, path) {
      if (path !== "/v1/me" && path !== "/v1/tokens" && !/^\/v1\/tokens\/[^/]+$/.test(path))
        return null;
      const ctx = A.requireAuth(req, auth);
      if (ctx instanceof Response) return ctx;
      const { user, authKind } = ctx;
      if (path === "/v1/me") {
        if (req.method !== "GET") return badMethod("GET");
        const { id, email, name, role, status } = user;
        return json(200, { id, email, name, role, status, authKind });
      }
      if (path === "/v1/tokens") {
        if (req.method === "GET") {
          const rows = store.listGatewayTokens({ userId: user.id, includeRevoked: true });
          return json(200, { tokens: rows.map(meta) });
        }
        if (req.method !== "POST") return badMethod("GET, POST");
        const b = await readBoundedJson(req, 64 * 1024);
        if (b === "too_large") return json(413, { error: "payload_too_large" });
        const p = b === "invalid" ? null : MintBody.safeParse(b.value);
        if (!p?.success) return json(400, { error: "invalid_request" });
        const scopes = p.data.scopes ?? [];
        if (scopes.some(A.isPrivilegedLoopScope)) return forbidden("forbidden_scope");
        const token = generateGatewayToken();
        const rec = store.transaction(() => {
          const inp = { userId: user.id, label: p.data.label, tokenHash: sha256Hex(token), scopes };
          const m = store.mintGatewayTokenReplacingLabel(inp);
          const aMeta = { label: m.token.label, scopes: m.token.scopes, replaced: m.revokedCount };
          audit(user.id, "token.minted", m.token.id, aMeta);
          return m.token;
        });
        const { id, label, createdAt } = rec;
        return json(201, { id, label, token, scopes: rec.scopes, createdAt });
      }
      if (req.method !== "DELETE") return badMethod("DELETE");
      const idText = path.slice("/v1/tokens/".length);
      if (!/^\d{1,15}$/.test(idText)) return json(404, { error: "not_found" });
      const id = Number(idText);
      const ok = store.transaction(() => {
        if (!store.revokeGatewayToken(id, user.id)) return false;
        audit(user.id, "token.revoked", id);
        return true;
      });
      return ok ? empty(204) : json(404, { error: "not_found" });
    },
  };
}
