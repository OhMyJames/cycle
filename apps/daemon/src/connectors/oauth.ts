import { createHash, randomBytes, randomUUID } from "node:crypto";
import { CycleErrorCode } from "@cycle/protocol";
import { INVALID_PARAMS, RpcError } from "../errors.ts";
import type { Credentials } from "./store.ts";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
type OAuthRecord = NonNullable<Credentials["oauth"]>;
type Discovered = Omit<OAuthRecord, "client" | "tokens"> & {
  registrationEndpoint?: string;
  scopes?: string[];
};
export type AuthFlow = {
  flowId: string;
  connectorId: string;
  state: string;
  verifier: string;
  redirectUri: string;
  expiresAt: number;
  oauth: Omit<OAuthRecord, "tokens">;
};
type BeginOpts = {
  connectorId: string;
  serverUrl: string;
  redirectUri: string;
  clientId?: string;
  scopes?: string[];
  credentials: Credentials;
};

const FLOW_LIFETIME_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const failed = (reason: "auth_rejected" | "unreachable", detail: string): RpcError =>
  new RpcError(CycleErrorCode.ConnectorFailed, "The connector's sign-in failed", {
    reason,
    detail,
  });

export const secureUrl = (raw: string): URL | undefined => {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.has(u.hostname))) return u;
  } catch {}
  return undefined;
};

const sameLoopbackRedirect = (reg: string | undefined, now: string): boolean => {
  if (reg === undefined) return false;
  try {
    const [a, b] = [new URL(reg), new URL(now)];
    return a.protocol === b.protocol && a.hostname === b.hostname && a.pathname === b.pathname;
  } catch {
    return false;
  }
};

const b64u = (b: Buffer): string => b.toString("base64url");

export class OAuthBroker {
  readonly #fetch: Fetch;
  readonly #now: () => number;
  readonly #flows = new Map<string, AuthFlow>();

  constructor(opts: { fetch?: Fetch; now?: () => number } = {}) {
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.#now = opts.now ?? Date.now;
  }

  async #get(url: string, init?: RequestInit): Promise<Response> {
    try {
      return await this.#fetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw failed("unreachable", err instanceof Error ? err.message : String(err));
    }
  }

  async #firstJson(urls: string[]): Promise<Record<string, unknown> | undefined> {
    for (const url of urls) {
      const res = await this.#get(url, { headers: { accept: "application/json" } }).catch(
        () => undefined,
      );
      const body = res?.ok ? await res.json().catch(() => undefined) : undefined;
      if (typeof body === "object" && body !== null) return body as Record<string, unknown>;
    }
    return undefined;
  }

  async discover(serverUrl: string): Promise<Discovered> {
    const srv = secureUrl(serverUrl);
    if (srv === undefined)
      throw new RpcError(INVALID_PARAMS, "The connector's address must be https", {
        reason: "insecure_url",
      });
    const initParams = {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "cycle", version: "0" },
    };
    const initHeaders = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const probe = await this.#get(srv.href, {
      method: "POST",
      headers: initHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: initParams }),
    });
    await probe.body?.cancel().catch(() => undefined);
    const fromHdr = probe.headers
      .get("www-authenticate")
      ?.match(/resource_metadata="([^"]+)"/)?.[1];
    const path = srv.pathname === "/" ? "" : srv.pathname.replace(/\/$/, "");
    const resource = await this.#firstJson([
      ...(fromHdr !== undefined && secureUrl(fromHdr) !== undefined ? [fromHdr] : []),
      `${srv.origin}/.well-known/oauth-protected-resource${path}`,
      `${srv.origin}/.well-known/oauth-protected-resource`,
    ]);
    const authSrvs = Array.isArray(resource?.authorization_servers)
      ? resource.authorization_servers.filter((s): s is string => typeof s === "string")
      : [];
    const issuer = secureUrl(authSrvs[0] ?? srv.origin);
    if (issuer === undefined) throw failed("auth_rejected", "insecure authorization server");
    const ip = issuer.pathname === "/" ? "" : issuer.pathname.replace(/\/$/, "");
    const meta = await this.#firstJson([
      `${issuer.origin}/.well-known/oauth-authorization-server${ip}`,
      `${issuer.origin}/.well-known/openid-configuration${ip}`,
      ...(ip !== "" ? [`${issuer.origin}${ip}/.well-known/openid-configuration`] : []),
    ]);
    const scopes = Array.isArray(resource?.scopes_supported)
      ? resource.scopes_supported.filter((s): s is string => typeof s === "string")
      : undefined;
    const resId = typeof resource?.resource === "string" ? resource.resource : undefined;
    const ep = (key: string, fb?: string): string | undefined => {
      const chosen = typeof meta?.[key] === "string" ? (meta[key] as string) : fb;
      if (chosen !== undefined && secureUrl(chosen) === undefined)
        throw failed("auth_rejected", `insecure ${key}`);
      return chosen;
    };
    if (
      meta !== undefined &&
      Array.isArray(meta.code_challenge_methods_supported) &&
      !meta.code_challenge_methods_supported.includes("S256")
    ) {
      throw failed("auth_rejected", "the server does not support PKCE with S256");
    }
    const leg = meta === undefined ? issuer.origin : undefined;
    const [authorizationEndpoint, tokenEndpoint] = [
      ep("authorization_endpoint", leg && `${leg}/authorize`),
      ep("token_endpoint", leg && `${leg}/token`),
    ];
    if (authorizationEndpoint === undefined || tokenEndpoint === undefined)
      throw failed("auth_rejected", "the server names no authorization or token endpoint");
    const [registrationEndpoint, revocationEndpoint] = [
      ep("registration_endpoint", leg && `${leg}/register`),
      ep("revocation_endpoint"),
    ];
    const base = {
      issuer: typeof meta?.issuer === "string" ? meta.issuer : issuer.href,
      authorizationEndpoint,
      tokenEndpoint,
    };
    return {
      ...base,
      ...(revocationEndpoint !== undefined ? { revocationEndpoint } : {}),
      ...(registrationEndpoint !== undefined ? { registrationEndpoint } : {}),
      ...(resId !== undefined ? { resource: resId } : {}),
      ...(scopes?.length ? { scopes } : {}),
    };
  }

  async #register(regEp: string, redirectUri: string): Promise<OAuthRecord["client"]> {
    const req = {
      client_name: "Cycle",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
    const res = await this.#get(regEp, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(req),
    });
    const body = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!res.ok || typeof body?.client_id !== "string")
      throw failed("auth_rejected", `registration answered ${res.status}`);
    const m = body.token_endpoint_auth_method;
    const base = { clientId: body.client_id, redirectUri, registered: true };
    return {
      ...base,
      ...(typeof body.client_secret === "string" ? { clientSecret: body.client_secret } : {}),
      ...(m === "client_secret_post" || m === "client_secret_basic" || m === "none"
        ? { tokenEndpointAuthMethod: m }
        : {}),
    };
  }

  async begin(opts: BeginOpts): Promise<{ flow: AuthFlow; authorizationUrl: string }> {
    if (secureUrl(opts.redirectUri)?.protocol !== "http:")
      throw new RpcError(INVALID_PARAMS, "The redirect must be a loopback http address", {
        reason: "insecure_url",
      });
    const found = await this.discover(opts.serverUrl);
    const prev = opts.credentials.oauth?.client;
    let client: OAuthRecord["client"];
    if (opts.clientId !== undefined)
      client =
        prev !== undefined && !prev.registered && prev.clientId === opts.clientId
          ? prev
          : { clientId: opts.clientId, registered: false };
    else if (
      prev?.registered === true &&
      sameLoopbackRedirect(prev.redirectUri, opts.redirectUri) &&
      opts.credentials.oauth?.issuer === found.issuer
    )
      client = prev;
    else if (found.registrationEndpoint !== undefined)
      client = await this.#register(found.registrationEndpoint, opts.redirectUri);
    else
      throw new RpcError(INVALID_PARAMS, "The server needs a client id", {
        reason: "no_registration",
      });
    const { registrationEndpoint: _r, scopes: _s, ...endpoints } = found;
    const [verifier, state] = [b64u(randomBytes(32)), b64u(randomBytes(24))];
    const flow: AuthFlow = {
      flowId: randomUUID(),
      connectorId: opts.connectorId,
      state,
      verifier,
      redirectUri: opts.redirectUri,
      expiresAt: this.#now() + FLOW_LIFETIME_MS,
      oauth: { ...endpoints, client },
    };
    const url = new URL(found.authorizationEndpoint);
    const ch = b64u(createHash("sha256").update(verifier).digest());
    for (const [k, v] of Object.entries({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: opts.redirectUri,
      code_challenge: ch,
      code_challenge_method: "S256",
      state,
    }))
      url.searchParams.set(k, v);
    const scopes = opts.scopes ?? found.scopes;
    if (scopes?.length) url.searchParams.set("scope", scopes.join(" "));
    if (found.resource !== undefined) url.searchParams.set("resource", found.resource);
    return { flow, authorizationUrl: url.href };
  }

  activate(flow: AuthFlow): void {
    for (const [id, ex] of this.#flows)
      if (ex.connectorId === flow.connectorId || ex.expiresAt <= this.#now())
        this.#flows.delete(id);
    this.#flows.set(flow.flowId, flow);
  }

  take(flowId: string): AuthFlow | undefined {
    const flow = this.#flows.get(flowId);
    this.#flows.delete(flowId);
    return flow === undefined || flow.expiresAt <= this.#now() ? undefined : flow;
  }

  forget = (cid: string): void => {
    for (const [id, f] of this.#flows) if (f.connectorId === cid) this.#flows.delete(id);
  };

  async #token(
    oauth: OAuthRecord,
    grant: Record<string, string>,
  ): Promise<NonNullable<OAuthRecord["tokens"]>> {
    const body = new URLSearchParams(grant);
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    };
    const { clientId, clientSecret, tokenEndpointAuthMethod } = oauth.client;
    if (clientSecret !== undefined && tokenEndpointAuthMethod === "client_secret_basic") {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")}`;
    } else {
      body.set("client_id", clientId);
      if (clientSecret !== undefined) body.set("client_secret", clientSecret);
    }
    if (oauth.resource !== undefined) body.set("resource", oauth.resource);
    const res = await this.#get(oauth.tokenEndpoint, {
      method: "POST",
      headers,
      body: body.toString(),
    });
    const ans = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!res.ok || typeof ans?.access_token !== "string")
      throw failed("auth_rejected", `the token endpoint answered ${res.status}`);
    const exp = typeof ans.expires_in === "number" ? ans.expires_in : undefined;
    return {
      accessToken: ans.access_token,
      ...(typeof ans.refresh_token === "string" ? { refreshToken: ans.refresh_token } : {}),
      ...(exp !== undefined ? { expiresAt: this.#now() + exp * 1000 } : {}),
    };
  }

  exchange = async (flow: AuthFlow, code: string): Promise<Credentials> => ({
    headers: {},
    env: {},
    oauth: {
      ...flow.oauth,
      tokens: await this.#token(flow.oauth, {
        grant_type: "authorization_code",
        code,
        redirect_uri: flow.redirectUri,
        code_verifier: flow.verifier,
      }),
    },
  });

  async refresh(credentials: Credentials): Promise<Credentials | undefined> {
    const [oauth, rt] = [credentials.oauth, credentials.oauth?.tokens?.refreshToken];
    if (oauth === undefined || rt === undefined) return undefined;
    try {
      const tokens = await this.#token(oauth, { grant_type: "refresh_token", refresh_token: rt });
      return { ...credentials, oauth: { ...oauth, tokens: { refreshToken: rt, ...tokens } } };
    } catch {
      return undefined;
    }
  }

  async revoke(credentials: Credentials): Promise<void> {
    const [oauth, ep, tokens] = [
      credentials.oauth,
      credentials.oauth?.revocationEndpoint,
      credentials.oauth?.tokens,
    ];
    if (oauth === undefined || ep === undefined || tokens === undefined) return;
    for (const [token, hint] of [
      [tokens.refreshToken, "refresh_token"],
      [tokens.accessToken, "access_token"],
    ] as const) {
      if (!token) continue;
      const body = new URLSearchParams({
        token,
        token_type_hint: hint,
        client_id: oauth.client.clientId,
      });
      if (oauth.client.clientSecret !== undefined)
        body.set("client_secret", oauth.client.clientSecret);
      await this.#get(ep, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      })
        .then((r) => r.body?.cancel())
        .catch(() => undefined);
    }
  }
}
