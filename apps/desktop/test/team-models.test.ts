// Team models orchestration (CYC-586): RenewalGuard 10-minute anti-loop protection, _cycle/gateway_auth_needed
// self-healing, manual reconnect/refresh, and end-to-end loop against the real cloud/gateway handler (with mock
// Bifrost) and a real daemon over a unix socket.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connectUnix } from "@cycle/client";
import { CycleDb, Daemon, listenUnix } from "@cycle/daemon";
import { SignInRequired } from "@cycle/oidc";
import type { TeamStatus } from "@cycle/protocol";
import { loadConfig } from "../../../cloud/gateway/src/config.ts";
import { generateSigningKey, signJwt } from "../../../cloud/gateway/src/keys.ts";
import { ACCESS_TOKEN_AUDIENCE } from "../../../cloud/gateway/src/oidc-broker.ts";
import { createGatewayHandler } from "../../../cloud/gateway/src/server.ts";
import { SqliteGatewayStore } from "../../../cloud/gateway/src/store/sqlite.ts";
import { fakeAgent } from "../../daemon/test/fake-agent.ts";
import { IssuerMismatchError, normalizeIssuer } from "../src/main/account.ts";
import { GatewayProvisioner, type GatewayResult } from "../src/main/gateway-provisioner.ts";
import { ConnectionManager } from "../src/main/manager.ts";
import { LOCAL_LOCATION } from "../src/main/settings.ts";
import {
  RENEWAL_GUARD_WINDOW_MS,
  RenewalGuard,
  type TeamClient,
  TeamModelsManager,
} from "../src/main/team-models.ts";

const readGatewayToken = (dbFile: string): string => {
  const db = CycleDb.open(dirname(dbFile));
  try {
    const row = db.kvGet("gateway", "credential");
    if (!row) throw new Error("missing gateway credential");
    return (JSON.parse(row.valueJson) as { token: string }).token;
  } finally {
    db.close();
  }
};

const emptyStatus: TeamStatus = {
  state: "disconnected",
  sub: null,
  tokenId: null,
  label: null,
  reason: null,
  syncedAt: null,
  models: [],
};

const waitUntil = async (check: () => boolean | Promise<boolean>, timeoutMs = 4_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(15);
  }
  throw new Error("waitUntil timed out");
};

let dir: string;
let cleanup: (() => void | Promise<void>)[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cv1-team-"));
});

afterEach(async () => {
  for (const clean of cleanup.reverse()) await clean();
  cleanup = [];
  await rm(dir, { recursive: true, force: true });
});

// ---- RenewalGuard unit tests ----

test("RenewalGuard allows once per 10-minute window per location, then allows after window or reset", () => {
  let now = 1_000_000;
  const guard = new RenewalGuard(() => now);
  expect(RENEWAL_GUARD_WINDOW_MS).toBe(10 * 60_000);

  expect(guard.tryAcquire("local")).toBe(true);
  now += 5 * 60_000;
  expect(guard.tryAcquire("local")).toBe(false);
  // Different location is independent.
  expect(guard.tryAcquire("remote-1")).toBe(true);
  // Still within 10 minutes of first local acquisition (rejection did not extend window).
  now += 5 * 60_000 - 1;
  expect(guard.tryAcquire("local")).toBe(false);
  now += 1;
  expect(guard.tryAcquire("local")).toBe(true);

  // Manual reset clears only the named location.
  expect(guard.tryAcquire("local")).toBe(false);
  guard.reset("local");
  expect(guard.tryAcquire("local")).toBe(true);
  expect(guard.tryAcquire("remote-1")).toBe(false);

  // resetAll clears every location.
  guard.resetAll();
  expect(guard.tryAcquire("local")).toBe(true);
  expect(guard.tryAcquire("remote-1")).toBe(true);
});

// ---- TeamModelsManager unit tests ----

test("onAuthNeeded coalesces concurrent unauthorized heals, throttles repeats, and handles inference source", async () => {
  let now = 50_000;
  let syncCalls = 0;
  let releaseSync = () => {};
  const tracked: [string, Record<string, unknown>][] = [];
  const changed: string[] = [];
  let daemonStatus: TeamStatus = {
    ...emptyStatus,
    state: "connected",
    sub: "u1",
    label: "cycle@dev#1",
    models: [],
  };

  const client: TeamClient = {
    teamStatus: async () => daemonStatus,
    refreshTeamModels: async () => daemonStatus,
  };

  const manager = new TeamModelsManager({
    provisioner: {
      syncLocation: async (_locationId, _trigger, _options) => {
        syncCalls++;
        await new Promise<void>((resolve) => {
          releaseSync = resolve;
        });
        return "ok";
      },
    },
    renewAccount: async () => {},
    clientOf: () => client,
    kindOf: () => "remote",
    track: (name, props) => tracked.push([name, props as Record<string, unknown>]),
    changed: (id) => changed.push(id),
    log: () => {},
    now: () => now,
  });

  // Two overlapping notifications coalesce into a single heal without tripping the guard.
  const first = manager.onAuthNeeded("remote-1", { reason: "unauthorized", source: "inference" });
  const duplicate = manager.onAuthNeeded("remote-1", {
    reason: "unauthorized",
    source: "inference",
  });
  releaseSync();
  await Promise.all([first, duplicate]);
  expect(syncCalls).toBe(1);
  expect(tracked).toEqual([
    ["team_models_healed", { result: "ok", trigger: "inference", location: "remote" }],
  ]);

  // A second failure within 10 minutes trips RenewalGuard when daemon reports error/unauthorized.
  now += 60_000;
  daemonStatus = { ...emptyStatus, state: "error", reason: "unauthorized" };
  await manager.onAuthNeeded("remote-1", { reason: "unauthorized", source: "inference" });
  expect(syncCalls).toBe(1);
  expect(changed).toEqual(["remote-1"]);
  expect(tracked.at(-1)).toEqual([
    "team_models_healed",
    { result: "throttled", trigger: "inference", location: "remote" },
  ]);
  expect(await manager.status("remote-1")).toMatchObject({
    state: "error",
    reason: "renewal_throttled",
  });

  // Throttled override applies ONLY when daemon reason is unauthorized; other states/reasons pass through.
  daemonStatus = { ...emptyStatus, state: "connecting", reason: null };
  expect(await manager.status("remote-1")).toMatchObject({ state: "connecting", reason: null });
  daemonStatus = { ...emptyStatus, state: "error", reason: "unreachable" };
  expect(await manager.status("remote-1")).toMatchObject({ state: "error", reason: "unreachable" });
  daemonStatus = { ...emptyStatus, state: "error", reason: "account_disabled" };
  expect(await manager.status("remote-1")).toMatchObject({
    state: "error",
    reason: "account_disabled",
  });
  daemonStatus = { ...emptyStatus, state: "error", reason: "unauthorized" };
  expect(await manager.status("remote-1")).toMatchObject({
    state: "error",
    reason: "renewal_throttled",
  });

  // Once daemon reports connected again, status() clears the stale throttled override.
  daemonStatus = {
    ...emptyStatus,
    state: "connected",
    sub: "u1",
    label: "cycle@dev#1",
    models: [],
  };
  expect(await manager.status("remote-1")).toMatchObject({
    state: "connected",
    reason: null,
  });
  // After clearing, even a subsequent unauthorized status does not resurrect renewal_throttled.
  daemonStatus = { ...emptyStatus, state: "error", reason: "unauthorized" };
  expect(await manager.status("remote-1")).toMatchObject({
    state: "error",
    reason: "unauthorized",
  });
});

test("failed refresh/reconnect does not override later daemon statuses, and signed_out maps to disconnected", async () => {
  let daemonStatus: TeamStatus = { ...emptyStatus, state: "error", reason: "unauthorized" };
  let syncResult: GatewayResult = "offline";
  let refreshError: Error | undefined;
  const client: TeamClient = {
    teamStatus: async () => daemonStatus,
    refreshTeamModels: async () => {
      if (refreshError) throw refreshError;
      return daemonStatus;
    },
  };
  const manager = new TeamModelsManager({
    provisioner: { syncLocation: async () => syncResult },
    renewAccount: async () => {},
    clientOf: () => client,
    kindOf: () => "remote",
    track: () => {},
    log: () => {},
  });

  // 1. A failed refresh RPC returns error/other, but does NOT poison subsequent status() reads
  //    (e.g. another client cleared gateway -> disconnected, or daemon reports budget_exceeded).
  refreshError = new Error("Request timed out");
  expect(await manager.refresh("r1")).toMatchObject({ state: "error", reason: "other" });
  daemonStatus = { ...emptyStatus, state: "disconnected", reason: null };
  expect(await manager.status("r1")).toMatchObject({ state: "disconnected", reason: null });
  daemonStatus = { ...emptyStatus, state: "error", reason: "budget_exceeded" };
  expect(await manager.status("r1")).toMatchObject({ state: "error", reason: "budget_exceeded" });

  // 2. RPC disconnect on reconnect refresh maps to "other".
  syncResult = "ok";
  refreshError = new Error("Not connected to the daemon");
  expect(await manager.reconnect("r1")).toMatchObject({ state: "error", reason: "other" });

  // 3. Reconnect while signed out returns disconnected (sign-in hint), not unauthorized.
  syncResult = "signed_out";
  refreshError = undefined;
  expect(await manager.reconnect("r1")).toMatchObject({ state: "disconnected", reason: null });
});

test("failed auto_heal records failed analytics and releases guard; manual reconnect maps provisioner errors", async () => {
  let now = 10_000;
  let nextResult: GatewayResult = "offline";
  const tracked: [string, Record<string, unknown>][] = [];
  const changed: string[] = [];
  const client: TeamClient = {
    teamStatus: async () => emptyStatus,
    refreshTeamModels: async () => emptyStatus,
  };

  const manager = new TeamModelsManager({
    provisioner: {
      syncLocation: async () => nextResult,
    },
    renewAccount: async () => {},
    clientOf: () => client,
    kindOf: () => "local",
    track: (name, props) => tracked.push([name, props as Record<string, unknown>]),
    changed: (id) => changed.push(id),
    log: () => {},
    now: () => now,
  });

  // Offline / failed auto_heal must NOT consume the 10-minute RenewalGuard window.
  await manager.onAuthNeeded("local", { reason: "unauthorized", source: "refresh" });
  expect(tracked.at(-1)).toEqual([
    "team_models_healed",
    { result: "failed", trigger: "refresh", location: "local" },
  ]);

  // Once back online within 10 minutes, the real heal succeeds instead of showing renewal_throttled.
  now += 1_000;
  nextResult = "ok";
  await manager.onAuthNeeded("local", { reason: "unauthorized", source: "refresh" });
  expect(tracked.at(-1)).toEqual([
    "team_models_healed",
    { result: "ok", trigger: "refresh", location: "local" },
  ]);

  // Only AFTER a real mint succeeded does a repeat within 10 minutes trip RenewalGuard.
  now += 1_000;
  await manager.onAuthNeeded("local", { reason: "unauthorized", source: "refresh" });
  expect(tracked.at(-1)).toEqual([
    "team_models_healed",
    { result: "throttled", trigger: "refresh", location: "local" },
  ]);

  // Manual reconnect maps provisioner failure reasons and resets guard.
  nextResult = "offline";
  expect(await manager.reconnect("local")).toMatchObject({ state: "error", reason: "unreachable" });
  expect(tracked.at(-1)).toEqual([
    "team_models_synced",
    {
      result: "error",
      reason: "unreachable",
      trigger: "reconnect",
      location: "local",
      model_count: 0,
    },
  ]);

  nextResult = "unauthorized";
  expect(await manager.reconnect("local")).toMatchObject({
    state: "error",
    reason: "unauthorized",
  });

  nextResult = "failed";
  expect(await manager.reconnect("local")).toMatchObject({
    state: "error",
    reason: "gateway_error",
  });

  nextResult = "unsupported";
  expect(await manager.reconnect("local")).toMatchObject({ state: "disconnected", reason: null });
});

test("an older daemon (-32601) is quietly disconnected on status, refresh, and reconnect", async () => {
  const unsupported = Object.assign(new Error("Method not found"), { code: -32601 });
  const client: TeamClient = {
    teamStatus: async () => {
      throw unsupported;
    },
    refreshTeamModels: async () => {
      throw unsupported;
    },
  };
  const manager = new TeamModelsManager({
    provisioner: { syncLocation: async () => "ok" },
    renewAccount: async () => {},
    clientOf: () => client,
    kindOf: () => "remote",
    track: () => {},
    log: () => {},
  });
  expect((await manager.status("r1")).state).toBe("disconnected");
  expect((await manager.refresh("r1")).state).toBe("disconnected");
  expect((await manager.reconnect("r1")).state).toBe("disconnected");
});

// ---- End-to-end: Desktop (ConnectionManager + GatewayProvisioner + TeamModelsManager) + real cloud/gateway + real Daemon ----

const BIFROST_URL = "http://127.0.0.1:19999";

const startE2E = async () => {
  const store = new SqliteGatewayStore(":memory:");
  const key = generateSigningKey();
  let bifrostCalls = 0;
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
        CYCLE_GATEWAY_BIFROST_URL: BIFROST_URL,
      },
      { mkdir: false },
    ),
    store,
    key,
    fetch: async (input) => {
      const url = String(input);
      if (url.startsWith(`${BIFROST_URL}/v1/models`)) {
        bifrostCalls++;
        return Response.json({
          data: [
            {
              id: "deepseek/deepseek-chat",
              name: "DeepSeek Chat",
              owned_by: "deepseek",
              context_length: 128_000,
              max_output_tokens: 8_192,
            },
            {
              id: "openai/gpt-5.2",
              name: "GPT-5.2",
              owned_by: "openai",
              context_length: 256_000,
              max_output_tokens: 16_384,
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    },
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

  const ada = user("ada");
  const dataDir = join(dir, "local-daemon");
  const daemon = await Daemon.start({
    dataDir,
    agents: [fakeAgent().definition],
    teamAuthWaitTimeoutMs: 150,
  });
  const socket = join(dir, "local.sock");
  const unixServer = await listenUnix({
    path: socket,
    onConnection: ({ stream }) => void daemon.accept(stream),
  });

  const state = {
    now: 1_000_000,
    identity: { sub: ada.id, email: "ada@example.com" } as
      | { sub: string; email?: string }
      | undefined,
    online: true,
    renewAccountCalls: 0,
  };
  const tracked: [string, Record<string, unknown>][] = [];
  const logs: string[] = [];
  const teamEvents: string[] = [];

  let provisioner!: GatewayProvisioner;
  let team!: TeamModelsManager;

  const manager = new ConnectionManager({
    settings: { load: async () => [LOCAL_LOCATION], save: async () => {} },
    channelFor: () => async () => connectUnix(socket),
    emit: (event) => {
      if (event.type === "team") teamEvents.push(event.locationId);
    },
    connected: (location) => void provisioner.connected(location),
    gatewayAuthNeeded: (locationId, event) => void team.onAuthNeeded(locationId, event),
    track: (name, props) => tracked.push([name, props as Record<string, unknown>]),
  });

  provisioner = new GatewayProvisioner({
    baseUrl: () => baseUrl,
    tokenFor: async (expectedIssuer) => {
      if (normalizeIssuer(expectedIssuer) !== normalizeIssuer(baseUrl))
        throw new IssuerMismatchError();
      if (state.identity === undefined) throw new SignInRequired("Not signed in");
      return access(state.identity.sub);
    },
    accountIdentity: () => state.identity,
    isOnline: () => state.online,
    onUnauthorized: () => {
      state.renewAccountCalls++;
    },
    locations: () => manager.connectedLocations(),
    track: (name, props) => tracked.push([name, props as Record<string, unknown>]),
    log: (line) => logs.push(line),
    timeoutMs: 3_000,
  });

  team = new TeamModelsManager({
    provisioner,
    renewAccount: async () => {
      state.renewAccountCalls++;
    },
    ...manager.teamHost(),
    track: (name, props) => tracked.push([name, props as Record<string, unknown>]),
    changed: (locationId) => teamEvents.push(locationId),
    log: (line) => logs.push(line),
    now: () => state.now,
  });

  cleanup.push(async () => {
    await manager.close();
    unixServer.close();
    await daemon.close();
    await server.stop(true);
    store.close();
  });

  await manager.init();
  await manager.connect("local");

  const gatewayFile = join(dataDir, "cycle.db");
  const activeTokens = (userId = ada.id) =>
    store.listGatewayTokens({ userId, includeRevoked: false });
  const allTokens = (userId = ada.id) => store.listGatewayTokens({ userId, includeRevoked: true });

  return {
    store,
    key,
    baseUrl,
    ada,
    user,
    state,
    tracked,
    logs,
    teamEvents,
    manager,
    provisioner,
    team,
    gatewayFile,
    activeTokens,
    allTokens,
    bifrostCalls: () => bifrostCalls,
  };
};

test("E2E: sign-in provisions cyc_gw_, loads normalized catalog, heals 401 once, throttles repeat within 10m, and manual reconnect recovers", async () => {
  const t = await startE2E();

  // 1. Initial connect provisions cyc_gw_ and daemon loads team models without any 401.
  await waitUntil(async () => (await t.team.status("local")).state === "connected");
  const initial = await t.team.status("local");
  expect(initial).toMatchObject({
    state: "connected",
    sub: t.ada.id,
    tokenId: null,
    label: "cycle@local",
    reason: null,
  });
  expect(initial.models.map((m) => m.id).sort()).toEqual([
    "deepseek/deepseek-chat",
    "openai/gpt-5.2",
  ]);
  expect(existsSync(t.gatewayFile)).toBe(true);
  const firstToken = readGatewayToken(t.gatewayFile);
  expect(firstToken.startsWith("cyc_gw_")).toBe(true);

  // Manual refresh bypasses cloud catalog cache (?refresh=1) and tracks team_models_synced.
  const bifrostBefore = t.bifrostCalls();
  const refreshed = await t.team.refresh("local");
  expect(refreshed.state).toBe("connected");
  expect(t.bifrostCalls()).toBe(bifrostBefore + 1);
  expect(t.tracked.at(-1)).toEqual([
    "team_models_synced",
    {
      result: "ok",
      reason: "none",
      trigger: "refresh",
      location: "local",
      model_count: 2,
    },
  ]);

  // 2. Admin revokes the active cyc_gw_ token -> refresh hits 401 -> seamless auto_heal mints a fresh token and succeeds!
  const firstRow = t.activeTokens()[0];
  expect(firstRow).toBeDefined();
  t.store.revokeGatewayToken(firstRow?.id as number);

  const healedStatus = await t.team.refresh("local");
  expect(healedStatus.state).toBe("connected");
  expect(healedStatus.reason).toBeNull();
  const secondToken = readGatewayToken(t.gatewayFile);
  expect(secondToken).not.toBe(firstToken);
  expect(
    t.tracked.some(
      ([name, props]) =>
        name === "gateway_credential_synced" &&
        props.location === "local" &&
        props.trigger === "auto_heal" &&
        props.result === "ok",
    ),
  ).toBe(true);
  expect(
    t.tracked.some(
      ([name, props]) =>
        name === "team_models_healed" &&
        props.result === "ok" &&
        props.trigger === "refresh" &&
        props.location === "local",
    ),
  ).toBe(true);

  // 3. Second revocation within 10 minutes triggers RenewalGuard -> stops minting and marks renewal_throttled!
  t.state.now += 2 * 60_000;
  const secondRow = t.activeTokens()[0];
  expect(secondRow).toBeDefined();
  t.store.revokeGatewayToken(secondRow?.id as number);
  const tokensBeforeThrottle = t.allTokens().length;
  const teamEventsBeforeThrottle = t.teamEvents.length;

  const throttled = await t.team.refresh("local");
  expect(
    t.tracked.some(
      ([name, props]) => name === "team_models_healed" && props.result === "throttled",
    ),
  ).toBe(true);
  expect(t.allTokens().length).toBe(tokensBeforeThrottle);
  expect(t.teamEvents.length).toBeGreaterThan(teamEventsBeforeThrottle);
  expect(throttled).toMatchObject({
    state: "error",
    reason: "renewal_throttled",
  });
  expect(await t.team.status("local")).toMatchObject({
    state: "error",
    reason: "renewal_throttled",
  });

  // 4. Manual reconnect clears RenewalGuard, mints a fresh token, and recovers cleanly.
  const reconnected = await t.team.reconnect("local");
  expect(reconnected.state).toBe("connected");
  expect(reconnected.reason).toBeNull();
  expect(reconnected.models).toHaveLength(2);
  expect(await t.team.status("local")).toMatchObject({
    state: "connected",
    reason: null,
  });
  const thirdToken = readGatewayToken(t.gatewayFile);
  expect(thirdToken).not.toBe(secondToken);

  // Verify no sensitive data leaked into analytics events or logs.
  const emitted = JSON.stringify({ tracked: t.tracked, logs: t.logs });
  for (const secret of [firstToken, secondToken, thirdToken, t.baseUrl, "ada@example.com"]) {
    expect(emitted).not.toContain(secret);
  }
  expect(emitted).not.toContain("deepseek/deepseek-chat");
  expect(emitted).not.toContain("openai/gpt-5.2");
});

test("E2E: disabled account triggers account_disabled fast fuse without minting; sign-out and account switch clear and reload", async () => {
  const t = await startE2E();
  await waitUntil(async () => (await t.team.status("local")).state === "connected");

  // Disable user on cloud/gateway -> 403 account_disabled -> clears catalog, calls renewAccount, mints nothing.
  t.store.setUserStatus(t.ada.id, "disabled");
  const tokensBeforeDisable = t.allTokens().length;
  const disabled = await t.team.refresh("local");
  expect(disabled).toMatchObject({
    state: "error",
    reason: "account_disabled",
    models: [],
  });
  await waitUntil(() =>
    t.tracked.some(
      ([name, props]) => name === "team_models_healed" && props.result === "account_disabled",
    ),
  );
  expect(t.state.renewAccountCalls).toBe(1);
  expect(t.allTokens().length).toBe(tokensBeforeDisable);

  // Sign out clears gateway.json and daemon team catalog.
  t.team.resetGuard();
  await t.provisioner.clearAll("sign_out");
  await waitUntil(async () => (await t.team.status("local")).state === "disconnected");
  expect(await t.team.status("local")).toMatchObject({
    state: "disconnected",
    sub: null,
    label: null,
    models: [],
  });

  // Switch to another user (grace) -> syncAll provisions new credential and loads catalog.
  const grace = t.user("grace");
  t.state.identity = { sub: grace.id, email: "grace@example.com" };
  t.team.resetGuard();
  await t.provisioner.syncAll("sign_in", { force: true });
  await waitUntil(
    async () =>
      (await t.team.status("local")).state === "connected" &&
      (await t.team.status("local")).sub === grace.id,
  );
  expect(await t.team.status("local")).toMatchObject({
    state: "connected",
    sub: grace.id,
    reason: null,
  });
});

test("E2E: daemon starting with a revoked token heals automatically when desktop connects", async () => {
  const t = await startE2E();
  await waitUntil(async () => (await t.team.status("local")).state === "connected");
  const revokedToken = readGatewayToken(t.gatewayFile);
  const firstRow = t.activeTokens()[0];
  expect(firstRow).toBeDefined();

  // Disconnect desktop, revoke the token while desktop is away, and restart a fresh daemon on the same dataDir.
  await t.manager.disconnect("local");
  t.store.revokeGatewayToken(firstRow?.id as number);

  const restartedDataDir = join(dir, "local-daemon");
  const freshDaemon = await Daemon.start({
    dataDir: restartedDataDir,
    agents: [fakeAgent().definition],
  });
  const freshSocket = join(dir, "local-restarted.sock");
  const freshUnixServer = await listenUnix({
    path: freshSocket,
    onConnection: ({ stream }) => void freshDaemon.accept(stream),
  });
  cleanup.push(async () => {
    freshUnixServer.close();
    await freshDaemon.close();
  });

  // Give the headless daemon a moment to hit 401 and fail fast without any connected client.
  await Bun.sleep(150);

  let provisioner2!: GatewayProvisioner;
  let team2!: TeamModelsManager;
  const tracked2: [string, Record<string, unknown>][] = [];
  const manager2 = new ConnectionManager({
    settings: { load: async () => [LOCAL_LOCATION], save: async () => {} },
    channelFor: () => async () => connectUnix(freshSocket),
    emit: () => {},
    connected: (location) => {
      void (async () => {
        const result = await provisioner2.connected(location);
        if (result === "already_synced") await team2.onConnected(location.id);
      })();
    },
    gatewayAuthNeeded: (locationId, event) => void team2.onAuthNeeded(locationId, event),
    track: (name, props) => tracked2.push([name, props as Record<string, unknown>]),
  });
  provisioner2 = new GatewayProvisioner({
    baseUrl: () => t.baseUrl,
    tokenFor: async (expectedIssuer) => {
      if (normalizeIssuer(expectedIssuer) !== normalizeIssuer(t.baseUrl))
        throw new IssuerMismatchError();
      const iat = Math.floor(Date.now() / 1000);
      return signJwt(t.key, {
        iss: t.baseUrl,
        sub: t.ada.id,
        aud: ACCESS_TOKEN_AUDIENCE,
        typ: "access",
        iat,
        exp: iat + 3600,
      });
    },
    accountIdentity: () => t.state.identity,
    isOnline: () => true,
    locations: () => manager2.connectedLocations(),
    track: (name, props) => tracked2.push([name, props as Record<string, unknown>]),
    timeoutMs: 3_000,
  });
  team2 = new TeamModelsManager({
    provisioner: provisioner2,
    renewAccount: async () => {},
    ...manager2.teamHost(),
    track: (name, props) => tracked2.push([name, props as Record<string, unknown>]),
    log: () => {},
  });
  cleanup.push(async () => {
    await manager2.close();
  });

  await manager2.init();
  await manager2.connect("local");

  await waitUntil(async () => (await team2.status("local")).state === "connected");
  const healedToken = readGatewayToken(t.gatewayFile);
  expect(healedToken).not.toBe(revokedToken);
  expect(
    tracked2.some(
      ([name, props]) =>
        name === "team_models_healed" && props.result === "ok" && props.trigger === "refresh",
    ),
  ).toBe(true);
});
