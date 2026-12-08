import { expect, test } from "bun:test";
import { CI_SETTLE_WINDOW_MS, evaluateCiStatus } from "../src/ports/github.ts";

const run = (name: string, conclusion: string | null, status = "COMPLETED") => ({
  __typename: "CheckRun",
  name,
  status,
  conclusion,
});
const required = [
  run("check", "SUCCESS"),
  run("browser", "SUCCESS"),
  run("integration", "SUCCESS"),
];

test("a failed check outside the required three fails CI and is listed", () => {
  const s = evaluateCiStatus({ statusCheckRollup: [...required, run("build", "FAILURE")] });
  expect(s.state).toBe("failed");
  expect(s.failed.map((c) => c.name)).toEqual(["build"]);
});

test("a non-required check still running makes CI wait", () => {
  const s = evaluateCiStatus({
    statusCheckRollup: [...required, run("build", null, "IN_PROGRESS")],
  });
  expect(s.state).toBe("pending");
});

test("skipped and neutral non-required checks do not affect the verdict", () => {
  const s = evaluateCiStatus({
    statusCheckRollup: [...required, run("a", "SKIPPED"), run("b", "NEUTRAL")],
  });
  expect(s.state).toBe("passed");
});

test("an unreported non-required check never waits; a missing required one does", () => {
  expect(evaluateCiStatus({ statusCheckRollup: required }).state).toBe("passed");
  expect(evaluateCiStatus({ statusCheckRollup: required.slice(0, 2) }).state).toBe("pending");
});

test("a skipped or neutral required check still fails CI, and a genuine non-required failure still fails alongside a skipped one", () => {
  const skippedReq = evaluateCiStatus({
    statusCheckRollup: [
      run("check", "SUCCESS"),
      run("browser", "SKIPPED"),
      run("integration", "SUCCESS"),
    ],
  });
  expect(skippedReq.state).toBe("failed");
  expect(skippedReq.failed.map((c) => c.name)).toEqual(["browser"]);

  const failedWithSkipped = evaluateCiStatus({
    statusCheckRollup: [...required, run("deploy", "SKIPPED"), run("build", "FAILURE")],
  });
  expect(failedWithSkipped.state).toBe("failed");
  expect(failedWithSkipped.failed.map((c) => c.name)).toEqual(["build"]);
});

test("after the settle window passes, a skipped non-required check, a changed count, or a lost previousCheckCount cannot keep CI pending", () => {
  const pushedAtMs = 1_000_000;
  const pastWindow = pushedAtMs + CI_SETTLE_WINDOW_MS;
  const view = {
    headRefOid: "sha-1",
    statusCheckRollup: [...required, run("build", "SUCCESS"), run("deploy", "SKIPPED")],
  };

  // Count changed (3 -> 5) after settle window expired => passed.
  expect(
    evaluateCiStatus(view, undefined, "sha-1", {
      previousCheckCount: 3,
      pushedAtMs,
      nowMs: pastWindow,
    }).state,
  ).toBe("passed");

  // Lost previousCheckCount (e.g. after restart) after settle window expired => passed.
  expect(
    evaluateCiStatus(view, undefined, "sha-1", {
      pushedAtMs,
      nowMs: pastWindow,
    }).state,
  ).toBe("passed");

  // Inside the settle window, a stabilized count (5 -> 5) with a skipped non-required check passes.
  expect(
    evaluateCiStatus(view, undefined, "sha-1", {
      previousCheckCount: 5,
      pushedAtMs,
      nowMs: pushedAtMs + 5_000,
    }).state,
  ).toBe("passed");

  // Non-finite settle timestamps/windows never hold CI pending indefinitely.
  expect(
    evaluateCiStatus(view, undefined, "sha-1", {
      pushedAtMs: Number.NaN,
      nowMs: pastWindow,
    }).state,
  ).toBe("passed");
  expect(
    evaluateCiStatus(view, undefined, "sha-1", {
      pushedAtMs,
      nowMs: pastWindow,
      windowMs: Number.NaN,
    }).state,
  ).toBe("passed");
});
