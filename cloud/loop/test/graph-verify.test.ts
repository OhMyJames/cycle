// CYC-551: a Dev node's self-test includes the whole-item acceptance, and a failure is fixed in the node's own session.
import { expect, test } from "bun:test";
import { CriteriaBook } from "../src/criteria.ts";
import { head } from "../src/engine/flow.ts";
import { type Exec, SessionLost } from "../src/types.ts";
import { type DepsInput as Deps, Pipeline } from "./exec-workspace.ts";
import { fourDocs, fullFlowIssue, setupFullFlow } from "./full-flow-helpers.ts";
import { CHECKED, done, makeExec, PASS, REVIEW_MERGE } from "./helpers.ts";

const FAIL = `${CHECKED}<verdict>{"pass":false,"findings":[{"severity":"major","where":"a.ts","problem":"p","fix":"f"}]}</verdict>`;
const REVIEW_REJECT = `${CHECKED}<review>{"decision":"reject","summary":"missing edge-case handling","reasons":["empty input is not handled"],"findings":[{"severity":"major","where":"packages/client/src/a.ts","problem":"throws on empty input","fix":"return early"}]}</review>`;

const twoNodePlan = `# Plan

## 执行图

\`\`\`json
{
  "nodes": [
    { "id": "n1", "title": "新增表结构", "goal": "在 schema.ts 新增表", "dependsOn": [], "verify": ["bun test ./cloud/loop/test/db.test.ts"] },
    { "id": "n2", "title": "接入引擎", "goal": "在 devFlow 里驱动节点循环", "dependsOn": ["n1"], "verify": ["bun test ./cloud/loop/test/pipeline.test.ts"] }
  ]
}
\`\`\`
`;

type S = Awaited<ReturnType<typeof setupFullFlow>>;

/** `bun run check` is the whole-item gate here (the nodes verify with `bun test`). `failing(n)` judges its n-th run. */
const build = (
  s: S,
  opts: {
    maxFixRounds?: number;
    failing: (n: number) => boolean;
    onCheck?: (n: number) => Promise<void>;
  },
) => {
  const base = makeExec(s.world);
  const counter = { checks: 0 };
  const exec: Exec = async (argv, o) => {
    if (argv.join(" ") === "bun run check") {
      counter.checks++;
      await opts.onCheck?.(counter.checks);
      if (opts.failing(counter.checks)) return { code: 1, output: "gate boom", timedOut: false };
    }
    return base(argv, o);
  };
  const pipeline = new Pipeline({
    config: { ...s.cfg, maxFixRounds: opts.maxFixRounds ?? 3, maxVerifyRetries: 0 },
    tracker: s.tracker,
    sessions: s.sessions,
    exec,
    store: s.store,
    clock: { now: () => new Date("2026-11-25T00:00:00Z") },
    log: () => {},
    env: { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" },
    sleep: async () => {},
    stopped: () => false,
  } as Deps);
  return { pipeline, counter };
};

const devTitles = (s: S) => s.sessions.titles.filter((c) => c.role === "dev").map((c) => c.title);
const devPrompts = (s: S) => s.sessions.prompts.filter((p) => p.role === "dev");
const wholeVerifies = async (s: S) =>
  (await s.store.events()).filter((e) => e.kind === "verify").length;

const setupTwoNodes = async (script: Parameters<typeof setupFullFlow>[2]) => {
  const s = await setupFullFlow([fullFlowIssue()], fourDocs(), script);
  s.tracker.docContent[103] = twoNodePlan;
  return s;
};

test("the last node failing the whole-item verify is fixed in its own session: no fix-* node, no round", async () => {
  const s = await setupTwoNodes({
    dev: [done(), done(), done("<progress>done: fixed the gate\nnext: qa</progress>")],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  const { pipeline } = build(s, { failing: (n) => n === 1 });
  expect((await pipeline.step()).status).toBe("delivered");

  expect(devTitles(s)).toEqual(["[CYC-1 · n1] Dev", "[CYC-1 · n2] Dev"]);
  const prompts = devPrompts(s);
  expect(prompts).toHaveLength(3);
  expect(prompts[2]?.sessionId).toBe(prompts[1]?.sessionId);
  expect(prompts[2]?.prompt).toContain("gate boom");
  const graph = await s.store.loadGraph("CYC-1");
  expect(graph?.nodes.some((n) => n.id.startsWith("fix-"))).toBe(false);
  expect(graph?.nodes.find((n) => n.id === "n2")).toMatchObject({ status: "passed", rounds: 1 });
  expect((await s.store.load("CYC-1"))?.round).toBe(0);
  const failed = (await s.store.events()).filter((e) => e.kind === "graph_node_failed");
  expect(failed).toHaveLength(1);
  expect(failed[0]).toMatchObject({ nodeId: "n2", scope: "whole", blocked: false });
});

test("a fix round clears the stale lastError as soon as the node re-enters verify", async () => {
  const s = await setupTwoNodes({
    dev: [done(), done(), done("<progress>done: fixed the gate\nnext: qa</progress>")],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  const seen: {
    n: number;
    lastError: string | null | undefined;
    summary: string | null | undefined;
  }[] = [];
  const { pipeline } = build(s, {
    failing: (n) => n === 1,
    onCheck: async (n) => {
      const node = (await s.store.loadGraph("CYC-1"))?.nodes.find((x) => x.id === "n2");
      seen.push({ n, lastError: node?.lastError, summary: node?.summary });
    },
  });
  expect((await pipeline.step()).status).toBe("delivered");
  expect(seen[0]?.lastError).toBeNull();
  const rerun = seen[1];
  expect(rerun?.lastError).toBeNull();
  expect(rerun?.summary).toContain("fixed the gate");
});

test("the last node passing both checks runs the whole-item verify once, then goes to QA", async () => {
  const s = await setupTwoNodes({
    dev: [done(), done()],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  const { pipeline } = build(s, { failing: () => false });
  expect((await pipeline.step()).status).toBe("delivered");
  expect(await wholeVerifies(s)).toBe(1);
  const events = (await s.store.events()).map((e) => e.kind);
  expect(events.filter((k) => k === "graph_completed")).toHaveLength(1);
  expect(events).not.toContain("graph_node_failed");
  const graph = await s.store.loadGraph("CYC-1");
  expect(graph?.nodes.map((n) => [n.id, n.status, n.commitSha])).toEqual([
    ["n1", "passed", "abc"],
    ["n2", "passed", "abc"],
    ["qa-1", "passed", "abc"],
  ]);
});

test("a first node is not whole-verified: only the last one is", async () => {
  const s = await setupTwoNodes({
    dev: [done(), done(), done()],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  // The gate fails on its first run, which must be after n1 passed: n1 never ran it.
  const { pipeline } = build(s, { failing: (n) => n === 1 });
  await pipeline.step();
  const graph = await s.store.loadGraph("CYC-1");
  expect(graph?.nodes.find((n) => n.id === "n1")?.rounds).toBe(0);
});

test("whole-item failures count against maxFixRounds, block the node, and a put-back resets and resumes in the same session", async () => {
  const s = await setupTwoNodes({
    dev: [done(), done(), done(), done()],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  let gateBroken = true;
  const { pipeline } = build(s, { maxFixRounds: 2, failing: () => gateBroken });
  expect((await pipeline.step()).status).toBe("blocked");
  let graph = await s.store.loadGraph("CYC-1");
  expect(graph?.nodes.find((n) => n.id === "n2")).toMatchObject({ status: "blocked", rounds: 2 });
  expect(graph?.nodes.some((n) => n.id.startsWith("fix-"))).toBe(false);
  expect(devTitles(s)).toEqual(["[CYC-1 · n1] Dev", "[CYC-1 · n2] Dev"]);
  const sessionId = graph?.nodes.find((n) => n.id === "n2")?.sessionId;

  gateBroken = false;
  (s.tracker.issues[0] as { columnId: number }).columnId = 22;
  expect((await pipeline.step()).status).toBe("delivered");
  graph = await s.store.loadGraph("CYC-1");
  expect(graph?.nodes.find((n) => n.id === "n2")).toMatchObject({
    status: "passed",
    rounds: 0,
    sessionId,
  });
  expect(devTitles(s)).toEqual(["[CYC-1 · n1] Dev", "[CYC-1 · n2] Dev"]);
});

/** A run whose Dev nodes n1 and n2 passed and which enters `verify` with no node open (resumed from qa/ci). */
const seedDirectVerify = async (s: S) => {
  const nowIso = "2026-11-25T00:00:00Z";
  await s.store.saveCriteria(
    "CYC-1",
    CriteriaBook.fromSpecs([{ text: "check", verify: [["bun", "run", "check"]] }]),
  );
  const dev = (id: string, position: number, dependsOn: string[]) => ({
    id,
    position,
    origin: "planned" as const,
    title: id,
    goal: id,
    dependsOn,
    filesHint: [],
    verify: ["bun test ./cloud/loop/test/db.test.ts"],
    status: "passed" as const,
    sessionId: `old-${id}`,
    commitSha: "abc",
    rounds: 0,
    lastError: null,
    summary: null,
    startedAt: nowIso,
    finishedAt: nowIso,
    role: "dev" as const,
    verdict: null,
    report: null,
    inputs: [],
    artifacts: [],
    verdictRef: null,
  });
  await s.store.saveGraph({
    runKey: "CYC-1",
    source: "plan_doc",
    revision: 1,
    currentNodeId: "n2",
    createdAt: nowIso,
    updatedAt: nowIso,
    nodes: [dev("n1", 0, []), dev("n2", 1, ["n1"])],
  });
  await s.store.save({
    key: "CYC-1",
    kind: "dev",
    issueId: 1,
    issueNumber: 1,
    title: "Test",
    phase: "verify",
    round: 0,
    worktree: "/wt/auto/cyc-1",
    localBranch: "worktree-auto/cyc-1",
    remoteBranch: "auto/cyc-1",
    devSessionId: "old-n2",
    qaSessionId: null,
    replacedSessions: [],
    blockedReason: null,
    resumeFrom: null,
    findings: null,
    cleanedAt: null,
    cleanupNote: null,
    startedAt: nowIso,
    updatedAt: nowIso,
    dev: {
      ciRound: 0,
      ciFailedSha: null,
      ciWait: null,
      nodeModulesReleased: false,
      conflictRound: 0,
      conflict: null,
      resolvedFiles: [],
      reviewSessionId: null,
      prUrl: null,
      fullFlowDocs: fourDocs().map((d) => ({ id: d.id, title: d.title, version: d.version })),
      activeNodeId: null,
    },
  });
};

test("a direct verify failure reopens the last Dev node in its old session", async () => {
  const s = await setupTwoNodes({ dev: [done()], qa: [done(PASS)], review: [done(REVIEW_MERGE)] });
  await seedDirectVerify(s);
  const { pipeline } = build(s, { failing: (n) => n === 1 });
  expect((await pipeline.step()).status).toBe("delivered");
  expect(devTitles(s)).toEqual([]);
  expect(devPrompts(s).map((p) => p.sessionId)).toEqual(["old-n2"]);
  expect(devPrompts(s)[0]?.prompt).toContain("gate boom");
  const graph = await s.store.loadGraph("CYC-1");
  expect(graph?.nodes.some((n) => n.id.startsWith("fix-"))).toBe(false);
  expect(graph?.nodes.find((n) => n.id === "n2")).toMatchObject({ status: "passed", rounds: 1 });
  expect((await s.store.load("CYC-1"))?.round).toBe(0);
});

test("a lost session on the reopened node is taken over inside the same node", async () => {
  const s = await setupTwoNodes({
    dev: [new SessionLost("gone"), done()],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  await seedDirectVerify(s);
  const { pipeline } = build(s, { failing: (n) => n === 1 });
  expect((await pipeline.step()).status).toBe("delivered");
  expect(devTitles(s)).toEqual(["[CYC-1 · n2] Dev"]);
  const graph = await s.store.loadGraph("CYC-1");
  expect(graph?.nodes.some((n) => n.id.startsWith("fix-"))).toBe(false);
  const n2 = graph?.nodes.find((n) => n.id === "n2");
  expect(n2?.sessionId).not.toBe("old-n2");
  expect(devPrompts(s).at(-1)?.prompt).toContain("gate boom");
});

test("QA rejection still appends fix-1 in a new session; fix-1 failing the whole-item verify stays in its own session", async () => {
  const s = await setupTwoNodes({
    dev: [done(), done(), done(), done()],
    qa: [done(FAIL), done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  // Whole verify #1 runs the gate twice (layer, criterion); #2 (after fix-1) fails on its layer: the 3rd gate run.
  const { pipeline } = build(s, { failing: (n) => n === 3 });
  expect((await pipeline.step()).status).toBe("delivered");
  expect(devTitles(s)).toEqual(["[CYC-1 · n1] Dev", "[CYC-1 · n2] Dev", "[CYC-1 · fix-1] Dev"]);
  const graph = await s.store.loadGraph("CYC-1");
  expect(graph?.nodes.filter((n) => n.id.startsWith("fix-")).map((n) => n.id)).toEqual(["fix-1"]);
  expect(graph?.nodes.find((n) => n.id === "fix-1")).toMatchObject({ status: "passed", rounds: 1 });
  const prompts = devPrompts(s);
  expect(prompts).toHaveLength(4);
  expect(prompts[3]?.sessionId).toBe(prompts[2]?.sessionId);
});

test("a PR review rejection still appends a fix-1 node and a new Dev session", async () => {
  const s = await setupTwoNodes({
    dev: [done(), done(), done()],
    qa: [done(PASS), done(PASS)],
    review: [done(REVIEW_REJECT), done(REVIEW_MERGE)],
  });
  const { pipeline } = build(s, { failing: () => false });
  const turn = s.sessions.turn.bind(s.sessions);
  s.world.headSha = "sha-1";
  s.sessions.turn = async (id, prompt, ctx) => {
    const out = await turn(id, prompt, ctx);
    if (ctx.role === "dev" && s.sessions.prompts.filter((p) => p.role === "dev").length === 3)
      s.world.headSha = "sha-2";
    return out;
  };

  expect((await pipeline.step()).status).toBe("delivered");
  expect(devTitles(s)).toEqual(["[CYC-1 · n1] Dev", "[CYC-1 · n2] Dev", "[CYC-1 · fix-1] Dev"]);
  const graph = await s.store.loadGraph("CYC-1");
  expect(graph?.nodes.find((n) => n.id === "fix-1")).toMatchObject({
    origin: "fix",
    status: "passed",
  });
});

test("QA findings over 1500 chars keep leading blocker/major items with an omission hint in the Blocked comment", async () => {
  const longMinor = "minor detail ".repeat(30);
  const longQaFail = `${CHECKED}<verdict>${JSON.stringify({
    pass: false,
    findings: [
      {
        severity: "blocker",
        where: "packages/core/auth.ts",
        problem: "critical auth bypass bug",
        fix: "validate issuer before minting token",
      },
      {
        severity: "major",
        where: "packages/core/session.ts",
        problem: "session leak on timeout",
        fix: "close handle in finally block",
      },
      ...Array.from({ length: 6 }, (_, i) => ({
        severity: "minor",
        where: `packages/ui/style-${i + 1}.ts`,
        problem: `${longMinor}#${i + 1}`,
        fix: "adjust spacing",
      })),
      {
        severity: "minor",
        where: "packages/ui/tail-only.ts",
        problem: "TAIL_MINOR_ONLY_SENTINEL",
        fix: "rename local variable",
      },
    ],
  })}</verdict>`;

  const s = await setupTwoNodes({
    dev: [done(), done(), done()],
    qa: [done(longQaFail), done(longQaFail)],
    review: [done(REVIEW_MERGE)],
  });
  const { pipeline } = build(s, { maxFixRounds: 1, failing: () => false });
  const result = await pipeline.step();
  expect(result.status).toBe("blocked");

  const comment = s.tracker.comments.find((c) => c.includes("修复了 1 轮仍未通过"));
  expect(comment).toBeDefined();
  expect(comment).toContain("[blocker] packages/core/auth.ts: critical auth bypass bug");
  expect(comment).toContain("[major] packages/core/session.ts: session leak on timeout");
  expect(comment).not.toContain("TAIL_MINOR_ONLY_SENTINEL");
  expect(comment).toMatch(/….*省略/);
});

test("PR review reject_limit over 1500 chars keeps leading blocker/major items with an omission hint", async () => {
  const longMinor = "minor nitpick ".repeat(30);
  const longReviewReject = `${CHECKED}<review>${JSON.stringify({
    decision: "reject",
    summary: "critical security and correctness issues",
    reasons: ["token verification is skipped"],
    findings: [
      {
        severity: "blocker",
        where: "packages/client/src/auth.ts",
        problem: "skips signature check",
        fix: "verify signature on every response",
      },
      {
        severity: "major",
        where: "packages/client/src/retry.ts",
        problem: "infinite retry loop on 400",
        fix: "stop retrying on 4xx",
      },
      ...Array.from({ length: 6 }, (_, i) => ({
        severity: "minor",
        where: `packages/client/src/style-${i + 1}.ts`,
        problem: `${longMinor}#${i + 1}`,
        fix: "simplify expression",
      })),
      {
        severity: "minor",
        where: "packages/client/src/tail.ts",
        problem: "TAIL_REVIEW_MINOR_SENTINEL",
        fix: "tidy comment",
      },
    ],
  })}</review>`;

  const s = await setupTwoNodes({
    dev: [done(), done(), done()],
    qa: [done(PASS), done(PASS)],
    review: [done(longReviewReject), done(longReviewReject)],
  });
  const { pipeline } = build(s, { maxFixRounds: 1, failing: () => false });
  const turn = s.sessions.turn.bind(s.sessions);
  s.world.headSha = "sha-1";
  s.sessions.turn = async (id, prompt, ctx) => {
    const out = await turn(id, prompt, ctx);
    if (ctx.role === "dev" && s.sessions.prompts.filter((p) => p.role === "dev").length === 3)
      s.world.headSha = "sha-2";
    return out;
  };

  expect((await pipeline.step()).status).toBe("delivered");

  const comment = s.tracker.comments.find((c) => c.includes("已达修复轮数上限（1 轮）"));
  expect(comment).toBeDefined();
  expect(comment).toContain("[blocker] packages/client/src/auth.ts: skips signature check");
  expect(comment).toContain("[major] packages/client/src/retry.ts: infinite retry loop on 400");
  expect(comment).not.toContain("TAIL_REVIEW_MINOR_SENTINEL");
  expect(comment).toMatch(/….*省略/);

  const notice = (await s.store.notices()).find((n) => n.text.includes("已达修复轮数上限（1 轮）"));
  expect(notice).toBeDefined();
  expect(notice?.text).toContain("[blocker] packages/client/src/auth.ts: skips signature check");
  expect(notice?.text).not.toContain("TAIL_REVIEW_MINOR_SENTINEL");
  expect(notice?.text).toMatch(/….*省略/);
});

test("head keeps short text trimmed and truncates long text from the start with an omission hint", () => {
  expect(head("  short text  ", 20)).toBe("short text");
  expect(head("a".repeat(20), 20)).toBe("a".repeat(20));
  const cut = head(`${"A".repeat(15)} ${"B".repeat(20)}`, 16);
  expect(cut.startsWith("A".repeat(15))).toBe(true);
  expect(cut).not.toContain("B");
  expect(cut).toEndWith("\n…（后略，共省略 20 字符）");
});

test("head does not split a UTF-16 surrogate pair (emoji) across the truncation boundary", () => {
  // "aaaaaaaaa" (9) + "🔥" (2 UTF-16 code units, indices 9..10) + "bbbbbbbbbb" (10)
  const text = `${"a".repeat(9)}🔥${"b".repeat(10)}`;
  const cut = head(text, 10);
  expect(cut.startsWith(`${"a".repeat(9)}\n`)).toBe(true);
  expect(/[\uD800-\uDFFF]/.test(cut)).toBe(false);
  expect(cut).toEndWith("\n…（后略，共省略 11 字符）");
});

test("CYC-598: graph node hitting warnFixRounds (3/5) warns once and continues in its own session", async () => {
  const s = await setupTwoNodes({
    dev: [done(), done(), done(), done(), done()],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  // Fail whole-item verify 3 times on n2 (rounds 1, 2, 3 -> warns at round 3), then pass on 4th check.
  const { pipeline } = build(s, { maxFixRounds: 5, failing: (n) => n <= 3 });
  expect((await pipeline.step()).status).toBe("delivered");

  const warnEvents = (await s.store.events()).filter((e) => e.kind === "round_warned");
  expect(warnEvents).toHaveLength(1);
  expect(warnEvents[0]).toMatchObject({
    run: "CYC-1",
    round: 3,
    maxFixRounds: 5,
    nodeId: "n2",
    stage: "verify",
  });
  const warnComments = s.tracker.comments.filter((c) => c.includes("节点 `n2`"));
  expect(warnComments).toHaveLength(1);
  expect(warnComments[0]).toContain("已连续失败 3 次");
  expect(warnComments[0]).toContain("第 5 次失败将停止自动修复");
});

test("CYC-598: graph node whole-item check failure over 1500 chars keeps leading criteria in Blocked comment", async () => {
  const s = await setupTwoNodes({
    dev: [done(), done(), done()],
    qa: [],
    review: [],
  });
  const detail = "verbose criterion failure detail ".repeat(14);
  s.tracker.docContent[101] = `# Spec

## 验收标准

1. CRITERION_1_BLOCKER_SENTINEL 必须通过。验证：\`bun test ./cloud/loop/test/c1.test.ts\`
2. 次要标准二。验证：\`bun test ./cloud/loop/test/c2.test.ts\`
3. 次要标准三。验证：\`bun test ./cloud/loop/test/c3.test.ts\`
4. 次要标准四。验证：\`bun test ./cloud/loop/test/c4.test.ts\`
5. 次要标准五。验证：\`bun test ./cloud/loop/test/c5.test.ts\`
6. CRITERION_TAIL_SENTINEL 尾部标准。验证：\`bun test ./cloud/loop/test/c6.test.ts\`
`;
  const base = makeExec(s.world);
  const exec: Exec = async (argv, o) => {
    const cmd = argv.join(" ");
    if (cmd.includes("/cloud/loop/test/c1.test.ts")) {
      return { code: 1, output: `FAIL c1: LEADING_AUTH_FAILURE ${detail}`, timedOut: false };
    }
    if (/\/cloud\/loop\/test\/c[2-5]\.test\.ts/.test(cmd)) {
      return { code: 1, output: `FAIL mid: ${detail}`, timedOut: false };
    }
    if (cmd.includes("/cloud/loop/test/c6.test.ts")) {
      return { code: 1, output: `FAIL c6: TAIL_CRITERION_OUTPUT ${detail}`, timedOut: false };
    }
    return base(argv, o);
  };
  const pipeline = new Pipeline({
    config: { ...s.cfg, maxFixRounds: 2, warnFixRounds: 1, maxVerifyRetries: 0 },
    tracker: s.tracker,
    sessions: s.sessions,
    exec,
    store: s.store,
    clock: { now: () => new Date("2026-11-25T00:00:00Z") },
    log: () => {},
    env: { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" },
    sleep: async () => {},
    stopped: () => false,
  } as Deps);

  const result = await pipeline.step();
  expect(result.status).toBe("blocked");

  const blockedComment = s.tracker.comments.find((c) => c.includes("整单验收失败 2 次达到上限"));
  expect(blockedComment).toBeDefined();
  expect(blockedComment).toContain("CRITERION_1_BLOCKER_SENTINEL");
  expect(blockedComment).toContain("LEADING_AUTH_FAILURE");
  expect(blockedComment).not.toContain("CRITERION_TAIL_SENTINEL");
  expect(blockedComment).toMatch(/….*省略/);
});

test("CYC-598: reopened node warning Notice points to reopened node session, and graph fix node warning has no stale session", async () => {
  // 1) reopenLastDevNode: run.devSessionId is stale ("stale-session"), target node n2 has "old-n2".
  const s1 = await setupTwoNodes({
    dev: [done()],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  await seedDirectVerify(s1);
  const seeded = await s1.store.load("CYC-1");
  if (seeded !== undefined) await s1.store.save({ ...seeded, devSessionId: "stale-session" });
  const pipeline1 = new Pipeline({
    config: { ...s1.cfg, maxFixRounds: 5, warnFixRounds: 1, maxVerifyRetries: 0 },
    tracker: s1.tracker,
    sessions: s1.sessions,
    exec: async (argv, o) => {
      if (argv.join(" ") === "bun run check" && s1.sessions.prompts.length === 0) {
        return { code: 1, output: "gate boom", timedOut: false };
      }
      return makeExec(s1.world)(argv, o);
    },
    store: s1.store,
    clock: { now: () => new Date("2026-11-25T00:00:00Z") },
    log: () => {},
    env: { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" },
    sleep: async () => {},
    stopped: () => false,
  } as Deps);
  expect((await pipeline1.step()).status).toBe("delivered");
  const reopenNotice = s1.store.notices().find((n) => n.dedupe.startsWith("round_warn:"));
  expect(reopenNotice).toBeDefined();
  expect(reopenNotice?.sessionId).toBe("old-n2");
  expect(reopenNotice?.sessionKind).toBe("dev");

  // 2) QA rejection appending fix-1: fix-1 session does not exist yet, so warning Notice has no session.
  const s2 = await setupTwoNodes({
    dev: [done(), done(), done()],
    qa: [done(FAIL), done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  const pipeline2 = new Pipeline({
    config: { ...s2.cfg, maxFixRounds: 5, warnFixRounds: 1, maxVerifyRetries: 0 },
    tracker: s2.tracker,
    sessions: s2.sessions,
    exec: makeExec(s2.world),
    store: s2.store,
    clock: { now: () => new Date("2026-11-25T00:00:00Z") },
    log: () => {},
    env: { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" },
    sleep: async () => {},
    stopped: () => false,
  } as Deps);
  expect((await pipeline2.step()).status).toBe("delivered");
  const fixNotice = s2.store.notices().find((n) => n.dedupe.startsWith("round_warn:"));
  expect(fixNotice).toBeDefined();
  expect(fixNotice?.sessionId).toBeNull();
  expect(fixNotice?.sessionKind).toBeNull();
});

test("CYC-598: single command output over 1500 chars keeps trailing error in node-local and whole-item Blocked and warning comments", async () => {
  // ~2150 chars of passing output (< 3000 so summarizeFailure returns it unchanged) with the failure at the end.
  const passingNoise = Array.from(
    { length: 70 },
    (_, i) => `✓ test case #${i + 1} passed in 1ms`,
  ).join("\n");
  const nodeOutput = `${passingNoise}\nAssertionError: NODE_TAIL_ASSERTION_SENTINEL expected 1 to be 2`;
  const wholeOutput = `${passingNoise}\nAssertionError: WHOLE_TAIL_ASSERTION_SENTINEL expected ok`;
  expect(nodeOutput.length).toBeGreaterThan(1800);
  expect(nodeOutput.length).toBeLessThan(3000);

  // 1) Node-local verify (scope: "node") on n1: fails once (warns at round 1), fails twice (blocks at 2).
  const s1 = await setupTwoNodes({
    dev: [done(), done()],
    qa: [],
    review: [],
  });
  const base1 = makeExec(s1.world);
  const pipeline1 = new Pipeline({
    config: { ...s1.cfg, maxFixRounds: 2, warnFixRounds: 1, maxVerifyRetries: 0 },
    tracker: s1.tracker,
    sessions: s1.sessions,
    exec: async (argv, o) => {
      if (argv.join(" ").includes("db.test.ts")) {
        return { code: 1, output: nodeOutput, timedOut: false };
      }
      return base1(argv, o);
    },
    store: s1.store,
    clock: { now: () => new Date("2026-11-25T00:00:00Z") },
    log: () => {},
    env: { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" },
    sleep: async () => {},
    stopped: () => false,
  } as Deps);
  expect((await pipeline1.step()).status).toBe("blocked");

  const nodeWarnComment = s1.tracker.comments.find(
    (c) => c.includes("节点 `n1`") && c.includes("提醒"),
  );
  expect(nodeWarnComment).toBeDefined();
  expect(nodeWarnComment).toContain("NODE_TAIL_ASSERTION_SENTINEL");
  const nodeBlockedComment = s1.tracker.comments.find((c) =>
    c.includes("局部验证失败 2 次达到上限"),
  );
  expect(nodeBlockedComment).toBeDefined();
  expect(nodeBlockedComment).toContain("NODE_TAIL_ASSERTION_SENTINEL");

  // 2) Whole-item single-command verify (bun run check) on n2 (scope: "whole"): fails once (warns), fails twice (blocks).
  const s2 = await setupTwoNodes({
    dev: [done(), done(), done()],
    qa: [],
    review: [],
  });
  const base2 = makeExec(s2.world);
  const pipeline2 = new Pipeline({
    config: { ...s2.cfg, maxFixRounds: 2, warnFixRounds: 1, maxVerifyRetries: 0 },
    tracker: s2.tracker,
    sessions: s2.sessions,
    exec: async (argv, o) => {
      if (argv.join(" ") === "bun run check") {
        return { code: 1, output: wholeOutput, timedOut: false };
      }
      return base2(argv, o);
    },
    store: s2.store,
    clock: { now: () => new Date("2026-11-25T00:00:00Z") },
    log: () => {},
    env: { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" },
    sleep: async () => {},
    stopped: () => false,
  } as Deps);
  expect((await pipeline2.step()).status).toBe("blocked");

  const wholeWarnComment = s2.tracker.comments.find(
    (c) => c.includes("节点 `n2`") && c.includes("提醒"),
  );
  expect(wholeWarnComment).toBeDefined();
  expect(wholeWarnComment).toContain("WHOLE_TAIL_ASSERTION_SENTINEL");
  const wholeBlockedComment = s2.tracker.comments.find((c) =>
    c.includes("整单验收失败 2 次达到上限"),
  );
  expect(wholeBlockedComment).toBeDefined();
  expect(wholeBlockedComment).toContain("WHOLE_TAIL_ASSERTION_SENTINEL");
});
