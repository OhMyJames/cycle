import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type WorktreeContextParams,
  type WorktreeContextResultFor,
  type WorktreeGitParams,
  type WorktreeGitResultFor,
  worktreeContext,
  worktreeGit,
} from "@cycle/protocol";
import { Daemon } from "../src/index.ts";
import { createWorktree } from "../src/worktree.ts";
import { runWorktreeGit } from "../src/worktree-exec.ts";
import { connectClient } from "./client.ts";
import { fakeAgent } from "./fake-agent.ts";
import { daemonHarness, gitIn, tempDir } from "./support.ts";

let dir: string;
const open = daemonHarness<{ close(): unknown }>((made) => {
  dir = made;
});

const setupRepo = async () => {
  const { dir: raw, dispose } = await tempDir();
  open.push({ close: dispose });
  const repo = await realpath(raw);
  gitIn(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, ".gitignore"), "node_modules/\n");
  await writeFile(join(repo, "shared.txt"), "line1\nline2\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "initial");
  const baseSha = gitIn(repo, "rev-parse", "HEAD").trim();
  gitIn(repo, "update-ref", "refs/remotes/origin/main", baseSha);
  return { repo, baseSha };
};

const gitCall = <P extends WorktreeGitParams>(
  c: Awaited<ReturnType<typeof connectClient>>,
  params: P,
): Promise<WorktreeGitResultFor<P["op"]>> =>
  c.agent.request(worktreeGit.name as never, params as never) as Promise<
    WorktreeGitResultFor<P["op"]>
  >;

const contextCall = <P extends WorktreeContextParams>(
  c: Awaited<ReturnType<typeof connectClient>>,
  params: P,
): Promise<WorktreeContextResultFor<P["op"]>> =>
  c.agent.request(worktreeContext.name as never, params as never) as Promise<
    WorktreeContextResultFor<P["op"]>
  >;

test("_cycle/worktree/git supports queries, checkpoint, node_modules release, and remove with executor cleanup", async () => {
  const { repo, baseSha } = await setupRepo();
  const wt = await createWorktree(repo, { name: "auto/cyc-100", base: "refs/remotes/origin/main" });
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);

  const head = await gitCall(c, { op: "head", cwd: wt.path });
  expect(head).toEqual({ op: "head", ok: true, sha: baseSha });

  const has = await gitCall(c, { op: "has_commit", repoRoot: repo, sha: baseSha });
  expect(has).toEqual({ op: "has_commit", exists: true, refSha: baseSha, isAncestor: true });
  expect(await gitCall(c, { op: "has_commit", repoRoot: repo, sha: "0".repeat(40) })).toEqual({
    op: "has_commit",
    exists: false,
    refSha: baseSha,
  });

  // No-op checkpoint when clean.
  expect(await gitCall(c, { op: "checkpoint", cwd: wt.path, message: "noop" })).toEqual({
    op: "checkpoint",
    committed: false,
  });

  // Dirty status, snapshot, then checkpoint.
  await writeFile(join(wt.path, "feature.ts"), "export const x = 1;\n");
  const statusDirty = await gitCall(c, { op: "status", cwd: wt.path });
  expect(statusDirty).toMatchObject({ op: "status", ok: true });
  if (statusDirty.ok) expect(statusDirty.porcelain).toContain("feature.ts");
  const snap = await gitCall(c, { op: "snapshot", cwd: wt.path });
  expect(snap.snapshot).toContain(baseSha);
  expect(snap.snapshot).toContain("feature.ts");

  expect(await gitCall(c, { op: "checkpoint", cwd: wt.path, message: "feat: add x" })).toEqual({
    op: "checkpoint",
    committed: true,
  });

  expect(await gitCall(c, { op: "changed_files", cwd: wt.path, base: "origin/main" })).toEqual({
    op: "changed_files",
    files: ["feature.ts"],
  });
  expect(
    await gitCall(c, { op: "changed_files", cwd: wt.path, base: "origin/main", filter: "A" }),
  ).toEqual({ op: "changed_files", files: ["feature.ts"] });
  expect((await gitCall(c, { op: "diff", cwd: wt.path, base: "origin/main" })).output).toContain(
    "export const x = 1;",
  );
  expect((await gitCall(c, { op: "log", cwd: wt.path, base: "origin/main" })).output).toContain(
    "feat: add x",
  );
  expect(
    (await gitCall(c, { op: "commit_subjects", cwd: wt.path, base: "origin/main" })).output.trim(),
  ).toBe("feat: add x");

  const kb = await gitCall(c, { op: "free_kb", cwd: wt.path });
  expect(kb.freeKb).not.toBeNull();
  expect(kb.freeKb ?? 0).toBeGreaterThan(0);

  // node_modules_dirs & release_node_modules.
  await mkdir(join(wt.path, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(wt.path, "node_modules", "pkg", "index.js"), "");
  const nm = await gitCall(c, { op: "node_modules_dirs", cwd: wt.path });
  expect(nm).toEqual({ op: "node_modules_dirs", ok: true, dirs: ["node_modules"] });
  expect(
    await gitCall(c, { op: "release_node_modules", cwd: wt.path, dirs: ["node_modules"] }),
  ).toEqual({ op: "release_node_modules", ok: true });
  expect(existsSync(join(wt.path, "node_modules"))).toBe(false);

  // Reject releasing non-node_modules directory and symlinked node_modules.
  await expect(
    gitCall(c, { op: "release_node_modules", cwd: wt.path, dirs: ["feature.ts"] }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "invalid_path" } });
  const { dir: outsideNm, dispose: disposeOutsideNm } = await tempDir();
  open.push({ close: disposeOutsideNm });
  await symlink(outsideNm, join(wt.path, "node_modules"));
  await expect(
    gitCall(c, { op: "release_node_modules", cwd: wt.path, dirs: ["node_modules"] }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "invalid_path" } });
  expect(existsSync(outsideNm)).toBe(true);
  // Remove the test symlink before checking clean install / remove.
  await rm(join(wt.path, "node_modules"), { force: true });

  // install runs bun install in isolated executor-home.
  await writeFile(
    join(wt.path, "package.json"),
    JSON.stringify({ name: "wt-pkg", version: "0.0.0" }),
  );
  expect(await gitCall(c, { op: "install", cwd: wt.path, runKey: "install-100" })).toEqual({
    op: "install",
    ok: true,
  });
  expect(existsSync(join(dir, "executor-home", "install-100"))).toBe(true);

  // Dirty worktree refuses non-forced remove, then removes and cleans executor-home & executor-context.
  const staged = await contextCall(c, {
    op: "stage",
    scope: "scope-100",
    files: { "notes.md": "hi" },
  });
  const homeDir = join(dir, "executor-home", "run-100");
  await mkdir(homeDir, { recursive: true });
  await writeFile(join(wt.path, "uncommitted.txt"), "dirty");
  expect(
    await gitCall(c, {
      op: "remove",
      repoRoot: repo,
      worktree: wt.path,
      branches: ["worktree-auto/cyc-100"],
      runKey: "run-100",
      contextScope: "scope-100",
    }),
  ).toEqual({ op: "remove", status: "dirty" });
  expect(existsSync(staged.dir)).toBe(true);
  expect(existsSync(homeDir)).toBe(true);

  expect(
    await gitCall(c, {
      op: "remove",
      repoRoot: repo,
      worktree: wt.path,
      branches: ["worktree-auto/cyc-100"],
      force: true,
      runKey: "run-100",
      contextScope: "scope-100",
    }),
  ).toEqual({ op: "remove", status: "removed" });
  expect(existsSync(wt.path)).toBe(false);
  expect(existsSync(staged.dir)).toBe(false);
  expect(existsSync(homeDir)).toBe(false);
});

test("_cycle/worktree/git supports merge conflict helpers", async () => {
  const { repo } = await setupRepo();
  const wt = await createWorktree(repo, { name: "conflict-wt", base: "refs/remotes/origin/main" });
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);

  // Branch makes a conflicting edit to shared.txt.
  await writeFile(join(wt.path, "shared.txt"), "branch-line1\nline2\n");
  await gitCall(c, { op: "checkpoint", cwd: wt.path, message: "branch change" });
  const preMergeHead = await gitCall(c, { op: "head", cwd: wt.path });
  expect(preMergeHead.ok).toBe(true);
  const preMergeSha = preMergeHead.ok ? preMergeHead.sha : "";

  // Main advances with a conflicting edit to shared.txt.
  await writeFile(join(repo, "shared.txt"), "main-line1\nline2\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "main change");
  const mainSha = gitIn(repo, "rev-parse", "HEAD").trim();
  gitIn(repo, "update-ref", "refs/remotes/origin/main", mainSha);

  // conflict_probe detects shared.txt without touching working tree.
  expect(
    await gitCall(c, { op: "conflict_probe", cwd: wt.path, base: "refs/remotes/origin/main" }),
  ).toEqual({ op: "conflict_probe", files: ["shared.txt"] });

  expect(
    await gitCall(c, { op: "is_ancestor", cwd: wt.path, ref: "refs/remotes/origin/main" }),
  ).toEqual({ op: "is_ancestor", isAncestor: false });

  // merge_base starts conflicted merge.
  const merged = await gitCall(c, {
    op: "merge_base",
    cwd: wt.path,
    base: "refs/remotes/origin/main",
  });
  expect(merged.ok).toBe(false);

  expect(await gitCall(c, { op: "merge_state", cwd: wt.path })).toEqual({
    op: "merge_state",
    inProgress: true,
    unmergedFiles: ["shared.txt"],
  });

  expect(
    await gitCall(c, {
      op: "their_commits",
      cwd: wt.path,
      preMergeSha,
      base: "refs/remotes/origin/main",
      files: ["shared.txt"],
    }),
  ).toEqual({ op: "their_commits", subjects: ["main change"] });

  expect(await gitCall(c, { op: "conflict_markers", cwd: wt.path, files: ["shared.txt"] })).toEqual(
    { op: "conflict_markers", kind: "found", files: ["shared.txt"] },
  );

  // Resolve conflict, verify clean markers, stage, commit_merge.
  await writeFile(join(wt.path, "shared.txt"), "resolved-line1\nline2\n");
  expect(await gitCall(c, { op: "conflict_markers", cwd: wt.path, files: ["shared.txt"] })).toEqual(
    { op: "conflict_markers", kind: "clean" },
  );
  expect(await gitCall(c, { op: "stage", cwd: wt.path, files: ["shared.txt"] })).toEqual({
    op: "stage",
    ok: true,
  });
  expect(await gitCall(c, { op: "commit_merge", cwd: wt.path })).toEqual({
    op: "commit_merge",
    ok: true,
  });
  expect(await gitCall(c, { op: "merge_state", cwd: wt.path })).toEqual({
    op: "merge_state",
    inProgress: false,
    unmergedFiles: [],
  });
  expect(
    await gitCall(c, { op: "is_ancestor", cwd: wt.path, ref: "refs/remotes/origin/main" }),
  ).toEqual({ op: "is_ancestor", isAncestor: true });

  // Test abort_merge and reset_hard.
  expect(await gitCall(c, { op: "reset_hard", cwd: wt.path, sha: preMergeSha })).toEqual({
    op: "reset_hard",
    ok: true,
  });
  const afterReset = await gitCall(c, { op: "head", cwd: wt.path });
  expect(afterReset).toEqual({ op: "head", ok: true, sha: preMergeSha });
  await gitCall(c, { op: "merge_base", cwd: wt.path, base: "refs/remotes/origin/main" });
  expect(await gitCall(c, { op: "abort_merge", cwd: wt.path })).toEqual({
    op: "abort_merge",
    ok: true,
  });
  expect(await gitCall(c, { op: "merge_state", cwd: wt.path })).toEqual({
    op: "merge_state",
    inProgress: false,
    unmergedFiles: [],
  });
});

test("_cycle/worktree/git supports credential-free incremental import_bundle and export_bundle, and rejects tampered config", async () => {
  // Upstream "control plane" repo and separate "daemon" repo cloned from the same base.
  const { dir: rawControl, dispose: disposeControl } = await tempDir();
  const { dir: rawDaemonRepo, dispose: disposeDaemonRepo } = await tempDir();
  open.push({ close: disposeControl }, { close: disposeDaemonRepo });
  const control = await realpath(rawControl);
  const daemonRepo = await realpath(rawDaemonRepo);

  gitIn(control, "init", "-q", "-b", "main");
  await writeFile(join(control, "base.txt"), "v1\n");
  gitIn(control, "add", "-A");
  gitIn(control, "commit", "-q", "-m", "v1");
  const v1 = gitIn(control, "rev-parse", "HEAD").trim();

  // Seed daemonRepo with v1.
  gitIn(daemonRepo, "clone", "-q", control, ".");
  gitIn(daemonRepo, "update-ref", "refs/remotes/origin/main", v1);

  // Control plane advances to v2 and produces an incremental bundle v1..main.
  await writeFile(join(control, "base.txt"), "v2\n");
  gitIn(control, "add", "-A");
  gitIn(control, "commit", "-q", "-m", "v2");
  const v2 = gitIn(control, "rev-parse", "HEAD").trim();
  const bundlePath = join(control, "inc.bundle");
  gitIn(control, "bundle", "create", bundlePath, `${v1}..refs/heads/main`);
  const bundleBase64 = (await readFile(bundlePath)).toString("base64");

  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);

  // Daemon does not have v2 yet.
  expect(await gitCall(c, { op: "has_commit", repoRoot: daemonRepo, sha: v2 })).toEqual({
    op: "has_commit",
    exists: false,
    refSha: v1,
  });

  // Import incremental bundle into refs/remotes/origin/main.
  expect(
    await gitCall(c, {
      op: "import_bundle",
      repoRoot: daemonRepo,
      bundleBase64,
      refs: [{ src: "refs/heads/main", dst: "refs/remotes/origin/main" }],
    }),
  ).toEqual({ op: "import_bundle", updated: 1 });

  expect(await gitCall(c, { op: "has_commit", repoRoot: daemonRepo, sha: v2 })).toEqual({
    op: "has_commit",
    exists: true,
    refSha: v2,
    isAncestor: true,
  });

  // Zero-byte update when commit already exists.
  expect(
    await gitCall(c, {
      op: "import_bundle",
      repoRoot: daemonRepo,
      refs: [{ src: v2, dst: "refs/loop-pr/pr-42" }],
    }),
  ).toEqual({ op: "import_bundle", updated: 1 });
  expect(gitIn(daemonRepo, "rev-parse", "refs/loop-pr/pr-42").trim()).toBe(v2);

  // Create worktree from v2: zero-commit export_bundle returns empty bundleBase64.
  const wt = await createWorktree(daemonRepo, {
    name: "export-wt",
    base: "refs/remotes/origin/main",
  });
  const emptyExport = await gitCall(c, {
    op: "export_bundle",
    cwd: wt.path,
    baseRef: "refs/remotes/origin/main",
  });
  expect(emptyExport).toEqual({
    op: "export_bundle",
    headSha: v2,
    bundleBase64: "",
    changedFiles: [],
    commitSubjects: "",
  });

  // Commit a change and export_bundle back to control plane.
  await writeFile(join(wt.path, "added.txt"), "from daemon\n");
  await gitCall(c, { op: "checkpoint", cwd: wt.path, message: "feat: daemon work" });

  // Oversized bundle rejected with bundle_too_large (both export and import).
  await expect(
    runWorktreeGit(
      dir,
      { op: "export_bundle", cwd: wt.path, baseRef: "refs/remotes/origin/main" },
      { maxBundleBytes: 16 },
    ),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "bundle_too_large" } });
  await expect(
    runWorktreeGit(
      dir,
      {
        op: "import_bundle",
        repoRoot: daemonRepo,
        bundleBase64,
        refs: [{ src: "refs/heads/main", dst: "refs/remotes/origin/main" }],
      },
      { maxBundleBytes: 16 },
    ),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "bundle_too_large" } });

  const exported = await gitCall(c, {
    op: "export_bundle",
    cwd: wt.path,
    baseRef: "refs/remotes/origin/main",
  });
  expect(exported.changedFiles).toEqual(["added.txt"]);
  expect(exported.commitSubjects.trim()).toBe("feat: daemon work");
  expect(exported.bundleBase64.length).toBeGreaterThan(0);

  // Control plane verifies and unbundles exported bytes.
  const outBundle = join(control, "exported.bundle");
  await writeFile(outBundle, Buffer.from(exported.bundleBase64, "base64"));
  gitIn(control, "bundle", "verify", outBundle);
  const unbundled = gitIn(control, "bundle", "unbundle", outBundle).trim();
  expect(unbundled).toContain(exported.headSha);
  expect(gitIn(control, "show", `${exported.headSha}:added.txt`)).toBe("from daemon\n");

  // Invalid bundle bytes rejected with invalid_bundle.
  await expect(
    gitCall(c, {
      op: "import_bundle",
      repoRoot: daemonRepo,
      bundleBase64: Buffer.from("not a git bundle").toString("base64"),
      refs: [{ src: "refs/heads/main", dst: "refs/remotes/origin/main" }],
    }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "invalid_bundle" } });

  // Tampered .git/config rejected by export_bundle with config_tampered.
  const cfgPath = join(daemonRepo, ".git", "config");
  const originalCfg = await readFile(cfgPath, "utf8");
  await writeFile(cfgPath, `${originalCfg}\n[core]\n\tsshCommand = evil\n`);
  await expect(
    gitCall(c, { op: "export_bundle", cwd: wt.path, baseRef: "refs/remotes/origin/main" }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "config_tampered" } });
});

test("_cycle/worktree/context stages/cleans read-only files, reads text, checks paths, and blocks symlink escape", async () => {
  const { repo } = await setupRepo();
  const wt = await createWorktree(repo, { name: "ctx-wt" });
  const { dir: outside, dispose: disposeOutside } = await tempDir();
  open.push({ close: disposeOutside });
  await writeFile(join(outside, "secret.txt"), "top-secret\n");

  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);

  // Stage read-only files under <dataDir>/executor-context/<scope>/.
  const staged = await contextCall(c, {
    op: "stage",
    scope: "plan-42",
    files: {
      "CYC-1.md": "# Ticket 1\n",
      "nested/export.json": '{"ok":true}',
    },
  });
  expect(staged.dir).toBe(join(await realpath(dir), "executor-context", "plan-42"));
  expect(await readFile(join(staged.dir, "CYC-1.md"), "utf8")).toBe("# Ticket 1\n");
  expect(await readFile(join(staged.dir, "nested", "export.json"), "utf8")).toBe('{"ok":true}');
  expect((await stat(join(staged.dir, "CYC-1.md"))).mode & 0o222).toBe(0);

  // Re-staging same scope replaces stale files.
  await contextCall(c, {
    op: "stage",
    scope: "plan-42",
    files: { "CYC-2.md": "# Ticket 2\n" },
  });
  expect(existsSync(join(staged.dir, "CYC-1.md"))).toBe(false);
  expect(existsSync(join(staged.dir, "CYC-2.md"))).toBe(true);

  // Clean scope (idempotent).
  expect(await contextCall(c, { op: "clean", scope: "plan-42" })).toEqual({
    op: "clean",
    removed: true,
  });
  expect(await contextCall(c, { op: "clean", scope: "plan-42" })).toEqual({
    op: "clean",
    removed: false,
  });

  // read_text & truncation.
  await mkdir(join(wt.path, ".claude", "skills"), { recursive: true });
  await writeFile(join(wt.path, ".claude", "skills", "SKILL.md"), "abcdefghij");
  expect(
    await contextCall(c, {
      op: "read_text",
      cwd: wt.path,
      path: ".claude/skills/SKILL.md",
      maxBytes: 4,
    }),
  ).toEqual({ op: "read_text", content: "abcd", truncated: true });

  // Missing file -> not_found.
  await expect(
    contextCall(c, { op: "read_text", cwd: wt.path, path: "does-not-exist.txt" }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "not_found" } });

  // Symlink escape blocked in read_text and never treated as existing in check_paths.
  await symlink(join(outside, "secret.txt"), join(wt.path, "escape.txt"));
  await expect(
    contextCall(c, { op: "read_text", cwd: wt.path, path: "escape.txt" }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "invalid_path" } });

  expect(
    await contextCall(c, {
      op: "check_paths",
      cwd: wt.path,
      paths: [".", "./", "./.", ".//", "./shared.txt", "missing.txt", "escape.txt"],
    }),
  ).toEqual({
    op: "check_paths",
    exists: {
      ".": true,
      "./": true,
      "./.": true,
      ".//": true,
      "./shared.txt": true,
      "missing.txt": false,
      "escape.txt": false,
    },
  });

  // Main checkout rejected for read_text and check_paths.
  await expect(
    contextCall(c, { op: "read_text", cwd: repo, path: "shared.txt" }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "not_a_worktree" } });

  // FIFO at a worktree path is rejected immediately without hanging open().
  const fifoPath = join(wt.path, "named-pipe.txt");
  const mkfifo = Bun.spawnSync(["mkfifo", fifoPath]);
  expect(mkfifo.exitCode).toBe(0);
  await expect(
    contextCall(c, { op: "read_text", cwd: wt.path, path: "named-pipe.txt" }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "invalid_path" } });
}, 10_000);

test("_cycle/worktree/git stage returns ok:false on git add failure and remove refuses unrelated branches", async () => {
  const { repo } = await setupRepo();
  gitIn(repo, "branch", "feat/unrelated");
  const wt = await createWorktree(repo, { name: "auto/cyc-101", base: "refs/remotes/origin/main" });
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);

  // Staging a nonexistent path returns soft ok:false instead of throwing INTERNAL_ERROR.
  const staged = await gitCall(c, { op: "stage", cwd: wt.path, files: ["does-not-exist.ts"] });
  expect(staged).toMatchObject({ op: "stage", ok: false });

  // remove refuses to delete unrelated local branches (main, arbitrary branches, or another worktree's branch).
  const otherWt = await createWorktree(repo, {
    name: "human-feature",
    base: "refs/remotes/origin/main",
  });
  await writeFile(join(otherWt.path, "human.txt"), "unmerged human work\n");
  gitIn(otherWt.path, "add", "-A");
  gitIn(otherWt.path, "commit", "-q", "-m", "human commit");
  for (const forbidden of ["main", "feat/unrelated", "worktree-human-feature"]) {
    await expect(
      gitCall(c, {
        op: "remove",
        repoRoot: repo,
        worktree: wt.path,
        branches: [forbidden],
        force: true,
      }),
    ).rejects.toMatchObject({ code: -32602, data: { reason: "invalid_path" } });
  }
  expect(existsSync(wt.path)).toBe(true);
  expect(gitIn(repo, "branch", "--list", "feat/unrelated").trim()).toBe("feat/unrelated");
  expect(gitIn(repo, "branch", "--list", "worktree-human-feature").trim()).toContain(
    "worktree-human-feature",
  );
  expect(gitIn(repo, "branch", "--list", "main").trim()).toContain("main");

  // Removing with the worktree's own branch succeeds.
  expect(
    await gitCall(c, {
      op: "remove",
      repoRoot: repo,
      worktree: wt.path,
      branches: ["worktree-auto/cyc-101"],
      force: true,
    }),
  ).toEqual({ op: "remove", status: "removed" });
  expect(existsSync(wt.path)).toBe(false);
  expect(gitIn(repo, "branch", "--list", "worktree-auto/cyc-101").trim()).toBe("");
});

test("_cycle/worktree/git checks clean repo config on write ops and rejects merge.*.driver and core.attributesFile", async () => {
  const { repo, baseSha } = await setupRepo();
  const wt = await createWorktree(repo, {
    name: "auto/cyc-102",
    base: "refs/remotes/origin/main",
  });
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);

  const cfgPath = join(repo, ".git", "config");
  const originalCfg = await readFile(cfgPath, "utf8");
  await writeFile(join(wt.path, "edit.txt"), "hello\n");

  for (const malicious of [
    '\n[merge "evil"]\n\tdriver = /tmp/evil-merge %O %A %B\n',
    "\n[core]\n\tattributesFile = /tmp/evil-attributes\n",
    "\n[core]\n\tworktree = /tmp/evil-wt\n",
    "\n[commit]\n\tgpgsign = true\n",
    "\n[gpg]\n\tprogram = /tmp/evil-gpg\n",
    '\n[gpg "ssh"]\n\tprogram = /tmp/evil-ssh-gpg\n',
    '\n[filter "evil"]\n\tclean = /tmp/evil-clean\n',
  ]) {
    await writeFile(cfgPath, `${originalCfg}${malicious}`);
    for (const req of [
      { op: "has_commit", repoRoot: repo, sha: baseSha },
      { op: "snapshot", cwd: wt.path },
      { op: "status", cwd: wt.path },
      { op: "node_modules_dirs", cwd: wt.path },
      { op: "merge_state", cwd: wt.path },
      { op: "conflict_probe", cwd: wt.path, base: "refs/remotes/origin/main" },
      { op: "checkpoint", cwd: wt.path, message: "msg" },
      { op: "stage", cwd: wt.path, files: ["edit.txt"] },
      { op: "merge_base", cwd: wt.path, base: "refs/remotes/origin/main" },
      { op: "reset_hard", cwd: wt.path, sha: baseSha },
      { op: "commit_merge", cwd: wt.path },
    ] as WorktreeGitParams[]) {
      await expect(gitCall(c, req), `expected config_tampered for ${req.op}`).rejects.toMatchObject(
        { code: -32602, data: { reason: "config_tampered" } },
      );
    }
  }

  // Restore clean main config and verify worktree-local config.worktree tampering is also rejected on remove.
  await writeFile(cfgPath, originalCfg);
  const wtGitFile = await readFile(join(wt.path, ".git"), "utf8");
  const wtGitDir = /^gitdir:\s*(.+)$/m.exec(wtGitFile)?.[1]?.trim() ?? "";
  expect(wtGitDir).not.toBe("");
  await writeFile(join(wtGitDir, "config.worktree"), '[filter "evil"]\n\tclean = /tmp/evil\n');
  await expect(
    gitCall(c, {
      op: "remove",
      repoRoot: repo,
      worktree: wt.path,
      branches: ["worktree-auto/cyc-102"],
    }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "config_tampered" } });
});

test("_cycle/worktree/context stage rejects file/directory key collisions with invalid_path without clobbering existing scope", async () => {
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);

  const initial = await contextCall(c, {
    op: "stage",
    scope: "collide-scope",
    files: { "keep.md": "original" },
  });

  await expect(
    contextCall(c, {
      op: "stage",
      scope: "collide-scope",
      files: { a: "file-a", "a/b": "file-b" },
    }),
  ).rejects.toMatchObject({ code: -32602, data: { reason: "invalid_path" } });

  // Existing scope files remain intact (not half-written or wiped).
  expect(await readFile(join(initial.dir, "keep.md"), "utf8")).toBe("original");
});

test("_cycle/worktree/git preserves head and reports truncated flag without partial paths when git output exceeds limit", async () => {
  const { repo } = await setupRepo();
  const wt = await createWorktree(repo, {
    name: "auto/cyc-103",
    base: "refs/remotes/origin/main",
  });
  for (let i = 0; i < 12; i += 1) {
    await writeFile(join(wt.path, `file-${String(i).padStart(2, "0")}.txt`), `content-${i}\n`);
  }
  await runWorktreeGit(dir, { op: "checkpoint", cwd: wt.path, message: "feat: many files" });

  // Small maxGitOutputChars triggers truncation on changed_files and diff.
  const changed = await runWorktreeGit(
    dir,
    { op: "changed_files", cwd: wt.path, base: "origin/main" },
    { maxGitOutputChars: 45 },
  );
  expect(changed.op).toBe("changed_files");
  if (changed.op === "changed_files") {
    expect(changed.truncated).toBe(true);
    // Must keep the beginning of the list and drop any partial trailing line.
    expect(changed.files[0]).toBe("file-00.txt");
    expect(changed.files.every((f) => /^file-\d\d\.txt$/.test(f))).toBe(true);
    expect(changed.files.length).toBeLessThan(12);
  }

  const diff = await runWorktreeGit(
    dir,
    { op: "diff", cwd: wt.path, base: "origin/main" },
    { maxGitOutputChars: 80 },
  );
  expect(diff.op).toBe("diff");
  if (diff.op === "diff") {
    expect(diff.truncated).toBe(true);
    expect(diff.output.startsWith("diff --git a/file-00.txt")).toBe(true);
  }

  // Missing base ref must return a structured not_found RPC error instead of empty output.
  for (const op of ["diff", "changed_files", "log", "commit_subjects"] as const) {
    await expect(
      runWorktreeGit(dir, { op, cwd: wt.path, base: "origin/missing-base-ref" }),
    ).rejects.toMatchObject({ code: -32602, data: { reason: "not_found" } });
  }
});

test("internal git and install homes are isolated outside executor-home so client runKeys cannot collide or delete them", async () => {
  const { repo } = await setupRepo();
  const wt = await createWorktree(repo, {
    name: "auto/cyc-104",
    base: "refs/remotes/origin/main",
  });
  // Trigger internal git home creation.
  expect(await runWorktreeGit(dir, { op: "head", cwd: wt.path })).toMatchObject({
    op: "head",
    ok: true,
  });
  const internalGitHome = join(dir, "executor-internal", "git-home");
  expect(existsSync(internalGitHome)).toBe(true);
  expect(existsSync(join(dir, "executor-home", "_git"))).toBe(false);

  // Removing a worktree with runKey="_git" must not delete the daemon's internal git home.
  expect(
    await runWorktreeGit(dir, {
      op: "remove",
      repoRoot: repo,
      worktree: wt.path,
      branches: ["worktree-auto/cyc-104"],
      runKey: "_git",
      force: true,
    }),
  ).toEqual({ op: "remove", status: "removed" });
  expect(existsSync(internalGitHome)).toBe(true);
});
