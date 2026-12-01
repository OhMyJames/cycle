// D4.2 (spec §4): a Project can leave a merge request the review passed for a person to merge. GitLab entries must
// say which they want; a GitHub entry that does not say keeps auto-merge.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfigFile } from "../src/config-file.ts";
import { reviewBrief } from "../src/prompts/review.ts";
import { issue } from "./helpers.ts";
import { runReviewCase } from "./review-case.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "al-no-auto-merge-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const entry = (repo: Record<string, unknown>) =>
  JSON.stringify({ repoRoot: "/r", projectKey: "HUB", stateDir: "/s", planKey: "k", repo });
const GITLAB = { url: "https://code.example.com/g/hub.git", forge: "gitlab", token: "t" };

test("a GitLab entry must say whether the loop merges", () => {
  expect(() => parseConfigFile(entry(GITLAB))).toThrow(
    'Project HUB: repo.autoMerge is required for forge "gitlab"',
  );
  expect(parseConfigFile(entry({ ...GITLAB, autoMerge: false })).repo?.autoMerge).toBe(false);
  expect(parseConfigFile(entry({ ...GITLAB, autoMerge: true })).repo?.autoMerge).toBe(true);
  expect(() => parseConfigFile(entry({ ...GITLAB, autoMerge: "false" }))).toThrow("repo.autoMerge");
  // GitHub: not written is allowed, and means the current behaviour.
  expect(
    parseConfigFile(entry({ url: "https://github.com/o/r.git" })).repo?.autoMerge,
  ).toBeUndefined();
});

test("autoMerge false: the review passes, nothing is merged, the work item waits in In Review for a person", async () => {
  const s = await runReviewCase(dir, "src/a.py\n", {}, undefined, { autoMerge: false });
  expect(s.result).toMatchObject({ status: "delivered", autoMerge: false });
  expect(s.world.calls.some((c) => c.includes("gh pr merge"))).toBe(false);
  expect(s.tracker.moves).toContain("CYC-1:inReview");
  const reviewDone = s.events.filter((e) => e.kind === "review_done");
  expect(reviewDone).toEqual([
    expect.objectContaining({ decision: "merge", autoMerge: false, held: true }),
  ]);
  expect(s.events.some((e) => e.kind === "merge_failed")).toBe(false);
  const notices = s.store.notices().map((n) => n.text);
  expect(notices.some((t) => t.includes("按配置不自动合并，等人合并"))).toBe(true);
  expect(s.tracker.comments.join("\n")).toContain("按配置不自动合并，等人合并");
});

test("autoMerge not written on GitHub: the loop still enables auto-merge", async () => {
  const s = await runReviewCase(dir, "src/a.ts\n");
  expect(s.result).toMatchObject({ status: "delivered", autoMerge: true });
  expect(s.world.calls.some((c) => c.includes("gh pr merge") && c.includes("--auto"))).toBe(true);
  const reviewDone = s.events.filter((e) => e.kind === "review_done");
  expect(reviewDone).toEqual([expect.objectContaining({ decision: "merge", autoMerge: true })]);
  expect(reviewDone[0]?.held).toBeUndefined();
});

test("a floor hit still goes to a person first, with autoMerge false", async () => {
  const s = await runReviewCase(dir, ".gitlab-ci.yml\n", {}, undefined, { autoMerge: false });
  expect(s.events.some((e) => e.kind === "floor_hit")).toBe(true);
  expect(s.events.some((e) => e.kind === "review_done" && e.held === true)).toBe(false);
});

test("the review is told who merges", () => {
  const brief = (held: boolean) =>
    reviewBrief("I", issue(), "u", [], "d", ["check"], undefined, [], [], held);
  expect(brief(false)).toContain("the loop enables GitHub auto-merge (squash).");
  expect(brief(true)).toContain("the loop leaves the merge to a person.");
  expect(brief(true)).not.toContain("auto-merge (squash)");
});
