import { expect, test } from "bun:test";
import {
  CapabilitiesSchema,
  WORKTREE_BUNDLE_MAX_BYTES,
  WORKTREE_CONTEXT_MAX_BYTES,
  WORKTREE_EXEC_REASONS,
  WORKTREE_READ_TEXT_MAX_BYTES,
  WorktreeRequestSchema,
  WorktreeResultSchema,
  worktreeContext,
  worktreeGit,
  worktreeVerify,
} from "../src/index.ts";

test("capabilities carry worktreeExec, and an old daemon omits it", () => {
  expect(CapabilitiesSchema.shape.worktreeExec.parse(true)).toBe(true);
  expect(CapabilitiesSchema.shape.worktreeExec.parse(undefined)).toBeUndefined();
});

test("capabilities carry worktreeExecPrograms, and an old daemon omits it", () => {
  expect(CapabilitiesSchema.shape.worktreeExecPrograms.parse(true)).toBe(true);
  expect(CapabilitiesSchema.shape.worktreeExecPrograms.parse(undefined)).toBeUndefined();
});

test("_cycle/worktree/git install takes an optional argv, checked as a verify argv", () => {
  const cwd = "/repo/.cycle/worktrees/wt";
  const parse = (params: unknown) => worktreeGit.params.safeParse(params).success;
  expect(parse({ op: "install", cwd })).toBe(true);
  expect(parse({ op: "install", cwd, argv: ["uv", "sync", "--frozen"] })).toBe(true);
  expect(parse({ op: "install", cwd, argv: [] })).toBe(false);
  expect(parse({ op: "install", cwd, argv: [""] })).toBe(false);
  expect(parse({ op: "install", cwd, argv: Array.from({ length: 129 }, () => "x") })).toBe(false);
});

test("WorktreeRequestSchema accepts optional detach and commit SHA base", () => {
  const sha = "a".repeat(40);
  expect(WorktreeRequestSchema.parse({ base: sha, name: "plan-1", detach: true })).toEqual({
    base: sha,
    name: "plan-1",
    detach: true,
  });
  expect(WorktreeRequestSchema.parse({})).toEqual({});
  expect(WorktreeRequestSchema.safeParse({ detach: "yes" }).success).toBe(false);
});

test("WorktreeResultSchema parses branch and detached worktree results", () => {
  expect(
    WorktreeResultSchema.parse({
      path: "/repo/.agents/worktree/auto/cyc-594",
      branch: "worktree-auto/cyc-594",
    }),
  ).toEqual({
    path: "/repo/.agents/worktree/auto/cyc-594",
    branch: "worktree-auto/cyc-594",
  });
  expect(WorktreeResultSchema.parse({ path: "/repo/.agents/worktree/plan-1" })).toEqual({
    path: "/repo/.agents/worktree/plan-1",
  });
  expect(WorktreeResultSchema.safeParse({ path: "" }).success).toBe(false);
  expect(WorktreeResultSchema.safeParse({ path: "/wt", branch: "" }).success).toBe(false);
});

test("worktree methods live under _cycle/worktree/ and expose error reasons", () => {
  expect(worktreeVerify.name).toBe("_cycle/worktree/verify");
  expect(worktreeGit.name).toBe("_cycle/worktree/git");
  expect(worktreeContext.name).toBe("_cycle/worktree/context");
  expect(WORKTREE_EXEC_REASONS).toContain("command_not_allowed");
  expect(WORKTREE_EXEC_REASONS).toContain("bundle_too_large");
  expect(WORKTREE_EXEC_REASONS).toContain("config_tampered");
  expect(WORKTREE_BUNDLE_MAX_BYTES).toBe(32 * 1024 * 1024);
  expect(WORKTREE_CONTEXT_MAX_BYTES).toBeGreaterThan(0);
  expect(WORKTREE_READ_TEXT_MAX_BYTES).toBeGreaterThan(0);
});

test("_cycle/worktree/verify validates argv, runKey, timeoutMs, and result", () => {
  const valid = {
    cwd: "/repo/.agents/worktree/auto/cyc-594",
    runKey: "CYC-594",
    argv: ["bun", "test", "./packages/protocol/test"] as [string, ...string[]],
    timeoutMs: 60_000,
  };
  expect(worktreeVerify.params.parse(valid)).toEqual(valid);
  // 240 minutes matches Loop's TuningSchema.commandTimeoutMinutes max.
  expect(worktreeVerify.params.parse({ ...valid, timeoutMs: 240 * 60_000 }).timeoutMs).toBe(
    240 * 60_000,
  );
  expect(worktreeVerify.result.parse({ code: 0, output: "ok", timedOut: false })).toEqual({
    code: 0,
    output: "ok",
    timedOut: false,
  });

  for (const bad of [
    { ...valid, argv: [] },
    { ...valid, argv: [""] },
    { ...valid, runKey: "" },
    { ...valid, runKey: "../escape" },
    { ...valid, runKey: ".." },
    { ...valid, runKey: "a/b" },
    { ...valid, runKey: "x".repeat(65) },
    { ...valid, timeoutMs: 0 },
    { ...valid, timeoutMs: -10 },
    { ...valid, timeoutMs: 240 * 60_000 + 1 },
    { ...valid, cwd: "" },
  ]) {
    expect(worktreeVerify.params.safeParse(bad).success).toBe(false);
  }
});

test("_cycle/worktree/git validates all query, maintenance, conflict, and bundle ops", () => {
  const cwd = "/repo/.agents/worktree/auto/cyc-594";
  const repoRoot = "/repo";
  const sha = "0123456789abcdef0123456789abcdef01234567";

  const cases: Array<{ params: unknown; result: unknown }> = [
    { params: { op: "head", cwd }, result: { op: "head", ok: true, sha } },
    { params: { op: "head", cwd }, result: { op: "head", ok: false, error: "bad" } },
    { params: { op: "diff", cwd, base: "origin/main" }, result: { op: "diff", output: "diff" } },
    {
      params: { op: "changed_files", cwd, base: "origin/main", filter: "ACMR" },
      result: { op: "changed_files", files: ["a.ts"] },
    },
    { params: { op: "log", cwd, base: "origin/main" }, result: { op: "log", output: "abc msg" } },
    {
      params: { op: "commit_subjects", cwd, base: "origin/main" },
      result: { op: "commit_subjects", output: "feat: x" },
    },
    { params: { op: "snapshot", cwd }, result: { op: "snapshot", snapshot: `${sha}\n` } },
    { params: { op: "status", cwd }, result: { op: "status", ok: true, porcelain: "" } },
    { params: { op: "free_kb", cwd }, result: { op: "free_kb", freeKb: 1024 } },
    { params: { op: "free_kb", cwd }, result: { op: "free_kb", freeKb: null } },
    {
      params: { op: "node_modules_dirs", cwd },
      result: { op: "node_modules_dirs", ok: true, dirs: ["node_modules"] },
    },
    {
      params: { op: "node_modules_dirs", cwd },
      result: { op: "node_modules_dirs", ok: false, reason: "dirty" },
    },
    {
      params: { op: "has_commit", repoRoot, sha, ref: "refs/remotes/origin/main" },
      result: { op: "has_commit", exists: true, refSha: sha },
    },
    {
      params: { op: "install", cwd, runKey: "CYC-594" },
      result: { op: "install", ok: true },
    },
    {
      params: {
        op: "release_node_modules",
        cwd,
        dirs: ["node_modules", "apps/daemon/node_modules"],
      },
      result: { op: "release_node_modules", ok: true },
    },
    {
      params: { op: "checkpoint", cwd, message: "checkpoint (auto-loop)" },
      result: { op: "checkpoint", committed: true },
    },
    {
      params: {
        op: "remove",
        repoRoot,
        worktree: cwd,
        branches: ["worktree-auto/cyc-594"],
        force: false,
        runKey: "CYC-594",
        contextScope: "plan-1",
      },
      result: { op: "remove", status: "removed" },
    },
    {
      params: { op: "merge_state", cwd },
      result: { op: "merge_state", inProgress: true, unmergedFiles: ["a.ts"] },
    },
    {
      params: { op: "merge_base", cwd, base: "origin/main" },
      result: { op: "merge_base", ok: true },
    },
    { params: { op: "abort_merge", cwd }, result: { op: "abort_merge", ok: true } },
    { params: { op: "reset_hard", cwd, sha }, result: { op: "reset_hard", ok: true } },
    {
      params: { op: "is_ancestor", cwd, ref: "origin/main" },
      result: { op: "is_ancestor", isAncestor: true },
    },
    {
      params: { op: "their_commits", cwd, preMergeSha: sha, base: "origin/main", files: ["a.ts"] },
      result: { op: "their_commits", subjects: ["fix: base"] },
    },
    {
      params: { op: "conflict_markers", cwd, files: ["a.ts"] },
      result: { op: "conflict_markers", kind: "clean" },
    },
    {
      params: { op: "conflict_markers", cwd, files: ["a.ts"] },
      result: { op: "conflict_markers", kind: "found", files: ["a.ts"] },
    },
    {
      params: { op: "stage", cwd, files: ["a.ts"] },
      result: { op: "stage", ok: true },
    },
    {
      params: { op: "stage", cwd, files: ["a.ts"], timeoutMs: 240 * 60_000 },
      result: { op: "stage", ok: false, error: "git add failed" },
    },
    { params: { op: "commit_merge", cwd }, result: { op: "commit_merge", ok: true } },
    {
      params: { op: "conflict_probe", cwd, base: "origin/main" },
      result: { op: "conflict_probe", files: [] },
    },
    {
      params: {
        op: "import_bundle",
        repoRoot,
        bundleBase64: "AAAA",
        refs: [{ src: "refs/remotes/origin/main", dst: "refs/remotes/origin/main" }],
      },
      result: { op: "import_bundle", updated: 1 },
    },
    {
      // Zero-byte ref update when daemon already holds the commit.
      params: {
        op: "import_bundle",
        repoRoot,
        refs: [{ src: sha, dst: "refs/loop-pr/pr-42" }],
      },
      result: { op: "import_bundle", updated: 1 },
    },
    {
      params: { op: "export_bundle", cwd, baseRef: "origin/main" },
      result: {
        op: "export_bundle",
        headSha: sha,
        bundleBase64: "AAAA",
        changedFiles: ["a.ts"],
        commitSubjects: "feat: x\n",
      },
    },
  ];

  for (const c of cases) {
    expect(worktreeGit.params.safeParse(c.params).success).toBe(true);
    expect(worktreeGit.result.safeParse(c.result).success).toBe(true);
  }
});

test("_cycle/worktree/git rejects option injection, path traversal, and unmanaged ref destinations", () => {
  const cwd = "/repo/.agents/worktree/auto/cyc-594";
  const repoRoot = "/repo";

  for (const bad of [
    { op: "diff", cwd, base: "--upload-pack=evil" },
    { op: "changed_files", cwd, base: "origin/main", filter: "--exec" },
    { op: "stage", cwd, files: [] },
    { op: "stage", cwd, files: ["../outside.ts"] },
    { op: "stage", cwd, files: ["/abs/path.ts"] },
    { op: "release_node_modules", cwd, dirs: ["../node_modules"] },
    { op: "remove", repoRoot, worktree: cwd, branches: [], runKey: "../bad" },
    { op: "import_bundle", repoRoot, refs: [] },
    {
      op: "import_bundle",
      repoRoot,
      refs: [{ src: "HEAD", dst: "refs/heads/main" }],
    },
    {
      op: "import_bundle",
      repoRoot,
      refs: [{ src: "HEAD", dst: "refs/remotes/origin/../heads/main" }],
    },
    { op: "push", cwd, branch: "main" },
  ]) {
    expect(worktreeGit.params.safeParse(bad).success).toBe(false);
  }
});

test("_cycle/worktree/context validates stage, clean, read_text, and check_paths", () => {
  const cwd = "/repo/.agents/worktree/plan-1";

  expect(
    worktreeContext.params.parse({
      op: "stage",
      scope: "plan-1",
      files: { "CYC-1.md": "# Title", "events/CYC-1.json": "[]" },
    }),
  ).toEqual({
    op: "stage",
    scope: "plan-1",
    files: { "CYC-1.md": "# Title", "events/CYC-1.json": "[]" },
  });
  expect(
    worktreeContext.result.parse({ op: "stage", dir: "/data/executor-context/plan-1" }),
  ).toEqual({
    op: "stage",
    dir: "/data/executor-context/plan-1",
  });

  expect(worktreeContext.params.parse({ op: "clean", scope: "plan-1" })).toEqual({
    op: "clean",
    scope: "plan-1",
  });
  expect(worktreeContext.result.parse({ op: "clean", removed: true })).toEqual({
    op: "clean",
    removed: true,
  });

  expect(
    worktreeContext.params.parse({
      op: "read_text",
      cwd,
      path: ".claude/skills/cycle-workflow/SKILL.md",
    }),
  ).toEqual({
    op: "read_text",
    cwd,
    path: ".claude/skills/cycle-workflow/SKILL.md",
  });
  expect(
    worktreeContext.result.parse({ op: "read_text", content: "# Rules", truncated: false }),
  ).toEqual({ op: "read_text", content: "# Rules", truncated: false });

  expect(
    worktreeContext.params.parse({
      op: "check_paths",
      cwd,
      paths: [
        ".",
        "./",
        "./.",
        ".//",
        "./packages/protocol/test/protocol.test.ts",
        "packages/client/src/client.ts",
      ],
    }),
  ).toEqual({
    op: "check_paths",
    cwd,
    paths: [
      ".",
      "./",
      "./.",
      ".//",
      "./packages/protocol/test/protocol.test.ts",
      "packages/client/src/client.ts",
    ],
  });
  expect(
    worktreeContext.result.parse({
      op: "check_paths",
      exists: { "./packages/protocol/test/protocol.test.ts": true },
    }),
  ).toEqual({
    op: "check_paths",
    exists: { "./packages/protocol/test/protocol.test.ts": true },
  });

  for (const bad of [
    { op: "stage", scope: "../escape", files: { "a.md": "x" } },
    { op: "stage", scope: "plan-1", files: { "../evil.md": "x" } },
    { op: "stage", scope: "plan-1", files: { "/abs.md": "x" } },
    { op: "stage", scope: "plan-1", files: { "a/./b.md": "x" } },
    { op: "stage", scope: "plan-1", files: { "a\\b.md": "x" } },
    {
      op: "stage",
      scope: "plan-1",
      files: { "big.txt": "a".repeat(WORKTREE_CONTEXT_MAX_BYTES + 1) },
    },
    { op: "clean", scope: ".." },
    { op: "read_text", cwd, path: "../secret" },
    { op: "read_text", cwd, path: "/etc/passwd" },
    { op: "read_text", cwd, path: "a.txt", maxBytes: WORKTREE_READ_TEXT_MAX_BYTES + 1 },
    { op: "check_paths", cwd, paths: ["../escape"] },
    { op: "check_paths", cwd, paths: ["/etc/passwd"] },
  ]) {
    expect(worktreeContext.params.safeParse(bad).success).toBe(false);
  }
});

test("verify and install take a Project's env, uv's, pip's and PYTHONDONTWRITEBYTECODE only", () => {
  const cwd = "/repo/.cycle/worktrees/wt";
  const verify = (env: unknown) =>
    worktreeVerify.params.safeParse({ cwd, runKey: "HUB-1", argv: ["uv"], timeoutMs: 1000, env })
      .success;
  const install = (env: unknown) =>
    worktreeGit.params.safeParse({ op: "install", cwd, env }).success;
  const ok = {
    PYTHONDONTWRITEBYTECODE: "1",
    UV_INDEX_URL: "https://m.example/simple",
    PIP_NO_INPUT: "1",
  };
  expect(verify(ok)).toBe(true);
  expect(install(ok)).toBe(true);
  expect(verify(undefined)).toBe(true);
  for (const bad of [
    { HOME: "/x" },
    { PATH: "/x" },
    { LD_PRELOAD: "/x.so" },
    { uv_index_url: "x" },
    { UV_: "x" },
    { PYTHONPATH: "/x" },
    { UV_INDEX_URL: "a\u0000b" },
  ]) {
    expect([bad, verify(bad)]).toEqual([bad, false]);
    expect([bad, install(bad)]).toEqual([bad, false]);
  }
  expect(WORKTREE_EXEC_REASONS).toContain("env_not_allowed");
});
