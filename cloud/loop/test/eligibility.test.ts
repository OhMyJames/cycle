import { expect, test } from "bun:test";
import {
  deepEligibility,
  ELIGIBLE,
  ineligible,
  structuralEligibility,
  UNKNOWN_ELIGIBILITY,
} from "../src/eligibility.ts";
import type { Tracker } from "../src/ports/tracker.ts";
import { designPreflight, preflight } from "../src/preflight.ts";
import { FULL_FLOW_LABEL, fourDocs, fullFlowIssue, specText } from "./full-flow-helpers.ts";
import { fullBug, issue, readyDescription } from "./helpers.ts";

const deepCfg = {
  maxCriteria: 3,
  featureTypeId: 20,
  bugTypeId: 25,
  fullFlowLabelId: FULL_FLOW_LABEL,
  closedColumnIds: [24, 25],
};
const ready = (over = {}) => issue({ description: readyDescription, ...over });
const docsTracker = (docs = fourDocs(), spec = specText) =>
  ({
    listIssueDocuments: async () => docs,
    getDocumentContent: async (id: number) => (id === 101 ? spec : "# Plan\n"),
  }) as Pick<Tracker, "listIssueDocuments" | "getDocumentContent">;

const rules = { allowedTypeIds: [20, 25], parentIds: new Set<number>([7]) };

test("structure: an unsupported or missing type is unsupported_type", () => {
  expect(structuralEligibility({ id: 1, typeId: 99, subtaskCount: 0 }, rules)?.codes).toEqual([
    "unsupported_type",
  ]);
  expect(structuralEligibility({ id: 1, typeId: null, subtaskCount: 0 }, rules)?.ok).toBe(false);
});

test("structure: a parent on the board or a counted subtask is has_subtasks; a leaf passes", () => {
  expect(structuralEligibility({ id: 7, typeId: 20, subtaskCount: null }, rules)?.codes).toEqual([
    "has_subtasks",
  ]);
  expect(structuralEligibility({ id: 1, typeId: 20, subtaskCount: 2 }, rules)?.codes).toEqual([
    "has_subtasks",
  ]);
  expect(structuralEligibility({ id: 1, typeId: 25, subtaskCount: 0 }, rules)).toBeUndefined();
  expect(structuralEligibility({ id: 1, typeId: 25, subtaskCount: null }, rules)).toBeUndefined();
});

test("deep: a ready small card is eligible", async () => {
  expect(await deepEligibility(ready(), deepCfg, {})).toEqual(ELIGIBLE);
});

test("deep: subtasks (counted or unknown) and unknown blockers", async () => {
  expect((await deepEligibility(ready({ subtaskCount: 3 }), deepCfg, {})).codes).toEqual([
    "has_subtasks",
  ]);
  expect((await deepEligibility(ready({ subtaskCount: null }), deepCfg, {})).codes).toEqual([
    "unknown",
  ]);
  expect((await deepEligibility(ready({ blockerColumnIds: null }), deepCfg, {})).codes).toEqual([
    "unknown",
  ]);
});

test("deep: an unfinished blocker blocks; Done and Canceled blockers do not", async () => {
  const blocked = await deepEligibility(ready({ blockerColumnIds: [24, 22] }), deepCfg, {});
  expect(blocked.codes).toEqual(["blocked_by_issue"]);
  expect(blocked.summary).toBe("被未完成的工单阻塞");
  expect((await deepEligibility(ready({ blockerColumnIds: [24, 25] }), deepCfg, {})).ok).toBe(true);
  expect((await deepEligibility(ready({ blockerColumnIds: [-1] }), deepCfg, {})).ok).toBe(false);
});

test("deep: small-card reasons map to codes, agreeing with preflight", async () => {
  const cases: [string, string][] = [
    ["", "missing_description"],
    ["just words", "missing_criteria"],
    [`${fullBug.slice(0, 0)}## 验收标准\n1. a。验证：\`bun run check\``, "missing_sections"],
    [`${readyDescription.split("## 验收标准")[0]}## 验收标准\n1. 没有命令`, "invalid_verify"],
    [
      `${readyDescription.split("## 验收标准")[0]}## 验收标准\n${[1, 2, 3, 4]
        .map((n) => `${n}. c。验证：\`bun run check\``)
        .join("\n")}`,
      "too_many_criteria",
    ],
  ];
  for (const [description, code] of cases) {
    const it = issue({ description });
    expect(preflight(it, deepCfg).ok).toBe(false);
    const got = await deepEligibility(it, deepCfg, {});
    expect(got.ok).toBe(false);
    expect(got.codes).toContain(code as never);
    expect(got.summary?.length).toBeLessThanOrEqual(140);
  }
});

test("deep: a design card with a written conclusion is conclusion_written", async () => {
  const description = "## 要回答的问题\n1. q\n\n## 背景与约束\nx\n\n## 结论\n已经写好了。";
  const it = issue({ description, typeId: 30 });
  const cfg = { ...deepCfg, design: { typeId: 30 } as never };
  expect(designPreflight(it, cfg).ok).toBe(false);
  expect((await deepEligibility(it, cfg, {})).codes).toEqual(["conclusion_written"]);
});

test("deep: summary names two reasons then counts the rest, and never carries the description", async () => {
  const secret = "SECRET-BODY-TEXT";
  const got = await deepEligibility(
    issue({
      description: `## 验收标准\n1. ${secret}\n${"2. x\n".repeat(0)}`,
      blockerColumnIds: [22],
    }),
    { ...deepCfg, maxCriteria: 0 },
    {},
  );
  expect(got.codes.length).toBeGreaterThan(2);
  expect(got.summary).toContain("等 ");
  expect(got.summary).not.toContain(secret);
  expect(ineligible(["has_subtasks", "has_subtasks"]).codes).toEqual(["has_subtasks"]);
});

test("deep: 大档 with four locked docs and a good Spec is eligible", async () => {
  expect(await deepEligibility(fullFlowIssue(), deepCfg, docsTracker())).toEqual(ELIGIBLE);
});

test("deep: 大档 missing or unlocked documents is full_flow_docs; a bad Spec says so", async () => {
  const unlocked = fourDocs().map((d) => ({
    ...d,
    locked: d.title.endsWith("Plan") ? false : true,
  }));
  const a = await deepEligibility(fullFlowIssue(), deepCfg, docsTracker(unlocked));
  expect(a.codes).toEqual(["full_flow_docs"]);
  expect(a.summary).toContain("文档未就绪");
  const b = await deepEligibility(fullFlowIssue(), deepCfg, docsTracker(fourDocs(), "# Spec\n"));
  expect(b.codes).toEqual(["full_flow_docs"]);
  expect(b.summary).toContain("Spec");
  expect(b.summary).not.toContain("acceptance");
});

test("deep: 大档 on a tracker without document reads is unknown; read errors propagate", async () => {
  expect((await deepEligibility(fullFlowIssue(), deepCfg, {})).codes).toEqual(["unknown"]);
  const failing = {
    listIssueDocuments: async () => {
      throw new Error("boom secret");
    },
    getDocumentContent: async () => "",
  } as Pick<Tracker, "listIssueDocuments" | "getDocumentContent">;
  await expect(deepEligibility(fullFlowIssue(), deepCfg, failing)).rejects.toThrow();
});

test("the unknown result is not eligible and says to retry", () => {
  expect(UNKNOWN_ELIGIBILITY).toEqual({
    ok: false,
    codes: ["unknown"],
    summary: "暂未能检查，稍后刷新重试",
  });
});
