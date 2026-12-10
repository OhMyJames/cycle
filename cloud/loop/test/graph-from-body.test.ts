import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/db/store.ts";
import type { Issue, TurnResult } from "../src/types.ts";
import { Pipeline } from "./exec-workspace.ts";
import {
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

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "al-graph-from-body-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const node = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Step ${id}`,
  goal: `Do ${id}`,
  verify: ["bun test ./cloud/loop/test/a.test.ts"],
  ...over,
});

const baseBody = (extraCriteria = "") => `## 背景与证据
x

## 范围
x

## 非目标
x

## 涉及面
\`cloud/loop/src/a.ts\`

## 验收标准

1. 开关可用。验证：\`bun test ./cloud/loop/test/a.test.ts\`
${extraCriteria}`;

const withGraph = (graphJson: string, extraCriteria = "") => `${baseBody(extraCriteria)}
## 执行图

\`\`\`json
${graphJson}
\`\`\`
`;

const setup = (
  description: string,
  graphFromIssueBody: boolean,
  sessionsIn: { dev: (TurnResult | Error)[]; graph_planner?: (TurnResult | Error)[] },
) => {
  const tracker = new FakeTracker([issue({ description } as Partial<Issue>)]);
  const sessions = new FakeSessions({
    ...sessionsIn,
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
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
  const clock = { now: () => new Date("2026-12-10T01:00:00Z") };
  const store = SqliteStore.open(dir, () => clock.now());
  const pipeline = new Pipeline({
    config: config({ stateDir: dir, graphFromIssueBody }),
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
  return { pipeline, tracker, sessions, store };
};

test("with graphFromIssueBody on, a valid 「## 执行图」 runs directly without opening a planning session", async () => {
  const fourCriteria = [2, 3, 4]
    .map((i) => `${i}. 标准 ${i}。验证：\`bun test ./cloud/loop/test/a.test.ts\``)
    .join("\n");
  const graphJson = JSON.stringify({
    nodes: [
      node("step-1", { title: "第一步" }),
      node("step-2", { title: "第二步", dependsOn: ["step-1"] }),
      node("step-3", { title: "第三步", dependsOn: ["step-2"] }),
    ],
  });
  const s = setup(withGraph(graphJson, fourCriteria), true, {
    dev: [done(), done(), done()],
  });
  expect((await s.pipeline.step()).status).toBe("delivered");
  expect(s.sessions.titles.some((t) => t.role === "graph_planner")).toBe(false);
  const graph = s.store.loadGraph("CYC-1");
  expect(graph?.source).toBe("issue_body");
  expect(graph?.nodes.filter((n) => n.role !== "qa").map((n) => [n.id, n.dependsOn])).toEqual([
    ["step-1", []],
    ["step-2", ["step-1"]],
    ["step-3", ["step-2"]],
  ]);
  expect(s.sessions.titles.filter((t) => t.role === "dev").map((t) => t.title)).toEqual([
    "[CYC-1 · step-1] Dev",
    "[CYC-1 · step-2] Dev",
    "[CYC-1 · step-3] Dev",
  ]);
});

test("without 「## 执行图」, a small ticket runs as before with graphFromIssueBody on", async () => {
  const s = setup(baseBody(), true, { dev: [done()] });
  expect((await s.pipeline.step()).status).toBe("delivered");
  expect(s.sessions.titles.some((t) => t.role === "graph_planner")).toBe(false);
  expect(s.store.loadGraph("CYC-1")).toBeUndefined();
});

test("without 「## 执行图」, a multi-criteria ticket still opens a planning session as before", async () => {
  const fourCriteria = [2, 3, 4]
    .map((i) => `${i}. 标准 ${i}。验证：\`bun test ./cloud/loop/test/a.test.ts\``)
    .join("\n");
  const planned = `\`\`\`json\n${JSON.stringify({
    nodes: [node("p1", { title: "计划一" }), node("p2", { title: "计划二", dependsOn: ["p1"] })],
  })}\n\`\`\``;
  const s = setup(baseBody(fourCriteria), true, {
    graph_planner: [done(planned)],
    dev: [done(), done()],
  });
  expect((await s.pipeline.step()).status).toBe("delivered");
  expect(s.sessions.titles.some((t) => t.role === "graph_planner")).toBe(true);
  const graph = s.store.loadGraph("CYC-1");
  expect(graph?.source).toBe("auto_planner");
  expect(graph?.nodes.filter((n) => n.role !== "qa").map((n) => n.id)).toEqual(["p1", "p2"]);
});
