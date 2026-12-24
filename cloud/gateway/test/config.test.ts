import { describe, expect, spyOn, test } from "bun:test";
import { DEFAULT_MAX_DOCUMENT_BYTES, loadConfig } from "../src/config.ts";
import {
  DEFAULT_S3_ACCESS_KEY_ID_ENV,
  DEFAULT_S3_REGION,
  DEFAULT_S3_SECRET_ACCESS_KEY_ENV,
  DEFAULT_S3_SESSION_TOKEN_ENV,
} from "../src/documents-objects.ts";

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
    expect(c.documents).toBeUndefined();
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
  test("extra OAuth clients are restricted to registered MCP ids", () => {
    expect(
      load({ CYCLE_GATEWAY_EXTRA_CLIENTS: " codex-mcp,claude-code-mcp,codex-mcp " }).extraClientIds,
    ).toEqual(["codex-mcp", "claude-code-mcp"]);
    expect(() => load({ CYCLE_GATEWAY_EXTRA_CLIENTS: "other-client" })).toThrow(/EXTRA_CLIENTS/);
  });
  test("delegated clients cannot use an existing identity client id even when it is disabled", () => {
    for (const clientId of ["cycle-desktop", "codex-mcp", "claude-code-mcp"]) {
      expect(() =>
        load({
          CYCLE_GATEWAY_MCP_ENABLED: "1",
          CYCLE_GATEWAY_MCP_CLIENTS_JSON: JSON.stringify([
            { clientId, name: "Fixture", redirectUris: ["http://127.0.0.1:1/callback"] },
          ]),
        }),
      ).toThrow(/invalid MCP client/);
    }
  });
  test("CYCLE_GATEWAY_LOOP=off (or false, 0, no, disabled) pauses the Loop; anything else leaves it on", () => {
    for (const off of [" OFF ", "false", "0", "no", "disabled"])
      expect(load({ CYCLE_GATEWAY_LOOP: off }).loopEnabled).toBe(false);
    expect(load({ CYCLE_GATEWAY_LOOP: "on" }).loopEnabled).toBe(true);
  });
  test("documents config defaults when CYCLE_GATEWAY_DOCS_S3_BUCKET is set", () => {
    const c = load({
      CYCLE_GATEWAY_DOCS_S3_BUCKET: "  cycle-docs  ",
      CYCLE_GATEWAY_DOCS_S3_ACCESS_KEY_ID: "AKIA_SECRET_ID",
      CYCLE_GATEWAY_DOCS_S3_SECRET_ACCESS_KEY: "SUPER_SECRET_KEY",
    });
    expect(DEFAULT_MAX_DOCUMENT_BYTES).toBe(5 * 1024 * 1024);
    expect(c.documents).toEqual({
      bucket: "cycle-docs",
      region: DEFAULT_S3_REGION,
      accessKeyIdEnv: DEFAULT_S3_ACCESS_KEY_ID_ENV,
      secretAccessKeyEnv: DEFAULT_S3_SECRET_ACCESS_KEY_ENV,
      sessionTokenEnv: DEFAULT_S3_SESSION_TOKEN_ENV,
      maxBytes: DEFAULT_MAX_DOCUMENT_BYTES,
    });
    const serialized = JSON.stringify(c);
    expect(serialized).not.toContain("AKIA_SECRET_ID");
    expect(serialized).not.toContain("SUPER_SECRET_KEY");
  });
  test("documents config supports endpoint, region, credential env names, and maxBytes overrides", () => {
    const c = load({
      CYCLE_GATEWAY_DOCS_S3_BUCKET: "docs-bucket",
      CYCLE_GATEWAY_DOCS_S3_ENDPOINT: "https://s3.internal.example/",
      CYCLE_GATEWAY_DOCS_S3_REGION: "ap-southeast-1",
      CYCLE_GATEWAY_DOCS_S3_ACCESS_KEY_ID_ENV: "CUSTOM_S3_KEY",
      CYCLE_GATEWAY_DOCS_S3_SECRET_ACCESS_KEY_ENV: "CUSTOM_S3_SECRET",
      CYCLE_GATEWAY_DOCS_S3_SESSION_TOKEN_ENV: "CUSTOM_S3_TOKEN",
      CYCLE_GATEWAY_DOCS_MAX_BYTES: "2097152",
    });
    expect(c.documents).toEqual({
      bucket: "docs-bucket",
      endpoint: "https://s3.internal.example",
      region: "ap-southeast-1",
      accessKeyIdEnv: "CUSTOM_S3_KEY",
      secretAccessKeyEnv: "CUSTOM_S3_SECRET",
      sessionTokenEnv: "CUSTOM_S3_TOKEN",
      maxBytes: 2_097_152,
    });
    expect(
      load({
        CYCLE_GATEWAY_DOCS_S3_BUCKET: "docs-bucket",
        CYCLE_GATEWAY_DOCS_S3_ENDPOINT: "http://127.0.0.1:9000/",
      }).documents?.endpoint,
    ).toBe("http://127.0.0.1:9000");
  });
  test("documents config rejects invalid endpoint, maxBytes, and env var names", () => {
    for (const badEndpoint of [
      "http://s3.example.com",
      "https://user:pass@s3.example.com",
      "https://s3.example.com?x=1",
      "https://s3.example.com#frag",
      "not-a-url",
    ]) {
      expect(() =>
        load({
          CYCLE_GATEWAY_DOCS_S3_BUCKET: "docs-bucket",
          CYCLE_GATEWAY_DOCS_S3_ENDPOINT: badEndpoint,
        }),
      ).toThrow(/CYCLE_GATEWAY_DOCS_S3_ENDPOINT/);
    }
    for (const badMax of ["0", "-1", "abc", "999999999999"]) {
      expect(() =>
        load({
          CYCLE_GATEWAY_DOCS_S3_BUCKET: "docs-bucket",
          CYCLE_GATEWAY_DOCS_MAX_BYTES: badMax,
        }),
      ).toThrow(/CYCLE_GATEWAY_DOCS_MAX_BYTES/);
    }
    const secretLike = "AKIA/invalid=secret";
    let caught: unknown;
    try {
      load({
        CYCLE_GATEWAY_DOCS_S3_BUCKET: "docs-bucket",
        CYCLE_GATEWAY_DOCS_S3_SECRET_ACCESS_KEY_ENV: secretLike,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/CYCLE_GATEWAY_DOCS_S3_SECRET_ACCESS_KEY_ENV/);
    expect((caught as Error).message).not.toContain(secretLike);
  });
  test("warns and disables documents when optional docs vars are set without bucket", () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const c = load({
        CYCLE_GATEWAY_DOCS_S3_ENDPOINT: "https://s3.example.com",
        CYCLE_GATEWAY_DOCS_MAX_BYTES: "1024",
      });
      expect(c.documents).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain("CYCLE_GATEWAY_DOCS_S3_BUCKET");
    } finally {
      warnSpy.mockRestore();
    }
  });
});
