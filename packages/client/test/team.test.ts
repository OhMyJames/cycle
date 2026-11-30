import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayAuthNeeded } from "@cycle/protocol";
import { CycleClient, connectUnix } from "../src/index.ts";
import { teamDaemon } from "./fake-team-daemon.ts";

let dir: string;
let cleanup: (() => void | Promise<void>)[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cv1-"));
});
afterEach(async () => {
  for (const clean of cleanup.reverse()) await clean();
  cleanup = [];
  await rm(dir, { recursive: true, force: true });
});

test("sets, reads, refreshes and clears team credentials; the token goes in and never comes out", async () => {
  const daemon = await teamDaemon(dir);
  let changes = 0;
  const authNeeded: GatewayAuthNeeded[] = [];
  const client = new CycleClient({
    connect: () => connectUnix(daemon.socket),
    events: {
      teamChanged: () => changes++,
      gatewayAuthNeeded: (event) => authNeeded.push(event),
    },
  });
  cleanup.push(async () => {
    await client.close();
    daemon.close();
  });
  await client.start();

  expect((await client.teamStatus()).state).toBe("disconnected");
  const set = await client.setTeamCredentials({
    sub: "user-1",
    tokenId: 7,
    token: "sk-secret-token",
    label: "cycle@mac#abc123",
    gatewayUrl: "https://llm-portal.ops.shrimpdot.ai",
  });
  expect(set.state).toBe("connected");
  expect(set.models[0]?.vendorName).toBe("OpenAI");
  expect(JSON.stringify(set)).not.toContain("sk-secret-token");
  expect(JSON.stringify(await client.teamStatus())).not.toContain("sk-secret-token");
  expect((daemon.received[0] as { token: string }).token).toBe("sk-secret-token");

  await client.refreshTeamModels();
  await client.refreshTeamModels({ force: true });
  expect(daemon.refreshes).toEqual([{}, { force: true }]);

  const cleared = await client.clearTeamCredentials({ revoke: true });
  expect(cleared.state).toBe("disconnected");
  expect(daemon.received[1]).toEqual({ revoke: true });
  await client.clearTeamCredentials();
  expect(daemon.received[2]).toEqual({});

  daemon.notifyAuthNeeded({
    reason: "unauthorized",
    source: "refresh",
    token: "cyc_gw_should_not_leak",
  });
  daemon.notifyAuthNeeded({ reason: "bogus", source: "refresh" });
  daemon.notifyAuthNeeded({ reason: "account_disabled", source: "inference" });

  const until = Date.now() + 2000;
  while ((changes < 5 || authNeeded.length < 2) && Date.now() < until) await Bun.sleep(10);
  expect(changes).toBe(5);
  expect(authNeeded).toEqual([
    { reason: "unauthorized", source: "refresh" },
    { reason: "account_disabled", source: "inference" },
  ]);
  expect(JSON.stringify(authNeeded)).not.toContain("cyc_gw_should_not_leak");
});
