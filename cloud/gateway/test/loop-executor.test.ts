import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, ExecutorClient, executorReposDir } from "@cycle/daemon";
import {
  DaemonSessions,
  daemonWorkspace,
  deliveryRepoParentDir,
  initDeliveryRepo,
  runCommand,
} from "@cycle/loop";
import { loadConfig } from "../src/config.ts";
import { generateSigningKey, signJwt } from "../src/keys.ts";
import {
  EXECUTOR_BACKPRESSURE_LIMIT_BYTES,
  EXECUTOR_MAX_PAYLOAD_BYTES,
} from "../src/loop-executor.ts";
import { ACCESS_TOKEN_AUDIENCE, sha256Hex } from "../src/oidc-broker.ts";
import { createGatewayApp } from "../src/server.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";
import { EXECUTOR_TOKEN_SCOPE } from "../src/tokens.ts";

const temps: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

const makeTempDir = (prefix = "gw-loop-exec-") => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
};

const git = (cwd: string, ...args: string[]) => {
  const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
};

const waitUntil = async (fn: () => boolean, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await Bun.sleep(25);
  }
  throw new Error("timed out waiting for condition");
};

const mcpCall = async (
  baseUrl: string,
  token: string,
  toolName: string,
  args: Record<string, unknown> = {},
) => {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const body = (await res.json()) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  return JSON.parse(body.result.content[0]?.text ?? "{}") as Record<string, unknown>;
};

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("WSS /loop/executor auth, revocation, and end-to-end daemon drive", () => {
  test("only accepts unrevoked loop:executor token of active admin and closes immediately on revoke or admin disable", async () => {
    const dataDir = makeTempDir();
    const store = new SqliteGatewayStore(":memory:");
    const key = generateSigningKey();
    const config = loadConfig(
      {
        CYCLE_GATEWAY_BASE_URL: "http://127.0.0.1:0/gateway",
        CYCLE_GATEWAY_DATA_DIR: dataDir,
        CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://auth.test/application/o/cycle-gateway/",
        CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
        CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "secret",
      },
      { mkdir: true },
    );

    const app = await createGatewayApp({
      config,
      store,
      key,
      executorHeartbeatMs: 50,
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: app.fetch,
      websocket: app.websocket,
    });
    cleanups.push(async () => {
      await app.close();
      server.stop(true);
      store.close();
    });

    const httpBase = `http://127.0.0.1:${server.port}/gateway`;
    const wsUrl = `ws://127.0.0.1:${server.port}/gateway/loop/executor`;

    const admin1 = store.upsertIdentityUser({
      provider: "authentik",
      subject: "admin-1",
      email: "admin1@example.com",
      name: "Admin One",
      adminEmails: ["admin1@example.com", "admin2@example.com"],
    });
    const admin2 = store.upsertIdentityUser({
      provider: "authentik",
      subject: "admin-2",
      email: "admin2@example.com",
      name: "Admin Two",
      adminEmails: ["admin1@example.com", "admin2@example.com"],
    });
    const member = store.upsertIdentityUser({
      provider: "authentik",
      subject: "member-1",
      email: "member@example.com",
      name: "Member",
      adminEmails: ["admin1@example.com", "admin2@example.com"],
    });

    const adminToken = "cyc_gw_admin_plain";
    store.mintGatewayTokenReplacingLabel({
      userId: admin1.id,
      label: "admin-mcp",
      tokenHash: sha256Hex(adminToken),
      scopes: [],
    });
    const memberExecToken = "cyc_gw_member_exec";
    store.mintGatewayTokenReplacingLabel({
      userId: member.id,
      label: "member-exec",
      tokenHash: sha256Hex(memberExecToken),
      scopes: [EXECUTOR_TOKEN_SCOPE],
    });
    const revokedExecToken = "cyc_gw_revoked_exec";
    const { token: revokedRec } = store.mintGatewayTokenReplacingLabel({
      userId: admin1.id,
      label: "revoked-exec",
      tokenHash: sha256Hex(revokedExecToken),
      scopes: [EXECUTOR_TOKEN_SCOPE],
    });
    store.revokeGatewayToken(revokedRec.id);

    const sessionJwt = signJwt(key, {
      iss: config.baseUrl,
      aud: ACCESS_TOKEN_AUDIENCE,
      sub: admin1.id,
      typ: "access",
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    // 1. Handshake rejections (HTTP status before upgrade)
    expect((await fetch(`${httpBase}/loop/executor`)).status).toBe(401);
    expect(
      (
        await fetch(`${httpBase}/loop/executor`, {
          headers: { authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${httpBase}/loop/executor`, {
          headers: { authorization: `Bearer ${sessionJwt}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${httpBase}/loop/executor`, {
          headers: { authorization: `Bearer ${memberExecToken}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${httpBase}/loop/executor`, {
          headers: { authorization: `Bearer ${revokedExecToken}` },
        })
      ).status,
    ).toBe(401);

    // 2. Mint valid executor token via admin MCP & connect
    const minted = (await mcpCall(httpBase, adminToken, "mint_executor_token", {
      label: "mac-mini-1",
    })) as { id: number; token: string };

    const ws1 = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${minted.token}` },
    } as unknown as string[]);
    const ws1Closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws1.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }));
    });
    await new Promise<void>((resolve, reject) => {
      ws1.addEventListener("open", () => resolve());
      ws1.addEventListener("error", () => reject(new Error("ws1 failed to open")));
    });

    // list_executors should report connected: true
    const listed = (await mcpCall(httpBase, adminToken, "list_executors")) as {
      executors: { id: number; connected: boolean; connectedAt?: string }[];
    };
    const entry = listed.executors.find((e) => e.id === minted.id);
    expect(entry?.connected).toBe(true);
    expect(typeof entry?.connectedAt).toBe("string");

    // 3. Revoke token -> immediate 4001 close
    await mcpCall(httpBase, adminToken, "revoke_token", { tokenId: minted.id });
    const close1 = await ws1Closed;
    expect(close1.code).toBe(4001);
    expect(close1.reason).toBe("revoked");

    // 4. Connect with admin2's executor token, then disable admin2 -> immediate 4001 close
    const admin2ExecToken = "cyc_gw_admin2_exec";
    store.mintGatewayTokenReplacingLabel({
      userId: admin2.id,
      label: "mac-mini-2",
      tokenHash: sha256Hex(admin2ExecToken),
      scopes: [EXECUTOR_TOKEN_SCOPE],
    });
    const ws2 = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${admin2ExecToken}` },
    } as unknown as string[]);
    const ws2Closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws2.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }));
    });
    await new Promise<void>((resolve, reject) => {
      ws2.addEventListener("open", () => resolve());
      ws2.addEventListener("error", () => reject(new Error("ws2 failed to open")));
    });

    await mcpCall(httpBase, adminToken, "set_user_status", {
      userId: admin2.id,
      status: "disabled",
    });
    const close2 = await ws2Closed;
    expect(close2.code).toBe(4001);
    expect(close2.reason).toBe("revoked");
  });

  test("end-to-end: cloud control plane drives outbound daemon over WebSocket (auto-init repo, bundle sync, verify, push to delivery.git)", async () => {
    // 1. Set up a real bare remote git repo with an initial commit on main
    const remoteDir = makeTempDir("gw-remote-");
    git(remoteDir, "init", "--bare", "-q", "-b", "main");
    const seedDir = makeTempDir("gw-seed-");
    git(seedDir, "init", "-q", "-b", "main");
    writeFileSync(join(seedDir, "README.md"), "hello cloud loop\n");
    writeFileSync(
      join(seedDir, "package.json"),
      JSON.stringify({ name: "demo", scripts: { test: "echo VERIFY_PASS" } }, null, 2),
    );
    git(seedDir, "add", "-A");
    git(seedDir, "commit", "-q", "-m", "initial commit");
    git(seedDir, "remote", "add", "origin", remoteDir);
    git(seedDir, "push", "-q", "origin", "main");
    const initialSha = git(seedDir, "rev-parse", "HEAD");

    // 2. Start real gateway server
    const gwDataDir = makeTempDir("gw-data-");
    const loopDir = join(gwDataDir, "loop");
    mkdirSync(loopDir, { recursive: true, mode: 0o700 });
    const store = new SqliteGatewayStore(":memory:");
    const key = generateSigningKey();
    const config = loadConfig(
      {
        CYCLE_GATEWAY_BASE_URL: "http://127.0.0.1:0/gateway",
        CYCLE_GATEWAY_DATA_DIR: gwDataDir,
        CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://auth.test/application/o/cycle-gateway/",
        CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
        CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "secret",
      },
      { mkdir: true },
    );

    const app = await createGatewayApp({
      config,
      store,
      key,
      executorHeartbeatMs: 15_000,
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: app.fetch,
      websocket: app.websocket,
    });
    cleanups.push(async () => {
      await app.close();
      server.stop(true);
      store.close();
    });

    // Mint executor token for admin
    const admin = store.upsertIdentityUser({
      provider: "authentik",
      subject: "admin-e2e",
      email: "admin@example.com",
      name: "Admin",
      adminEmails: ["admin@example.com"],
    });
    const execToken = "cyc_gw_e2e_executor_token";
    store.mintGatewayTokenReplacingLabel({
      userId: admin.id,
      label: "mac-mini-e2e",
      tokenHash: sha256Hex(execToken),
      scopes: [EXECUTOR_TOKEN_SCOPE],
    });

    // 3. Start real Daemon + outbound ExecutorClient (no pre-mapped repos -> must auto-init executor-repos/acme/demo)
    const daemonDataDir = makeTempDir("gw-daemon-");
    const daemon = await Daemon.start({ dataDir: daemonDataDir, agents: [] });
    const execClient = new ExecutorClient({
      daemon,
      dataDir: daemonDataDir,
      config: {
        gatewayUrl: `http://127.0.0.1:${server.port}/gateway`,
        token: execToken,
      },
      initialBackoffMs: 50,
      maxBackoffMs: 200,
    });
    cleanups.push(async () => {
      await execClient.close();
      await daemon.close();
    });

    app.executorHub.sharedClient.startInBackground();
    execClient.start();

    await waitUntil(() => app.executorHub.sharedClient.state === "connected", 5_000);
    expect(app.executorHub.sharedClient.capabilities.worktreeExec).toBe(true);

    // 4. Initialize delivery.git under <gwDataDir>/loop/repos/acme/demo/delivery.git
    const deliveryParent = deliveryRepoParentDir(loopDir, "acme/demo");
    const deliveryRepo = await initDeliveryRepo(deliveryParent, remoteDir, runCommand, process.env);
    expect(deliveryRepo.dir).toBe(join(loopDir, "repos", "acme", "demo", "delivery.git"));

    // 5. Wire DaemonSessions + daemonWorkspace over the shared WebSocket client
    const sessions = new DaemonSessions(
      app.executorHub.sharedClient,
      () => {},
      () => {},
      undefined,
      "DEMO",
      () => undefined,
      "daemon",
    );
    cleanups.push(() => sessions.close());

    const workspace = daemonWorkspace({
      client: sessions.worktreeClient,
      exec: runCommand,
      env: process.env,
      repoRoot: "@repo/acme/demo",
      baseBranch: "main",
      baseRef: "origin/main",
      stateDir: loopDir,
      delivery: { repo: deliveryRepo },
    });

    // Step A: fetchMain pulls from remote.git into delivery.git, seeds empty auto-init executor-repos/acme/demo via git bundle
    const fetched = await workspace.fetchMain({ cwd: "@repo/acme/demo", timeoutMs: 30_000 });
    expect(fetched.code).toBe(0);

    const autoRepoDir = join(executorReposDir(daemonDataDir), "acme", "demo");
    expect(existsSync(join(autoRepoDir, ".git"))).toBe(true);
    expect(git(autoRepoDir, "rev-parse", "refs/remotes/origin/main")).toBe(initialSha);

    // Step B: create a worktree inside the auto-initialized repo and add a new commit + passing test
    const wtDir = join(autoRepoDir, ".agents", "worktree", "demo-1");
    mkdirSync(join(autoRepoDir, ".agents", "worktree"), { recursive: true });
    git(autoRepoDir, "worktree", "add", "-q", "-b", "worktree-demo-1", wtDir, "origin/main");
    writeFileSync(join(wtDir, "feature.txt"), "built on remote daemon\n");
    writeFileSync(
      join(wtDir, "demo.test.ts"),
      'import { expect, test } from "bun:test";\ntest("ok", () => expect(1 + 1).toBe(2));\n',
    );
    git(wtDir, "add", "feature.txt", "demo.test.ts");
    git(wtDir, "commit", "-q", "-m", "feat: add feature file and test");
    const featureSha = git(wtDir, "rev-parse", "HEAD");

    // Step C: run verification command over WebSocket via _cycle/worktree/verify
    const verified = await workspace.verify?.({ cwd: wtDir, timeoutMs: 30_000 }, "DEMO-1", [
      "bun",
      "test",
      "./demo.test.ts",
    ]);
    expect(verified?.code).toBe(0);

    // Step D: push over WebSocket -> daemon exports bundle -> control plane unbundles into delivery.git & pushes to remote.git
    const pushed = await workspace.push({ cwd: wtDir, timeoutMs: 30_000 }, "loop/demo-1");
    expect(pushed.code).toBe(0);

    // Verify commit landed in /data/loop/repos/acme/demo/delivery.git AND remote.git
    expect(git(deliveryRepo.dir, "rev-parse", "refs/loop/loop/demo-1")).toBe(featureSha);
    expect(git(remoteDir, "rev-parse", "refs/heads/loop/demo-1")).toBe(featureSha);
  });

  test("configures >=64 MiB payload/backpressure limits and drops closed queued channels before waitForChannel", async () => {
    const dataDir = makeTempDir();
    const store = new SqliteGatewayStore(":memory:");
    const key = generateSigningKey();
    const config = loadConfig(
      {
        CYCLE_GATEWAY_BASE_URL: "http://127.0.0.1:0/gateway",
        CYCLE_GATEWAY_DATA_DIR: dataDir,
        CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://auth.test/application/o/cycle-gateway/",
        CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
        CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "secret",
      },
      { mkdir: true },
    );

    const app = await createGatewayApp({ config, store, key, executorHeartbeatMs: 15_000 });
    expect(app.websocket.maxPayloadLength).toBe(EXECUTOR_MAX_PAYLOAD_BYTES);
    expect(app.websocket.maxPayloadLength).toBeGreaterThanOrEqual(64 * 1024 * 1024);
    expect(app.websocket.backpressureLimit).toBe(EXECUTOR_BACKPRESSURE_LIMIT_BYTES);

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: app.fetch,
      websocket: app.websocket,
    });
    cleanups.push(async () => {
      await app.close();
      server.stop(true);
      store.close();
    });

    const admin = store.upsertIdentityUser({
      provider: "authentik",
      subject: "adm-queue",
      email: "adm-queue@example.com",
      name: "Admin",
      adminEmails: ["adm-queue@example.com"],
    });
    const execToken = "cyc_gw_queue_exec_token";
    store.mintGatewayTokenReplacingLabel({
      userId: admin.id,
      label: "mac-mini-q",
      tokenHash: sha256Hex(execToken),
      scopes: [EXECUTOR_TOKEN_SCOPE],
    });

    // Connect a queued WebSocket and close it BEFORE sharedClient starts waiting for a channel.
    const wsUrl = `ws://127.0.0.1:${server.port}/gateway/loop/executor`;
    const deadWs = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${execToken}` },
    } as unknown as string[]);
    await new Promise<void>((resolve, reject) => {
      deadWs.addEventListener("open", () => resolve());
      deadWs.addEventListener("error", () => reject(new Error("deadWs failed to open")));
    });
    expect(app.executorHub.listConnectedExecutors()[0]?.queued).toBe(true);
    deadWs.close(1000, "gone");
    await waitUntil(() => app.executorHub.listConnectedExecutors().length === 0, 2_000);

    // Now start sharedClient and a real daemon; it must skip the dead channel and connect immediately.
    const daemonDataDir = makeTempDir("gw-daemon-q-");
    const daemon = await Daemon.start({ dataDir: daemonDataDir, agents: [] });
    const execClient = new ExecutorClient({
      daemon,
      dataDir: daemonDataDir,
      config: {
        gatewayUrl: `http://127.0.0.1:${server.port}/gateway`,
        token: execToken,
      },
      initialBackoffMs: 25,
      maxBackoffMs: 100,
    });
    cleanups.push(async () => {
      await execClient.close();
      await daemon.close();
    });

    app.executorHub.sharedClient.startInBackground();
    execClient.start();
    await waitUntil(() => app.executorHub.sharedClient.state === "connected", 5_000);
    expect(app.executorHub.listConnectedExecutors()).toHaveLength(1);
    expect(app.executorHub.listConnectedExecutors()[0]?.queued).toBeUndefined();
  });
});
