// CYC-575 fix-1: the file's concurrency reaches the store, early events are kept, attempts are capped, an expired
// lease is not revived by a heartbeat, and run graphs from before node scheduling map into node slots.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/db/store.ts";
import { buildGraph } from "../src/graph.ts";
import { resolveConcurrency } from "../src/lease-config.ts";

let t = 0;
const open = async (cfg?: unknown) => {
  t = new Date("2026-11-29T00:00:00Z").getTime();
  const dir = await mkdtemp(join(tmpdir(), "nm-"));
  const store = SqliteStore.open(dir, () => new Date(t), resolveConcurrency(cfg));
  store.leases().registerDaemon("d1", ["coder", "qa", "reviewer", "research"], ["claude"]);
  return { store, dir, s: store.scheduler(), hub: store.hub() };
};
const AGENTS = { coder: "claude", qa: "claude", reviewer: "claude", research: "claude" };
const node = (run: string, id: string) => ({
  runKey: run,
  nodeId: id,
  role: "coder" as const,
  workspaceKey: `ws-${run}`,
});

test("the config carries the concurrency section, and the store keeps the numbers it opened with", async () => {
  expect(resolveConcurrency(undefined).mode).toBe("workitem");
  const { store } = await open({ coder: 1, mode: "node" });
  expect(store.concurrency.mode).toBe("node");
  expect(store.leases().active("coder")).toEqual([]);
  // The scheduler and hub built from the store share the one LeaseOps with the file's numbers.
  const s = store.scheduler();
  s.enqueue(node("A", "a1"));
  s.enqueue(node("B", "b1"));
  expect(store.hub().tick().dispatched.length).toBe(1);
  expect(() => resolveConcurrency({ mode: "other" })).toThrow(/concurrency/);
});

test("an event that comes before wait is kept; signals are scoped by run", async () => {
  const { s, hub } = await open();
  s.enqueue(node("A", "a1"));
  s.enqueue(node("B", "b1"));
  hub.tick();
  expect(s.signal("A", "ci:x")).toBe(0);
  expect(s.wait("A", "a1", "d1", "ci:x", null)).toBe(true);
  expect(s.get("A", "a1")?.state).toBe("ready");
  // The same ref for another run does not wake this one.
  expect(s.wait("B", "b1", "d1", "ci:y", null)).toBe(true);
  expect(s.signal("A", "ci:y")).toBe(0);
  expect(s.get("B", "b1")?.state).toBe("waiting");
  expect(s.signal("B", "ci:y")).toBe(1);
});

test("a crashing agent is retried up to maxAttempts, then the node fails", async () => {
  const { s, hub } = await open({ maxAttempts: 2 });
  s.enqueue(node("A", "a1"));
  hub.tick();
  expect(hub.agentExited("A", "a1", "d1")).toBe("requeued");
  hub.tick();
  expect(hub.agentExited("A", "a1", "d1")).toBe("failed");
  expect(s.get("A", "a1")?.state).toBe("failed");
  expect(hub.tick().dispatched).toEqual([]);
});

test("a heartbeat does not revive a lease that already expired", async () => {
  const { store, s, hub } = await open();
  s.enqueue(node("A", "a1"));
  hub.tick();
  t += 100_000;
  expect(hub.heartbeat("d1").known).toBe(true);
  const lease = store.leases().forNode("A", "a1");
  expect(new Date(lease?.expiresAt ?? "").getTime()).toBeLessThan(t);
  expect(s.recover().length).toBe(1);
  expect(s.get("A", "a1")?.state).toBe("ready");
});

test("pre-existing graph nodes map into node slots, once", async () => {
  const { store, dir, s } = await open();
  const db = new Database(join(dir, "loop.db"), { strict: true });
  db.run("PRAGMA foreign_keys = OFF");
  const row = (id: string, status: string, deps: string[], role = "dev", pos = 0) =>
    db
      .query(
        `INSERT INTO graph_nodes (run_key, node_id, position, origin, title, goal, depends_on, files_hint, verify, status, updated_at, role)
         VALUES ('R', ?, ?, 'plan', ?, 'g', ?, '[]', '[]', ?, '2026-11-29T00:00:00Z', ?)`,
      )
      .run(id, pos, id, JSON.stringify(deps), status, role);
  row("n1", "passed", [], "dev", 0);
  row("n2", "running", ["n1"], "dev", 1);
  row("n3", "pending", ["n2"], "dev", 2);
  row("n4", "failed", [], "research", 3);
  row("n5", "pending", ["n1"], "qa", 4);
  db.close();
  expect(s.backfillFromGraph(AGENTS)).toBe(3);
  const state = (id: string) => s.get("R", id)?.state;
  expect([state("n1"), state("n2"), state("n3"), state("n4"), state("n5")]).toEqual([
    "succeeded",
    undefined, // the legacy worker is running n2
    undefined,
    "failed",
    "ready",
  ]);
  expect(s.get("R", "n5")?.role).toBe("qa");
  expect(s.get("R", "n4")?.role).toBe("research");
  expect(s.backfillFromGraph(AGENTS)).toBe(0);
  store.close();
});

// CYC-575 fix-2
const graphRow = (db: Database, id: string, status: string, at: string) =>
  db
    .query(
      `INSERT INTO graph_nodes (run_key, node_id, position, origin, title, goal, depends_on, files_hint, verify, status, updated_at, role)
       VALUES ('R', ?, 0, 'plan', ?, 'g', '[]', '[]', '[]', ?, ?, 'dev')`,
    )
    .run(id, id, status, at);

test("a slot whose graph node the legacy path ended is synced, not dispatched; a reset node runs again", async () => {
  const { store, dir, s } = await open();
  const db = new Database(join(dir, "loop.db"));
  s.enqueue(node("R", "a"));
  s.enqueue(node("R", "b"));
  t += 1000;
  graphRow(db, "a", "passed", new Date(t).toISOString());
  graphRow(db, "b", "failed", new Date(t).toISOString());
  expect(s.dispatch()).toEqual([]);
  s.backfillFromGraph(AGENTS);
  expect([s.get("R", "a")?.state, s.get("R", "b")?.state]).toEqual(["succeeded", "failed"]);
  t += 1000;
  db.query("UPDATE graph_nodes SET status = 'pending', updated_at = ? WHERE node_id = 'b'").run(
    new Date(t).toISOString(),
  );
  s.backfillFromGraph(AGENTS);
  expect(s.get("R", "b")?.state).toBe("ready");
  expect(s.dispatch().map((d) => d.slot.nodeId)).toEqual(["b"]);
  void store;
});

test("waiting does not use up attempts; only crashes do", async () => {
  const { s } = await open({ maxAttempts: 2 });
  s.enqueue(node("R", "a"));
  for (let i = 0; i < 3; i++) {
    expect(s.dispatch()).toHaveLength(1);
    expect(s.wait("R", "a", "d1", "ci", null)).toBe(true);
    s.signal("R", "ci");
  }
  s.dispatch();
  expect(s.agentExited("R", "a", "d1", "x")).toBe("requeued");
  s.dispatch();
  expect(s.agentExited("R", "a", "d1", "x")).toBe("failed");
});

test("a removed daemon is forgotten and does not get its work back", async () => {
  const { s, hub } = await open();
  s.enqueue(node("R", "a"));
  s.dispatch();
  expect(hub.daemonGone("d1")).toBe(1);
  expect(hub.heartbeat("d1").known).toBe(false);
  expect(s.dispatch()).toEqual([]);
});

test("signals are scoped, expire, are cleared on end; a wait with nothing to wait for is refused", async () => {
  const { s, hub } = await open();
  s.enqueue(node("R", "a"));
  s.enqueue({ ...node("R", "b"), role: "qa" });
  s.dispatch();
  s.signal("R", "ci", "b");
  expect(s.wait("R", "a", "d1", "ci", null)).toBe(true);
  expect(s.get("R", "a")?.state).toBe("waiting");
  expect(s.wait("R", "b", "d1", "ci", null)).toBe(true);
  expect(s.get("R", "b")?.state).toBe("ready");
  expect(() => s.wait("R", "b", "d1", null, null)).toThrow();
  s.signal("R", "old");
  t += 2 * 3600_000;
  hub.heartbeat("d1");
  expect(s.dispatch().map((d) => d.slot.nodeId)).toEqual(["b"]);
  expect(s.wait("R", "b", "d1", "old", null)).toBe(true);
  expect(s.get("R", "b")?.state).toBe("waiting");
  s.signal("R", "late", "b");
  s.cancel("R", "b");
  s.enqueue(node("R", "c"));
});

test("a daemon that re-registers without a role gives up the leases for it", async () => {
  const { s, hub } = await open();
  s.enqueue(node("R", "a"));
  s.dispatch();
  hub.register("d1", ["qa"], ["claude"]);
  expect(s.get("R", "a")?.state).toBe("ready");
});

// CYC-575 fix-3
test("a graph node the legacy worker is running is not leased", async () => {
  const { store, dir, s } = await open();
  const db = new Database(join(dir, "loop.db"));
  s.enqueue(node("R", "a"));
  graphRow(db, "a", "running", new Date(t).toISOString());
  expect(s.dispatch()).toEqual([]);
  expect(store.leases().active()).toEqual([]);
  // Once the legacy worker ends it, the slot is synced and still not run.
  db.query("UPDATE graph_nodes SET status = 'passed' WHERE node_id = 'a'").run();
  s.backfillFromGraph(AGENTS);
  expect(s.get("R", "a")?.state).toBe("succeeded");
  db.close();
  store.close();
});

test("turning node mode off ends leases and hands unfinished nodes back as pending", async () => {
  const { store, dir, s, hub } = await open();
  const db = new Database(join(dir, "loop.db"));
  graphRow(db, "a", "pending", new Date(t).toISOString());
  graphRow(db, "done", "passed", new Date(t).toISOString());
  s.enqueue(node("R", "a"));
  s.enqueue(node("R", "done"));
  s.backfillFromGraph(AGENTS);
  expect(hub.tick().dispatched.map((d) => d.slot.nodeId)).toEqual(["a"]);
  expect(s.handBackToLegacy()).toBe(1);
  expect(store.leases().active()).toEqual([]);
  expect(s.get("R", "a")).toBeUndefined();
  expect(s.get("R", "done")?.state).toBe("succeeded");
  const status = (id: string) =>
    (db.query("SELECT status FROM graph_nodes WHERE node_id = ?").get(id) as { status: string })
      .status;
  expect(status("a")).toBe("pending");
  expect(status("done")).toBe("passed");
  expect(s.handBackToLegacy()).toBe(0);
  db.close();
  store.close();
});

// CYC-575 fix-4 (QA #2-#6)
test("saving the graph again after a slot succeeds, cancels, or exhausts attempts never resets it", async () => {
  const { store, s, hub } = await open({ maxAttempts: 1 });
  const graph = buildGraph(
    "R",
    "plan_doc",
    [
      { id: "ok", title: "ok", goal: "g", dependsOn: [], filesHint: [], verify: ["bun test"] },
      { id: "can", title: "can", goal: "g", dependsOn: [], filesHint: [], verify: ["bun test"] },
      { id: "die", title: "die", goal: "g", dependsOn: [], filesHint: [], verify: ["bun test"] },
    ],
    new Date(t).toISOString(),
  );
  await store.saveGraph(graph);
  expect(s.backfillFromGraph(AGENTS)).toBe(3);

  // ok -> succeeded (uses coder slot on ws R, one at a time)
  expect(s.dispatch().map((d) => d.slot.nodeId)).toEqual(["can"]);
  expect(s.cancel("R", "can")).toBe(true);
  expect(s.dispatch().map((d) => d.slot.nodeId)).toEqual(["die"]);
  expect(hub.agentExited("R", "die", "d1", "crashed")).toBe("failed");
  expect(s.dispatch().map((d) => d.slot.nodeId)).toEqual(["ok"]);
  expect(s.complete("R", "ok", "d1", true)).toBe(true);

  // Results were written back to graph_nodes.
  const loaded = await store.loadGraph("R");
  expect(Object.fromEntries((loaded?.nodes ?? []).map((n) => [n.id, n.status]))).toEqual({
    ok: "passed",
    can: "blocked",
    die: "failed",
  });

  // Re-saving the graph later restamps updated_at on every row, but must not reset any terminal slot.
  t += 10_000;
  if (loaded === undefined) throw new Error("expected graph");
  await store.saveGraph(loaded);
  s.backfillFromGraph(AGENTS);
  expect(s.get("R", "ok")?.state).toBe("succeeded");
  expect(s.get("R", "can")?.state).toBe("canceled");
  expect(s.get("R", "die")?.state).toBe("failed");
  expect(s.dispatch()).toEqual([]);

  // Explicitly resetting `die` from failed -> pending DOES re-enable it with attempts = 0.
  t += 1000;
  await store.saveGraph({
    ...loaded,
    nodes: loaded.nodes.map((n) => (n.id === "die" ? { ...n, status: "pending" as const } : n)),
  });
  s.backfillFromGraph(AGENTS);
  expect(s.get("R", "die")?.state).toBe("ready");
  expect(s.get("R", "die")?.attempts).toBe(0);
  store.close();
});

test("node-scoped signals never overwrite each other; run-wide broadcasts wake both waiting and later nodes once", async () => {
  const { store, s } = await open();
  s.enqueue({ ...node("R", "a"), role: "qa" });
  s.enqueue({ ...node("R", "b"), role: "qa" });
  expect(s.dispatch().map((d) => d.slot.nodeId)).toEqual(["a", "b"]);

  // Early node-scoped signals for different nodes with the same ref coexist.
  expect(s.signal("R", "ci", "a")).toBe(0);
  expect(s.signal("R", "ci", "b")).toBe(0);
  expect(s.wait("R", "a", "d1", "ci", null)).toBe(true);
  expect(s.wait("R", "b", "d1", "ci", null)).toBe(true);
  expect([s.get("R", "a")?.state, s.get("R", "b")?.state]).toEqual(["ready", "ready"]);

  // Run-wide signal wakes an already-waiting node AND stays available for another node that waits later.
  expect(s.dispatch().map((d) => d.slot.nodeId)).toEqual(["a", "b"]);
  expect(s.wait("R", "a", "d1", "ci-run", null)).toBe(true);
  expect(s.get("R", "a")?.state).toBe("waiting");
  t += 1000;
  expect(s.signal("R", "ci-run")).toBe(1);
  expect(s.get("R", "a")?.state).toBe("ready");
  // Node b reaches wait after the run-wide signal already woke a: b still wakes immediately.
  expect(s.wait("R", "b", "d1", "ci-run", null)).toBe(true);
  expect(s.get("R", "b")?.state).toBe("ready");
  // Node a runs again and waits on the same ref before a new signal arrives: it must NOT double-wake.
  expect(s.dispatch().map((d) => d.slot.nodeId)).toEqual(["a", "b"]);
  expect(s.wait("R", "a", "d1", "ci-run", null)).toBe(true);
  expect(s.get("R", "a")?.state).toBe("waiting");
  store.close();
});

test("a lease is refused or fenced when the legacy worker takes the graph node", async () => {
  const { store, dir, s, hub } = await open();
  const db = new Database(join(dir, "loop.db"));
  graphRow(db, "a", "pending", new Date(t).toISOString());
  graphRow(db, "b", "running", new Date(t).toISOString());

  // Direct acquire refuses a graph node already running under the legacy path.
  expect(
    store.leases().acquire({
      runKey: "R",
      nodeId: "b",
      role: "coder",
      workspaceKey: "ws-R",
      owner: "d1",
      capability: "claude",
    }),
  ).toEqual({ ok: false, why: "graph_taken" });

  // Lease `a` while pending, then legacy worker starts `a`: heartbeat fences the lease immediately.
  s.backfillFromGraph(AGENTS);
  expect(s.dispatch().map((d) => d.slot.nodeId)).toEqual(["a"]);
  db.query("UPDATE graph_nodes SET status = 'running' WHERE run_key = 'R' AND node_id = 'a'").run();
  expect(hub.heartbeat("d1")).toEqual({ known: true, holds: [] });
  expect(store.leases().active()).toEqual([]);
  expect(s.complete("R", "a", "d1", true)).toBe(false);
  expect(s.dispatch()).toEqual([]);

  // Same fencing on complete() if heartbeat has not run yet.
  db.query("UPDATE graph_nodes SET status = 'pending' WHERE run_key = 'R' AND node_id = 'a'").run();
  s.backfillFromGraph(AGENTS);
  expect(s.dispatch().map((d) => d.slot.nodeId)).toEqual(["a"]);
  db.query("UPDATE graph_nodes SET status = 'running' WHERE run_key = 'R' AND node_id = 'a'").run();
  expect(s.complete("R", "a", "d1", true)).toBe(false);
  expect(store.leases().active()).toEqual([]);
  db.close();
  store.close();
});

test("backfill maps all roles explicitly, skips unknown roles and done runs, and syncs terminal mismatches", async () => {
  const { store, dir, s } = await open();
  const db = new Database(join(dir, "loop.db"));
  const addNode = (run: string, id: string, role: string, status = "pending", pos = 0) =>
    db
      .query(
        `INSERT INTO graph_nodes (run_key, node_id, position, origin, title, goal, depends_on, files_hint, verify, status, updated_at, role)
         VALUES (?, ?, ?, 'plan', ?, 'g', '[]', '[]', '[]', ?, ?, ?)`,
      )
      .run(run, id, pos, id, status, new Date(t).toISOString(), role);
  addNode("R", "r1", "reviewer", "pending", 0);
  addNode("R", "r2", "design", "pending", 1);
  addNode("R", "r3", "mystery_role", "pending", 2);
  // Done run should be skipped by backfill.
  db.query(
    `INSERT INTO runs (key, kind, phase, round, issue_id, issue_number, title, started_at, updated_at, state)
     VALUES ('DONE', 'dev', 'done', 0, 1, 1, 'done', ?, ?, '{}')`,
  ).run(new Date(t).toISOString(), new Date(t).toISOString());
  addNode("DONE", "d1", "dev", "pending", 0);

  expect(s.backfillFromGraph(AGENTS)).toBe(2);
  expect(s.get("R", "r1")?.role).toBe("reviewer");
  expect(s.get("R", "r2")?.role).toBe("research");
  expect(s.get("R", "r3")).toBeUndefined();
  expect(s.get("DONE", "d1")).toBeUndefined();

  // Terminal mismatch: slot was canceled, graph says passed -> sync corrects slot to succeeded.
  expect(s.cancel("R", "r1")).toBe(true);
  db.query("UPDATE graph_nodes SET status = 'passed' WHERE run_key = 'R' AND node_id = 'r1'").run();
  s.backfillFromGraph(AGENTS);
  expect(s.get("R", "r1")?.state).toBe("succeeded");
  db.close();
  store.close();
});

test("agentExited lease reason matches requeue vs exhausted; unknown concurrency key has clean error path", async () => {
  expect(() => resolveConcurrency({ unknownKey: 1 })).toThrow(/invalid concurrency:/);
  expect(() => resolveConcurrency({ unknownKey: 1 })).not.toThrow(/invalid concurrency\.:/);
  const { store, s, hub } = await open({ maxAttempts: 2 });
  s.enqueue(node("A", "a1"));
  const first = s.dispatch()[0]?.lease.id as number;
  expect(hub.agentExited("A", "a1", "d1", "oom")).toBe("requeued");
  expect(store.leases().get(first)?.reason).toBe("oom; retryable");
  const second = s.dispatch()[0]?.lease.id as number;
  expect(hub.agentExited("A", "a1", "d1", "oom")).toBe("failed");
  expect(store.leases().get(second)?.reason).toBe("oom; attempts exhausted");
  store.close();
});
