// D13 (spec §5): a GitLab merge request goes through the independent review like a GitHub pull request. D18 N3: a
// change to `.gitlab-ci.yml` is merged by a person.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { floorHits } from "../src/guard/floor.ts";
import { githubForge } from "../src/ports/github.ts";
import { parsePrRef } from "../src/pr.ts";
import { runReviewCase } from "./review-case.ts";

test("a GitHub pull request URL reads as before", () => {
  expect(parsePrRef("https://github.com/o/r/pull/9")).toEqual({ repo: "o/r", pr: 9 });
  expect(parsePrRef("https://github.com/OhMyJames/cycle/pull/482#issuecomment-1")).toEqual({
    repo: "OhMyJames/cycle",
    pr: 482,
  });
});

test("a GitLab merge request URL gives the whole project path and the iid", () => {
  expect(parsePrRef("https://code.example.com/g/proj/-/merge_requests/7")).toEqual({
    repo: "g/proj",
    pr: 7,
  });
  expect(parsePrRef("https://code.example.com/g/sub/team/proj/-/merge_requests/12")).toEqual({
    repo: "g/sub/team/proj",
    pr: 12,
  });
  expect(parsePrRef("https://code.example.com/g/proj/-/merge_requests/7#note_123")).toEqual({
    repo: "g/proj",
    pr: 7,
  });
  expect(parsePrRef("https://code.example.com/g/proj/-/merge_requests/7?tab=diffs")).toEqual({
    repo: "g/proj",
    pr: 7,
  });
  expect(parsePrRef("https://code.example.com/g/proj/-/merge_requests/7/diffs")).toEqual({
    repo: "g/proj",
    pr: 7,
  });
});

test("anything else is not a pull request", () => {
  expect(parsePrRef("https://code.example.com/g/proj/-/issues/7")).toBeNull();
  expect(parsePrRef("https://code.example.com/g/proj/-/merge_requests/7x")).toBeNull();
  expect(parsePrRef("not a url")).toBeNull();
});

test(".gitlab-ci.yml is on the path floor, matched as a whole name", () => {
  expect(floorHits([".gitlab-ci.yml", "src/a.py"])).toEqual([".gitlab-ci.yml"]);
  expect(floorHits(["ci/.gitlab-ci.yml.bak", "docs/.gitlab-ci.yml"])).toEqual([]);
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "al-gitlab-review-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("a work item whose merge request is on GitLab is reviewed, not handed over unreviewed", async () => {
  const MR = "https://code.example.com/g/sub/proj/-/merge_requests/7";
  const s = await runReviewCase(dir, "src/a.py\n", {}, (exec, env) => {
    const gh = githubForge({ exec, env });
    return {
      ...gh,
      prFor: async () => ({ ok: true, url: MR }),
      createPr: async () => ({ ok: true, url: MR }),
    };
  });
  expect(s.sessions.created.some((id) => id.startsWith("review-"))).toBe(true);
  expect(s.tracker.comments.join("\n")).not.toContain("无法从 PR 地址读出仓库和编号");
  expect(s.result.status).toBe("delivered");
});
