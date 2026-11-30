import { expect, test } from "bun:test";
import { evaluateCiStatus } from "../src/ports/github.ts";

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
