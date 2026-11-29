import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/db/store.ts";
import { resolveConcurrency } from "../src/lease-config.ts";

let t = 0;
const open = async (dir?: string) => {
  const d = dir ?? (await mkdtemp(join(tmpdir(), "hub-")));
  const store = await SqliteStore.open(d, () => new Date(t));
  store.leases(resolveConcurrency(undefined));
  return { d, store, hub: store.hub(), s: store.scheduler() };
};
const n = (run: string, id: string, capability?: string) => ({
  runKey: run,
  nodeId: id,
  role: "coder" as const,
  workspaceKey: `ws-${run}`,
  ...(capability ? { capability } : {}),
});

test("register validates; capability and role decide who gets a node", async () => {
  t = Date.parse("2026-11-29T00:00:00Z");
  const { hub, s } = await open();
  expect(() => hub.register("x", ["nope"], ["claude"])).toThrow();
  expect(() => hub.register("x", ["coder"], [])).toThrow();
  hub.register("qa-only", ["qa"], ["claude"]);
  hub.register("codex", ["coder"], ["codex"]);
  s.enqueue(n("A", "a1", "claude"));
  expect(hub.tick().dispatched).toEqual([]);
  hub.register("claude", ["coder"], ["claude"]);
  const r = hub.tick();
  expect(r.dispatched.map((d) => d.lease.owner)).toEqual(["claude"]);
});

test("heartbeat keeps leases; silence past the timeout requeues once, stale completion is refused", async () => {
  t = Date.parse("2026-11-29T00:00:00Z");
  const { hub, s } = await open();
  hub.register("d1", ["coder"], ["claude"]);
  s.enqueue(n("A", "a1"));
  hub.tick();
  expect(hub.heartbeat("ghost")).toEqual({ known: false, holds: [] });
  t += 40_000;
  expect(hub.heartbeat("d1").holds).toEqual([{ runKey: "A", nodeId: "a1" }]);
  t += 50_000;
  expect(hub.tick().requeued).toBe(1);
  expect(hub.tick().requeued).toBe(0);
  expect(s.get("A", "a1")?.state).toBe("ready");
  expect(s.complete("A", "a1", "d1", true)).toBe(false);
  expect(hub.heartbeat("d1").holds).toEqual([]);
});

test("agent exit requeues once, only for the owner; finished nodes are untouched", async () => {
  t = Date.parse("2026-11-29T00:00:00Z");
  const { hub, s } = await open();
  hub.register("d1", ["coder"], ["claude"]);
  s.enqueue(n("A", "a1"));
  s.enqueue(n("B", "b2"));
  hub.tick();
  expect(hub.agentExited("A", "a1", "other")).toBe(false);
  expect(hub.agentExited("A", "a1", "d1", "agent crashed")).toBe(true);
  expect(hub.agentExited("A", "a1", "d1")).toBe(false);
  expect(s.get("A", "a1")?.state).toBe("ready");
  expect(s.complete("B", "b2", "d1", true)).toBe(true);
  expect(hub.daemonGone("d1")).toBe(0);
  expect(s.get("B", "b2")?.state).toBe("succeeded");
});

test("Loop restart: expired leases come back as ready, done nodes stay done", async () => {
  t = Date.parse("2026-11-29T00:00:00Z");
  const first = await open();
  first.hub.register("d1", ["coder"], ["claude"]);
  first.s.enqueue(n("A", "a1"));
  first.s.enqueue(n("B", "b1"));
  first.hub.tick(); // coder=3 default, one daemon: both run
  expect(first.s.complete("B", "b1", "d1", true)).toBe(true);
  first.store.close();
  t += 600_000;
  const second = await open(first.d);
  expect(second.hub.recoverOnStart()).toBe(1);
  expect(second.hub.recoverOnStart()).toBe(0);
  expect(second.s.get("A", "a1")?.state).toBe("ready");
  expect(second.s.get("B", "b1")?.state).toBe("succeeded");
});
