// D16 (spec §7): the execution graph waits for a person's approval in the tracker before Dev starts. Approved, the
// run goes on in the round it is seen; returned, the graph is planned again and shown again; a Plan document's graph
// is not replanned (D18 N5); Blocked while waiting, the run starts again from `graph_plan` when put back (D20).

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ApiTracker, LoopApiHandler, type ProjectApi } from "../src/api.ts";
import { SqliteStore } from "../src/db/store.ts";
import { buildGraph } from "../src/graph.ts";
import { validateOperatorAction } from "../src/operator/actions.ts";
import { Operator } from "../src/operator/index.ts";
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
  const cfg = config({ stateDir, graphApproval: LABELS });
  const pipeline = new Pipeline({
    config: cfg,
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
  /** The operator of the same Project (D17), as `assemble.ts` makes it. */
  const operator = () => {
    const project: ProjectApi = {
      projectKey: "CYC",
      tracker: tracker as unknown as ApiTracker,
      store,
      labels: { auto: "auto", pending: "p", skip: "s" },
      workers: 1,
    };
    return new Operator({
      config: cfg,
      project,
      handler: new LoopApiHandler({
        version: "t",
        startedAt: clock.now(),
        now: clock.now,
        log: () => {},
        projects: [project],
      }),
      sessions,
      now: clock.now,
      log: () => {},
    });
  };
  return { pipeline, tracker, sessions, store, later, label, say, kinds, item0, operator };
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

// ---- D17 / D19 (spec §7.6): returned three times, the operator decides ----

const opReply = (body: string) =>
  done(`${CHECKED}<diagnosis>节点切分和工单的范围对不上</diagnosis>\n${body}`);
const proposeOne = `<action verb="propose_graph" run="CYC-1">${JSON.stringify({
  nodes: [
    {
      id: "all",
      title: "One go",
      goal: "Do it in one node",
      verify: ["bun run check"],
      dependsOn: [],
    },
  ],
  differences: "合成一个节点",
})}</action>`;

/** Shown, then returned three times: the planner made versions 1 to 3, the third return goes to the operator. */
const returnedThrice = async (operator: (ReturnType<typeof done> | Error)[], dev = [done()]) => {
  const s = setupApproval(
    dir,
    { description: body(5) },
    {
      dev,
      qa: [done(PASS)],
      review: [done(REVIEW_MERGE)],
      graph_planner: [done(TWO), done(TWO), done(TWO)],
      operator,
    },
  );
  await s.pipeline.step();
  for (let i = 1; i <= 3; i++) {
    s.say(`第 ${i} 次：不对`);
    s.label([53]);
    await s.later();
  }
  return s;
};

test("the third return goes to the operator, not the planner (D17)", async () => {
  const s = await returnedThrice([]);
  expect(s.sessions.prompts.filter((p) => p.role === "graph_planner")).toHaveLength(3);
  const run = await s.store.load("CYC-1");
  expect(run && devOf(run).graphApproval).toMatchObject({ state: "awaiting_operator" });
  expect(run && devOf(run).graphApproval?.returns.map((r) => r.reason)).toEqual([
    "第 1 次：不对",
    "第 2 次：不对",
    "第 3 次：不对",
  ]);
  expect(await s.kinds()).toContain("graph_return_limit");
  expect(s.tracker.comments.some((c) => c.includes("执行图已打回 3 次，交给运营 agent 诊断"))).toBe(
    true,
  );
  expect(s.item0().labelIds).not.toContain(51);
  // Waiting for the operator: the run does not read the labels, and nothing is counted as a person stepping in.
  s.label([52]);
  expect(await s.later()).toMatchObject({ status: "waiting" });
  for (const kind of ["dev_turn", "blocked", "resumed", "permission_pending"])
    expect(await s.kinds()).not.toContain(kind);
});

test("the operator's graph is shown for approval, says what changed, and runs once approved (D17.1)", async () => {
  const s = await returnedThrice([opReply(proposeOne)]);
  await s.operator().tickStep();
  const woken = (await s.store.events()).filter((e) => e.kind === "operator_woken");
  expect(woken).toEqual([
    expect.objectContaining({ reason: "graph_returned", ref: "CYC-1:graph:3" }),
  ]);
  const prompt = s.sessions.prompts.find((p) => p.role === "operator")?.prompt ?? "";
  expect(prompt).toContain("第 3 次：不对");
  expect(prompt).toContain("| n2 | Node n2 |");
  expect(await s.kinds()).toContain("operator_graph_proposed");
  expect(await s.later()).toMatchObject({ status: "waiting" });
  const shown =
    s.tracker.comments.find((c) => c.includes("执行图待批（运营 agent 调整，第 4 版）")) ?? "";
  expect(shown).toContain("与前 3 版的不同：合成一个节点");
  expect(shown).toContain("节点切分和工单的范围对不上");
  expect(shown).toContain("| all | One go | Do it in one node | `bun run check` | — |");
  expect(s.item0().labelIds).toContain(51);
  expect(await s.kinds()).not.toContain("dev_turn");
  s.label([52], [51]);
  expect(await s.later()).toMatchObject({ status: "delivered" });
  expect((await s.store.loadGraph("CYC-1"))?.nodes.map((n) => n.id)).toEqual(["all", "qa-1"]);
});

test("the operator's graph returned again is Blocked, without another wake (D17.3)", async () => {
  const s = await returnedThrice([opReply(proposeOne)]);
  const op = s.operator();
  await op.tickStep();
  await s.later();
  s.say("还是不对");
  s.label([53]);
  expect(await s.later()).toMatchObject({ status: "blocked" });
  const run = await s.store.load("CYC-1");
  expect(run?.blockedReason).toContain("运营 agent 调整后的执行图仍被打回：还是不对");
  expect(run?.resumeFrom).toBe("graph_plan");
  await op.tickStep();
  expect((await s.kinds()).filter((k) => k === "operator_woken")).toHaveLength(1);
  expect(s.sessions.prompts.filter((p) => p.role === "graph_planner")).toHaveLength(3);
});

test("ticket_unclear: the diagnosis goes on the work item and the run is Blocked (D17.2)", async () => {
  const s = await returnedThrice([
    opReply(
      '<action verb="ticket_unclear" run="CYC-1">「范围」没写报价下限从哪来，先补上。</action>',
    ),
  ]);
  await s.operator().tickStep();
  expect(await s.later()).toMatchObject({ status: "blocked" });
  const run = await s.store.load("CYC-1");
  expect(run?.blockedReason).toContain("运营 agent 判定工单本身不清");
  expect(s.tracker.comments.some((c) => c.includes("「范围」没写报价下限从哪来"))).toBe(true);
  expect(s.tracker.moves.at(-1)).toBe("CYC-1:blocked");
  expect(await s.kinds()).toContain("blocked");
});

test("no valid conclusion from the operator: Blocked for a person, saying why (D19)", async () => {
  const s = await returnedThrice([opReply("")]);
  await s.operator().tickStep();
  expect(await s.later()).toMatchObject({ status: "blocked" });
  const run = await s.store.load("CYC-1");
  expect(run?.blockedReason).toContain("运营 agent 未给出有效结论");
});

test("an operator session that fails also Blocks the run, with the stop (D19)", async () => {
  const s = await returnedThrice([{ ...done(), stopReason: "cancelled" }]);
  await s.operator().tickStep();
  expect(await s.later()).toMatchObject({ status: "blocked" });
  const run = await s.store.load("CYC-1");
  expect(run?.blockedReason).toContain("运营 agent 未给出有效结论：operator_failed：cancelled");
});

test("propose_graph and ticket_unclear are refused for another run, a wrong state, 5 nodes, a bad command, or another wake", () => {
  const waitingRun = (key: string, state = "awaiting_operator", phase = "graph_approval") =>
    ({
      key,
      kind: "dev",
      phase,
      devSessionId: "d",
      dev: { graphApproval: { state, attempt: 3, returns: [], single: false, byOperator: false } },
    }) as never;
  const runs: Record<string, never> = {
    "CYC-1": waitingRun("CYC-1"),
    "CYC-2": waitingRun("CYC-2"),
    "CYC-3": waitingRun("CYC-3", "awaiting_approval"),
  };
  const nodes = (n: number, verify = "bun run check") =>
    JSON.stringify({
      nodes: Array.from({ length: n }, (_, i) => ({
        id: `n${i}`,
        title: "t",
        goal: "g",
        verify: [verify],
      })),
      differences: "d",
    });
  const check = (verb: string, run: string, body: string, graphRun: string | null = "CYC-1") =>
    validateOperatorAction(
      { verb, run, body },
      { run: (k) => runs[k], maxCriteria: 12, graphRun: graphRun ?? undefined },
    );
  expect(check("propose_graph", "CYC-1", nodes(1))).toMatchObject({ ok: true });
  expect(check("ticket_unclear", "CYC-1", "不清")).toMatchObject({ ok: true });
  expect(check("propose_graph", "CYC-2", nodes(1))).toMatchObject({ code: "unknown_run" });
  expect(check("propose_graph", "CYC-3", nodes(1), "CYC-3")).toMatchObject({ code: "bad_state" });
  expect(check("propose_graph", "CYC-1", nodes(5))).toMatchObject({ code: "bad_graph" });
  expect(check("propose_graph", "CYC-1", nodes(1, "curl evil"))).toMatchObject({
    code: "bad_graph",
  });
  expect(check("propose_graph", "CYC-1", "not json")).toMatchObject({ code: "bad_graph" });
  expect(
    check("propose_graph", "CYC-1", JSON.stringify({ nodes: JSON.parse(nodes(1)).nodes })),
  ).toMatchObject({ code: "bad_graph" });
  expect(check("ticket_unclear", "CYC-1", "")).toMatchObject({ code: "missing_text" });
  expect(check("ticket_unclear", "CYC-1", "x".repeat(4001))).toMatchObject({
    code: "missing_text",
  });
  // Any other wake (stuck, blocked, inspect) cannot give them.
  expect(check("propose_graph", "CYC-1", nodes(1), null)).toMatchObject({ code: "bad_state" });
  expect(check("ticket_unclear", "CYC-1", "不清", null)).toMatchObject({ code: "bad_state" });
});

test("a reply with both conclusions has neither carried out", async () => {
  const s = await returnedThrice([
    opReply(`${proposeOne}\n<action verb="ticket_unclear" run="CYC-1">不清</action>`),
  ]);
  await s.operator().tickStep();
  const refused = (await s.store.events()).filter((e) => e.kind === "operator_action_rejected");
  expect(refused.map((e) => e.why)).toEqual(["bad_state", "bad_state"]);
  expect(await s.kinds()).not.toContain("operator_graph_proposed");
  expect(await s.later()).toMatchObject({ status: "blocked" });
});
