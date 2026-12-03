import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type OidcClient = { issuer: string; clientId: string };

export const CLAWDOT_SSO: OidcClient = {
  issuer: "https://sso.shrimpdot.ai/application/o/clawdot-team/",
  clientId: "clawdot-team",
};

export const CYCLE_GATEWAY_SSO: OidcClient = {
  issuer: "https://cycle.ops.shrimpdot.ai/gateway",
  clientId: "cycle-desktop",
};

export const SCOPE = "openid profile email offline_access";

export type Endpoints = {
  issuer: string;
  authorization: string;
  token: string;
  revocation?: string;
};

export type Tokens = {
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
  idToken?: string;
};

export type Identity = { sub: string; name: string; email: string };

export class SignInRequired extends Error {
  override name = "SignInRequired";
}

export class Unreachable extends Error {
  override name = "Unreachable";
}

export class Refused extends Error {
  override name = "Refused";
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

const TIMEOUT_MS = 15_000;
const DEFAULT_EXPIRES_IN_S = 3600;

const isFields = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

const withSlash = (issuer: string) => (issuer.endsWith("/") ? issuer : `${issuer}/`);

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

export const allowedEndpoint = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:" && LOOPBACK.has(parsed.hostname);
  } catch {
    return false;
  }
};

const send = async (fetch: Fetch, url: string, init: RequestInit): Promise<Response> => {
  try {
    return await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new Unreachable("The sign-in service could not be reached");
  }
};

export async function discover(fetch: Fetch, issuer: string): Promise<Endpoints> {
  if (!allowedEndpoint(issuer)) throw new Refused("The sign-in service is not https", "insecure");
  const response = await send(
    fetch,
    new URL(".well-known/openid-configuration", withSlash(issuer)).href,
    { headers: { accept: "application/json" } },
  );
  if (response.status >= 500)
    throw new Unreachable(`The sign-in service answered HTTP ${response.status}`);
  if (!response.ok)
    throw new Refused(`The sign-in service answered HTTP ${response.status}`, "discovery");
  const body: unknown = await response.json().catch(() => undefined);
  if (!isFields(body))
    throw new Refused("The sign-in service's discovery is not JSON", "discovery");
  if (withSlash(text(body.issuer) ?? "") !== withSlash(issuer))
    throw new Refused("The sign-in service's discovery names another issuer", "discovery");
  const authorization = text(body.authorization_endpoint);
  const token = text(body.token_endpoint);
  const revocation = text(body.revocation_endpoint);
  if (authorization === undefined || token === undefined)
    throw new Refused("The sign-in service names no authorization or token endpoint", "discovery");
  for (const endpoint of [authorization, token, revocation])
    if (endpoint !== undefined && !allowedEndpoint(endpoint))
      throw new Refused("The sign-in service names an endpoint that is not https", "insecure");
  return {
    issuer: text(body.issuer) as string,
    authorization,
    token,
    ...(revocation !== undefined ? { revocation } : {}),
  };
}

export const randomValue = (): string => randomBytes(32).toString("base64url");

export const challengeOf = (verifier: string): string =>
  createHash("sha256").update(verifier).digest("base64url");

export const sameSecret = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

export type Attempt = { verifier: string; state: string; nonce: string; redirectUri: string };

export const newAttempt = (redirectUri: string): Attempt => ({
  verifier: randomValue(),
  state: randomValue(),
  nonce: randomValue(),
  redirectUri,
});

export function authorizeUrl(endpoints: Endpoints, client: OidcClient, attempt: Attempt): string {
  const url = new URL(endpoints.authorization);
  const params = {
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: attempt.redirectUri,
    scope: SCOPE,
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge: challengeOf(attempt.verifier),
    code_challenge_method: "S256",
  };
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url.href;
}

async function postForm(
  fetch: Fetch,
  url: string,
  form: Record<string, string>,
  what: string,
): Promise<Record<string, unknown>> {
  const response = await send(fetch, url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form),
  });
  const body: unknown = await response.json().catch(() => ({}));
  const fields = isFields(body) ? body : {};
  if (response.ok) return fields;
  if (response.status >= 500)
    throw new Unreachable(`The sign-in service failed (HTTP ${response.status})`);
  const code = text(fields.error);
  const word = code !== undefined && /^[a-z_]{1,64}$/.test(code) ? code : "unknown";
  if (word === "invalid_grant") throw new SignInRequired(`The sign-in service refused ${what}`);
  throw new Refused(`The sign-in service refused ${what} (${word})`, word);
}

export function tokensOf(body: Record<string, unknown>, now: number, previous?: string): Tokens {
  const accessToken = text(body.access_token);
  if (accessToken === undefined)
    throw new Refused("The sign-in service's answer has no access token", "invalid_response");
  const expiresIn =
    typeof body.expires_in === "number" && body.expires_in > 0
      ? body.expires_in
      : DEFAULT_EXPIRES_IN_S;
  const refreshToken = text(body.refresh_token) ?? previous;
  const idToken = text(body.id_token);
  return {
    accessToken,
    expiresAt: now + expiresIn * 1000,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(idToken !== undefined ? { idToken } : {}),
  };
}

export async function exchangeCode(
  fetch: Fetch,
  endpoints: Endpoints,
  client: OidcClient,
  attempt: Attempt,
  code: string,
  now: () => number = Date.now,
): Promise<Tokens> {
  const body = await postForm(
    fetch,
    endpoints.token,
    {
      grant_type: "authorization_code",
      client_id: client.clientId,
      code,
      redirect_uri: attempt.redirectUri,
      code_verifier: attempt.verifier,
    },
    "the sign-in",
  );
  return tokensOf(body, now());
}

export async function refreshTokens(
  fetch: Fetch,
  endpoints: Endpoints,
  client: OidcClient,
  refreshToken: string,
  now: () => number = Date.now,
): Promise<Tokens> {
  const body = await postForm(
    fetch,
    endpoints.token,
    { grant_type: "refresh_token", client_id: client.clientId, refresh_token: refreshToken },
    "a renewal",
  );
  return tokensOf(body, now(), refreshToken);
}

export async function revokeToken(
  fetch: Fetch,
  endpoints: Endpoints,
  client: OidcClient,
  refreshToken: string,
): Promise<void> {
  if (endpoints.revocation === undefined) return;
  await postForm(
    fetch,
    endpoints.revocation,
    { client_id: client.clientId, token: refreshToken, token_type_hint: "refresh_token" },
    "the sign-out",
  );
}

export const jwtClaims = (jwt: string): Record<string, unknown> | undefined => {
  const payload = jwt.split(".")[1];
  if (payload === undefined) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return isFields(claims) ? claims : undefined;
  } catch {
    return undefined;
  }
};

const audienceHas = (aud: unknown, clientId: string) =>
  aud === clientId || (Array.isArray(aud) && aud.includes(clientId));

export function identityOf(
  idToken: string,
  client: OidcClient,
  options: { nonce?: string; now?: number } = {},
): Identity {
  const claims = jwtClaims(idToken);
  if (claims === undefined) throw new Refused("The ID token cannot be read", "invalid_id_token");
  if (withSlash(text(claims.iss) ?? "") !== withSlash(client.issuer))
    throw new Refused("The ID token is from another issuer", "invalid_id_token");
  if (!audienceHas(claims.aud, client.clientId))
    throw new Refused("The ID token is for another application", "invalid_id_token");
  const now = options.now ?? Date.now();
  if (typeof claims.exp !== "number" || claims.exp * 1000 + 60_000 < now)
    throw new Refused("The ID token has expired", "invalid_id_token");
  if (
    options.nonce !== undefined &&
    !sameSecret(typeof claims.nonce === "string" ? claims.nonce : "", options.nonce)
  )
    throw new Refused("The ID token was not for this sign-in", "invalid_id_token");
  const sub = text(claims.sub);
  if (sub === undefined) throw new Refused("The ID token names nobody", "invalid_id_token");
  const email = text(claims.email) ?? "";
  return {
    sub,
    name: text(claims.name) ?? text(claims.preferred_username) ?? email,
    email,
  };
}

export const subjectOf = (tokens: Tokens): string | undefined => {
  for (const jwt of [tokens.idToken, tokens.accessToken]) {
    if (jwt === undefined) continue;
    const sub = text(jwtClaims(jwt)?.sub);
    if (sub !== undefined) return sub;
  }
  return undefined;
};
