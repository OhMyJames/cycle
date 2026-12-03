import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { floorHits } from "../src/guard/floor.ts";
import { githubForge } from "../src/ports/github.ts";
import { runReviewCase } from "./review-case.ts";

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
