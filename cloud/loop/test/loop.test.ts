import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigFiles, parseConfigFiles } from "../src/config-file.ts";
import {
  effectiveWorkers,
  idleIntervalMs,
  type LoopSpec,
  parseWorkers,
  runLoop,
  runLoops,
  workerSpecs,
} from "../src/loop.ts";

const p = (key: string, stateDir: string) => ({
  repoRoot: "/r",
  projectKey: key,
  stateDir,
  planKey: "k",
});

test("a Project stuck in a step does not hold up the other", { timeout: 5000 }, async () => {
  let stop = false;
  let b = 0;
  const logs: string[] = [];
  const base = { once: false, intervalMs: 1, log: (l: string) => logs.push(l) };
  const never = new Promise<{ status: string }>(() => {});
  const specs: LoopSpec[] = [
    { ...base, name: "A", step: () => never, stopped: () => stop },
    {
      ...base,
      name: "B",
      step: async () => {
        b += 1;
        if (b === 2) throw new Error("boom");
        if (b >= 4) stop = true;
        return { status: "idle" };
      },
      stopped: () => stop,
    },
  ];
  // A never returns, so only B can finish; race against it by not awaiting A.
  const done = runLoops(specs.slice(1));
  void runLoops(specs.slice(0, 1));
  await done;
  expect(b).toBe(4);
  expect(logs.some((l) => l.includes("[B] step failed: boom"))).toBe(true);
});

test("with once, every loop runs and the first error is raised", async () => {
  let ran = 0;
  const base = { once: true, intervalMs: 1, log: () => {}, stopped: () => false };
  const specs: LoopSpec[] = [
    {
      ...base,
      name: "A",
      step: async () => {
        throw new Error("bad");
      },
    },
    {
      ...base,
      name: "B",
      step: async () => {
        ran += 1;
        return { status: "idle" };
      },
    },
  ];
  await expect(runLoops(specs)).rejects.toThrow("bad");
  expect(ran).toBe(1);
});

test("a list of Projects is parsed; a single-Project file is a list of one", () => {
  const two = parseConfigFiles(JSON.stringify({ projects: [p("A", "/sa"), p("B", "/sb")] }));
  expect(two.map((x) => x.projectKey)).toEqual(["A", "B"]);
  expect(parseConfigFiles(JSON.stringify(p("A", "/sa")))).toHaveLength(1);
  expect(() => parseConfigFiles(JSON.stringify({ projects: [] }))).toThrow("non-empty");
});

test("two Projects with the same stateDir fail at start", async () => {
  const raw = JSON.stringify({ projects: [p("A", "/same"), p("B", "/same/")] });
  expect(() => parseConfigFiles(raw)).toThrow("share stateDir");
  const dir = await mkdtemp(join(tmpdir(), "al-multi-"));
  const path = join(dir, "c.json");
  await writeFile(path, raw, { mode: 0o600 });
  await expect(loadConfigFiles(path)).rejects.toThrow("share stateDir");
});

test("a bad Project is named by its position", () => {
  const { planKey: _, ...bad } = p("B", "/sb");
  expect(() => parseConfigFiles(JSON.stringify({ projects: [p("A", "/sa"), bad] }))).toThrow(
    "projects[1]: missing required planKey",
  );
});

test("parseWorkers: absent is 1, only positive integers pass", () => {
  expect(parseWorkers(undefined)).toBe(1);
  expect(parseWorkers("3")).toBe(3);
  for (const bad of ["0", "-1", "1.5", "abc", ""]) expect(() => parseWorkers(bad)).toThrow();
});

test("effective workers: once and dry-run give 1, then flag over file over 1", () => {
  const o = { once: false, dryRun: false, flag: undefined, file: undefined };
  expect(effectiveWorkers({ ...o, once: true, flag: 3, file: 3 })).toBe(1);
  expect(effectiveWorkers({ ...o, dryRun: true, flag: 3 })).toBe(1);
  expect(effectiveWorkers({ ...o, flag: 2, file: 5 })).toBe(2);
  expect(effectiveWorkers({ ...o, file: 5 })).toBe(5);
  expect(effectiveWorkers(o)).toBe(1);
});

test("workerSpecs: names carry #1, #2 only when there is more than one", () => {
  const base = {
    step: async () => ({ status: "idle" }),
    once: false,
    intervalMs: 1,
    log: () => {},
    stopped: () => false,
  };
  expect(workerSpecs(base, "CYC", 2).map((s) => s.name)).toEqual(["CYC#1", "CYC#2"]);
  expect(workerSpecs(base, "CYC", 1).map((s) => s.name)).toEqual(["CYC"]);
});

test("two workers: one stuck in step, the other goes on; each leaves after its current step", {
  timeout: 5000,
}, async () => {
  let stop = false;
  let release: (v: { status: string }) => void = () => {};
  let fast = 0;
  let calls = 0;
  const logs: string[] = [];
  const specs = workerSpecs(
    {
      step: () => {
        calls += 1;
        if (calls === 1)
          return new Promise<{ status: string }>((r) => {
            release = r;
          });
        fast += 1;
        if (fast === 3) stop = true;
        return Promise.resolve({ status: "idle" });
      },
      once: false,
      intervalMs: 1,
      log: (l) => logs.push(l),
      stopped: () => stop,
    },
    "P",
    2,
  );
  const all = runLoops(specs);
  while (!stop) await Bun.sleep(1);
  expect(fast).toBe(3);
  let finished = false;
  void all.then(() => {
    finished = true;
  });
  await Bun.sleep(20);
  expect(finished).toBe(false);
  release({ status: "idle" });
  await all;
  expect(calls).toBe(4);
  expect(logs.some((l) => l.startsWith("[P#1]"))).toBe(true);
  expect(logs.some((l) => l.startsWith("[P#2]"))).toBe(true);
});

test("idle interval: --interval, else the tuning's intervalSeconds, else 60 seconds", () => {
  expect(idleIntervalMs(5, 20)).toBe(5000);
  expect(idleIntervalMs(undefined, 20)).toBe(20_000);
  expect(idleIntervalMs(undefined, undefined)).toBe(60_000);
});

test("a changed interval shows at the next idle wait", async () => {
  let stop = false;
  let seconds: number | undefined;
  const waits: number[] = [];
  let n = 0;
  await runLoop({
    name: "A",
    once: false,
    log: () => {},
    stopped: () => stop,
    intervalMs: () => idleIntervalMs(undefined, seconds),
    step: async () => {
      n += 1;
      if (n === 2) seconds = 7;
      if (n === 3) stop = true;
      return { status: "idle" };
    },
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  expect(waits).toEqual([60_000, 7000]);
});

test("gate: global and per-Project limits, FIFO, hand-over", { timeout: 5000 }, async () => {
  const { createGate, gateStep } = await import("../src/loop.ts");
  const gate = createGate(2);
  const logs: string[] = [];
  let running = 0;
  let peak = 0;
  const perProject: Record<string, number> = { A: 0, B: 0 };
  const started: string[] = [];
  const releases: Array<() => void> = [];
  const mk = (project: string, id: string) =>
    gateStep(
      async () => {
        running += 1;
        perProject[project] = (perProject[project] ?? 0) + 1;
        peak = Math.max(peak, running);
        started.push(id);
        await new Promise<void>((r) => releases.push(r));
        running -= 1;
        perProject[project] = (perProject[project] ?? 0) - 1;
        return { status: "done" };
      },
      gate,
      id,
      (l) => logs.push(l),
    );
  const runs = ["A1", "A2", "B1", "B2"].map((id) => mk(id[0] as string, id)());
  await Bun.sleep(5);
  expect(started).toEqual(["A1", "A2"]);
  expect(gate.waiting()).toBe(2);
  releases.shift()?.();
  await Bun.sleep(5);
  expect(started).toEqual(["A1", "A2", "B1"]);
  releases.shift()?.();
  await Bun.sleep(5);
  expect(started).toEqual(["A1", "A2", "B1", "B2"]);
  while (releases.length > 0) releases.shift()?.();
  await Promise.all(runs);
  expect(peak).toBe(2);
  expect(gate.active()).toBe(0);
  expect(logs).toHaveLength(2);
  for (const l of logs)
    expect(l).toMatch(/^\[B\d\] waiting for a slot \(running 2\/2, queued \d\)$/);
});

test("gate: workers per Project still bound by the specs", { timeout: 5000 }, async () => {
  const { createGate, gateStep } = await import("../src/loop.ts");
  const gate = createGate(3);
  let stop = false;
  let running = 0;
  let peak = 0;
  let done = 0;
  const step = gateStep(
    async () => {
      running += 1;
      peak = Math.max(peak, running);
      await Bun.sleep(2);
      running -= 1;
      done += 1;
      if (done >= 12) stop = true;
      return { status: "done" };
    },
    gate,
    "P",
    () => {},
  );
  const base = { once: false, intervalMs: 1, log: () => {}, stopped: () => stop, step };
  await runLoops([...workerSpecs(base, "P", 2), ...workerSpecs(base, "Q", 2)]);
  expect(peak).toBeLessThanOrEqual(3);
  expect(peak).toBeGreaterThan(0);
});

test("gate: close wakes waiters without hanging", { timeout: 5000 }, async () => {
  const { createGate, gateStep } = await import("../src/loop.ts");
  const gate = createGate(1);
  const hold = new Promise<void>((r) => setTimeout(r, 50));
  let ran = 0;
  const step = gateStep(
    async () => {
      ran += 1;
      await hold;
      return { status: "done" };
    },
    gate,
    "A",
    () => {},
  );
  const first = step();
  const waiters = [step(), step()];
  await Bun.sleep(5);
  gate.close();
  expect(await Promise.all(waiters)).toEqual([{ status: "idle" }, { status: "idle" }]);
  expect(await step()).toEqual({ status: "idle" });
  await first;
  expect(ran).toBe(1);
  expect(gate.active()).toBe(0);
});

test("gate: slow wait logs a warning with counts only", { timeout: 5000 }, async () => {
  const { createGate, gateStep } = await import("../src/loop.ts");
  const gate = createGate(1);
  const logs: string[] = [];
  const first = gateStep(
    () => Bun.sleep(40).then(() => ({ status: "done" })),
    gate,
    "A",
    () => {},
  )();
  const second = gateStep(
    async () => ({ status: "done" }),
    gate,
    "B",
    (l) => logs.push(l),
    10,
  )();
  await Promise.all([first, second]);
  expect(logs).toHaveLength(2);
  expect(logs[1]).toBe("[B] still waiting for a slot after 10ms (running 1/1, queued 1)");
});
