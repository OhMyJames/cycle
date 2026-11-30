// Main-process wiring invariants for account access tokens (CYC-588):
// Every main-process consumer of `Account` access tokens must explicitly declare its target issuer and obtain tokens
// through `Account.tokenFor(expectedIssuer)` so a login token issued by one domain can never be silently sent to a
// backend that does not recognize that issuer.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockIdp } from "@cycle/oidc/mock-idp";
import { Account, IssuerMismatchError, normalizeIssuer } from "../src/main/account.ts";
import { fileAccountStore } from "../src/main/account-store.ts";
import { createGatewayProvisionerForAccount } from "../src/main/gateway-provisioner.ts";
import type { ConnectedLocation } from "../src/main/runtime.ts";

const MAIN_DIR = new URL("../src/main/", import.meta.url).pathname;

let dir: string;
const cleanups: (() => void | Promise<void>)[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cycle-wiring-"));
});

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  rmSync(dir, { recursive: true, force: true });
});

/** Extracts the balanced `{ ... }` argument body starting at `openBraceIndex`. */
const balancedBlock = (source: string, openBraceIndex: number): string => {
  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return source.slice(openBraceIndex + 1, i);
    }
  }
  throw new Error("unterminated object literal");
};

test("main process source forbids bare accessToken() and wires every token consumer through tokenFor", () => {
  const files = readdirSync(MAIN_DIR).filter((name) => name.endsWith(".ts"));
  expect(files).toContain("account.ts");
  expect(files).toContain("app.ts");
  expect(files).toContain("gateway-provisioner.ts");

  for (const file of files) {
    const source = readFileSync(join(MAIN_DIR, file), "utf8");
    // No bare `accessToken(...)` method definition or call anywhere in the desktop main process.
    expect(source, `${file} must not define or call bare accessToken()`).not.toMatch(
      /\baccessToken\s*\(/,
    );
    // No module outside account.ts may read `.accessToken` directly (e.g. off `account.renewNow()`).
    if (file !== "account.ts") {
      expect(source, `${file} must not read .accessToken directly`).not.toMatch(/\.accessToken\b/);
    }
    // Any direct `account.tokenFor(...)` call must pass a non-empty issuer expression.
    for (const match of source.matchAll(/\baccount\.tokenFor\s*\(([^)]*)\)/g)) {
      expect((match[1] ?? "").trim(), `${file} calls account.tokenFor with empty issuer`).not.toBe(
        "",
      );
    }
  }

  const accountSource = readFileSync(join(MAIN_DIR, "account.ts"), "utf8");
  expect(accountSource).toMatch(/\basync\s+tokenFor\s*\(\s*expectedIssuer\s*:\s*string\s*\)/);

  const appSource = readFileSync(join(MAIN_DIR, "app.ts"), "utf8");
  // app.ts must wire GatewayProvisioner exclusively through the issuer-bound helper without overriding baseUrl.
  expect(appSource).not.toMatch(/\bnew\s+GatewayProvisioner\s*\(/);
  const wiringMatch = /createGatewayProvisionerForAccount\(\s*account\s*,\s*\{/.exec(appSource);
  expect(
    wiringMatch,
    "app.ts must wire GatewayProvisioner with createGatewayProvisionerForAccount",
  ).not.toBeNull();
  const wiringBody = balancedBlock(
    appSource,
    (wiringMatch?.index ?? 0) + (wiringMatch?.[0].length ?? 1) - 1,
  );
  expect(
    wiringBody,
    "app.ts must not override baseUrl away from account.client().issuer",
  ).not.toMatch(/\bbaseUrl\s*:/);
});

test("trailing-slash issuer differences normalize to the same trust domain and pass wiring checks", async () => {
  expect(normalizeIssuer("https://cycle.ops.shrimpdot.ai/gateway/")).toBe(
    "https://cycle.ops.shrimpdot.ai/gateway",
  );
  expect(normalizeIssuer("https://cycle.ops.shrimpdot.ai/gateway")).toBe(
    "https://cycle.ops.shrimpdot.ai/gateway",
  );
  expect(normalizeIssuer("https://cycle.ops.shrimpdot.ai/gateway/")).toBe(
    normalizeIssuer("https://cycle.ops.shrimpdot.ai/gateway"),
  );

  const idp = await startMockIdp();
  cleanups.push(() => idp.close());
  const issuerWithoutSlash = idp.issuer.replace(/\/+$/, "");
  const account = new Account({
    client: { issuer: issuerWithoutSlash, clientId: idp.clientId },
    store: fileAccountStore(join(dir, "account.json")),
    open: async (url) => {
      void idp.browse(url);
    },
  });
  cleanups.push(() => account.close());
  await account.start();
  await account.signIn();

  // Signed-in account configured without trailing slash accepts both with and without trailing slash.
  const tokenA = await account.tokenFor(issuerWithoutSlash);
  const tokenB = await account.tokenFor(`${issuerWithoutSlash}/`);
  expect(tokenA).toBe(tokenB);
  expect("accessToken" in account).toBe(false);
});

test("cross-origin and cross-path target URLs fail immediately in both tokenFor and GatewayProvisioner wiring", async () => {
  const idp = await startMockIdp();
  cleanups.push(() => idp.close());
  const account = new Account({
    client: { issuer: idp.issuer, clientId: idp.clientId },
    store: fileAccountStore(join(dir, "account.json")),
    open: async (url) => {
      void idp.browse(url);
    },
  });
  cleanups.push(() => account.close());
  await account.start();
  await account.signIn();
  const realToken = await account.tokenFor(idp.issuer);

  const outboundRequests: { url: string; auth: string | null }[] = [];
  const trapFetch: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      outboundRequests.push({ url, auth: headers.get("authorization") });
      return new Response("should not be called", { status: 500 });
    },
    { preconnect: fetch.preconnect },
  );

  const location = {
    id: "local",
    kind: "local",
    name: "This computer",
    client: {
      gatewayStatus: async () => ({ configured: false }),
      gatewaySet: async () => {
        throw new Error("gatewaySet must not be called on issuer mismatch");
      },
      gatewayClear: async () => {},
    },
  } as unknown as ConnectedLocation;

  const wrongTargets = [
    "https://llm-portal.ops.shrimpdot.ai/gateway",
    `${idp.issuer}subpath`,
    `http://127.0.0.1:${Number(new URL(idp.issuer).port) + 1}/`,
  ];

  for (const target of wrongTargets) {
    await expect(account.tokenFor(target)).rejects.toBeInstanceOf(IssuerMismatchError);

    const provisioner = createGatewayProvisionerForAccount(account, {
      baseUrl: () => target,
      locations: () => [location],
      fetch: trapFetch,
      timeoutMs: 1_000,
    });
    expect(await provisioner.connected(location)).toBe("failed");
    expect(provisioner.summary()?.state).toBe("error");
  }

  expect(outboundRequests).toEqual([]);
  expect(idp.stats.refreshed).toBe(0);
  expect(JSON.stringify(outboundRequests)).not.toContain(realToken);
});
