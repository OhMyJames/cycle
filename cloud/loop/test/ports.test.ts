import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CriteriaBook } from "../src/criteria.ts";
import { SqliteStore } from "../src/db/store.ts";
import { Blocked, type FlowHost } from "../src/engine/flow.ts";
import { GIT_SAFE, gitDeliverAuthArgs } from "../src/env.ts";
import { type DevRun, deliver } from "../src/flows/dev/index.ts";
import { createGatewayTicketDocuments } from "../src/ports/documents.ts";
import { githubForge, isCleanStatusError } from "../src/ports/github.ts";
import { runCommand } from "../src/runner.ts";
import { DevStateSchema } from "../src/store.ts";
import type { Exec } from "../src/types.ts";
import { execWorkspace } from "./exec-workspace.ts";
import { config, issue } from "./helpers.ts";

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
  const ws = execWorkspace({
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
  const ws = execWorkspace({ exec: runCommand, env, repoRoot, remote: "origin" });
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

test("editPr sends gh api PATCH for a PR URL and never calls gh pr edit", async () => {
  const r = scripted("{}");
  const forge = githubForge({
    exec: r.exec,
    env: { PATH: "/bin", GH_TOKEN: "t" },
    repo: "OhMyJames/cycle",
  });
  const at = { cwd: "/wt", timeoutMs: 5 };

  expect(
    await forge.editPr(at, "https://github.com/OhMyJames/cycle/pull/500", {
      title: "CYC-623 fix",
      bodyPath: "/tmp/body.md",
    }),
  ).toEqual({ ok: true });
  expect(r.calls).toHaveLength(1);
  expect(r.calls[0]?.argv).toEqual([
    "gh",
    "api",
    "-X",
    "PATCH",
    "repos/OhMyJames/cycle/pulls/500",
    "-f",
    "title=CYC-623 fix",
    "-F",
    "body=@/tmp/body.md",
  ]);
  expect(r.calls[0]?.argv).not.toContain("--repo");
  expect(
    r.calls.some((c) => c.argv[0] === "gh" && c.argv[1] === "pr" && c.argv[2] === "edit"),
  ).toBe(false);
  expect(await src("ports/github.ts")).not.toMatch(/\["gh",\s*"pr",\s*"edit"/);
});

test("editPr resolves PR numbers and branch names via prFor and rejects unparseable refs", async () => {
  const at = { cwd: "/wt", timeoutMs: 5 };

  for (const ref of ["500", "auto/cyc-623"]) {
    const r = scripted("https://github.com/OhMyJames/cycle/pull/500\n");
    const forge = githubForge({ exec: r.exec, env: { PATH: "/bin", GH_TOKEN: "t" } });
    expect(await forge.editPr(at, ref, { title: "T", bodyPath: "/tmp/body.md" })).toEqual({
      ok: true,
    });
    expect(r.calls.map((c) => c.argv)).toEqual([
      ["gh", "pr", "view", ref, "--json", "url", "--jq", ".url"],
      [
        "gh",
        "api",
        "-X",
        "PATCH",
        "repos/OhMyJames/cycle/pulls/500",
        "-f",
        "title=T",
        "-F",
        "body=@/tmp/body.md",
      ],
    ]);
  }

  // Empty and malformed refs fail with an explanation and never invoke gh api.
  for (const bad of [
    "",
    "   ",
    "https://github.com/o/r/issues/500",
    "http://github.com/o/r/pull/500",
    "https://github.com/o/r/pull/abc",
    "https://github.com/o/r/pull/0",
    "https://github.com/../r/pull/500",
    "https://github.com/o/r/pull/500/files",
  ]) {
    const r = scripted("");
    const forge = githubForge({ exec: r.exec, env: { PATH: "/bin", GH_TOKEN: "t" } });
    const res = await forge.editPr(at, bad, { title: "T", bodyPath: "/tmp/body.md" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.length).toBeGreaterThan(0);
    expect(r.calls).toHaveLength(0);
  }

  // When prFor fails, editPr returns the failure reason and skips gh api.
  const failedLookup = scripted('no pull requests found for branch "auto/cyc-999"\n', 1);
  const resLookup = await githubForge({
    exec: failedLookup.exec,
    env: { PATH: "/bin", GH_TOKEN: "t" },
  }).editPr(at, "auto/cyc-999", { title: "T", bodyPath: "/tmp/body.md" });
  expect(resLookup.ok).toBe(false);
  if (!resLookup.ok) {
    expect(resLookup.error).toContain("auto/cyc-999");
    expect(resLookup.error).toContain("no pull requests found");
  }
  expect(failedLookup.calls).toHaveLength(1);

  // When prFor returns a non-PR URL, editPr refuses to construct a PATCH path.
  const oddUrl = scripted("https://github.com/o/r/issues/500\n");
  const resOdd = await githubForge({
    exec: oddUrl.exec,
    env: { PATH: "/bin", GH_TOKEN: "t" },
  }).editPr(at, "500", { title: "T", bodyPath: "/tmp/body.md" });
  expect(resOdd.ok).toBe(false);
  if (!resOdd.ok) expect(resOdd.error).toContain("无法解析 PR 地址");
  expect(oddUrl.calls).toHaveLength(1);
});

test("editPr isolates env to PATH/GH_TOKEN/GH_HOST and keeps special/dash title and body safe", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "loop-editpr-"));
  tempDirs.push(stateDir);
  const bodyPath = join(stateDir, "pr-body.md");
  const trickyBody = "--method DELETE\n-f state=closed\n'single' \"double\" $GH_TOKEN `id`\n";
  await writeFile(bodyPath, trickyBody);
  const trickyTitle = "--help -X DELETE 'single' \"double\" $GH_TOKEN `id`\nsecond line";

  const r = scripted("{}");
  const forge = githubForge({
    exec: r.exec,
    env: {
      PATH: "/usr/bin:/bin",
      GH_TOKEN: "t-secret",
      GH_HOST: "github.example.com",
      HOME: "/Users/real",
      GITHUB_TOKEN: "other-token",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
      AUTO_LOOP_PLAN_KEY: "plan-secret",
      ANTHROPIC_API_KEY: "anthropic-secret",
      OTHER: "nope",
    },
    repo: "o/r",
    stateDir,
  });

  const res = await forge.editPr({ cwd: "/wt", timeoutMs: 5 }, "https://github.com/o/r/pull/500", {
    title: trickyTitle,
    bodyPath,
  });
  expect(res).toEqual({ ok: true });
  expect(r.calls).toHaveLength(1);

  const call = r.calls[0];
  expect(call).toBeDefined();
  expect(call?.cwd).toBe(join(stateDir, "gh-cwd"));
  expect(call?.env).toEqual({
    PATH: "/usr/bin:/bin",
    GH_TOKEN: "t-secret",
    GH_HOST: "github.example.com",
    GH_CONFIG_DIR: join(stateDir, "gh"),
  });

  // Title is prefixed with `title=` (never leading `-`), and body is passed by file path, not inline in argv.
  expect(call?.argv).toEqual([
    "gh",
    "api",
    "-X",
    "PATCH",
    "repos/o/r/pulls/500",
    "-f",
    `title=${trickyTitle}`,
    "-F",
    `body=@${bodyPath}`,
  ]);
  expect(call?.argv.join(" ")).not.toContain("--method DELETE");
  expect(await readFile(bodyPath, "utf8")).toBe(trickyBody);
});

test("editPr returns raw GitHub API error and deliver surfaces it in Blocked", async () => {
  const rawError =
    'gh: Resource not accessible by integration (HTTP 403)\n{"message":"Resource not accessible by integration"}';
  const r = scripted(rawError, 1);
  const forge = githubForge({ exec: r.exec, env: { PATH: "/bin", GH_TOKEN: "t" } });
  const at = { cwd: "/wt", timeoutMs: 5 };

  const failed = await forge.editPr(at, "https://github.com/o/r/pull/500", {
    title: "T",
    bodyPath: "/tmp/body.md",
  });
  expect(failed).toEqual({ ok: false, error: rawError });

  const timedOutExec: Exec = async () => ({ code: 124, output: "", timedOut: true });
  const timedOut = await githubForge({
    exec: timedOutExec,
    env: { PATH: "/bin", GH_TOKEN: "t" },
  }).editPr(at, "https://github.com/o/r/pull/500", { title: "T", bodyPath: "/tmp/body.md" });
  expect(timedOut).toEqual({ ok: false, error: "gh api 超时。" });

  // End-to-end check through deliver(): Blocked message includes GitHub's raw API error.
  const stateDir = await mkdtemp(join(tmpdir(), "loop-deliver-err-"));
  tempDirs.push(stateDir);
  const store = SqliteStore.open(stateDir, () => new Date("2026-11-25T00:00:00Z"));
  try {
    const deliverExec = scripted(rawError, 1);
    const deliverForge = githubForge({
      exec: deliverExec.exec,
      env: { PATH: "/bin", GH_TOKEN: "t" },
      stateDir,
      repo: "o/r",
    });
    const cfg = config({ stateDir });
    const host = {
      d: {
        config: cfg,
        forge: deliverForge,
        store,
        workspace: {
          configClean: async () => ({ ok: true as const }),
          push: async () => ({ code: 0, output: "", timedOut: false }),
          commitSubjects: async () => "fix(loop): use gh api PATCH for editPr",
        },
      },
      need: <T>(value: T | undefined): T => {
        if (value === undefined) throw new Error("missing");
        return value;
      },
      netExec: async <T>(_key: string, _cmd: string, fn: () => Promise<T>) => fn(),
      net: async <T>(_key: string, _cmd: string, fn: () => Promise<T>) => fn(),
    } as unknown as FlowHost;
    const run: DevRun = {
      kind: "dev",
      key: "CYC-623",
      issueId: 623,
      issueNumber: 623,
      title: "editPr 改走 REST",
      phase: "delivering",
      localBranch: "worktree-auto/cyc-623",
      remoteBranch: "auto/cyc-623",
      worktree: "/wt",
      devSessionId: "dev-1",
      qaSessionId: "qa-1",
      replacedSessions: [],
      blockedReason: null,
      resumeFrom: null,
      findings: null,
      cleanedAt: null,
      cleanupNote: null,
      round: 1,
      startedAt: "2026-11-25T00:00:00.000Z",
      updatedAt: "2026-11-25T00:00:00.000Z",
      dev: DevStateSchema.parse({ prUrl: "https://github.com/o/r/pull/500" }),
    };
    const book = CriteriaBook.restore([
      {
        id: 1,
        text: "editPr 改走 REST",
        verify: [["bun", "test", "./cloud/loop/test/ports.test.ts"]],
        status: "passed",
        evidence: "ok",
        checkedAt: "2026-11-25T00:00:00.000Z",
      },
    ]);

    let caught: unknown;
    try {
      await deliver(
        host,
        run,
        issue({ number: 623, key: "CYC-623", title: "editPr 改走 REST" }),
        book,
        async () => {},
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Blocked);
    expect((caught as Blocked).message).toContain(rawError);
    expect(deliverExec.calls).toHaveLength(1);
    expect(deliverExec.calls[0]?.argv.slice(0, 5)).toEqual([
      "gh",
      "api",
      "-X",
      "PATCH",
      "repos/o/r/pulls/500",
    ]);
    expect(
      deliverExec.calls.some(
        (c) => c.argv[0] === "gh" && c.argv[1] === "pr" && c.argv[2] === "edit",
      ),
    ).toBe(false);
  } finally {
    store.close();
  }
});

test("createGatewayTicketDocuments reads pinned document content and surfaces gateway errors", async () => {
  const calls: { method: string; url: string; auth: string | null }[] = [];
  const sampleResult = {
    pin: {
      projectKey: "infra.CYC",
      ticketKey: "CYC-657",
      documentId: "doc-1",
      path: "docs/spec.md",
      pinnedVersion: 2,
      latestVersion: 3,
      updatedAfterPin: true,
      pinnedBy: "u1",
      pinnedAt: "2026-12-10T10:00:00.000Z",
    },
    document: {
      id: "doc-1",
      projectKey: "infra.CYC",
      path: "docs/spec.md",
      createdBy: "u1",
      createdAt: "2026-12-10T09:00:00.000Z",
      latestVersion: 3,
    },
    version: {
      documentId: "doc-1",
      version: 2,
      size: 10,
      sha256: "abc123",
      contentType: "text/markdown",
      createdBy: "u1",
      sessionId: null,
      createdAt: "2026-12-10T09:30:00.000Z",
      via: "api",
    },
    encoding: "utf8" as const,
    content: "# Spec v2\n",
  };
  let nextResponse: Response | null = null;
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({ method, url, auth: headers.get("authorization") });
    if (nextResponse) {
      const res = nextResponse;
      nextResponse = null;
      return res;
    }
    return new Response(JSON.stringify(sampleResult), { status: 200 });
  }) as unknown as typeof fetch;

  const port = createGatewayTicketDocuments({
    baseUrl: "https://gw.example.com/",
    token: "tok-read",
    fetch: fakeFetch,
  });

  expect(await port.readTicketDocumentContent("infra.CYC", "CYC-657", "doc-1", 2)).toEqual(
    sampleResult,
  );
  expect(await port.readTicketDocumentContent("infra.CYC", "CYC-657", "doc-1")).toEqual(
    sampleResult,
  );
  expect(calls).toEqual([
    {
      method: "GET",
      url: "https://gw.example.com/v1/projects/infra.CYC/tickets/CYC-657/documents/doc-1/content?version=2",
      auth: "Bearer tok-read",
    },
    {
      method: "GET",
      url: "https://gw.example.com/v1/projects/infra.CYC/tickets/CYC-657/documents/doc-1/content",
      auth: "Bearer tok-read",
    },
  ]);

  await expect(port.readTicketDocumentContent("infra.CYC", "CYC-657", "doc-1", 0)).rejects.toThrow(
    "version must be a positive integer",
  );

  nextResponse = new Response(
    JSON.stringify({
      error: "version_not_found",
      message: "pinned version 9 not found for document doc-1",
    }),
    { status: 404 },
  );
  await expect(port.readTicketDocumentContent("infra.CYC", "CYC-657", "doc-1", 9)).rejects.toThrow(
    "pinned version 9 not found for document doc-1",
  );
});
