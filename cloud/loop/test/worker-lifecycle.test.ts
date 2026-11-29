// CYC-575 inspection: pins the worker lifecycle as it is today, so the run-slot work can change it on purpose.
//
// What the code does now (src/loop.ts, src/engine/engine.ts, src/flows/dev/*):
// - Concurrency is one `runLoop` per worker (`--workers N` / `workers`), plus a cross-Project `Gate` (`gateStep`).
//   A step takes one run (`Engine.#choose`, serialised by `#exclusive`; the key is in `#active`) and `#drive`s it
//   through phases until it returns. So a worker holds a whole run, not a node or a session turn.
// - Graph nodes (`graph.ts`) are `pending|running|passed|failed|blocked|skipped`; `nextReadyNode` picks the first
//   pending node by `position` whose dependencies are done. Nodes run serially inside one run's step.
// - The only wait that releases the worker is CI (`flows/dev/ci.ts`): it writes a `waits` row, returns
//   `{status:"waiting"}`; `watch()` signals the subject, `#choose` skips `waiting` runs and wakes `due` ones.
//   Session turns, verify commands and merge waits still hold the worker.
// - Liveness is `heartbeats` (per run key, plus `__worker__`), written by phase and turn; there is no lease, no
//   owner daemon, and no per-role limit. A restart recovers runs by phase (`recovered` event), not by lease expiry.
import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/db/store.ts";
import { waitStateOf, wake } from "../src/engine/waiting.ts";
import { buildGraph, nextReadyNode, TaskNodeStatusSchema, updateGraphNode } from "../src/graph.ts";
import { createGate } from "../src/loop.ts";

const NOW = "2026-11-29T00:00:00Z";
const clock = new Date(NOW);

test("graph node statuses today have no ready/waiting/canceled; readiness is derived from dependencies", () => {
  expect(TaskNodeStatusSchema.options).toEqual([
    "pending",
    "running",
    "passed",
    "failed",
    "blocked",
    "skipped",
  ]);
  const graph = buildGraph(
    "CYC-1",
    "plan_doc",
    [
      { id: "b", title: "B", goal: "g", dependsOn: ["a"], filesHint: [], verify: ["true"] },
      { id: "a", title: "A", goal: "g", dependsOn: [], filesHint: [], verify: ["true"] },
    ],
    NOW,
  );
  expect(nextReadyNode(graph)?.id).toBe("a");
  // A running node is not offered again, and its dependents stay unready until it passes.
  const running = updateGraphNode(graph, "a", { status: "running" }, NOW, "a");
  expect(nextReadyNode(running)).toBeUndefined();
  const passed = updateGraphNode(running, "a", { status: "passed" }, NOW, null);
  expect(nextReadyNode(passed)?.id).toBe("b");
});

test("a run that waits on CI is skipped until its subject is signalled, then woken exactly once", async () => {
  const store = await SqliteStore.open(await mkdtemp(join(tmpdir(), "wl-")), () => clock);
  const recheck = new Date(clock.getTime() + 600_000).toISOString();
  expect(waitStateOf(store, "CYC-1")).toBe("none");
  store.transaction((tx) => tx.wait("CYC-1", "ci:o/r@sha", recheck));
  expect(waitStateOf(store, "CYC-1")).toBe("waiting");
  store.transaction((tx) => tx.signal("ci:o/r@sha:settled", "ci:o/r@sha", "poll"));
  expect(waitStateOf(store, "CYC-1")).toBe("due");
  await wake(store, "CYC-1", "ci");
  expect(waitStateOf(store, "CYC-1")).toBe("none");
  store.close();
});

test("the existing gate limits steps, not roles: any run kind takes any permit and a waiting run frees it", async () => {
  const gate = createGate(2);
  expect(await gate.acquire()).toBe(true);
  expect(await gate.acquire()).toBe(true);
  let third = false;
  const pending = gate.acquire().then((ok) => {
    third = ok;
  });
  await Promise.resolve();
  expect(third).toBe(false);
  gate.release();
  await pending;
  expect(third).toBe(true);
  expect(gate.active()).toBe(2);
});
