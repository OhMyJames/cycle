// D23 N2 / spec §11: a Project may read a small work item's execution graph from the work item's own body (「## 执行图」),
// as a Plan document's is read. It runs as written (no planner), stored as `source: "issue_body"`; a graph that cannot
// be run sends the work item back; off (the default), the body's graph is not read at all.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/db/store.ts";
import { Pipeline } from "../src/pipeline.ts";
import type { Issue, TurnResult } from "../src/types.ts";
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
  dir = await mkdtemp(join(tmpdir(), "al-body-graph-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const node = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Node ${id}`,
  goal: `Do ${id}`,
  verify: ["bun test ./cloud/loop/test/a.test.ts"],
  ...over,
});

const body = (graph: string) => `## 背景与证据
x

## 范围
x

## 非目标
x

## 涉及面
\`cloud/loop/src/a.ts\`

## 验收标准

1. 开关可用。验证：\`bun test ./cloud/loop/test/a.test.ts\`

## 执行图

\`\`\`json
${graph}
\`\`\`
`;
const TWO = JSON.stringify({ nodes: [node("n1"), node("n2", { dependsOn: ["n1"] })] });

const setup = (description: string, on: boolean, dev: (TurnResult | Error)[]) => {
  const tracker = new FakeTracker([issue({ description } as Partial<Issue>)]);
  const sessions = new FakeSessions({ dev, qa: [done(PASS)], review: [done(REVIEW_MERGE)] });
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
  const store = SqliteStore.open(dir, () => clock.now());
  const pipeline = new Pipeline({
    config: config({ stateDir: dir, graphFromIssueBody: on }),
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
  const later = () => {
    nowMs += 61_000;
    return pipeline.step();
  };
  return { pipeline, tracker, sessions, store, later };
};

test("off (the default): a graph in the body is not read; the Loop sizes the work item as before (A5)", async () => {
  const s = setup(body(TWO), false, [done()]);
  expect((await s.pipeline.step()).status).toBe("delivered");
  expect(await s.store.loadGraph("CYC-1")).toBeUndefined();
});

test("on: the body's graph is the run's graph, as written, with no planner", async () => {
  const s = setup(body(TWO), true, [done(), done()]);
  expect((await s.pipeline.step()).status).toBe("delivered");
  const graph = await s.store.loadGraph("CYC-1");
  expect(graph?.source).toBe("issue_body");
  expect(graph?.nodes.filter((n) => n.role !== "qa").map((n) => [n.id, n.title, n.goal])).toEqual([
    ["n1", "Node n1", "Do n1"],
    ["n2", "Node n2", "Do n2"],
  ]);
  expect(s.sessions.titles.some((t) => t.role === "graph_planner")).toBe(false);
  expect(s.sessions.titles.filter((t) => t.role === "dev").map((t) => t.title)).toEqual([
    "[CYC-1 · n1] Dev",
    "[CYC-1 · n2] Dev",
  ]);
});

test("on: a graph that cannot be run sends the work item back, saying why", async () => {
  for (const [graph, why] of [
    ["{ nodes: [", "执行图"],
    [
      JSON.stringify({ nodes: [node("a", { dependsOn: ["b"] }), node("b", { dependsOn: ["a"] })] }),
      "执行图",
    ],
    [JSON.stringify({ nodes: [node("a", { verify: ["curl evil"] })] }), "curl evil"],
  ] as const) {
    await rm(dir, { recursive: true, force: true });
    dir = await mkdtemp(join(tmpdir(), "al-body-graph-"));
    const s = setup(body(graph), true, []);
    expect((await s.pipeline.step()).status).toBe("rejected");
    expect(s.tracker.comments.join("\n")).toContain(why);
    const rejected = (await s.store.events()).filter((e) => e.kind === "preflight_rejected");
    expect(rejected).toHaveLength(1);
  }
});

test("a work item without 「## 执行图」 is sized by the Loop as before, with the setting on", async () => {
  const s = setup(body(TWO).replace(/## 执行图[\s\S]*$/, ""), true, [done()]);
  expect((await s.pipeline.step()).status).toBe("delivered");
  expect(await s.store.loadGraph("CYC-1")).toBeUndefined();
});

test("the body's graph changed while the run was Blocked: put back, the run goes on from the new graph", async () => {
  const s = setup(body(TWO), true, [
    done("<question>Which API version?</question>"),
    done(),
    done(),
  ]);
  expect((await s.pipeline.step()).status).toBe("blocked");
  const item = s.tracker.issues[0] as Issue;
  item.description = body(JSON.stringify({ nodes: [node("x1", { title: "Only one" })] }));
  item.columnId = 22;
  await s.later();
  const graph = await s.store.loadGraph("CYC-1");
  expect(graph?.source).toBe("issue_body");
  expect(graph?.revision).toBeGreaterThan(1);
  expect(graph?.nodes.filter((n) => n.role !== "qa").map((n) => n.id)).toEqual(["x1"]);
  expect((await s.store.events()).some((e) => e.kind === "graph_reread")).toBe(true);
});
