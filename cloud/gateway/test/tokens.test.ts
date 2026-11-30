import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Authenticator, createAuthenticator } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { generateSigningKey, signJwt } from "../src/keys.ts";
import { ACCESS_TOKEN_AUDIENCE, sha256Hex } from "../src/oidc-broker.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";
import { createTokensApi } from "../src/tokens.ts";

const BASE = "https://cycle.test/gateway";
let store: SqliteGatewayStore;
let key = generateSigningKey();
let auth: Authenticator;
let api: ReturnType<typeof createTokensApi>;

beforeEach(() => {
  key = generateSigningKey();
  store = new SqliteGatewayStore(":memory:");
  auth = createAuthenticator({ store, key, baseUrl: BASE });
  api = createTokensApi({ store, auth });
});
afterEach(() => store.close());

const user = (sub: string, email = `${sub}@x.io`) =>
  store.upsertIdentityUser({
    provider: "authentik",
    subject: sub,
    email,
    name: sub,
    adminEmails: [],
  });

const access = (id: string, over: Record<string, unknown> = {}) => {
  const iat = Math.floor(Date.now() / 1000);
  return signJwt(key, {
    iss: BASE,
    sub: id,
    aud: ACCESS_TOKEN_AUDIENCE,
    typ: "access",
    iat,
    exp: iat + 3600,
    ...over,
  });
};

const call = (method: string, path: string, bearer?: string, body?: unknown) =>
  api.handle(
    new Request(`https://cycle.test/gateway${path}`, {
      method,
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? null : JSON.stringify(body),
    }),
    path,
  ) as Promise<Response>;

const mint = async (bearer: string, label: string) => {
  const res = await call("POST", "/v1/tokens", bearer, { label });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: number; token: string; label: string };
};

describe("auth", () => {
  test("rejects missing, malformed, forged, expired and wrong-typ tokens", async () => {
    const u = user("a");
    expect((await call("GET", "/v1/me"))?.status).toBe(401);
    expect((await call("GET", "/v1/me", "garbage"))?.status).toBe(401);
    expect((await call("GET", "/v1/me", "cyc_gw_nope"))?.status).toBe(401);
    const other = generateSigningKey();
    const forged = signJwt(other, {
      iss: BASE,
      sub: u.id,
      aud: ACCESS_TOKEN_AUDIENCE,
      typ: "access",
      exp: Math.floor(Date.now() / 1000) + 99,
    });
    expect((await call("GET", "/v1/me", forged)).status).toBe(401);
    expect((await call("GET", "/v1/me", access(u.id, { exp: 1 }))).status).toBe(401);
    expect((await call("GET", "/v1/me", access(u.id, { typ: "id" }))).status).toBe(401);
    expect((await call("GET", "/v1/me", access(u.id, { aud: "cycle-desktop" }))).status).toBe(401);
    expect((await call("GET", "/v1/me", access("missing-user"))).status).toBe(401);
  });

  test("returns the latest role, not the one in the JWT", async () => {
    const u = user("a");
    const res = await call("GET", "/v1/me", access(u.id, { role: "admin" }));
    expect(await res.json()).toEqual({
      id: u.id,
      email: u.email,
      name: "a",
      role: "member",
      status: "active",
      authKind: "session",
    });
  });

  test("disabled user is rejected immediately for both credential kinds", async () => {
    const admin = store.upsertIdentityUser({
      provider: "authentik",
      subject: "adm",
      email: "adm@x.io",
      name: "adm",
      adminEmails: ["adm@x.io"],
    });
    const u = user("a");
    const jwt = access(u.id);
    const { token } = await mint(jwt, "laptop");
    expect((await call("GET", "/v1/me", token)).status).toBe(200);
    store.setUserStatus(u.id, "disabled");
    expect((await call("GET", "/v1/me", jwt)).status).toBe(401);
    expect((await call("GET", "/v1/me", token)).status).toBe(401);
    expect(admin.role).toBe("admin");
  });
});

describe("tokens", () => {
  test("mint returns cyc_gw_ plaintext once, stores only the hash, and works as Bearer", async () => {
    const u = user("a");
    const { token, id } = await mint(access(u.id), "laptop");
    expect(token).toMatch(/^cyc_gw_[A-Za-z0-9_-]{43}$/);
    const stored = store.getGatewayToken(id);
    expect(stored?.tokenHash).toBe(sha256Hex(token));
    expect(JSON.stringify(stored)).not.toContain(token);

    const me = await (await call("GET", "/v1/me", token)).json();
    expect(me).toMatchObject({ id: u.id, authKind: "gateway_token" });
    expect(store.getGatewayToken(id)?.lastUsedAt).not.toBeNull();

    const list = await (await call("GET", "/v1/tokens", token)).text();
    expect(list).not.toContain(token);
    expect(list).not.toContain(sha256Hex(token));
    expect(list).not.toContain("tokenHash");
    // a gateway_token can mint too
    expect((await call("POST", "/v1/tokens", token, { label: "ci" })).status).toBe(201);
  });

  test("same label replaces the old token, other labels and users are untouched", async () => {
    const a = user("a");
    const b = user("b");
    const jwt = access(a.id);
    const first = await mint(jwt, "laptop");
    const other = await mint(jwt, "ci");
    const bTok = await mint(access(b.id), "laptop");
    const second = await mint(jwt, "laptop");

    expect((await call("GET", "/v1/me", first.token)).status).toBe(401);
    expect((await call("GET", "/v1/me", second.token)).status).toBe(200);
    expect((await call("GET", "/v1/me", other.token)).status).toBe(200);
    expect((await call("GET", "/v1/me", bTok.token)).status).toBe(200);

    const { tokens } = (await (await call("GET", "/v1/tokens", jwt)).json()) as {
      tokens: { id: number; revokedAt: string | null; label: string }[];
    };
    expect(tokens).toHaveLength(3);
    expect(tokens.find((t) => t.id === first.id)?.revokedAt).not.toBeNull();
  });

  test("validates the body", async () => {
    const jwt = access(user("a").id);
    for (const body of [
      {},
      { label: "" },
      { label: "x".repeat(101) },
      { label: "a", scopes: "r" },
    ]) {
      expect((await call("POST", "/v1/tokens", jwt, body)).status).toBe(400);
    }
    const bad = await api.handle(
      new Request("https://cycle.test/gateway/v1/tokens", {
        method: "POST",
        headers: { authorization: `Bearer ${jwt}` },
        body: "{nope",
      }),
      "/v1/tokens",
    );
    expect(bad?.status).toBe(400);
    expect((await call("POST", "/v1/tokens", undefined, { label: "a" })).status).toBe(401);
  });

  test("delete revokes own token only, 404 otherwise", async () => {
    const a = user("a");
    const b = user("b");
    const mine = await mint(access(a.id), "laptop");
    const theirs = await mint(access(b.id), "laptop");

    expect((await call("DELETE", `/v1/tokens/${theirs.id}`, access(a.id))).status).toBe(404);
    expect((await call("GET", "/v1/me", theirs.token)).status).toBe(200);
    expect((await call("DELETE", "/v1/tokens/abc", access(a.id))).status).toBe(404);
    expect((await call("DELETE", `/v1/tokens/${mine.id}`, access(a.id))).status).toBe(204);
    expect((await call("GET", "/v1/me", mine.token)).status).toBe(401);
    expect((await call("DELETE", `/v1/tokens/${mine.id}`, access(a.id))).status).toBe(404);
    expect((await call("DELETE", `/v1/tokens/${mine.id}`)).status).toBe(401);
  });

  test("audits mint and revoke without leaking secrets", async () => {
    const a = user("a");
    const t = await mint(access(a.id), "laptop");
    await call("DELETE", `/v1/tokens/${t.id}`, access(a.id));
    const logs = store.listAuditLogs({ userId: a.id });
    expect(logs.map((l) => l.action).sort()).toEqual(["token.minted", "token.revoked"]);
    expect(JSON.stringify(logs)).not.toContain(t.token);
  });

  test("rejects loop:* scopes with 403 forbidden_scope for members and admins alike", async () => {
    const member = user("m");
    const admin = store.upsertIdentityUser({
      provider: "authentik",
      subject: "adm",
      email: "adm@x.io",
      name: "adm",
      adminEmails: ["adm@x.io"],
    });
    for (const u of [member, admin]) {
      const jwt = access(u.id);
      for (const scopes of [
        ["loop:executor"],
        ["loop:admin"],
        ["models:read", "loop:anything"],
        ["LOOP:executor"],
        [" loop:executor"],
      ]) {
        const res = await call("POST", "/v1/tokens", jwt, { label: "exec", scopes });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "forbidden_scope" });
      }
      expect(store.listGatewayTokens({ userId: u.id, includeRevoked: true })).toHaveLength(0);
      expect(store.listAuditLogs({ userId: u.id, action: "token.minted" })).toHaveLength(0);
    }

    // Non-privileged scopes and empty/omitted scopes continue to work.
    const ok = await call("POST", "/v1/tokens", access(member.id), {
      label: "normal",
      scopes: ["models:read"],
    });
    expect(ok.status).toBe(201);
    expect((await ok.json()) as { scopes: string[] }).toMatchObject({ scopes: ["models:read"] });
  });

  test("rejects loop:executor tokens on /v1/me, /v1/tokens, and DELETE /v1/tokens/:id with 403", async () => {
    const admin = store.upsertIdentityUser({
      provider: "authentik",
      subject: "adm-exec",
      email: "adm-exec@x.io",
      name: "adm",
      adminEmails: ["adm-exec@x.io"],
    });
    const execToken = "cyc_gw_admin_executor_only_token";
    const { token: execRec } = store.mintGatewayTokenReplacingLabel({
      userId: admin.id,
      label: "mac-mini",
      tokenHash: sha256Hex(execToken),
      scopes: ["loop:executor"],
    });
    const normal = await mint(access(admin.id), "laptop");

    expect((await call("GET", "/v1/me", execToken)).status).toBe(403);
    expect((await call("GET", "/v1/tokens", execToken)).status).toBe(403);
    expect((await call("POST", "/v1/tokens", execToken, { label: "stolen" })).status).toBe(403);
    expect((await call("DELETE", `/v1/tokens/${normal.id}`, execToken)).status).toBe(403);
    expect(store.getGatewayToken(normal.id)?.revokedAt).toBeNull();
    expect(store.getGatewayToken(execRec.id)?.lastUsedAt).toBeNull();

    // Default authenticate() fails closed; explicit allowExecutorToken opts in for /loop/executor only.
    const req = new Request("https://cycle.test/gateway/loop/executor", {
      headers: { authorization: `Bearer ${execToken}` },
    });
    expect(auth.authenticate(req)).toBeNull();
    expect(auth.authenticateDetailed(req)).toEqual({ ok: false, reason: "forbidden_scope" });
    expect(auth.authenticateDetailed(req, { allowExecutorToken: true })).toMatchObject({
      ok: true,
      ctx: { user: admin, authKind: "gateway_token", tokenId: execRec.id },
    });
  });

  test("label replacement is scope-aware so normal tokens never revoke executor tokens of the same label", async () => {
    const admin = store.upsertIdentityUser({
      provider: "authentik",
      subject: "adm-label",
      email: "adm-label@x.io",
      name: "adm",
      adminEmails: ["adm-label@x.io"],
    });
    const { token: execRec } = store.mintGatewayTokenReplacingLabel({
      userId: admin.id,
      label: "mac-mini",
      tokenHash: sha256Hex("cyc_gw_exec_same_label"),
      scopes: ["loop:executor"],
    });

    // Minting a normal token with the same label leaves the executor token active.
    const normal1 = await mint(access(admin.id), "mac-mini");
    expect(store.getGatewayToken(execRec.id)?.revokedAt).toBeNull();
    expect(store.getGatewayToken(normal1.id)?.revokedAt).toBeNull();

    // Minting another normal token with the same label revokes only the previous normal token.
    const normal2 = await mint(access(admin.id), "mac-mini");
    expect(store.getGatewayToken(execRec.id)?.revokedAt).toBeNull();
    expect(store.getGatewayToken(normal1.id)?.revokedAt).not.toBeNull();
    expect(store.getGatewayToken(normal2.id)?.revokedAt).toBeNull();

    // Replacing the executor token revokes only the previous executor token, not the normal token.
    const { token: execRec2, revokedCount } = store.mintGatewayTokenReplacingLabel({
      userId: admin.id,
      label: "mac-mini",
      tokenHash: sha256Hex("cyc_gw_exec_same_label_2"),
      scopes: ["loop:executor"],
    });
    expect(revokedCount).toBe(1);
    expect(store.getGatewayToken(execRec.id)?.revokedAt).not.toBeNull();
    expect(store.getGatewayToken(execRec2.id)?.revokedAt).toBeNull();
    expect(store.getGatewayToken(normal2.id)?.revokedAt).toBeNull();
  });

  test("non-/v1 paths are not handled; wrong methods are 405", async () => {
    const jwt = access(user("a").id);
    expect(await api.handle(new Request("https://cycle.test/x"), "/x")).toBeNull();
    expect((await call("POST", "/v1/me", jwt)).status).toBe(405);
    expect((await call("PUT", "/v1/tokens", jwt)).status).toBe(405);
  });
});

describe("authenticateDetailed", () => {
  const req = (authorization?: string) =>
    new Request("https://cycle.test/gateway/v1/models", {
      headers: authorization === undefined ? {} : { authorization },
    });

  test("returns missing for absent or malformed Authorization header", () => {
    for (const header of [undefined, "", "Basic abc", "Bearer", "Bearer ", "Bearer a b"]) {
      expect(auth.authenticateDetailed(req(header))).toEqual({ ok: false, reason: "missing" });
      expect(auth.authenticate(req(header))).toBeNull();
    }
  });

  test("returns invalid for unknown gateway tokens and invalid/expired/wrong-typ JWTs", () => {
    const u = user("a");
    const other = generateSigningKey();
    const forged = signJwt(other, {
      iss: BASE,
      sub: u.id,
      aud: ACCESS_TOKEN_AUDIENCE,
      typ: "access",
      exp: Math.floor(Date.now() / 1000) + 99,
    });
    const invalidBearers = [
      "cyc_gw_unknown",
      "garbage",
      forged,
      access(u.id, { exp: 1 }),
      access(u.id, { typ: "id" }),
      access(u.id, { aud: "cycle-desktop" }),
      access("missing-user"),
    ];
    for (const bearer of invalidBearers) {
      expect(auth.authenticateDetailed(req(`Bearer ${bearer}`))).toEqual({
        ok: false,
        reason: "invalid",
      });
      expect(auth.authenticate(req(`Bearer ${bearer}`))).toBeNull();
    }
  });

  test("returns revoked for revoked gateway tokens without touching lastUsedAt", async () => {
    const u = user("a");
    const { id, token } = await mint(access(u.id), "laptop");
    expect(store.revokeGatewayToken(id, u.id)).toBe(true);
    expect(auth.authenticateDetailed(req(`Bearer ${token}`))).toEqual({
      ok: false,
      reason: "revoked",
    });
    expect(store.getGatewayToken(id)?.lastUsedAt).toBeNull();
    expect(auth.authenticate(req(`Bearer ${token}`))).toBeNull();
  });

  test("returns account_disabled for disabled users with JWT or gateway token", async () => {
    const u = user("a");
    const jwt = access(u.id);
    const { id, token } = await mint(jwt, "laptop");
    store.setUserStatus(u.id, "disabled");

    // JWT of disabled user
    expect(auth.authenticateDetailed(req(`Bearer ${jwt}`))).toEqual({
      ok: false,
      reason: "account_disabled",
    });
    // Gateway token cascade-revoked when user was disabled
    expect(auth.authenticateDetailed(req(`Bearer ${token}`))).toEqual({
      ok: false,
      reason: "account_disabled",
    });
    expect(store.getGatewayToken(id)?.lastUsedAt).toBeNull();

    // Unrevoked gateway token belonging to a disabled user
    const unrevoked = "cyc_gw_unrevoked_disabled_user_token";
    const minted = store.mintGatewayTokenReplacingLabel({
      userId: u.id,
      label: "fresh",
      tokenHash: sha256Hex(unrevoked),
      scopes: [],
    });
    expect(auth.authenticateDetailed(req(`Bearer ${unrevoked}`))).toEqual({
      ok: false,
      reason: "account_disabled",
    });
    expect(store.getGatewayToken(minted.token.id)?.lastUsedAt).toBeNull();

    // Re-enabling the user does not resurrect previously cascade-revoked tokens
    store.setUserStatus(u.id, "active");
    expect(auth.authenticateDetailed(req(`Bearer ${token}`))).toEqual({
      ok: false,
      reason: "revoked",
    });
  });

  test("returns ok with AuthContext for valid JWT and gateway tokens", async () => {
    const u = user("a");
    const jwt = access(u.id);
    const jwtRes = auth.authenticateDetailed(req(`Bearer ${jwt}`));
    expect(jwtRes).toEqual({
      ok: true,
      ctx: { user: u, authKind: "session" },
    });

    const { id, token } = await mint(jwt, "laptop");
    const tokRes = auth.authenticateDetailed(req(`Bearer ${token}`));
    expect(tokRes).toEqual({
      ok: true,
      ctx: { user: u, authKind: "gateway_token", tokenId: id, scopes: [] },
    });
    expect(store.getGatewayToken(id)?.lastUsedAt).not.toBeNull();
  });
});

describe("bifrost config", () => {
  const baseEnv = {
    CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://auth.example/application/o/cycle/",
    CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
    CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "sec",
  };
  const load = (extra: Record<string, string | undefined> = {}) =>
    loadConfig({ ...baseEnv, ...extra }, { mkdir: false });

  test("unset or empty URL leaves config.bifrost undefined and warns if other BIFROST vars are set without leaking key", () => {
    const originalWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args) => warnings.push(args);
    try {
      expect(load().bifrost).toBeUndefined();
      expect(load({ CYCLE_GATEWAY_BIFROST_URL: "" }).bifrost).toBeUndefined();
      expect(load({ CYCLE_GATEWAY_BIFROST_URL: "   " }).bifrost).toBeUndefined();
      expect(warnings.length).toBe(0);

      const secret = "sk-bf-ignored-secret-value";
      expect(
        load({
          CYCLE_GATEWAY_BIFROST_API_KEY: secret,
          CYCLE_GATEWAY_BIFROST_MODELS_TTL_MS: "not-a-number",
          CYCLE_GATEWAY_BIFROST_TIMEOUT_MS: "0",
        }).bifrost,
      ).toBeUndefined();
      expect(warnings.length).toBe(1);
      const msg = String(warnings[0]?.[0] ?? "");
      expect(msg).toContain("CYCLE_GATEWAY_BIFROST_URL");
      expect(msg).toContain("CYCLE_GATEWAY_BIFROST_API_KEY");
      expect(msg).toContain("CYCLE_GATEWAY_BIFROST_MODELS_TTL_MS");
      expect(msg).toContain("CYCLE_GATEWAY_BIFROST_TIMEOUT_MS");
      expect(msg).not.toContain(secret);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("parses https and loopback http URLs, strips trailing slashes, and applies defaults", () => {
    expect(
      load({ CYCLE_GATEWAY_BIFROST_URL: "https://bifrost.ops.shrimpdot.ai///" }).bifrost,
    ).toEqual({
      url: "https://bifrost.ops.shrimpdot.ai",
      modelsTtlMs: 60000,
      modelsTimeoutMs: 15000,
    });
    expect(load({ CYCLE_GATEWAY_BIFROST_URL: "http://127.0.0.1:8080/" }).bifrost).toEqual({
      url: "http://127.0.0.1:8080",
      modelsTtlMs: 60000,
      modelsTimeoutMs: 15000,
    });
    expect(load({ CYCLE_GATEWAY_BIFROST_URL: "http://localhost:8080/" }).bifrost?.url).toBe(
      "http://localhost:8080",
    );
    expect(load({ CYCLE_GATEWAY_BIFROST_URL: "http://[::1]:8080/" }).bifrost?.url).toBe(
      "http://[::1]:8080",
    );
    expect(
      load({
        CYCLE_GATEWAY_BIFROST_URL: "https://bifrost.ops.shrimpdot.ai",
        CYCLE_GATEWAY_BIFROST_API_KEY: "  sk-bf-secret  ",
        CYCLE_GATEWAY_BIFROST_MODELS_TTL_MS: "0",
        CYCLE_GATEWAY_BIFROST_TIMEOUT_MS: "120000",
      }).bifrost,
    ).toEqual({
      url: "https://bifrost.ops.shrimpdot.ai",
      apiKey: "sk-bf-secret",
      modelsTtlMs: 0,
      modelsTimeoutMs: 120000,
    });
    expect(
      load({
        CYCLE_GATEWAY_BIFROST_URL: "https://bifrost.ops.shrimpdot.ai",
        CYCLE_GATEWAY_BIFROST_API_KEY: "   ",
        CYCLE_GATEWAY_BIFROST_MODELS_TTL_MS: "  ",
        CYCLE_GATEWAY_BIFROST_TIMEOUT_MS: "",
      }).bifrost,
    ).toEqual({
      url: "https://bifrost.ops.shrimpdot.ai",
      modelsTtlMs: 60000,
      modelsTimeoutMs: 15000,
    });
  });

  test("rejects invalid Bifrost URLs including non-loopback http, userinfo, query and fragment", () => {
    const badUrls = [
      "not-a-url",
      "http://bifrost.ops.shrimpdot.ai",
      "ftp://bifrost.ops.shrimpdot.ai",
      "https://user:pass@bifrost.ops.shrimpdot.ai",
      "https://user@bifrost.ops.shrimpdot.ai",
      "https://bifrost.ops.shrimpdot.ai?foo=1",
      "https://bifrost.ops.shrimpdot.ai#frag",
    ];
    for (const url of badUrls) {
      expect(() => load({ CYCLE_GATEWAY_BIFROST_URL: url })).toThrow(/CYCLE_GATEWAY_BIFROST_URL/);
    }
    // Userinfo restriction is scoped to CYCLE_GATEWAY_BIFROST_URL, not existing OIDC/base URLs.
    expect(() =>
      load({ CYCLE_GATEWAY_BASE_URL: "https://user:pass@cycle.example/gateway" }),
    ).not.toThrow();
  });

  test("validates TTL and timeout integer boundaries and never leaks API key in errors", () => {
    expect(
      load({
        CYCLE_GATEWAY_BIFROST_URL: "https://bifrost.ops.shrimpdot.ai",
        CYCLE_GATEWAY_BIFROST_MODELS_TTL_MS: "3600000",
        CYCLE_GATEWAY_BIFROST_TIMEOUT_MS: "1000",
      }).bifrost,
    ).toMatchObject({ modelsTtlMs: 3600000, modelsTimeoutMs: 1000 });

    for (const badTtl of ["-1", "3600001", "1.5", "abc"]) {
      expect(() =>
        load({
          CYCLE_GATEWAY_BIFROST_URL: "https://bifrost.ops.shrimpdot.ai",
          CYCLE_GATEWAY_BIFROST_MODELS_TTL_MS: badTtl,
        }),
      ).toThrow(/CYCLE_GATEWAY_BIFROST_MODELS_TTL_MS/);
    }

    for (const badTimeout of ["0", "999", "120001", "1500.5", "abc"]) {
      expect(() =>
        load({
          CYCLE_GATEWAY_BIFROST_URL: "https://bifrost.ops.shrimpdot.ai",
          CYCLE_GATEWAY_BIFROST_TIMEOUT_MS: badTimeout,
        }),
      ).toThrow(/CYCLE_GATEWAY_BIFROST_TIMEOUT_MS/);
    }

    const secret = "sk-bf-never-leak-this-value";
    try {
      load({
        CYCLE_GATEWAY_BIFROST_URL: "http://bifrost.ops.shrimpdot.ai",
        CYCLE_GATEWAY_BIFROST_API_KEY: secret,
      });
      throw new Error("expected load to throw");
    } catch (err) {
      expect(String(err)).not.toContain(secret);
    }
  });
});
