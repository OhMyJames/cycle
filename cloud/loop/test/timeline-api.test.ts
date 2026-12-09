import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOOP_TIMELINE_LIST, LoopTimelineListResultSchema } from "@cycle/protocol/loop";
import { type ApiError, type ApiTracker, LoopApiHandler } from "../src/api.ts";
import { SqliteStore } from "../src/db/store.ts";
import type { TaskGraph, TaskNode } from "../src/graph.ts";
import { toIssue } from "../src/plan-mcp.ts";
import { type PlanRoundInput, type RunRecord, RunRecordSchema } from "../src/store.ts";
import type { Issue, IssueComment } from "../src/types.ts";

const dir = mkdtempSync(join(tmpdir(), "loop-timeline-api-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const now = () => new Date("2026-11-28T03:00:00.000Z");

class StubTracker implements ApiTracker {
  columns: { id: number; name: string; stateType: string; position: number }[] = [
    { id: 3, name: "Doing", stateType: "started", position: 0 },
  ];
  columnByIssue = new Map<number, number>();
  async getProject() {
    return { data: { columns: this.columns } };
  }
  async listRows() {
    return [];
  }
  async get(number: number): Promise<Issue> {
    return toIssue(
      {
        id: 100 + number,
        sequenceNumber: number,
        title: `ticket ${number}`,
        columnId: this.columnByIssue.get(number) ?? 3,
        labelIds: [],
        typeId: null,
        priority: null,
        description: "",
      },
      "CYC",
    );
  }
  async listComments(): Promise<IssueComment[]> {
    return [];
  }
  async moveToColumn() {}
  async setLabelIds() {}
  async comment() {}
}

const run = (key: string, over: Record<string, unknown> = {}): RunRecord =>
  RunRecordSchema.parse({
    key,
    kind: "dev",
    issueId: 1,
    issueNumber: Number(key.split("-")[1]),
    title: `Run ${key}`,
    phase: "dev",
    round: 1,
    worktree: "/secret/local/worktree/path",
    localBranch: null,
    remoteBranch: `auto/${key}`,
    devSessionId: null,
    qaSessionId: null,
    replacedSessions: [],
    blockedReason: null,
    resumeFrom: null,
    findings: null,
    startedAt: "2026-11-28T01:00:00.000Z",
    updatedAt: "2026-11-28T02:00:00.000Z",
    dev: {},
    ...over,
  });

const node = (id: string, position: number, over: Partial<TaskNode> = {}): TaskNode => ({
  id,
  position,
  origin: "planned",
  role: "dev",
  verdict: null,
  report: null,
  inputs: [],
  artifacts: [],
  verdictRef: null,
  title: `Node ${id}`,
  goal: `Goal ${id}`,
  dependsOn: [],
  filesHint: [],
  verify: ["bun run check"],
  status: "passed",
  sessionId: null,
  commitSha: null,
  rounds: 1,
  lastError: null,
  summary: "Done",
  startedAt: "2026-11-28T01:05:00.000Z",
  finishedAt: "2026-11-28T01:15:00.000Z",
  ...over,
});

const graphOf = (runKey: string, nodes: TaskNode[]): TaskGraph => ({
  runKey,
  source: "plan_doc",
  revision: 1,
  currentNodeId: null,
  nodes,
  createdAt: "2026-11-28T01:00:00.000Z",
  updatedAt: "2026-11-28T02:00:00.000Z",
});

const planOf = (id: string, over: Partial<PlanRoundInput> = {}): PlanRoundInput => ({
  id,
  startedAt: "2026-11-28T00:10:00.000Z",
  updatedAt: "2026-11-28T00:30:00.000Z",
  phase: "finished",
  worktree: "/secret/local/plan/worktree",
  triageSessionId: "sess-triage-1",
  candidates: ["CYC-517", "CYC-518"],
  triage: null,
  queue: [
    {
      key: "CYC-517",
      issueId: 517,
      number: 517,
      hash: "h1",
      state: "done",
      round: 0,
      shapeSessionId: "sess-shape-517",
      qaSessionId: "sess-qa-517",
      stoppedReason: null,
      originalCommented: false,
      rewritten: true,
      created: [],
      pendingCreate: null,
      linked: false,
      notesCommented: true,
      labelled: true,
      output: {
        kind: "rewrite",
        title: "t",
        description: "d",
        notes: "n",
        parts: [],
        epic: null,
      },
    },
  ],
  endedAt: "2026-11-28T00:30:00.000Z",
  ...over,
});

let store: SqliteStore;
let tracker: StubTracker;
let handler: LoopApiHandler;
let logs: string[];
let seq = 0;

beforeEach(() => {
  store = SqliteStore.open(mkdtempSync(join(dir, `case-${++seq}-`)), now);
  tracker = new StubTracker();
  logs = [];
  handler = new LoopApiHandler({
    version: "0.3.39",
    startedAt: now(),
    now,
    log: (line) => logs.push(line),
    projects: [
      {
        projectKey: "CYC",
        tracker,
        store,
        labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
        workers: 1,
      },
    ],
  });
});

describe("loop/timeline/list (CYC-534)", () => {
  test("aggregates runs (with graph nodes + phase sessions) and plans newest-first without leaking local paths", async () => {
    store.transaction((tx) => {
      tx.put(
        run("CYC-510", {
          phase: "qa",
          devSessionId: "sess-dev-510",
          qaSessionId: "sess-qa-510",
          replacedSessions: ["sess-dev-510-old"],
          updatedAt: "2026-11-28T02:30:00.000Z",
          dev: { prUrl: "https://github.com/clawdot/cycle/pull/10" },
        }),
      );
      tx.saveGraph(
        graphOf("CYC-510", [
          node("n1", 0, { title: "Protocol schema", sessionId: "sess-dev-510", status: "passed" }),
          node("n2", 1, {
            title: "Wire UI",
            sessionId: "sess-dev-510-n2",
            status: "running",
            dependsOn: ["n1"],
          }),
        ]),
      );
      tx.put(
        run("CYC-509", {
          kind: "research",
          phase: "done",
          devSessionId: "sess-res-509",
          updatedAt: "2026-11-28T01:00:00.000Z",
          research: {
            questions: [],
            output: null,
            docId: 1,
            docLinked: true,
            conclusionDone: true,
            followups: [],
            commented: true,
          },
        }),
      );
      tx.putPlan(
        planOf("2026-11-28T00-10-00-000Z", {
          updatedAt: "2026-11-28T01:30:00.000Z",
        }) as ReturnType<typeof tx.putPlan>,
      );
    });

    const raw = await handler.call(LOOP_TIMELINE_LIST, { project: "CYC" });
    const parsed = LoopTimelineListResultSchema.parse(raw);

    expect(parsed.project).toBe("CYC");
    expect(parsed.hasMore).toBe(false);
    expect(parsed.nextBefore).toBeNull();
    expect(parsed.entries.map((e) => e.id)).toEqual([
      "run:CYC-510",
      "plan:2026-11-28T00-10-00-000Z",
      "run:CYC-509",
    ]);

    const devRun = parsed.entries[0];
    expect(devRun?.entryKind).toBe("run");
    if (devRun?.entryKind === "run") {
      expect(devRun.graph?.total).toBe(2);
      expect(devRun.graph?.passed).toBe(1);
      // Node n1 already uses sess-dev-510, so devSessionId is not duplicated; QA is appended.
      expect(devRun.steps.map((s) => [s.role, s.sessionId, s.status])).toEqual([
        ["dev", "sess-dev-510", "passed"],
        ["dev", "sess-dev-510-n2", "running"],
        ["qa", "sess-qa-510", "running"],
      ]);
      // A node says which nodes it waits for, by step id; a phase session waits for none.
      expect(devRun.steps.map((s) => s.dependsOn)).toEqual([[], ["node:n1"], []]);
      expect(devRun.steps[0]?.nodeRole).toBe("dev");
      expect(devRun.steps[2]?.nodeRole).toBeUndefined();
      expect(devRun.prUrl).toBe("https://github.com/clawdot/cycle/pull/10");
    }

    const planEntry = parsed.entries[1];
    expect(planEntry?.entryKind).toBe("plan");
    if (planEntry?.entryKind === "plan") {
      expect(planEntry.triageSessionId).toBe("sess-triage-1");
      expect(planEntry.items[0]?.shapeSessionId).toBe("sess-shape-517");
      expect(planEntry.items[0]?.qaSessionId).toBe("sess-qa-517");
      expect(planEntry.items[0]?.resultKind).toBe("rewrite");
    }

    expect(new Set(parsed.knownSessionIds)).toEqual(
      new Set([
        "sess-dev-510",
        "sess-dev-510-old",
        "sess-dev-510-n2",
        "sess-qa-510",
        "sess-res-509",
        "sess-triage-1",
        "sess-shape-517",
        "sess-qa-517",
      ]),
    );

    // Local worktree paths must never leak into the response or behavior log.
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("/secret/local/");
    expect(logs[0]).toBe("loop api loop/timeline/list entries=3 hasMore=false");
  });

  test("a QA node is a qa step and its session is not listed twice", async () => {
    store.transaction((tx) => {
      tx.put(run("CYC-520", { phase: "delivering", qaSessionId: "sess-qa-520" }));
      tx.saveGraph(
        graphOf("CYC-520", [
          node("n1", 0, { sessionId: "sess-dev-520", status: "passed" }),
          node("qa-1", 1, {
            role: "qa",
            sessionId: "sess-qa-520",
            status: "passed",
            verdict: "pass",
            dependsOn: ["n1"],
          }),
        ]),
      );
    });
    const parsed = LoopTimelineListResultSchema.parse(
      await handler.call(LOOP_TIMELINE_LIST, { project: "CYC" }),
    );
    const entry = parsed.entries.find((e) => e.id === "run:CYC-520");
    if (entry?.entryKind !== "run") throw new Error("expected a run entry");
    expect(entry.steps.map((x) => [x.role, x.sessionId])).toEqual([
      ["dev", "sess-dev-520"],
      ["qa", "sess-qa-520"],
    ]);
    // QA nodes are not progress: the summary counts the Dev node only.
    expect(entry.graph?.total).toBe(1);
    expect(entry.graph?.passed).toBe(1);
  });

  test("paginates deterministically with limit and before cursor (including tied updatedAt)", async () => {
    store.transaction((tx) => {
      tx.put(run("CYC-1", { updatedAt: "2026-11-28T02:00:00.000Z" }));
      tx.put(run("CYC-2", { updatedAt: "2026-11-28T02:00:00.000Z" }));
      tx.put(run("CYC-3", { updatedAt: "2026-11-28T01:00:00.000Z" }));
    });

    const page1 = LoopTimelineListResultSchema.parse(
      await handler.call(LOOP_TIMELINE_LIST, { project: "CYC", limit: 2 }),
    );
    expect(page1.entries.map((e) => e.id)).toEqual(["run:CYC-2", "run:CYC-1"]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextBefore).toBe("2026-11-28T02:00:00.000Z|run:CYC-1");

    const page2 = LoopTimelineListResultSchema.parse(
      await handler.call(LOOP_TIMELINE_LIST, {
        project: "CYC",
        limit: 2,
        before: page1.nextBefore ?? undefined,
      }),
    );
    expect(page2.entries.map((e) => e.id)).toEqual(["run:CYC-3"]);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextBefore).toBeNull();
  });

  test("marks runs escalated to In Review with active review Notices as awaitingReview and returns to done once the Notice clears", async () => {
    const t0 = "2026-11-28T02:00:00.000Z";
    const t1 = "2026-11-28T03:00:00.000Z"; // matches `now()` used by `tx.notice`
    const tAfter = "2026-11-28T03:05:00.000Z";

    store.transaction((tx) => {
      // 1. reject_limit escalated to In Review
      tx.put(
        run("CYC-598", {
          phase: "done",
          round: 3,
          updatedAt: t0,
          dev: {
            prUrl: "https://github.com/clawdot/cycle/pull/485",
            reviewSessionId: "sess-rev-598",
            reviewCommented: "sha598:reject",
          },
        }),
      );
      tx.notice(
        "CYC-598",
        "review",
        "独立评审拒绝，且已达修复轮数上限（3 轮）：\n- [blocker] missing guard",
        "review:CYC-598:sha598:reject_limit:1",
      );

      // 2. floor_hit escalated to In Review
      tx.put(
        run("CYC-601", {
          phase: "done",
          round: 1,
          updatedAt: t0,
          dev: {
            prUrl: "https://github.com/clawdot/cycle/pull/486",
            reviewSessionId: "sess-rev-601",
            reviewCommented: "sha601:floor_hit",
          },
        }),
      );
      tx.notice(
        "CYC-601",
        "review",
        "改动涉及需要人合并的路径：packages/protocol/src/loop.ts，未开启自动合并，等待人工合并。",
        "review:CYC-601:sha601:floor_hit:1",
      );

      // 3. escalate (with an older and newer review Notice — latest wins)
      tx.put(
        run("CYC-602", {
          phase: "done",
          round: 1,
          updatedAt: t0,
          dev: {
            prUrl: "https://github.com/clawdot/cycle/pull/487",
            reviewSessionId: "sess-rev-602",
            reviewCommented: "sha602:escalate",
          },
        }),
      );
      tx.notice("CYC-602", "review", "stale review note", "review:CYC-602:sha602:escalate:1");
      tx.notice(
        "CYC-602",
        "review",
        "needs human judgment on API contract",
        "review:CYC-602:sha602:escalate:2",
      );

      // 4. autoMerge completed run (no review Notice)
      tx.put(
        run("CYC-603", {
          phase: "done",
          round: 1,
          updatedAt: t0,
          dev: {
            prUrl: "https://github.com/clawdot/cycle/pull/488",
            reviewSessionId: "sess-rev-603",
            reviewCommented: "sha603:merge",
          },
        }),
      );
      tx.event("CYC-603", "review_done", { decision: "merge", autoMerge: true });
      tx.event("CYC-603", "delivered", {
        prUrl: "https://github.com/clawdot/cycle/pull/488",
        rounds: 1,
        autoMerge: true,
      });
    });

    const first = LoopTimelineListResultSchema.parse(
      await handler.call(LOOP_TIMELINE_LIST, { project: "CYC" }),
    );
    const runOf = (res: typeof first, key: string) => {
      const e = res.entries.find((x) => x.id === `run:${key}`);
      if (e?.entryKind !== "run") throw new Error(`missing run:${key}`);
      return e;
    };

    const rejectRun = runOf(first, "CYC-598");
    expect(rejectRun.phase).toBe("done");
    expect(rejectRun.state).toBe("done");
    expect(rejectRun.awaitingReview).toBe(true);
    expect(rejectRun.reviewReason).toContain("已达修复轮数上限（3 轮）");

    const floorRun = runOf(first, "CYC-601");
    expect(floorRun.awaitingReview).toBe(true);
    expect(floorRun.reviewReason).toContain("packages/protocol/src/loop.ts");

    const escalateRun = runOf(first, "CYC-602");
    expect(escalateRun.awaitingReview).toBe(true);
    expect(escalateRun.reviewReason).toBe("needs human judgment on API contract");

    const mergedRun = runOf(first, "CYC-603");
    expect(mergedRun.awaitingReview).toBe(false);
    expect(mergedRun.reviewReason).toBeNull();

    // Once the review Notice disappears (cleanup after external merge, explicit delete, or newer update),
    // the runs return to ordinary done without awaitingReview.
    store.transaction((tx) => {
      const r598 = tx.load("CYC-598");
      if (r598 !== undefined) tx.put({ ...r598, cleanedAt: t1, updatedAt: t1 });
      tx.deleteNotice("review:CYC-601:sha601:floor_hit:1");
      const r602 = tx.load("CYC-602");
      if (r602 !== undefined) tx.put({ ...r602, updatedAt: tAfter });
    });

    const second = LoopTimelineListResultSchema.parse(
      await handler.call(LOOP_TIMELINE_LIST, { project: "CYC" }),
    );
    for (const key of ["CYC-598", "CYC-601", "CYC-602", "CYC-603"]) {
      const entry = runOf(second, key);
      expect(entry.awaitingReview).toBe(false);
      expect(entry.reviewReason).toBeNull();
    }
  });

  test("clears awaitingReview and reviewReason when a done run with a review notice has moved back to Todo while keeping it true in In Review", async () => {
    tracker.columns = [
      { id: 2, name: "Todo", stateType: "unstarted", position: 0 },
      { id: 3, name: "Doing", stateType: "started", position: 0 },
      { id: 4, name: "In Review", stateType: "started", position: 1 },
    ];
    tracker.columnByIssue.set(637, 2);
    tracker.columnByIssue.set(638, 4);

    const t0 = "2026-11-28T02:00:00.000Z";
    store.transaction((tx) => {
      tx.put(run("CYC-637", { phase: "done", round: 2, updatedAt: t0 }));
      tx.notice("CYC-637", "review", "old review reason", "review:CYC-637:sha637:escalate:1");
      tx.put(run("CYC-638", { phase: "done", round: 2, updatedAt: t0 }));
      tx.notice("CYC-638", "review", "needs human review", "review:CYC-638:sha638:escalate:1");
    });

    const runOf = (res: ReturnType<typeof LoopTimelineListResultSchema.parse>, key: string) => {
      const entry = res.entries.find((e) => e.id === `run:${key}`);
      if (entry?.entryKind !== "run") throw new Error(`missing run:${key}`);
      return entry;
    };

    const first = LoopTimelineListResultSchema.parse(
      await handler.call(LOOP_TIMELINE_LIST, { project: "CYC" }),
    );
    const todoRun = runOf(first, "CYC-637");
    expect(todoRun.awaitingReview).toBe(false);
    expect(todoRun.reviewReason).toBeNull();

    const reviewRun = runOf(first, "CYC-638");
    expect(reviewRun.awaitingReview).toBe(true);
    expect(reviewRun.reviewReason).toBe("needs human review");

    tracker.columnByIssue.set(638, 2);
    const second = LoopTimelineListResultSchema.parse(
      await handler.call(LOOP_TIMELINE_LIST, { project: "CYC" }),
    );
    const returnedRun = runOf(second, "CYC-638");
    expect(returnedRun.awaitingReview).toBe(false);
    expect(returnedRun.reviewReason).toBeNull();
  });

  test("rejects unknown project and invalid params", async () => {
    await expect(handler.call(LOOP_TIMELINE_LIST, { project: "NOPE" })).rejects.toMatchObject({
      code: -32602,
      reason: "unknown_project",
    } satisfies Partial<ApiError>);
    await expect(
      handler.call(LOOP_TIMELINE_LIST, { project: "CYC", limit: 0 }),
    ).rejects.toMatchObject({
      code: -32602,
      reason: "invalid_params",
    } satisfies Partial<ApiError>);
  });
});
