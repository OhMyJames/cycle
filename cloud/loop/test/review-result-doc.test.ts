import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Criterion } from "../src/criteria.ts";
import { SqliteStore } from "../src/db/store.ts";
import type { FlowHost } from "../src/engine/flow.ts";
import { type ReviewInput, reviewTask } from "../src/flows/review/index.ts";
import type { CiStatus } from "../src/ports/forge.ts";
import { parseReviewVerdict, reviewBrief, reviewContextBrief } from "../src/prompts/index.ts";
import { loadRoles } from "../src/roles.ts";
import { RunRecordSchema } from "../src/store.ts";
import { config, done, FakeSessions, issue, REVIEW_MERGE } from "./helpers.ts";
import { runReviewCase } from "./review-case.ts";

const REVIEWER = loadRoles().review.instructions;

const SAMPLE_RESULT_DOC = `## 做了什么

给评审流程补上了结果文档核对。

## 证据

- \`bun test ./cloud/loop/test/review-result-doc.test.ts\`：通过（exit 0）

## 你怎么试

1. 运行 \`bun test ./cloud/loop/test/review-result-doc.test.ts\`。

## 没把握的地方

暂未在真实仓库的 PR 上跑过端到端评审。

## 要你验收的条目

- 故意让文档和改动对不上，看评审会不会拦。`;

const SAMPLE_CRITERIA: Criterion[] = [
  {
    id: 1,
    text: "评审提示包含结果文档。验证：`bun test ./cloud/loop/test/review-result-doc.test.ts`",
    verify: [["bun", "test", "./cloud/loop/test/review-result-doc.test.ts"]],
    status: "passed",
    evidence: "$ bun test ./cloud/loop/test/review-result-doc.test.ts\nexit 0\n5 pass\n0 fail",
    checkedAt: "2026-12-11T00:00:00.000Z",
  },
];

const setup = async (opts: { ci?: CiStatus["state"]; review?: ReturnType<typeof done>[] } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "al-review-result-doc-"));
  const store = SqliteStore.open(dir, () => new Date("2026-12-11T00:00:00Z"));
  const sessions = new FakeSessions({
    dev: [],
    qa: [],
    ...(opts.review ? { review: opts.review } : {}),
  });
  const comments: string[] = [];
  const state: CiStatus["state"] = opts.ci ?? "passed";
  const d = {
    config: { ...config({ stateDir: dir }), maxReviewRetries: 1 },
    sessions,
    store,
    forge: {
      ciStatus: async () => ({
        ok: true as const,
        status: { state, headSha: "aaa", checks: [], failed: [], pending: [] },
      }),
      comment: async (_at: unknown, _pr: string, path: string) => {
        comments.push(await readFile(path, "utf8"));
        return { ok: true as const };
      },
    },
    workspace: {
      diff: async () =>
        "diff --git a/cloud/loop/src/prompts/index.ts b/cloud/loop/src/prompts/index.ts",
      snapshot: async () => "snap",
      head: async () => ({ ok: true as const, sha: "aaa" }),
      fetchMain: async () => ({ code: 0, output: "", timedOut: false }),
      fetchPrBranch: async () => ({ code: 0, output: "", timedOut: false }),
    },
  };
  const h = {
    d,
    net: async (_k: string, _c: string, fn: () => Promise<unknown>) => fn(),
    turn: async (_k: string, id: string, prompt: string, ctx: { role: "review" }) =>
      sessions.turn(id, prompt, ctx),
    snapshot: async () => "snap",
  } as unknown as FlowHost;
  const ticketInput = (over: Partial<ReviewInput> = {}): ReviewInput => ({
    repo: "o/r",
    pr: 7,
    headSha: "aaa",
    prRef: "7",
    key: "CYC-658",
    origin: "dev:CYC-658",
    worktree: dir,
    context: {
      kind: "ticket",
      issue: issue({
        key: "CYC-658",
        number: 658,
        title: "结果文档评审",
        description: "核对结果文档",
      }),
      criteria: SAMPLE_CRITERIA,
      resolvedFiles: [],
    },
    ...over,
  });
  return { dir, h, store, sessions, comments, ticketInput };
};

test("reviewContextBrief and reviewBrief include the result document in a delimited block and state the mismatch rule", () => {
  const prompt = reviewContextBrief(
    REVIEWER,
    {
      kind: "ticket",
      issue: issue({ key: "CYC-658", number: 658, description: "核对结果文档" }),
      criteria: SAMPLE_CRITERIA,
      resolvedFiles: [],
      resultDoc: SAMPLE_RESULT_DOC,
    },
    "https://github.com/o/r/pull/7",
    "diff --git a/a.ts b/a.ts",
    ["check"],
  );

  expect(prompt).toContain("Result document");
  expect(prompt).toContain("```markdown\n## 做了什么");
  expect(prompt).toContain(SAMPLE_RESULT_DOC);
  expect(prompt).toContain("disagrees with what was changed");
  expect(prompt).toContain("states something false");
  expect(prompt).toContain("omits an uncertainty");
  expect(prompt).toContain('do NOT choose "merge"');

  const direct = reviewBrief(
    REVIEWER,
    issue({ key: "CYC-658", number: 658, description: "核对结果文档" }),
    "https://github.com/o/r/pull/7",
    SAMPLE_CRITERIA,
    "diff --git a/a.ts b/a.ts",
    ["check"],
    undefined,
    [],
    [],
    false,
    undefined,
    undefined,
    SAMPLE_RESULT_DOC,
  );
  expect(direct).toBe(prompt);
});

test("reviewer role profile documents the result document verification rule", () => {
  expect(REVIEWER).toContain("result document");
  expect(REVIEWER).toContain("merge");
  expect(REVIEWER).toContain("reject");
  expect(REVIEWER).toContain("escalate");
});

test("reviewTask uses context.resultDoc and does not fall back to a potentially stale stored run resultDoc", async () => {
  const t = await setup({ review: [done(REVIEW_MERGE)] });
  try {
    t.store.save(
      RunRecordSchema.parse({
        kind: "dev",
        key: "CYC-658",
        issueId: 658,
        issueNumber: 658,
        title: "结果文档评审",
        phase: "delivering",
        round: 1,
        remoteBranch: "auto/cyc-658",
        startedAt: "2026-12-11T00:00:00.000Z",
        updatedAt: "2026-12-11T00:00:00.000Z",
        dev: {
          prUrl: "https://github.com/o/r/pull/7",
          resultDoc: {
            title: "结果文档：CYC-658 结果文档评审",
            content: SAMPLE_RESULT_DOC,
            docId: 42,
            docLinked: true,
          },
        },
      }),
    );

    const res = await reviewTask(t.h, t.ticketInput());
    expect(res.kind).toBe("concluded");
    expect(res.kind === "concluded" && res.conclusion.decision).toBe("merge");
    expect(t.sessions.prompts).toHaveLength(1);
    const prompt = t.sessions.prompts[0]?.prompt ?? "";
    expect(prompt).not.toContain("Result document (full text):");
    expect(prompt).not.toContain(SAMPLE_RESULT_DOC);
  } finally {
    await rm(t.dir, { recursive: true, force: true });
  }
});

test("reviewTask is not blocked when a run has no stored result document", async () => {
  const t = await setup({ review: [done(REVIEW_MERGE)] });
  try {
    const res = await reviewTask(t.h, t.ticketInput());
    expect(res.kind).toBe("concluded");
    expect(res.kind === "concluded" && res.conclusion.decision).toBe("merge");
    const prompt = t.sessions.prompts[0]?.prompt ?? "";
    expect(prompt).not.toContain("Result document (full text):");
  } finally {
    await rm(t.dir, { recursive: true, force: true });
  }
});

test("a merge decision carrying a blocker or major document-mismatch finding is not accepted as merge", async () => {
  const majorMismatchReply = `What I checked:\n- cloud/loop/src/prompts/index.ts\n- Result document\n<review>{"decision":"merge","summary":"code looks fine but result doc disagrees with diff","reasons":["result document claims a feature that is not in the diff"],"findings":[{"severity":"major","where":"result document","problem":"Claims retry logic was removed, but diff kept retry logic","fix":"Update the result document to match the actual diff"}]}</review>`;
  const blockerMismatchReply = `What I checked:\n- cloud/loop/src/prompts/index.ts\n- Result document\n<review>{"decision":"merge","summary":"result document fabricates evidence","reasons":["evidence does not match loop criteria"],"findings":[{"severity":"blocker","where":"result document","problem":"States integration tests passed, which were not run","fix":"Fix the evidence section to only cite loop-run commands"}]}</review>`;

  expect(parseReviewVerdict(majorMismatchReply)?.decision).toBe("reject");
  expect(parseReviewVerdict(blockerMismatchReply)?.decision).toBe("reject");

  const t1 = await setup({ review: [done(majorMismatchReply)] });
  try {
    const res = await reviewTask(
      t1.h,
      t1.ticketInput({
        context: {
          kind: "ticket",
          issue: issue({ key: "CYC-658", number: 658, description: "核对结果文档" }),
          criteria: SAMPLE_CRITERIA,
          resolvedFiles: [],
          resultDoc: SAMPLE_RESULT_DOC,
        },
      }),
    );
    expect(res.kind).toBe("concluded");
    if (res.kind === "concluded") {
      expect(res.conclusion.decision).toBe("reject");
      expect(res.conclusion.verdict?.decision).toBe("reject");
      expect(res.conclusion.verdict?.findings[0]?.severity).toBe("major");
    }
  } finally {
    await rm(t1.dir, { recursive: true, force: true });
  }

  const t2 = await setup({ review: [done(blockerMismatchReply)] });
  try {
    const res = await reviewTask(
      t2.h,
      t2.ticketInput({
        context: {
          kind: "ticket",
          issue: issue({ key: "CYC-658", number: 658, description: "核对结果文档" }),
          criteria: SAMPLE_CRITERIA,
          resolvedFiles: [],
          resultDoc: SAMPLE_RESULT_DOC,
        },
      }),
    );
    expect(res.kind).toBe("concluded");
    if (res.kind === "concluded") {
      expect(res.conclusion.decision).toBe("reject");
      expect(res.conclusion.verdict?.decision).toBe("reject");
      expect(res.conclusion.verdict?.findings[0]?.severity).toBe("blocker");
    }
  } finally {
    await rm(t2.dir, { recursive: true, force: true });
  }
});

let flowDir: string;
beforeEach(async () => {
  flowDir = await mkdtemp(join(tmpdir(), "al-review-result-doc-flow-"));
});
afterEach(async () => {
  await rm(flowDir, { recursive: true, force: true });
});

test("dev flow passes the generated result document into the independent review prompt", async () => {
  const { result, sessions } = await runReviewCase(flowDir, "cloud/loop/src/a.ts\n");
  expect(result).toMatchObject({ status: "delivered", autoMerge: true });
  const reviewTurn = sessions.prompts.find((turn) => turn.role === "review");
  expect(reviewTurn).toBeDefined();
  expect(reviewTurn?.prompt).toContain("Result document");
  expect(reviewTurn?.prompt).toContain("## 做了什么");
  expect(reviewTurn?.prompt).toContain("disagrees with what was changed");
});
