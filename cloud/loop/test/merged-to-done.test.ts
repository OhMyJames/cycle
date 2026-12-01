// D8 (spec §6): a work item the review handed to a person follows its merge request. Merged, the loop moves it from
// In Review to Done in the round it sees the merge; closed unmerged, it stays where it is.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/types.ts";
import { runReviewCase } from "./review-case.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "al-merged-done-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HELD: Partial<Config> = { autoMerge: false, moveToDoneOnMerge: true };

/** A work item delivered to In Review and waiting for a person to merge, then the merge request's state is `state`. */
const handedOver = async (state: string, over: Partial<Config> = HELD) => {
  const s = await runReviewCase(dir, "src/a.py\n", {}, undefined, over);
  expect(s.tracker.moves).toEqual(["CYC-1:inProgress", "CYC-1:inReview"]);
  s.world.prState = state;
  return s;
};

const kinds = async (s: Awaited<ReturnType<typeof handedOver>>) =>
  (await s.store.events()).map((e) => e.kind);

test("merged: moved to Done in the round the merge is seen, with a comment and merged_to_done", async () => {
  const s = await handedOver("MERGED");
  await s.pipeline.step();
  expect(s.tracker.moves.at(-1)).toBe("CYC-1:done");
  expect(
    s.tracker.comments.some((c) => c.includes("MR 已合并：https://github.com/o/r/pull/9")),
  ).toBe(true);
  const merged = (await s.store.events()).filter((e) => e.kind === "merged_to_done");
  expect(merged).toEqual([expect.objectContaining({ prUrl: "https://github.com/o/r/pull/9" })]);
  // The round after: the run is cleaned up as any Done run, and nothing is moved twice.
  await s.pipeline.step();
  expect(s.tracker.moves.filter((m) => m === "CYC-1:done")).toHaveLength(1);
  expect((await kinds(s)).filter((k) => k === "merged_to_done")).toHaveLength(1);
});

test("closed without merging: not moved, one pr_closed_unmerged however many rounds", async () => {
  const s = await handedOver("CLOSED");
  await s.pipeline.step();
  await s.pipeline.step();
  expect(s.tracker.moves.at(-1)).toBe("CYC-1:inReview");
  expect((await kinds(s)).filter((k) => k === "pr_closed_unmerged")).toHaveLength(1);
  expect(await kinds(s)).not.toContain("merged_to_done");
});

test("still open: nothing happens", async () => {
  const s = await handedOver("OPEN");
  const before = (await kinds(s)).length;
  await s.pipeline.step();
  expect(s.tracker.moves.at(-1)).toBe("CYC-1:inReview");
  expect((await kinds(s)).slice(before)).not.toContain("merged_to_done");
});

test("a work item a person moved out of In Review is left alone", async () => {
  const s = await handedOver("MERGED");
  const item = s.tracker.issues[0];
  if (item !== undefined) item.columnId = 35; // Blocked
  await s.pipeline.step();
  expect(s.tracker.moves.at(-1)).toBe("CYC-1:inReview");
  expect(await kinds(s)).not.toContain("merged_to_done");
});

test("turned off (the default): the loop does not move it", async () => {
  const s = await handedOver("MERGED", { autoMerge: false });
  await s.pipeline.step();
  expect(s.tracker.moves.at(-1)).toBe("CYC-1:inReview");
  expect(await kinds(s)).not.toContain("merged_to_done");
});

test("a Done run without a worktree is moved to Done too, then marked cleaned the round after (#517)", async () => {
  const s = await handedOver("MERGED");
  const run = await s.store.load("CYC-1");
  if (run === undefined) throw new Error("no run");
  await s.store.save({ ...run, worktree: null });
  await s.pipeline.step();
  expect(s.tracker.moves.at(-1)).toBe("CYC-1:done");
  expect((await s.store.events()).some((e) => e.kind === "merged_to_done")).toBe(true);
  expect((await s.store.load("CYC-1"))?.cleanedAt).toBeNull();
  await s.pipeline.step();
  expect((await s.store.load("CYC-1"))?.cleanedAt).not.toBeNull();
  expect(s.tracker.moves.filter((m) => m === "CYC-1:done")).toHaveLength(1);
});
