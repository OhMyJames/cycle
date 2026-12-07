import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOOP_RUN_CANCEL, LoopRunCancelResultSchema } from "@cycle/protocol/loop";
import { type ApiTracker, LoopApiHandler } from "../src/api.ts";
import { SqliteStore } from "../src/db/store.ts";
import type { Issue } from "../src/types.ts";
import { type DepsInput as Deps, Pipeline } from "./exec-workspace.ts";
import {
  CHECKED,
  config,
  done,
  FakeSessions,
  FakeTracker,
  issue,
  makeExec,
  PASS,
  REVIEW_MERGE,
  type World,
} from "./helpers.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const criteria = (n: number, prefix = "c"): string =>
  Array.from({ length: n }, (_, i) => `${i + 1}. ${prefix}${i + 1}。验证：\`bun run check\``).join(
    "\n",
  );

const body = (n: number, prefix = "c"): string =>
  `## 背景与证据\n${prefix}\n\n## 范围\n${prefix}\n\n## 非目标\nx\n\n## 涉及面\n\`cloud/loop/src/a.ts\`\n\n## 验收标准\n\n${criteria(n, prefix)}\n`;

const node = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Node ${id}`,
  goal: `Do ${id}`,
  dependsOn: [] as string[],
  filesHint: ["cloud/loop/src/graph.ts"],
  verify: ["bun test ./cloud/loop/test/graph.test.ts"],
  ...over,
});

const reply = (nodes: unknown[]): string =>
  `${CHECKED}\n\`\`\`json\n${JSON.stringify({ nodes })}\n\`\`\`\n`;

const PLAN_V1 = reply([node("old-1"), node("old-2", { dependsOn: ["old-1"] })]);
const PLAN_V2 = reply([node("new-1"), node("new-2", { dependsOn: ["new-1"] })]);

const apiTrackerFor = (tracker: FakeTracker): ApiTracker => ({
  get: (n) => tracker.get(n),
  listComments: (i) => tracker.listComments(i),
  comment: (i, text) => tracker.comment(i, text),
  async getProject() {
    return {
      data: {
        columns: [
          { id: 22, name: "Todo", stateType: "unstarted", position: 0 },
          { id: 23, name: "Doing", stateType: "started", position: 1 },
          { id: 35, name: "Blocked", stateType: "started", position: 2 },
          { id: 24, name: "Done", stateType: "completed", position: 3 },
          { id: 25, name: "Canceled", stateType: "canceled", position: 4 },
        ],
      },
    };
  },
  async listRows(columnId: number) {
    return tracker.issues
      .filter((i) => i.columnId === columnId)
      .map((i) => ({ ...i, sequenceNumber: i.number }));
  },
  async moveToColumn(i, columnId) {
    const found = tracker.issues.find((x) => x.id === i.id);
    if (found) found.columnId = columnId;
  },
  async setLabelIds(i, labelIds) {
    const found = tracker.issues.find((x) => x.id === i.id);
    if (found) found.labelIds = labelIds;
  },
});

const setup = async (
  issues: Issue[],
  script: ConstructorParameters<typeof FakeSessions>[0],
  opts?: { stopped?: () => boolean },
) => {
  const dir = await mkdtemp(join(tmpdir(), "auto-loop-reclaim-"));
  dirs.push(dir);
  const cfg = config({ stateDir: dir });
  const tracker = new FakeTracker(issues);
  const sessions = new FakeSessions(script);
  const world: World = {
    fail: new Set(),
    calls: [],
    dirty: false,
    qaWrites: false,
    headSha: "abc",
    ciResponses: [],
    ciLogs: {},
    prState: "OPEN",
    prMerge: [["MERGED", "UNKNOWN"]],
    mergeTreeOutput: "",
    ignoredDirs: "",
  };
  let now = new Date("2026-12-07T03:47:00.000Z");
  const clock = {
    now: () => now,
    set: (iso: string) => {
      now = new Date(iso);
    },
  };
  const store = SqliteStore.open(cfg.stateDir, () => clock.now());
  const makePipeline = (stopped = opts?.stopped ?? (() => false)) =>
    new Pipeline({
      config: cfg,
      tracker,
      sessions,
      exec: makeExec(world),
      store,
      clock,
      log: () => {},
      env: { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" },
      sleep: async () => {},
      stopped,
    } as Deps);
  const pipeline = makePipeline();
  const api = new LoopApiHandler({
    version: "test",
    startedAt: clock.now(),
    now: () => clock.now(),
    log: () => {},
    projects: [
      {
        projectKey: "CYC",
        tracker: apiTrackerFor(tracker),
        store,
        workers: 1,
        labels: { auto: "auto", pending: "pending", skip: "skip" },
        runIfInactive: (key, fn) => pipeline.runIfInactive(key, fn),
      },
    ],
  });
  return { pipeline, makePipeline, api, tracker, sessions, store, world, cfg, clock };
};

test("reclaiming after run_cancelled and cleanup replans from current body without carrying over old steps", async () => {
  const item = issue({ labelIds: [11], description: body(5, "v1") });
  const s = await setup([item], {
    graph_planner: [done(PLAN_V1), done(PLAN_V2)],
    dev: [
      { stopReason: "cancelled", text: "", timedOut: false },
      done("<progress>done: new-1\nnext: new-2</progress>"),
      done("<progress>done: new-2\nnext: -</progress>"),
    ],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });

  // First claim: plans old-1 -> old-2, then dev is cancelled mid-old-1.
  const first = await s.pipeline.step();
  expect(first.status).toBe("blocked");
  const firstGraph = s.store.loadGraph("CYC-1");
  expect(firstGraph?.nodes.map((n) => [n.id, n.status])).toEqual([
    ["old-1", "running"],
    ["old-2", "pending"],
  ]);
  const firstCreatedAt = firstGraph?.createdAt;

  // Cancel the blocked run via API, then move to Canceled so cleanup removes the worktree.
  s.clock.set("2026-12-07T04:36:00.000Z");
  const cancelled = LoopRunCancelResultSchema.parse(
    await s.api.call(LOOP_RUN_CANCEL, {
      project: "CYC",
      key: "CYC-1",
      expect: "blocked",
      actor: "james",
      actorKind: "desktop",
    }),
  );
  expect(cancelled).toEqual({ cancelled: true, fromPhase: "blocked" });

  s.clock.set("2026-12-07T04:37:00.000Z");
  item.columnId = s.cfg.columns.canceled;
  expect((await s.pipeline.step()).status).toBe("idle");
  expect(s.store.latestEvent("CYC-1", "cleaned")).toBeDefined();
  expect(s.store.loadGraph("CYC-1")).toBeUndefined();

  // Move back to Todo with an updated body and reclaim.
  s.clock.set("2026-12-07T04:38:00.000Z");
  item.description = body(5, "v2");
  item.columnId = s.cfg.columns.todo;
  const second = await s.pipeline.step();
  expect(second.status).toBe("delivered");

  const plannerPrompts = s.sessions.prompts.filter((p) => p.role === "graph_planner");
  expect(plannerPrompts).toHaveLength(2);
  expect(plannerPrompts[1]?.prompt).toContain("v2");

  const events = await s.store.events();
  expect(events.filter((e) => e.kind === "claimed")).toHaveLength(2);
  expect(events.filter((e) => e.kind === "graph_plan_auto")).toHaveLength(2);

  const secondGraph = s.store.loadGraph("CYC-1");
  expect(secondGraph?.source).toBe("auto_planner");
  expect(secondGraph?.createdAt).toBe("2026-12-07T04:38:00.000Z");
  expect(secondGraph?.createdAt).not.toBe(firstCreatedAt);
  expect(secondGraph?.nodes.map((n) => [n.id, n.status])).toEqual([
    ["new-1", "passed"],
    ["new-2", "passed"],
    ["qa-1", "passed"],
  ]);
});

test("reclaiming after canceled-column cleanup (without API cancel) also replans cleanly", async () => {
  const item = issue({ labelIds: [11], description: body(5, "v1") });
  const s = await setup([item], {
    graph_planner: [done(PLAN_V1), done(PLAN_V2)],
    dev: [
      { stopReason: "cancelled", text: "", timedOut: false },
      done("<progress>done: new-1\nnext: new-2</progress>"),
      done("<progress>done: new-2\nnext: -</progress>"),
    ],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });

  expect((await s.pipeline.step()).status).toBe("blocked");
  expect(s.store.loadGraph("CYC-1")?.nodes.map((n) => n.id)).toEqual(["old-1", "old-2"]);

  // Move directly to Canceled so cleanup removes worktree and marks the run done.
  s.clock.set("2026-12-07T04:37:00.000Z");
  item.columnId = s.cfg.columns.canceled;
  expect((await s.pipeline.step()).status).toBe("idle");
  expect(s.store.loadGraph("CYC-1")).toBeUndefined();

  // Move back to Todo and reclaim.
  s.clock.set("2026-12-07T04:38:00.000Z");
  item.columnId = s.cfg.columns.todo;
  expect((await s.pipeline.step()).status).toBe("delivered");

  expect(s.sessions.prompts.filter((p) => p.role === "graph_planner")).toHaveLength(2);
  expect(s.store.loadGraph("CYC-1")?.nodes.map((n) => [n.id, n.status])).toEqual([
    ["new-1", "passed"],
    ["new-2", "passed"],
    ["qa-1", "passed"],
  ]);
});

test("non-cancelled run resumed after restart keeps its existing graph and node progress without replanning", async () => {
  const item = issue({ labelIds: [11], description: body(5, "keep") });
  let stopNow = false;
  const s = await setup(
    [item],
    {
      graph_planner: [done(PLAN_V1)],
      dev: [
        done("<progress>done: old-1\nnext: old-2</progress>"),
        done("<progress>done: old-2\nnext: -</progress>"),
      ],
      qa: [done(PASS)],
      review: [done(REVIEW_MERGE)],
    },
    {
      stopped: () => {
        if (
          !stopNow &&
          s.store.loadGraph("CYC-1")?.nodes.find((n) => n.id === "old-1")?.status === "passed"
        ) {
          stopNow = true;
        }
        return stopNow;
      },
    },
  );

  // First process runs until old-1 passes and then stops (simulating daemon restart).
  const paused = await s.pipeline.step();
  expect(paused.status).toBe("idle");
  const midGraph = s.store.loadGraph("CYC-1");
  expect(midGraph?.nodes.map((n) => [n.id, n.status])).toEqual([
    ["old-1", "passed"],
    ["old-2", "running"],
  ]);
  const createdAtBeforeRestart = midGraph?.createdAt;

  // Fresh Pipeline instance over the same store resumes the run.
  s.clock.set("2026-12-07T04:00:00.000Z");
  const restarted = s.makePipeline(() => false);
  const resumed = await restarted.step();
  expect(resumed.status).toBe("delivered");

  // Planner was never re-invoked and old-1 was never re-run.
  expect(s.sessions.prompts.filter((p) => p.role === "graph_planner")).toHaveLength(1);
  expect(s.sessions.prompts.filter((p) => p.role === "dev")).toHaveLength(2);
  expect((await s.store.events()).filter((e) => e.kind === "recovered")).toHaveLength(1);
  expect((await s.store.events()).filter((e) => e.kind === "graph_plan_auto")).toHaveLength(1);

  const finalGraph = s.store.loadGraph("CYC-1");
  expect(finalGraph?.createdAt).toBe(createdAtBeforeRestart);
  expect(finalGraph?.nodes.map((n) => [n.id, n.status])).toEqual([
    ["old-1", "passed"],
    ["old-2", "passed"],
    ["qa-1", "passed"],
  ]);
});

test("reclaiming directly after API cancel (without Canceled-column cleanup) also replans cleanly", async () => {
  const item = issue({ labelIds: [11], description: body(5, "v1") });
  const s = await setup([item], {
    graph_planner: [done(PLAN_V1), done(PLAN_V2)],
    dev: [
      { stopReason: "cancelled", text: "", timedOut: false },
      done("<progress>done: new-1\nnext: new-2</progress>"),
      done("<progress>done: new-2\nnext: -</progress>"),
    ],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });

  expect((await s.pipeline.step()).status).toBe("blocked");

  s.clock.set("2026-12-07T04:36:00.000Z");
  await s.api.call(LOOP_RUN_CANCEL, {
    project: "CYC",
    key: "CYC-1",
    expect: "blocked",
    actor: "james",
    actorKind: "desktop",
  });
  expect(s.store.loadGraph("CYC-1")).toBeUndefined();

  s.clock.set("2026-12-07T04:38:00.000Z");
  item.description = body(5, "v2");
  item.columnId = s.cfg.columns.todo;
  expect((await s.pipeline.step()).status).toBe("delivered");

  expect(s.sessions.prompts.filter((p) => p.role === "graph_planner")).toHaveLength(2);
  expect(s.store.loadGraph("CYC-1")?.nodes.map((n) => [n.id, n.status])).toEqual([
    ["new-1", "passed"],
    ["new-2", "passed"],
    ["qa-1", "passed"],
  ]);
});

test("cleanup of a completed run preserves its execution graph", async () => {
  const item = issue({ labelIds: [11], description: body(5, "done") });
  const s = await setup([item], {
    graph_planner: [done(PLAN_V1)],
    dev: [
      done("<progress>done: old-1\nnext: old-2</progress>"),
      done("<progress>done: old-2\nnext: -</progress>"),
    ],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });

  expect((await s.pipeline.step()).status).toBe("delivered");
  s.world.prState = "MERGED";
  item.columnId = s.cfg.columns.done;
  expect((await s.pipeline.step()).status).toBe("idle");
  expect(s.store.latestEvent("CYC-1", "cleaned")).toBeDefined();
  expect(s.store.loadGraph("CYC-1")?.nodes.map((n) => [n.id, n.status])).toEqual([
    ["old-1", "passed"],
    ["old-2", "passed"],
    ["qa-1", "passed"],
  ]);
});
