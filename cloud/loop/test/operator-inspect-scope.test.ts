import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ApiTracker, LoopApiHandler, type ProjectApi } from "../src/api.ts";
import { SqliteStore } from "../src/db/store.ts";
import { buildBoundedExportFiles, Operator } from "../src/operator/index.ts";
import { OPERATOR_OUTPUT, operatorBrief } from "../src/prompts/index.ts";
import { loadRoles } from "../src/roles.ts";
import { computeStats } from "../src/stats.ts";
import { type RunRecord, RunRecordSchema } from "../src/store.ts";
import { type Config, defaultConfig } from "../src/types.ts";
import { done, FakeSessions } from "./helpers.ts";

const OPERATOR = loadRoles().operator.instructions;
const BOUNDS = {
  exportDir: "/state/operator-export",
  readRoots: ["/repo", "/state/operator-export"],
};

describe("operator prompt scope and parallel commands", () => {
  test("OPERATOR_OUTPUT allows parallel read-only commands while keeping each command simple", () => {
    expect(OPERATOR_OUTPUT).not.toContain("run one command at a time");
    expect(OPERATOR_OUTPUT).toContain("single simple command");
    expect(OPERATOR_OUTPUT).toContain("no cd, no &&, no pipes, no globs");
    expect(OPERATOR_OUTPUT).toMatch(/parallel/i);
  });

  test("inspect brief scopes the operator to incremental changes since the last wake", () => {
    const brief = operatorBrief(
      OPERATOR,
      { reason: "inspect", sinceMinutes: 60, stats: computeStats([]) },
      BOUNDS,
    );
    expect(brief).not.toContain("run one command at a time");
    expect(brief).toMatch(/parallel/i);
    expect(brief).toContain("changes since the last");
    expect(brief).toMatch(/already[- ]reported/i);
    expect(brief).toContain("do not re-investigate");
    expect(brief).toContain("old branches");
    expect(brief).toContain("old commits");
  });

  test("stuck and blocked briefs keep their wake wording unchanged and omit inspect-only scope rules", () => {
    const stuck = operatorBrief(
      OPERATOR,
      { reason: "stuck", key: "CYC-9", detail: "no heartbeat" },
      BOUNDS,
    );
    expect(stuck).toContain(
      "The Loop's state was exported just now as JSON, in /state/operator-export: board.json, runs.json, notices.json, and events/<key>.json for each run involved. Read it first.",
    );
    expect(stuck).toContain(
      "You were woken because CYC-9 was reported stuck by the supervisor:\nno heartbeat\nDiagnose why it is stuck.",
    );
    expect(stuck).not.toContain("already-reported");
    expect(stuck).not.toContain("old branches");

    const blocked = operatorBrief(
      OPERATOR,
      { reason: "blocked", keys: ["CYC-1", "CYC-2"] },
      BOUNDS,
    );
    expect(blocked).toContain(
      "The Loop's state was exported just now as JSON, in /state/operator-export: board.json, runs.json, notices.json, and events/<key>.json for each run involved. Read it first.",
    );
    expect(blocked).toContain(
      "You were woken because 2 work items are Blocked: CYC-1, CYC-2.\nDiagnose why they are blocked and whether they share a cause.",
    );
    expect(blocked).not.toContain("already-reported");
    expect(blocked).not.toContain("old branches");
  });
});

class StubTracker implements ApiTracker {
  async getProject() {
    return { data: { columns: [{ id: 3, name: "Doing", stateType: "started", position: 0 }] } };
  }
  async listRows() {
    return [];
  }
  async get(): Promise<never> {
    throw new Error("unused");
  }
  async listComments() {
    return [];
  }
  async moveToColumn() {}
  async setLabelIds() {}
  async comment() {}
}

const makeRun = (key: string, over: Partial<RunRecord> = {}): RunRecord =>
  RunRecordSchema.parse({
    key,
    kind: "dev",
    issueId: 1,
    issueNumber: Number(key.split("-")[1]),
    title: `Run ${key}`,
    phase: "dev",
    round: 1,
    worktree: "/w",
    localBranch: null,
    remoteBranch: `auto/${key}`,
    devSessionId: null,
    qaSessionId: null,
    replacedSessions: [],
    blockedReason: null,
    resumeFrom: null,
    findings: null,
    startedAt: "2026-11-28T01:00:00.000Z",
    updatedAt: "2026-11-28T01:00:00.000Z",
    dev: {},
    ...over,
  });

describe("scheduled inspection incremental export", () => {
  const root = mkdtempSync(join(tmpdir(), "loop-op-inspect-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  let clock = new Date("2026-11-28T03:00:00.000Z");
  let seq = 0;
  let store: SqliteStore;
  let project: ProjectApi;
  let handler: LoopApiHandler;
  let sessions: FakeSessions;
  let operator: Operator;
  let stagedFiles: Record<string, string> = {};

  const advanceMinutes = (minutes: number) => {
    clock = new Date(clock.getTime() + minutes * 60_000);
  };

  const setup = (script: string[] = [], over: Partial<Config> = {}) => {
    stagedFiles = {};
    const stateDir = join(root, `s${++seq}`);
    store = SqliteStore.open(stateDir, () => clock);
    sessions = new FakeSessions({ dev: [], qa: [], operator: script.map((t) => done(t)) });
    const config: Config = {
      ...defaultConfig({
        repoRoot: "/repo",
        stateDir,
        columns: { todo: 22, inProgress: 23, inReview: 34, blocked: 35, done: 24, canceled: 25 },
        autoLabelId: 1,
        allowedTypeIds: [1],
        featureTypeId: 1,
        bugTypeId: 2,
      }),
      ...over,
    };
    project = {
      projectKey: "CYC",
      tracker: new StubTracker(),
      store,
      labels: { auto: "auto", pending: "p", skip: "s" },
      workers: 1,
    };
    handler = new LoopApiHandler({
      version: "t",
      startedAt: clock,
      now: () => clock,
      log: () => {},
      projects: [project],
    });
    operator = new Operator({
      config,
      project,
      handler,
      sessions,
      workspace: {
        stageContext: async (scope, files) => {
          stagedFiles = { ...files };
          return `/staged/${scope}`;
        },
        cleanContext: async () => {},
      },
      now: () => clock,
      log: () => {},
    });
  };

  beforeEach(() => {
    clock = new Date("2026-11-28T03:00:00.000Z");
  });

  test("inspect exports events/<key>.json only for runs with non-operator events since the last wake", async () => {
    setup(["<diagnosis>第一次巡检记录。</diagnosis>", "<diagnosis></diagnosis>"]);
    store.save(makeRun("CYC-1"));
    store.save(makeRun("CYC-2"));
    store.event("CYC-1", "claimed");
    advanceMinutes(61);
    expect(await operator.tick()).toBe(true);
    expect(Object.keys(stagedFiles).sort()).toEqual([
      "board.json",
      "events/CYC-1.json",
      "notices.json",
      "runs.json",
    ]);

    // Between wake 1 and wake 2: only CYC-2 has new activity; CYC-1 is quiet.
    advanceMinutes(10);
    store.event("CYC-2", "qa_failed");
    advanceMinutes(55);
    expect(await operator.tick()).toBe(true);
    expect(Object.keys(stagedFiles).sort()).toEqual([
      "board.json",
      "events/CYC-2.json",
      "notices.json",
      "runs.json",
    ]);
    const evs = JSON.parse(stagedFiles["events/CYC-2.json"] ?? "[]") as { kind: string }[];
    expect(evs.map((e) => e.kind)).toContain("qa_failed");
  });

  test("inspect notices.json keeps only new notices since last wake plus one unresolved Blocked per run, and summarizes prior operator diagnoses into alreadyReported", async () => {
    const longBody =
      "CYC-1 因缺少凭证阻塞，建议人工配置后恢复。这里是第二句非常详细的排查全文，不应该在后续巡检中重复出现。";
    setup([`<diagnosis>${longBody}</diagnosis>`, "<diagnosis></diagnosis>"]);

    // Old blocked run (will stay unchanged) and old stuck run (will be old at wake 2)
    store.save(makeRun("CYC-1", { phase: "blocked", blockedReason: "missing token" }));
    store.save(makeRun("CYC-2", { phase: "dev" }));
    store.notice("CYC-2", "stuck", "旧的卡住通知", "stuck:CYC-2:dev:1");
    // Wake 1: stuck on CYC-2 writes operator diagnosis mentioning CYC-1
    expect(await operator.tick()).toBe(true);
    const wake1Iso = clock.toISOString();

    // After wake 1:
    // - CYC-3 gets a brand new review notice
    // - CYC-4 becomes newly blocked (not yet reported)
    // - CYC-1 remains blocked with unchanged updatedAt (already reported at wake 1)
    advanceMinutes(20);
    store.save(makeRun("CYC-3", { phase: "done" }));
    store.event("CYC-3", "review_decided");
    store.notice("CYC-3", "review", "新的评审意见", "review:CYC-3:1");
    store.save(makeRun("CYC-4", { phase: "blocked", blockedReason: "merge conflict" }));
    store.event("CYC-4", "blocked");

    advanceMinutes(45);
    expect(await operator.tick()).toBe(true);

    const exported = JSON.parse(stagedFiles["notices.json"] ?? "{}") as {
      since: string;
      notices: { kind: string; key: string | null; text: string; alreadyReported?: boolean }[];
      alreadyReported: { id: string; at: string; summary: string; keys: string[] }[];
    };
    expect(exported.since).toBe(wake1Iso);
    // Old stuck notice for CYC-2 and operator diagnosis full text are excluded from notices
    expect(exported.notices.some((n) => n.key === "CYC-2")).toBe(false);
    expect(exported.notices.some((n) => n.kind === "operator")).toBe(false);
    expect(stagedFiles["notices.json"]).not.toContain("这里是第二句非常详细的排查全文");
    // New review notice for CYC-3 is included
    expect(exported.notices.some((n) => n.kind === "review" && n.key === "CYC-3")).toBe(true);
    // Unresolved Blocked runs appear once each; CYC-1 is marked alreadyReported, CYC-4 is not
    const blockedNotices = exported.notices.filter((n) => n.kind === "blocked");
    expect(blockedNotices.map((n) => n.key).sort()).toEqual(["CYC-1", "CYC-4"]);
    expect(blockedNotices.find((n) => n.key === "CYC-1")?.alreadyReported).toBe(true);
    expect(blockedNotices.find((n) => n.key === "CYC-4")?.alreadyReported).toBeUndefined();
    // Prior operator diagnosis appears in alreadyReported with first-sentence summary and run:phase key
    expect(exported.alreadyReported).toHaveLength(1);
    expect(exported.alreadyReported[0]).toMatchObject({
      summary: "CYC-1 因缺少凭证阻塞，建议人工配置后恢复。",
      keys: ["CYC-1:blocked"],
    });
  });

  test("an unresolved Blocked run updated after an earlier diagnosis is no longer marked alreadyReported", async () => {
    setup(["<diagnosis>CYC-1 因凭证阻塞。</diagnosis>", "<diagnosis></diagnosis>"]);
    store.save(makeRun("CYC-1", { phase: "blocked", blockedReason: "token" }));
    store.event("CYC-1", "blocked");
    advanceMinutes(61);
    expect(await operator.tick()).toBe(true);

    // CYC-1 changes state / gets re-blocked later
    advanceMinutes(15);
    store.save(makeRun("CYC-1", { phase: "blocked", blockedReason: "new failure" }));
    store.event("CYC-1", "blocked");
    advanceMinutes(50);
    expect(await operator.tick()).toBe(true);

    const exported = JSON.parse(stagedFiles["notices.json"] ?? "{}") as {
      notices: { kind: string; key: string | null; alreadyReported?: boolean }[];
    };
    const b = exported.notices.find((n) => n.kind === "blocked" && n.key === "CYC-1");
    expect(b).toBeDefined();
    expect(b?.alreadyReported).toBeUndefined();
  });

  test("dismissed operator notes remain in inspect alreadyReported so blocked runs are not re-reported", async () => {
    setup(["<diagnosis>CYC-1 因凭证阻塞。</diagnosis>", "<diagnosis></diagnosis>"]);
    store.save(makeRun("CYC-1", { phase: "blocked", blockedReason: "token" }));
    store.event("CYC-1", "blocked");
    advanceMinutes(61);
    expect(await operator.tick()).toBe(true);

    const listed = (await handler.call("loop/notices/list", { project: "CYC" })) as {
      notices: { id: string; kind: string }[];
    };
    const opIds = listed.notices.filter((n) => n.kind === "operator").map((n) => n.id);
    expect(opIds).toHaveLength(1);
    await handler.call("loop/notices/dismiss", {
      project: "CYC",
      ids: opIds,
      actor: "alice",
      actorKind: "desktop",
    });

    advanceMinutes(10);
    store.event("CYC-2", "claimed");
    advanceMinutes(55);
    expect(await operator.tick()).toBe(true);

    const exported = JSON.parse(stagedFiles["notices.json"] ?? "{}") as {
      notices: { kind: string; key: string | null; alreadyReported?: boolean }[];
      alreadyReported: { id: string; summary: string; keys: string[] }[];
    };
    expect(exported.alreadyReported).toHaveLength(1);
    expect(exported.alreadyReported[0]).toMatchObject({
      summary: "CYC-1 因凭证阻塞。",
      keys: ["CYC-1:blocked"],
    });
    const blocked = exported.notices.find((n) => n.kind === "blocked" && n.key === "CYC-1");
    expect(blocked?.alreadyReported).toBe(true);
  });

  test("buildBoundedExportFiles in inspect mode respects maxBytes and maxFiles including alreadyReported trimming", async () => {
    setup();
    for (let i = 1; i <= 6; i++) {
      store.save(makeRun(`CYC-${i}`, { phase: "dev" }));
      store.event(`CYC-${i}`, "claimed");
    }
    for (let i = 1; i <= 20; i++) {
      store.notice(
        "CYC",
        "operator",
        `诊断标题 ${i}：${"详细内容".repeat(40)}。第二句不该出现。`,
        `operator:inspect:ref-${i}`,
      );
    }
    const runKeys = ["CYC-1", "CYC-2", "CYC-3", "CYC-4", "CYC-5", "CYC-6"];
    const built = await buildBoundedExportFiles({
      handler,
      project,
      runKeys,
      events: store.eventsForRuns(runKeys),
      maxBytes: 2500,
      maxFiles: 5,
      inspect: { sinceIso: clock.toISOString(), strictAfter: false },
    });
    expect(built.trimmed).toBe(true);
    expect(built.afterBytes).toBeLessThanOrEqual(2500);
    expect(Object.keys(built.files).length).toBeLessThanOrEqual(5);
    expect(built.omittedEventFiles).toBe(4);
    const notices = JSON.parse(built.files["notices.json"] ?? "{}") as {
      alreadyReported: unknown[];
    };
    expect(Array.isArray(notices.alreadyReported)).toBe(true);
    expect(notices.alreadyReported.length).toBeLessThan(20);
  });

  test("stuck and blocked wakes keep their export byte-for-byte unchanged", async () => {
    setup(
      ["<diagnosis>旧诊断全文保留在非巡检里。第二句也在。</diagnosis>", "<diagnosis>s</diagnosis>"],
      {
        operator: { blockedThreshold: 2, inspectIntervalMinutes: 60 },
      },
    );
    store.save(makeRun("CYC-1", { phase: "blocked", blockedReason: "r1" }));
    store.save(makeRun("CYC-2", { phase: "blocked", blockedReason: "r2" }));
    store.save(makeRun("CYC-3", { phase: "dev" }));
    store.event("CYC-1", "claimed");
    store.event("CYC-2", "claimed");
    store.event("CYC-3", "claimed");
    // Pre-existing operator diagnosis notice
    store.notice(
      "CYC",
      "operator",
      "旧诊断全文保留在非巡检里。第二句也在。",
      "operator:inspect:old",
    );

    // Wake 1: blocked (CYC-1, CYC-2)
    expect(await operator.tick()).toBe(true);
    const blockedExport = { ...stagedFiles };
    const expectedBlocked = await buildBoundedExportFiles({
      handler,
      project,
      runKeys: ["CYC-1", "CYC-2"],
      events: store.eventsForRuns(["CYC-1", "CYC-2"]),
      maxBytes: 1024 * 1024,
      maxFiles: 64,
    });
    // Note: wake 1 wrote its own operator notice after staging; compare notices before vs exact structure
    expect(Object.keys(blockedExport).sort()).toEqual([
      "board.json",
      "events/CYC-1.json",
      "events/CYC-2.json",
      "notices.json",
      "runs.json",
    ]);
    expect(blockedExport["notices.json"]).toContain("旧诊断全文保留在非巡检里。第二句也在。");
    expect(blockedExport["notices.json"]).not.toContain('"alreadyReported"');
    expect(blockedExport["notices.json"]).not.toContain('"since"');
    expect(blockedExport["board.json"]).toBe(expectedBlocked.files["board.json"]);
    expect(blockedExport["runs.json"]).toBe(expectedBlocked.files["runs.json"]);
    expect(blockedExport["events/CYC-1.json"]).toBe(expectedBlocked.files["events/CYC-1.json"]);
    expect(blockedExport["events/CYC-2.json"]).toBe(expectedBlocked.files["events/CYC-2.json"]);

    // Wake 2: stuck (CYC-3)
    advanceMinutes(1);
    store.notice("CYC-3", "stuck", "连续超时两次", "stuck:CYC-3:dev:1");
    const expectedStuckBefore = await buildBoundedExportFiles({
      handler,
      project,
      runKeys: ["CYC-3"],
      events: store.eventsForRuns(["CYC-3"]),
      maxBytes: 1024 * 1024,
      maxFiles: 64,
    });
    expect(await operator.tick()).toBe(true);
    expect(stagedFiles).toEqual(expectedStuckBefore.files);
    expect(stagedFiles["notices.json"]).toContain("旧诊断全文保留在非巡检里。第二句也在。");
    expect(stagedFiles["notices.json"]).not.toContain('"alreadyReported"');
    expect(stagedFiles["notices.json"]).not.toContain('"since"');
  });

  test("skips scheduled inspection when no non-operator events occurred since start, records skip event, defers next check, and keeps operatorWakes unchanged", async () => {
    setup(["<diagnosis>should not run</diagnosis>"]);
    // Due at 60m with zero events
    advanceMinutes(61);
    expect(await operator.tick()).toBe(false);
    expect(sessions.created).toHaveLength(0);
    expect((await store.events()).filter((e) => e.kind === "operator_woken")).toHaveLength(0);
    const skipped = (await store.events()).filter((e) => e.kind === "operator_inspect_skipped");
    expect(skipped).toHaveLength(1);
    expect(computeStats(await store.events()).operatorWakes).toBe(0);

    // Before another full interval elapses, neither wakes nor records another skip
    advanceMinutes(30);
    expect(await operator.tick()).toBe(false);
    expect(
      (await store.events()).filter((e) => e.kind === "operator_inspect_skipped"),
    ).toHaveLength(1);

    // After another full interval with still no events, skips again
    advanceMinutes(31);
    expect(await operator.tick()).toBe(false);
    expect(sessions.created).toHaveLength(0);
    expect(
      (await store.events()).filter((e) => e.kind === "operator_inspect_skipped"),
    ).toHaveLength(2);
    expect(computeStats(await store.events()).operatorWakes).toBe(0);
  });

  test("ignores operator-only events when deciding whether to skip, and wakes once a non-operator event arrives", async () => {
    setup(["<diagnosis>first</diagnosis>", "<diagnosis>second</diagnosis>"]);
    store.save(makeRun("CYC-1"));
    store.event("CYC-1", "claimed");
    advanceMinutes(61);
    expect(await operator.tick()).toBe(true);
    expect(sessions.created).toHaveLength(1);
    expect(computeStats(await store.events()).operatorWakes).toBe(1);

    // Only operator events occur during the next interval
    advanceMinutes(10);
    store.event("operator", "operator_blocked_cleared", {});
    store.event("CYC-1", "operator_note_queued", { id: 1, text: "hi" });
    advanceMinutes(55);
    expect(await operator.tick()).toBe(false);
    expect(sessions.created).toHaveLength(1);
    expect(
      (await store.events()).filter((e) => e.kind === "operator_inspect_skipped"),
    ).toHaveLength(1);
    expect(computeStats(await store.events()).operatorWakes).toBe(1);

    // A non-operator event arrives; still waits until the deferred interval elapses
    advanceMinutes(10);
    store.event("CYC-1", "verify");
    expect(await operator.tick()).toBe(false);
    expect(sessions.created).toHaveLength(1);

    // Once the deferred interval elapses, inspection wakes normally
    advanceMinutes(51);
    expect(await operator.tick()).toBe(true);
    expect(sessions.created).toHaveLength(2);
    expect(computeStats(await store.events()).operatorWakes).toBe(2);
    expect(Object.keys(stagedFiles).sort()).toEqual([
      "board.json",
      "events/CYC-1.json",
      "notices.json",
      "runs.json",
    ]);
  });

  test("persists skipped inspection schedule across operator restarts", async () => {
    setup(["<diagnosis>should not run</diagnosis>"]);
    advanceMinutes(61);
    expect(await operator.tick()).toBe(false);
    expect(
      (await store.events()).filter((e) => e.kind === "operator_inspect_skipped"),
    ).toHaveLength(1);

    // Restart 30m later with a new non-operator event: still within deferred 60m window
    advanceMinutes(30);
    store.save(makeRun("CYC-1"));
    store.event("CYC-1", "claimed");
    const restarted = new Operator({
      config: defaultConfig({
        repoRoot: "/repo",
        stateDir: join(root, `s${seq}`),
        columns: { todo: 22, inProgress: 23, inReview: 34, blocked: 35, done: 24, canceled: 25 },
        autoLabelId: 1,
        allowedTypeIds: [1],
        featureTypeId: 1,
        bugTypeId: 2,
      }),
      project,
      handler,
      sessions,
      workspace: {
        stageContext: async (scope, files) => {
          stagedFiles = { ...files };
          return `/staged/${scope}`;
        },
        cleanContext: async () => {},
      },
      now: () => clock,
      log: () => {},
    });
    expect(await restarted.tick()).toBe(false);
    expect(sessions.created).toHaveLength(0);

    // Once 60m since the skip passes, wakes normally
    advanceMinutes(31);
    expect(await restarted.tick()).toBe(true);
    expect(sessions.created).toHaveLength(1);
    expect(computeStats(await store.events()).operatorWakes).toBe(1);
  });
});
