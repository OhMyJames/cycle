import { fieldOf } from "./fields.ts";

/** @deprecated Legacy llm-portal default; kept only until apps/desktop drops resolveTeamGatewayUrl in CYC-586. */
const LEGACY_TEAM_GATEWAY = "https://llm-portal.ops.shrimpdot.ai";
const LEGACY_TEAM_GATEWAY_ENV = "CYCLE_LLM_PORTAL";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The address is not one this app may send a token to. It never repeats the address (it may hold a password). */
export class InvalidGatewayUrl extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidGatewayUrl";
  }
}

/**
 * The gateway address without a trailing slash, or throws: HTTPS, or HTTP on a loopback address, and no user name or
 * password in it.
 */
export function validateGatewayUrl(given: string): string {
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    throw new InvalidGatewayUrl("the gateway address is not a URL");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    throw new InvalidGatewayUrl(
      "the gateway address must use HTTPS (HTTP only on a loopback address)",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new InvalidGatewayUrl("the gateway address must not hold a user name or password");
  }
  return given.replace(/\/+$/, "");
}

/** @deprecated Legacy llm-portal helper; removed once apps/desktop completes CYC-586 migration. */
export function resolveTeamGatewayUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const given = env[LEGACY_TEAM_GATEWAY_ENV];
  if (given === undefined || given === "") return LEGACY_TEAM_GATEWAY;
  return validateGatewayUrl(given);
}

/** The model gateway answered with an error, or did not answer. */
export class PortalError extends Error {
  /** The HTTP status; undefined when there was no answer (`network`). */
  readonly status: number | undefined;
  /** The gateway's own name for the cause (`account_disabled`, `budget_exceeded`, ...), when it gave one. */
  readonly type: string | undefined;
  readonly traceId: string | undefined;
  /** No answer at all: the name did not resolve, nothing listened, the connection broke or timed out. */
  readonly network: boolean;

  constructor(
    message: string,
    options: { status?: number; type?: string; traceId?: string; network?: boolean } = {},
  ) {
    super(message);
    this.name = "PortalError";
    this.status = options.status;
    this.type = options.type;
    this.traceId = options.traceId;
    this.network = options.network ?? false;
  }
}

/** @deprecated Legacy llm-portal token shape; removed once apps/desktop completes CYC-586 migration. */
interface PortalToken {
  id: number;
  label: string;
  createdAt: string | undefined;
  revokedAt: string | undefined;
}

/** Standardized metadata returned by `cloud/gateway` under `data[].cycle` (CYC-585). */
export interface GatewayModelCycle {
  vendor?: string;
  vendorName?: string;
  api?: "openai-responses" | "openai-completions";
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  efforts?: readonly string[];
  input?: readonly ("text" | "image")[];
}

/** A model as the gateway lists it. Only `id` is certain. */
export interface GatewayModel {
  id: string;
  name?: string;
  /** What the gateway says the model really is; the id's first segment is only the supplier. */
  ownedBy?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  /** Standardized metadata from `cloud/gateway`; absent for raw upstream responses. */
  cycle?: GatewayModelCycle;
}

/** The part of `fetch` the client uses; a test gives its own. */
export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 15_000;

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const asPositiveInt = (value: unknown): number | undefined => {
  const n = asNumber(value);
  return n !== undefined && Number.isInteger(n) && n > 0 ? n : undefined;
};
const asText = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
const asNonEmptyText = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
};
const asModelApi = (value: unknown): "openai-responses" | "openai-completions" | undefined =>
  value === "openai-responses" || value === "openai-completions" ? value : undefined;
const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

function parseCycleMeta(raw: unknown): GatewayModelCycle | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const vendor = asNonEmptyText(fieldOf(raw, "vendor"));
  const vendorName = asNonEmptyText(fieldOf(raw, "vendorName"));
  const api = asModelApi(fieldOf(raw, "api"));
  const contextWindow = asPositiveInt(fieldOf(raw, "contextWindow"));
  const maxTokens = asPositiveInt(fieldOf(raw, "maxTokens"));
  const reasoning = asBoolean(fieldOf(raw, "reasoning"));
  const rawEfforts = fieldOf(raw, "efforts");
  const efforts = Array.isArray(rawEfforts)
    ? [
        ...new Set(
          rawEfforts.map(asNonEmptyText).filter((item): item is string => item !== undefined),
        ),
      ]
    : undefined;
  const rawInput = fieldOf(raw, "input");
  let input: ("text" | "image")[] | undefined;
  if (Array.isArray(rawInput)) {
    const modalities: ("text" | "image")[] = [];
    for (const item of rawInput) {
      if ((item === "text" || item === "image") && !modalities.includes(item)) {
        modalities.push(item);
      }
    }
    if (modalities.length > 0) input = modalities;
  }
  const cycle: GatewayModelCycle = {
    ...(vendor === undefined ? {} : { vendor }),
    ...(vendorName === undefined ? {} : { vendorName }),
    ...(api === undefined ? {} : { api }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(efforts === undefined ? {} : { efforts }),
    ...(input === undefined ? {} : { input }),
  };
  return Object.keys(cycle).length > 0 ? cycle : undefined;
}

/** The words and cause the gateway gave in an error body, or the text as it was. */
function describeBody(text: string): { message: string; type: string | undefined } {
  try {
    const body: unknown = JSON.parse(text);
    const error = fieldOf(body, "error");
    const extra = fieldOf(body, "extra_fields");
    const message =
      asText(fieldOf(error, "message")) ??
      asText(error) ??
      asText(fieldOf(body, "message")) ??
      text;
    const type = [fieldOf(error, "type"), fieldOf(extra, "error_type"), fieldOf(error, "code")]
      .map(asText)
      .find((value) => value !== undefined);
    return { message, type };
  } catch {
    return { message: text, type: undefined };
  }
}

/** Keeps a token out of any text, should a gateway echo it back. */
function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret.length > 0) out = out.split(secret).join("***");
  return out;
}

/**
 * Client for the team model catalog endpoint (`GET /v1/models`) on `cloud/gateway`.
 * No error message or thrown cause ever holds the bearer token.
 */
export class PortalClient {
  readonly baseUrl: string;
  readonly #fetch: Fetcher;

  constructor(baseUrl: string, options: { fetch?: Fetcher } = {}) {
    this.baseUrl = validateGatewayUrl(baseUrl);
    this.#fetch = options.fetch ?? fetch;
  }

  /** @deprecated Legacy llm-portal endpoint; removed once apps/desktop completes CYC-586 migration. */
  async mint(ssoToken: string, label: string): Promise<{ id: number; token: string }> {
    const body = await this.#json("POST", "/v1/tokens", ssoToken, { label });
    const id = asNumber(fieldOf(body, "id"));
    const token = fieldOf(body, "token");
    if (id === undefined || typeof token !== "string" || token === "") {
      throw new PortalError("the gateway's answer to a new token has no token", { status: 200 });
    }
    return { id, token };
  }

  /** @deprecated Legacy llm-portal endpoint; removed once apps/desktop completes CYC-586 migration. */
  async tokens(token: string): Promise<PortalToken[]> {
    const list = fieldOf(await this.#json("GET", "/v1/tokens", token), "tokens");
    if (!Array.isArray(list)) {
      throw new PortalError("the gateway's list of tokens is not a list", { status: 200 });
    }
    return list.flatMap((entry: unknown) => {
      const id = asNumber(fieldOf(entry, "id"));
      if (id === undefined) return [];
      return [
        {
          id,
          label: asText(fieldOf(entry, "label")) ?? "",
          createdAt: asText(fieldOf(entry, "created_at")),
          revokedAt: asText(fieldOf(entry, "revoked_at")),
        },
      ];
    });
  }

  /** @deprecated Legacy llm-portal endpoint; removed once apps/daemon & apps/desktop complete CYC-586 migration. */
  async revoke(token: string, id: number): Promise<boolean> {
    try {
      await this.#json("DELETE", `/v1/tokens/${id}`, token);
      return true;
    } catch (error) {
      if (error instanceof PortalError && error.status === 404) return false;
      throw error;
    }
  }

  /** The models this environment's credential may use (`force: true` bypasses the cloud catalog cache). */
  async models(token: string, options: { force?: boolean } = {}): Promise<GatewayModel[]> {
    const path = options.force === true ? "/v1/models?refresh=1" : "/v1/models";
    const list = fieldOf(await this.#json("GET", path, token), "data");
    if (!Array.isArray(list)) {
      throw new PortalError("the gateway's list of models is not a list", { status: 200 });
    }
    return list.flatMap((entry: unknown) => {
      const id = fieldOf(entry, "id");
      if (typeof id !== "string" || id === "") return [];
      const name = asText(fieldOf(entry, "name"));
      const ownedBy = asText(fieldOf(entry, "owned_by"));
      const contextLength =
        asPositiveInt(fieldOf(entry, "context_length")) ??
        asPositiveInt(fieldOf(entry, "max_input_tokens"));
      const maxOutputTokens = asPositiveInt(fieldOf(entry, "max_output_tokens"));
      const cycle = parseCycleMeta(fieldOf(entry, "cycle"));
      return [
        {
          id,
          ...(name === undefined ? {} : { name }),
          ...(ownedBy === undefined ? {} : { ownedBy }),
          ...(contextLength === undefined ? {} : { contextLength }),
          ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
          ...(cycle === undefined ? {} : { cycle }),
        },
      ];
    });
  }

  async #json(method: string, path: string, token: string, body?: object): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          accept: "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (cause) {
      const found = fieldOf(fieldOf(cause, "cause"), "code") ?? fieldOf(cause, "code");
      const code = typeof found === "string" ? found : undefined;
      // The cause is dropped on purpose: a fetch error may carry the request, and the request its token.
      throw new PortalError(`no answer from the gateway${code === undefined ? "" : ` (${code})`}`, {
        network: true,
      });
    }
    const traceId = response.headers.get("x-bifrost-trace-id") ?? undefined;
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      const { message, type } = describeBody(text);
      throw new PortalError(scrub(message, [token]), {
        status: response.status,
        ...(type === undefined ? {} : { type }),
        ...(traceId === undefined ? {} : { traceId }),
      });
    }
    try {
      const answer: unknown = text === "" ? {} : JSON.parse(text);
      return answer;
    } catch {
      throw new PortalError("the gateway's answer is not JSON", {
        status: response.status,
        ...(traceId === undefined ? {} : { traceId }),
      });
    }
  }
}

export type PortalFailureReason =
  | "unauthorized"
  | "account_disabled"
  | "unreachable"
  | "rate_limited"
  | "budget_exceeded"
  | "not_configured"
  | "gateway_error"
  | "other";

/** Why a call to the gateway failed, as a fixed word (never the error's own text). One mapping for daemon and desktop. */
export const portalReasonOf = (error: unknown): PortalFailureReason => {
  if (!(error instanceof PortalError)) return "other";
  if (error.network) return "unreachable";
  if (error.status === 403 && error.type === "account_disabled") return "account_disabled";
  if (error.status === 401) return "unauthorized";
  if (error.status === 402 || error.type === "budget_exceeded") return "budget_exceeded";
  if (error.status === 429) return "rate_limited";
  if (error.status === 503 && error.type === "models_not_configured") return "not_configured";
  return "gateway_error";
};
