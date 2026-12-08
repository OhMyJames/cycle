import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, SqliteStore } from "../src/db/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { devFlow } from "../src/flows/dev/index.ts";
import { PrFlow } from "../src/flows/pr/index.ts";
import { designFlow, ResearchFlow } from "../src/flows/research/index.ts";
import { todoIntake } from "../src/flows/ticket.ts";
import { PlanFlow } from "../src/operator/plan/index.ts";
import { githubForge } from "../src/ports/github.ts";
import { applyPatch, devOf } from "../src/store.ts";
import type { Issue } from "../src/types.ts";
import { execWorkspace } from "./exec-workspace.ts";
import {
  type CiResponse,
  config,
  done,
  FakeSessions,
  FakeTracker,
  greenCi,
  issue,
  makeExec,
  PASS,
  readyDescription,
  type World,
} from "./helpers.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ci-wait-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** An engine whose dev flow also has `watch`; `stop` ends a step after the phase under way. */
const setup = (
  issues: Issue[],
  watch?: () => Promise<void>,
  ci: CiResponse[] = [],
  over: Parameters<typeof config>[0] = {},
  forgeOpts: { useClock?: boolean } = {},
) => {
  const cfg = config({ stateDir: dir, ...over });
  const tracker = new FakeTracker(issues);
  const sessions = new FakeSessions({ dev: [done(), done()], qa: [done(PASS), done(PASS)] });
  const world: World = {
    fail: new Set(),
    calls: [],
    dirty: false,
    qaWrites: false,
    headSha: "abc",
    ciResponses: [...ci],
    ciLogs: {},
    prState: "OPEN",
    prMerge: [["MERGED", "UNKNOWN"]],
    mergeTreeOutput: "",
    ignoredDirs: "",
  };
  const stop = { value: false };
  let now = new Date("2026-11-28T00:00:00Z");
  const sleeps = { count: 0 };
  const logs: string[] = [];
  const clock = { now: () => now };
  const store = SqliteStore.open(cfg.stateDir, () => now);
  const exec = makeExec(world);
  const env = { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" };
  const engine = new Engine(
    {
      config: cfg,
      tracker,
      sessions,
      exec,
      store,
      clock,
      log: (line: string) => {
        logs.push(line);
      },
      env,
      sleep: async () => {
        sleeps.count++;
      },
      stopped: () => stop.value,
      forge: githubForge({
        exec,
        env,
        ...(forgeOpts.useClock === true ? { now: () => clock.now().getTime() } : {}),
      }),
      workspace: execWorkspace({
        exec,
        env,
        repoRoot: cfg.repoRoot,
        remote: cfg.remote,
        stateDir: cfg.stateDir,
      }),
    },
    (host) => ({
      flows: {
        dev: Object.assign(devFlow(host), watch === undefined ? {} : { watch }),
        research: new ResearchFlow(host),
        design: designFlow(host),
      },
      todo: todoIntake(host),
      plan: new PlanFlow(host),
      pr: new PrFlow(host),
    }),
  );
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  return { engine, tracker, sessions, store, stop, advance, world, sleeps, logs };
};

const ready = (over: Partial<Issue> = {}) => issue({ description: readyDescription, ...over });

/** A run that stopped after its dev phase, so it is unfinished and owned by nobody. */
const parked = async (s: ReturnType<typeof setup>) => {
  const turn = s.sessions.turn.bind(s.sessions);
  s.sessions.turn = async (...args: Parameters<typeof turn>) => {
    const r = await turn(...args);
    s.stop.value = true;
    return r;
  };
  await s.engine.step();
  s.stop.value = false;
  s.sessions.turn = turn;
  return (await s.store.load("CYC-1"))?.phase;
};

const events = async (s: ReturnType<typeof setup>, kind: string) =>
  (await s.store.events()).filter((e) => e.kind === kind);

test("a run with a wait that is not due is skipped: the work item is not read, and the worker takes the next one", async () => {
  const s = setup([ready(), ready({ id: 2, number: 2, key: "CYC-2" })]);
  expect(await parked(s)).toBe("verify");
  s.store.wait("CYC-1", "ci:o/r@abc", new Date("2026-11-28T00:10:00Z").toISOString());
  let reads = 0;
  const get = s.tracker.get.bind(s.tracker);
  s.tracker.get = async (n: number) => {
    if (n === 1) reads++;
    return get(n);
  };
  const result = await s.engine.step();
  expect(reads).toBe(0);
  expect(result.status).not.toBe("blocked");
  // the second work item was claimed meanwhile
  expect((await s.store.load("CYC-2"))?.key).toBe("CYC-2");
  expect((await s.store.load("CYC-1"))?.phase).toBe("verify");
  expect(s.store.waits("CYC-1")).toHaveLength(1);
});

test("with nothing else to do, a step on a waiting run is idle", async () => {
  const s = setup([ready()]);
  await parked(s);
  s.store.wait("CYC-1", "ci:o/r@abc", new Date("2026-11-28T00:10:00Z").toISOString());
  expect((await s.engine.step()).status).toBe("idle");
  expect(await events(s, "woken")).toHaveLength(0);
});

test("a signal wakes the run: waits cleared, woken written, recovered not", async () => {
  const s = setup([ready()]);
  await parked(s);
  s.store.wait("CYC-1", "ci:o/r@abc", new Date("2026-11-28T00:10:00Z").toISOString());
  expect(s.store.signal("ci:o/r@abc:settled:1", "ci:o/r@abc", "poll")).toBe(true);
  const result = await s.engine.step();
  expect(result.status).toBe("delivered");
  expect(s.store.waits("CYC-1")).toHaveLength(0);
  expect(await events(s, "woken")).toHaveLength(1);
  expect(await events(s, "recovered")).toHaveLength(0);
});

test("the recheck time wakes a run too", async () => {
  const s = setup([ready()]);
  await parked(s);
  s.store.wait("CYC-1", "ci:o/r@abc", new Date("2026-11-28T00:10:00Z").toISOString());
  expect((await s.engine.step()).status).toBe("idle");
  s.advance(11 * 60_000);
  expect((await s.engine.step()).status).toBe("delivered");
  expect(await events(s, "woken")).toHaveLength(1);
  expect(await events(s, "recovered")).toHaveLength(0);
});

test("a run without a wait is recovered as before", async () => {
  const s = setup([ready()]);
  await parked(s);
  await s.engine.step();
  expect(await events(s, "recovered")).toHaveLength(1);
  expect(await events(s, "woken")).toHaveLength(0);
});

test("watch calls the flows' watch, one at a time, and a failure only goes to the log", async () => {
  let running = 0;
  let peak = 0;
  let calls = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const s = setup([], async () => {
    calls++;
    running++;
    peak = Math.max(peak, running);
    await gate;
    running--;
    throw new Error("boom");
  });
  const first = s.engine.watch();
  await s.engine.watch(); // single flight: returns at once
  expect(calls).toBe(1);
  release();
  await first;
  expect(peak).toBe(1);
  // after it ended, the next call runs again
  await s.engine.watch();
  expect(calls).toBe(2);
});

const pending: CiResponse = {
  headRefOid: "abc",
  statusCheckRollup: [
    { name: "check", status: "COMPLETED", conclusion: "SUCCESS" },
    { name: "browser", status: "COMPLETED", conclusion: "SUCCESS" },
    { name: "integration", status: "IN_PROGRESS", conclusion: null },
  ],
};
const subjectOf = "ci:https://github.com/o/r/pull/9@abc";

/** What the checker does: a signal on the waiting run's subject. */
const wakeRun = (s: ReturnType<typeof setup>, n = 0) => {
  for (const w of s.store.waits("CYC-1")) s.store.signal(`${w.subject}:t${n}`, w.subject, "poll");
};

test("a ci step with CI still running registers a wait and returns waiting, without sleeping", async () => {
  const s = setup([ready()], undefined, [pending], { ciTimeoutMs: 30 * 60_000 });
  const result = await s.engine.step();
  expect(result).toEqual({ status: "waiting", key: "CYC-1", on: "ci" });
  expect(s.sleeps.count).toBe(0);
  const waits = s.store.waits("CYC-1");
  expect(waits).toHaveLength(1);
  expect(waits[0]?.subject).toBe(subjectOf);
  // the recheck is 10 minutes out at most
  expect(new Date(waits[0]?.recheckAt ?? "").getTime()).toBe(
    new Date("2026-11-28T00:10:00Z").getTime(),
  );
  const run = await s.store.load("CYC-1");
  const wait = run && devOf(run).ciWait;
  expect(wait?.sha).toBe("abc");
  expect(wait?.since).toBe("2026-11-28T00:00:00.000Z");
  const beat = s.store.heartbeats().find((b) => b.runKey === "CYC-1");
  expect(beat?.detail).toContain('"waitingOn":"ci"');
  expect(await events(s, "ci_waiting")).toHaveLength(1);
});

test("while a run waits for CI the worker takes the next work item", async () => {
  const s = setup([ready(), ready({ id: 2, number: 2, key: "CYC-2" })], undefined, [pending]);
  expect((await s.engine.step()).status).toBe("waiting");
  const next = await s.engine.step();
  expect(next.status).not.toBe("idle");
  expect((await s.store.load("CYC-2"))?.key).toBe("CYC-2");
  expect(s.store.waits("CYC-1")).toHaveLength(1);
});

test("a wake that finds CI still running registers again, keeps the start time and writes ci_waiting once", async () => {
  const s = setup([ready()], undefined, [pending, pending, greenCi("abc")]);
  await s.engine.step();
  s.advance(60_000);
  wakeRun(s);
  expect((await s.engine.step()).status).toBe("waiting");
  const run = await s.store.load("CYC-1");
  expect(run && devOf(run).ciWait?.since).toBe("2026-11-28T00:00:00.000Z");
  expect(await events(s, "ci_waiting")).toHaveLength(1);
  expect(await events(s, "woken")).toHaveLength(1);
  wakeRun(s, 1);
  expect((await s.engine.step()).status).toBe("delivered");
  expect(s.store.waits("CYC-1")).toHaveLength(0);
  expect((await s.store.load("CYC-1"))?.phase).toBe("done");
  expect(await events(s, "recovered")).toHaveLength(0);
});

test("the recheck at the deadline finds the timeout, counted from when waiting began", async () => {
  const s = setup([ready()], undefined, [pending, pending, pending], { ciTimeoutMs: 15 * 60_000 });
  await s.engine.step();
  s.advance(11 * 60_000);
  // woken by the recheck time, still running, not yet timed out: waits on, recheck is capped by the deadline
  expect((await s.engine.step()).status).toBe("waiting");
  expect(new Date(s.store.waits("CYC-1")[0]?.recheckAt ?? "").getTime()).toBe(
    new Date("2026-11-28T00:15:00Z").getTime(),
  );
  s.advance(5 * 60_000);
  const result = await s.engine.step();
  expect(result.status).toBe("blocked");
  if (result.status === "blocked") expect(result.reason).toContain("等待 CI 结果超时");
  expect(await events(s, "ci_timeout")).toHaveLength(1);
  expect(s.store.waits("CYC-1")).toHaveLength(0);
  const run = await s.store.load("CYC-1");
  expect(run && devOf(run).ciWait).toBeNull();
});

test("a restart keeps waiting: same start time, no second wait registration or rerun", async () => {
  const first = setup([ready()], undefined, [pending]);
  await first.engine.step();
  const since = devOf((await first.store.load("CYC-1")) as never).ciWait?.since;
  const second = setup([ready()], undefined, [pending, greenCi("abc")]);
  expect((await second.engine.step()).status).toBe("idle");
  wakeRun(second);
  second.advance(1000);
  expect((await second.engine.step()).status).toBe("waiting");
  const run = await second.store.load("CYC-1");
  expect(run && devOf(run).ciWait?.since).toBe(since);
  expect(second.world.calls.filter((c) => c.includes("gh run rerun"))).toHaveLength(0);
});

test("a run stopped in ci before this change, with no wait registered, registers one when it goes on", async () => {
  const s = setup([ready()], undefined, [pending, pending]);
  await s.engine.step();
  s.store.clearWaits("CYC-1");
  const run = await s.store.load("CYC-1");
  if (run === undefined) throw new Error("no run");
  await s.store.save(applyPatch(run, { dev: { ciWait: null } }));
  expect((await s.engine.step()).status).toBe("waiting");
  expect(s.store.waits("CYC-1")).toHaveLength(1);
  expect(await events(s, "recovered")).toHaveLength(1);
});

test("a red run is rerun once and a wake on the same commit does not rerun or release again", async () => {
  const red = (job: string): CiResponse => ({
    headRefOid: "abc",
    statusCheckRollup: [
      { name: "check", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "browser", status: "COMPLETED", conclusion: "SUCCESS" },
      {
        name: "integration",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: `https://github.com/o/r/actions/runs/20/job/${job}`,
      },
    ],
  });
  const s = setup([ready()], undefined, [
    red("777"), // first read: red, back to Dev
    red("777"), // before the rerun
    red("777"), // the rerun has not shown up
    red("777"), // a wake: still only the old attempt
    greenCi("abc"),
  ]);
  expect((await s.engine.step()).status).toBe("waiting");
  const waitedSince = devOf((await s.store.load("CYC-1")) as never).ciWait?.since;
  s.advance(1000);
  wakeRun(s);
  expect((await s.engine.step()).status).toBe("waiting");
  wakeRun(s, 1);
  expect((await s.engine.step()).status).toBe("delivered");
  expect(s.world.calls.filter((c) => c.includes("gh run rerun"))).toEqual([
    "gh run rerun 20 --failed",
  ]);
  expect(await events(s, "ci_rerun")).toHaveLength(1);
  expect(await events(s, "ci_waiting")).toHaveLength(1);
  expect(waitedSince).toBe("2026-11-28T00:00:00.000Z");
});

test("a person closing the PR while the run waits stops it at the next wake instead of waiting again", async () => {
  const s = setup([ready()], undefined, [pending, pending]);
  await s.engine.step();
  s.world.prState = "CLOSED";
  wakeRun(s);
  const result = await s.engine.step();
  expect(result.status).toBe("blocked");
  expect(s.store.waits("CYC-1")).toHaveLength(0);
});

test("a PR merged while the run waits counts as delivered at the next wake, with no new wait", async () => {
  const s = setup([ready()], undefined, [pending, pending]);
  await s.engine.step();
  s.world.prState = "MERGED";
  wakeRun(s);
  const result = await s.engine.step();
  expect(result.status).not.toBe("waiting");
  expect(s.store.waits("CYC-1")).toHaveLength(0);
});

test("a work item moved out of In Progress while the run waits stops it at the next wake", async () => {
  const s = setup([ready()], undefined, [pending, pending]);
  await s.engine.step();
  const item = s.tracker.issues.find((i) => i.key === "CYC-1");
  if (item) item.columnId = 25; // Canceled
  wakeRun(s);
  const result = await s.engine.step();
  expect(result.status).not.toBe("waiting");
  expect(s.store.waits("CYC-1")).toHaveLength(0);
});

const red = (job: string): CiResponse => ({
  headRefOid: "abc",
  statusCheckRollup: [
    { name: "check", status: "COMPLETED", conclusion: "SUCCESS" },
    { name: "browser", status: "COMPLETED", conclusion: "SUCCESS" },
    {
      name: "integration",
      status: "COMPLETED",
      conclusion: "FAILURE",
      detailsUrl: `https://github.com/o/r/actions/runs/20/job/${job}`,
    },
  ],
});

const isWoken = (s: ReturnType<typeof setup>) =>
  s.store.waits("CYC-1").some((w) => w.wokenAt !== null);

/** A run waiting on `pending`, then the CI the checker reads next. */
const waitingWith = async (next: CiResponse[], over: Parameters<typeof config>[0] = {}) => {
  const s = setup([ready()], undefined, [pending, ...next], { ciPollIntervalMs: 1000, ...over });
  expect((await s.engine.step()).status).toBe("waiting");
  s.advance(2000);
  return s;
};

test("the checker signals a run whose CI passed", async () => {
  const s = await waitingWith([greenCi("abc")]);
  await s.engine.watch();
  expect(isWoken(s)).toBe(true);
  // the checker moved nothing
  expect((await s.store.load("CYC-1"))?.phase).toBe("ci");
});

test("the checker signals a failed run, and a second look at the same wait signals nothing new", async () => {
  const s = await waitingWith([red("1"), red("1")]);
  await s.engine.watch();
  expect(isWoken(s)).toBe(true);
  expect(s.world.calls.filter((c) => c.includes("gh run rerun"))).toHaveLength(0);
  expect(s.world.calls.filter((c) => c.includes("gh run view"))).toHaveLength(0);
});

test("the checker does not count the old attempt just rerun as red", async () => {
  const s = setup(
    [ready()],
    undefined,
    [red("777"), red("777"), red("777"), red("777"), red("777")],
    {
      ciPollIntervalMs: 1000,
    },
  );
  expect((await s.engine.step()).status).toBe("waiting");
  s.advance(1000);
  wakeRun(s);
  expect((await s.engine.step()).status).toBe("waiting");
  s.advance(2000);
  await s.engine.watch();
  expect(isWoken(s)).toBe(false);
});

test("the checker signals a PR that conflicts with its base", async () => {
  const s = await waitingWith([pending]);
  s.world.prMerge = [["OPEN", "CONFLICTING"]];
  await s.engine.watch();
  expect(isWoken(s)).toBe(true);
});

test("the checker leaves a run whose CI is still running", async () => {
  const s = await waitingWith([pending]);
  await s.engine.watch();
  expect(isWoken(s)).toBe(false);
});

test("the checker is throttled to ciPollIntervalMs", async () => {
  const s = await waitingWith([pending, greenCi("abc")]);
  await s.engine.watch();
  expect(isWoken(s)).toBe(false);
  s.advance(500);
  await s.engine.watch();
  expect(isWoken(s)).toBe(false);
  s.advance(600);
  await s.engine.watch();
  expect(isWoken(s)).toBe(true);
});

test("a failed read is only logged, and signals nothing", async () => {
  const s = await waitingWith([]);
  s.world.fail.add("gh pr view");
  await s.engine.watch();
  expect(isWoken(s)).toBe(false);
  expect(s.logs.some((l) => l.includes("ci watch"))).toBe(true);
});

test("dev ci passes ciWait.since so a first read with 3 green checks still settles before declaring green", async () => {
  const buildFailed: CiResponse = {
    headRefOid: "abc",
    statusCheckRollup: [
      { name: "check", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "browser", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "integration", status: "COMPLETED", conclusion: "SUCCESS" },
      {
        name: "build",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: "https://github.com/o/r/actions/runs/900/job/901",
      },
    ],
  };
  const s = setup(
    [ready()],
    undefined,
    [greenCi("abc"), buildFailed, buildFailed],
    { ciPollIntervalMs: 5_000 },
    { useClock: true },
  );
  // First read already sees the new head with 3 green checks, but inside the settle window it must wait.
  expect(await s.engine.step()).toEqual({ status: "waiting", key: "CYC-1", on: "ci" });
  expect(s.store.waits("CYC-1")).toHaveLength(1);

  // 5s later, `build` appears and fails (count 3 -> 4): checker keeps waiting until count stabilizes.
  s.advance(5_000);
  await s.engine.watch();
  expect(isWoken(s)).toBe(false);

  // 5s later, count stabilizes at 4 with `build` failed: checker wakes the run.
  s.advance(5_000);
  await s.engine.watch();
  expect(isWoken(s)).toBe(true);
});

test("dev ci passes and moves to review when required checks are green and a non-required check is skipped", async () => {
  const greenWithSkippedDeploy: CiResponse = {
    headRefOid: "abc",
    statusCheckRollup: [
      { name: "check", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "browser", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "integration", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "deploy", status: "COMPLETED", conclusion: "SKIPPED" },
    ],
  };
  const s = setup(
    [ready()],
    undefined,
    [greenCi("abc"), greenWithSkippedDeploy, greenWithSkippedDeploy],
    { ciPollIntervalMs: 5_000 },
    { useClock: true },
  );

  // First read inside settle window waits with 3 green checks.
  expect(await s.engine.step()).toEqual({ status: "waiting", key: "CYC-1", on: "ci" });
  expect((await s.store.load("CYC-1"))?.phase).toBe("ci");

  // Simulate a restart losing in-memory observedChecks after the settle window has elapsed,
  // while the total check count also changed (3 -> 5) due to `build` (SUCCESS) + `deploy` (SKIPPED).
  const restarted = setup(
    [ready()],
    undefined,
    [greenWithSkippedDeploy, greenWithSkippedDeploy],
    { ciPollIntervalMs: 5_000 },
    { useClock: true },
  );
  restarted.advance(60_000);
  await restarted.engine.watch();
  expect(isWoken(restarted)).toBe(true);

  const result = await restarted.engine.step();
  expect(result.status).toBe("delivered");
  expect((await restarted.store.load("CYC-1"))?.phase).toBe("done");
  expect(restarted.store.waits("CYC-1")).toHaveLength(0);
  expect(await events(restarted, "ci_passed")).toHaveLength(1);
});

test("after a restart with an overdue wait (lost wake-up), engine.step() picks up the ci run, clears the wait, re-reads CI, and enters review when green", async () => {
  const s = setup(
    [ready()],
    undefined,
    [pending],
    { ciTimeoutMs: 30 * 60_000 },
    { useClock: true },
  );
  expect(await s.engine.step()).toEqual({ status: "waiting", key: "CYC-1", on: "ci" });
  expect((await s.store.load("CYC-1"))?.phase).toBe("ci");
  expect(s.store.waits("CYC-1")).toHaveLength(1);
  // recheck_at is capped at 10 minutes (CI_RECHECK_MS)
  expect(s.store.waits("CYC-1")[0]?.recheckAt).toBe("2026-11-28T00:10:00.000Z");

  // Simulate a restart where no watch() signal ever fired and 15 minutes have elapsed (recheck_at is in the past).
  const restarted = setup(
    [ready()],
    undefined,
    [greenCi("abc")],
    { ciTimeoutMs: 30 * 60_000 },
    { useClock: true },
  );
  restarted.advance(15 * 60_000);
  // Without calling watch(), engine.step() must pick up the overdue wait, clear it, re-read CI, and enter review -> delivered.
  const result = await restarted.engine.step();
  expect(result.status).toBe("delivered");
  expect((await restarted.store.load("CYC-1"))?.phase).toBe("done");
  expect(restarted.store.waits("CYC-1")).toHaveLength(0);
  expect(await events(restarted, "woken")).toHaveLength(1);
  expect(await events(restarted, "recovered")).toHaveLength(0);
  expect(await events(restarted, "ci_passed")).toHaveLength(1);
  expect(devOf((await restarted.store.load("CYC-1")) as never).ciWait).toBeNull();
});

test("a ci run with ciWait set and no waits row is recovered by engine.step(): re-reads CI and enters review when green, or re-registers a capped wait when pending", async () => {
  // Case 1: CI is still pending -> re-registers wait capped at min(CI_RECHECK_MS, remaining ciTimeoutMs) and keeps ciWait.since.
  const s = setup(
    [ready()],
    undefined,
    [pending, pending, greenCi("abc")],
    { ciTimeoutMs: 30 * 60_000 },
    { useClock: true },
  );
  expect(await s.engine.step()).toEqual({ status: "waiting", key: "CYC-1", on: "ci" });
  const originalSince = devOf((await s.store.load("CYC-1")) as never).ciWait?.since;
  expect(originalSince).toBe("2026-11-28T00:00:00.000Z");

  // Drop the waits row while keeping run.dev.ciWait intact.
  s.store.clearWaits("CYC-1");
  expect(s.store.waits("CYC-1")).toHaveLength(0);
  s.advance(5 * 60_000);

  expect(await s.engine.step()).toEqual({ status: "waiting", key: "CYC-1", on: "ci" });
  expect(s.store.waits("CYC-1")).toHaveLength(1);
  expect(s.store.waits("CYC-1")[0]?.recheckAt).toBe("2026-11-28T00:15:00.000Z");
  expect(devOf((await s.store.load("CYC-1")) as never).ciWait?.since).toBe(originalSince);
  expect(await events(s, "recovered")).toHaveLength(1);

  // Case 2: drop the waits row again when CI is now green -> engine.step() recovers, re-reads CI, and delivers via review.
  s.store.clearWaits("CYC-1");
  s.advance(2 * 60_000);
  const doneResult = await s.engine.step();
  expect(doneResult.status).toBe("delivered");
  expect((await s.store.load("CYC-1"))?.phase).toBe("done");
  expect(s.store.waits("CYC-1")).toHaveLength(0);
  expect(await events(s, "ci_passed")).toHaveLength(1);
});

test("project-scoped store picks up an overdue CI wait after restart and delivers when CI is green", async () => {
  const db = openDb(dir);
  try {
    let now = new Date("2026-12-08T16:36:00.000Z");
    const makeScoped = (ciResponses: CiResponse[]) => {
      const cfg = config({ stateDir: dir, ciTimeoutMs: 30 * 60_000 });
      const tk = ready({ key: "infra.CYC-612", number: 612, id: 612 });
      const tracker = new FakeTracker([tk]);
      const sessions = new FakeSessions({ dev: [done()], qa: [done(PASS)] });
      const world: World = {
        fail: new Set(),
        calls: [],
        dirty: false,
        qaWrites: false,
        headSha: "2e958d9b",
        ciResponses: [...ciResponses],
        ciLogs: {},
        prState: "OPEN",
        prMerge: [["MERGED", "UNKNOWN"]],
        mergeTreeOutput: "",
        ignoredDirs: "",
      };
      const exec = makeExec(world);
      const env = { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" };
      const store = SqliteStore.forProject(db, dir, "infra.CYC", () => now);
      const engine = new Engine(
        {
          config: cfg,
          tracker,
          sessions,
          exec,
          store,
          clock: { now: () => now },
          log: () => {},
          env,
          sleep: async () => {},
          stopped: () => false,
          forge: githubForge({ exec, env, now: () => now.getTime() }),
          workspace: execWorkspace({
            exec,
            env,
            repoRoot: cfg.repoRoot,
            remote: cfg.remote,
            stateDir: cfg.stateDir,
          }),
        },
        (host) => ({
          flows: {
            dev: devFlow(host),
            research: new ResearchFlow(host),
            design: designFlow(host),
          },
          todo: todoIntake(host),
          plan: new PlanFlow(host),
          pr: new PrFlow(host),
        }),
      );
      return { engine, store };
    };

    const pendingSha: CiResponse = { ...pending, headRefOid: "2e958d9b" };
    const before = makeScoped([pendingSha]);
    expect(await before.engine.step()).toEqual({
      status: "waiting",
      key: "infra.CYC-612",
      on: "ci",
    });
    expect(before.store.waits("infra.CYC-612")).toHaveLength(1);

    // Advance 19 minutes (simulating lost wake-up across restart).
    now = new Date(now.getTime() + 19 * 60_000);
    const after = makeScoped([greenCi("2e958d9b")]);
    const result = await after.engine.step();
    expect(result.status).toBe("delivered");
    expect((await after.store.load("infra.CYC-612"))?.phase).toBe("done");
    expect(after.store.waits("infra.CYC-612")).toHaveLength(0);
    expect(after.store.eventsOfKinds(["woken"], "infra.CYC-612")).toHaveLength(1);
    expect(after.store.eventsOfKinds(["ci_passed"], "infra.CYC-612")).toHaveLength(1);
  } finally {
    db.close();
  }
});
