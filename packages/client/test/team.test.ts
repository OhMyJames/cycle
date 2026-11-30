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

test("reads, refreshes, and receives auth-needed notifications for gateway-backed team models without leaking tokens", async () => {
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
  await client.gatewaySet({
    baseUrl: "https://cycle.ops.shrimpdot.ai/gateway",
    token: "cyc_gw_secret-token",
    userId: "user-1",
    label: "cycle@local",
  });
  const active = await client.teamStatus();
  expect(active.state).toBe("connected");
  expect(active.sub).toBe("user-1");
  expect(active.tokenId).toBeNull();
  expect(active.models[0]?.vendorName).toBe("OpenAI");
  expect(JSON.stringify(active)).not.toContain("cyc_gw_secret-token");
  expect((daemon.received[0] as { token: string }).token).toBe("cyc_gw_secret-token");

  await client.refreshTeamModels();
  await client.refreshTeamModels({ force: true });
  expect(daemon.refreshes).toEqual([{}, { force: true }]);

  await client.gatewayClear();
  expect((await client.teamStatus()).state).toBe("disconnected");
  expect(daemon.received[1]).toEqual({});

  daemon.notifyAuthNeeded({
    reason: "unauthorized",
    source: "refresh",
    token: "cyc_gw_should_not_leak",
  });
  daemon.notifyAuthNeeded({ reason: "bogus", source: "refresh" });
  daemon.notifyAuthNeeded({ reason: "account_disabled", source: "inference" });

  const until = Date.now() + 2000;
  while ((changes < 4 || authNeeded.length < 2) && Date.now() < until) await Bun.sleep(10);
  expect(changes).toBe(4);
  expect(authNeeded).toEqual([
    { reason: "unauthorized", source: "refresh" },
    { reason: "account_disabled", source: "inference" },
  ]);
  expect(JSON.stringify(authNeeded)).not.toContain("cyc_gw_should_not_leak");
});
