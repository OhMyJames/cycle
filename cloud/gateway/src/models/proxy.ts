import { type Authenticator, type AuthFailureReason, bearerOf } from "../auth.ts";
import type { BifrostConfig } from "../config.ts";
import type { BrokerFetch } from "../oidc-broker.ts";
import {
  CatalogUpstreamError,
  createModelsCatalog,
  type ModelsCatalog,
  toModelListResponse,
} from "./catalog.ts";
import {
  BIFROST_NO_MCP_HEADERS,
  type InferenceEndpoint,
  MAX_UPSTREAM_ERROR_BYTES,
  readErrorTextSafe,
  sanitizeInferenceBody,
  scrub,
} from "./compat.ts";

const MAX_INFERENCE_BODY_BYTES = 20 * 1024 * 1024;
const DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_ACCEPT = "text/event-stream, application/json";
const WWW_AUTHENTICATE = 'Bearer realm="cycle-gateway"';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
};

const jsonResponse = (
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });

const errorResponse = (
  status: number,
  type: string,
  message: string,
  opts: { headers?: Record<string, string>; code?: string } = {},
): Response =>
  jsonResponse(
    status,
    {
      error: {
        type,
        message,
        ...(opts.code ? { code: opts.code } : {}),
      },
    },
    opts.headers,
  );

function authErrorResponse(reason: AuthFailureReason): Response {
  switch (reason) {
    case "missing":
      return errorResponse(401, "unauthorized", "Missing or malformed Authorization header.", {
        headers: { "www-authenticate": WWW_AUTHENTICATE },
      });
    case "invalid":
      return errorResponse(401, "unauthorized", "Invalid or expired credential.", {
        headers: { "www-authenticate": WWW_AUTHENTICATE },
      });
    case "revoked":
      return errorResponse(401, "token_revoked", "Gateway token has been revoked.", {
        headers: { "www-authenticate": WWW_AUTHENTICATE },
      });
    case "account_disabled":
      return errorResponse(403, "account_disabled", "User account is disabled.");
    case "forbidden_scope":
      return errorResponse(403, "forbidden", "Token scope is not permitted for this endpoint.");
  }
}

type ParsedUpstreamError = {
  message?: string;
  type?: string;
  code?: string;
};

function parseUpstreamError(
  safeText: string,
  secrets: readonly (string | undefined | null)[],
): ParsedUpstreamError {
  const trimmed = safeText.trim();
  if (trimmed === "") return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      const inner = isRecord(parsed.error) ? parsed.error : parsed;
      // Scrub again after JSON.parse so \uXXXX-escaped secrets (e.g. Go escaping <, >, &) cannot survive decoding.
      const rawMessage =
        asNonEmptyString(inner.message) ??
        asNonEmptyString(parsed.message) ??
        (typeof parsed.error === "string" ? asNonEmptyString(parsed.error) : undefined);
      const rawType = asNonEmptyString(inner.type) ?? asNonEmptyString(parsed.type);
      const rawCode = asNonEmptyString(inner.code) ?? asNonEmptyString(parsed.code);
      const message = rawMessage ? scrub(rawMessage, secrets).slice(0, 1000) : undefined;
      const type = rawType ? scrub(rawType, secrets) : undefined;
      const code = rawCode ? scrub(rawCode, secrets) : undefined;
      return {
        ...(message ? { message } : {}),
        ...(type ? { type } : {}),
        ...(code ? { code } : {}),
      };
    }
  } catch {
    // Upstream returned plain text or HTML; relay a bounded scrubbed snippet.
  }
  return { message: scrub(trimmed, secrets).slice(0, 500) };
}

type UpstreamEndpointKind = "catalog" | "inference";

function mapUpstreamError(input: {
  endpoint: UpstreamEndpointKind;
  status?: number | undefined;
  rawBodyText: string;
  network?: boolean | undefined;
  traceId?: string | undefined;
  retryAfter?: string | undefined;
  secrets: readonly (string | undefined | null)[];
}): Response {
  const baseHeaders: Record<string, string> = {};
  if (input.traceId) baseHeaders["x-bifrost-trace-id"] = input.traceId;

  if (input.network || input.status === undefined) {
    return errorResponse(
      502,
      "upstream_unreachable",
      "Unable to reach the upstream model gateway.",
      {
        headers: baseHeaders,
      },
    );
  }

  const safeText = scrub(input.rawBodyText, input.secrets);
  const parsed = parseUpstreamError(safeText, input.secrets);
  const status = input.status;
  const typeLower = (parsed.type ?? "").toLowerCase();
  const codeLower = (parsed.code ?? "").toLowerCase();

  // Upstream 401/403 reflect the gateway's own Bifrost credential, never the caller's token or account status.
  // Checked before budget/other heuristics so a credential rejection never masquerades as 402/429.
  if (status === 401 || status === 403) {
    console.error("bifrost upstream auth failed");
    return errorResponse(
      502,
      "upstream_auth_error",
      "The upstream model gateway rejected the gateway credential.",
      { headers: baseHeaders },
    );
  }

  const isBudgetError =
    typeLower.includes("budget_exceeded") ||
    codeLower.includes("budget_exceeded") ||
    typeLower.includes("insufficient_balance") ||
    codeLower.includes("insufficient_balance");
  if (status === 402 || isBudgetError) {
    const outStatus = status === 429 ? 429 : 402;
    const headers = { ...baseHeaders };
    if (outStatus === 429 && input.retryAfter) headers["retry-after"] = input.retryAfter;
    return errorResponse(
      outStatus,
      "budget_exceeded",
      parsed.message ?? "Upstream model budget exceeded.",
      { headers },
    );
  }

  if (status === 429) {
    const headers = { ...baseHeaders };
    if (input.retryAfter) headers["retry-after"] = input.retryAfter;
    return errorResponse(
      429,
      "rate_limited",
      parsed.message ?? "Upstream model gateway rate limit exceeded.",
      { headers },
    );
  }

  if (input.endpoint === "inference") {
    const isModelNotFound =
      typeLower.includes("model_not_found") || codeLower.includes("model_not_found");
    if (status === 404 || isModelNotFound) {
      return errorResponse(
        404,
        "model_not_found",
        parsed.message ?? "Requested model was not found.",
        { headers: baseHeaders },
      );
    }
  }

  if (status === 400 || status === 422) {
    return errorResponse(
      status,
      "invalid_request",
      parsed.message ?? "Upstream rejected the request.",
      {
        headers: baseHeaders,
        ...(parsed.code ? { code: parsed.code } : {}),
      },
    );
  }

  return errorResponse(
    502,
    "gateway_error",
    parsed.message ?? "Upstream model gateway returned an error.",
    { headers: baseHeaders },
  );
}

type BodyReadResult = { ok: true; text: string } | { ok: false; response: Response };

async function readBodyWithLimit(request: Request, maxBytes: number): Promise<BodyReadResult> {
  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      return {
        ok: false,
        response: errorResponse(413, "payload_too_large", "Request body exceeds the 20 MB limit."),
      };
    }
  }

  if (request.body === null) {
    return { ok: true, text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return {
            ok: false,
            response: errorResponse(
              413,
              "payload_too_large",
              "Request body exceeds the 20 MB limit.",
            ),
          };
        }
        chunks.push(value);
      }
    }
  } catch {
    return {
      ok: false,
      response: errorResponse(400, "invalid_request", "Failed to read request body."),
    };
  }

  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}

export type RequestTimeoutControl = {
  timeout(request: Request, seconds: number): void;
};

export type ModelsProxy = {
  /** `path` has `basePath` already stripped. Returns null for non-model routes. */
  handle(request: Request, path: string, server?: RequestTimeoutControl): Promise<Response | null>;
};

export function createModelsProxy(deps: {
  auth: Authenticator;
  bifrost?: BifrostConfig;
  fetch?: BrokerFetch;
  now?: () => number;
  upstreamHeadersTimeoutMs?: number;
}): ModelsProxy {
  const { auth, bifrost } = deps;
  const doFetch: BrokerFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const upstreamHeadersTimeoutMs =
    deps.upstreamHeadersTimeoutMs ?? DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS;
  const catalog: ModelsCatalog | null = bifrost
    ? createModelsCatalog({
        config: bifrost,
        fetch: doFetch,
        ...(deps.now ? { now: deps.now } : {}),
      })
    : null;

  const handleModelsList = async (
    request: Request,
    clientToken: string | null,
    server?: RequestTimeoutControl,
  ): Promise<Response> => {
    if (request.method !== "GET") {
      return errorResponse(405, "method_not_allowed", "Method not allowed; use GET.", {
        headers: { allow: "GET" },
      });
    }
    if (!bifrost || !catalog) {
      return errorResponse(
        503,
        "models_not_configured",
        "Team model proxy is not configured on this gateway.",
      );
    }

    // Align server idle timeout with configured catalog upstream timeout (plus margin).
    server?.timeout(request, Math.ceil(bifrost.modelsTimeoutMs / 1000) + 5);

    const refreshParam = new URL(request.url).searchParams.get("refresh");
    const refresh = refreshParam === "1" || refreshParam === "true";

    try {
      const models = await catalog.getModels({ refresh });
      return jsonResponse(200, toModelListResponse(models));
    } catch (err) {
      if (err instanceof CatalogUpstreamError) {
        return mapUpstreamError({
          endpoint: "catalog",
          status: err.status,
          rawBodyText: err.bodyText,
          network: err.network,
          traceId: err.traceId,
          retryAfter: err.retryAfter,
          secrets: [bifrost.apiKey, clientToken],
        });
      }
      throw err;
    }
  };

  const handleInference = async (
    request: Request,
    path: "/v1/responses" | "/v1/chat/completions",
    userId: string,
    clientToken: string | null,
    server?: RequestTimeoutControl,
  ): Promise<Response> => {
    if (request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Method not allowed; use POST.", {
        headers: { allow: "POST" },
      });
    }
    if (!bifrost) {
      return errorResponse(
        503,
        "models_not_configured",
        "Team model proxy is not configured on this gateway.",
      );
    }

    const bodyRead = await readBodyWithLimit(request, MAX_INFERENCE_BODY_BYTES);
    if (!bodyRead.ok) return bodyRead.response;

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyRead.text);
    } catch {
      return errorResponse(400, "invalid_request", "Request body must be valid JSON.");
    }
    if (!isRecord(parsed)) {
      return errorResponse(400, "invalid_request", "Request body must be a JSON object.");
    }

    // Disable Bun's per-request idle timeout so long non-streaming waits and silent reasoning pauses are never cut.
    server?.timeout(request, 0);

    const endpoint: InferenceEndpoint = path === "/v1/responses" ? "responses" : "chat_completions";
    const sanitized = sanitizeInferenceBody(parsed, endpoint);

    const accept = request.headers.get("accept")?.trim() || DEFAULT_ACCEPT;
    const upstreamHeaders = new Headers({
      "content-type": "application/json",
      accept,
      ...BIFROST_NO_MCP_HEADERS,
      "x-cycle-user-id": userId,
    });
    if (bifrost.apiKey) {
      upstreamHeaders.set("authorization", `Bearer ${bifrost.apiKey}`);
    }

    const upstreamUrl = `${bifrost.url.replace(/\/+$/, "")}${path}`;
    // Bound only the wait for upstream response headers so a hung socket cannot leak forever,
    // while clearing the timer as soon as headers arrive so long SSE streams are never cut.
    const headersController = new AbortController();
    const headersTimer = setTimeout(() => headersController.abort(), upstreamHeadersTimeoutMs);
    const upstreamSignal = AbortSignal.any([request.signal, headersController.signal]);
    const forwardBody = sanitized === parsed ? bodyRead.text : JSON.stringify(sanitized);
    let upstream: Response;
    try {
      upstream = await doFetch(upstreamUrl, {
        method: "POST",
        headers: upstreamHeaders,
        body: forwardBody,
        redirect: "error",
        signal: upstreamSignal,
      });
    } catch {
      return mapUpstreamError({
        endpoint: "inference",
        rawBodyText: "",
        network: true,
        secrets: [bifrost.apiKey, clientToken],
      });
    } finally {
      clearTimeout(headersTimer);
    }

    const traceId = upstream.headers.get("x-bifrost-trace-id") ?? undefined;
    if (!upstream.ok) {
      // Bound error-body read time so a stalled non-2xx upstream cannot hold the connection open forever.
      const errorBodyTimer = setTimeout(() => headersController.abort(), bifrost.modelsTimeoutMs);
      let rawText: string;
      try {
        rawText = await readErrorTextSafe(upstream, MAX_UPSTREAM_ERROR_BYTES, [
          bifrost.apiKey,
          clientToken,
        ]);
      } finally {
        clearTimeout(errorBodyTimer);
      }
      return mapUpstreamError({
        endpoint: "inference",
        status: upstream.status,
        rawBodyText: rawText,
        traceId,
        retryAfter: upstream.headers.get("retry-after") ?? undefined,
        secrets: [bifrost.apiKey, clientToken],
      });
    }

    const contentType = upstream.headers.get("content-type") ?? "";
    const isSse = contentType.toLowerCase().includes("text/event-stream");
    const responseHeaders = new Headers();
    if (isSse) {
      responseHeaders.set("content-type", "text/event-stream");
      responseHeaders.set("cache-control", "no-cache, no-store");
      responseHeaders.set("x-accel-buffering", "no");
    } else {
      responseHeaders.set("content-type", contentType || "application/json");
      responseHeaders.set("cache-control", "no-store");
    }
    if (traceId) {
      responseHeaders.set("x-bifrost-trace-id", traceId);
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  };

  return {
    async handle(request, path, server) {
      if (path !== "/v1/models" && path !== "/v1/responses" && path !== "/v1/chat/completions") {
        return null;
      }

      const attempt = auth.authenticateDetailed(request);
      if (!attempt.ok) return authErrorResponse(attempt.reason);
      const clientToken = bearerOf(request);

      if (path === "/v1/models") {
        return handleModelsList(request, clientToken, server);
      }
      return handleInference(request, path, attempt.ctx.user.id, clientToken, server);
    },
  };
}
