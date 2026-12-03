import { randomBytes } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { gitEnv } from "./git.ts";

const TIME_LIMIT_MS = 120_000;
const NAME_LIMIT = 64;
const NAME_PART = /^[A-Za-z0-9._-]+$/;

type Reason =
  | "not_a_repository"
  | "invalid_name"
  | "invalid_base"
  | "not_a_worktree"
  | "branch_exists"
  | "unsaved_changes"
  | "git_failed";

export class WorktreeError extends Error {
  constructor(
    readonly reason: Reason,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const git = async (dir: string, args: readonly string[], timeoutMs = TIME_LIMIT_MS) => {
  const child = Bun.spawn(["git", "-C", dir, "--no-pager", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: gitEnv(),
  });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, out, err };
  } finally {
    clearTimeout(timer);
  }
};

const must = async (dir: string, args: readonly string[]): Promise<string> => {
  const r = await git(dir, args);
  if (r.code !== 0)
    throw new WorktreeError("git_failed", `git ${args[0]} failed: ${r.err.trim()}`, {
      command: args[0],
    });
  return r.out;
};

export const mainCheckout = async (dir: string): Promise<string> => {
  const listed = await git(dir, ["worktree", "list", "--porcelain"]);
  const first = listed.out.split("\n").find((l) => l.startsWith("worktree "));
  if (listed.code !== 0 || first === undefined)
    throw new WorktreeError("not_a_repository", `${dir} is not in a git repository`);
  return first.slice(9);
};

export const checkName = (name: string): string => {
  const parts = name.split("/");
  if (
    !name ||
    name.length > NAME_LIMIT ||
    parts.some((p) => !NAME_PART.test(p) || p === "." || p === ".." || p.includes(".."))
  ) {
    const msg = `A worktree name is up to ${NAME_LIMIT} characters of letters, digits, ".", "_" and "-", in parts separated by "/"`;
    throw new WorktreeError("invalid_name", msg);
  }
  return name;
};

export const randomName = (): string => `wt-${randomBytes(4).toString("hex")}`;
export type Branches = { branches: string[]; current?: string; defaultBranch?: string };

export const listBranches = async (dir: string): Promise<Branches> => {
  const root = await mainCheckout(dir);
  const listed = await must(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
  const branches = listed.split("\n").filter((l) => l !== "");
  const [head, remote] = await Promise.all([
    git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    git(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]),
  ]);
  const rName = remote.code === 0 ? remote.out.trim().replace(/^origin\//, "") : undefined;
  const defaultBranch =
    rName === undefined ? undefined : branches.includes(rName) ? rName : remote.out.trim();
  return {
    branches,
    ...(head.code === 0 ? { current: head.out.trim() } : {}),
    ...(defaultBranch !== undefined ? { defaultBranch } : {}),
  };
};

export type Worktree = { root: string; path: string; branch?: string };

export const listWorktrees = async (dir: string): Promise<Worktree[]> => {
  const root = await mainCheckout(dir);
  const text = await must(root, ["worktree", "list", "--porcelain"]);
  const found: Worktree[] = [];
  for (const block of text.split("\n\n")) {
    let path: string | undefined;
    let branch: string | undefined;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice(9);
      else if (line.startsWith("branch refs/heads/")) branch = line.slice(18);
    }
    if (path !== undefined) found.push({ root, path, ...(branch !== undefined ? { branch } : {}) });
  }
  return found;
};

const baseOf = async (root: string, base: string | undefined): Promise<string> => {
  if (base !== undefined) {
    if (!base || base.startsWith("-") || /[\0\r\n]/.test(base))
      throw new WorktreeError("invalid_base", `Invalid base ref ${base}`);
    if ((await git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`])).code !== 0)
      throw new WorktreeError("invalid_base", `There is no branch ${base}`);
    return base;
  }
  const remote = await git(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  return remote.code === 0 ? remote.out.trim() : "HEAD";
};

export type Made = Worktree & { created: boolean };

export const createWorktree = async (
  dir: string,
  opts: { name?: string | undefined; base?: string | undefined; detach?: boolean | undefined } = {},
): Promise<Made> => {
  const root = await mainCheckout(dir);
  const name = checkName(opts.name ?? randomName());
  const path = join(root, ".agents", "worktree", name);
  if (
    await lstat(path).then(
      () => true,
      () => false,
    )
  ) {
    const known = (await listWorktrees(root)).find((t) => resolve(t.path) === resolve(path));
    if (!known) throw new WorktreeError("not_a_worktree", `${path} exists and is not a worktree`);
    return { ...known, created: false };
  }
  await mkdir(dirname(path), { recursive: true });
  if (opts.detach === true) {
    await must(root, ["worktree", "add", "--detach", path, await baseOf(root, opts.base)]);
    return { root, path, created: true };
  }
  const branch = `worktree-${name}`;
  if ((await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0) {
    if (opts.base !== undefined) {
      const msg = `The branch ${branch} already exists, so a worktree named ${name} cannot start from ${opts.base}. Pick another name, or delete the branch.`;
      throw new WorktreeError("branch_exists", msg);
    }
    await must(root, ["worktree", "add", path, branch]);
  } else {
    await must(root, [
      "worktree",
      "add",
      "--no-track",
      "-b",
      branch,
      path,
      await baseOf(root, opts.base),
    ]);
  }
  return { root, path, branch, created: true };
};

export const findWorktree = async (dir: string, path: string): Promise<Worktree> => {
  const wanted = resolve(dir, path);
  const found = (await listWorktrees(dir)).find((t) => resolve(t.path) === wanted);
  if (!found) throw new WorktreeError("not_a_worktree", `${path} is not in \`git worktree list\``);
  if (resolve(found.path) === resolve(found.root))
    throw new WorktreeError("not_a_worktree", `${path} is the main checkout, not a worktree`);
  return found;
};

export type Unsaved = { files: string[]; commits: string[] };

export const unsavedIn = async (tree: Worktree): Promise<Unsaved> => {
  const status = await must(tree.path, ["status", "--porcelain", "--untracked-files=all"]);
  const files = status
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => l.slice(3));
  if (tree.branch === undefined) return { files, commits: [] };
  const args = [
    "rev-list",
    "--oneline",
    `refs/heads/${tree.branch}`,
    "--not",
    `--exclude=${tree.branch}`,
    "--branches",
    "--remotes",
  ];
  const commits = (await must(tree.root, args)).split("\n").filter((l) => l !== "");
  return { files, commits };
};

export const removeWorktree = async (tree: Worktree, discardCommits = false): Promise<void> => {
  await must(tree.root, ["worktree", "remove", "--force", tree.path]);
  if (tree.branch !== undefined)
    await git(tree.root, ["branch", discardCommits ? "-D" : "-d", tree.branch]);
};
