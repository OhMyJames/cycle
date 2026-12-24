import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MockIdp, startMockIdp } from "@cycle/oidc/mock-idp";
import { createAuthenticator } from "../src/auth.ts";
import { type GatewayConfig, loadConfig } from "../src/config.ts";
import { generateSigningKey, signJwt } from "../src/keys.ts";
import { loadMcpConfig, matchesMcpRedirect } from "../src/mcp-config.ts";
import { createOidcBroker } from "../src/oidc-broker.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";
import { createTokensApi } from "../src/tokens.ts";

let store: SqliteGatewayStore;
let idp: MockIdp;
let server: ReturnType<typeof Bun.serve>;
let config: GatewayConfig;
let dir: string;
let base: string;
let clock: number;
let key = generateSigningKey();
let broker: ReturnType<typeof createOidcBroker>;
let consentResponse: Response;
let visible = ["Alpha", "Beta"];
let projectFailure = false;
let projectAdvance = 0;
let projectRequests = 0;
const must = <T>(value: T | undefined | null): T => {
  if (value === undefined || value === null) throw Error("missing fixture");
  return value;
};
const verifier = "A".repeat(43);
const redirectUri = "http://127.0.0.1:54321/callback";
const form = (data: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(data),
});
const recreate = () => {
  broker = createOidcBroker({
    config,
    store,
    key,
    now: () => clock,
    fetch: async (url, init) => {
      if (url === `${base}/cycle/mcp-projects`) {
        projectRequests++;
        expect(init?.redirect).toBe("error");
        expect(init?.cache).toBe("no-store");
        expect(new Headers(init?.headers).has("cookie")).toBe(false);
        const me = await fetch(`${base}/v1/me`, { headers: new Headers(init?.headers) });
        expect(me.status).toBe(200);
        expect(await me.json()).toMatchObject({ authKind: "mcp_projects", status: "active" });
        if (projectFailure) return new Response("error", { status: 503 });
        clock += projectAdvance;
        projectAdvance = 0;
        return Response.json({ projects: visible });
      }
      return fetch(url, init);
    },
  });
};
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "gw-mcp-"));
  clock = Date.now();
  visible = ["Alpha", "Beta"];
  projectFailure = false;
  projectAdvance = 0;
  projectRequests = 0;
  key = generateSigningKey();
  idp = await startMockIdp({
    user: { sub: "authentik-member", name: "Ada", email: "ada@example.com" },
    redirectPaths: ["/gateway/oauth/callback"],
    requireOfflineAccess: false,
  });
  store = new SqliteGatewayStore(join(dir, "gateway.sqlite"), { now: () => new Date(clock) });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname.slice("/gateway".length);
      const result = await broker.handle(req, path);
      if (result) {
        if (path === "/oauth/callback") consentResponse = result.clone();
        return result;
      }
      const auth = createAuthenticator({
        config,
        store,
        key,
        baseUrl: base,
        now: () => clock,
      } as Parameters<typeof createAuthenticator>[0]);
      return (
        (await createTokensApi({ store, auth }).handle(req, path)) ??
        new Response("no", { status: 404 })
      );
    },
  });
  base = `http://127.0.0.1:${server.port}/gateway`;
  config = loadConfig({
    CYCLE_GATEWAY_BASE_URL: base,
    CYCLE_GATEWAY_DATA_DIR: dir,
    CYCLE_GATEWAY_UPSTREAM_ISSUER: idp.issuer,
    CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: idp.clientId,
    CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "test",
    CYCLE_GATEWAY_MCP_ENABLED: "1",
    CYCLE_GATEWAY_MCP_CLIENTS_JSON: JSON.stringify([
      {
        clientId: "codex",
        name: '<client & "safe">',
        redirectUris: ["http://127.0.0.1:1/callback", "https://client.example/cb"],
      },
      { clientId: "claude", name: "Claude", redirectUris: ["http://127.0.0.1:1/callback"] },
    ]),
  });
  recreate();
});
afterEach(async () => {
  server.stop(true);
  store.close();
  await idp.close();
  rmSync(dir, { recursive: true, force: true });
});
const authorizationUrl = (over: Record<string, string> = {}) =>
  base +
  "/oauth/authorize?" +
  new URLSearchParams({
    client_id: "codex",
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    state: "safe-state",
    scope: "cycle:read cycle:write",
    resource: must(config.mcp).resource,
    ...over,
  });
async function prepare() {
  expect(await idp.browse(authorizationUrl())).toBe(200);
  const html = await consentResponse.text();
  expect(html).toContain("&lt;client &amp; &quot;safe&quot;&gt;");
  expect(html).not.toContain('<client & "safe">');
  const cookie = must(must(consentResponse.headers.get("set-cookie")).split(";")[0]);
  const request = must(/name="request" value="([^"]+)"/.exec(html)?.[1]);
  const csrf = must(/name="csrf" value="([^"]+)"/.exec(html)?.[1]);
  return { cookie, request, csrf };
}
async function confirm(p: Awaited<ReturnType<typeof prepare>>, over: Record<string, string> = {}) {
  const f = new URLSearchParams({ request: p.request, csrf: p.csrf, decision: "allow", ...over });
  f.append("scope", "cycle:read");
  f.append("scope", "cycle:write");
  f.append("project", "Alpha");
  return fetch(`${base}/oauth/mcp/consent`, {
    method: "POST",
    redirect: "manual",
    headers: {
      cookie: p.cookie,
      origin: new URL(base).origin,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: f,
  });
}
async function exchange(res: Response, over: Record<string, string> = {}) {
  expect(res.status).toBe(302);
  const u = new URL(must(res.headers.get("location")));
  expect(u.searchParams.get("state")).toBe("safe-state");
  const code = must(u.searchParams.get("code"));
  const input = {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    client_id: "codex",
    resource: must(config.mcp).resource,
    ...over,
  };
  return { code, input, response: await fetch(`${base}/oauth/token`, form(input)) };
}
async function login() {
  const p = await prepare();
  const { code, input, response: r } = await exchange(await confirm(p));
  expect(r.status).toBe(200);
  return {
    p,
    code,
    input,
    tokens: (await r.json()) as { access_token: string; refresh_token: string; scope: string },
  };
}
const check = (token: string, resource = must(config.mcp).resource) =>
  fetch(`${base}/v1/mcp/authorization`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ resource }),
  });
const refresh = (token: string, over: Record<string, string> = {}) =>
  fetch(
    `${base}/oauth/token`,
    form({
      grant_type: "refresh_token",
      refresh_token: token,
      client_id: "codex",
      resource: must(config.mcp).resource,
      ...over,
    }),
  );
test("real SQLite reopen, stable grant, consented projects, bound rotation and replay", async () => {
  const { tokens, p, input } = await login();
  const first = await check(tokens.access_token);
  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toBe("no-store");
  const identity = await first.json();
  expect(identity).toMatchObject({
    active: true,
    aud: must(config.mcp).resource,
    scope: "cycle:read cycle:write",
    client_id: "codex",
    projects: ["Alpha"],
    user: { role: "member", status: "active" },
  });
  expect(identity).not.toHaveProperty("project_access");
  expect((await fetch(`${base}/oauth/token`, form(input))).status).toBe(400);
  expect((await confirm(p)).status).toBe(403);
  expect((await refresh(tokens.refresh_token, { client_id: "claude" })).status).toBe(400);
  expect((await refresh(tokens.refresh_token, { resource: `${base}/wrong` })).status).toBe(400);
  expect((await check(tokens.access_token, `${base}/wrong`)).status).toBe(401);
  expect(
    (await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${tokens.access_token}` } }))
      .status,
  ).toBe(401);
  store.close();
  store = new SqliteGatewayStore(join(dir, "gateway.sqlite"), { now: () => new Date(clock) });
  recreate();
  expect((await check(tokens.access_token)).status).toBe(200);
  visible = ["Beta"];
  expect(await (await check(tokens.access_token)).json()).toMatchObject({
    projects: [],
    grant_id: identity.grant_id,
  });
  const rotated = await refresh(tokens.refresh_token);
  expect(rotated.status).toBe(200);
  const next = await rotated.json();
  expect(await (await check(next.access_token)).json()).toMatchObject({
    grant_id: identity.grant_id,
  });
  expect((await refresh(tokens.refresh_token)).status).toBe(400);
  expect((await check(next.access_token)).status).toBe(401);
  expect((await refresh(next.refresh_token)).status).toBe(400);
});
test("app listing and owner CSRF revoke take effect on next check and refresh", async () => {
  const { tokens, p } = await login();
  const list = await fetch(`${base}/web/mcp/grants`, { headers: { cookie: p.cookie } });
  expect(list.status).toBe(200);
  const body = await list.json();
  const id = body.grants[0].id;
  expect(
    (
      await fetch(`${base}/web/mcp/grants/${id}`, {
        method: "DELETE",
        headers: { cookie: p.cookie },
      })
    ).status,
  ).toBe(403);
  const revoked = await fetch(`${base}/web/mcp/grants/${id}`, {
    method: "DELETE",
    headers: { cookie: p.cookie, origin: new URL(base).origin, "x-csrf-token": p.csrf },
  });
  expect(revoked.status).toBe(200);
  expect((await check(tokens.access_token)).status).toBe(401);
  expect((await refresh(tokens.refresh_token)).status).toBe(400);
});
test("member HTML app management has safe content and explicit CSRF-bound owner revocation", async () => {
  const { tokens, p } = await login();
  const page = await fetch(`${base}/web/mcp/apps`, { headers: { cookie: p.cookie } });
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("no-store");
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  const html = await page.text();
  expect(html).toContain("&lt;client &amp; &quot;safe&quot;&gt;");
  expect(html).toContain("cycle:read cycle:write");
  expect(html).toContain("Alpha");
  const id = must(/name="id" value="([^"]+)"/.exec(html)?.[1]);
  const revoke = (csrf: string) =>
    fetch(`${base}/web/mcp/apps/revoke`, {
      ...form({ csrf, id }),
      redirect: "manual",
      headers: {
        cookie: p.cookie,
        origin: new URL(base).origin,
        "content-type": "application/x-www-form-urlencoded",
      },
    });
  expect((await revoke("wrong")).status).toBe(403);
  expect((await revoke(p.csrf)).status).toBe(303);
  expect((await check(tokens.access_token)).status).toBe(401);
});
test("initial consent snapshot, expiry, deny and duplicate OAuth fields fail closed", async () => {
  const p = await prepare();
  visible.push("Gamma");
  expect((await confirm(p, { project: "Gamma" })).status).toBe(400);
  const expired = await prepare();
  clock += 301000;
  expect((await confirm(expired)).status).toBe(403);
  const denied = await prepare();
  const res = await confirm(denied, { decision: "deny" });
  expect(res.status).toBe(302);
  expect(new URL(must(res.headers.get("location"))).searchParams.get("error")).toBe(
    "access_denied",
  );
  expect(
    (await fetch(`${authorizationUrl()}&client_id=claude`, { redirect: "manual" })).status,
  ).toBe(400);
  const response = await fetch(`${base}/oauth/token`, {
    ...form({
      grant_type: "refresh_token",
      client_id: "codex",
      resource: must(config.mcp).resource,
    }),
    body: new URLSearchParams("client_id=codex&client_id=claude&grant_type=refresh_token"),
  });
  expect(response.status).toBe(400);
});
test("disabled account, expired access, RFC7009 refresh and access revocation reject next check", async () => {
  let session = await login();
  const user = must(store.listUsers({})[0]);
  store.setUserStatus(user.id, "disabled");
  expect((await check(session.tokens.access_token)).status).toBe(401);
  expect((await refresh(session.tokens.refresh_token)).status).toBe(400);
  store.setUserStatus(user.id, "active");
  session = await login();
  clock += 3601000;
  expect((await check(session.tokens.access_token)).status).toBe(401);
  const renewed = await refresh(session.tokens.refresh_token);
  expect(renewed.status).toBe(200);
  const tokens = await renewed.json();
  expect(
    (await fetch(`${base}/oauth/revoke`, form({ token: tokens.access_token, client_id: "claude" })))
      .status,
  ).toBe(200);
  expect((await check(tokens.access_token)).status).toBe(200);
  await fetch(`${base}/oauth/revoke`, form({ token: tokens.access_token, client_id: "codex" }));
  expect((await check(tokens.access_token)).status).toBe(401);
  session = await login();
  await fetch(
    `${base}/oauth/revoke`,
    form({ token: session.tokens.refresh_token, client_id: "codex" }),
  );
  expect((await check(session.tokens.access_token)).status).toBe(401);
});
test("expiry is rechecked after project fetch for access and consent", async () => {
  const { tokens } = await login();
  projectAdvance = 3601000;
  expect((await check(tokens.access_token)).status).toBe(401);
  const p = await prepare();
  projectAdvance = 301000;
  expect((await confirm(p)).status).toBe(400);
});
test("project service failure refuses prepare, confirm and online validation", async () => {
  const { tokens } = await login();
  projectFailure = true;
  expect((await check(tokens.access_token)).status).toBe(503);
  expect(await idp.browse(authorizationUrl())).toBe(503);
  projectFailure = false;
  const p = await prepare();
  projectFailure = true;
  expect((await confirm(p)).status).toBe(503);
});
test("CSRF, disabled accounts, expiry, purpose credential isolation and default off", async () => {
  const p = await prepare();
  expect((await confirm(p, { csrf: "wrong" })).status).toBe(403);
  expect((await confirm(p, { csrf: p.csrf })).status).toBe(302);
  const user = must(store.listUsers({})[0]);
  const iat = Math.floor(clock / 1000);
  const purpose = signJwt(key, {
    iss: base,
    sub: user.id,
    aud: "cycle-gateway",
    typ: "cycle_mcp_projects",
    iat,
    exp: iat + 30,
  });
  const headers = { authorization: `Bearer ${purpose}` };
  expect((await fetch(`${base}/v1/me`, { headers })).status).toBe(200);
  expect((await fetch(`${base}/v1/tokens`, { headers })).status).toBe(401);
  expect((await check(purpose)).status).toBe(401);
  clock += 31_000;
  expect((await fetch(`${base}/v1/me`, { headers })).status).toBe(401);
  config = { ...config, mcp: undefined };
  recreate();
  expect((await check(purpose, `${base}/cycle/mcp`)).status).toBe(404);
});
test("preregistered HTTPS exact callbacks, loopback variable port, invalid resource and scopes", async () => {
  const c = must(must(config.mcp).clients[0]);
  expect(matchesMcpRedirect(c, redirectUri)).toBe(true);
  for (const uri of [
    "http://localhost:123/callback",
    "http://127.0.0.1:123/other",
    "https://client.example/cb?extra=1",
    "https://evil.example/cb",
    "https://client.example/cb#x",
  ])
    expect(matchesMcpRedirect(c, uri)).toBe(false);
  for (const over of [
    { resource: "https://evil.example/mcp" },
    { scope: "cycle:admin" },
    { client_id: "unknown" },
    { redirect_uri: "https://evil.example/cb" },
    { code_challenge_method: "plain" },
  ])
    expect((await fetch(authorizationUrl(over), { redirect: "manual" })).status).toBe(400);
});
const setMemberMode = (enabled: boolean) => {
  const client = must(must(config.mcp).clients[0]);
  if (enabled) client.projectAccess = "member";
  else delete client.projectAccess;
};
async function memberCallback(scope: string, headers: HeadersInit = {}) {
  const authorize = await fetch(authorizationUrl({ scope }), { redirect: "manual" });
  expect(authorize.status).toBe(302);
  const upstreamUrl = must(authorize.headers.get("location"));
  expect(new URL(upstreamUrl).searchParams.get("scope")).toBe("openid profile email");
  const upstream = await fetch(upstreamUrl, { redirect: "manual" });
  expect(upstream.status).toBe(302);
  return fetch(must(upstream.headers.get("location")), { redirect: "manual", headers });
}
async function memberLogin(scope: string) {
  const callback = await memberCallback(scope);
  expect(callback.headers.get("set-cookie")).toBeNull();
  expect(await callback.clone().text()).toBe("");
  const { response } = await exchange(callback);
  expect(response.status).toBe(200);
  return (await response.json()) as { access_token: string; refresh_token: string; scope: string };
}

test("MCP client project access must be explicitly configured as member", () => {
  const load = (projectAccess?: unknown) =>
    loadMcpConfig(
      {
        CYCLE_GATEWAY_MCP_ENABLED: "1",
        CYCLE_GATEWAY_MCP_CLIENTS_JSON: JSON.stringify([
          {
            clientId: "mcp",
            name: "MCP",
            redirectUris: ["https://client.example/cb"],
            projectAccess,
          },
        ]),
      },
      base,
      [],
    );
  expect(load()?.clients[0]).not.toHaveProperty("projectAccess");
  expect(load("member")?.clients[0]?.projectAccess).toBe("member");
  for (const invalid of [null, false, "", "member_read", "all", {}])
    expect(() => load(invalid)).toThrow("invalid MCP client");
});

test("member callback skips consent and project lookup without adding write to read scope", async () => {
  setMemberMode(true);
  projectFailure = true;
  const tokens = await memberLogin("cycle:read");
  expect(tokens.scope).toBe("cycle:read");
  const response = await check(tokens.access_token);
  expect(response.status).toBe(200);
  const identity = await response.json();
  expect(identity).toMatchObject({
    active: true,
    scope: "cycle:read",
    project_access: "member",
    projects: [],
    user: { id: must(store.listUsers({})[0]).id, status: "active" },
  });
  expect(JSON.parse(must(store.getMcpGrant(identity.grant_id)).data)).toMatchObject({
    projectAccess: "member",
    projects: [],
    scopes: ["cycle:read"],
  });
  expect((await refresh(tokens.refresh_token, { scope: "cycle:read cycle:write" })).status).toBe(
    400,
  );
  const refreshed = await refresh(tokens.refresh_token);
  expect(refreshed.status).toBe(200);
  expect(await refreshed.json()).toMatchObject({ scope: "cycle:read" });
  expect(projectRequests).toBe(0);
});

test("member OAuth rejects unrequested write, invalid scopes, supplied projects and mismatched cookies", async () => {
  setMemberMode(true);
  for (const over of [
    { scope: "cycle:read offline_access" },
    { scope: "cycle:write" },
    { scope: "cycle:read cycle:read" },
    { project: "Alpha" },
    { projects: "Alpha" },
  ])
    expect((await fetch(authorizationUrl(over), { redirect: "manual" })).status).toBe(400);
  const rejected = await memberCallback("cycle:read", { cookie: "cycle_web_session=invalid" });
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toEqual({ error: "account_mismatch" });
  expect(store.listMcpGrants(must(store.listUsers({})[0]).id)).toEqual([]);
  const { response } = await exchange(await memberCallback("cycle:read"), {
    scope: "cycle:read cycle:write",
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "invalid_scope" });
  expect(projectRequests).toBe(0);
});

test("member OAuth includes explicitly requested write and remains revocable", async () => {
  setMemberMode(true);
  const tokens = await memberLogin("cycle:read cycle:write");
  expect(tokens.scope).toBe("cycle:read cycle:write");
  expect(await (await check(tokens.access_token)).json()).toMatchObject({
    scope: "cycle:read cycle:write",
    project_access: "member",
    projects: [],
  });
  const revoked = await fetch(
    `${base}/oauth/revoke`,
    form({ token: tokens.refresh_token, client_id: "codex" }),
  );
  expect(revoked.status).toBe(200);
  expect((await check(tokens.access_token)).status).toBe(401);
  expect((await refresh(tokens.refresh_token)).status).toBe(400);
  expect(projectRequests).toBe(0);
});

test("client opt-in never widens older grants and removing mode invalidates member grants", async () => {
  const legacy = await login();
  setMemberMode(true);
  expect(await (await check(legacy.tokens.access_token)).json()).toEqual(
    expect.objectContaining({ projects: ["Alpha"], scope: "cycle:read cycle:write" }),
  );
  const member = await memberLogin("cycle:read");
  setMemberMode(false);
  recreate();
  const count = projectRequests;
  expect((await check(member.access_token)).status).toBe(401);
  expect((await refresh(member.refresh_token)).status).toBe(400);
  expect(projectRequests).toBe(count);
  const legacyCheck = await (await check(legacy.tokens.access_token)).json();
  expect(legacyCheck).toMatchObject({ projects: ["Alpha"], scope: "cycle:read cycle:write" });
  expect(legacyCheck).not.toHaveProperty("project_access");
});
