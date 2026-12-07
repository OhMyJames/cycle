import { afterEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { checkPlannerReply, nodeTitleFindings } from "../src/graph.ts";
import {
  graphPlannerBrief,
  graphPlannerFixBrief,
  reviewBrief,
  reviewContextBrief,
} from "../src/prompts/index.ts";
import { loadRoles } from "../src/roles.ts";
import { fourDocs, fullFlowIssue, setupFullFlow } from "./full-flow-helpers.ts";
import { CHECKED, done, issue, PASS, REVIEW_MERGE } from "./helpers.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const ROLES = loadRoles();

const t = (id: string, title: string) => ({ id, title });

test("nodeTitleFindings: a plain Chinese result sentence has no findings", () => {
  expect(nodeTitleFindings([t("n1", "首页卡片显示发布时间和人设摘要")])).toEqual([]);
  expect(nodeTitleFindings([t("n2", "执行图节点标题超长时退回重写")])).toEqual([]);
});

test("nodeTitleFindings flags identifiers, extensions, paths, backticks, id echoes and long titles", () => {
  const bad = [
    t("n1", "rules.js 新增 liveStamp"),
    t("n2", "n2"),
    t("n3", "一".repeat(41)),
    t("n4", "改 graph_plan 的重试"),
    t("n5", "更新 `foo` 配置"),
    t("n6", "改 cloud/loop/src 下的逻辑"),
    t("n7", "refactor parsePlanGraph"),
  ];
  for (const n of bad) expect(nodeTitleFindings([n])).toHaveLength(1);
  expect(nodeTitleFindings(bad)).toHaveLength(bad.length);
  expect(nodeTitleFindings([t("n8", "一".repeat(40))])).toEqual([]);
});

test("the planner prompt and the rewrite prompt both carry the title and goal rules", () => {
  const first = graphPlannerBrief("I", issue());
  const fix = graphPlannerFixBrief(["bad"], 2, 3);
  for (const p of [first, fix]) {
    expect(p).toContain("in Chinese");
    expect(p).toContain("at most 40 characters");
    expect(p).toContain("snake_case or camelCase");
    expect(p).toContain("首页卡片显示发布时间和人设摘要");
    expect(p).toContain("rules.js 新增 liveStamp");
    expect(p).toContain("write it in English");
  }
});

test("title findings change neither the check result nor its validity", async () => {
  const node = (id: string, title: string) => ({
    id,
    title,
    goal: "g",
    dependsOn: [] as string[],
    filesHint: ["cloud/loop/src/graph.ts"],
    verify: ["bun test ./cloud/loop/test/graph.test.ts"],
  });
  const text = `${CHECKED}\n\`\`\`json\n${JSON.stringify({ nodes: [node("n1", "rules.js 新增 liveStamp"), node("n2", "n2")] })}\n\`\`\`\n`;
  const out = await checkPlannerReply(text, "/nonexistent/wt");
  expect(out.ok).toBe(true);
});

const body = `## 背景与证据\nx\n\n## 范围\nx\n\n## 非目标\nx\n\n## 涉及面\n\`cloud/loop/src/a.ts\`\n\n## 验收标准\n\n${[1, 2, 3, 4, 5].map((i) => `${i}. c${i}。验证：\`bun run check\``).join("\n")}\n`;
const reply = (title: string) => {
  const n = (id: string, over = {}) => ({
    id,
    title: `Node ${id}`,
    goal: "g",
    dependsOn: [] as string[],
    filesHint: ["cloud/loop/src/graph.ts"],
    verify: ["bun test ./cloud/loop/test/graph.test.ts"],
    ...over,
  });
  return `${CHECKED}\n\`\`\`json\n${JSON.stringify({ nodes: [n("n1", { title }), n("n2", { dependsOn: ["n1"] })] })}\n\`\`\`\n`;
};
const runPlanner = async (title: string) => {
  const s = await setupFullFlow([issue({ labelIds: [11], description: body })], undefined, {
    dev: [done(), done()],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
    graph_planner: [done(reply(title))],
  });
  dirs.push(s.cfg.stateDir);
  expect((await s.pipeline.step()).status).toBe("delivered");
  return s;
};

test("a violating title records graph_title_lint with a count and the graph is still used", async () => {
  const s = await runPlanner("rules.js 新增 liveStamp");
  const lint = (await s.store.events()).filter((e) => e.kind === "graph_title_lint");
  expect(lint).toHaveLength(1);
  expect(lint[0]?.findings).toBe(1);
  expect(JSON.stringify(lint[0])).not.toContain("liveStamp");
  expect((await s.store.loadGraph("CYC-1"))?.source).toBe("auto_planner");
});

test("a clean title records no event", async () => {
  const s = await runPlanner("首页卡片显示发布时间");
  expect((await s.store.events()).some((e) => e.kind === "graph_title_lint")).toBe(false);
});

test("a work item's review prompt without a Spec is byte-identical to before", () => {
  const args: Parameters<typeof reviewBrief> extends [
    infer A,
    infer B,
    infer C,
    infer D,
    infer E,
    infer F,
    ...unknown[],
  ]
    ? [A, B, C, D, E, F]
    : never = [
    ROLES.review.instructions,
    issue({ description: "do it" }),
    "u",
    [],
    "diff",
    ["check"],
  ];
  const plain = reviewBrief(...args);
  expect(reviewBrief(...args, undefined, [], [], false, undefined)).toBe(plain);
  expect(
    reviewContextBrief(
      args[0],
      { kind: "ticket", issue: args[1], criteria: [], resolvedFiles: [] },
      "u",
      "diff",
      ["check"],
    ),
  ).toBe(plain);
  expect(plain).not.toContain("Spec");
});

test("a 完整流程 review prompt carries the Spec in full", () => {
  const p = reviewContextBrief(
    ROLES.review.instructions,
    {
      kind: "ticket",
      issue: issue({ description: "do it" }),
      criteria: [],
      resolvedFiles: [],
      spec: "SPEC-BODY",
    },
    "u",
    "diff",
    ["check"],
  );
  expect(p).toContain("Spec (full text)");
  expect(p).toContain("SPEC-BODY");
});

test("the review turn of a 完整流程 run is given the adopted Spec", async () => {
  const s = await setupFullFlow([fullFlowIssue()], fourDocs(), {
    dev: [done()],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  dirs.push(s.cfg.stateDir);
  s.tracker.docContent[101] = "SPEC-BODY\n\n## 验收标准\n\n1. ok。验证：`bun run check`\n";
  expect((await s.pipeline.step()).status).toBe("delivered");
  const review = s.sessions.prompts.find((p) => p.role === "review")?.prompt ?? "";
  expect(review).toContain("SPEC-BODY");
});
