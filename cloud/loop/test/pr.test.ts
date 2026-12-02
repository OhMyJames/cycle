import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Criterion } from "../src/criteria.ts";
import { SqliteStore } from "../src/db/store.ts";
import type { CiCheckItem } from "../src/ports/forge.ts";
import { evaluateCiStatus, githubForge, parseActionsUrl } from "../src/ports/github.ts";
import {
  DEFAULT_CI_CHECKS,
  hasClosingKeyword,
  MAX_PR_TITLE_LENGTH,
  readCiOnce as readCiOnceWith,
  renderPr,
  renderPrTitle,
  renderReviewComment,
  validatePr,
} from "../src/pr.ts";
import type { Exec, ExecResult, Stage } from "../src/types.ts";
import { Pipeline } from "./exec-workspace.ts";
import {
  CHECKED,
  config,
  done,
  FakeSessions,
  FakeTracker,
  greenCi,
  issue,
  makeExec,
  PASS,
  REVIEW_MERGE,
  readyDescription,
  type World,
} from "./helpers.ts";

// The readers are `github.ts`'s now; these keep the shape the tests call them with.
type Call = {
  prRef: string;
  exec: Exec;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
};
const at = (i: Call) => ({ cwd: i.cwd, timeoutMs: i.timeoutMs });
const forgeOf = (i: Pick<Call, "exec" | "env">) => githubForge({ exec: i.exec, env: i.env });
const readCiStatus = (
  i: Call & {
    requiredChecks?: readonly string[] | undefined;
    expectedHeadSha?: string | undefined;
  },
) => forgeOf(i).ciStatus(at(i), i.prRef, i.expectedHeadSha, i.requiredChecks);
const readPrState = (i: Call) => forgeOf(i).prState(at(i), i.prRef);
const readPrMergeStatus = (i: Call) => forgeOf(i).prMergeStatus(at(i), i.prRef);
const readAutoMerge = (i: Call) => forgeOf(i).autoMergeOn(at(i), i.prRef);
const enableAutoMerge = (i: Call) => forgeOf(i).autoMerge(at(i), i.prRef, true);
const disableAutoMerge = (i: Call) => forgeOf(i).autoMerge(at(i), i.prRef, false);
const postPrComment = (i: Call & { bodyPath: string }) =>
  forgeOf(i).comment(at(i), i.prRef, i.bodyPath);
const readCiFailureLogs = (
  i: Omit<Call, "prRef"> & { failed: readonly CiCheckItem[]; maxLogChars?: number | undefined },
) => forgeOf(i).failedLogs(at({ ...i, prRef: "" }), i.failed, i.maxLogChars);
const rerunFailedCi = (
  i: Omit<Call, "prRef"> & {
    failed: readonly CiCheckItem[];
    ciRound: number;
    maxCiRetries: number;
  },
) =>
  forgeOf(i).rerunFailed(at({ ...i, prRef: "" }), i.failed, {
    ciRound: i.ciRound,
    maxCiRetries: i.maxCiRetries,
  });
const readCiOnce = (
  i: Omit<Parameters<typeof readCiOnceWith>[0], "forge"> & {
    exec: Exec;
    env: Record<string, string | undefined>;
  },
) => readCiOnceWith({ ...i, forge: forgeOf(i) });

const sampleIssue = issue({
  number: 330,
  key: "CYC-330",
  title: "Loop 只选 Feature/Bug 叶子工单，PR 带 Closes CYC-<num>",
});

const sampleCriteria: Criterion[] = [
  {
    id: 1,
    text: "选单只取 Feature/Bug 叶子",
    verify: [["bun", "test", "cloud/loop/test/select.test.ts"]],
    status: "passed",
    evidence: "5 pass\n0 fail",
    checkedAt: "2026-11-25T00:00:00.000Z",
  },
];

test("PR title contains the issue key and Closes CYC-<num>, capped at 256 chars", () => {
  const title = renderPrTitle(sampleIssue);
  expect(title).toContain("CYC-330");
  expect(title).toContain("Closes CYC-330");
  expect(hasClosingKeyword(title, "CYC-330")).toBe(true);

  const longTitle = renderPrTitle({ key: "CYC-330", title: "a".repeat(300) });
  expect(longTitle.length).toBeLessThanOrEqual(MAX_PR_TITLE_LENGTH);
  expect(longTitle.startsWith("CYC-330 ")).toBe(true);
  expect(longTitle.endsWith(" (Closes CYC-330)")).toBe(true);
  expect(hasClosingKeyword(longTitle, "CYC-330")).toBe(true);

  const emptyTitle = renderPrTitle({ key: "CYC-330", title: "   " });
  for (const prefix of ["", "x"]) {
    const clipped = renderPrTitle({ key: "CYC-330", title: prefix + "🎉".repeat(160) });
    expect(new TextDecoder().decode(new TextEncoder().encode(clipped))).toBe(clipped);
    expect(clipped.length).toBeLessThanOrEqual(MAX_PR_TITLE_LENGTH);
    expect(clipped.endsWith("… (Closes CYC-330)")).toBe(true);
  }
  expect(emptyTitle).toBe("CYC-330 (Closes CYC-330)");
});

test("PR body leads with Closes CYC-<num> and includes criteria, checks, and sessions", () => {
  const body = renderPr({
    issue: sampleIssue,
    criteria: sampleCriteria,
    checks: [{ command: "bun run check", passed: true }],
    rounds: 0,
    summary: "- feat(auto-loop): filter leaf issues",
    sessions: { dev: "dev-1", qa: "qa-2" },
  });
  const firstLine = body.split("\n")[0];
  expect(firstLine).toBe("Closes CYC-330");
  expect(hasClosingKeyword(body, "CYC-330")).toBe(true);
  expect(body).toContain("CYC-330");
  expect(body).toContain("选单只取 Feature/Bug 叶子");
  expect(body).toContain("`bun run check`");
  expect(body).toContain("`dev-1`");
  expect(body).toContain("`qa-2`");
});

test("validatePr accepts rendered PR title and body, and rejects missing or mismatched Closes keyword", () => {
  const title = renderPrTitle(sampleIssue);
  const body = renderPr({
    issue: sampleIssue,
    criteria: sampleCriteria,
    checks: [{ command: "bun run check", passed: true }],
    rounds: 0,
    summary: "- change",
    sessions: { dev: "dev-1", qa: "qa-2" },
  });
  expect(validatePr("CYC-330", title, body)).toEqual({ ok: true });

  expect(validatePr("CYC-330", "CYC-330 title without keyword", body).ok).toBe(false);
  expect(validatePr("CYC-330", `${"x".repeat(250)} (Closes CYC-330)`, body).ok).toBe(false);
  expect(validatePr("CYC-330", title, "## 目的\n\nCYC-330 title").ok).toBe(false);
  // Keyword appearing only later in the body (e.g. inside issue title or criteria) does not satisfy the first-line rule.
  expect(validatePr("CYC-330", title, "## 目的\n\nCloses CYC-330").ok).toBe(false);
  // Prefix collision must not match (CYC-33 must not match CYC-330).
  expect(validatePr("CYC-33", title, body).ok).toBe(false);
  expect(validatePr("CYC-331", title, body).ok).toBe(false);
});

const fullEnv = {
  PATH: "/bin",
  HOME: "/home/u",
  GH_TOKEN: "gh-secret",
  SSH_AUTH_SOCK: "/tmp/ssh.sock",
  AUTO_LOOP_PLAN_KEY: "plan-secret",
  ANTHROPIC_API_KEY: "model-secret",
};

const checkRun = (
  name: string,
  status: string,
  conclusion: string | null,
  extra: Record<string, unknown> = {},
) => ({
  __typename: "CheckRun",
  name,
  status,
  conclusion,
  detailsUrl: `https://github.com/o/r/actions/runs/100/job/${name === "check" ? "1" : name === "browser" ? "2" : "3"}`,
  ...extra,
});

const okExec = (output: string): ExecResult => ({ code: 0, output, timedOut: false });

test("readCiStatus uses gh pr view with deliverEnv and passes when check, browser, and integration are green", async () => {
  const seen: { argv: string[]; env: Record<string, string> }[] = [];
  const exec: Exec = async (argv, opts) => {
    seen.push({ argv, env: opts.env });
    return okExec(
      JSON.stringify({
        headRefOid: "sha-1",
        statusCheckRollup: [
          checkRun("check", "COMPLETED", "SUCCESS"),
          checkRun("browser", "COMPLETED", "SUCCESS"),
          checkRun("integration", "COMPLETED", "SUCCESS"),
        ],
      }),
    );
  };

  const res = await readCiStatus({
    prRef: "https://github.com/o/r/pull/9",
    expectedHeadSha: "sha-1",
    exec,
    cwd: "/wt",
    env: fullEnv,
    timeoutMs: 5000,
  });

  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.status.state).toBe("passed");
    expect(res.status.checks.map((c) => c.name)).toEqual([...DEFAULT_CI_CHECKS]);
    expect(res.status.failed).toEqual([]);
    expect(res.status.pending).toEqual([]);
  }
  expect(seen).toHaveLength(1);
  expect(seen[0]?.argv).toEqual([
    "gh",
    "pr",
    "view",
    "https://github.com/o/r/pull/9",
    "--json",
    "headRefOid,statusCheckRollup",
  ]);
  expect(seen[0]?.env.GH_TOKEN).toBe("gh-secret");
  expect(seen[0]?.env.SSH_AUTH_SOCK).toBe("/tmp/ssh.sock");
  expect(seen[0]?.env.AUTO_LOOP_PLAN_KEY).toBeUndefined();
  expect(seen[0]?.env.ANTHROPIC_API_KEY).toBeUndefined();
});

test("readCiStatus detects red checks, pending/missing checks, stale headRefOid, duplicate re-runs, and errors", async () => {
  const runWith = (result: ExecResult, expectedHeadSha?: string) =>
    readCiStatus({
      prRef: "auto/cyc-331",
      expectedHeadSha,
      exec: async () => result,
      cwd: "/wt",
      env: fullEnv,
      timeoutMs: 5000,
    });

  // One check red -> failed once all three have completed.
  const red = await runWith(
    okExec(
      JSON.stringify({
        headRefOid: "sha-1",
        statusCheckRollup: [
          checkRun("check", "COMPLETED", "SUCCESS"),
          checkRun("browser", "COMPLETED", "FAILURE"),
          checkRun("integration", "COMPLETED", "SKIPPED"),
        ],
      }),
    ),
    "sha-1",
  );
  expect(red.ok && red.status.state).toBe("failed");
  if (red.ok) {
    expect(red.status.failed.map((c) => c.name)).toEqual(["browser", "integration"]);
  }

  // Pending check keeps aggregate pending even if another check already failed.
  const pending = await runWith(
    okExec(
      JSON.stringify({
        headRefOid: "sha-1",
        statusCheckRollup: [
          checkRun("check", "COMPLETED", "SUCCESS"),
          checkRun("browser", "COMPLETED", "FAILURE"),
          checkRun("integration", "IN_PROGRESS", null),
        ],
      }),
    ),
    "sha-1",
  );
  expect(pending.ok && pending.status.state).toBe("pending");

  // Missing required check -> pending.
  const missing = await runWith(
    okExec(
      JSON.stringify({
        headRefOid: "sha-1",
        statusCheckRollup: [checkRun("check", "COMPLETED", "SUCCESS")],
      }),
    ),
    "sha-1",
  );
  expect(missing.ok && missing.status.state).toBe("pending");
  if (missing.ok) {
    expect(missing.status.pending.map((c) => c.name)).toEqual(["browser", "integration"]);
  }

  // Stale headRefOid from previous commit -> pending, not failed.
  const stale = await runWith(
    okExec(
      JSON.stringify({
        headRefOid: "sha-old",
        statusCheckRollup: [
          checkRun("check", "COMPLETED", "FAILURE"),
          checkRun("browser", "COMPLETED", "FAILURE"),
          checkRun("integration", "COMPLETED", "FAILURE"),
        ],
      }),
    ),
    "sha-new",
  );
  expect(stale.ok && stale.status.state).toBe("pending");

  // Duplicate check runs for the same job -> latest startedAt wins.
  const rerun = await runWith(
    okExec(
      JSON.stringify({
        headRefOid: "sha-1",
        statusCheckRollup: [
          checkRun("check", "COMPLETED", "SUCCESS", { startedAt: "2026-11-25T00:01:00Z" }),
          checkRun("browser", "COMPLETED", "FAILURE", { startedAt: "2026-11-25T00:01:00Z" }),
          checkRun("browser", "COMPLETED", "SUCCESS", { startedAt: "2026-11-25T00:05:00Z" }),
          checkRun("integration", "COMPLETED", "SUCCESS", { startedAt: "2026-11-25T00:01:00Z" }),
        ],
      }),
    ),
    "sha-1",
  );
  expect(rerun.ok && rerun.status.state).toBe("passed");

  // Non-zero exit and malformed JSON return ok: false.
  const failedCmd = await runWith({ code: 1, output: "auth required", timedOut: false });
  expect(failedCmd.ok).toBe(false);
  const badJson = await runWith(okExec("not json"));
  expect(badJson.ok).toBe(false);
});

test("evaluateCiStatus counts out-of-list checks on the PR head (failed, pending, passed, skipped, neutral, rerun)", () => {
  const listed = [
    checkRun("check", "COMPLETED", "SUCCESS"),
    checkRun("browser", "COMPLETED", "SUCCESS"),
    checkRun("integration", "COMPLETED", "SUCCESS"),
  ];

  // (a) Out-of-list `build` fails with its Actions link while the 3 listed checks pass -> failed with `build`.
  const buildUrl = "https://github.com/o/r/actions/runs/46465910143/job/999";
  const failedBuild = evaluateCiStatus(
    {
      headRefOid: "sha-1",
      statusCheckRollup: [
        ...listed,
        checkRun("build", "COMPLETED", "FAILURE", { detailsUrl: buildUrl }),
      ],
    },
    DEFAULT_CI_CHECKS,
    "sha-1",
  );
  expect(failedBuild.state).toBe("failed");
  expect(failedBuild.failed).toEqual([
    { name: "build", status: "failed", rawState: "FAILURE", detailsUrl: buildUrl },
  ]);
  expect(failedBuild.checks.map((c) => c.name)).toEqual([...DEFAULT_CI_CHECKS, "build"]);

  // Out-of-list `build` passes -> passed and exposed in `checks`.
  const passedBuild = evaluateCiStatus(
    {
      headRefOid: "sha-1",
      statusCheckRollup: [...listed, checkRun("build", "COMPLETED", "SUCCESS")],
    },
    DEFAULT_CI_CHECKS,
    "sha-1",
  );
  expect(passedBuild.state).toBe("passed");
  expect(passedBuild.checks.map((c) => c.name)).toEqual([...DEFAULT_CI_CHECKS, "build"]);

  // (b) Out-of-list check IN_PROGRESS or QUEUED while the 3 listed checks pass -> pending with that check.
  for (const status of ["IN_PROGRESS", "QUEUED"] as const) {
    const running = evaluateCiStatus(
      {
        headRefOid: "sha-1",
        statusCheckRollup: [...listed, checkRun("build", status, null)],
      },
      DEFAULT_CI_CHECKS,
      "sha-1",
    );
    expect(running.state).toBe("pending");
    expect(running.pending.map((c) => c.name)).toEqual(["build"]);
    expect(running.checks.map((c) => c.name)).toEqual([...DEFAULT_CI_CHECKS, "build"]);
  }

  // (c) Out-of-list SKIPPED or NEUTRAL -> passed and included in counted checks; absent out-of-list -> passed.
  const skippedNeutral = evaluateCiStatus(
    {
      headRefOid: "sha-1",
      statusCheckRollup: [
        ...listed,
        checkRun("deploy", "COMPLETED", "SKIPPED"),
        checkRun("lint-extra", "COMPLETED", "NEUTRAL"),
      ],
    },
    DEFAULT_CI_CHECKS,
    "sha-1",
  );
  expect(skippedNeutral.state).toBe("passed");
  expect(skippedNeutral.failed).toEqual([]);
  expect(skippedNeutral.pending).toEqual([]);
  expect(skippedNeutral.checks.map((c) => c.name)).toEqual([
    ...DEFAULT_CI_CHECKS,
    "deploy",
    "lint-extra",
  ]);
  expect(skippedNeutral.checks.every((c) => c.status === "passed")).toBe(true);

  const pathFiltered = evaluateCiStatus(
    { headRefOid: "sha-1", statusCheckRollup: listed },
    DEFAULT_CI_CHECKS,
    "sha-1",
  );
  expect(pathFiltered.state).toBe("passed");
  expect(pathFiltered.checks.map((c) => c.name)).toEqual([...DEFAULT_CI_CHECKS]);

  // (d) Missing listed check is still pending; rerun of same name keeps the latest result.
  const missingListed = evaluateCiStatus(
    { headRefOid: "sha-1", statusCheckRollup: listed.slice(0, 2) },
    DEFAULT_CI_CHECKS,
    "sha-1",
  );
  expect(missingListed.state).toBe("pending");
  expect(missingListed.pending.map((c) => c.name)).toEqual(["integration"]);

  const rerunOutOfList = evaluateCiStatus(
    {
      headRefOid: "sha-1",
      statusCheckRollup: [
        ...listed,
        checkRun("build", "COMPLETED", "FAILURE", { startedAt: "2026-11-30T00:01:00Z" }),
        checkRun("build", "COMPLETED", "SUCCESS", { startedAt: "2026-11-30T00:05:00Z" }),
      ],
    },
    DEFAULT_CI_CHECKS,
    "sha-1",
  );
  expect(rerunOutOfList.state).toBe("passed");
  expect(rerunOutOfList.checks.map((c) => c.name)).toEqual([...DEFAULT_CI_CHECKS, "build"]);
});

test("githubForge.ciStatus waits while check count is still changing in the post-push settle window", async () => {
  let nowMs = 1_000_000;
  const listed = [
    checkRun("check", "COMPLETED", "SUCCESS"),
    checkRun("browser", "COMPLETED", "SUCCESS"),
    checkRun("integration", "COMPLETED", "SUCCESS"),
  ];
  const responses = [
    // Poll 1: PR head not updated yet on GitHub -> STALE_HEAD pending.
    { headRefOid: "sha-old", statusCheckRollup: listed },
    // Poll 2 (T+5s): new head landed with 3 green checks, but count jumped 0 -> 3 within settle window -> pending.
    { headRefOid: "sha-new", statusCheckRollup: listed },
    // Poll 3 (T+10s): path-triggered `build` workflow finally appeared and failed -> count jumped 3 -> 4 -> pending.
    {
      headRefOid: "sha-new",
      statusCheckRollup: [...listed, checkRun("build", "COMPLETED", "FAILURE")],
    },
    // Poll 4 (T+15s): count stabilized at 4 -> failed with `build`.
    {
      headRefOid: "sha-new",
      statusCheckRollup: [...listed, checkRun("build", "COMPLETED", "FAILURE")],
    },
  ];
  const forge = githubForge({
    exec: async () => okExec(JSON.stringify(responses.shift())),
    env: fullEnv,
    now: () => nowMs,
  });

  const poll = () =>
    forge.ciStatus({ cwd: "/wt", timeoutMs: 5000 }, "https://github.com/o/r/pull/9", "sha-new");

  const r1 = await poll();
  expect(r1.ok && r1.status.state).toBe("pending");

  nowMs += 5_000;
  const r2 = await poll();
  expect(r2.ok && r2.status.state).toBe("pending");

  nowMs += 5_000;
  const r3 = await poll();
  expect(r3.ok && r3.status.state).toBe("pending");

  nowMs += 5_000;
  const r4 = await poll();
  expect(r4.ok && r4.status.state).toBe("failed");
  if (r4.ok) {
    expect(r4.status.failed.map((c) => c.name)).toEqual(["build"]);
  }

  // After the settle window expires, a changing count no longer delays the verdict.
  const lateResponses = [
    { headRefOid: "sha-2", statusCheckRollup: listed.slice(0, 1) },
    { headRefOid: "sha-2", statusCheckRollup: listed },
  ];
  const lateForge = githubForge({
    exec: async () => okExec(JSON.stringify(lateResponses.shift())),
    env: fullEnv,
    now: () => nowMs,
  });
  const l1 = await lateForge.ciStatus(
    { cwd: "/wt", timeoutMs: 5000 },
    "https://github.com/o/r/pull/10",
    "sha-2",
  );
  expect(l1.ok && l1.status.state).toBe("pending");

  nowMs += 60_000;
  const l2 = await lateForge.ciStatus(
    { cwd: "/wt", timeoutMs: 5000 },
    "https://github.com/o/r/pull/10",
    "sha-2",
  );
  expect(l2.ok && l2.status.state).toBe("passed");
});

test("githubForge.ciStatus holds the first read of a head pending inside the settle window when sinceMs is given", async () => {
  let nowMs = 2_000_000;
  const sinceMs = nowMs;
  const listed = [
    checkRun("check", "COMPLETED", "SUCCESS"),
    checkRun("browser", "COMPLETED", "SUCCESS"),
    checkRun("integration", "COMPLETED", "SUCCESS"),
  ];

  // Case 1: first read already has the new head with 3 green checks, then `build` appears and fails on poll 2.
  const raceResponses = [
    { headRefOid: "sha-new", statusCheckRollup: listed },
    {
      headRefOid: "sha-new",
      statusCheckRollup: [...listed, checkRun("build", "COMPLETED", "FAILURE")],
    },
    {
      headRefOid: "sha-new",
      statusCheckRollup: [...listed, checkRun("build", "COMPLETED", "FAILURE")],
    },
  ];
  const raceForge = githubForge({
    exec: async () => okExec(JSON.stringify(raceResponses.shift())),
    env: fullEnv,
    now: () => nowMs,
  });
  const pollRace = () =>
    raceForge.ciStatus(
      { cwd: "/wt", timeoutMs: 5000 },
      "https://github.com/o/r/pull/11",
      "sha-new",
      undefined,
      { sinceMs },
    );

  // Poll 1 (T+0s): must not report passed on the first observation inside the settle window.
  const p1 = await pollRace();
  expect(p1.ok && p1.status.state).toBe("pending");

  // Poll 2 (T+5s): late-starting `build` appeared (count 3 -> 4), still settling -> pending.
  nowMs += 5_000;
  const p2 = await pollRace();
  expect(p2.ok && p2.status.state).toBe("pending");

  // Poll 3 (T+10s): count stabilized at 4 -> failed with `build`.
  nowMs += 5_000;
  const p3 = await pollRace();
  expect(p3.ok && p3.status.state).toBe("failed");
  if (p3.ok) expect(p3.status.failed.map((c) => c.name)).toEqual(["build"]);

  // Case 2: first read has 3 green checks and no extra workflow triggers -> passes on poll 2 once count stabilizes.
  nowMs = 3_000_000;
  const cleanSinceMs = nowMs;
  const cleanForge = githubForge({
    exec: async () =>
      okExec(JSON.stringify({ headRefOid: "sha-clean", statusCheckRollup: listed })),
    env: fullEnv,
    now: () => nowMs,
  });
  const pollClean = () =>
    cleanForge.ciStatus(
      { cwd: "/wt", timeoutMs: 5000 },
      "https://github.com/o/r/pull/12",
      "sha-clean",
      undefined,
      { sinceMs: cleanSinceMs },
    );
  const c1 = await pollClean();
  expect(c1.ok && c1.status.state).toBe("pending");
  nowMs += 5_000;
  const c2 = await pollClean();
  expect(c2.ok && c2.status.state).toBe("passed");

  // Case 3: after a process restart (fresh forge with empty observedChecks), `sinceMs` still governs the window:
  // inside the window it stays pending; once past the window it passes immediately.
  const restartedForge = githubForge({
    exec: async () =>
      okExec(JSON.stringify({ headRefOid: "sha-clean", statusCheckRollup: listed })),
    env: fullEnv,
    now: () => nowMs,
  });
  const rInside = await restartedForge.ciStatus(
    { cwd: "/wt", timeoutMs: 5000 },
    "https://github.com/o/r/pull/12",
    "sha-clean",
    undefined,
    { sinceMs: cleanSinceMs },
  );
  expect(rInside.ok && rInside.status.state).toBe("pending");

  nowMs = cleanSinceMs + 60_000;
  const restartedLateForge = githubForge({
    exec: async () =>
      okExec(JSON.stringify({ headRefOid: "sha-clean", statusCheckRollup: listed })),
    env: fullEnv,
    now: () => nowMs,
  });
  const rPast = await restartedLateForge.ciStatus(
    { cwd: "/wt", timeoutMs: 5000 },
    "https://github.com/o/r/pull/12",
    "sha-clean",
    undefined,
    { sinceMs: cleanSinceMs },
  );
  expect(rPast.ok && rPast.status.state).toBe("passed");
});

test("parseActionsUrl and readCiFailureLogs fetch job logs via gh run view with deliverEnv and fallback to runId", async () => {
  expect(parseActionsUrl("https://github.com/o/r/actions/runs/12345/job/67890")).toEqual({
    runId: "12345",
    jobId: "67890",
  });
  expect(parseActionsUrl("https://github.com/o/r/actions/runs/12345")).toEqual({
    runId: "12345",
  });
  expect(parseActionsUrl("https://example.com/status")).toEqual({});

  const calls: { argv: string[]; env: Record<string, string> }[] = [];
  const exec: Exec = async (argv, opts) => {
    calls.push({ argv, env: opts.env });
    if (argv.includes("111")) return okExec("Error: browser assertion failed\n");
    if (argv.includes("222")) return { code: 1, output: "job log unavailable", timedOut: false };
    if (argv.includes("999")) return okExec("Fallback run log: integration failed\n");
    return okExec("");
  };

  const logs = await readCiFailureLogs({
    failed: [
      {
        name: "browser",
        status: "failed",
        rawState: "FAILURE",
        detailsUrl: "https://github.com/o/r/actions/runs/888/job/111",
      },
      {
        name: "integration",
        status: "failed",
        rawState: "TIMED_OUT",
        detailsUrl: "https://github.com/o/r/actions/runs/999/job/222",
      },
    ],
    exec,
    cwd: "/wt",
    env: fullEnv,
    timeoutMs: 5000,
  });

  expect(logs).toContain("browser");
  expect(logs).toContain("Error: browser assertion failed");
  expect(logs).toContain("integration");
  expect(logs).toContain("Fallback run log: integration failed");
  expect(calls.map((c) => c.argv)).toEqual([
    ["gh", "run", "view", "--job", "111", "--log-failed"],
    ["gh", "run", "view", "--job", "222", "--log-failed"],
    ["gh", "run", "view", "999", "--log-failed"],
  ]);
  for (const call of calls) {
    expect(call.env.GH_TOKEN).toBe("gh-secret");
    expect(call.env.AUTO_LOOP_PLAN_KEY).toBeUndefined();
    expect(call.env.ANTHROPIC_API_KEY).toBeUndefined();
  }

  // Truncates long logs to the tail and handles missing Actions URLs.
  const longLogs = await readCiFailureLogs({
    failed: [
      {
        name: "check",
        status: "failed",
        rawState: "FAILURE",
        detailsUrl: "https://github.com/o/r/actions/runs/500/job/501",
      },
      {
        name: "browser",
        status: "failed",
        rawState: "FAILURE",
        detailsUrl: null,
      },
    ],
    exec: async () => okExec(`${"x".repeat(200)}TAIL_MARKER`),
    cwd: "/wt",
    env: fullEnv,
    timeoutMs: 5000,
    maxLogChars: 40,
  });
  expect(longLogs).toContain("TAIL_MARKER");
  expect(longLogs).toContain("…");
  expect(longLogs).toContain("无法拉取日志");
});

const pendingView = JSON.stringify({
  headRefOid: "sha-1",
  statusCheckRollup: [checkRun("check", "IN_PROGRESS", null)],
});
const readOnce = (view: string, mergeable = "MERGEABLE", extra: object = {}) =>
  readCiOnce({
    prRef: "https://github.com/o/r/pull/9",
    expectedHeadSha: "sha-1",
    exec: async (argv) =>
      okExec(
        argv.includes("state,mergeable") ? JSON.stringify({ state: "OPEN", mergeable }) : view,
      ),
    cwd: "/wt",
    env: fullEnv,
    commandTimeoutMs: 5000,
    ...extra,
  });

test("readCiOnce reads once: pending, passed, and red with logs", async () => {
  expect((await readOnce(pendingView)).outcome).toBe("pending");
  const green = JSON.stringify({
    headRefOid: "sha-1",
    statusCheckRollup: [
      checkRun("check", "COMPLETED", "SUCCESS"),
      checkRun("browser", "COMPLETED", "SUCCESS"),
      checkRun("integration", "COMPLETED", "SUCCESS"),
    ],
  });
  expect((await readOnce(green)).outcome).toBe("passed");
  const red = JSON.stringify({
    headRefOid: "sha-1",
    statusCheckRollup: [
      { ...checkRun("check", "COMPLETED", "FAILURE"), detailsUrl: "u/1" },
      checkRun("browser", "COMPLETED", "SUCCESS"),
      checkRun("integration", "COMPLETED", "SUCCESS"),
    ],
  });
  expect((await readOnce(red)).outcome).toBe("failed");
  // a read that says only that CI is done skips the log fetch
  const quick = await readOnce(red, "MERGEABLE", { withLogs: false });
  expect(quick.outcome === "failed" && quick.logs).toBe("");
});

test("readCiOnce treats a red that is only the rerun's old attempt as pending", async () => {
  const red = JSON.stringify({
    headRefOid: "sha-1",
    statusCheckRollup: [
      { ...checkRun("check", "COMPLETED", "FAILURE"), detailsUrl: "u/1" },
      checkRun("browser", "COMPLETED", "SUCCESS"),
      checkRun("integration", "COMPLETED", "SUCCESS"),
    ],
  });
  const old = await readOnce(red, "MERGEABLE", { staleFailedUrls: new Set(["u/1"]) });
  expect(old.outcome).toBe("pending");
  const other = await readOnce(red, "MERGEABLE", { staleFailedUrls: new Set(["u/2"]) });
  expect(other.outcome).toBe("failed");
});

test("readCiOnce reports a conflicting PR but keeps pending while mergeability is UNKNOWN", async () => {
  expect((await readOnce(pendingView, "CONFLICTING")).outcome).toBe("conflict");
  expect((await readOnce(pendingView, "UNKNOWN")).outcome).toBe("pending");
});

test("readCiOnce returns an error when the status cannot be read", async () => {
  const result = await readCiOnce({
    prRef: "https://github.com/o/r/pull/9",
    exec: async () => ({ code: 1, output: "boom", timedOut: false }),
    cwd: "/wt",
    env: fullEnv,
    commandTimeoutMs: 5000,
  });
  expect(result.outcome).toBe("error");
});

test("postPrComment and enableAutoMerge invoke gh with deliverEnv and handle failures", async () => {
  const calls: { argv: string[]; env: Record<string, string> }[] = [];
  const exec: Exec = async (argv, opts) => {
    calls.push({ argv, env: opts.env });
    return okExec("");
  };

  const commented = await postPrComment({
    prRef: "https://github.com/o/r/pull/9",
    bodyPath: "/state/runs/CYC-332/review-comment.md",
    exec,
    cwd: "/wt",
    env: fullEnv,
    timeoutMs: 5000,
  });
  expect(commented).toEqual({ ok: true });

  const merged = await enableAutoMerge({
    prRef: "https://github.com/o/r/pull/9",
    exec,
    cwd: "/wt",
    env: fullEnv,
    timeoutMs: 5000,
  });
  expect(merged).toEqual({ ok: true });

  expect(calls.map((c) => c.argv)).toEqual([
    [
      "gh",
      "pr",
      "comment",
      "https://github.com/o/r/pull/9",
      "--body-file",
      "/state/runs/CYC-332/review-comment.md",
    ],
    ["gh", "pr", "merge", "https://github.com/o/r/pull/9", "--auto", "--squash"],
  ]);
  for (const call of calls) {
    expect(call.env.GH_TOKEN).toBe("gh-secret");
    expect(call.env.AUTO_LOOP_PLAN_KEY).toBeUndefined();
    expect(call.env.ANTHROPIC_API_KEY).toBeUndefined();
  }

  const failedMerge = await enableAutoMerge({
    prRef: "https://github.com/o/r/pull/9",
    exec: async () => ({
      code: 1,
      output: "Pull request Auto merge is not allowed",
      timedOut: false,
    }),
    cwd: "/wt",
    env: fullEnv,
    timeoutMs: 5000,
  });
  expect(failedMerge.ok).toBe(false);
  if (!failedMerge.ok) expect(failedMerge.error).toContain("not allowed");

  const timedOutComment = await postPrComment({
    prRef: "https://github.com/o/r/pull/9",
    bodyPath: "/state/runs/CYC-332/review-comment.md",
    exec: async () => ({ code: 1, output: "", timedOut: true }),
    cwd: "/wt",
    env: fullEnv,
    timeoutMs: 5000,
  });
  expect(timedOutComment.ok).toBe(false);
  if (!timedOutComment.ok) expect(timedOutComment.error).toContain("超时");
});

const stateExec =
  (result: Partial<ExecResult>): Exec =>
  async () => ({
    code: 0,
    output: "",
    timedOut: false,
    ...result,
  });
const readState = (exec: Exec) =>
  readPrState({ prRef: "u", exec, cwd: "/", env: {}, timeoutMs: 1 });

test("readPrState tells OPEN, CLOSED and MERGED apart", async () => {
  for (const state of ["OPEN", "CLOSED", "MERGED"] as const) {
    expect(await readState(stateExec({ output: JSON.stringify({ state }) }))).toEqual({
      ok: true,
      state,
    });
  }
});

test("readPrState returns an error, not OPEN, when the read fails or is unreadable", async () => {
  expect((await readState(stateExec({ code: 1, output: "no" }))).ok).toBe(false);
  expect((await readState(stateExec({ timedOut: true }))).ok).toBe(false);
  expect((await readState(stateExec({ output: "not json" }))).ok).toBe(false);
  expect((await readState(stateExec({ output: '{"state":"DRAFT"}' }))).ok).toBe(false);
});

test("readPrMergeStatus tells merged, mergeable, conflicting, closed and unknown apart", async () => {
  const read = (state: string, mergeable: string) =>
    readPrMergeStatus({
      prRef: "u",
      exec: stateExec({ output: JSON.stringify({ state, mergeable }) }),
      cwd: "/",
      env: {},
      timeoutMs: 1,
    });
  expect(await read("MERGED", "UNKNOWN")).toEqual({ ok: true, status: "merged" });
  expect(await read("OPEN", "MERGEABLE")).toEqual({ ok: true, status: "mergeable" });
  expect(await read("OPEN", "CONFLICTING")).toEqual({ ok: true, status: "conflicting" });
  expect(await read("OPEN", "UNKNOWN")).toEqual({ ok: true, status: "unknown" });
  expect(await read("CLOSED", "CONFLICTING")).toEqual({ ok: true, status: "closed" });
});

test("readPrMergeStatus returns an error, not mergeable, when the read fails or is unreadable", async () => {
  const read = (result: Partial<ExecResult>) =>
    readPrMergeStatus({ prRef: "u", exec: stateExec(result), cwd: "/", env: {}, timeoutMs: 1 });
  expect((await read({ code: 1, output: "no" })).ok).toBe(false);
  expect((await read({ timedOut: true })).ok).toBe(false);
  expect((await read({ output: "not json" })).ok).toBe(false);
  expect((await read({ output: '{"state":"OPEN"}' })).ok).toBe(false);
});

test("rerunFailedCi reruns each failed run once with deliverEnv and respects maxCiRetries", async () => {
  const calls: { argv: string[]; env: Record<string, string> }[] = [];
  const exec: Exec = async (argv, opts) => {
    calls.push({ argv, env: opts.env });
    return okExec("");
  };
  const failed = (job: string) => ({
    name: `job${job}`,
    status: "failed" as const,
    rawState: "FAILURE",
    detailsUrl: `https://github.com/o/r/actions/runs/20/job/${job}`,
  });
  const base = {
    failed: [failed("1"), failed("2")],
    maxCiRetries: 2,
    exec,
    cwd: "/wt",
    env: { ...fullEnv, ANTHROPIC_API_KEY: "sk-secret" },
    timeoutMs: 1000,
  };
  const ok = await rerunFailedCi({ ...base, ciRound: 2 });
  expect(ok).toEqual({ ok: true, runIds: ["20"] });
  expect(calls.map((c) => c.argv)).toEqual([["gh", "run", "rerun", "20", "--failed"]]);
  expect(calls[0]?.env.ANTHROPIC_API_KEY).toBeUndefined();

  const over = await rerunFailedCi({ ...base, ciRound: 3 });
  expect(over.ok).toBe(false);
  expect(calls).toHaveLength(1);

  const noRun = await rerunFailedCi({
    ...base,
    failed: [{ ...failed("1"), detailsUrl: null }],
    ciRound: 1,
  });
  expect(noRun.ok).toBe(false);

  const bad = await rerunFailedCi({
    ...base,
    ciRound: 1,
    exec: async () => ({ code: 1, output: "nope", timedOut: false }),
  });
  expect(bad.ok).toBe(false);
});

test("readAutoMerge and disableAutoMerge use gh with deliverEnv; failures and timeouts are errors", async () => {
  const calls: { argv: string[]; env: Record<string, string> }[] = [];
  const reply: { next: ExecResult } = {
    next: okExec('{"autoMergeRequest":{"mergeMethod":"SQUASH"}}'),
  };
  const exec: Exec = async (argv, opts) => {
    calls.push({ argv, env: opts.env });
    return reply.next;
  };
  const input = {
    prRef: "https://github.com/o/r/pull/9",
    exec,
    cwd: "/wt",
    env: fullEnv,
    timeoutMs: 5000,
  };
  expect(await readAutoMerge(input)).toEqual({ ok: true, enabled: true });
  reply.next = okExec('{"autoMergeRequest":null}');
  expect(await readAutoMerge(input)).toEqual({ ok: true, enabled: false });
  reply.next = okExec("not json");
  expect((await readAutoMerge(input)).ok).toBe(false);
  reply.next = { code: 1, output: "nope", timedOut: false };
  expect((await readAutoMerge(input)).ok).toBe(false);
  reply.next = { code: 0, output: "", timedOut: true };
  expect((await readAutoMerge(input)).ok).toBe(false);

  reply.next = okExec("");
  expect(await disableAutoMerge(input)).toEqual({ ok: true });
  reply.next = { code: 1, output: "nope", timedOut: false };
  expect((await disableAutoMerge(input)).ok).toBe(false);
  reply.next = { code: 0, output: "", timedOut: true };
  expect((await disableAutoMerge(input)).ok).toBe(false);

  expect(calls[0]?.argv).toEqual([
    "gh",
    "pr",
    "view",
    "https://github.com/o/r/pull/9",
    "--json",
    "autoMergeRequest",
  ]);
  expect(calls[5]?.argv).toEqual([
    "gh",
    "pr",
    "merge",
    "https://github.com/o/r/pull/9",
    "--disable-auto",
  ]);
  for (const c of calls) {
    expect(c.env.GH_TOKEN).toBeDefined();
    expect(c.env.OPENAI_API_KEY).toBeUndefined();
  }
});

test("renderReviewComment lists every check actually counted from CiStatus instead of only required config checks", () => {
  const status = evaluateCiStatus(
    {
      headRefOid: "sha-1",
      statusCheckRollup: [
        checkRun("check", "COMPLETED", "SUCCESS"),
        checkRun("browser", "COMPLETED", "SUCCESS"),
        checkRun("integration", "COMPLETED", "SUCCESS"),
        checkRun("build", "COMPLETED", "SUCCESS"),
        checkRun("deploy", "COMPLETED", "SKIPPED"),
      ],
    },
    DEFAULT_CI_CHECKS,
    "sha-1",
  );
  expect(status.state).toBe("passed");

  const comment = renderReviewComment({
    issueKey: "CYC-608",
    ciChecks: DEFAULT_CI_CHECKS,
    ciStatus: status,
    ciGreen: true,
    sessionId: "review-1",
    verdict: {
      decision: "merge",
      summary: "all checks green",
      reasons: [],
      findings: [],
    },
  });
  expect(comment).toContain("CI（check / browser / integration / build / deploy）：✅ 全绿");

  const redComment = renderReviewComment({
    issueKey: "CYC-608",
    ciStatus: status,
    ciGreen: false,
    sessionId: "review-2",
  });
  expect(redComment).toContain(
    "CI（check / browser / integration / build / deploy）：❌ 未确认全绿",
  );

  const fallbackComment = renderReviewComment({
    issueKey: "CYC-608",
    ciChecks: DEFAULT_CI_CHECKS,
    ciGreen: true,
    sessionId: "review-3",
    verdict: { decision: "escalate", summary: "needs human", reasons: ["check"], findings: [] },
  });
  expect(fallbackComment).toContain("CI（check / browser / integration）：✅ 全绿");
});

test("team-prefixed issue keys render unprefixed Closes CYC-N in PR title and body first line within 256 chars", () => {
  const prefixed = issue({
    number: 626,
    key: "infra.CYC-626",
    title: "Loop 交付的 PR 合并后，工单不会自动进 Done",
  });

  const title = renderPrTitle(prefixed);
  expect(title.startsWith("infra.CYC-626 ")).toBe(true);
  expect(title).toContain("Closes CYC-626");
  expect(hasClosingKeyword(title, "CYC-626")).toBe(true);
  expect(title.length).toBeLessThanOrEqual(MAX_PR_TITLE_LENGTH);

  const longTitle = renderPrTitle({ key: "infra.CYC-626", title: "a".repeat(300) });
  expect(longTitle.length).toBeLessThanOrEqual(MAX_PR_TITLE_LENGTH);
  expect(longTitle.startsWith("infra.CYC-626 ")).toBe(true);
  expect(longTitle.endsWith(" (Closes CYC-626)")).toBe(true);
  expect(hasClosingKeyword(longTitle, "CYC-626")).toBe(true);

  const body = renderPr({
    issue: prefixed,
    criteria: sampleCriteria,
    checks: [{ command: "bun run check", passed: true }],
    rounds: 0,
    summary: "- fix(loop): move issue to done on merge",
    sessions: { dev: "dev-1", qa: "qa-2" },
  });
  expect(body.split("\n")[0]).toBe("Closes CYC-626");
  expect(hasClosingKeyword(body.split("\n")[0] ?? "", "CYC-626")).toBe(true);
  expect(validatePr("infra.CYC-626", title, body)).toEqual({ ok: true });
  // Prefixed-only Closes keyword does not satisfy validation for team-prefixed keys.
  expect(
    validatePr(
      "infra.CYC-626",
      "infra.CYC-626 title (Closes infra.CYC-626)",
      "Closes infra.CYC-626\n\n## 目的",
    ).ok,
  ).toBe(false);
});

const withTempDir = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "loop-pr-merge-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const makeMergePipeline = (
  dir: string,
  opts: {
    issueKey?: string;
    prState?: World["prState"];
    onMergeConfirmed?: (tracker: FakeTracker) => void;
    failMoveToDone?: boolean;
  } = {},
) => {
  const headSha = "0123456789abcdef0123456789abcdef01234567";
  const world: World = {
    fail: new Set(),
    calls: [],
    dirty: false,
    qaWrites: false,
    headSha,
    ciResponses: [greenCi(headSha)],
    ciLogs: {},
    prState: opts.prState ?? "OPEN",
    prMerge: [["MERGED", "MERGEABLE"]],
    mergeTreeOutput: "",
    ignoredDirs: "",
  };
  const baseExec = makeExec(world);
  const tracker = new FakeTracker([
    issue({
      key: opts.issueKey ?? "infra.CYC-626",
      number: 626,
      description: readyDescription,
    }),
  ]);
  if (opts.failMoveToDone) {
    const origMove = tracker.move.bind(tracker);
    tracker.move = async (i, stage: Stage) => {
      if (stage === "done") throw new Error("tracker move failed");
      return origMove(i, stage);
    };
  }
  const exec: Exec = async (argv, execOpts) => {
    const res = await baseExec(argv, execOpts);
    if (
      argv[0] === "gh" &&
      argv[1] === "pr" &&
      argv[2] === "view" &&
      argv.includes("state,mergeable")
    ) {
      opts.onMergeConfirmed?.(tracker);
    }
    return res;
  };
  const sessions = new FakeSessions({
    dev: [done()],
    qa: [done(PASS)],
    review: [done(`${CHECKED}${REVIEW_MERGE}`)],
  });
  const store = SqliteStore.open(dir, () => new Date("2026-11-27T00:00:00Z"));
  const logs: string[] = [];
  const pipeline = new Pipeline({
    config: config({ stateDir: dir, repoRoot: join(dir, "repo") }),
    tracker,
    sessions,
    exec,
    store,
    clock: { now: () => new Date("2026-11-27T00:00:00Z") },
    log: (msg) => logs.push(msg),
    env: { PATH: "/bin", GH_TOKEN: "gh" },
    sleep: async () => {},
  });
  return { pipeline, tracker, world, store, logs };
};

test("confirmed merged run moves work item to completed column, skips if already Done, and logs without failing run on move error", async () => {
  // 1. Normal auto-merge: moves work item to completed (done) column (id 24).
  await withTempDir(async (dir) => {
    const { pipeline, tracker, store } = makeMergePipeline(dir);
    const result = await pipeline.step();
    expect(result).toMatchObject({ status: "delivered", key: "infra.CYC-626", autoMerge: true });
    expect(tracker.moves).toEqual(["infra.CYC-626:inProgress", "infra.CYC-626:done"]);
    expect(tracker.issues[0]?.columnId).toBe(24);
    expect(store.notices().filter((n) => n.kind === "review")).toEqual([]);
  });

  // 2. Idempotent: if already in completed (done) column when move runs, do not call tracker.move again.
  await withTempDir(async (dir) => {
    const { pipeline, tracker } = makeMergePipeline(dir, {
      onMergeConfirmed: (t) => {
        const first = t.issues[0];
        if (first !== undefined) first.columnId = 24;
      },
    });
    const result = await pipeline.step();
    expect(result).toMatchObject({ status: "delivered", key: "infra.CYC-626", autoMerge: true });
    expect(tracker.moves).toEqual(["infra.CYC-626:inProgress"]);
    expect(tracker.issues[0]?.columnId).toBe(24);
  });

  // 3. Move failure is recorded on the intent without failing the delivered run.
  await withTempDir(async (dir) => {
    const { pipeline, tracker, store } = makeMergePipeline(dir, { failMoveToDone: true });
    const result = await pipeline.step();
    expect(result).toMatchObject({ status: "delivered", key: "infra.CYC-626", autoMerge: true });
    expect(tracker.moves).toEqual(["infra.CYC-626:inProgress"]);
    const pending = store.transaction((tx) => tx.pendingIntents());
    const moveIntent = pending.find((i) => i.kind === "move" && i.runKey === "infra.CYC-626");
    expect(moveIntent).toBeDefined();
    expect(moveIntent?.lastError).toBe("error");
    expect(moveIntent?.attempts).toBeGreaterThanOrEqual(1);
  });

  // 4. Merged outside Loop (guardPr): moves work item to completed (done) column.
  await withTempDir(async (dir) => {
    const { pipeline, tracker } = makeMergePipeline(dir, { prState: ["OPEN", "MERGED"] });
    const result = await pipeline.step();
    expect(result).toMatchObject({ status: "delivered", key: "infra.CYC-626", autoMerge: false });
    expect(tracker.moves).toEqual(["infra.CYC-626:inProgress", "infra.CYC-626:done"]);
    expect(tracker.issues[0]?.columnId).toBe(24);
  });
});

test("hasClosingKeyword enforces issue key boundaries and supports short key of dotted projectKey", () => {
  expect(hasClosingKeyword("Closes CYC-12", "CYC-12")).toBe(true);
  expect(hasClosingKeyword("Closes CYC-12", "infra.CYC-12")).toBe(true);
  expect(hasClosingKeyword("Closes infra.CYC-12", "infra.CYC-12")).toBe(true);
  expect(hasClosingKeyword("Closes CYC-12-extra", "CYC-12")).toBe(false);
  expect(hasClosingKeyword("Closes other.CYC-12", "CYC-12")).toBe(false);
  expect(hasClosingKeyword("Closes other.CYC-12", "infra.CYC-12")).toBe(false);
});
