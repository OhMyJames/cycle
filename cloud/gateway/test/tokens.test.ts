import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createAuthenticator } from "../src/auth.ts";
import { generateSigningKey, signJwt } from "../src/keys.ts";
import { ACCESS_TOKEN_AUDIENCE, sha256Hex } from "../src/oidc-broker.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";
import { createTokensApi } from "../src/tokens.ts";

const BASE = "https://cycle.test/gateway";
let store: SqliteGatewayStore;
let key = generateSigningKey();
let api: ReturnType<typeof createTokensApi>;

beforeEach(() => {
  key = generateSigningKey();
  store = new SqliteGatewayStore(":memory:");
  api = createTokensApi({
    store,
    auth: createAuthenticator({ store, key, baseUrl: BASE }),
  });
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

  test("non-/v1 paths are not handled; wrong methods are 405", async () => {
    const jwt = access(user("a").id);
    expect(await api.handle(new Request("https://cycle.test/x"), "/x")).toBeNull();
    expect((await call("POST", "/v1/me", jwt)).status).toBe(405);
    expect((await call("PUT", "/v1/tokens", jwt)).status).toBe(405);
  });
});
