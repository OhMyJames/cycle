import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitAccess, toolchainCaches, WORKSPACE_NETWORK, workspaceProfile } from "../src/sandbox.ts";
import { modes, turnPolicy } from "../src/settings.ts";

async function repository() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cycle-codex-sandbox-")));
  const common = join(root, "repo", ".git");
  const gitDir = join(common, "worktrees", "wt");
  const worktree = join(root, "repo", ".agents", "worktree", "wt");
  await mkdir(join(common, "hooks"), { recursive: true });
  await mkdir(gitDir, { recursive: true });
  await mkdir(worktree, { recursive: true });
  await writeFile(join(common, "config"), "[core]\n");
  await writeFile(join(gitDir, "commondir"), "../..\n");
  await writeFile(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  return { root, common, gitDir, worktree };
}

test("in a managed worktree the git metadata outside it is writable, except what runs code or changes what git trusts", async () => {
  const { root, common, gitDir, worktree } = await repository();
  try {
    expect(gitAccess(worktree)).toEqual({
      [common]: "write",
      [gitDir]: "write",
      [join(common, "hooks")]: "read",
      [join(common, "config")]: "read",
    });
    await writeFile(join(gitDir, "config.worktree"), "");
    expect(gitAccess(worktree)[join(gitDir, "config.worktree")]).toBe("read");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("in a plain checkout `.git` itself is writable with the same guards, and a folder without git gets nothing", async () => {
  const { root, common } = await repository();
  try {
    const checkout = join(root, "repo");
    expect(gitAccess(checkout)).toEqual({
      [common]: "write",
      [join(common, "hooks")]: "read",
      [join(common, "config")]: "read",
    });
    expect(gitAccess(join(root, "nowhere"))).toEqual({});
    await mkdir(join(root, "plain"));
    expect(gitAccess(join(root, "plain"))).toEqual({});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a `.git` file that points nowhere, or at a symlink out of the way, gives nothing rather than throwing", async () => {
  const { root, worktree } = await repository();
  try {
    await writeFile(join(worktree, ".git"), "gitdir: /does/not/exist\n");
    expect(gitAccess(worktree)).toEqual({});
    await writeFile(join(worktree, ".git"), "not a pointer\n");
    expect(gitAccess(worktree)).toEqual({});
    const link = join(root, "linked");
    await symlink(join(root, "repo"), link);
    expect(Object.keys(gitAccess(link)).every((path) => path.startsWith(root))).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("only the package caches that exist are unlocked, and only under an absolute home", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cycle-codex-home-")));
  try {
    expect(toolchainCaches(root)).toEqual([]);
    await mkdir(join(root, ".bun", "install", "cache"), { recursive: true });
    expect(toolchainCaches(root)).toEqual([join(root, ".bun", "install", "cache")]);
    expect(toolchainCaches("relative")).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the profile denies last, so a denied file stays denied wherever the other entries put it", async () => {
  const { root, common, worktree } = await repository();
  try {
    const secret = join(common, "hooks", "secrets.env");
    const profile = workspaceProfile({
      cwd: worktree,
      home: root,
      additionalDirectories: [join(root, "extra")],
      denyRead: [secret, "relative"],
      platform: "darwin",
    });
    expect(profile.extends).toBe(":workspace");
    expect(profile.filesystem[join(root, "extra")]).toBe("write");
    expect(profile.filesystem[secret]).toBe("none");
    expect(Object.keys(profile.filesystem).at(-1)).toBe(secret);
    expect(profile.filesystem).not.toHaveProperty("relative");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("what the workspace modes allow is one decision: the profile and the turn-level sandbox agree on the network", () => {
  const profile = workspaceProfile({
    cwd: "/nowhere",
    home: "/nowhere",
    additionalDirectories: [],
    denyRead: [],
  });
  expect(profile.network.enabled).toBe(WORKSPACE_NETWORK);
  for (const { value } of modes) {
    const { sandboxPolicy } = turnPolicy(value);
    if (sandboxPolicy.type === "workspaceWrite")
      expect(sandboxPolicy.networkAccess).toBe(profile.network.enabled);
    // Read only never has the network, whatever the profile says: it does not run in the profile.
    if (sandboxPolicy.type === "readOnly") expect(sandboxPolicy.networkAccess).toBe(false);
  }
});
