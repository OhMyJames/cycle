import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";
import { generateSigningKey } from "../src/keys.ts";
import { sha256Hex } from "../src/oidc-broker.ts";
import { createGatewayHandler } from "../src/server.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";

let store: SqliteGatewayStore;
let handler: (r: Request) => Promise<Response>;
const ORIGIN = "https://cycle.test";

const env = (base: string) => ({
  CYCLE_GATEWAY_BASE_URL: base,
  CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://auth.test/application/o/cycle-gateway/",
  CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
  CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "secret",
});

const make = (base: string) => {
  store = new SqliteGatewayStore(":memory:");
  handler = createGatewayHandler({
    config: loadConfig(env(base), { mkdir: false }),
    store,
    key: generateSigningKey(),
  });
};
beforeEach(() => make(`${ORIGIN}/gateway`));
afterEach(() => store.close());

describe("routing under /gateway", () => {
  test("health and discovery live under the prefix only", async () => {
    const ok = await handler(new Request(`${ORIGIN}/gateway/health`));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await handler(new Request(`${ORIGIN}/health`))).status).toBe(404);
    expect((await handler(new Request(`${ORIGIN}/gatewayx/health`))).status).toBe(404);
    const disco = (await (
      await handler(new Request(`${ORIGIN}/gateway/.well-known/openid-configuration`))
    ).json()) as { issuer: string; token_endpoint: string };
    expect(disco.issuer).toBe(`${ORIGIN}/gateway`);
    expect(disco.token_endpoint).toBe(`${ORIGIN}/gateway/oauth/token`);
    expect((await handler(new Request(`${ORIGIN}/gateway/nope`))).status).toBe(404);
  });

  test("/v1 and /mcp are routed and authenticated", async () => {
    expect((await handler(new Request(`${ORIGIN}/gateway/v1/me`))).status).toBe(401);
    const post = await handler(
      new Request(`${ORIGIN}/gateway/mcp`, { method: "POST", body: "{}" }),
    );
    expect(post.status).toBe(401);
    const u = store.upsertIdentityUser({
      provider: "authentik",
      subject: "s",
      email: "a@x.io",
      name: "a",
      adminEmails: ["a@x.io"],
    });
    store.mintGatewayTokenReplacingLabel({
      userId: u.id,
      label: "l",
      tokenHash: sha256Hex("cyc_gw_abc"),
      scopes: [],
    });
    const res = await handler(
      new Request(`${ORIGIN}/gateway/mcp`, {
        method: "POST",
        headers: { authorization: "Bearer cyc_gw_abc" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });
});

describe("root deployment", () => {
  test("empty basePath serves at /", async () => {
    store.close();
    make(ORIGIN);
    expect((await handler(new Request(`${ORIGIN}/health`))).status).toBe(200);
  });
});

describe("error sanitising", () => {
  test("unexpected failure returns a generic 500 without internals", async () => {
    const original = console.error;
    console.error = () => {};
    try {
      store.close();
      const res = await handler(
        new Request(`${ORIGIN}/gateway/v1/me`, {
          headers: { authorization: "Bearer cyc_gw_secretvalue" },
        }),
      );
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).toBe('{"error":"server_error"}');
      expect(text).not.toContain("secretvalue");
    } finally {
      console.error = original;
      store = new SqliteGatewayStore(":memory:");
    }
  });
});
