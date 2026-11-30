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
      wouldTake: () => ({ status: "idle" }),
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
