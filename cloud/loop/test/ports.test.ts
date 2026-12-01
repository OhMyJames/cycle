import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_SAFE, gitDeliverAuthArgs } from "../src/env.ts";
import { gitWorkspace } from "../src/ports/git.ts";
import { githubForge, isCleanStatusError } from "../src/ports/github.ts";
import { runCommand } from "../src/runner.ts";
import type { Exec } from "../src/types.ts";

const src = (name: string) => readFile(join(import.meta.dir, "../src", name), "utf8");

test("pipeline.ts and pr.ts no longer build gh or git command arrays", async () => {
  for (const file of ["pipeline.ts", "pr.ts"]) {
    expect(await src(file)).not.toMatch(/\[\s*"(gh|git)"/);
  }
});

const recorder = () => {
  const calls: { argv: string[]; env: Record<string, string>; cwd: string }[] = [];
  const exec: Exec = async (argv, o) => {
    calls.push({ argv, env: o.env, cwd: o.cwd });
    return { code: 0, output: "https://github.com/o/r/pull/1\n", timedOut: false };
  };
  return { calls, exec };
};

test("the forge runs the same gh commands, with the delivery environment only", async () => {
  const r = recorder();
  const forge = githubForge({ exec: r.exec, env: { PATH: "/bin", GH_TOKEN: "t", OTHER: "x" } });
  const at = { cwd: "/wt", timeoutMs: 5 };
  await forge.prFor(at, "b");
  await forge.editPr(at, "b", { title: "T", bodyPath: "/p" });
  await forge.changedPaths(at, "b");
  expect(r.calls.map((c) => c.argv)).toEqual([
    ["gh", "pr", "view", "b", "--json", "url", "--jq", ".url"],
    ["gh", "pr", "view", "b", "--json", "url", "--jq", ".url"],
    ["gh", "api", "-X", "PATCH", "repos/o/r/pulls/1", "-f", "title=T", "-F", "body=@/p"],
    ["gh", "pr", "diff", "b", "--name-only"],
  ]);
  for (const c of r.calls) {
    expect(c.env.GH_TOKEN).toBe("t");
    expect(c.env.OTHER).toBeUndefined();
  }
});

test("the workspace runs git with GIT_SAFE and keeps credentials for the remote only", async () => {
  const r = recorder();
  const ws = gitWorkspace({
    exec: r.exec,
    env: { PATH: "/bin", GH_TOKEN: "t" },
    repoRoot: "/repo",
    remote: "origin",
  });
  const at = { cwd: "/wt", timeoutMs: 5 };
  await ws.push(at, "br");
  await ws.diff(at, "origin/main");
  expect(r.calls[0]?.argv).toEqual([
    "git",
    ...GIT_SAFE,
    ...gitDeliverAuthArgs({ PATH: "/bin", GH_TOKEN: "t" }),
    "push",
    "origin",
    "HEAD:refs/heads/br",
  ]);
  expect(r.calls[0]?.env.GH_TOKEN).toBe("t");
  expect(r.calls[1]?.env.GH_TOKEN).toBeUndefined();
  expect(await ws.configClean(at)).toEqual({ ok: true });
});

const SHA = "a".repeat(40);

const scripted = (output: string, code = 0) => {
  const calls: { argv: string[]; cwd: string; env: Record<string, string> }[] = [];
  const exec: Exec = async (argv, o) => {
    calls.push({ argv, cwd: o.cwd, env: o.env });
    return { code, output, timedOut: false };
  };
  return { calls, exec };
};

test("openPrs reads number, head, draft, fork and author", async () => {
  const r = scripted(
    JSON.stringify([
      {
        number: 7,
        headRefName: "feat",
        headRefOid: SHA,
        baseRefName: "main",
        isDraft: false,
        isCrossRepository: true,
        author: { login: "bob" },
      },
    ]),
  );
  const forge = githubForge({ exec: r.exec, env: { GH_TOKEN: "t" }, repo: "o/r" });
  const got = await forge.openPrs({ cwd: "/wt", timeoutMs: 5 });
  expect(got).toEqual({
    ok: true,
    prs: [
      {
        number: 7,
        headBranch: "feat",
        headSha: SHA,
        baseBranch: "main",
        isDraft: false,
        crossRepository: true,
        author: "bob",
        title: "",
        body: "",
      },
    ],
  });
  expect(r.calls[0]?.argv.slice(-2)).toEqual(["--repo", "o/r"]);
  expect(
    (
      await githubForge({ exec: scripted("nope").exec, env: {} }).openPrs({
        cwd: "/",
        timeoutMs: 5,
      })
    ).ok,
  ).toBe(false);
});

test("authorPermission asks the collaborators API without --repo and refuses odd logins", async () => {
  const r = scripted("write\n");
  const forge = githubForge({ exec: r.exec, env: { GH_TOKEN: "t" }, repo: "o/r" });
  const at = { cwd: "/wt", timeoutMs: 5 };
  expect(await forge.authorPermission(at, "bob")).toEqual({ ok: true, permission: "write" });
  expect(r.calls[0]?.argv).toEqual([
    "gh",
    "api",
    "repos/o/r/collaborators/bob/permission",
    "--jq",
    ".permission",
  ]);
  expect((await forge.authorPermission(at, "../x")).ok).toBe(false);
  expect(r.calls).toHaveLength(1);
});

test("mergeAt squashes pinned to the reviewed commit and never uses auto-merge", async () => {
  const r = scripted("");
  const forge = githubForge({ exec: r.exec, env: { GH_TOKEN: "t" }, repo: "o/r" });
  const at = { cwd: "/wt", timeoutMs: 5 };
  expect(await forge.mergeAt(at, "7", SHA)).toEqual({ ok: true });
  expect(r.calls[0]?.argv).toEqual([
    "gh",
    "pr",
    "merge",
    "7",
    "--squash",
    "--match-head-commit",
    SHA,
    "--repo",
    "o/r",
  ]);
  expect(r.calls[0]?.argv).not.toContain("--auto");
  expect((await forge.mergeAt(at, "7", "--auto")).ok).toBe(false);
  expect(
    (await githubForge({ exec: scripted("head changed", 1).exec, env: {} }).mergeAt(at, "7", SHA))
      .ok,
  ).toBe(false);
});

test("prHead reads the head commit, state, draft flag and base branch", async () => {
  const r = scripted(
    JSON.stringify({ headRefOid: SHA, state: "OPEN", isDraft: true, baseRefName: "release" }),
  );
  const forge = githubForge({ exec: r.exec, env: {} });
  expect(await forge.prHead({ cwd: "/wt", timeoutMs: 5 }, "7")).toEqual({
    ok: true,
    sha: SHA,
    state: "OPEN",
    isDraft: true,
    baseBranch: "release",
  });
  const json = r.calls[0]?.argv[r.calls[0].argv.indexOf("--json") + 1];
  expect(json).toBe("headRefOid,state,isDraft,baseRefName");
});

test("prHead fails when the PR cannot be read or lacks the new fields", async () => {
  const at = { cwd: "/wt", timeoutMs: 5 };
  expect((await githubForge({ exec: scripted("boom", 1).exec, env: {} }).prHead(at, "7")).ok).toBe(
    false,
  );
  const old = scripted(JSON.stringify({ headRefOid: SHA, state: "OPEN" }));
  expect((await githubForge({ exec: old.exec, env: {} }).prHead(at, "7")).ok).toBe(false);
});

test("isCleanStatusError recognises only GitHub refusing auto-merge on a clean PR", () => {
  expect(
    isCleanStatusError(
      "gh pr merge --auto --squash 失败（exit 1）：GraphQL: Pull request Pull request is in clean status (enablePullRequestAutoMerge)",
    ),
  ).toBe(true);
  for (const other of [
    "gh pr merge --auto --squash 超时。",
    "gh pr merge --auto --squash 失败（exit 1）：GraphQL: Resource not accessible by integration (enablePullRequestAutoMerge)",
    "gh pr merge --auto --squash 失败（exit 1）：GraphQL: Pull request is in unstable status",
    "gh pr merge --auto --squash 失败（exit 1）：Pull request has merge conflicts (enablePullRequestAutoMerge)",
    "gh pr merge --auto --squash 失败（exit 1）：Auto merge is not allowed for this repository (enablePullRequestAutoMerge)",
    "",
  ]) {
    expect(isCleanStatusError(other)).toBe(false);
  }
});

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

const makeRepoWithWorktree = async () => {
  const base = await mkdtemp(join(tmpdir(), "loop-ports-remove-"));
  tempDirs.push(base);
  const repoRoot = join(base, "repo");
  const wt = join(repoRoot, ".agents", "worktree", "auto", "cyc-1");
  await mkdir(repoRoot, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (args: string[], cwd = repoRoot) =>
    runCommand(["git", ...args], { cwd, env, timeoutMs: 15_000 });
  expect((await git(["init", "-b", "main"])).code).toBe(0);
  expect((await git(["config", "user.name", "Test"])).code).toBe(0);
  expect((await git(["config", "user.email", "test@example.com"])).code).toBe(0);
  await writeFile(join(repoRoot, "a.txt"), "hello\n");
  expect((await git(["add", "a.txt"])).code).toBe(0);
  expect((await git(["commit", "-m", "init"])).code).toBe(0);
  expect((await git(["worktree", "add", "-b", "worktree-auto/cyc-1", wt])).code).toBe(0);
  expect((await git(["branch", "auto/cyc-1", "worktree-auto/cyc-1"])).code).toBe(0);
  const ws = gitWorkspace({ exec: runCommand, env, repoRoot, remote: "origin" });
  return { repoRoot, wt, ws, at: { cwd: repoRoot, timeoutMs: 15_000 }, git };
};

test("workspace.remove prunes and deletes branches when the worktree directory is already gone (CYC-589)", async () => {
  const { wt, ws, at, git } = await makeRepoWithWorktree();
  await rm(wt, { recursive: true, force: true });
  expect(existsSync(wt)).toBe(false);

  expect(await ws.remove(at, wt, ["worktree-auto/cyc-1", "auto/cyc-1"])).toBe("removed");
  const list = await git(["worktree", "list", "--porcelain"]);
  expect(list.code).toBe(0);
  expect(list.output).not.toContain("auto/cyc-1");
  const branches = await git(["branch", "--list", "worktree-auto/cyc-1", "auto/cyc-1"]);
  expect(branches.code).toBe(0);
  expect(branches.output.trim()).toBe("");
});

test("workspace.remove keeps an existing dirty worktree and its branches", async () => {
  const { wt, ws, at, git } = await makeRepoWithWorktree();
  await writeFile(join(wt, "dirty.txt"), "uncommitted\n");

  expect(await ws.remove(at, wt, ["worktree-auto/cyc-1", "auto/cyc-1"])).toBe("dirty");
  expect(existsSync(wt)).toBe(true);
  expect(existsSync(join(wt, "dirty.txt"))).toBe(true);
  const branches = await git(["branch", "--list", "worktree-auto/cyc-1"]);
  expect(branches.output).toContain("worktree-auto/cyc-1");
});

test("workspace.remove removes an existing clean worktree and its local branches", async () => {
  const { wt, ws, at, git } = await makeRepoWithWorktree();

  expect(await ws.remove(at, wt, ["worktree-auto/cyc-1", "auto/cyc-1"])).toBe("removed");
  expect(existsSync(wt)).toBe(false);
  const branches = await git(["branch", "--list", "worktree-auto/cyc-1", "auto/cyc-1"]);
  expect(branches.output.trim()).toBe("");
});
