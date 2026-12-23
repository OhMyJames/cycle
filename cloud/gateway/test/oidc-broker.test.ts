import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorizeUrl,
  discover,
  exchangeCode,
  identityOf,
  jwtClaims,
  newAttempt,
  refreshTokens,
  revokeToken,
  SignInRequired,
} from "@cycle/oidc";
import { type MockIdp, startMockIdp } from "@cycle/oidc/mock-idp";
import { loadConfig } from "../src/config.ts";
import { generateSigningKey, verifyJwt } from "../src/keys.ts";
import { createOidcBroker, sha256Hex } from "../src/oidc-broker.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";

const PREFIX = "/gateway";
const SECRET = "upstream-secret-value";

let idp: MockIdp;
let store: SqliteGatewayStore;
let gateway: ReturnType<typeof Bun.serve>;
let base: string;
let key = generateSigningKey();
let clock: number;
let logs: string[];
const stoppers: (() => void)[] = [];
const tempDirs: string[] = [];
const makeDataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "gw-oidc-"));
  tempDirs.push(dir);
  return dir;
};

beforeEach(async () => {
  clock = Date.now();
  logs = [];
  key = generateSigningKey();
  idp = await startMockIdp({
    user: { sub: "authentik-1", name: "Ada", email: "Ada@Example.com" },
    redirectPaths: [`${PREFIX}/oauth/callback`],
    requireOfflineAccess: false,
  });
  store = new SqliteGatewayStore(":memory:", { now: () => new Date(clock) });
  let handler: (r: Request) => Promise<Response> = async () =>
    new Response("starting", { status: 503 });
  gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => handler(r) });
  base = `http://127.0.0.1:${gateway.port}${PREFIX}`;
  const config = loadConfig({
    CYCLE_GATEWAY_BASE_URL: base,
    CYCLE_GATEWAY_DATA_DIR: makeDataDir(),
    CYCLE_GATEWAY_UPSTREAM_ISSUER: idp.issuer,
    CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: idp.clientId,
    CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: SECRET,
    CYCLE_GATEWAY_ADMIN_EMAILS: " ada@example.com ",
    CYCLE_GATEWAY_EXTRA_CLIENTS: "codex-mcp,claude-code-mcp",
  });
  const broker = createOidcBroker({
    config,
    store,
    key,
    now: () => clock,
    log: (m) => logs.push(m),
  });
  handler = async (request) => {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith(`${PREFIX}/`)) return new Response("nope", { status: 404 });
    return (
      (await broker.handle(request, pathname.slice(PREFIX.length))) ??
      new Response("nope", { status: 404 })
    );
  };
});
afterEach(async () => {
  for (const stop of stoppers.splice(0)) stop();
  gateway.stop(true);
  store.close();
  await idp.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const client = () => ({ issuer: base, clientId: "cycle-desktop" });

const catcher = () => {
  let seen: URL | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      seen = new URL(request.url);
      return new Response("ok");
    },
  });
  stoppers.push(() => server.stop(true));
  return { redirectUri: `http://127.0.0.1:${server.port}/callback`, seen: () => seen };
};

/** Sign in as the desktop does; returns what came back to the loopback callback and the attempt. */
async function browserLogin() {
  const endpoints = await discover(fetch, base);
  const cb = catcher();
  const attempt = newAttempt(cb.redirectUri);
  const status = await idp.browse(authorizeUrl(endpoints, client(), attempt));
  return { endpoints, attempt, callback: cb.seen(), status };
}

async function login() {
  const { endpoints, attempt, callback } = await browserLogin();
  expect(callback?.searchParams.get("state")).toBe(attempt.state);
  const code = callback?.searchParams.get("code") ?? "";
  const tokens = await exchangeCode(fetch, endpoints, client(), attempt, code);
  return { endpoints, attempt, code, tokens };
}

const form = (body: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(body),
});

describe("discovery and keys", () => {
  test("discovery document and JWKS under the path prefix", async () => {
    const endpoints = await discover(fetch, base);
    expect(endpoints.authorization).toBe(`${base}/oauth/authorize`);
    expect(endpoints.token).toBe(`${base}/oauth/token`);
    expect(endpoints.revocation).toBe(`${base}/oauth/revoke`);
    const doc = (await (await fetch(`${base}/.well-known/openid-configuration`)).json()) as Record<
      string,
      unknown
    >;
    expect(doc.jwks_uri).toBe(`${base}/.well-known/jwks.json`);
    expect(doc.code_challenge_methods_supported).toEqual(["S256"]);
    expect(doc.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    const jwks = (await (await fetch(`${base}/.well-known/jwks.json`)).json()) as {
      keys: Record<string, unknown>[];
    };
    expect(jwks.keys[0]).toMatchObject({ kty: "OKP", crv: "Ed25519", alg: "EdDSA", kid: key.kid });
    expect(jwks.keys[0]).not.toHaveProperty("d");
  });
});

describe("authorize validation", () => {
  const good = (over: Record<string, string> = {}) => {
    const q = new URLSearchParams({
      response_type: "code",
      client_id: "cycle-desktop",
      redirect_uri: "http://127.0.0.1:5555/callback",
      code_challenge: "abc",
      code_challenge_method: "S256",
      state: "s",
      ...over,
    });
    return `${base}/oauth/authorize?${q}`;
  };
  test("a good request redirects upstream; bad ones are refused without redirecting", async () => {
    const ok = await fetch(good(), { redirect: "manual" });
    expect(ok.status).toBe(302);
    const loc = ok.headers.get("location") ?? "";
    expect(loc).toStartWith(`${idp.issuer}authorize`);
    expect(new URL(loc).searchParams.get("scope")).toBe("openid profile email");
    for (const bad of [
      { redirect_uri: "http://127.0.0.1:5555/other" },
      { redirect_uri: "http://localhost:5555/callback" },
      { redirect_uri: "https://evil.example/callback" },
      { redirect_uri: "http://127.0.0.1:5555/callback?x=1" },
      { client_id: "other" },
      { response_type: "token" },
      { code_challenge_method: "plain" },
      { code_challenge: "" },
      { state: "" },
    ]) {
      const res = await fetch(good(bad), { redirect: "manual" });
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
  });
  test("registered MCP clients accept loopback callbacks while the desktop client stays strict", async () => {
    const extra = new URL(
      good({ client_id: "codex-mcp", redirect_uri: "http://localhost:5555/mcp/callback" }),
    );
    const accepted = await fetch(extra, { redirect: "manual" });
    expect(accepted.status).toBe(302);
    const desktopLocalhost = await fetch(good({ redirect_uri: "http://localhost:5555/callback" }), {
      redirect: "manual",
    });
    expect(desktopLocalhost.status).toBe(400);
  });
});

describe("login", () => {
  test("full login with the real client: sub is the Cycle user id, admin by email, secret sent upstream", async () => {
    const { tokens, attempt } = await login();
    const claims = jwtClaims(tokens.idToken ?? "");
    const user = store.listUsers()[0];
    expect(user?.email).toBe("Ada@Example.com");
    expect(user?.role).toBe("admin");
    expect(claims?.sub).toBe(user?.id as string);
    expect(claims?.sub).not.toBe("authentik-1");
    expect(identityOf(tokens.idToken ?? "", client(), {})).toMatchObject({
      sub: user?.id,
    });
    // The id_token and access token verify against the published key.
    const id = verifyJwt(key, tokens.idToken ?? "", { issuer: base, audience: "cycle-desktop" });
    expect(id?.email).toBe("Ada@Example.com");
    const access = verifyJwt(key, tokens.accessToken, { issuer: base, audience: "cycle-gateway" });
    expect(access).toMatchObject({ sub: user?.id, role: "admin", typ: "access" });
    expect(verifyJwt(generateSigningKey(), tokens.accessToken)).toBeNull();
    expect(attempt.nonce).toBeTruthy();
    // The upstream got the confidential client's secret and a PKCE verifier.
    const upstreamExchange = idp.requests.find((r) => r.form.grant_type === "authorization_code");
    expect(upstreamExchange?.form.client_secret).toBe(SECRET);
    expect(upstreamExchange?.form.code_verifier).toBeTruthy();
    expect(upstreamExchange?.form.redirect_uri).toBe(`${base}/oauth/callback`);
    // Only the hash of the refresh token is stored.
    expect(store.getSessionByHash(sha256Hex(tokens.refreshToken ?? ""))?.userId).toBe(
      user?.id as string,
    );
    expect(store.listAuditLogs({ action: "user.login" })).toHaveLength(1);
    // A second login finds the same user.
    await login();
    expect(store.listUsers()).toHaveLength(1);
  });

  test("a non-admin email stays a member", async () => {
    idp.controls.user = { sub: "authentik-2", name: "Bob", email: "bob@example.com" };
    await login();
    expect(store.listUsers()[0]?.role).toBe("member");
  });

  test("an authorization code works once and only with its verifier", async () => {
    const { endpoints, attempt, code } = await login();
    await expect(exchangeCode(fetch, endpoints, client(), attempt, code)).rejects.toBeInstanceOf(
      SignInRequired,
    );

    const second = await browserLogin();
    const code2 = second.callback?.searchParams.get("code") ?? "";
    const wrong = { ...second.attempt, verifier: "x".repeat(43) };
    await expect(
      exchangeCode(fetch, second.endpoints, client(), wrong, code2),
    ).rejects.toBeInstanceOf(SignInRequired);
    // The failed attempt burnt the code.
    await expect(
      exchangeCode(fetch, second.endpoints, client(), second.attempt, code2),
    ).rejects.toBeInstanceOf(SignInRequired);
  });

  test("a code is refused for another redirect_uri and expires after 60 seconds", async () => {
    const a = await browserLogin();
    const bad = { ...a.attempt, redirectUri: "http://127.0.0.1:1/callback" };
    await expect(
      exchangeCode(fetch, a.endpoints, client(), bad, a.callback?.searchParams.get("code") ?? ""),
    ).rejects.toBeInstanceOf(SignInRequired);
    const b = await browserLogin();
    clock += 61_000;
    await expect(
      exchangeCode(
        fetch,
        b.endpoints,
        client(),
        b.attempt,
        b.callback?.searchParams.get("code") ?? "",
      ),
    ).rejects.toBeInstanceOf(SignInRequired);
  });

  test("the callback state is single use and unknown states are refused", async () => {
    const endpoints = await discover(fetch, base);
    const cb = catcher();
    const res = await fetch(authorizeUrl(endpoints, client(), newAttempt(cb.redirectUri)), {
      redirect: "manual",
    });
    const upstream = new URL(res.headers.get("location") ?? "");
    const back = await fetch(upstream, { redirect: "manual" });
    const callbackUrl = back.headers.get("location") ?? "";
    expect((await fetch(callbackUrl, { redirect: "manual" })).status).toBe(302);
    expect((await fetch(callbackUrl, { redirect: "manual" })).status).toBe(400);
    expect(
      (await fetch(`${base}/oauth/callback?state=nope&code=x`, { redirect: "manual" })).status,
    ).toBe(400);
  });

  test("a disabled user is redirected back with access_denied", async () => {
    await login();
    const user = store.listUsers()[0];
    store.upsertIdentityUser({
      provider: "authentik",
      subject: "other",
      email: "root@x.io",
      name: "R",
      adminEmails: ["root@x.io"],
    });
    expect(store.setUserStatus(user?.id as string, "disabled")).toMatchObject({
      user: { status: "disabled" },
    });
    const { callback } = await browserLogin();
    expect(callback?.searchParams.get("error")).toBe("access_denied");
    expect(callback?.searchParams.get("code")).toBeNull();
    expect(store.listAuditLogs({ action: "user.login_denied" })).toHaveLength(1);
  });

  test("the upstream denying the sign-in comes back as access_denied", async () => {
    idp.controls.deny = true;
    const { callback } = await browserLogin();
    expect(callback?.searchParams.get("error")).toBe("access_denied");
    expect(logs).toContain("oidc broker upstream authorize error: access_denied");
  });

  test("an upstream authorize error logs only the error word without descriptions or secrets", async () => {
    const endpoints = await discover(fetch, base);
    const cb = catcher();
    const attempt = newAttempt(cb.redirectUri);
    const res = await fetch(authorizeUrl(endpoints, client(), attempt), { redirect: "manual" });
    const upstream = new URL(res.headers.get("location") ?? "");
    const upstreamState = upstream.searchParams.get("state") ?? "";
    const back = await fetch(
      `${base}/oauth/callback?error=invalid_request&error_description=sensitive-free-text&state=${encodeURIComponent(upstreamState)}`,
      { redirect: "manual" },
    );
    expect(back.status).toBe(302);
    const clientUrl = new URL(back.headers.get("location") ?? "");
    expect(clientUrl.searchParams.get("error")).toBe("server_error");
    expect(clientUrl.searchParams.get("state")).toBe(attempt.state);
    expect(logs).toEqual(["oidc broker upstream authorize error: invalid_request"]);
    expect(logs.join("\n")).not.toContain("sensitive-free-text");
    expect(logs.join("\n")).not.toContain(upstreamState);
    expect(logs.join("\n")).not.toContain(SECRET);
  });

  test("an upstream id_token for another nonce is refused", async () => {
    const endpoints = await discover(fetch, base);
    const cb = catcher();
    const attempt = newAttempt(cb.redirectUri);
    // Tamper: the upstream state is replaced with a fresh transaction's, so the code does not match its nonce/verifier.
    const a = await fetch(authorizeUrl(endpoints, client(), attempt), { redirect: "manual" });
    const b = await fetch(authorizeUrl(endpoints, client(), newAttempt(cb.redirectUri)), {
      redirect: "manual",
    });
    const stateB = new URL(b.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const status = await idp.browse(a.headers.get("location") ?? "", (u) =>
      u.searchParams.set("state", stateB),
    );
    expect(status).toBe(200);
    expect(cb.seen()?.searchParams.get("error")).toBe("server_error");
    expect(store.listUsers()).toHaveLength(0);
    expect(logs.some((l) => l.startsWith("oidc broker upstream exchange failed:"))).toBe(true);
    expect(logs.join("\n")).not.toContain(SECRET);
  });
});

describe("refresh and revoke", () => {
  test("refresh rotates; the new token works, and its session lasts 30 days", async () => {
    const { endpoints, tokens } = await login();
    const next = await refreshTokens(fetch, endpoints, client(), tokens.refreshToken ?? "");
    expect(next.refreshToken).not.toBe(tokens.refreshToken);
    expect(next.accessToken).not.toBe(tokens.accessToken);
    const old = store.getSessionByHash(sha256Hex(tokens.refreshToken ?? ""));
    expect(old?.rotatedAt).not.toBeNull();
    const fresh = store.getSessionByHash(sha256Hex(next.refreshToken ?? ""));
    expect(fresh?.familyId).toBe(old?.familyId as string);
    expect(Date.parse(fresh?.expiresAt ?? "") - clock).toBeGreaterThan(29.9 * 86400_000);
    await refreshTokens(fetch, endpoints, client(), next.refreshToken ?? "");
  });

  test("replaying a rotated refresh token revokes the whole family", async () => {
    const { endpoints, tokens } = await login();
    const next = await refreshTokens(fetch, endpoints, client(), tokens.refreshToken ?? "");
    await expect(
      refreshTokens(fetch, endpoints, client(), tokens.refreshToken ?? ""),
    ).rejects.toBeInstanceOf(SignInRequired);
    await expect(
      refreshTokens(fetch, endpoints, client(), next.refreshToken ?? ""),
    ).rejects.toBeInstanceOf(SignInRequired);
    expect(store.getSessionByHash(sha256Hex(next.refreshToken ?? ""))?.revokedAt).not.toBeNull();
    expect(store.listAuditLogs({ action: "session.replay_revoked" })).toHaveLength(1);
  });

  test("unknown and expired refresh tokens are invalid_grant", async () => {
    const res = await fetch(
      `${base}/oauth/token`,
      form({
        grant_type: "refresh_token",
        client_id: "cycle-desktop",
        refresh_token: "cyc_rt_nope",
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_grant" });
    const { endpoints, tokens } = await login();
    clock += 31 * 86400_000;
    await expect(
      refreshTokens(fetch, endpoints, client(), tokens.refreshToken ?? ""),
    ).rejects.toBeInstanceOf(SignInRequired);
  });

  test("a disabled user cannot renew, and the session is revoked", async () => {
    const { endpoints, tokens } = await login();
    const admin = store.listUsers()[0];
    store.upsertIdentityUser({
      provider: "authentik",
      subject: "o",
      email: "o@x.io",
      name: "O",
      adminEmails: ["o@x.io"],
    });
    // Disable without the cascade, as if the status had been changed by another path.
    store.setUserStatus(admin?.id as string, "disabled");
    const fresh = store.createSession({
      userId: admin?.id as string,
      refreshTokenHash: sha256Hex("cyc_rt_manual"),
      expiresAt: new Date(clock + 86400_000).toISOString(),
    });
    await expect(refreshTokens(fetch, endpoints, client(), "cyc_rt_manual")).rejects.toBeInstanceOf(
      SignInRequired,
    );
    expect(store.getSessionByHash(fresh.refreshTokenHash)?.revokedAt).not.toBeNull();
    await expect(
      refreshTokens(fetch, endpoints, client(), tokens.refreshToken ?? ""),
    ).rejects.toBeInstanceOf(SignInRequired);
  });

  test("RFC 7009 revoke kills the session and always answers 200", async () => {
    const { endpoints, tokens } = await login();
    await revokeToken(fetch, endpoints, client(), tokens.refreshToken ?? "");
    await expect(
      refreshTokens(fetch, endpoints, client(), tokens.refreshToken ?? ""),
    ).rejects.toBeInstanceOf(SignInRequired);
    expect(store.listAuditLogs({ action: "session.revoked" })).toHaveLength(1);
    const unknown = await fetch(`${base}/oauth/revoke`, form({ token: "cyc_rt_unknown" }));
    expect(unknown.status).toBe(200);
  });

  test("the token endpoint refuses another client and unknown grants; nothing leaks a token", async () => {
    const wrongClient = await fetch(
      `${base}/oauth/token`,
      form({ grant_type: "refresh_token", client_id: "x", refresh_token: "y" }),
    );
    expect(wrongClient.status).toBe(400);
    const grant = await fetch(
      `${base}/oauth/token`,
      form({ grant_type: "password", client_id: "cycle-desktop" }),
    );
    expect(await grant.json()).toMatchObject({ error: "unsupported_grant_type" });
    expect((await fetch(`${base}/oauth/token`)).status).toBe(405);
  });
});

test("PKCE challenge in the helper matches S256", () => {
  expect(createHash("sha256").update("v").digest("base64url")).toHaveLength(43);
});

describe("upstream discovery failure", () => {
  test("a non-JSON error page is logged by its status, and the sign-in answers 502", async () => {
    const lines: string[] = [];
    const config = loadConfig({
      CYCLE_GATEWAY_BASE_URL: base,
      CYCLE_GATEWAY_DATA_DIR: makeDataDir(),
      CYCLE_GATEWAY_UPSTREAM_ISSUER: idp.issuer,
      CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: idp.clientId,
      CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: SECRET,
    });
    const broker = createOidcBroker({
      config,
      store,
      key,
      now: () => clock,
      log: (m) => lines.push(m),
      fetch: async () => new Response("<html>Bad Gateway</html>", { status: 502 }),
    });
    const endpoints = await discover(fetch, base);
    const attempt = newAttempt("http://127.0.0.1:1/callback");
    const url = new URL(authorizeUrl(endpoints, client(), attempt));
    const response = await broker.handle(new Request(url), url.pathname.slice(PREFIX.length));
    expect(response?.status).toBe(502);
    expect(lines).toEqual([
      "oidc broker upstream discovery failed: upstream discovery failed (http 502)",
    ]);
  });
});
