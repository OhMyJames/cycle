import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/**
 * What Cycle's sandbox is, in one place. A session's commands are the work Cycle exists for: they install packages,
 * commit in a managed git worktree, fetch and push, and start the servers they test. Codex's built-in `:workspace`
 * profile is a sandbox for one checkout with no network, so each of those used to fail inside it. The thread's
 * permission profile is built from this alone, and the turn-level fallback (settings.ts) reads the same network
 * decision, so the two cannot drift apart.
 */

/** Whether commands in the workspace modes may use the network (DNS, HTTPS, SSH, and loopback). */
export const WORKSPACE_NETWORK = true;

export type FileAccess = "write" | "read" | "none";
export type SandboxProfile = {
  extends: ":workspace";
  network: { enabled: boolean };
  filesystem: Record<string, FileAccess>;
};

/**
 * Subdirectories under `<cwd>/.agents` that Cycle owns for agent work (managed git worktrees from CYC-273 and agent
 * decision notes). Codex 0.171.0 marks `<cwd>/.agents` read-only in `:workspace`; unlocking only these two keeps
 * `.agents/skills`, `.git`, `.codex`, and `.aws` protected.
 */
const CYCLE_AGENTS_WRITABLE = ["worktree", "notes"] as const;

/** Package-manager caches under HOME that installs write to. Only those that exist are unlocked. */
const TOOLCHAIN_CACHES = [join(".bun", "install", "cache")] as const;

const realDirectory = (path: string): string | undefined => {
  try {
    const real = realpathSync(path);
    return lstatSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
};

export function cycleWritableSubpaths(cwd: string): string[] {
  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    return [];
  }
  const agentsDir = join(realCwd, ".agents");
  try {
    if (!lstatSync(agentsDir).isDirectory()) return [];
  } catch {
    return [];
  }
  const writable: string[] = [];
  for (const sub of CYCLE_AGENTS_WRITABLE) {
    const target = join(agentsDir, sub);
    try {
      // Never unlock a symlink or regular file: a symlink inside `.agents` could point outside the workspace, and
      // Codex's Seatbelt sandbox refuses symlinked writable roots anyway.
      if (!lstatSync(target).isDirectory()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue;
    }
    writable.push(target);
  }
  return writable;
}

/**
 * The git metadata a commit, branch, fetch or push writes. In a managed worktree `<cwd>/.git` is a file pointing at
 * `<repo>/.git/worktrees/<name>`, outside the workspace, and the objects and refs are in `<repo>/.git`: `:workspace`
 * leaves all of that read-only, so no commit worked. They are writable here, except what runs code or changes what
 * git trusts, which stay read-only: `hooks`, `config`, and a worktree's `config.worktree`.
 */
export function gitAccess(cwd: string): Record<string, FileAccess> {
  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    return {};
  }
  const dotGit = join(realCwd, ".git");
  let gitDir: string | undefined;
  try {
    const entry = lstatSync(dotGit);
    if (entry.isDirectory()) gitDir = dotGit;
    else if (entry.isFile()) {
      const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
      if (pointer) gitDir = realDirectory(resolve(realCwd, pointer));
    }
  } catch {
    return {};
  }
  if (gitDir === undefined) return {};
  let common = gitDir;
  try {
    const pointer = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    common = realDirectory(resolve(gitDir, pointer)) ?? gitDir;
  } catch {
    // No `commondir`: this is the repository itself.
  }
  const access: Record<string, FileAccess> = { [common]: "write" };
  if (gitDir !== common) access[gitDir] = "write";
  // After the writes, so that they stand: the most specific entry wins.
  for (const guarded of [
    join(common, "hooks"),
    join(common, "config"),
    join(gitDir, "config.worktree"),
  ])
    if (existsSync(guarded)) access[guarded] = "read";
  return access;
}

/** Caches an install writes to, under `home`. */
export function toolchainCaches(home: string): string[] {
  if (!isAbsolute(home)) return [];
  return TOOLCHAIN_CACHES.flatMap((relative) => {
    const real = realDirectory(join(home, relative));
    return real === undefined ? [] : [real];
  });
}

/**
 * Absolute paths to deny reading in Codex's permission profile. On Linux, bubblewrap implements `"none"` by
 * bind-mounting `/dev/null` onto the path, which creates a 0-byte stub file on the host when the target does not exist
 * yet (breaking later loads of `providers.json` with `Unexpected EOF`), so only existing paths are passed there. macOS
 * Seatbelt matches path strings without touching the filesystem.
 */
export function effectiveDenyRead(
  paths: readonly string[] | undefined,
  platform: NodeJS.Platform = process.platform,
): string[] {
  return (paths ?? []).filter(
    (path) => isAbsolute(path) && (platform !== "linux" || existsSync(path)),
  );
}

/**
 * The permission profile every workspace-write session runs in: Codex's `:workspace`, plus what its commands need.
 * Built the same for every session, so what a mode allows does not depend on which paths happened to exist.
 */
export function workspaceProfile(input: {
  cwd: string;
  home: string;
  additionalDirectories: readonly string[];
  denyRead: readonly string[] | undefined;
  platform?: NodeJS.Platform;
}): SandboxProfile {
  const filesystem: Record<string, FileAccess> = {};
  for (const path of input.additionalDirectories) filesystem[path] = "write";
  for (const path of cycleWritableSubpaths(input.cwd)) filesystem[path] = "write";
  for (const path of toolchainCaches(input.home)) filesystem[path] = "write";
  Object.assign(filesystem, gitAccess(input.cwd));
  // Last, so denials always win.
  for (const path of effectiveDenyRead(input.denyRead, input.platform)) filesystem[path] = "none";
  return { extends: ":workspace", network: { enabled: WORKSPACE_NETWORK }, filesystem };
}
