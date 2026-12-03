import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const WORKSPACE_NETWORK = true;
export type FileAccess = "write" | "read" | "none";
export type SandboxProfile = {
  extends: ":workspace";
  network: { enabled: boolean };
  filesystem: Record<string, FileAccess>;
};

const realDir = (path: string): string | undefined => {
  try {
    const r = realpathSync(path);
    return lstatSync(r).isDirectory() ? r : undefined;
  } catch {
    return undefined;
  }
};

export function cycleWritableSubpaths(cwd: string): string[] {
  const realCwd = realDir(cwd);
  if (!realCwd) return [];
  const agentsDir = join(realCwd, ".agents");
  try {
    if (!lstatSync(agentsDir).isDirectory()) return [];
  } catch {
    return [];
  }
  return ["worktree", "notes"].flatMap((sub) => {
    const target = join(agentsDir, sub);
    try {
      return lstatSync(target).isDirectory() ? [target] : [];
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" ? [target] : [];
    }
  });
}

export function gitAccess(cwd: string): Record<string, FileAccess> {
  const realCwd = realDir(cwd);
  if (!realCwd) return {};
  const dotGit = join(realCwd, ".git");
  let gitDir: string | undefined;
  try {
    const st = lstatSync(dotGit);
    if (st.isDirectory()) gitDir = dotGit;
    else if (st.isFile()) {
      const ptr = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
      if (ptr) gitDir = realDir(resolve(realCwd, ptr));
    }
  } catch {
    return {};
  }
  if (!gitDir) return {};
  let common = gitDir;
  try {
    common =
      realDir(resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim())) ?? gitDir;
  } catch {}
  const access: Record<string, FileAccess> = {
    [common]: "write",
    ...(gitDir !== common ? { [gitDir]: "write" as const } : {}),
  };
  for (const g of [join(common, "hooks"), join(common, "config"), join(gitDir, "config.worktree")])
    if (existsSync(g)) access[g] = "read";
  return access;
}

export const toolchainCaches = (home: string): string[] => {
  const r = isAbsolute(home) ? realDir(join(home, ".bun", "install", "cache")) : undefined;
  return r ? [r] : [];
};

export const effectiveDenyRead = (
  paths: readonly string[] | undefined,
  platform: NodeJS.Platform = process.platform,
): string[] =>
  (paths ?? []).filter((p) => isAbsolute(p) && (platform !== "linux" || existsSync(p)));

export function workspaceProfile(input: {
  cwd: string;
  home: string;
  additionalDirectories: readonly string[];
  denyRead: readonly string[] | undefined;
  platform?: NodeJS.Platform;
}): SandboxProfile {
  const filesystem: Record<string, FileAccess> = {};
  for (const p of [
    ...input.additionalDirectories,
    ...cycleWritableSubpaths(input.cwd),
    ...toolchainCaches(input.home),
  ])
    filesystem[p] = "write";
  Object.assign(filesystem, gitAccess(input.cwd));
  for (const p of effectiveDenyRead(input.denyRead, input.platform)) filesystem[p] = "none";
  return { extends: ":workspace", network: { enabled: WORKSPACE_NETWORK }, filesystem };
}
