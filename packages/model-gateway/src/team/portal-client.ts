import { fieldOf } from "./fields.ts";

/** The company model gateway (llm-portal), reachable over NetBird only. */
export const DEFAULT_TEAM_GATEWAY = "https://llm-portal.ops.shrimpdot.ai";

/** Points the gateway at a stand-in (tests, development). HTTPS, or HTTP on a loopback address. */
export const TEAM_GATEWAY_ENV = "CYCLE_LLM_PORTAL";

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

/** The gateway to talk to: the company's, or the one `CYCLE_LLM_PORTAL` names. */
export function resolveTeamGatewayUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const given = env[TEAM_GATEWAY_ENV];
  if (given === undefined || given === "") return DEFAULT_TEAM_GATEWAY;
  return validateGatewayUrl(given);
}

/** The model gateway answered with an error, or did not answer. */
export class PortalError extends Error {
  /** The HTTP status; undefined when there was no answer (`network`). */
  readonly status: number | undefined;
  /** The gateway's own name for the cause (`access_blocked`, `budget_exceeded`, ...), when it gave one. */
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

/** One of this person's tokens as the gateway lists them (never the secret). */
export interface PortalToken {
  id: number;
  label: string;
  createdAt: string | undefined;
  revokedAt: string | undefined;
}

/** A model as the gateway lists it. Only `id` is certain. */
export interface GatewayModel {
  id: string;
  name?: string;
  /** What the gateway says the model really is; the id's first segment is only the supplier. */
  ownedBy?: string;
  contextLength?: number;
  maxOutputTokens?: number;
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
 * The few calls the gateway's token and model endpoints need. Minting takes the SSO access token; listing, revoking and
 * the model list take the token the gateway minted. No message of an error holds a token.
 */
export class PortalClient {
  readonly baseUrl: string;
  readonly #fetch: Fetcher;

  constructor(baseUrl: string, options: { fetch?: Fetcher } = {}) {
    this.baseUrl = validateGatewayUrl(baseUrl);
    this.#fetch = options.fetch ?? fetch;
  }

  /** Mint a token for the person the SSO token names. The same label again makes another one. */
  async mint(ssoToken: string, label: string): Promise<{ id: number; token: string }> {
    const body = await this.#json("POST", "/v1/tokens", ssoToken, { label });
    const id = asNumber(fieldOf(body, "id"));
    const token = fieldOf(body, "token");
    if (id === undefined || typeof token !== "string" || token === "") {
      throw new PortalError("the gateway's answer to a new token has no token", { status: 200 });
    }
    return { id, token };
  }

  /** This person's tokens, the revoked ones included. */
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

  /** Revoke a token of this person. False when there was none to revoke (404). */
  async revoke(token: string, id: number): Promise<boolean> {
    try {
      await this.#json("DELETE", `/v1/tokens/${id}`, token);
      return true;
    } catch (error) {
      if (error instanceof PortalError && error.status === 404) return false;
      throw error;
    }
  }

  /** The models this person may use, chat or not. */
  async models(token: string): Promise<GatewayModel[]> {
    const list = fieldOf(await this.#json("GET", "/v1/models", token), "data");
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
      return [
        {
          id,
          ...(name === undefined ? {} : { name }),
          ...(ownedBy === undefined ? {} : { ownedBy }),
          ...(contextLength === undefined ? {} : { contextLength }),
          ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
        },
      ];
    });
  }

  /** Whether the health check, which needs no token, answers 200. */
  async healthy(): Promise<{ ok: boolean; status: number }> {
    try {
      const response = await this.#fetch(`${this.baseUrl}/health`, {
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return { ok: response.ok, status: response.status };
    } catch {
      return { ok: false, status: 0 };
    }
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

/** Why a call to the gateway failed, as a fixed word (never the error's own text). One mapping for daemon and desktop. */
export const portalReasonOf = (
  error: unknown,
): "unauthorized" | "unreachable" | "gateway_error" | "other" => {
  if (!(error instanceof PortalError)) return "other";
  if (error.network) return "unreachable";
  if (error.status === 401 || error.status === 403) return "unauthorized";
  return "gateway_error";
};
