import { type Authenticator, type AuthFailureReason, bearerOf } from "../auth.ts";
import type { BifrostConfig } from "../config.ts";
import * as H from "../http.ts";
import type { BrokerFetch } from "../oidc-broker.ts";
import { CatalogUpstreamError, createModelsCatalog, toModelListResponse } from "./catalog.ts";
import * as C from "./compat.ts";

const MAX_INFERENCE_BYTES = 20 * 1024 * 1024;
const DEFAULT_ACCEPT = "text/event-stream, application/json";
const SSE0 = H.kv("content-type:text/event-stream,x-accel-buffering:no");
const SSE_H = { ...SSE0, "cache-control": "no-cache, no-store" };
type Hdrs = Record<string, string>;
const errJson = (s: number, type: string, message: string, h?: Hdrs, code?: string) =>
  H.json(s, { error: { type, message, ...(code ? { code } : {}) } }, h);
const AUTH_ERR: Record<AuthFailureReason, [number, string, string, boolean]> = {
  missing: [401, "unauthorized", "Missing or malformed Authorization header.", true],
  invalid: [401, "unauthorized", "Invalid or expired credential.", true],
  revoked: [401, "token_revoked", "Gateway token has been revoked.", true],
  account_disabled: [403, "account_disabled", "User account is disabled.", false],
  forbidden_scope: [403, "forbidden", "Token scope is not permitted for this endpoint.", false],
  csrf_failed: [403, "forbidden", "CSRF validation failed.", false],
};
const authError = (r: AuthFailureReason) => {
  const [s, t, m, w] = AUTH_ERR[r];
  return errJson(s, t, m, w ? { "www-authenticate": H.WWW_AUTHENTICATE } : undefined);
};
type Secrets = readonly (string | undefined | null)[];
function parseErr(safe: string, secrets: Secrets) {
  const t = safe.trim();
  if (!t) return {};
  try {
    const p: unknown = JSON.parse(t);
    if (H.isRecord(p)) {
      const i = H.isRecord(p.error) ? p.error : p;
      const eStr = typeof p.error === "string" ? H.trimStr(p.error) : undefined;
      const msg = H.trimStr(i.message) ?? H.trimStr(p.message) ?? eStr;
      const typ = H.trimStr(i.type) ?? H.trimStr(p.type);
      const code = H.trimStr(i.code) ?? H.trimStr(p.code);
      const mOpt = msg ? { message: C.scrub(msg, secrets).slice(0, 1000) } : {};
      const tOpt = typ ? { type: C.scrub(typ, secrets) } : {};
      return { ...mOpt, ...tOpt, ...(code ? { code: C.scrub(code, secrets) } : {}) };
    }
  } catch {}
  return { message: C.scrub(t, secrets).slice(0, 500) };
}
type UpErr0 = { status?: number; rawBodyText?: string; network?: boolean };
type UpErr = UpErr0 & { traceId?: string; retryAfter?: string };
function mapErr(ep: "catalog" | "inference", secrets: Secrets, o: UpErr): Response {
  const h: Hdrs = o.traceId ? { "x-bifrost-trace-id": o.traceId } : {};
  if (o.network || o.status === undefined)
    return errJson(502, "upstream_unreachable", "Unable to reach the upstream model gateway.", h);
  const [p, s] = [parseErr(C.scrub(o.rawBodyText ?? "", secrets), secrets), o.status];
  const tag = `${p.type ?? ""} ${p.code ?? ""}`.toLowerCase();
  if (s === 401 || s === 403) {
    console.error("bifrost upstream auth failed");
    const m = "The upstream model gateway rejected the gateway credential.";
    return errJson(502, "upstream_auth_error", m, h);
  }
  if (s === 402 || tag.includes("budget_exceeded") || tag.includes("insufficient_balance")) {
    const st = s === 429 ? 429 : 402;
    if (st === 429 && o.retryAfter) h["retry-after"] = o.retryAfter;
    return errJson(st, "budget_exceeded", p.message ?? "Upstream model budget exceeded.", h);
  }
  if (s === 429) {
    if (o.retryAfter) h["retry-after"] = o.retryAfter;
    const m = p.message ?? "Upstream model gateway rate limit exceeded.";
    return errJson(429, "rate_limited", m, h);
  }
  if (ep === "inference" && (s === 404 || tag.includes("model_not_found")))
    return errJson(404, "model_not_found", p.message ?? "Requested model was not found.", h);
  if (s === 400 || s === 422)
    return errJson(s, "invalid_request", p.message ?? "Upstream rejected the request.", h, p.code);
  return errJson(502, "gateway_error", p.message ?? "Upstream model gateway returned an error.", h);
}
export type RequestTimeoutControl = { timeout(req: Request, seconds: number): void };
type Ctrl = RequestTimeoutControl;
export type ModelsProxy = { handle(r: Request, p: string, s?: Ctrl): Promise<Response | null> };
type Proxy0 = { auth: Authenticator; bifrost?: BifrostConfig; fetch?: BrokerFetch };
type ProxyDeps = Proxy0 & { now?: () => number; upstreamHeadersTimeoutMs?: number };
export function createModelsProxy(deps: ProxyDeps): ModelsProxy {
  const { auth, bifrost, fetch: doFetch = (u, i) => fetch(u, i) } = deps;
  const hdrTo = deps.upstreamHeadersTimeoutMs ?? 600_000;
  const nOpt = deps.now ? { now: deps.now } : {};
  const catalog = bifrost
    ? createModelsCatalog({ config: bifrost, fetch: doFetch, ...nOpt })
    : null;
  const noCfg = () =>
    errJson(503, "models_not_configured", "Team model proxy is not configured on this gateway.");
  const badM = (m: string) =>
    errJson(405, "method_not_allowed", `Method not allowed; use ${m}.`, { allow: m });
  return {
    async handle(req, path, server) {
      if (path !== "/v1/models" && path !== "/v1/responses" && path !== "/v1/chat/completions")
        return null;
      const a = auth.authenticateDetailed(req);
      if (!a.ok) return authError(a.reason);
      const secrets = [bifrost?.apiKey, bearerOf(req)];
      if (path === "/v1/models") {
        if (req.method !== "GET") return badM("GET");
        if (!bifrost || !catalog) return noCfg();
        server?.timeout(req, Math.ceil(bifrost.modelsTimeoutMs / 1000) + 5);
        const ref = new URL(req.url).searchParams.get("refresh");
        try {
          const list = await catalog.getModels({ refresh: ref === "1" || ref === "true" });
          return H.json(200, toModelListResponse(list));
        } catch (e) {
          if (!(e instanceof CatalogUpstreamError)) throw e;
          const sOpt = e.status !== undefined ? { status: e.status } : {};
          const tOpt = e.traceId ? { traceId: e.traceId } : {};
          const ex = { ...sOpt, ...tOpt, ...(e.retryAfter ? { retryAfter: e.retryAfter } : {}) };
          return mapErr("catalog", secrets, { rawBodyText: e.bodyText, network: e.network, ...ex });
        }
      }
      if (req.method !== "POST") return badM("POST");
      if (!bifrost) return noCfg();
      const bytes = await H.readBoundedBytes(req, MAX_INFERENCE_BYTES);
      if (bytes === "too_large")
        return errJson(413, "payload_too_large", "Request body exceeds the 20 MB limit.");
      if (bytes === "read_error")
        return errJson(400, "invalid_request", "Failed to read request body.");
      let parsed: unknown;
      try {
        parsed = JSON.parse(H.decodeUtf8(bytes));
      } catch {
        return errJson(400, "invalid_request", "Request body must be valid JSON.");
      }
      if (!H.isRecord(parsed))
        return errJson(400, "invalid_request", "Request body must be a JSON object.");
      server?.timeout(req, 0);
      const kind = path === "/v1/responses" ? "responses" : "chat_completions";
      const san = C.sanitizeInferenceBody(parsed, kind);
      const hc = new AbortController();
      const hTimer = setTimeout(() => hc.abort(), hdrTo);
      const accept = req.headers.get("accept")?.trim() || DEFAULT_ACCEPT;
      const authH = bifrost.apiKey ? { authorization: `Bearer ${bifrost.apiKey}` } : {};
      const h0 = { "content-type": "application/json", accept, ...C.BIFROST_NO_MCP_HEADERS };
      const headers = new Headers({ ...h0, "x-cycle-user-id": a.ctx.user.id, ...authH });
      let up: Response;
      try {
        const body = san === parsed ? (bytes as BodyInit) : JSON.stringify(san);
        const init = { method: "POST", headers, body, redirect: "error" as const };
        const url = `${bifrost.url.replace(/\/+$/, "")}${path}`;
        up = await doFetch(url, { ...init, signal: AbortSignal.any([req.signal, hc.signal]) });
      } catch {
        return mapErr("inference", secrets, { network: true });
      } finally {
        clearTimeout(hTimer);
      }
      const traceId = up.headers.get("x-bifrost-trace-id") ?? undefined;
      if (!up.ok) {
        const errTimer = setTimeout(() => hc.abort(), bifrost.modelsTimeoutMs);
        try {
          const rawBodyText = await C.readErrorTextSafe(up, C.MAX_UPSTREAM_ERROR_BYTES, secrets);
          const retryAfter = up.headers.get("retry-after") ?? undefined;
          const ex = { ...(traceId ? { traceId } : {}), ...(retryAfter ? { retryAfter } : {}) };
          return mapErr("inference", secrets, { status: up.status, rawBodyText, ...ex });
        } finally {
          clearTimeout(errTimer);
        }
      }
      const ct = up.headers.get("content-type") ?? "";
      const jsonH = { "content-type": ct || "application/json", "cache-control": "no-store" };
      const outH = new Headers(ct.toLowerCase().includes("text/event-stream") ? SSE_H : jsonH);
      if (traceId) outH.set("x-bifrost-trace-id", traceId);
      return new Response(up.body, { status: up.status, headers: outH });
    },
  };
}
