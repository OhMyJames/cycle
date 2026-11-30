import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, readdir, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ClientContext, client, methods } from "@agentclientprotocol/sdk/experimental/v2";
import { NOTIFICATIONS } from "@cycle/protocol";
import { gatewayPath } from "../src/data-dir.ts";
import { GatewayCredentialStore } from "../src/gateway.ts";
import { Daemon } from "../src/index.ts";
import { protectedFiles } from "../src/secrets.ts";
import { connectClient, until } from "./client.ts";
import { fakeAgent } from "./fake-agent.ts";
import { tempDir } from "./support.ts";

let dir: string;
let dispose: () => Promise<void>;
beforeEach(async () => {
  ({ dir, dispose } = await tempDir());
});
afterEach(() => dispose());

const TOKEN = "cyc_gw_supersecrettoken123";
const input = {
  baseUrl: "http://127.0.0.1:9/gateway",
  token: TOKEN,
  userId: "u1",
  email: "a@b.c",
  label: "cycle@local",
};

test("set writes gateway.json 0600 atomically; an existing wide file is tightened; status drops the token", async () => {
  const store = new GatewayCredentialStore(dir);
  expect(await store.readStatus()).toEqual({ configured: false });
  await writeFile(gatewayPath(dir), "old", { mode: 0o644 });
  await chmod(gatewayPath(dir), 0o644);
  await store.set(input);
  expect((await stat(gatewayPath(dir))).mode & 0o777).toBe(0o600);
  expect(await readdir(dir)).toEqual(["gateway.json"]);
  const status = await store.readStatus();
  expect(status).toMatchObject({ configured: true, userId: "u1", label: "cycle@local" });
  expect(JSON.stringify(status)).not.toContain(TOKEN);
  expect(status).not.toHaveProperty("token");
  expect((await store.readCredential())?.token).toBe(TOKEN);
  expect(JSON.parse(await Bun.file(gatewayPath(dir)).text()).version).toBe(1);
});

test("a wide file is tightened on read; a corrupt one is not configured and not echoed", async () => {
  const store = new GatewayCredentialStore(dir);
  await store.set(input);
  await chmod(gatewayPath(dir), 0o644);
  await store.readStatus();
  expect((await stat(gatewayPath(dir))).mode & 0o777).toBe(0o600);
  await writeFile(gatewayPath(dir), `{"token": "${TOKEN}" oops`);
  expect(await store.readStatus()).toEqual({ configured: false });
  await writeFile(gatewayPath(dir), JSON.stringify({ version: 2, ...input }));
  expect(await store.readStatus()).toEqual({ configured: false });
});

test("clear removes the file and is idempotent", async () => {
  const store = new GatewayCredentialStore(dir);
  await store.set(input);
  await store.clear();
  await store.clear();
  expect(await Bun.file(gatewayPath(dir)).exists()).toBe(false);
  expect(await store.readStatus()).toEqual({ configured: false });
});

test("protectedFiles covers gateway.json and where a symlink leads", async () => {
  const real = await realpath(dir);
  expect(protectedFiles(dir)).toContain(gatewayPath(dir));
  expect(protectedFiles(dir)).toContain(join(real, "gateway.json"));
  const { dir: other, dispose: disposeOther } = await tempDir();
  try {
    await writeFile(join(other, "target.json"), "{}");
    await symlink(join(other, "target.json"), gatewayPath(dir));
    expect(protectedFiles(dir)).toContain(join(await realpath(other), "target.json"));
  } finally {
    await disposeOther();
  }
});

test("over L1: set, status, clear; a bad token is refused without echoing it", async () => {
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  try {
    const c = await connectClient(daemon);
    const call = (method: string, params: object) =>
      c.agent.request(method as never, params as never) as Promise<Record<string, unknown>>;
    expect(await call("_cycle/gateway/status", {})).toEqual({ configured: false });
    expect(await call("_cycle/gateway/set", { ...input, baseUrl: `${input.baseUrl}/` })).toEqual(
      {},
    );
    const status = await call("_cycle/gateway/status", {});
    expect(status).toMatchObject({ configured: true, baseUrl: input.baseUrl });
    expect(JSON.stringify(status)).not.toContain(TOKEN);
    const bad = await call("_cycle/gateway/set", { ...input, token: "nope_secretvalue" }).then(
      () => "accepted",
      (error: unknown) => JSON.stringify(error),
    );
    expect(bad).not.toBe("accepted");
    expect(bad).not.toContain("nope_secretvalue");
    expect(await call("_cycle/gateway/clear", {})).toEqual({});
    expect(await call("_cycle/gateway/status", {})).toEqual({ configured: false });
  } finally {
    await daemon.close();
  }
});

test("onChange notifies listeners after set and clear, and unsubscribe stops notifications", async () => {
  const store = new GatewayCredentialStore(dir);
  const first: string[] = [];
  const second: string[] = [];
  const unsub = store.onChange((event) => {
    first.push(event);
  });
  store.onChange((event) => {
    second.push(event);
  });

  await store.set(input);
  expect(first).toEqual(["set"]);
  expect(second).toEqual(["set"]);
  expect(await Bun.file(gatewayPath(dir)).exists()).toBe(true);

  unsub();
  await store.clear();
  expect(first).toEqual(["set"]);
  expect(second).toEqual(["set", "clear"]);
  expect(await Bun.file(gatewayPath(dir)).exists()).toBe(false);
});

test("over L1: daemon shares one GatewayCredentialStore so gateway set/clear drives TeamProvider and auth_needed", async () => {
  let validToken = "cyc_gw_initialtoken123";
  const paths: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      paths.push(`${url.pathname}${url.search}`);
      const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      if (bearer !== validToken) {
        return Response.json(
          { error: { message: "Token revoked", type: "token_revoked" } },
          { status: 401 },
        );
      }
      return Response.json({
        data: [
          {
            id: "openai/gpt-5.4",
            name: "GPT-5.4",
            owned_by: "openai",
            cycle: {
              vendor: "openai",
              vendorName: "OpenAI",
              api: "openai-responses",
              contextWindow: 400_000,
              maxTokens: 128_000,
              reasoning: true,
              efforts: ["low", "medium", "high"],
              input: ["text", "image"],
            },
          },
        ],
      });
    },
  });

  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  try {
    let agent: ClientContext | undefined;
    let teamChanged = 0;
    let providersChanged = 0;
    const authNeeded: unknown[] = [];
    const app = client({ name: "team-l1-test" })
      .onConnect((conn) => {
        agent = conn.agent;
      })
      .onNotification(
        NOTIFICATIONS.teamChanged,
        (p: unknown) => p as object,
        () => {
          teamChanged++;
        },
      )
      .onNotification(
        NOTIFICATIONS.providersChanged,
        (p: unknown) => p as object,
        () => {
          providersChanged++;
        },
      )
      .onNotification(
        NOTIFICATIONS.gatewayAuthNeeded,
        (p: unknown) => p as object,
        ({ params }) => {
          authNeeded.push(params);
        },
      );
    const handle = daemon.acceptApp(app);
    if (!agent) throw new Error("client not connected");
    const api = agent;
    await api.request(methods.agent.initialize, {
      protocolVersion: 2,
      info: { name: "test", version: "0" },
    } as never);
    const call = (method: string, params: object) =>
      api.request(method as never, params as never) as Promise<Record<string, unknown>>;

    expect(await call("_cycle/team/status", {})).toMatchObject({
      state: "disconnected",
      sub: null,
      tokenId: null,
      label: null,
      models: [],
    });

    const baseUrl = `http://127.0.0.1:${server.port}`;
    await call("_cycle/gateway/set", {
      baseUrl,
      token: validToken,
      userId: "u1",
      email: "a@b.c",
      label: "cycle@local",
    });

    await until(() => teamChanged > 0 && providersChanged > 0, "team and providers changed");
    const status = await call("_cycle/team/status", {});
    expect(status).toMatchObject({
      state: "connected",
      sub: "u1",
      tokenId: null,
      label: "cycle@local",
      reason: null,
    });
    expect(Array.isArray(status.models) && status.models.length).toBe(1);
    expect(JSON.stringify(status)).not.toContain(validToken);

    // Legacy _cycle/team/set and _cycle/team/clear are no longer exposed by daemon.
    await expect(call("_cycle/team/clear", {})).rejects.toThrow();

    const refreshed = await call("_cycle/team/refresh", { force: true });
    expect(refreshed.state).toBe("connected");
    expect(paths).toContain("/v1/models?refresh=1");

    // Revoke token and verify _cycle/gateway_auth_needed triggers self-heal when client sends _cycle/gateway/set
    validToken = "cyc_gw_rotatedtoken456";
    const refreshPromise = call("_cycle/team/refresh", {});
    await until(() => authNeeded.length === 1, "gateway_auth_needed notification");
    expect(authNeeded[0]).toEqual({ reason: "unauthorized", source: "refresh" });
    await call("_cycle/gateway/set", {
      baseUrl,
      token: validToken,
      userId: "u1",
      email: "a@b.c",
      label: "cycle@local",
    });
    const healed = await refreshPromise;
    expect(healed.state).toBe("connected");
    expect(JSON.stringify(healed)).not.toContain(validToken);

    const beforeTeam = teamChanged;
    const beforeProviders = providersChanged;
    await call("_cycle/gateway/clear", {});
    await until(
      () => teamChanged > beforeTeam && providersChanged > beforeProviders,
      "clear notifications",
    );
    expect(await call("_cycle/team/status", {})).toMatchObject({
      state: "disconnected",
      sub: null,
      tokenId: null,
      label: null,
      reason: null,
      models: [],
    });

    handle.close();
  } finally {
    await daemon.close();
    server.stop(true);
  }
});
