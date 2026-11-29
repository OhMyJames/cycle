import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfigFile } from "../src/config-file.ts";
import { SqliteStore } from "../src/db/store.ts";
import { resolveConcurrency } from "../src/lease-config.ts";

let t = new Date("2026-11-29T00:00:00Z").getTime();
const open = async (cfg?: unknown) => {
  t = new Date("2026-11-29T00:00:00Z").getTime();
  const store = await SqliteStore.open(await mkdtemp(join(tmpdir(), "lease-")), () => new Date(t));
  const leases = store.leases(resolveConcurrency(cfg));
  leases.registerDaemon("d1", ["coder", "qa", "reviewer", "research"], ["claude"]);
  return { store, leases };
};
const want = (role: "coder" | "qa", n: string, ws = `ws-${n}`) => ({
  runKey: "CYC-1",
  nodeId: n,
  role,
  workspaceKey: ws,
  owner: "d1",
  capability: "claude",
});

test("defaults and validation", () => {
  const c = resolveConcurrency(undefined);
  expect(c.slots).toEqual({ coder: 3, qa: 2, reviewer: 2, research: 2 });
  expect([c.leaseMs, c.heartbeatMs, c.heartbeatTimeoutMs]).toEqual([90_000, 15_000, 45_000]);
  expect(resolveConcurrency({ coder: 5 }).slots.coder).toBe(5);
  expect(() => resolveConcurrency({ heartbeatSeconds: 30, heartbeatTimeoutSeconds: 30 })).toThrow(
    /heartbeatTimeoutSeconds/,
  );
  expect(() => resolveConcurrency({ heartbeatSeconds: 20, leaseSeconds: 20 })).toThrow(
    /leaseSeconds/,
  );
  expect(() => resolveConcurrency({ coder: 0 })).toThrow(/concurrency.coder/);
  expect(() => resolveConcurrency({ bogus: 1 })).toThrow();
  const base = { repoRoot: "/r", projectKey: "CYC", stateDir: "/s", planKey: "k" };
  expect(parseConfigFile(JSON.stringify({ ...base, concurrency: { qa: 4 } })).concurrency?.qa).toBe(
    4,
  );
  expect(() =>
    parseConfigFile(JSON.stringify({ ...base, concurrency: { heartbeatSeconds: 60 } })),
  ).toThrow(/heartbeatTimeoutSeconds/);
});

test("role quota is never exceeded and a release frees the slot", async () => {
  const { leases } = await open();
  for (const n of ["a", "b", "c"]) expect(leases.acquire(want("coder", n)).ok).toBe(true);
  expect(leases.acquire(want("coder", "d"))).toEqual({ ok: false, why: "role_full" });
  expect(leases.acquire(want("qa", "q1")).ok).toBe(true);
  expect(leases.acquire(want("qa", "q2")).ok).toBe(true);
  expect(leases.acquire(want("qa", "q3"))).toEqual({ ok: false, why: "role_full" });
  const a = leases.forNode("CYC-1", "a");
  expect(leases.end(a?.id as number, "released")).toBe(true);
  expect(leases.end(a?.id as number, "succeeded")).toBe(false); // idempotent, first outcome stays
  expect(leases.get(a?.id as number)?.outcome).toBe("released");
  expect(leases.acquire(want("coder", "d")).ok).toBe(true);
});

test("one active lease per node; coder workspaces are exclusive", async () => {
  const { leases } = await open();
  expect(leases.acquire(want("coder", "a", "w")).ok).toBe(true);
  expect(leases.acquire(want("coder", "a", "w2"))).toEqual({ ok: false, why: "node_leased" });
  expect(leases.acquire(want("coder", "b", "w"))).toEqual({ ok: false, why: "workspace_busy" });
  expect(leases.acquire(want("qa", "c", "w")).ok).toBe(true); // read-only roles share the workspace
});

test("daemon must be registered, capable and alive", async () => {
  const { leases } = await open();
  expect(leases.acquire({ ...want("coder", "a"), owner: "ghost" })).toEqual({
    ok: false,
    why: "daemon_unfit",
  });
  expect(leases.acquire({ ...want("coder", "a"), capability: "codex" })).toEqual({
    ok: false,
    why: "daemon_unfit",
  });
  leases.registerDaemon("d2", ["qa"], ["claude"]);
  expect(leases.acquire({ ...want("coder", "a"), owner: "d2" })).toEqual({
    ok: false,
    why: "daemon_unfit",
  });
  t += 46_000;
  expect(leases.acquire(want("coder", "a"))).toEqual({ ok: false, why: "daemon_unfit" });
});

test("heartbeat renews; expiry and silent daemons are reclaimed once", async () => {
  const { leases } = await open();
  const first = leases.acquire(want("coder", "a"));
  if (!first.ok) throw new Error("no lease");
  t += 40_000;
  expect(leases.heartbeat("d1")).toBe(true);
  expect(leases.heartbeat("nobody")).toBe(false);
  expect(leases.reapExpired()).toEqual([]);
  expect(leases.get(first.lease.id)?.expiresAt).toBe(new Date(t + 90_000).toISOString());
  t += 46_000; // beats stopped
  const gone = leases.reapSilentDaemons();
  expect(gone.map((l) => [l.nodeId, l.outcome])).toEqual([["a", "daemon_lost"]]);
  expect(gone[0]?.reason).toContain("retryable");
  expect(leases.reapSilentDaemons()).toEqual([]);
  expect(leases.renew(first.lease.id, "d1")).toBe(false);
  expect(leases.acquire(want("coder", "a")).ok).toBe(false); // daemon still silent
  leases.heartbeat("d1");
  expect(leases.acquire(want("coder", "a")).ok).toBe(true);
});

test("expired leases are reclaimed after a restart and survive reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lease-"));
  t = new Date("2026-11-29T00:00:00Z").getTime();
  const s1 = SqliteStore.open(dir, () => new Date(t));
  const l1 = s1.leases(resolveConcurrency(undefined));
  l1.registerDaemon("d1", ["coder"], ["claude"]);
  expect(l1.acquire(want("coder", "a")).ok).toBe(true);
  s1.close();
  t += 100_000;
  const s2 = SqliteStore.open(dir, () => new Date(t));
  const l2 = s2.leases(resolveConcurrency(undefined));
  expect(l2.active()).toHaveLength(1);
  expect(l2.reapExpired().map((l) => l.outcome)).toEqual(["expired"]);
  expect(l2.active()).toEqual([]);
  expect(l2.reapOwner("d1", "agent exited")).toEqual([]);
});
