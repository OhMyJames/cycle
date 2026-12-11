import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, ExecutorClient, executorReposDir } from "@cycle/daemon";
import {
  type ApiTracker,
  type ConfigFile,
  DaemonSessions,
  type ProjectUnit,
  SqliteStore,
} from "@cycle/loop";
import * as LP from "@cycle/protocol/loop";
import { fakeAgent } from "../../../apps/daemon/test/fake-agent.ts";
import { loadConfig } from "../src/config.ts";
import { generateSigningKey } from "../src/keys.ts";
import { injectVerifiedActor } from "../src/loop-control.ts";
import { sha256Hex } from "../src/oidc-broker.ts";
import { createGatewayApp } from "../src/server.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";
import { EXECUTOR_TOKEN_SCOPE } from "../src/tokens.ts";

const temps: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

const makeTempDir = (prefix = "gw-loop-sess-") => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
};

const waitUntil = async (fn: () => boolean, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await Bun.sleep(20);
  }
  throw new Error("timed out waiting for condition");
};

const permCall = (command: string) => ({
  title: `Run ${command}`,
  subject: {
    type: "tool_call",
    toolCall: { toolCallId: "t1", title: `Run ${command}`, kind: "execute", rawInput: { command } },
  },
});

const makeFakeTracker = (projectKey: string): ApiTracker => ({
  async getProject() {
    return { columns: [], labels: [], issueTypes: [] };
  },
  async listRows() {
    return [];
  },
  async get() {
    throw new Error(`not found in ${projectKey}`);
  },
  async listComments() {
    return [];
  },
  async comment() {},
  async moveToColumn() {},
  async setLabelIds() {},
});

const addUser = (store: SqliteGatewayStore, name: string, token: string, admin = false) => {
  const email = `${name}@example.com`;
  const user = store.upsertIdentityUser({
    provider: "authentik",
    subject: `sub-${name}`,
    email,
    name,
    adminEmails: admin ? [email] : [],
  });
  store.mintGatewayTokenReplacingLabel({
    userId: user.id,
    label: `cli-${name}`,
    tokenHash: sha256Hex(token),
    scopes: ["models:use"],
  });
  return user;
};

const makeProjectInput = (key: string) => ({
  key,
  name: key,
  planUrl: "https://plan.test/api/mcp",
  planKey: `plan-key-${key}`,
  repo: {
    forge: "github" as const,
    url: `https://github.com/acme/${key}`,
    defaultBranch: "main",
    token: null,
  },
  settings: {},
});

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

const setupGatewayWithExecutor = async (fake: ReturnType<typeof fakeAgent>) => {
  const gwDataDir = makeTempDir("gw-data-");
  const daemonDataDir = makeTempDir("gw-daemon-");
  const workDir = join(executorReposDir(daemonDataDir), "acme", "team.ALPHA");
  mkdirSync(workDir, { recursive: true });
  const store = new SqliteGatewayStore(":memory:");
  store.createProject(makeProjectInput("team.ALPHA"));
  store.createProject(makeProjectInput("team.BETA"));

  const sessionsByProject = new Map<string, DaemonSessions>();
  const loopStores = new Map<string, SqliteStore>();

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
    key: generateSigningKey(),
    executorHeartbeatMs: 15_000,
    loopOptions: {
      startWorkers: false,
      setUpProject: async (file: ConfigFile, opts) => {
        if (!opts.sharedDb || !opts.loopDir || !opts.sharedClient) {
          throw new Error("expected sharedDb, loopDir, sharedClient");
        }
        const projectStore = SqliteStore.forProject(
          opts.sharedDb,
          opts.loopDir,
          file.projectKey,
          () => new Date(),
        );
        loopStores.set(file.projectKey, projectStore);
        const sessions = new DaemonSessions(
          opts.sharedClient,
          () => {},
          (run, k, d) => projectStore.event(run, k, d),
          undefined,
          file.projectKey,
        );
        sessionsByProject.set(file.projectKey, sessions);
        const unit: ProjectUnit = {
          name: file.projectKey,
          pipeline: {
            step: async () => ({ status: "idle" }),
            watch: async () => {},
            intervalSeconds: 60,
          },
          release: async () => {},
          close: async () => {
            await sessions.close();
          },
          workers: 1,
          api: {
            projectKey: file.projectKey,
            tracker: makeFakeTracker(file.projectKey),
            store: projectStore,
            workers: 1,
            labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
            readSession: (sessionId, readOpts) => sessions.readSession(sessionId, readOpts),
            answerPermission: (sessionId, requestId, decision, actor) =>
              sessions.answerPermission(sessionId, requestId, decision, actor),
            hasSession: (sessionId) => sessions.hasSession(sessionId),
          },
        };
        return unit;
      },
    },
  });
  await app.loop.settled();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
    websocket: app.websocket,
  });

  const admin = addUser(store, "admin", "cyc_gw_admin", true);
  const alice = addUser(store, "alice", "cyc_gw_alice");
  const bob = addUser(store, "bob", "cyc_gw_bob");
  addUser(store, "carol", "cyc_gw_carol");
  store.addProjectMember("team.ALPHA", alice.id);
  store.addProjectMember("team.BETA", bob.id);

  const execToken = "cyc_gw_exec_sessions";
  store.mintGatewayTokenReplacingLabel({
    userId: admin.id,
    label: "exec-1",
    tokenHash: sha256Hex(execToken),
    scopes: [EXECUTOR_TOKEN_SCOPE],
  });

  const daemon = await Daemon.start({ dataDir: daemonDataDir, agents: [fake.definition] });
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

  const baseUrl = `http://127.0.0.1:${server.port}/gateway`;
  const rpc = async (token: string | null, method: string, params?: unknown) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}/loop/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await res.json()) as { result?: unknown; error?: unknown };
    return { status: res.status, body };
  };

  let execClosed = false;
  const disconnectExecutor = async () => {
    if (execClosed) return;
    execClosed = true;
    await execClient.close();
    await daemon.close();
  };

  cleanups.push(async () => {
    await disconnectExecutor();
    await app.close();
    server.stop(true);
    store.close();
  });

  execClient.start();
  await waitUntil(() => app.executorHub.listConnectedExecutors().length > 0);
  await app.executorHub.sharedClient.start();
  for (const s of sessionsByProject.values()) await s.start();

  return {
    app,
    store,
    sessionsByProject,
    loopStores,
    workDir,
    rpc,
    execToken,
    disconnectExecutor,
  };
};

describe("cloud/gateway Loop session read and permission answer (/loop/rpc)", () => {
  test("allows visible project members and admin to read session and approve pending permission once; rejects non-members and cross-project access", async () => {
    let answerSeen: unknown;
    const fake = fakeAgent({
      onPrompt: async ({ say, ask }) => {
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Checking command before running..." },
        });
        answerSeen = await ask(permCall("curl https://example.com/"));
        await say({
          sessionUpdate: "agent_message_chunk",
          messageId: "m2",
          content: { type: "text", text: "Command approved and finished." },
        });
        return "end_turn";
      },
    });

    const env = await setupGatewayWithExecutor(fake);
    const alphaSessions = env.sessionsByProject.get("team.ALPHA");
    if (!alphaSessions) throw new Error("missing alpha sessions");

    const { sessionId } = await alphaSessions.create({
      role: "dev",
      agent: "fake",
      title: "CYC-669 dev",
      cwd: env.workDir,
    });

    let turnDone: unknown;
    const turnPromise = alphaSessions.turn(sessionId, "Run curl", {
      run: "ALPHA-1",
      role: "dev",
      worktree: env.workDir,
      timeoutMs: 10_000,
    });
    void turnPromise.then(
      (r) => {
        turnDone = { resolved: r };
      },
      (e) => {
        turnDone = { rejected: String(e) };
      },
    );
    await waitUntil(() => alphaSessions.waitingIn(sessionId) > 0 || turnDone !== undefined);
    if (turnDone !== undefined) throw new Error(`turn finished early: ${JSON.stringify(turnDone)}`);

    // Unauthenticated -> 401; executor token -> 403
    const unauth = await env.rpc(null, LP.LOOP_SESSION_GET, { project: "team.ALPHA", sessionId });
    expect(unauth.status).toBe(401);
    const execDenied = await env.rpc(env.execToken, LP.LOOP_SESSION_GET, {
      project: "team.ALPHA",
      sessionId,
    });
    expect(execDenied.status).toBe(403);

    // Invalid params -> JSON-RPC -32602
    const badParams = await env.rpc("cyc_gw_alice", LP.LOOP_SESSION_GET, { project: "" });
    expect(badParams.status).toBe(200);
    expect((badParams.body.error as { code: number }).code).toBe(-32602);

    // Non-member (bob, member of BETA only) and outsider (carol) are rejected with forbidden
    const bobRead = await env.rpc("cyc_gw_bob", LP.LOOP_SESSION_GET, {
      project: "team.ALPHA",
      sessionId,
    });
    expect(LP.LoopSessionGetResultSchema.parse(bobRead.body.result)).toMatchObject({
      status: "failed",
      reason: "forbidden",
    });
    const carolRead = await env.rpc("cyc_gw_carol", LP.LOOP_SESSION_GET, {
      project: "team.ALPHA",
      sessionId,
    });
    expect(LP.LoopSessionGetResultSchema.parse(carolRead.body.result)).toMatchObject({
      status: "failed",
      reason: "forbidden",
    });
    // Hidden project and nonexistent project return the same forbidden failure
    const carolMissing = await env.rpc("cyc_gw_carol", LP.LOOP_SESSION_GET, {
      project: "team.NOPE",
      sessionId,
    });
    expect(carolRead.body.result).toEqual(carolMissing.body.result);

    // Cross-project attack: bob asks for ALPHA's sessionId under BETA -> session_not_found
    const crossRead = await env.rpc("cyc_gw_bob", LP.LOOP_SESSION_GET, {
      project: "team.BETA",
      sessionId,
    });
    expect(LP.LoopSessionGetResultSchema.parse(crossRead.body.result)).toMatchObject({
      status: "failed",
      reason: "session_not_found",
    });

    // Visible member (alice) can read the session content and pending permission
    const aliceRead = await env.rpc("cyc_gw_alice", LP.LOOP_SESSION_GET, {
      project: "team.ALPHA",
      sessionId,
    });
    const parsedRead = LP.LoopSessionGetResultSchema.parse(aliceRead.body.result);
    expect(parsedRead.status).toBe("ok");
    if (parsedRead.status !== "ok") throw new Error("expected ok");
    expect(parsedRead.state).toBe("waiting");
    expect(parsedRead.entries.some((e) => e.text.includes("Checking command"))).toBe(true);
    expect(parsedRead.pendingPermissions).toHaveLength(1);
    const requestId = parsedRead.pendingPermissions[0]?.requestId;
    if (!requestId) throw new Error("missing requestId");

    // Admin can also read
    const adminRead = await env.rpc("cyc_gw_admin", LP.LOOP_SESSION_GET, {
      project: "team.ALPHA",
      sessionId,
    });
    expect(LP.LoopSessionGetResultSchema.parse(adminRead.body.result).status).toBe("ok");

    // Non-member (bob) cannot answer ALPHA's permission (forbidden)
    const bobAnswer = await env.rpc("cyc_gw_bob", LP.LOOP_SESSION_PERMISSION_ANSWER, {
      project: "team.ALPHA",
      sessionId,
      requestId,
      decision: "approve",
    });
    expect(LP.LoopSessionPermissionAnswerResultSchema.parse(bobAnswer.body.result)).toMatchObject({
      status: "failed",
      reason: "forbidden",
    });

    // Cross-project answer attempt: bob passes ALPHA's sessionId under BETA -> not_found
    const crossAnswer = await env.rpc("cyc_gw_bob", LP.LOOP_SESSION_PERMISSION_ANSWER, {
      project: "team.BETA",
      sessionId,
      requestId,
      decision: "approve",
    });
    expect(LP.LoopSessionPermissionAnswerResultSchema.parse(crossAnswer.body.result)).toMatchObject(
      {
        status: "failed",
        reason: "not_found",
      },
    );

    // Visible member (alice) approves the pending permission -> relayed to Loop & agent continues
    const aliceAnswer = await env.rpc("cyc_gw_alice", LP.LOOP_SESSION_PERMISSION_ANSWER, {
      project: "team.ALPHA",
      sessionId,
      requestId,
      decision: "approve",
    });
    expect(LP.LoopSessionPermissionAnswerResultSchema.parse(aliceAnswer.body.result)).toEqual({
      status: "ok",
      sessionId,
      requestId,
      decision: "approve",
    });

    // Duplicate answer returns explicit already_answered failure
    const duplicate = await env.rpc("cyc_gw_admin", LP.LOOP_SESSION_PERMISSION_ANSWER, {
      project: "team.ALPHA",
      sessionId,
      requestId,
      decision: "approve",
    });
    expect(LP.LoopSessionPermissionAnswerResultSchema.parse(duplicate.body.result)).toMatchObject({
      status: "failed",
      reason: "already_answered",
    });

    await turnPromise;
    expect(answerSeen).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });

    const alphaStore = env.loopStores.get("team.ALPHA");
    if (!alphaStore) throw new Error("missing alpha store");
    await waitUntil(() =>
      alphaStore.eventsSync().some((e) => e.run === "ALPHA-1" && e.kind === "permission_answered"),
    );
    const answeredEvent = alphaStore
      .eventsSync()
      .find((e) => e.run === "ALPHA-1" && e.kind === "permission_answered");
    expect(answeredEvent).toMatchObject({
      answer: "allow",
      actor: "alice (alice@example.com)",
    });
  });

  test("relays deny decision and returns session_ended after turn finishes", async () => {
    let answerSeen: unknown;
    const fake = fakeAgent({
      onPrompt: async ({ ask }) => {
        answerSeen = await ask(permCall("rm -rf /tmp/demo"));
        return "end_turn";
      },
    });

    const env = await setupGatewayWithExecutor(fake);
    const alphaSessions = env.sessionsByProject.get("team.ALPHA");
    if (!alphaSessions) throw new Error("missing alpha sessions");

    const { sessionId } = await alphaSessions.create({
      role: "dev",
      agent: "fake",
      title: "CYC-669 deny",
      cwd: env.workDir,
    });

    const turnPromise = alphaSessions.turn(sessionId, "Delete temp", {
      run: "ALPHA-2",
      role: "dev",
      worktree: env.workDir,
      timeoutMs: 10_000,
    });
    await waitUntil(() => alphaSessions.waitingIn(sessionId) > 0);

    const read = LP.LoopSessionGetResultSchema.parse(
      (await env.rpc("cyc_gw_alice", LP.LOOP_SESSION_GET, { project: "team.ALPHA", sessionId }))
        .body.result,
    );
    if (read.status !== "ok") throw new Error("expected ok");
    const requestId = read.pendingPermissions[0]?.requestId;
    if (!requestId) throw new Error("missing requestId");

    const denied = LP.LoopSessionPermissionAnswerResultSchema.parse(
      (
        await env.rpc("cyc_gw_alice", LP.LOOP_SESSION_PERMISSION_ANSWER, {
          project: "team.ALPHA",
          sessionId,
          requestId,
          decision: "deny",
        })
      ).body.result,
    );
    expect(denied).toEqual({ status: "ok", sessionId, requestId, decision: "deny" });

    await turnPromise;
    expect(answerSeen).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });

    // Answering a new/unknown request on an ended session returns session_ended
    const afterEnd = LP.LoopSessionPermissionAnswerResultSchema.parse(
      (
        await env.rpc("cyc_gw_alice", LP.LOOP_SESSION_PERMISSION_ANSWER, {
          project: "team.ALPHA",
          sessionId,
          requestId: "stale-req",
          decision: "approve",
        })
      ).body.result,
    );
    expect(afterEnd).toMatchObject({ status: "failed", reason: "session_ended" });
  });

  test("returns executor_offline when executor disconnects, never success", async () => {
    const fake = fakeAgent({
      onPrompt: async ({ ask }) => {
        await ask(permCall("curl https://example.com/"));
        return "end_turn";
      },
    });

    const env = await setupGatewayWithExecutor(fake);
    const alphaSessions = env.sessionsByProject.get("team.ALPHA");
    if (!alphaSessions) throw new Error("missing alpha sessions");

    const { sessionId } = await alphaSessions.create({
      role: "dev",
      agent: "fake",
      title: "CYC-669 offline",
      cwd: env.workDir,
    });

    const turnPromise = alphaSessions
      .turn(sessionId, "Run curl", {
        run: "ALPHA-3",
        role: "dev",
        worktree: env.workDir,
        timeoutMs: 10_000,
      })
      .catch(() => {});
    await waitUntil(() => alphaSessions.waitingIn(sessionId) > 0);

    const before = LP.LoopSessionGetResultSchema.parse(
      (await env.rpc("cyc_gw_alice", LP.LOOP_SESSION_GET, { project: "team.ALPHA", sessionId }))
        .body.result,
    );
    if (before.status !== "ok") throw new Error("expected ok");
    const requestId = before.pendingPermissions[0]?.requestId;
    if (!requestId) throw new Error("missing requestId");

    await env.disconnectExecutor();
    await waitUntil(() => appStateOffline(env.app.executorHub.sharedClient.state));

    const readOffline = LP.LoopSessionGetResultSchema.parse(
      (await env.rpc("cyc_gw_alice", LP.LOOP_SESSION_GET, { project: "team.ALPHA", sessionId }))
        .body.result,
    );
    expect(readOffline).toMatchObject({ status: "failed", reason: "executor_offline" });

    const answerOffline = LP.LoopSessionPermissionAnswerResultSchema.parse(
      (
        await env.rpc("cyc_gw_alice", LP.LOOP_SESSION_PERMISSION_ANSWER, {
          project: "team.ALPHA",
          sessionId,
          requestId,
          decision: "approve",
        })
      ).body.result,
    );
    expect(answerOffline).toMatchObject({ status: "failed", reason: "executor_offline" });

    void turnPromise;
  });

  test("catches unexpected daemon errors in readSession and answerPermission as executor_offline instead of HTTP 500", async () => {
    const gwDataDir = makeTempDir("gw-err-");
    const store = new SqliteGatewayStore(":memory:");
    store.createProject(makeProjectInput("team.ALPHA"));
    const alice = addUser(store, "alice", "cyc_gw_alice_err");
    store.addProjectMember("team.ALPHA", alice.id);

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
      key: generateSigningKey(),
      loopOptions: {
        startWorkers: false,
        setUpProject: async (file: ConfigFile, opts) => {
          if (!opts.sharedDb || !opts.loopDir) throw new Error("expected sharedDb and loopDir");
          const projectStore = SqliteStore.forProject(
            opts.sharedDb,
            opts.loopDir,
            file.projectKey,
            () => new Date(),
          );
          return {
            name: file.projectKey,
            pipeline: {
              step: async () => ({ status: "idle" }),
              watch: async () => {},
              intervalSeconds: 60,
            },
            release: async () => {},
            close: async () => {},
            workers: 1,
            api: {
              projectKey: file.projectKey,
              tracker: makeFakeTracker(file.projectKey),
              store: projectStore,
              workers: 1,
              labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
              hasSession: (sid) => sid === "s-boom",
              readSession: async () => {
                throw Object.assign(new Error("daemon internal error"), { code: -32603 });
              },
              answerPermission: async () => {
                throw Object.assign(new Error("daemon permission boom"), { code: -32603 });
              },
            },
          };
        },
      },
    });
    await app.loop.settled();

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

    const callRpc = async (method: string, params: unknown) => {
      const res = await fetch(`http://127.0.0.1:${server.port}/gateway/loop/rpc`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer cyc_gw_alice_err",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return { status: res.status, body: (await res.json()) as { result?: unknown } };
    };

    const readRes = await callRpc(LP.LOOP_SESSION_GET, {
      project: "team.ALPHA",
      sessionId: "s-boom",
    });
    expect(readRes.status).toBe(200);
    expect(LP.LoopSessionGetResultSchema.parse(readRes.body.result)).toMatchObject({
      status: "failed",
      reason: "executor_offline",
      message: expect.stringContaining("daemon internal error"),
    });

    const ansRes = await callRpc(LP.LOOP_SESSION_PERMISSION_ANSWER, {
      project: "team.ALPHA",
      sessionId: "s-boom",
      requestId: "req-1",
      decision: "approve",
    });
    expect(ansRes.status).toBe(200);
    expect(LP.LoopSessionPermissionAnswerResultSchema.parse(ansRes.body.result)).toMatchObject({
      status: "failed",
      reason: "executor_offline",
      message: expect.stringContaining("daemon permission boom"),
    });
  });

  test("injectVerifiedActor overwrites forged actor for loop/session/permission/answer", () => {
    const injected = injectVerifiedActor(
      LP.LOOP_SESSION_PERMISSION_ANSWER,
      {
        project: "team.ALPHA",
        sessionId: "s-1",
        requestId: "r-1",
        decision: "approve",
        actor: "forged-admin",
        actorKind: "operator",
      },
      { name: "Alice", email: "alice@example.com" },
    ) as Record<string, unknown>;
    expect(injected.actor).toBe("Alice (alice@example.com)");
    expect(injected.actorKind).toBe("desktop");
  });
});

const appStateOffline = (state: string) => state !== "connected";
