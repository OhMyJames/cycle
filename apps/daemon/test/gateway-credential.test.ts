import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, readdir, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gatewayPath } from "../src/data-dir.ts";
import { GatewayCredentialStore } from "../src/gateway.ts";
import { Daemon } from "../src/index.ts";
import { protectedFiles } from "../src/secrets.ts";
import { connectClient } from "./client.ts";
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
