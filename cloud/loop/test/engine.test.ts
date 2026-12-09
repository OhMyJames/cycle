import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CriteriaBook } from "../src/criteria.ts";
import { SqliteStore } from "../src/db/store.ts";
import { Engine } from "../src/engine/engine.ts";
import type { Flow, Intake } from "../src/engine/flow.ts";
import { PrFlow } from "../src/flows/pr/index.ts";
import { PlanFlow } from "../src/operator/plan/index.ts";
import { DevStateSchema, type RunRecord } from "../src/store.ts";
import { config, FakeSessions, FakeTracker, issue, makeExec } from "./helpers.ts";

const source = readFile(new URL("../src/engine/engine.ts", import.meta.url), "utf8");

test("the engine stays under 600 lines", async () => {
  expect((await source).trimEnd().split("\n").length).toBeLessThanOrEqual(600);
});

test("the engine does not import the dev flow, the github port or the git port", async () => {
  const specs = [...(await source).matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
    (m) => m[1] ?? "",
  );
  expect(specs.length).toBeGreaterThan(0);
  for (const s of specs) {
    expect(s).not.toMatch(/flows\/dev|ports\/github|ports\/git(\.ts)?$/);
  }
});

test("runIfInactive refuses while a blocked run is being chosen or resumed by step()", async () => {
  const dir = await mkdtemp(join(tmpdir(), "engine-inactive-"));
  try {
    const cfg = config({ stateDir: dir, blockedReminderDays: 0 });
    const clock = { now: () => new Date("2026-11-29T00:00:00Z") };
    const store = SqliteStore.open(dir, () => clock.now());
    const tk = issue({ key: "CYC-590", number: 590, columnId: cfg.columns.todo });
    const tracker = new FakeTracker([tk]);
    let enterChoose!: () => void;
    const inChoose = new Promise<void>((r) => {
      enterChoose = r;
    });
    let releaseChoose!: () => void;
    const holdChoose = new Promise<void>((r) => {
      releaseChoose = r;
    });
    let enterResume!: () => void;
    const inResume = new Promise<void>((r) => {
      enterResume = r;
    });
    let releaseResume!: () => void;
    const holdResume = new Promise<void>((r) => {
      releaseResume = r;
    });
    const blockedRun: RunRecord = {
      key: "CYC-590",
      kind: "dev",
      dev: DevStateSchema.parse({}),
      issueId: tk.id,
      issueNumber: tk.number,
      title: tk.title,
      phase: "blocked",
      round: 1,
      worktree: null,
      localBranch: null,
      remoteBranch: "auto/cyc-590",
      devSessionId: "s-1",
      qaSessionId: null,
      replacedSessions: [],
      blockedReason: "stuck",
      resumeFrom: "dev",
      findings: null,
      cleanedAt: null,
      cleanupNote: null,
      startedAt: "2026-11-29T00:00:00.000Z",
      updatedAt: "2026-11-29T00:00:00.000Z",
    };
    await store.save(blockedRun);
    await store.saveCriteria(
      "CYC-590",
      CriteriaBook.fromSpecs([{ text: "ok", verify: [["true"]] }]),
    );
    const devFlow: Flow = {
      kind: "dev",
      firstPhase: "dev",
      phases: {
        dev: {
          field: "dev",
          step: async () => ({ status: "idle" }),
        },
      },
      qa: { role: "qa", title: (key) => key, subject: "ok", readRoots: () => undefined },
      enabled: () => true,
      open: () => {
        throw new Error("unused");
      },
      stillWanted: async () => {
        enterChoose();
        await holdChoose;
        return { issue: tk, byPerson: true };
      },
      stillMine: async () => true,
      recheck: () => undefined,
      putBack: async (r) => {
        enterResume();
        await holdResume;
        return r;
      },
      block: async () => ({ status: "idle" }),
      whenDone: async () => "keep",
    };
    const idleIntake: Intake = {
      want: async () => ({ idle: "none" }),
      reject: async () => {},
    };
    const exec = makeExec({
      fail: new Set(),
      calls: [],
      dirty: false,
      qaWrites: false,
      headSha: "abc",
      ciResponses: [],
      ciLogs: {},
      prState: "OPEN",
      prMerge: [],
      mergeTreeOutput: "",
      ignoredDirs: "",
    });
    const engine = new Engine(
      {
        config: cfg,
        tracker,
        sessions: new FakeSessions({ dev: [], qa: [] }),
        exec,
        store,
        clock,
        log: () => {},
        env: { PATH: "/bin" },
        sleep: async () => {},
        stopped: () => false,
        forge: {} as never,
        workspace: {} as never,
      },
      (host) => ({
        flows: { dev: devFlow, research: devFlow, design: devFlow },
        todo: idleIntake,
        plan: new PlanFlow(host),
        pr: new PrFlow(host),
      }),
    );

    // 1a. While #choose holds #exclusive longer than waitMs, runIfInactive returns busy (not active) without queuing.
    const stepPromise = engine.step();
    await inChoose;
    let called = false;
    const busyResult = await Promise.race([
      engine.runIfInactive(
        "CYC-999",
        () => {
          called = true;
          return "dismissed";
        },
        20,
      ),
      Bun.sleep(300).then(() => "timed_out" as const),
    ]);
    expect(busyResult).toEqual({ status: "busy" });
    expect(called).toBe(false);

    // 1b. When #choose releases #exclusive within waitMs:
    //     - an unrelated idle key proceeds and runs fn;
    //     - the key that #choose just activated is refused as active without running fn.
    const waitUnrelated = engine.runIfInactive("CYC-999", () => "after-choose", 500);
    const waitChosen = engine.runIfInactive(
      "CYC-590",
      () => {
        called = true;
        return "should-not-run";
      },
      500,
    );
    releaseChoose();
    await inResume;
    expect(await waitUnrelated).toEqual({ status: "ok", value: "after-choose" });
    expect(await waitChosen).toEqual({ status: "active" });
    expect(called).toBe(false);

    // 2. While #resume holds #active (after #exclusive released), runIfInactive refuses CYC-590 immediately,
    //    and allows an unrelated key because #exclusive is no longer held.
    expect(
      await engine.runIfInactive("CYC-590", () => {
        called = true;
        return "dismissed";
      }),
    ).toEqual({ status: "active" });
    expect(called).toBe(false);
    expect(await engine.runIfInactive("CYC-999", () => "unrelated")).toEqual({
      status: "ok",
      value: "unrelated",
    });

    releaseResume();
    await stepPromise;

    // 3. After step() finishes and releases #active, runIfInactive runs fn normally.
    expect(await engine.runIfInactive("CYC-590", () => "ok")).toEqual({
      status: "ok",
      value: "ok",
    });
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("active turn throttles heartbeat.at renewal without extending deadline, and preserves person wait (CYC-600)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "engine-hb-"));
  try {
    let nowMs = Date.parse("2026-11-30T10:00:00.000Z");
    const clock = { now: () => new Date(nowMs) };
    const cfg = config({ stateDir: dir, blockedReminderDays: 0, turnTimeoutMs: 30 * 60_000 });
    const store = SqliteStore.open(dir, () => clock.now());
    const tk = issue({ key: "CYC-600", number: 600, columnId: cfg.columns.inProgress });
    const tracker = new FakeTracker([tk]);
    const activeRun: RunRecord = {
      key: "CYC-600",
      kind: "dev",
      dev: DevStateSchema.parse({}),
      issueId: tk.id,
      issueNumber: tk.number,
      title: tk.title,
      phase: "dev",
      round: 1,
      worktree: "/tmp/wt",
      localBranch: "worktree-auto/cyc-600",
      remoteBranch: "auto/cyc-600",
      devSessionId: "s-600",
      qaSessionId: null,
      replacedSessions: [],
      blockedReason: null,
      resumeFrom: null,
      findings: null,
      cleanedAt: null,
      cleanupNote: null,
      startedAt: "2026-11-30T10:00:00.000Z",
      updatedAt: "2026-11-30T10:00:00.000Z",
    };
    await store.save(activeRun);
    await store.saveCriteria(
      "CYC-600",
      CriteriaBook.fromSpecs([{ text: "ok", verify: [["true"]] }]),
    );
    const beatOf = () => store.heartbeats().find((h) => h.runKey === "CYC-600");
    const detailOf = () => JSON.parse(beatOf()?.detail ?? "{}") as Record<string, unknown>;

    let turnCalls = 0;
    const sessions = {
      create: async () => ({ sessionId: "s-600", cwd: "/tmp/wt", branch: null }),
      turn: async (_sessionId: string, _prompt: string, ctx: { onActivity?: () => void }) => {
        turnCalls++;
        const initialBeat = beatOf();
        const initialDeadline = detailOf().deadline;
        expect(initialBeat?.at).toBe("2026-11-30T10:00:00.000Z");
        expect(initialDeadline).toBe("2026-11-30T10:35:00.000Z");

        // Updates within the 60s throttle window do not rewrite heartbeats.at.
        nowMs += 30_000;
        ctx.onActivity?.();
        expect(beatOf()?.at).toBe("2026-11-30T10:00:00.000Z");

        // Updates at and past 60s refresh heartbeats.at across >15m without pushing out deadline.
        for (let min = 1; min <= 18; min++) {
          nowMs = Date.parse("2026-11-30T10:00:00.000Z") + min * 60_000;
          ctx.onActivity?.();
        }
        expect(beatOf()?.at).toBe("2026-11-30T10:18:00.000Z");
        expect(detailOf().deadline).toBe(initialDeadline);
        expect(detailOf().waitingOn).toBe("session");

        // If the run switches to waiting on a person mid-turn, onActivity must not clobber or refresh it.
        store.beat(
          "CYC-600",
          JSON.stringify({ phase: "dev", waitingOn: "person", deadline: null }),
        );
        const personBeatAt = beatOf()?.at;
        nowMs += 120_000;
        ctx.onActivity?.();
        expect(beatOf()?.at).toBe(personBeatAt);
        expect(detailOf().waitingOn).toBe("person");
        expect(detailOf().deadline).toBeNull();

        return { stopReason: "end_turn", text: "ok", timedOut: false };
      },
    };

    const devFlow = (host: Parameters<ConstructorParameters<typeof Engine>[1]>[0]): Flow => ({
      kind: "dev",
      firstPhase: "dev",
      phases: {
        dev: {
          field: "dev",
          step: async () => {
            await host.turn("CYC-600", "s-600", "work", {
              role: "dev",
              worktree: "/tmp/wt",
              timeoutMs: cfg.turnTimeoutMs,
            });
            return { status: "idle" };
          },
        },
      },
      qa: { role: "qa", title: (key) => key, subject: "ok", readRoots: () => undefined },
      enabled: () => true,
      open: () => {
        throw new Error("unused");
      },
      stillWanted: async () => ({ issue: tk, byPerson: false }),
      stillMine: async () => true,
      recheck: () => undefined,
      putBack: async (r) => r,
      block: async () => ({ status: "idle" }),
      whenDone: async () => "keep",
    });
    const idleIntake: Intake = {
      want: async () => ({ idle: "none" }),
      reject: async () => {},
    };
    const exec = makeExec({
      fail: new Set(),
      calls: [],
      dirty: false,
      qaWrites: false,
      headSha: "abc",
      ciResponses: [],
      ciLogs: {},
      prState: "OPEN",
      prMerge: [],
      mergeTreeOutput: "",
      ignoredDirs: "",
    });
    const engine = new Engine(
      {
        config: cfg,
        tracker,
        sessions,
        exec,
        store,
        clock,
        log: () => {},
        env: { PATH: "/bin" },
        sleep: async () => {},
        stopped: () => false,
        forge: {} as never,
        workspace: {} as never,
      },
      (host) => ({
        flows: { dev: devFlow(host), research: devFlow(host), design: devFlow(host) },
        todo: idleIntake,
        plan: new PlanFlow(host),
        pr: new PrFlow(host),
      }),
    );

    await engine.step();
    expect(turnCalls).toBe(1);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("step() picks up a ci run with an overdue wait past other waiting/blocked runs, and also recovers a ci run with no waits row", async () => {
  const dir = await mkdtemp(join(tmpdir(), "engine-ci-due-"));
  try {
    let nowMs = Date.parse("2026-12-08T16:55:00.000Z");
    const clock = { now: () => new Date(nowMs) };
    const cfg = config({ stateDir: dir, blockedReminderDays: 0 });
    const store = SqliteStore.open(dir, () => clock.now());
    const tkBlocked = issue({
      id: 606,
      number: 606,
      key: "CYC-606",
      columnId: cfg.columns.blocked,
    });
    const tkWaiting = issue({
      id: 610,
      number: 610,
      key: "CYC-610",
      columnId: cfg.columns.inProgress,
    });
    const tkDue = issue({
      id: 612,
      number: 612,
      key: "CYC-612",
      columnId: cfg.columns.inProgress,
    });
    const tkNoRow = issue({
      id: 613,
      number: 613,
      key: "CYC-613",
      columnId: cfg.columns.inProgress,
    });
    const tracker = new FakeTracker([tkBlocked, tkWaiting, tkDue, tkNoRow]);

    const makeRun = (
      tk: typeof tkDue,
      phase: RunRecord["phase"],
      startedAt: string,
      ciWait: { sha: string; since: string; staleFailedUrls: string[] } | null = null,
    ): RunRecord => ({
      key: tk.key,
      kind: "dev",
      dev: DevStateSchema.parse({ prUrl: `https://github.com/o/r/pull/${tk.number}`, ciWait }),
      issueId: tk.id,
      issueNumber: tk.number,
      title: tk.title,
      phase,
      round: 0,
      worktree: "/tmp/wt",
      localBranch: `worktree-auto/cyc-${tk.number}`,
      remoteBranch: `auto/cyc-${tk.number}`,
      devSessionId: `s-${tk.number}`,
      qaSessionId: null,
      replacedSessions: [],
      blockedReason: phase === "blocked" ? "waiting for person" : null,
      resumeFrom: phase === "blocked" ? "dev" : null,
      findings: null,
      cleanedAt: null,
      cleanupNote: null,
      startedAt,
      updatedAt: startedAt,
    });

    await store.save(makeRun(tkBlocked, "blocked", "2026-12-08T16:00:00.000Z"));
    await store.save(
      makeRun(tkWaiting, "ci", "2026-12-08T16:10:00.000Z", {
        sha: "sha610",
        since: "2026-12-08T16:50:00.000Z",
        staleFailedUrls: [],
      }),
    );
    await store.save(
      makeRun(tkDue, "ci", "2026-12-08T16:20:00.000Z", {
        sha: "sha612",
        since: "2026-12-08T16:36:00.000Z",
        staleFailedUrls: [],
      }),
    );
    await store.save(
      makeRun(tkNoRow, "ci", "2026-12-08T16:30:00.000Z", {
        sha: "sha613",
        since: "2026-12-08T16:40:00.000Z",
        staleFailedUrls: [],
      }),
    );
    for (const tk of [tkBlocked, tkWaiting, tkDue, tkNoRow])
      await store.saveCriteria(
        tk.key,
        CriteriaBook.fromSpecs([{ text: "ok", verify: [["true"]] }]),
      );

    // CYC-610 is not due yet; CYC-612 has an overdue recheck_at; CYC-613 has ciWait with no waits row.
    store.wait("CYC-610", "ci:o/r@sha610", "2026-12-08T17:00:00.000Z");
    store.wait("CYC-612", "ci:o/r@sha612", "2026-12-08T16:46:00.000Z");

    const stepped: string[] = [];
    const devFlow: Flow = {
      kind: "dev",
      firstPhase: "dev",
      phases: {
        ci: {
          field: "ci",
          step: async ({ run, save }) => {
            stepped.push(run.key);
            await save({ phase: "done" });
            return { status: "delivered", key: run.key, prUrl: "u", autoMerge: true };
          },
        },
      },
      qa: { role: "qa", title: (key) => key, subject: "ok", readRoots: () => undefined },
      enabled: () => true,
      open: () => {
        throw new Error("unused");
      },
      stillWanted: async (run) => {
        if (run.phase === "blocked") return undefined;
        return { issue: await tracker.get(run.issueNumber), byPerson: false };
      },
      stillMine: async () => true,
      recheck: () => undefined,
      putBack: async (r) => r,
      block: async () => ({ status: "idle" }),
      whenDone: async () => "keep",
    };
    const idleIntake: Intake = {
      want: async () => ({ idle: "none" }),
      reject: async () => {},
    };
    const exec = makeExec({
      fail: new Set(),
      calls: [],
      dirty: false,
      qaWrites: false,
      headSha: "abc",
      ciResponses: [],
      ciLogs: {},
      prState: "OPEN",
      prMerge: [],
      mergeTreeOutput: "",
      ignoredDirs: "",
    });
    const engine = new Engine(
      {
        config: cfg,
        tracker,
        sessions: new FakeSessions({ dev: [], qa: [] }),
        exec,
        store,
        clock,
        log: () => {},
        env: { PATH: "/bin" },
        sleep: async () => {},
        stopped: () => false,
        forge: {} as never,
        workspace: {} as never,
      },
      (host) => ({
        flows: { dev: devFlow, research: devFlow, design: devFlow },
        todo: idleIntake,
        plan: new PlanFlow(host),
        pr: new PrFlow(host),
      }),
    );

    // First step picks CYC-612 (overdue wait), clears its wait, writes woken (not recovered).
    const first = await engine.step();
    expect(first.status).toBe("delivered");
    expect(stepped).toEqual(["CYC-612"]);
    expect(store.waits("CYC-612")).toHaveLength(0);
    expect(store.eventsOfKinds(["woken"], "CYC-612")).toHaveLength(1);
    expect(store.eventsOfKinds(["recovered"], "CYC-612")).toHaveLength(0);

    // Second step picks CYC-613 (ciWait with no waits row), writes recovered.
    const second = await engine.step();
    expect(second.status).toBe("delivered");
    expect(stepped).toEqual(["CYC-612", "CYC-613"]);
    expect(store.eventsOfKinds(["recovered"], "CYC-613")).toHaveLength(1);

    // Third step is idle because CYC-610 is still waiting and CYC-606 is blocked.
    nowMs += 1_000;
    expect((await engine.step()).status).toBe("idle");
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
