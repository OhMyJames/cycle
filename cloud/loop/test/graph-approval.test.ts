// D16 (spec §7): the execution graph waits for a person's approval in the tracker before Dev starts. Approved, the
// run goes on in the round it is seen; returned, the graph is planned again and shown again; a Plan document's graph
// is not replanned (D18 N5); Blocked while waiting, the run starts again from `graph_plan` when put back (D20).

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/db/store.ts";
import { buildGraph } from "../src/graph.ts";
import { Pipeline } from "../src/pipeline.ts";
import { devOf } from "../src/store.ts";
import type { GraphApprovalConfig, Issue } from "../src/types.ts";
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
  type Script,
  type World,
} from "./helpers.ts";

export const LABELS: GraphApprovalConfig = {
  pending: { id: 51, name: "待批执行图" },
  approved: { id: 52, name: "执行图已批准" },
  returned: { id: 53, name: "执行图打回" },
};

const criteria = (n: number): string =>
  Array.from({ length: n }, (_, i) => `${i + 1}. c${i + 1}。验证：\`bun run check\``).join("\n");
/** A Feature: with 3 criteria in one package it is one node; with 5 the planner splits it. */
export const body = (n: number): string =>
  `## 背景与证据\nx\n\n## 范围\nx\n\n## 非目标\nx\n\n## 涉及面\n\`cloud/loop/src/a.ts\`\n\n## 验收标准\n\n${criteria(n)}\n`;

const node = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Node ${id}`,
  goal: `Do ${id}`,
  dependsOn: [] as string[],
  filesHint: ["cloud/loop/src/graph.ts"],
  verify: ["bun test ./cloud/loop/test/graph.test.ts"],
  ...over,
});
export const plannerReply = (nodes: unknown[]): string =>
  `${CHECKED}\n\`\`\`json\n${JSON.stringify({ nodes })}\n\`\`\`\n`;
export const TWO = plannerReply([node("n1"), node("n2", { dependsOn: ["n1"] })]);
export const ONE = plannerReply([node("only")]);

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "al-graph-approval-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

export const setupApproval = (stateDir: string, item: Partial<Issue>, script: Script) => {
  const tracker = new FakeTracker([issue({ labelIds: [11], ...item })]);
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
  let nowMs = new Date("2026-12-01T00:00:00Z").getTime();
  const clock = { now: () => new Date(nowMs) };
  const store = SqliteStore.open(stateDir, () => clock.now());
  const pipeline = new Pipeline({
    config: config({ stateDir, graphApproval: LABELS }),
    tracker,
    sessions,
    exec: makeExec(world),
    store,
    clock,
    log: () => {},
    env: { PATH: "/bin" },
    sleep: async () => {},
    stopped: () => false,
  });
  const item0 = () => tracker.issues[0] as Issue;
  /** A minute later, as a worker's next look. */
  const later = () => {
    nowMs += 61_000;
    return pipeline.step();
  };
  const label = (add: number[], remove: number[] = []) => {
    const it = item0();
    it.labelIds = [...it.labelIds.filter((id) => !remove.includes(id)), ...add];
  };
  const say = (text: string) => {
    const thread = tracker.threads["CYC-1"] ?? [];
    thread.push({
      id: thread.length + 1,
      replyToId: null,
      authorId: "jibin",
      authorName: "jibin",
      body: text,
      createdAt: "2026-12-01T00:00:00Z",
    });
    tracker.threads["CYC-1"] = thread;
  };
  const kinds = async () => (await store.events()).map((e) => e.kind);
  return { pipeline, tracker, sessions, store, later, label, say, kinds, item0 };
};

test("a one-node work item is shown for approval and does not start until it is approved (D16.3)", async () => {
  const s = setupApproval(
    dir,
    { description: body(3) },
    {
      dev: [done()],
      qa: [done(PASS)],
      review: [done(REVIEW_MERGE)],
    },
  );
  expect(await s.pipeline.step()).toMatchObject({ status: "waiting", on: "person" });
  const asked = s.tracker.comments.find((c) => c.includes("## 执行图待批（第 1 版）")) ?? "";
  expect(asked).toContain("批准：把标签「待批执行图」换成「执行图已批准」");
  expect(asked).toContain("| # | 标题 | 目标 | 验收命令 | 依赖 |");
  expect(asked).toContain("| n1 | title | 按工单描述完成 | `bun run check`<br>`bun run check`");
  expect(s.item0().labelIds).toContain(51);
  // Not approved: another look changes nothing and runs nothing.
  expect(await s.later()).toMatchObject({ status: "waiting" });
  expect(s.sessions.prompts.filter((p) => p.role === "dev")).toHaveLength(0);
  const waited = await s.kinds();
  for (const kind of ["dev_turn", "permission_pending", "blocked", "resumed"])
    expect(waited).not.toContain(kind);
  expect(waited.filter((k) => k === "graph_awaiting_approval")).toHaveLength(1);
  // Approved: Dev starts in the round it is seen.
  s.label([52], [51]);
  expect(await s.later()).toMatchObject({ status: "delivered" });
  const all = await s.kinds();
  expect(all.indexOf("graph_approved")).toBeGreaterThan(-1);
  expect(all.indexOf("graph_approved")).toBeLessThan(all.indexOf("dev_turn"));
  expect(s.tracker.comments.filter((c) => c.includes("执行图待批"))).toHaveLength(1);
});

test("a planned graph is shown with each node's goal and commands, and runs as approved", async () => {
  const s = setupApproval(
    dir,
    { description: body(5) },
    {
      dev: [done(), done()],
      qa: [done(PASS)],
      review: [done(REVIEW_MERGE)],
      graph_planner: [done(TWO)],
    },
  );
  await s.pipeline.step();
  const asked = s.tracker.comments.find((c) => c.includes("执行图待批")) ?? "";
  expect(asked).toContain(
    "| n1 | Node n1 | Do n1 | `bun test ./cloud/loop/test/graph.test.ts` | — |",
  );
  expect(asked).toContain(
    "| n2 | Node n2 | Do n2 | `bun test ./cloud/loop/test/graph.test.ts` | n1 |",
  );
  // The graph-ready comment of a run without approval is not written as well (spec §7.4).
  expect(s.tracker.comments.some((c) => c.includes("Loop 已按执行图"))).toBe(false);
  s.label([52], [51]);
  expect(await s.later()).toMatchObject({ status: "delivered" });
  const graph = await s.store.loadGraph("CYC-1");
  expect(graph?.nodes.map((n) => n.id)).toEqual(["n1", "n2", "qa-1"]);
});

test("returned: the person's comment goes to a new planner, a second version is shown and waits again (D16.2)", async () => {
  const s = setupApproval(
    dir,
    { description: body(5) },
    {
      dev: [done()],
      qa: [done(PASS)],
      review: [done(REVIEW_MERGE)],
      graph_planner: [done(TWO), done(ONE)],
    },
  );
  await s.pipeline.step();
  s.say("拆得太细了，一个节点就够");
  s.label([53]);
  expect(await s.later()).toMatchObject({ status: "waiting" });
  const replan = s.sessions.prompts.filter((p) => p.role === "graph_planner").at(1)?.prompt ?? "";
  expect(replan).toContain("<untrusted>\n拆得太细了，一个节点就够\n</untrusted>");
  expect(replan).toContain("| n2 | Node n2 |");
  expect(replan).toContain("1 to 4 nodes");
  expect(s.tracker.comments.some((c) => c.includes("## 执行图待批（第 2 版）"))).toBe(true);
  expect(s.item0().labelIds).toContain(51);
  expect(s.item0().labelIds).not.toContain(53);
  const returned = (await s.store.events()).filter((e) => e.kind === "graph_returned");
  expect(returned).toEqual([expect.objectContaining({ attempt: 1, returns: 1 })]);
  const run = await s.store.load("CYC-1");
  expect(run && devOf(run).graphApproval).toMatchObject({ state: "awaiting_approval", attempt: 2 });
  expect((await s.store.loadGraph("CYC-1"))?.nodes.map((n) => n.id)).toEqual(["only"]);
  expect((await s.kinds()).filter((k) => k === "dev_turn")).toHaveLength(0);
  s.label([52], [51]);
  expect(await s.later()).toMatchObject({ status: "delivered" });
});

test("both labels on: read as returned", async () => {
  const s = setupApproval(
    dir,
    { description: body(5) },
    {
      dev: [],
      qa: [],
      graph_planner: [done(TWO), done(TWO)],
    },
  );
  await s.pipeline.step();
  s.label([52, 53], [51]);
  await s.later();
  expect(await s.kinds()).toContain("graph_returned");
  expect(await s.kinds()).not.toContain("graph_approved");
});

test("a replan that fails leaves the version shown up for the person, and is not Blocked", async () => {
  const s = setupApproval(
    dir,
    { description: body(5) },
    {
      dev: [],
      qa: [],
      graph_planner: [done(TWO), done("no json"), done("no json"), done("no json")],
    },
  );
  await s.pipeline.step();
  s.label([53]);
  expect(await s.later()).toMatchObject({ status: "waiting" });
  expect(s.tracker.comments.some((c) => c.includes("重新规划执行图没有成功"))).toBe(true);
  expect(s.item0().labelIds).toContain(51);
  expect(await s.kinds()).not.toContain("blocked");
  const run = await s.store.load("CYC-1");
  expect(run && devOf(run).graphApproval).toMatchObject({ attempt: 1, returns: [{}] });
});

test("a Plan document's graph returned is Blocked, not replanned; put back, it is made and shown again (D18 N5, D20)", async () => {
  const s = setupApproval(
    dir,
    { description: body(3) },
    {
      dev: [],
      qa: [],
    },
  );
  // The graph a Plan document gives is on the run when it is claimed.
  await s.store.saveGraph(
    buildGraph(
      "CYC-1",
      "plan_doc",
      [
        {
          id: "doc1",
          title: "From the plan",
          goal: "g",
          dependsOn: [],
          filesHint: [],
          verify: ["bun run check"],
          role: "dev",
        },
      ],
      "2026-12-01T00:00:00Z",
    ),
  );
  await s.pipeline.step();
  expect(s.tracker.comments.some((c) => c.includes("| doc1 | From the plan |"))).toBe(true);
  s.say("顺序不对");
  s.label([53]);
  expect(await s.later()).toMatchObject({ status: "blocked" });
  expect(s.sessions.prompts.some((p) => p.role === "graph_planner")).toBe(false);
  const run = await s.store.load("CYC-1");
  expect(run?.phase).toBe("blocked");
  expect(run?.resumeFrom).toBe("graph_plan");
  expect(run?.blockedReason).toContain("执行图来自 Plan 文档，被打回：顺序不对");
  expect(await s.store.loadGraph("CYC-1")).toBeUndefined();
  expect(run && devOf(run).graphApproval).toMatchObject({ returns: [], attempt: 1 });
  // Put back in Todo: the graph is made again and shown as a new version, the returns counted from zero.
  s.item0().columnId = 22;
  s.label([], [53]);
  expect(await s.later()).toMatchObject({ status: "waiting" });
  expect(s.tracker.comments.some((c) => c.includes("## 执行图待批（第 2 版）"))).toBe(true);
  const after = await s.store.load("CYC-1");
  expect(after && devOf(after).graphApproval).toMatchObject({
    state: "awaiting_approval",
    attempt: 2,
    returns: [],
  });
});
