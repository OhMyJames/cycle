// CYC-575 fix-5: fence against late reports after the legacy path ended a node, cancel never frees dependents,
// rollback leaves legacy-running rows alone, backfill takes the configured agent and skips blocked runs, ownership
// of a graph node by its lease, stale signals, attempts across planned restarts, and de-duplicated registration.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/db/store.ts";
import { resolveConcurrency } from "../src/lease-config.ts";

let t = 0;
const iso = () => new Date(t).toISOString();
const open = async (cfg?: unknown) => {
  t = new Date("2026-11-29T00:00:00Z").getTime();
  const dir = await mkdtemp(join(tmpdir(), "nf-"));
  const store = SqliteStore.open(dir, () => new Date(t), resolveConcurrency(cfg));
  store.leases().registerDaemon("d1", ["coder", "qa", "reviewer", "research"], ["claude"]);
  const db = new Database(join(dir, "loop.db"));
  return { store, db, s: store.scheduler(), hub: store.hub() };
};
const node = (run: string, id: string) => ({
  runKey: run,
  nodeId: id,
  role: "coder" as const,
  workspaceKey: `ws-${run}`,
});
const AGENTS = { coder: "claude", qa: "claude", reviewer: "claude", research: "claude" };
const gRow = (
  db: Database,
  run: string,
  id: string,
  status: string,
  deps: string[] = [],
  role = "dev",
  pos = 0,
) =>
  db
    .query(
      `INSERT INTO graph_nodes (run_key, node_id, position, origin, title, goal, depends_on, files_hint, verify, status, updated_at, role)
       VALUES (?, ?, ?, 'planned', ?, 'g', ?, '[]', '["true"]', ?, ?, ?)`,
    )
    .run(run, id, pos, id, JSON.stringify(deps), status, iso(), role);
const gStatus = (db: Database, id: string) =>
  (db.query("SELECT status FROM graph_nodes WHERE node_id = ?").get(id) as { status: string })
    .status;

test("a late complete or wait after the legacy path ended the node changes nothing", async () => {
  const { db, s, hub } = await open();
  gRow(db, "R", "a", "pending");
  s.enqueue(node("R", "a"));
  hub.tick();
  db.query("UPDATE graph_nodes SET status = 'failed' WHERE node_id = 'a'").run();
  expect(s.complete("R", "a", "d1", true)).toBe(false);
  expect(gStatus(db, "a")).toBe("failed");
  expect(s.get("R", "a")?.state).toBe("failed");
  expect(hub.tick().dispatched).toEqual([]);

  gRow(db, "R", "b", "pending");
  s.enqueue({ ...node("R", "b"), workspaceKey: "other" });
  hub.tick();
  db.query("UPDATE graph_nodes SET status = 'passed' WHERE node_id = 'b'").run();
  expect(s.wait("R", "b", "d1", "ci:1", null)).toBe(false);
  expect(s.get("R", "b")?.state).toBe("succeeded");
});

test("a node its lease claimed is not fenced; a legacy-started one is", async () => {
  const { store, db, s, hub } = await open();
  gRow(db, "R", "a", "pending");
  gRow(db, "R", "b", "pending");
  s.enqueue(node("R", "a"));
  s.enqueue({ ...node("R", "b"), workspaceKey: "w2" });
  hub.tick();
  const la = store.leases().forNode("R", "a");
  const lb = store.leases().forNode("R", "b");
  expect(store.leases().claimGraph(la?.id ?? 0)).toBe(true);
  db.query("UPDATE graph_nodes SET status = 'running' WHERE node_id = 'b'").run(); // legacy
  expect(hub.heartbeat("d1").holds.map((h) => h.nodeId)).toEqual(["a"]);
  expect(store.leases().get(lb?.id ?? 0)?.releasedAt).not.toBeNull();
  expect(s.complete("R", "a", "d1", true)).toBe(true);
  expect(gStatus(db, "a")).toBe("passed");
  // A re-save of the graph keeps the owner mark.
  db.query(
    "INSERT INTO run_graphs (run_key, source, revision, current_node_id, created_at, updated_at) VALUES ('R', 'single', 1, NULL, ?, ?)",
  ).run(iso(), iso());
  const g = await store.loadGraph("R");
  if (g === undefined) throw new Error("graph");
  await store.saveGraph(g);
  expect(
    (
      db.query("SELECT scheduled_by FROM graph_nodes WHERE node_id = 'a'").get() as {
        scheduled_by: number | null;
      }
    ).scheduled_by,
  ).toBe(la?.id ?? 0);
});

test("a crashed claimed node goes back to pending and is retried", async () => {
  const { store, db, s, hub } = await open();
  gRow(db, "R", "a", "pending");
  s.enqueue(node("R", "a"));
  hub.tick();
  store.leases().claimGraph(store.leases().forNode("R", "a")?.id ?? 0);
  expect(hub.agentExited("R", "a", "d1")).toBe("requeued");
  expect(gStatus(db, "a")).toBe("pending");
  expect(hub.tick().dispatched.length).toBe(1);
});

test("canceling a node does not make its dependents ready", async () => {
  const { db, s, hub } = await open();
  gRow(db, "R", "a", "pending", [], "dev", 0);
  gRow(db, "R", "b", "pending", ["a"], "dev", 1);
  s.backfillFromGraph(AGENTS);
  expect(s.get("R", "b")).toBeUndefined();
  expect(s.cancel("R", "a")).toBe(true);
  expect(gStatus(db, "a")).toBe("blocked");
  s.backfillFromGraph(AGENTS);
  expect(s.get("R", "b")).toBeUndefined();
  expect(s.get("R", "a")?.state).toBe("canceled");
  expect(hub.tick().dispatched).toEqual([]);
});

test("handing back leaves a graph row the legacy worker is running alone", async () => {
  const { db, s, hub } = await open();
  gRow(db, "R", "a", "pending");
  s.enqueue(node("R", "a"));
  s.enqueue({ ...node("R", "b"), workspaceKey: "w2" });
  hub.tick();
  gRow(db, "R", "b", "running"); // the legacy worker took b after the slot was made
  expect(s.handBackToLegacy()).toBe(2);
  expect(gStatus(db, "b")).toBe("running");
  expect(gStatus(db, "a")).toBe("pending");
});

test("backfill takes the configured agent and never schedules a node without one", async () => {
  const { db, s, hub } = await open();
  s.registerDaemon("d2", ["qa"], ["codex"]);
  gRow(db, "R", "q", "pending", [], "qa", 0);
  gRow(db, "R", "c", "pending", [], "dev", 1);
  expect(s.backfillFromGraph({ qa: "codex" })).toBe(1);
  expect(s.get("R", "c")).toBeUndefined();
  expect(s.get("R", "q")?.capability).toBe("codex");
  const d = hub.tick().dispatched;
  expect(d.map((x) => [x.slot.nodeId, x.lease.owner, x.lease.capability])).toEqual([
    ["q", "d2", "codex"],
  ]);
});

test("a blocked work item is neither backfilled nor dispatched; ready_at starts from the run", async () => {
  const { db, s, hub } = await open();
  const run = (key: string, phase: string, at: string) =>
    db
      .query(
        `INSERT INTO runs (key, kind, phase, round, issue_id, issue_number, title, started_at, updated_at, state)
         VALUES (?, 'task', ?, 0, 1, 1, 't', ?, ?, '{}')`,
      )
      .run(key, phase, at, at);
  run("BL", "blocked", "2026-11-28T00:00:00Z");
  run("Z", "dev", "2026-11-28T02:00:00Z");
  run("Y", "dev", "2026-11-28T01:00:00Z");
  gRow(db, "BL", "a", "pending");
  gRow(db, "Z", "a", "pending");
  gRow(db, "Y", "a", "pending");
  expect(s.backfillFromGraph(AGENTS)).toBe(2);
  expect(s.get("Y", "a")?.readyAt).toBe("2026-11-28T01:00:00Z");
  s.enqueue(node("BL", "x"));
  expect(hub.tick().dispatched.map((d) => d.slot.runKey)).toEqual(["Y", "Z"]);
  expect(s.get("BL", "x")?.state).toBe("ready");
  expect(s.get("R", "none")).toBeUndefined();
});

test("a stale broadcast does not wake a later wait, and a bad wakeAt is refused", async () => {
  const { s, hub } = await open();
  s.enqueue(node("R", "a"));
  hub.tick();
  s.signal("R", "ci:x"); // before the node's lease: stale
  t += 1000;
  s.enqueue({ ...node("R", "b"), workspaceKey: "w2" });
  s.enqueue({ ...node("R", "c"), workspaceKey: "w3" });
  hub.tick();
  expect(() => s.wait("R", "b", "d1", null, "not a time")).toThrow(/wakeAt/);
  expect(s.wait("R", "b", "d1", "ci:x", null)).toBe(true);
  expect(s.get("R", "b")?.state).toBe("waiting");
  // One that arrives while the node runs still counts.
  t += 1000;
  s.signal("R", "ci:y");
  expect(s.wait("R", "c", "d1", "ci:y", null)).toBe(true);
  expect(s.get("R", "c")?.state).toBe("ready");
  s.wait("R", "a", "d1", null, "2026-12-01T00:00:00+08:00");
  expect(s.get("R", "a")?.wakeAt).toBe("2025-11-30T16:00:00.000Z".replace("2025", "2026"));
});

test("Loop downtime and a removed daemon do not count as attempts", async () => {
  const { s, hub } = await open({ maxAttempts: 2 });
  s.enqueue(node("R", "a"));
  hub.tick();
  t += 200_000;
  for (let i = 0; i < 3; i++) {
    expect(hub.recoverOnStart()).toBe(1);
    s.registerDaemon("d1", ["coder"], ["claude"]);
    hub.tick();
    t += 200_000;
  }
  expect(s.get("R", "a")?.attempts).toBe(0);
  expect(s.get("R", "a")?.state).toBe("running");
  hub.daemonGone("d1");
  expect(s.get("R", "a")?.attempts).toBe(0);
  expect(s.get("R", "a")?.state).toBe("ready");
});

test("registering de-duplicates roles and capabilities", async () => {
  const { store, hub } = await open();
  hub.register("d9", ["qa", "qa"], ["claude", "claude"]);
  const d = store
    .leases()
    .daemons()
    .find((x) => x.id === "d9");
  expect(d?.roles).toEqual(["qa"]);
  expect(d?.capabilities).toEqual(["claude"]);
});

test("a claimed node that waits is released, signalled, and leased again", async () => {
  const { store, db, s, hub } = await open();
  gRow(db, "R", "a", "pending");
  s.enqueue(node("R", "a"));
  hub.tick();
  store.leases().claimGraph(store.leases().forNode("R", "a")?.id ?? 0);
  expect(s.wait("R", "a", "d1", "ci:1", null)).toBe(true);
  expect(gStatus(db, "a")).toBe("pending");
  s.signal("R", "ci:1", "a");
  expect(s.get("R", "a")?.state).toBe("ready");
  expect(hub.tick().dispatched.length).toBe(1);
});
