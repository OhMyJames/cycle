import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const client = new CycleClient({
    connect: () => connectUnix(daemon.socket),
    events: { teamChanged: () => changes++ },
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
  const cleared = await client.clearTeamCredentials({ revoke: true });
  expect(cleared.state).toBe("disconnected");
  expect(daemon.received[1]).toEqual({ revoke: true });
  await client.clearTeamCredentials();
  expect(daemon.received[2]).toEqual({});

  const until = Date.now() + 2000;
  while (changes < 4 && Date.now() < until) await Bun.sleep(10);
  expect(changes).toBe(4);
});
