import { describe, expect, test } from "bun:test";
import type { Criterion } from "../src/criteria.ts";
import { decide } from "../src/policy.ts";
import {
  extractHumanAcceptanceItems,
  extractLoopCommandRuns,
  parseResultDoc,
  RESULT_DOC_SECTIONS,
  resultDocBrief,
  validateResultDoc,
} from "../src/result-doc.ts";
import { loadRoles } from "../src/roles.ts";

const ISSUE_BODY = `每张工单做完，在 QA 通过之后产出一份结果文档。

## 验收标准

1. 文档含五节。验证：\`bun test ./cloud/loop/test/result-doc.test.ts\`
2. 角色加载正常。验证：\`bun test ./cloud/loop/test/roles.test.ts\`

## 合并后由人验收(不进 Loop)

- 真实跑一张工单，看结果文档是不是大白话，你能不能照着「怎么试」亲手试。
- 故意让文档和改动对不上，看评审会不会拦。

## 依赖

CYC-657。`;

const CRITERION_1: Criterion = {
  id: 1,
  text: "文档含五节。验证：`bun test ./cloud/loop/test/result-doc.test.ts`",
  verify: [["bun", "test", "./cloud/loop/test/result-doc.test.ts"]],
  status: "passed",
  evidence: "$ bun test ./cloud/loop/test/result-doc.test.ts\nexit 0\n10 pass\n0 fail",
  checkedAt: "2026-12-11T00:00:00.000Z",
};

const CRITERION_2: Criterion = {
  id: 2,
  text: "角色加载正常。验证：`bun test ./cloud/loop/test/roles.test.ts`",
  verify: [["bun", "test", "./cloud/loop/test/roles.test.ts"]],
  status: "passed",
  evidence: "$ bun test ./cloud/loop/test/roles.test.ts\nexit 0\n11 pass\n0 fail",
  checkedAt: "2026-12-11T00:00:00.000Z",
};

const PASSED_CRITERIA: Criterion[] = [CRITERION_1, CRITERION_2];

const VALID_DOC = `## 做了什么

给 Loop 新增了只读的 result-doc 角色和结果文档五节校验规则，用来在 QA 通过后产出给人看的结果文档。

## 证据

- \`bun test ./cloud/loop/test/result-doc.test.ts\`：通过（exit 0，10 pass）
- \`bun test ./cloud/loop/test/roles.test.ts\`：通过（exit 0，11 pass）

## 你怎么试

1. 运行 \`bun test ./cloud/loop/test/result-doc.test.ts\`。
2. 确认五节校验、证据核对与人工验收条目校验全部通过。

## 没把握的地方

目前只做了纯函数和角色配置，还没接到流水线里跑真实工单。

## 要你验收的条目

- 真实跑一张工单，看结果文档是不是大白话，你能不能照着「怎么试」亲手试。
- 故意让文档和改动对不上，看评审会不会拦。
- [建议] 确认「证据」里的命令输出摘要是否足够清楚。`;

describe("extractHumanAcceptanceItems", () => {
  test("extracts bullet and numbered items under 合并后由人验收 with optional parenthetical suffix", () => {
    expect(extractHumanAcceptanceItems(ISSUE_BODY)).toEqual([
      "真实跑一张工单，看结果文档是不是大白话，你能不能照着「怎么试」亲手试。",
      "故意让文档和改动对不上，看评审会不会拦。",
    ]);
  });

  test("returns empty array when section is missing or only inside a code fence", () => {
    expect(extractHumanAcceptanceItems("## 背景\n\n- 一些说明")).toEqual([]);
    expect(
      extractHumanAcceptanceItems("```markdown\n## 合并后由人验收\n\n- 假条目\n```\n"),
    ).toEqual([]);
  });

  test("handles CRLF, checkboxes, and fullwidth punctuation in heading", () => {
    const body = "## 合并后由人验收（人工核对）\r\n\r\n1. [ ] 第一条\r\n2. [x] 第二条\r\n";
    expect(extractHumanAcceptanceItems(body)).toEqual(["第一条", "第二条"]);
  });
});

describe("extractLoopCommandRuns", () => {
  test("parses commands and outcomes from passed and failed criteria and ignores pending criteria", () => {
    const criteria: Criterion[] = [
      ...PASSED_CRITERIA,
      {
        id: 3,
        text: "未运行项",
        verify: [["bun", "test", "./cloud/loop/test/never-ran.test.ts"]],
        status: "pending",
        evidence: null,
        checkedAt: null,
      },
      {
        id: 4,
        text: "失败项",
        verify: [["bun", "run", "check"]],
        status: "failed",
        evidence: "$ bun run check\nexit 1\nlint failed",
        checkedAt: "2026-12-11T00:00:01.000Z",
      },
    ];
    const runs = extractLoopCommandRuns(criteria);
    expect(runs).toEqual([
      {
        command: "bun test ./cloud/loop/test/result-doc.test.ts",
        outcome: "exit 0",
        passed: true,
        output: "10 pass\n0 fail",
      },
      {
        command: "bun test ./cloud/loop/test/roles.test.ts",
        outcome: "exit 0",
        passed: true,
        output: "11 pass\n0 fail",
      },
      {
        command: "bun run check",
        outcome: "exit 1",
        passed: false,
        output: "lint failed",
      },
    ]);
  });

  test("supports multi-command criterion evidence and optional extra checks", () => {
    const criteria: Criterion[] = [
      {
        id: 1,
        text: "双命令",
        verify: [
          ["bun", "test", "./a.test.ts"],
          ["bun", "test", "./b.test.ts"],
        ],
        status: "failed",
        evidence: "$ bun test ./a.test.ts\nexit 0\n1 pass\n\n$ bun test ./b.test.ts\ntimed out\n",
        checkedAt: "2026-12-11T00:00:00.000Z",
      },
    ];
    const runs = extractLoopCommandRuns(criteria, [
      { command: "bun run check", passed: true, output: "all good" },
    ]);
    expect(runs).toEqual([
      { command: "bun test ./a.test.ts", outcome: "exit 0", passed: true, output: "1 pass" },
      { command: "bun test ./b.test.ts", outcome: "timed out", passed: false, output: "" },
      { command: "bun run check", outcome: "exit 0", passed: true, output: "all good" },
    ]);
  });
});

describe("resultDocBrief", () => {
  test("carries role instructions, issue body, criteria table, Loop-run results, and human acceptance items", () => {
    const roles = loadRoles();
    const prompt = resultDocBrief({
      instructions: roles.result_doc.instructions,
      issue: {
        key: "CYC-658",
        title: "支持 QA 之后产出结果文档",
        description: ISSUE_BODY,
      },
      criteria: PASSED_CRITERIA,
      checks: [{ command: "bun run check", passed: true, output: "0 errors" }],
    });
    expect(prompt).toContain(roles.result_doc.instructions);
    expect(prompt).toContain("CYC-658");
    expect(prompt).toContain(ISSUE_BODY);
    expect(prompt).toContain("bun test ./cloud/loop/test/result-doc.test.ts");
    expect(prompt).toContain("exit 0");
    expect(prompt).toContain("10 pass");
    expect(prompt).toContain("bun run check");
    expect(prompt).toContain("真实跑一张工单，看结果文档是不是大白话");
    for (const section of RESULT_DOC_SECTIONS) expect(prompt).toContain(`## ${section}`);
    expect(prompt).toContain("result-doc");
  });
});

describe("parseResultDoc", () => {
  test("extracts the last result-doc fenced block and preserves inner code fences", () => {
    const reply = [
      "先草拟一份：",
      "```result-doc",
      "## 做了什么",
      "草稿",
      "```",
      "",
      "最终版本：",
      "````result-doc",
      VALID_DOC,
      "",
      "```bash",
      "bun test ./cloud/loop/test/result-doc.test.ts",
      "```",
      "````",
    ].join("\n");
    const parsed = parseResultDoc(reply);
    expect(parsed).toContain("## 做了什么");
    expect(parsed).not.toContain("草稿");
    expect(parsed).toContain("```bash\nbun test ./cloud/loop/test/result-doc.test.ts\n```");
  });

  test("falls back to markdown fenced block when no result-doc fence is present", () => {
    const reply = `结果如下：\n\n\`\`\`markdown\n${VALID_DOC}\n\`\`\``;
    expect(parseResultDoc(reply)).toBe(VALID_DOC);
  });

  test("returns undefined for missing, unclosed, empty, or non-doc code blocks", () => {
    expect(parseResultDoc("没有任何代码块")).toBeUndefined();
    expect(parseResultDoc("```result-doc\n   \n```")).toBeUndefined();
    expect(parseResultDoc("```result-doc\n## 做了什么\n未闭合")).toBeUndefined();
    expect(parseResultDoc('```json\n{"ok": true}\n```')).toBeUndefined();
  });
});

describe("validateResultDoc", () => {
  test("accepts a valid five-section document with Loop-verified evidence and human acceptance items", () => {
    const res = validateResultDoc(VALID_DOC, {
      issueDescription: ISSUE_BODY,
      criteria: PASSED_CRITERIA,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(Object.keys(res.sections)).toEqual([...RESULT_DOC_SECTIONS]);
    }
  });

  test("allows an optional H1 document title before the five H2 sections", () => {
    const res = validateResultDoc(`# CYC-658 结果文档\n\n${VALID_DOC}`, {
      issueDescription: ISSUE_BODY,
      criteria: PASSED_CRITERIA,
    });
    expect(res.ok).toBe(true);
  });

  test("rejects missing, extra, out-of-order, or empty sections", () => {
    const missing = VALID_DOC.replace(/\n## 没把握的地方[\s\S]*?(?=\n## 要你验收的条目)/, "");
    expect(
      validateResultDoc(missing, { issueDescription: ISSUE_BODY, criteria: PASSED_CRITERIA }).ok,
    ).toBe(false);

    const extra = `${VALID_DOC}\n\n## 额外补充\n\n多了一节。`;
    expect(
      validateResultDoc(extra, { issueDescription: ISSUE_BODY, criteria: PASSED_CRITERIA }).ok,
    ).toBe(false);

    const reordered = VALID_DOC.replace(/## 做了什么[\s\S]*?(?=## 证据)/, "").concat(
      "\n\n## 做了什么\n\n放到最后了。",
    );
    expect(
      validateResultDoc(reordered, { issueDescription: ISSUE_BODY, criteria: PASSED_CRITERIA }).ok,
    ).toBe(false);

    const emptySection = VALID_DOC.replace(
      "目前只做了纯函数和角色配置，还没接到流水线里跑真实工单。",
      "   ",
    );
    expect(
      validateResultDoc(emptySection, { issueDescription: ISSUE_BODY, criteria: PASSED_CRITERIA })
        .ok,
    ).toBe(false);
  });

  test("rejects fabricated commands, pending commands, agent self-report, and mismatched outcomes in 证据", () => {
    const fabricatedCmd = VALID_DOC.replace(
      "`bun test ./cloud/loop/test/roles.test.ts`：通过（exit 0，11 pass）",
      "`bun test ./cloud/loop/test/fake.test.ts`：通过（exit 0）",
    );
    const r1 = validateResultDoc(fabricatedCmd, {
      issueDescription: ISSUE_BODY,
      criteria: PASSED_CRITERIA,
    });
    expect(r1.ok).toBe(false);

    const selfReport = VALID_DOC.replace(
      "- `bun test ./cloud/loop/test/roles.test.ts`：通过（exit 0，11 pass）",
      "- 我自己手动跑了所有测试，全部通过",
    );
    const r2 = validateResultDoc(selfReport, {
      issueDescription: ISSUE_BODY,
      criteria: PASSED_CRITERIA,
    });
    expect(r2.ok).toBe(false);

    const proseSelfReport = VALID_DOC.replace(
      "## 证据\n",
      "## 证据\n\n另外我手动验证了边界情况都没问题。\n",
    );
    const r3 = validateResultDoc(proseSelfReport, {
      issueDescription: ISSUE_BODY,
      criteria: PASSED_CRITERIA,
    });
    expect(r3.ok).toBe(false);

    const failedCriteria: Criterion[] = [
      {
        ...CRITERION_1,
        status: "failed",
        evidence: "$ bun test ./cloud/loop/test/result-doc.test.ts\nexit 1\n1 fail",
      },
      CRITERION_2,
    ];
    const liedPass = validateResultDoc(VALID_DOC, {
      issueDescription: ISSUE_BODY,
      criteria: failedCriteria,
    });
    expect(liedPass.ok).toBe(false);

    const wrongExitCode = VALID_DOC.replace("exit 0，10 pass", "exit 2，10 pass");
    const r5 = validateResultDoc(wrongExitCode, {
      issueDescription: ISSUE_BODY,
      criteria: PASSED_CRITERIA,
    });
    expect(r5.ok).toBe(false);

    const pendingCriteria: Criterion[] = [
      { ...CRITERION_1, status: "pending", evidence: null },
      CRITERION_2,
    ];
    const r6 = validateResultDoc(VALID_DOC, {
      issueDescription: ISSUE_BODY,
      criteria: pendingCriteria,
    });
    expect(r6.ok).toBe(false);
  });

  test("requires all 合并后由人验收 items verbatim and marks any extra agent item as 建议", () => {
    const missingItem = VALID_DOC.replace("- 故意让文档和改动对不上，看评审会不会拦。\n", "");
    expect(
      validateResultDoc(missingItem, { issueDescription: ISSUE_BODY, criteria: PASSED_CRITERIA })
        .ok,
    ).toBe(false);

    const paraphrasedItem = VALID_DOC.replace(
      "故意让文档和改动对不上，看评审会不会拦。",
      "故意写错文档看评审拦不拦。",
    );
    expect(
      validateResultDoc(paraphrasedItem, {
        issueDescription: ISSUE_BODY,
        criteria: PASSED_CRITERIA,
      }).ok,
    ).toBe(false);

    const unmarkedExtra = `${VALID_DOC}\n- 再顺手检查一下日志格式。`;
    expect(
      validateResultDoc(unmarkedExtra, { issueDescription: ISSUE_BODY, criteria: PASSED_CRITERIA })
        .ok,
    ).toBe(false);

    const markedVariants = `${VALID_DOC}\n- 【建议】检查错误提示文案。\n- 建议：确认空列表场景。\n- 确认重试逻辑（建议）`;
    expect(
      validateResultDoc(markedVariants, {
        issueDescription: ISSUE_BODY,
        criteria: PASSED_CRITERIA,
      }).ok,
    ).toBe(true);
  });

  test("handles work items without 合并后由人验收 section", () => {
    const noHumanIssue =
      "## 验收标准\n\n1. 测试通过。验证：`bun test ./cloud/loop/test/result-doc.test.ts`";
    const docWithSuggestions = VALID_DOC.replace(
      /## 要你验收的条目[\s\S]*$/,
      "## 要你验收的条目\n\n- [建议] 跑一遍看看文案是否通顺。",
    );
    expect(
      validateResultDoc(docWithSuggestions, {
        issueDescription: noHumanIssue,
        criteria: PASSED_CRITERIA,
      }).ok,
    ).toBe(true);

    const docWithUnmarked = VALID_DOC.replace(
      /## 要你验收的条目[\s\S]*$/,
      "## 要你验收的条目\n\n- 跑一遍看看文案是否通顺。",
    );
    expect(
      validateResultDoc(docWithUnmarked, {
        issueDescription: noHumanIssue,
        criteria: PASSED_CRITERIA,
      }).ok,
    ).toBe(false);
  });

  test("result_doc role is enforced as read-only by policy", () => {
    const decision = decide(
      { toolCall: { kind: "edit", rawInput: { path: "cloud/loop/src/result-doc.ts" } } },
      { role: "result_doc", worktree: "/tmp/wt" },
    );
    expect(decision.decision).toBe("deny");
  });
});
