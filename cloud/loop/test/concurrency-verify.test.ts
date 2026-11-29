// CYC-575 verification: config overrides, multi-workitem throughput, role caps over a long run, and
// opening a database made before the lease tables existed.

import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfigFile } from "../src/config-file.ts";
import { openDb } from "../src/db/db.ts";
import { MIGRATIONS } from "../src/db/schema.ts";
import { SqliteStore } from "../src/db/store.ts";
import { resolveConcurrency } from "../src/lease-config.ts";

const base = { repoRoot: "/r", projectKey: "CYC", stateDir: "/s", planKey: "k" };
const ROLES = ["coder", "qa", "reviewer", "research"] as const;

test("the config file's concurrency section overrides defaults and is validated at load", () => {
  const ok = parseConfigFile(
    JSON.stringify({ ...base, concurrency: { coder: 5, leaseSeconds: 120 } }),
  );
  const c = resolveConcurrency(ok.concurrency);
  expect(c.slots).toEqual({ coder: 5, qa: 2, reviewer: 2, research: 2 });
  expect(c.leaseMs).toBe(120_000);
  expect(c.heartbeatTimeoutMs).toBe(45_000);
  expect(resolveConcurrency(parseConfigFile(JSON.stringify(base)).concurrency).slots).toEqual({
    coder: 3,
    qa: 2,
    reviewer: 2,
    research: 2,
  });
  for (const bad of [
    { heartbeatSeconds: 30, heartbeatTimeoutSeconds: 30 },
    { heartbeatSeconds: 90, leaseSeconds: 60, heartbeatTimeoutSeconds: 120 },
    { coder: 0 },
    { fairness: "random" },
    { unknown: 1 },
  ])
    expect(() => parseConfigFile(JSON.stringify({ ...base, concurrency: bad }))).toThrow(
      /concurrency/,
    );
});

test("many work items drain through the default quotas; no role ever exceeds its cap", async () => {
  let t = new Date("2026-11-29T00:00:00Z").getTime();
  const store = SqliteStore.open(await mkdtemp(join(tmpdir(), "cv-")), () => new Date(t));
  const cfg = resolveConcurrency(undefined);
  const leases = store.leases(cfg);
  const s = store.scheduler();
  leases.registerDaemon("d1", [...ROLES], ["claude"]);
  leases.registerDaemon("d2", [...ROLES], ["claude"]);
  const total = 40;
  for (let i = 0; i < total; i++) {
    t += 10;
    s.enqueue({
      runKey: `W${i}`,
      nodeId: "n",
      role: ROLES[i % 4] as (typeof ROLES)[number],
      workspaceKey: `ws-${i}`,
    });
  }
  let done = 0;
  const order: string[] = [];
  for (let round = 0; round < 40 && done < total; round++) {
    for (const d of s.dispatch()) order.push(d.slot.runKey);
    for (const role of ROLES)
      expect(leases.active(role).length).toBeLessThanOrEqual(cfg.slots[role]);
    // Each running node either finishes or waits on CI (freeing its slot); waiters get signalled next round.
    for (const l of leases.active()) {
      const w = l.runKey.slice(1);
      if (
        Number(w) % 5 === 0 &&
        s.get(l.runKey, l.nodeId)?.state === "running" &&
        !order.includes(`${l.runKey}!`)
      ) {
        order.push(`${l.runKey}!`);
        expect(s.wait(l.runKey, l.nodeId, l.owner, `ci:${l.runKey}`, null)).toBe(true);
        t += 1;
        s.signal(`ci:${l.runKey}`);
      } else if (s.complete(l.runKey, l.nodeId, l.owner, true)) done++;
    }
    t += 1000;
  }
  expect(done).toBe(total);
  expect(leases.active()).toEqual([]);
  // first wave is the earliest ready nodes per role: coder gets 3 of W0,W4,W8,...
  expect(order.slice(0, 3)).toEqual(["W0", "W1", "W2"]);
});

test("a database from before the lease tables opens, keeps its graph and schedules new nodes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cv-old-"));
  const first = MIGRATIONS.findIndex((m) => /CREATE TABLE daemons/.test(m));
  expect(first).toBeGreaterThan(0);
  const old = openDb(dir, MIGRATIONS.slice(0, first));
  old.run(
    "INSERT INTO run_graphs (run_key, source, revision, current_node_id, created_at, updated_at) VALUES ('OLD', 'plan', 1, 'x', 't', 't')",
  );
  old.close();
  const store = SqliteStore.open(dir, () => new Date("2026-11-29T00:00:00Z"));
  const leases = store.leases(resolveConcurrency(undefined));
  const s = store.scheduler();
  expect(s.list()).toEqual([]);
  leases.registerDaemon("d1", ["coder"], ["claude"]);
  s.enqueue({ runKey: "OLD", nodeId: "x", role: "coder", workspaceKey: "w" });
  expect(s.dispatch().map((d) => d.slot.runKey)).toEqual(["OLD"]);
  store.close();
  const again = SqliteStore.open(dir, () => new Date("2026-11-29T00:00:00Z"));
  expect(again.scheduler().get("OLD", "x")?.state).toBe("running");
});
