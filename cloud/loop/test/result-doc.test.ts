import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Criterion } from "../src/criteria.ts";
import { SqliteStore } from "../src/db/store.ts";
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
import { devOf } from "../src/store.ts";
import type { Issue } from "../src/types.ts";
import { Pipeline } from "./exec-workspace.ts";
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
  readyDescription,
  type Script,
  type World,
} from "./helpers.ts";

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

  test("does not create phantom runs from output lines starting with '$ '", () => {
    const criteria: Criterion[] = [
      {
        id: 1,
        text: "输出含命令行示例",
        verify: [["bun", "test", "./a.test.ts"]],
        status: "failed",
        evidence:
          "$ bun test ./a.test.ts\nexit 0\nprinted fixture:\n$ echo hello\nhello\n0 pass, 0 skip: no test passed",
        checkedAt: "2026-12-11T00:00:00.000Z",
      },
    ];
    const runs = extractLoopCommandRuns(criteria);
    expect(runs).toEqual([
      {
        command: "bun test ./a.test.ts",
        outcome: "exit 0",
        passed: false,
        output: "printed fixture:\n$ echo hello\nhello\n0 pass, 0 skip: no test passed",
      },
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

  test("handles negated pass/fail phrasing in 证据 without false rejection", () => {
    const passedWithNoFail = VALID_DOC.replace(
      "`bun test ./cloud/loop/test/result-doc.test.ts`：通过（exit 0，10 pass）",
      "`bun test ./cloud/loop/test/result-doc.test.ts`：通过，无失败（exit 0，10 passed, 0 failed）",
    );
    expect(
      validateResultDoc(passedWithNoFail, {
        issueDescription: ISSUE_BODY,
        criteria: PASSED_CRITERIA,
      }).ok,
    ).toBe(true);

    const failedCriteria: Criterion[] = [
      {
        ...CRITERION_1,
        status: "failed",
        evidence: "$ bun test ./cloud/loop/test/result-doc.test.ts\nexit 1\n1 fail",
      },
      CRITERION_2,
    ];
    const statedNotPassed = VALID_DOC.replace(
      "`bun test ./cloud/loop/test/result-doc.test.ts`：通过（exit 0，10 pass）",
      "`bun test ./cloud/loop/test/result-doc.test.ts`：未通过（exit 1）",
    );
    expect(
      validateResultDoc(statedNotPassed, {
        issueDescription: ISSUE_BODY,
        criteria: failedCriteria,
      }).ok,
    ).toBe(true);
  });

  test("accepts human acceptance items with nested sub-bullets", () => {
    const nestedIssue = `${ISSUE_BODY.replace(
      "- 真实跑一张工单，看结果文档是不是大白话，你能不能照着「怎么试」亲手试。",
      "- 真实跑一张工单，检查结果文档：\n  - 内容是大白话\n  - 照着「怎么试」能亲手试通",
    )}`;
    const nestedDoc = VALID_DOC.replace(
      "- 真实跑一张工单，看结果文档是不是大白话，你能不能照着「怎么试」亲手试。",
      "- 真实跑一张工单，检查结果文档：\n  - 内容是大白话\n  - 照着「怎么试」能亲手试通",
    );
    expect(
      validateResultDoc(nestedDoc, {
        issueDescription: nestedIssue,
        criteria: PASSED_CRITERIA,
      }).ok,
    ).toBe(true);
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

const QA_FAIL = `${CHECKED}<verdict>{"pass":false,"findings":[{"severity":"major","where":"a.ts","problem":"broken","fix":"fix it"}]}</verdict>`;

const READY_WITH_HUMAN = `${readyDescription}
## 合并后由人验收(不进 Loop)

- 真实跑一张工单，确认结果文档是大白话。
- 检查文档已挂到工单上。
`;

const FLOW_RESULT_DOC = `## 做了什么

给 dev 流程补上了 QA 通过后的结果文档阶段，会自动产出五节结果文档并挂到工单上。

## 证据

- \`bun test cloud/loop/test/a.test.ts\`：通过（exit 0）
- \`bun run check\`：通过（exit 0）

## 你怎么试

1. 把一张带验收标准的工单移到 Todo 并打上 auto 标签。
2. 等 QA 通过后，打开工单查看挂上去的结果文档。

## 没把握的地方

真实 itsaplan 文档接口的异常码只在单测里用桩模拟过。

## 要你验收的条目

- 真实跑一张工单，确认结果文档是大白话。
- 检查文档已挂到工单上。
- [建议] 确认文档标题在工单关联列表里足够好辨认。`;

const FLOW_RESULT_DOC_REPLY = `\`\`\`result-doc\n${FLOW_RESULT_DOC}\n\`\`\``;

describe("dev flow result_doc phase", () => {
  let dir: string;
  const openStores: SqliteStore[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "result-doc-flow-"));
  });

  afterEach(async () => {
    while (openStores.length > 0) openStores.pop()?.close();
    await rm(dir, { recursive: true, force: true });
  });

  const setupFlow = (issues: Issue[], script: Script, over = {}) => {
    const cfg = config({ stateDir: dir, ...over });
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
    const clock = { now: () => new Date("2026-12-11T00:00:00Z") };
    const store = SqliteStore.open(cfg.stateDir, () => clock.now());
    store.db.run("PRAGMA synchronous = OFF");
    openStores.push(store);
    const pipeline = new Pipeline({
      config: cfg,
      tracker,
      sessions,
      exec: makeExec(world),
      store,
      clock,
      log: () => {},
      env: { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" },
      sleep: async () => {},
    });
    return { pipeline, tracker, sessions, world, store };
  };

  test("QA pass produces, validates, links the result document, persists it, and attaches a graph artifact", async () => {
    const s = setupFlow(
      [issue({ description: READY_WITH_HUMAN, title: "支持结果文档" })],
      {
        dev: [done(), done()],
        qa: [done(PASS)],
        result_doc: [done(FLOW_RESULT_DOC_REPLY)],
        review: [done(REVIEW_MERGE)],
      },
      { docsBase: "https://plan.example/docs" },
    );

    const res = await s.pipeline.step();
    expect(res.status).toBe("delivered");

    expect(s.sessions.titles.some((t) => t.role === "result_doc")).toBe(true);
    const docPrompt = s.sessions.prompts.find((p) => p.role === "result_doc")?.prompt ?? "";
    expect(docPrompt).toContain("bun test cloud/loop/test/a.test.ts");
    expect(docPrompt).toContain("真实跑一张工单，确认结果文档是大白话。");

    expect(s.tracker.written).toHaveLength(1);
    const written = s.tracker.written[0];
    if (!written) throw new Error("expected written document");
    expect(written.title).toContain("CYC-1");
    expect(written.content).toBe(FLOW_RESULT_DOC);
    expect(s.tracker.docLinks).toEqual([`CYC-1:${written.id}`]);

    const run = s.store.load("CYC-1");
    if (!run) throw new Error("expected run");
    const dev = devOf(run);
    expect(dev.resultDoc?.content).toBe(FLOW_RESULT_DOC);
    expect(dev.resultDoc?.docId).toBe(written.id);
    expect(dev.resultDoc?.docLinked).toBe(true);
    expect(dev.resultDocSessionId).toBeTruthy();
  });

  test("attaches a document artifact to the passed graph node when docsBase starts with https://", async () => {
    const bodyWithGraph = `${READY_WITH_HUMAN}

## 执行图

\`\`\`json
[
  { "id": "n1", "title": "实现改动", "goal": "完成改动", "dependsOn": [], "verify": ["bun run check"] }
]
\`\`\`
`;
    const s = setupFlow(
      [issue({ description: bodyWithGraph, title: "带执行图的结果文档" })],
      {
        dev: [done(), done()],
        qa: [done(PASS)],
        result_doc: [done(FLOW_RESULT_DOC_REPLY)],
        review: [done(REVIEW_MERGE)],
      },
      { docsBase: "https://plan.example/docs", graphFromIssueBody: true },
    );

    const res = await s.pipeline.step();
    expect(res.status).toBe("delivered");

    const written = s.tracker.written[0];
    const graph = s.store.loadGraph("CYC-1");
    if (!written || !graph) throw new Error("expected written document and graph");
    const docArtifacts = graph.nodes.flatMap((n) =>
      n.artifacts.filter((a) => a.kind === "document"),
    );
    expect(docArtifacts).toEqual([
      { kind: "document", label: written.title, ref: `https://plan.example/docs/${written.id}` },
    ]);
  });

  test("QA fail produces no result document", async () => {
    const s = setupFlow(
      [issue({ description: READY_WITH_HUMAN })],
      {
        dev: [done(), done()],
        qa: [done(QA_FAIL), done(QA_FAIL)],
        result_doc: [done(FLOW_RESULT_DOC_REPLY)],
      },
      { maxFixRounds: 1 },
    );

    const res = await s.pipeline.step();
    expect(res.status).toBe("blocked");
    expect(s.sessions.prompts.filter((p) => p.role === "result_doc")).toHaveLength(0);
    expect(s.tracker.written).toHaveLength(0);
    expect(s.tracker.docLinks).toHaveLength(0);
    const run = s.store.load("CYC-1");
    expect(run && (devOf(run).resultDoc ?? null)).toBeNull();
  });

  test("retries when result document fails validation, and blocks with a Chinese reason if all attempts fail", async () => {
    const badReply = "```result-doc\n## 做了什么\n只写了一节\n```";
    const sRetry = setupFlow(
      [issue({ description: READY_WITH_HUMAN })],
      {
        dev: [done()],
        qa: [done(PASS)],
        result_doc: [done(badReply), done(FLOW_RESULT_DOC_REPLY)],
        review: [done(REVIEW_MERGE)],
      },
      { maxQaRetries: 2 },
    );
    expect((await sRetry.pipeline.step()).status).toBe("delivered");
    const docPrompts = sRetry.sessions.prompts.filter((p) => p.role === "result_doc");
    expect(docPrompts).toHaveLength(2);
    expect(docPrompts[1]?.prompt).toContain("Previous result document did not pass validation");
    expect(sRetry.tracker.written).toHaveLength(1);

    const sBlock = setupFlow(
      [issue({ description: READY_WITH_HUMAN })],
      {
        dev: [done()],
        qa: [done(PASS)],
        result_doc: [done(badReply), done(badReply)],
      },
      { stateDir: join(dir, "block"), maxQaRetries: 1 },
    );
    const blocked = await sBlock.pipeline.step();
    expect(blocked.status).toBe("blocked");
    if (blocked.status === "blocked") {
      expect(blocked.reason).toContain("结果文档");
    }
    expect(sBlock.tracker.written).toHaveLength(0);
    expect(sBlock.tracker.docLinks).toHaveLength(0);
    expect(sBlock.world.calls.some((c) => c.includes("gh pr create"))).toBe(false);
  });

  test("publish failure blocks with a Chinese reason and resume re-verifies and reuses already-created document without duplicating it", async () => {
    const s = setupFlow([issue({ description: READY_WITH_HUMAN, title: "发布失败恢复" })], {
      dev: [done()],
      qa: [done(PASS), done(PASS)],
      result_doc: [done(FLOW_RESULT_DOC_REPLY), done(FLOW_RESULT_DOC_REPLY)],
      review: [done(REVIEW_MERGE)],
    });

    const origLink = s.tracker.linkDocument.bind(s.tracker);
    s.tracker.linkDocument = async () => {
      throw new Error("tracker link_document_issue 500");
    };

    const blocked = await s.pipeline.step();
    expect(blocked.status).toBe("blocked");
    if (blocked.status === "blocked") {
      expect(blocked.reason).toContain("发布结果文档失败");
      expect(blocked.reason).toContain("500");
    }
    expect(s.tracker.written).toHaveLength(1);
    expect(s.tracker.docLinks).toHaveLength(0);
    const saved = s.store.load("CYC-1");
    const written = s.tracker.written[0];
    if (!saved || !written) throw new Error("expected saved run and written doc");
    expect(saved.resumeFrom).toBe("result_doc");
    expect(devOf(saved).resultDoc?.docId).toBe(written.id);
    expect(devOf(saved).resultDoc?.docLinked).toBe(false);
    expect(s.world.calls.some((c) => c.includes("gh pr create"))).toBe(false);

    s.tracker.linkDocument = origLink;
    if (s.tracker.issues[0]) s.tracker.issues[0].columnId = 22;

    const resumed = await s.pipeline.step();
    expect(resumed.status).toBe("delivered");
    expect(s.tracker.written).toHaveLength(1);
    expect(s.tracker.docLinks).toEqual([`CYC-1:${written.id}`]);
    expect(s.sessions.prompts.filter((p) => p.role === "qa")).toHaveLength(2);
    expect(s.sessions.prompts.filter((p) => p.role === "result_doc")).toHaveLength(1);
  });

  test("createDocument failure blocks with a Chinese reason, and resume reuses a matching document already on tracker", async () => {
    const s = setupFlow([issue({ description: READY_WITH_HUMAN, title: "创建失败恢复" })], {
      dev: [done()],
      qa: [done(PASS), done(PASS)],
      result_doc: [done(FLOW_RESULT_DOC_REPLY), done(FLOW_RESULT_DOC_REPLY)],
      review: [done(REVIEW_MERGE)],
    });

    const origCreate = s.tracker.createDocument.bind(s.tracker);
    s.tracker.createDocument = async () => {
      throw new Error("create_document 503");
    };

    const blocked = await s.pipeline.step();
    expect(blocked.status).toBe("blocked");
    if (blocked.status === "blocked") {
      expect(blocked.reason).toContain("发布结果文档失败");
      expect(blocked.reason).toContain("503");
    }
    expect(s.tracker.written).toHaveLength(0);

    const savedRun = s.store.load("CYC-1");
    const savedDoc = savedRun ? devOf(savedRun).resultDoc : null;
    if (!savedDoc) throw new Error("expected persisted resultDoc");
    s.tracker.documents.push({ id: 777, title: savedDoc.title, parentId: null });
    s.tracker.docContent[777] = savedDoc.content;
    s.tracker.createDocument = origCreate;
    if (s.tracker.issues[0]) s.tracker.issues[0].columnId = 22;

    const resumed = await s.pipeline.step();
    expect(resumed.status).toBe("delivered");
    expect(s.tracker.written).toHaveLength(0);
    expect(s.tracker.docLinks).toEqual(["CYC-1:777"]);
    expect(s.store.eventsSync().some((e) => e.kind === "result_doc_reused")).toBe(true);
  });

  test("creates result document at root (parentId null) when no 结果文档 folder exists, without falling back to research/design folders", async () => {
    const s = setupFlow(
      [issue({ description: READY_WITH_HUMAN, title: "无目录回退根目录" })],
      {
        dev: [done(), done()],
        qa: [done(PASS)],
        result_doc: [done(FLOW_RESULT_DOC_REPLY)],
        review: [done(REVIEW_MERGE)],
      },
      {
        research: { typeId: 30, readRoots: [], maxFollowups: 0, backlogColumn: 21, folderId: 10 },
        design: { typeId: 31, readRoots: [], maxFollowups: 0, backlogColumn: 21, folderId: 11 },
      },
    );
    s.tracker.documents = [{ id: 10, title: "调研", parentId: null }];

    const res = await s.pipeline.step();
    expect(res.status).toBe("delivered");
    expect(s.tracker.written).toHaveLength(1);
    expect(s.tracker.written[0]?.parentId).toBeNull();
  });

  test("places result document inside the dedicated 结果文档 folder when it exists", async () => {
    const s = setupFlow([issue({ description: READY_WITH_HUMAN, title: "放入结果文档目录" })], {
      dev: [done()],
      qa: [done(PASS)],
      result_doc: [done(FLOW_RESULT_DOC_REPLY)],
      review: [done(REVIEW_MERGE)],
    });
    s.tracker.documents = [
      { id: 10, title: "调研", parentId: null },
      { id: 88, title: "结果文档", parentId: null },
    ];

    const res = await s.pipeline.step();
    expect(res.status).toBe("delivered");
    expect(s.tracker.written).toHaveLength(1);
    expect(s.tracker.written[0]?.parentId).toBe(88);
  });

  test("records replaced result_doc session IDs when retries create a new session", async () => {
    const s = setupFlow(
      [issue({ description: READY_WITH_HUMAN, title: "结果文档重试记录会话" })],
      {
        dev: [done()],
        qa: [done(PASS)],
        result_doc: [
          { text: "", stopReason: "cancelled", timedOut: true },
          done(FLOW_RESULT_DOC_REPLY),
        ],
        review: [done(REVIEW_MERGE)],
      },
      { maxQaRetries: 2 },
    );

    const res = await s.pipeline.step();
    expect(res.status).toBe("delivered");
    const run = s.store.load("CYC-1");
    if (!run) throw new Error("expected run");
    const dev = devOf(run);
    const docSessions = s.sessions.created.filter((id) => id.startsWith("result_doc-"));
    expect(docSessions).toHaveLength(2);
    const [firstDocSession, secondDocSession] = docSessions;
    if (!firstDocSession || !secondDocSession) throw new Error("expected two result_doc sessions");
    expect(dev.resultDocSessionId).toBe(secondDocSession);
    expect(run.replacedSessions).toContain(firstDocSession);
  });

  test("clears stale resultDoc during reread when ticket body changes on resume after result_doc phase", async () => {
    const s = setupFlow(
      [issue({ description: READY_WITH_HUMAN, title: "正文修改清理旧结果文档" })],
      {
        dev: [done(), done()],
        qa: [done(PASS)],
        result_doc: [done(FLOW_RESULT_DOC_REPLY)],
        review: [done(REVIEW_MERGE)],
      },
      { maxFixRounds: 1 },
    );

    s.world.fail.add("push");
    const blocked = await s.pipeline.step();
    expect(blocked.status).toBe("blocked");
    const saved = s.store.load("CYC-1");
    if (!saved) throw new Error("expected saved run");
    expect(saved.resumeFrom).toBe("delivering");
    expect(devOf(saved).resultDoc).not.toBeNull();

    // Update ticket body and make check fail so verify blocks before qa runs;
    // resultDoc must already have been cleared by reread.
    s.world.fail.delete("push");
    s.world.fail.add("check");
    if (s.tracker.issues[0]) {
      s.tracker.issues[0].description = `${READY_WITH_HUMAN}\n补充背景说明。\n`;
      s.tracker.issues[0].columnId = 22;
    }

    const resumed = await s.pipeline.step();
    expect(resumed.status).toBe("blocked");
    const after = s.store.load("CYC-1");
    if (!after) throw new Error("expected run after resume");
    expect(devOf(after).resultDoc?.stale).toBe(true);
  });

  test("second QA pass with different content after review rejection versions the title and unlinks the previous doc when tracker cannot update", async () => {
    const v2Doc = FLOW_RESULT_DOC.replace(
      "给 dev 流程补上了 QA 通过后的结果文档阶段，会自动产出五节结果文档并挂到工单上。",
      "给 dev 流程补上了 QA 通过后的结果文档阶段，并按评审意见修复了边界问题。",
    );
    const v2Reply = `\`\`\`result-doc\n${v2Doc}\n\`\`\``;
    const rejectReview = `${CHECKED}<review>${JSON.stringify({
      decision: "reject",
      summary: "Need one more fix",
      reasons: ["Edge case missing"],
      findings: [
        {
          severity: "major",
          where: "cloud/loop/src/result-doc.ts",
          problem: "Edge case missing",
          fix: "Handle edge case",
        },
      ],
    })}</review>`;
    const unlinked: string[] = [];
    const s = setupFlow([issue({ description: READY_WITH_HUMAN, title: "二轮评审更新结果文档" })], {
      dev: [done(), done()],
      qa: [done(PASS), done(PASS)],
      result_doc: [done(FLOW_RESULT_DOC_REPLY), done(v2Reply)],
      review: [done(rejectReview), done(REVIEW_MERGE)],
    });
    s.tracker.unlinkDocument = async (i, docId) => {
      unlinked.push(`${i.key}:${docId}`);
      s.tracker.docLinks = s.tracker.docLinks.filter((l) => l !== `${i.key}:${docId}`);
    };
    const origRun = s.sessions.turn.bind(s.sessions);
    let devTurns = 0;
    s.sessions.turn = async (sid, prompt, ctx) => {
      const res = await origRun(sid, prompt, ctx);
      if (ctx.role === "dev") {
        devTurns++;
        s.world.headSha = devTurns === 1 ? "sha-round-1" : "sha-round-2";
      }
      return res;
    };

    const res = await s.pipeline.step();
    expect(res.status).toBe("delivered");
    expect(s.tracker.written).toHaveLength(2);
    const [first, second] = s.tracker.written;
    if (!first || !second) throw new Error("expected two written documents");
    expect(first.title).toBe("CYC-1 结果文档：二轮评审更新结果文档");
    expect(second.title).toBe("CYC-1 结果文档（v2）：二轮评审更新结果文档");
    expect(second.content).toBe(v2Doc);
    expect(unlinked).toEqual([`CYC-1:${first.id}`]);
    expect(s.tracker.docLinks).toEqual([`CYC-1:${second.id}`]);
    const run = s.store.load("CYC-1");
    if (!run) throw new Error("expected run");
    expect(devOf(run).resultDoc?.docId).toBe(second.id);
    expect(devOf(run).resultDoc?.version).toBe(2);
    expect(devOf(run).resultDoc?.content).toBe(v2Doc);
  });

  test("second QA pass with different content updates the first doc in place when tracker supports updateDocument", async () => {
    const v2Doc = FLOW_RESULT_DOC.replace(
      "给 dev 流程补上了 QA 通过后的结果文档阶段，会自动产出五节结果文档并挂到工单上。",
      "给 dev 流程补上了 QA 通过后的结果文档阶段（第二轮更新）。",
    );
    const v2Reply = `\`\`\`result-doc\n${v2Doc}\n\`\`\``;
    const rejectReview = `${CHECKED}<review>${JSON.stringify({
      decision: "reject",
      summary: "Need one more fix",
      reasons: ["Edge case missing"],
      findings: [
        {
          severity: "major",
          where: "cloud/loop/src/result-doc.ts",
          problem: "Edge case missing",
          fix: "Handle edge case",
        },
      ],
    })}</review>`;
    const updates: { docId: number; title: string; content: string }[] = [];
    const s = setupFlow([issue({ description: READY_WITH_HUMAN, title: "原地更新结果文档" })], {
      dev: [done(), done()],
      qa: [done(PASS), done(PASS)],
      result_doc: [done(FLOW_RESULT_DOC_REPLY), done(v2Reply)],
      review: [done(rejectReview), done(REVIEW_MERGE)],
    });
    s.tracker.updateDocument = async (docId, title, content) => {
      updates.push({ docId, title, content });
      const existing = s.tracker.written.find((w) => w.id === docId);
      if (existing) {
        existing.title = title;
        existing.content = content;
      }
      s.tracker.docContent[docId] = content;
    };
    const origRun = s.sessions.turn.bind(s.sessions);
    let devTurns = 0;
    s.sessions.turn = async (sid, prompt, ctx) => {
      const res = await origRun(sid, prompt, ctx);
      if (ctx.role === "dev") {
        devTurns++;
        s.world.headSha = devTurns === 1 ? "sha-round-1" : "sha-round-2";
      }
      return res;
    };

    const res = await s.pipeline.step();
    expect(res.status).toBe("delivered");
    expect(s.tracker.written).toHaveLength(1);
    const only = s.tracker.written[0];
    if (!only) throw new Error("expected single written document");
    expect(updates).toEqual([{ docId: only.id, title: only.title, content: v2Doc }]);
    expect(s.tracker.docLinks).toEqual([`CYC-1:${only.id}`]);
    const run = s.store.load("CYC-1");
    if (!run) throw new Error("expected run");
    expect(devOf(run).resultDoc?.docId).toBe(only.id);
    expect(devOf(run).resultDoc?.version).toBe(2);
    expect(devOf(run).resultDoc?.content).toBe(v2Doc);
  });

  test("recovery from delivering failure on unchanged HEAD reuses published result doc without creating a duplicate", async () => {
    const differentReply = `\`\`\`result-doc\n${FLOW_RESULT_DOC.replace("给 dev 流程补上了 QA 通过后的结果文档阶段，会自动产出五节结果文档并挂到工单上。", "另一份不同措辞的结果文档。")}\n\`\`\``;
    const s = setupFlow(
      [issue({ description: READY_WITH_HUMAN, title: "交付失败恢复不重复建文档" })],
      {
        dev: [done()],
        qa: [done(PASS), done(PASS)],
        result_doc: [done(FLOW_RESULT_DOC_REPLY), done(differentReply)],
        review: [done(REVIEW_MERGE)],
      },
    );

    s.world.fail.add("push");
    const blocked = await s.pipeline.step();
    expect(blocked.status).toBe("blocked");
    expect(s.tracker.written).toHaveLength(1);
    const firstId = s.tracker.written[0]?.id;

    s.world.fail.delete("push");
    if (s.tracker.issues[0]) s.tracker.issues[0].columnId = 22;

    const resumed = await s.pipeline.step();
    expect(resumed.status).toBe("delivered");
    expect(s.tracker.written).toHaveLength(1);
    expect(s.tracker.docLinks).toEqual([`CYC-1:${firstId}`]);
    expect(s.sessions.prompts.filter((p) => p.role === "result_doc")).toHaveLength(1);
  });
});
