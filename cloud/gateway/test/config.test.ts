import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";

const up = {
  CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://auth.example/application/o/cycle/",
  CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
  CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "sec",
};
const load = (env: Record<string, string>) => loadConfig({ ...up, ...env }, { mkdir: false });

describe("loadConfig", () => {
  test("defaults", () => {
    const c = load({});
    expect(c).toMatchObject({
      baseUrl: "https://cycle.ops.shrimpdot.ai/gateway",
      basePath: "/gateway",
      host: "127.0.0.1",
      port: 8787,
      clientId: "cycle-desktop",
      adminEmails: [],
      loopEnabled: true,
    });
    expect(c.upstream.issuer).toBe(up.CYCLE_GATEWAY_UPSTREAM_ISSUER);
  });
  test("base path, trailing slash and root", () => {
    expect(load({ CYCLE_GATEWAY_BASE_URL: "https://h.io/gateway/" })).toMatchObject({
      baseUrl: "https://h.io/gateway",
      basePath: "/gateway",
    });
    expect(load({ CYCLE_GATEWAY_BASE_URL: "http://127.0.0.1:9000" })).toMatchObject({
      baseUrl: "http://127.0.0.1:9000",
      basePath: "",
    });
  });
  test("rejects plain http on non-loopback and bad values", () => {
    expect(() => load({ CYCLE_GATEWAY_BASE_URL: "http://h.io/gateway" })).toThrow();
    expect(() => load({ CYCLE_GATEWAY_BASE_URL: "nope" })).toThrow();
    expect(() => load({ CYCLE_GATEWAY_PORT: "abc" })).toThrow();
    expect(() => loadConfig({}, { mkdir: false })).toThrow(/UPSTREAM_ISSUER/);
  });
  test("admin emails are trimmed and lowercased", () => {
    expect(load({ CYCLE_GATEWAY_ADMIN_EMAILS: " A@x.io, ,B@X.io " }).adminEmails).toEqual([
      "a@x.io",
      "b@x.io",
    ]);
  });
  test("CYCLE_GATEWAY_LOOP=off (or false, 0, no, disabled) pauses the Loop; anything else leaves it on", () => {
    for (const off of [" OFF ", "false", "0", "no", "disabled"])
      expect(load({ CYCLE_GATEWAY_LOOP: off }).loopEnabled).toBe(false);
    expect(load({ CYCLE_GATEWAY_LOOP: "on" }).loopEnabled).toBe(true);
  });
});
