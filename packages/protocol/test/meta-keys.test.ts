import { expect, test } from "bun:test";
import { META } from "../src/index.ts";

test("META.worktree keeps its wire key name", () => {
  expect(META.worktree).toBe("cycle/worktree");
});

test("META.artifactDir keeps its wire key name", () => {
  expect(META.artifactDir).toBe("cycle/artifactDir");
});
