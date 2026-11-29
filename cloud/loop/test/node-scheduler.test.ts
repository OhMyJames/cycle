import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/db/store.ts";
import { resolveConcurrency } from "../src/lease-config.ts";

let t = 0;
const open = async (cfg?: unknown) => {
  t = new Date("2026-11-29T00:00:00Z").getTime();
  const store = await SqliteStore.open(
    await mkdtemp(join(tmpdir(), "ns-")),
    () => new Date(t),
    resolveConcurrency(cfg),
  );
  const leases = store.leases();
  leases.registerDaemon("d1", ["coder", "qa", "reviewer", "research"], ["claude"]);
  return { store, leases, s: store.scheduler() };
};
const tick = (ms: number) => {
  t += ms;
};
const node = (run: string, id: string, role: "coder" | "qa" = "coder") => ({
  runKey: run,
  nodeId: id,
  role,
  workspaceKey: `ws-${run}`,
});

test("a node waiting on CI frees its slot so another work item runs; signal requeues it", async () => {
  const { leases, s } = await open({ coder: 1 });
  s.enqueue(node("A", "a1"));
  tick(1000);
  s.enqueue(node("B", "b1"));
  expect(s.dispatch().map((d) => d.slot.runKey)).toEqual(["A"]);
  expect(s.dispatch()).toEqual([]); // coder=1 and full
  expect(s.wait("A", "a1", "d1", "ci:x", null)).toBe(true);
  expect(s.wait("A", "a1", "d1", "ci:x", null)).toBe(false);
  expect(leases.active()).toEqual([]);
  expect(s.dispatch().map((d) => d.slot.runKey)).toEqual(["B"]);
  tick(1000);
  expect(s.signal("A", "ci:x")).toBe(1);
  expect(s.get("A", "a1")?.state).toBe("ready");
  expect(s.complete("B", "b1", "d1", true)).toBe(true);
  expect(s.complete("B", "b1", "d1", true)).toBe(false);
  expect(s.dispatch().map((d) => d.slot.nodeId)).toEqual(["a1"]);
});

test("role limits hold and dispatch order is ready_at then node id", async () => {
  const { leases, s } = await open();
  s.enqueue(node("W2", "z"));
  s.enqueue(node("W1", "b"));
  s.enqueue(node("W3", "a"));
  tick(1000);
  s.enqueue(node("W4", "a"));
  for (const id of ["q1", "q2", "q3"]) s.enqueue(node("Q", id, "qa"));
  const got = s.dispatch();
  // same ready_at: by node id (a, b, z); W4 is later and loses the last coder slot
  expect(got.filter((d) => d.slot.role === "coder").map((d) => d.slot.runKey)).toEqual([
    "W3",
    "W1",
    "W2",
  ]);
  expect(leases.active("coder")).toHaveLength(3);
  expect(leases.active("qa")).toHaveLength(2);
  expect(s.get("W4", "a")?.state).toBe("ready");
  expect(s.get("Q", "q3")?.state).toBe("ready");
});

test("same workspace coder nodes stay serial without blocking others", async () => {
  const { s } = await open();
  s.enqueue({ ...node("A", "a1"), workspaceKey: "w" });
  s.enqueue({ ...node("A", "a2"), workspaceKey: "w" });
  s.enqueue(node("B", "b1"));
  expect(s.dispatch().map((d) => d.slot.nodeId)).toEqual(["a1", "b1"]);
});

test("expired lease, silent daemon and agent exit requeue; finished nodes stay finished", async () => {
  const { leases, s } = await open();
  leases.registerDaemon("d2", ["coder"], ["claude"]);
  s.enqueue(node("A", "a"));
  s.enqueue(node("B", "b"));
  s.enqueue(node("C", "c"));
  const run = s.dispatch();
  expect(run).toHaveLength(3);
  const doneOwner = run.find((d) => d.slot.nodeId === "a")?.lease.owner as string;
  expect(s.complete("A", "a", doneOwner, true)).toBe(true);
  tick(46_000);
  leases.heartbeat("d1");
  const back = s.recover(); // d2 silent; d1 heartbeat extended its leases
  expect(back.every((x) => x.state === "ready")).toBe(true);
  expect(s.recover()).toEqual([]); // idempotent
  expect(s.get("A", "a")?.state).toBe("succeeded");
  // late report from the reaped owner is refused
  for (const b of back) expect(s.complete(b.runKey, b.nodeId, "d2", true)).toBe(false);
  tick(91_000);
  leases.registerDaemon("d1", ["coder"], ["claude"]);
  s.recover();
  const again = s.dispatch();
  expect(again.length).toBeGreaterThan(0);
  const first = again[0];
  expect(s.daemonLost(first?.lease.owner as string, "agent exited").length).toBeGreaterThan(0);
  expect(s.get("A", "a")?.state).toBe("succeeded");
});

test("cancel is idempotent and a timed wait wakes at its recheck time", async () => {
  const { leases, s } = await open();
  s.enqueue(node("A", "a"));
  s.dispatch();
  expect(s.wait("A", "a", "d1", null, new Date(t + 60_000).toISOString())).toBe(true);
  expect(s.wakeDue()).toBe(0);
  tick(60_000);
  expect(s.wakeDue()).toBe(1);
  s.dispatch();
  expect(s.cancel("A", "a")).toBe(true);
  expect(s.cancel("A", "a")).toBe(false);
  expect(leases.active()).toEqual([]);
});
