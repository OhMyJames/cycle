// The cloud credential's provisioner (CYC-579), against the real gateway handler (in-memory store, on this machine) and
// real daemons on sockets. No network, no real SSO: the account is a stand-in that holds a JWT the gateway signed.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CycleClient, connectUnix } from "@cycle/client";
import { CycleDb, Daemon, listenUnix } from "@cycle/daemon";
import { SignInRequired } from "@cycle/oidc";
import { startMockIdp } from "@cycle/oidc/mock-idp";
import { loadConfig } from "../../../cloud/gateway/src/config.ts";
import { generateSigningKey, signJwt } from "../../../cloud/gateway/src/keys.ts";
import { ACCESS_TOKEN_AUDIENCE } from "../../../cloud/gateway/src/oidc-broker.ts";
import { createGatewayHandler } from "../../../cloud/gateway/src/server.ts";
import { SqliteGatewayStore } from "../../../cloud/gateway/src/store/sqlite.ts";
import { fakeAgent } from "../../daemon/test/fake-agent.ts";
import { Account, IssuerMismatchError, normalizeIssuer } from "../src/main/account.ts";
import { fileAccountStore } from "../src/main/account-store.ts";
import {
  createGatewayProvisionerForAccount,
  GatewayProvisioner,
  labelOf,
  readOrCreateLocalId,
} from "../src/main/gateway-provisioner.ts";
import type { ConnectedLocation } from "../src/main/runtime.ts";

let dir: string;
let cleanup: (() => void | Promise<void>)[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cv1-gw-"));
});
afterEach(async () => {
  for (const clean of cleanup.reverse()) await clean();
  cleanup = [];
  await rm(dir, { recursive: true, force: true });
});

/** The gateway: its real handler over an in-memory store, listening on this machine. */
const gateway = () => {
  const store = new SqliteGatewayStore(":memory:");
  const key = generateSigningKey();
  let handler: (request: Request) => Promise<Response> = async () =>
    new Response(null, { status: 503 });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => handler(request),
  });
  const baseUrl = `http://127.0.0.1:${server.port}/gateway`;
  handler = createGatewayHandler({
    config: loadConfig(
      {
        CYCLE_GATEWAY_BASE_URL: baseUrl,
        CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://auth.test/application/o/cycle-gateway/",
        CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
        CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "secret",
      },
      { mkdir: false },
    ),
    store,
    key,
  });
  cleanup.push(async () => {
    await server.stop(true);
    store.close();
  });
  const user = (subject: string) =>
    store.upsertIdentityUser({
      provider: "authentik",
      subject,
      email: `${subject}@example.com`,
      name: subject,
      adminEmails: [],
    });
  const access = (sub: string) => {
    const iat = Math.floor(Date.now() / 1000);
    return signJwt(key, {
      iss: baseUrl,
      sub,
      aud: ACCESS_TOKEN_AUDIENCE,
      typ: "access",
      iat,
      exp: iat + 3600,
    });
  };
  const tokenFor =
    (sub: () => string | undefined) =>
    async (expectedIssuer: string): Promise<string> => {
      if (normalizeIssuer(expectedIssuer) !== normalizeIssuer(baseUrl))
        throw new IssuerMismatchError();
      const current = sub();
      if (current === undefined) throw new SignInRequired("Not signed in");
      return access(current);
    };
  return { store, baseUrl, user, access, tokenFor };
};

let sockets = 0;
/** A real daemon, and a connected client to it. */
const daemon = async (name: string) => {
  const dataDir = join(dir, name);
  const d = await Daemon.start({ dataDir, agents: [fakeAgent().definition] });
  const socket = join(dir, `g-${++sockets}.sock`);
  const server = await listenUnix({
    path: socket,
    onConnection: ({ stream }) => void d.accept(stream),
  });
  const client = new CycleClient({
    connect: async () => connectUnix(socket),
    name: "cycle-desktop",
  });
  await client.start();
  cleanup.push(async () => {
    await client.close();
    server.close();
    await d.close();
  });
  return { client, file: join(dataDir, "cycle.db") };
};

const readStored = <T = { token: string; label: string }>(dbFile: string): T => {
  const db = CycleDb.open(dirname(dbFile));
  try {
    const row = db.kvGet("gateway", "credential");
    if (!row) throw new Error(`No gateway credential in ${dbFile}`);
    return JSON.parse(row.valueJson) as T;
  } finally {
    db.close();
  }
};

const hasStored = (dbFile: string): boolean => {
  const db = CycleDb.open(dirname(dbFile));
  try {
    return db.kvGet("gateway", "credential") !== undefined;
  } finally {
    db.close();
  }
};

const setup = async () => {
  const gw = gateway();
  const ada = gw.user("ada");
  const local = await daemon("local");
  const remote = await daemon("remote");
  const locations: ConnectedLocation[] = [
    { id: "local", kind: "local", name: "This computer", client: local.client },
    { id: "ssh-box-7f3a9c", kind: "remote", name: "Dev Box!", client: remote.client },
  ];
  const state = {
    identity: { sub: ada.id, email: "ada@example.com" } as
      | { sub: string; email?: string }
      | undefined,
    online: true,
    unauthorized: 0,
  };
  const tracked: [string, unknown][] = [];
  const logs: string[] = [];
  const summaries: unknown[] = [];
  const provisioner = new GatewayProvisioner({
    baseUrl: () => gw.baseUrl,
    tokenFor: gw.tokenFor(() => state.identity?.sub),
    accountIdentity: () => state.identity,
    isOnline: () => state.online,
    onUnauthorized: () => {
      state.unauthorized++;
    },
    locations: () => locations,
    onChange: (summary) => summaries.push(summary),
    track: (name, props) => tracked.push([name, props]),
    log: (line) => logs.push(line),
    timeoutMs: 3_000,
  });
  const tokens = () => gw.store.listGatewayTokens({ userId: ada.id, includeRevoked: true });
  const live = () => tokens().filter((t) => t.revokedAt === null);
  return {
    gw,
    ada,
    local,
    remote,
    locations,
    state,
    tracked,
    logs,
    summaries,
    provisioner,
    tokens,
    live,
  };
};

const syncedEvents = (tracked: [string, unknown][]) =>
  tracked.filter(([name]) => name === "gateway_credential_synced").map(([, props]) => props);

test("labels are stable and unique per environment and per local install", () => {
  expect(labelOf({ id: "local", kind: "local", name: "x" })).toBe("cycle@local");
  const localA = labelOf({ id: "local", kind: "local", name: "x" }, "install-mac-a");
  const localB = labelOf({ id: "local", kind: "local", name: "x" }, "install-mac-b");
  expect(localA).toMatch(/^cycle@local#[0-9a-f]{8}$/);
  expect(localB).toMatch(/^cycle@local#[0-9a-f]{8}$/);
  expect(localA).toBe(labelOf({ id: "local", kind: "local", name: "x" }, "install-mac-a"));
  expect(localA).not.toBe(localB);
  expect(labelOf({ id: "ssh-box-7f3a9c", kind: "remote", name: "Dev Box!" })).toBe(
    "cycle@dev-box#7f3a9c",
  );
  expect(labelOf({ id: "a", kind: "remote", name: "我的机器" })).toBe("cycle@remote#a");
  const long = labelOf({ id: "x".repeat(40), kind: "remote", name: "n".repeat(300) });
  expect(long.length).toBeLessThanOrEqual(100);
  expect(labelOf({ id: "id-1-aaaaaa", kind: "remote", name: "same" })).not.toBe(
    labelOf({ id: "id-2-bbbbbb", kind: "remote", name: "same" }),
  );
});

test("two local installs for the same user do not revoke each other's tokens", async () => {
  const gw = gateway();
  const ada = gw.user("ada");
  const macA = await daemon("mac-a");
  const macB = await daemon("mac-b");
  const locA: ConnectedLocation = {
    id: "local",
    kind: "local",
    name: "This computer",
    client: macA.client,
  };
  const locB: ConnectedLocation = {
    id: "local",
    kind: "local",
    name: "This computer",
    client: macB.client,
  };
  const makeProvisioner = (localId: string, loc: ConnectedLocation) =>
    new GatewayProvisioner({
      baseUrl: () => gw.baseUrl,
      tokenFor: gw.tokenFor(() => ada.id),
      accountIdentity: () => ({ sub: ada.id, email: "ada@example.com" }),
      isOnline: () => true,
      locations: () => [loc],
      localId,
      timeoutMs: 3_000,
    });
  const provA = makeProvisioner("install-mac-a", locA);
  const provB = makeProvisioner("install-mac-b", locB);

  await provA.connected(locA);
  await provB.connected(locB);
  // Forced mint on Mac B must not revoke Mac A's token.
  await provB.syncLocation("local", "auto_heal", { force: true });

  const tokenA = (readStored(macA.file) as { token: string }).token;
  const tokenB = (readStored(macB.file) as { token: string }).token;
  expect(tokenA).not.toBe(tokenB);
  const me = (token: string) =>
    fetch(`${gw.baseUrl}/v1/me`, { headers: { authorization: `Bearer ${token}` } });
  expect((await me(tokenA)).status).toBe(200);
  expect((await me(tokenB)).status).toBe(200);
  expect(
    gw.store
      .listGatewayTokens({ userId: ada.id, includeRevoked: false })
      .map((t) => t.label)
      .sort(),
  ).toEqual([labelOf(locA, "install-mac-a"), labelOf(locB, "install-mac-b")].sort());
});

test("syncLocation returns signed_out when nobody is signed in", async () => {
  const t = await setup();
  t.state.identity = undefined;
  expect(await t.provisioner.syncLocation("local", "manual", { force: true })).toBe("signed_out");
  expect(t.state.unauthorized).toBe(0);
});

test("a connected location is given its own token; connecting again mints nothing", async () => {
  const t = await setup();
  const [local, remote] = t.locations as [ConnectedLocation, ConnectedLocation];
  await Promise.all([t.provisioner.connected(local), t.provisioner.connected(remote)]);

  expect(
    t
      .live()
      .map((x) => x.label)
      .sort(),
  ).toEqual(["cycle@dev-box#7f3a9c", "cycle@local"]);
  const status = await local.client.gatewayStatus();
  expect(status).toMatchObject({
    configured: true,
    baseUrl: t.gw.baseUrl,
    userId: t.ada.id,
    email: "ada@example.com",
    label: "cycle@local",
  });
  expect(JSON.stringify(status)).not.toContain("cyc_gw_");
  const file = readStored(t.local.file) as { token: string };
  expect(file.token.startsWith("cyc_gw_")).toBe(true);
  expect(statSync(t.local.file).mode & 0o777).toBe(0o600);
  // Each daemon holds its own.
  const other = readStored(t.remote.file) as { token: string; label: string };
  expect(other.token).not.toBe(file.token);
  expect(other.label).toBe("cycle@dev-box#7f3a9c");
  expect(t.provisioner.summary()).toEqual({
    state: "synced",
    syncedLocations: 2,
    totalLocations: 2,
  });

  // A reconnect: the daemon already holds this account's credential.
  const before = t.tokens().length;
  await t.provisioner.connected(local);
  expect(t.tokens().length).toBe(before);
  const events = syncedEvents(t.tracked);
  expect(events).toHaveLength(3);
  expect(events).toEqual(
    expect.arrayContaining([
      { location: "local", trigger: "connect", result: "ok" },
      { location: "remote", trigger: "connect", result: "ok" },
    ]),
  );
  expect(events.at(-1)).toEqual({
    location: "local",
    trigger: "connect",
    result: "already_synced",
  });
});

test("two syncs of one location at once mint one token", async () => {
  const t = await setup();
  const [local] = t.locations as [ConnectedLocation];
  await Promise.all([t.provisioner.connected(local), t.provisioner.connected(local)]);
  expect(t.tokens().length).toBe(1);
});

test("a forced sync replaces the token, and the old one stops working", async () => {
  const t = await setup();
  const [local] = t.locations as [ConnectedLocation];
  await t.provisioner.connected(local);
  const first = (readStored(t.local.file) as { token: string }).token;
  await t.provisioner.syncAll("sign_in", { force: true });
  const second = (readStored(t.local.file) as { token: string }).token;
  expect(second).not.toBe(first);
  expect(t.live().filter((x) => x.label === "cycle@local").length).toBe(1);
  const me = (token: string) =>
    fetch(`${t.gw.baseUrl}/v1/me`, { headers: { authorization: `Bearer ${token}` } });
  expect((await me(first)).status).toBe(401);
  expect((await me(second)).status).toBe(200);
});

test("a disabled account is told by the gateway: 401 is an error and the account looks again", async () => {
  const t = await setup();
  t.gw.store.setUserStatus(t.ada.id, "disabled");
  await t.provisioner.syncAll("connect", { force: false });
  expect(t.state.unauthorized).toBe(2);
  expect(t.provisioner.summary()?.state).toBe("error");
  expect(syncedEvents(t.tracked)).toEqual(
    expect.arrayContaining([{ location: "local", trigger: "connect", result: "unauthorized" }]),
  );
  expect(hasStored(t.local.file)).toBe(false);
});

test("offline: marked offline, nothing thrown, and a retry brings it up", async () => {
  const t = await setup();
  t.state.online = false;
  await t.provisioner.syncAll("connect", { force: false });
  expect(t.provisioner.summary()).toEqual({
    state: "offline",
    syncedLocations: 0,
    totalLocations: 2,
  });
  expect(t.tokens()).toEqual([]);
  t.state.online = true;
  await t.provisioner.retry();
  expect(t.provisioner.summary()?.state).toBe("synced");
  expect(syncedEvents(t.tracked).slice(-2)).toEqual(
    expect.arrayContaining([
      { location: "local", trigger: "manual", result: "ok" },
      { location: "remote", trigger: "manual", result: "ok" },
    ]),
  );
});

test("a gateway that cannot be reached is offline", async () => {
  const t = await setup();
  const lost = new GatewayProvisioner({
    baseUrl: () => "http://127.0.0.1:1/gateway",
    tokenFor: async (expectedIssuer) => {
      if (normalizeIssuer(expectedIssuer) !== normalizeIssuer("http://127.0.0.1:1/gateway"))
        throw new IssuerMismatchError();
      return "x";
    },
    accountIdentity: () => t.state.identity,
    isOnline: () => true,
    locations: () => t.locations,
    timeoutMs: 1_000,
  });
  await lost.syncAll("connect", { force: false });
  expect(lost.summary()?.state).toBe("offline");
});

test("a daemon without the methods is unsupported, quietly", async () => {
  const t = await setup();
  const old = {
    id: "old",
    kind: "remote",
    name: "old",
    client: {
      gatewayStatus: async () => {
        throw Object.assign(new Error("Method not found"), { code: -32601 });
      },
    },
  } as unknown as ConnectedLocation;
  t.locations.push(old);
  await t.provisioner.connected(old);
  expect(syncedEvents(t.tracked)).toEqual([
    { location: "remote", trigger: "connect", result: "unsupported" },
  ]);
  // It is left out of what the page is told.
  expect(t.provisioner.summary()).toBeUndefined();
  expect(t.state.unauthorized).toBe(0);
});

test("signing out clears every daemon and revokes what was minted; no token is reported", async () => {
  const t = await setup();
  await t.provisioner.syncAll("connect", { force: false });
  const secrets = [t.local.file, t.remote.file].map((f) => readStored(f).token);
  expect(t.live().length).toBe(2);
  await t.provisioner.clearAll("sign_out");
  expect(hasStored(t.local.file)).toBe(false);
  expect(hasStored(t.remote.file)).toBe(false);
  expect(t.live()).toEqual([]);
  expect(await t.locations[0]?.client.gatewayStatus()).toEqual({ configured: false });
  const cleared = t.tracked
    .filter(([name]) => name === "gateway_credential_cleared")
    .map(([, p]) => p as { location: string; [k: string]: unknown });
  cleared.sort((a, b) => a.location.localeCompare(b.location));
  expect(cleared).toEqual([
    { location: "local", reason: "sign_out", daemon_cleared: true, server_revoked: true },
    { location: "remote", reason: "sign_out", daemon_cleared: true, server_revoked: true },
  ]);
  const said = JSON.stringify({ tracked: t.tracked, logs: t.logs, summaries: t.summaries });
  for (const secret of secrets) expect(said).not.toContain(secret);
  expect(said).not.toContain("ada@example.com");
  expect(said).not.toContain(t.gw.baseUrl);
  expect(said).not.toContain("dev-box");
  expect(t.provisioner.summary()).toBeUndefined();
});

test("switching account: the first user's credentials go, the second user's are minted", async () => {
  const t = await setup();
  await t.provisioner.syncAll("connect", { force: false });
  await t.provisioner.clearAll("account_switch");
  expect(t.live()).toEqual([]);
  const grace = t.gw.user("grace");
  t.state.identity = { sub: grace.id, email: "grace@example.com" };
  await t.provisioner.syncAll("sign_in", { force: true });
  const status = await t.locations[0]?.client.gatewayStatus();
  expect(status).toMatchObject({ configured: true, userId: grace.id });
  expect(t.gw.store.listGatewayTokens({ userId: grace.id }).length).toBe(2);
  expect(
    t.tracked.some(
      ([name, p]) =>
        name === "gateway_credential_cleared" &&
        (p as { reason: string }).reason === "account_switch",
    ),
  ).toBe(true);
  // A daemon that was not connected at the sign-out holds the first user's: the next connect overwrites it.
  await t.provisioner.connected(t.locations[1] as ConnectedLocation);
  expect(await t.locations[1]?.client.gatewayStatus()).toMatchObject({ userId: grace.id });
});

test("a slow daemon does not hold the sign-out back", async () => {
  const t = await setup();
  const slow = {
    id: "slow",
    kind: "remote",
    name: "slow",
    client: { gatewayClear: () => new Promise(() => {}) },
  } as unknown as ConnectedLocation;
  t.locations.push(slow);
  const quick = new GatewayProvisioner({
    baseUrl: () => t.gw.baseUrl,
    tokenFor: t.gw.tokenFor(() => t.state.identity?.sub),
    accountIdentity: () => t.state.identity,
    isOnline: () => true,
    locations: () => [slow],
    track: (name, props) => t.tracked.push([name, props]),
    clearTimeoutMs: 50,
  });
  const started = Date.now();
  await quick.clearAll("sign_out");
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(t.tracked.at(-1)).toEqual([
    "gateway_credential_cleared",
    { location: "remote", reason: "sign_out", daemon_cleared: false, server_revoked: false },
  ]);
});

test("syncLocation forces a fresh token for one location with auto_heal trigger", async () => {
  const t = await setup();
  await t.provisioner.syncAll("connect", { force: false });
  const localBefore = (readStored(t.local.file) as { token: string }).token;
  const remoteBefore = (readStored(t.remote.file) as { token: string }).token;

  const already = await t.provisioner.syncLocation("local", "manual", { force: false });
  expect(already).toBe("already_synced");
  expect((readStored(t.local.file) as { token: string }).token).toBe(localBefore);

  const healed = await t.provisioner.syncLocation("local", "auto_heal", { force: true });
  expect(healed).toBe("ok");
  const localAfter = (readStored(t.local.file) as { token: string }).token;
  const remoteAfter = (readStored(t.remote.file) as { token: string }).token;
  expect(localAfter).not.toBe(localBefore);
  expect(remoteAfter).toBe(remoteBefore);
  expect(syncedEvents(t.tracked).at(-1)).toEqual({
    location: "local",
    trigger: "auto_heal",
    result: "ok",
  });

  const missing = await t.provisioner.syncLocation("no-such-location", "manual", { force: true });
  expect(missing).toBe("failed");

  t.gw.store.setUserStatus(t.ada.id, "disabled");
  const disabled = await t.provisioner.syncLocation("local", "auto_heal", { force: true });
  expect(disabled).toBe("unauthorized");
  expect(t.state.unauthorized).toBe(1);
});

test("migrating from legacy bare cycle@local mints per-install label and revokes old cycle@local token", async () => {
  const gw = gateway();
  const ada = gw.user("ada");
  const local = await daemon("legacy-local");
  const loc: ConnectedLocation = {
    id: "local",
    kind: "local",
    name: "This computer",
    client: local.client,
  };

  // Older version provisioned the bare `cycle@local` label.
  const oldProvisioner = new GatewayProvisioner({
    baseUrl: () => gw.baseUrl,
    tokenFor: gw.tokenFor(() => ada.id),
    accountIdentity: () => ({ sub: ada.id, email: "ada@example.com" }),
    isOnline: () => true,
    locations: () => [loc],
    timeoutMs: 3_000,
  });
  expect(await oldProvisioner.connected(loc)).toBe("ok");
  const legacyToken = (readStored(local.file) as { token: string }).token;
  expect((await local.client.gatewayStatus()).label).toBe("cycle@local");

  // Upgraded app connects with a per-install localId: migrates and revokes legacy `cycle@local`.
  const upgraded = new GatewayProvisioner({
    baseUrl: () => gw.baseUrl,
    tokenFor: gw.tokenFor(() => ada.id),
    accountIdentity: () => ({ sub: ada.id, email: "ada@example.com" }),
    isOnline: () => true,
    locations: () => [loc],
    localId: "install-mac-upgraded",
    timeoutMs: 3_000,
  });
  expect(await upgraded.connected(loc)).toBe("ok");

  const nextStatus = await local.client.gatewayStatus();
  expect(nextStatus.label).toBe(labelOf(loc, "install-mac-upgraded"));
  const nextToken = (readStored(local.file) as { token: string }).token;
  expect(nextToken).not.toBe(legacyToken);

  // Old bare `cycle@local` token must be revoked on cloud/gateway; new token works.
  const me = (token: string) =>
    fetch(`${gw.baseUrl}/v1/me`, { headers: { authorization: `Bearer ${token}` } });
  expect((await me(legacyToken)).status).toBe(401);
  expect((await me(nextToken)).status).toBe(200);
  expect(
    gw.store.listGatewayTokens({ userId: ada.id, includeRevoked: false }).map((t) => t.label),
  ).toEqual([labelOf(loc, "install-mac-upgraded")]);

  // Connecting again after migration mints nothing.
  const before = gw.store.listGatewayTokens({ userId: ada.id, includeRevoked: true }).length;
  expect(await upgraded.connected(loc)).toBe("already_synced");
  expect(gw.store.listGatewayTokens({ userId: ada.id, includeRevoked: true }).length).toBe(before);
});

test("forced first sync on a legacy bare cycle@local daemon revokes the old token, and transient cleanup failures retry", async () => {
  const gw = gateway();
  const ada = gw.user("ada");
  const local = await daemon("legacy-local-forced");
  const loc: ConnectedLocation = {
    id: "local",
    kind: "local",
    name: "This computer",
    client: local.client,
  };

  // Older version provisioned bare `cycle@local`.
  const oldProvisioner = new GatewayProvisioner({
    baseUrl: () => gw.baseUrl,
    tokenFor: gw.tokenFor(() => ada.id),
    accountIdentity: () => ({ sub: ada.id, email: "ada@example.com" }),
    isOnline: () => true,
    locations: () => [loc],
    timeoutMs: 3_000,
  });
  expect(await oldProvisioner.connected(loc)).toBe("ok");
  const legacyToken = (readStored(local.file) as { token: string }).token;
  expect((await local.client.gatewayStatus()).label).toBe("cycle@local");

  // Upgraded app performs a forced first sync (e.g. sign_in / Reconnect / auto_heal), with GET /v1/tokens failing once.
  let failListOnce = true;
  const flakyFetch: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (failListOnce && url.endsWith("/v1/tokens") && (init?.method ?? "GET") === "GET") {
        failListOnce = false;
        return new Response("upstream unavailable", { status: 503 });
      }
      return fetch(input, init);
    },
    { preconnect: fetch.preconnect },
  );
  const upgraded = new GatewayProvisioner({
    baseUrl: () => gw.baseUrl,
    tokenFor: gw.tokenFor(() => ada.id),
    accountIdentity: () => ({ sub: ada.id, email: "ada@example.com" }),
    isOnline: () => true,
    locations: () => [loc],
    localId: "install-mac-forced",
    fetch: flakyFetch,
    timeoutMs: 3_000,
  });

  // Forced sync migrates the daemon label even though force=true, while GET /v1/tokens transiently fails.
  expect(await upgraded.syncLocation("local", "sign_in", { force: true })).toBe("ok");
  expect((await local.client.gatewayStatus()).label).toBe(labelOf(loc, "install-mac-forced"));

  const me = (token: string) =>
    fetch(`${gw.baseUrl}/v1/me`, { headers: { authorization: `Bearer ${token}` } });
  // Legacy token is still alive because GET /v1/tokens failed on the first attempt.
  expect((await me(legacyToken)).status).toBe(200);

  // Next connect retries the pending legacy cleanup without minting another token and revokes bare `cycle@local`.
  const mintedCount = gw.store.listGatewayTokens({ userId: ada.id, includeRevoked: true }).length;
  expect(await upgraded.connected(loc)).toBe("already_synced");
  expect(gw.store.listGatewayTokens({ userId: ada.id, includeRevoked: true }).length).toBe(
    mintedCount,
  );
  expect((await me(legacyToken)).status).toBe(401);
  expect(
    gw.store.listGatewayTokens({ userId: ada.id, includeRevoked: false }).map((t) => t.label),
  ).toEqual([labelOf(loc, "install-mac-forced")]);
});

test("two desktops sharing one remote daemon do not re-mint on reconnect", async () => {
  const gw = gateway();
  const ada = gw.user("ada");
  const remote = await daemon("shared-remote");
  const locDesktopA: ConnectedLocation = {
    id: "ssh-desktop-a-111111",
    kind: "remote",
    name: "Shared Box",
    client: remote.client,
  };
  const locDesktopB: ConnectedLocation = {
    id: "ssh-desktop-b-222222",
    kind: "remote",
    name: "Shared Box",
    client: remote.client,
  };
  const makeProvisioner = (loc: ConnectedLocation) =>
    new GatewayProvisioner({
      baseUrl: () => gw.baseUrl,
      tokenFor: gw.tokenFor(() => ada.id),
      accountIdentity: () => ({ sub: ada.id, email: "ada@example.com" }),
      isOnline: () => true,
      locations: () => [loc],
      localId: `install-${loc.id}`,
      timeoutMs: 3_000,
    });
  const provA = makeProvisioner(locDesktopA);
  const provB = makeProvisioner(locDesktopB);

  expect(await provA.connected(locDesktopA)).toBe("ok");
  const tokenAfterA = (readStored(remote.file) as { token: string }).token;
  const totalAfterA = gw.store.listGatewayTokens({ userId: ada.id, includeRevoked: true }).length;

  // Desktop B has a different remote location id/label, yet sees same userId + baseUrl -> already_synced!
  expect(await provB.connected(locDesktopB)).toBe("already_synced");
  expect(await provA.connected(locDesktopA)).toBe("already_synced");
  expect(gw.store.listGatewayTokens({ userId: ada.id, includeRevoked: true }).length).toBe(
    totalAfterA,
  );
  expect((readStored(remote.file) as { token: string }).token).toBe(tokenAfterA);
});

test("readOrCreateLocalId creates, reads, handles concurrent race, and falls back deterministically when unwritable", async () => {
  const installDir = join(dir, "install-a");
  await Bun.write(join(installDir, ".keep"), "");
  const created = await readOrCreateLocalId(installDir);
  expect(created).toMatch(/^[a-f0-9]{16}$/);
  expect(statSync(join(installDir, "install-id")).mode & 0o777).toBe(0o600);
  // Subsequent read returns the exact same id.
  expect(await readOrCreateLocalId(installDir)).toBe(created);

  // Concurrent creation race: every caller observes the winning id.
  const raceDir = join(dir, "install-race");
  await Bun.write(join(raceDir, ".keep"), "");
  const raced = await Promise.all([
    readOrCreateLocalId(raceDir),
    readOrCreateLocalId(raceDir),
    readOrCreateLocalId(raceDir),
    readOrCreateLocalId(raceDir),
  ]);
  expect(new Set(raced).size).toBe(1);
  expect(raced[0]).toMatch(/^[a-f0-9]{16}$/);

  // Unwritable userData path (a regular file instead of a directory) falls back deterministically.
  const notADir = join(dir, "not-a-dir");
  await Bun.write(notADir, "file");
  const fallback1 = await readOrCreateLocalId(notADir);
  const fallback2 = await readOrCreateLocalId(notADir);
  expect(fallback1).toMatch(/^[a-f0-9]{64}$/);
  expect(fallback2).toBe(fallback1);
});

test("a daemon reconnecting while signed out has its stale gateway.json cleared and team status disconnected", async () => {
  const t = await setup();
  const [local, remote] = t.locations as [ConnectedLocation, ConnectedLocation];
  await Promise.all([t.provisioner.connected(local), t.provisioner.connected(remote)]);
  expect(hasStored(t.local.file)).toBe(true);
  expect(hasStored(t.remote.file)).toBe(true);

  // Remote daemon is temporarily disconnected during sign-out so clearAll reaches only local.
  t.locations.splice(1, 1);
  await t.provisioner.clearAll("sign_out");
  t.state.identity = undefined;
  expect(hasStored(t.local.file)).toBe(false);
  expect(hasStored(t.remote.file)).toBe(true);

  // Remote daemon reconnects while nobody is signed in: its stale gateway.json must be cleared.
  t.locations.push(remote);
  expect(await t.provisioner.connected(remote)).toBe("signed_out");
  expect(hasStored(t.remote.file)).toBe(false);
  expect(await remote.client.gatewayStatus()).toEqual({ configured: false });
  expect((await remote.client.teamStatus()).state).toBe("disconnected");
  expect(t.tracked.at(-1)).toEqual([
    "gateway_credential_cleared",
    { location: "remote", reason: "sign_out", daemon_cleared: true, server_revoked: false },
  ]);

  // Reconnecting again when already cleared is a quiet no-op without emitting another clear event.
  const eventsBefore = t.tracked.length;
  expect(await t.provisioner.connected(remote)).toBe("signed_out");
  expect(t.tracked.length).toBe(eventsBefore);
});

test("forced local sync continues minting when the legacy-label gatewayStatus probe fails transiently", async () => {
  const gw = gateway();
  const ada = gw.user("ada");
  const local = await daemon("forced-probe-fail");
  let statusCalls = 0;
  const wrappedClient = Object.assign(
    Object.create(Object.getPrototypeOf(local.client)),
    local.client,
    {
      gatewayStatus: async () => {
        statusCalls++;
        throw new Error("transient status rpc error");
      },
      gatewaySet: (params: Parameters<typeof local.client.gatewaySet>[0]) =>
        local.client.gatewaySet(params),
    },
  ) as typeof local.client;
  const loc: ConnectedLocation = {
    id: "local",
    kind: "local",
    name: "This computer",
    client: wrappedClient,
  };
  const provisioner = new GatewayProvisioner({
    baseUrl: () => gw.baseUrl,
    tokenFor: gw.tokenFor(() => ada.id),
    accountIdentity: () => ({ sub: ada.id, email: "ada@example.com" }),
    isOnline: () => true,
    locations: () => [loc],
    localId: "install-mac-flaky",
    timeoutMs: 3_000,
  });

  expect(await provisioner.syncLocation("local", "auto_heal", { force: true })).toBe("ok");
  expect(statusCalls).toBe(1);
  expect(hasStored(local.file)).toBe(true);
  expect((await local.client.gatewayStatus()).label).toBe(labelOf(loc, "install-mac-flaky"));
});

test("issuer mismatch fails GatewayProvisioner before sending any Authorization header or leaking tokens", async () => {
  const idp = await startMockIdp();
  cleanup.push(() => idp.close());
  const store = fileAccountStore(join(dir, "account.json"));
  const account = new Account({
    client: { issuer: idp.issuer, clientId: idp.clientId },
    store,
    open: async (url) => {
      void idp.browse(url);
    },
  });
  cleanup.push(() => account.close());
  await account.start();
  await account.signIn();
  const validAccessToken = await account.tokenFor(idp.issuer);

  const received: { url: string; auth: string | null }[] = [];
  const sink = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      received.push({ url: request.url, auth: request.headers.get("authorization") });
      return new Response("unexpected", { status: 401 });
    },
  });
  cleanup.push(() => sink.stop(true));

  const local = await daemon("issuer-mismatch");
  const loc: ConnectedLocation = {
    id: "local",
    kind: "local",
    name: "This computer",
    client: local.client,
  };
  const tracked: [string, unknown][] = [];
  const logs: string[] = [];
  let fetchCalled = 0;
  const spyFetch: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      fetchCalled++;
      return fetch(input, init);
    },
    { preconnect: fetch.preconnect },
  );

  for (const wrongBaseUrl of [
    `http://127.0.0.1:${sink.port}/gateway`,
    `${idp.issuer}other-prefix`,
    "https://llm-portal.ops.shrimpdot.ai/api",
  ]) {
    const provisioner = createGatewayProvisionerForAccount(account, {
      baseUrl: () => wrongBaseUrl,
      locations: () => [loc],
      fetch: spyFetch,
      track: (name, props) => tracked.push([name, props]),
      log: (line) => logs.push(line),
      timeoutMs: 3_000,
    });
    expect(await provisioner.connected(loc)).toBe("failed");
    expect(provisioner.summary()).toEqual({
      state: "error",
      syncedLocations: 0,
      totalLocations: 1,
    });
  }

  expect(received).toEqual([]);
  expect(fetchCalled).toBe(0);
  expect(idp.stats.refreshed).toBe(0);
  expect(hasStored(local.file)).toBe(false);
  expect(tracked.every(([, props]) => (props as { result?: string }).result === "failed")).toBe(
    true,
  );
  const said = JSON.stringify({ tracked, logs });
  expect(said).not.toContain(validAccessToken);
  expect(said).not.toContain("ada@example.com");

  // Also verify clearAll never sends an Authorization header to a mismatched target URL.
  const gw = gateway();
  const ada = gw.user("ada");
  let activeBaseUrl = gw.baseUrl;
  const clearLogs: string[] = [];
  const clearTracked: [string, unknown][] = [];
  const clearProvisioner = new GatewayProvisioner({
    baseUrl: () => activeBaseUrl,
    tokenFor: gw.tokenFor(() => ada.id),
    accountIdentity: () => ({ sub: ada.id, email: "ada@example.com" }),
    isOnline: () => true,
    locations: () => [loc],
    track: (name, props) => clearTracked.push([name, props]),
    log: (line) => clearLogs.push(line),
    timeoutMs: 3_000,
  });
  expect(await clearProvisioner.connected(loc)).toBe("ok");
  expect(hasStored(local.file)).toBe(true);
  activeBaseUrl = `http://127.0.0.1:${sink.port}/gateway`;
  await clearProvisioner.clearAll("sign_out");
  expect(hasStored(local.file)).toBe(false);
  expect(received).toEqual([]);
  expect(clearLogs.some((line) => line.includes("IssuerMismatchError"))).toBe(true);
  expect(clearTracked.at(-1)).toEqual([
    "gateway_credential_cleared",
    { location: "local", reason: "sign_out", daemon_cleared: true, server_revoked: false },
  ]);
});

test("createGatewayProvisionerForAccount normalizes trailing slashes and blocks bare accessToken bypass in main", async () => {
  const gw = gateway();
  const ada = gw.user("ada");
  const local = await daemon("slash-normalized");
  const loc: ConnectedLocation = {
    id: "local",
    kind: "local",
    name: "This computer",
    client: local.client,
  };

  // Account client issuer has a trailing slash while GatewayProvisioner strips trailing slashes when minting.
  const accountStub = {
    client: () => ({ issuer: `${gw.baseUrl}/`, clientId: "cycle-desktop" }),
    tokenFor: gw.tokenFor(() => ada.id),
    identity: () => ({ sub: ada.id, email: "ada@example.com" }),
    status: () => ({
      state: "signed-in" as const,
      open: true,
      signingIn: false,
      user: { name: "Ada", email: "ada@example.com" },
    }),
    renewNow: async () => {
      throw new Error("should not renew");
    },
  };
  const provisioner = createGatewayProvisionerForAccount(accountStub, {
    locations: () => [loc],
    timeoutMs: 3_000,
  });
  expect(await provisioner.connected(loc)).toBe("ok");
  expect(hasStored(local.file)).toBe(true);

  // Main-process wiring invariant: Account has no bare accessToken, and app.ts wires GatewayProvisioner via tokenFor.
  const appSource = readFileSync(new URL("../src/main/app.ts", import.meta.url), "utf8");
  const accountSource = readFileSync(new URL("../src/main/account.ts", import.meta.url), "utf8");
  expect(accountSource).not.toMatch(/\baccessToken\s*\(/);
  expect(appSource).not.toMatch(/\baccessToken\s*\(/);
  expect(appSource).toContain("createGatewayProvisionerForAccount(account,");
  expect(appSource).not.toMatch(/\bnew\s+GatewayProvisioner\s*\(/);
});
