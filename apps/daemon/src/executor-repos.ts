// Virtual repository resolution (`@repo/<owner>/<repo>`) and managed-repository confinement for the
// outbound executor channel (docs/protocol.md §20, CYC-595).
import { chmod, mkdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { executorReposDir } from "./data-dir.ts";
import { INVALID_PARAMS, RpcError } from "./errors.ts";
import { within } from "./trust-file.ts";

/** Virtual repository prefix passed by the cloud Loop control plane. */
export const VIRTUAL_REPO_PREFIX = "@repo/";

const SLUG_PATTERN = /^[\w.-]+(?:\/[\w.-]+)+$/;

/** Whether `slug` is a safe `<owner>/<repo>` identifier (no traversal, no reserved name). */
export const isSafeRepoSlug = (slug: string): boolean => {
  if (slug === "repository" || !SLUG_PATTERN.test(slug)) return false;
  return !slug.split("/").some((part) => part === "" || part === "." || part === "..");
};

/** Extracts `<owner>/<repo>` from `@repo/<owner>/<repo>`, or `undefined` when not valid. */
export const parseVirtualRepo = (raw: string): string | undefined => {
  if (!raw.startsWith(VIRTUAL_REPO_PREFIX)) return undefined;
  const slug = raw.slice(VIRTUAL_REPO_PREFIX.length);
  return isSafeRepoSlug(slug) ? slug : undefined;
};

const invalidPath = (message: string): RpcError =>
  new RpcError(INVALID_PARAMS, message, { reason: "invalid_path" });

const BASE_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ"] as const;

const cleanGitEnv = (gitHome: string): Record<string, string> => {
  const env: Record<string, string> = {
    HOME: gitHome,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
  for (const key of BASE_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined && env[key] === undefined) env[key] = value;
  }
  return env;
};

const initEmptyGitRepo = async (dataDir: string, target: string): Promise<void> => {
  const gitDir = join(target, ".git");
  const hasGit = await stat(gitDir).then(
    () => true,
    () => false,
  );
  if (hasGit) return;
  const gitHome = join(dataDir, "executor-internal", "git-home");
  await mkdir(gitHome, { recursive: true, mode: 0o700 });
  const proc = Bun.spawn(
    [
      "git",
      "-C",
      target,
      "--no-pager",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "init.defaultBranch=main",
      "init",
      "-q",
    ],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: cleanGitEnv(gitHome),
    },
  );
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) {
    throw invalidPath(`Could not initialize managed repository: ${err.trim() || `exit ${code}`}`);
  }
};

export type ExecutorRepoResolverOptions = {
  dataDir: string;
  repos?: Readonly<Record<string, string>> | undefined;
};

/**
 * Resolves `@repo/<owner>/<repo>` virtual repository identifiers and enforces that every path accessed
 * through the outbound executor channel stays inside configured `executor.repos` or `<dataDir>/executor-repos/`.
 */
export class ExecutorRepoResolver {
  readonly #dataDir: string;
  readonly #repos: Readonly<Record<string, string>>;

  constructor(options: ExecutorRepoResolverOptions) {
    this.#dataDir = options.dataDir;
    this.#repos = options.repos ?? {};
  }

  /** Real paths of all explicitly configured repositories that currently exist on disk. */
  async #mappedRoots(): Promise<string[]> {
    const roots: string[] = [];
    for (const raw of Object.values(this.#repos)) {
      const real = await realpath(raw).catch(() => undefined);
      if (real !== undefined) roots.push(real);
    }
    return roots;
  }

  /** Real path of `<dataDir>/executor-repos`, or `undefined` if not created yet. */
  async #managedAutoBase(): Promise<string | undefined> {
    return realpath(executorReposDir(this.#dataDir)).catch(() => undefined);
  }

  /** Whether `realPath` is a configured repository root or a directory strictly inside `executor-repos/`. */
  async #isManagedRepoRoot(realPath: string): Promise<boolean> {
    const mapped = await this.#mappedRoots();
    if (mapped.includes(realPath)) return true;
    const autoBase = await this.#managedAutoBase();
    return autoBase !== undefined && within(realPath, autoBase) && realPath !== autoBase;
  }

  /** Whether `realPath` is inside any managed repository (root or worktree under it). */
  async #isWithinManagedRepo(realPath: string): Promise<boolean> {
    const mapped = await this.#mappedRoots();
    for (const root of mapped) {
      if (realPath === root || within(realPath, root)) return true;
    }
    const autoBase = await this.#managedAutoBase();
    return autoBase !== undefined && within(realPath, autoBase) && realPath !== autoBase;
  }

  /**
   * Resolves a repository root for `session/new` or `_cycle/worktree/git` (`has_commit`, `import_bundle`, `remove`).
   * Unmapped `@repo/<owner>/<repo>` identifiers are auto-initialized as empty git repositories under
   * `<dataDir>/executor-repos/<owner>/<repo>`.
   */
  async resolveRepoRoot(raw: string): Promise<string> {
    if (raw.startsWith(VIRTUAL_REPO_PREFIX)) {
      const slug = parseVirtualRepo(raw);
      if (slug === undefined) {
        throw invalidPath(`Invalid virtual repository identifier: ${raw}`);
      }
      const mapped = this.#repos[slug];
      if (mapped !== undefined) {
        const real = await realpath(mapped).catch(() => undefined);
        if (real === undefined) {
          throw invalidPath(`Configured repository path does not exist for ${slug}`);
        }
        return real;
      }
      const base = executorReposDir(this.#dataDir);
      await mkdir(base, { recursive: true, mode: 0o700 });
      await chmod(base, 0o700).catch(() => undefined);
      const realBase = await realpath(base);
      const target = join(realBase, ...slug.split("/"));
      if (!within(target, realBase) || target === realBase) {
        throw invalidPath(`Virtual repository path escapes managed root: ${raw}`);
      }
      await mkdir(target, { recursive: true, mode: 0o700 });
      await initEmptyGitRepo(this.#dataDir, target);
      return realpath(target);
    }
    if (!isAbsolute(raw) || raw.includes("\0")) {
      throw invalidPath(`Repository path must be absolute or @repo/<owner>/<repo>: ${raw}`);
    }
    const real = await realpath(raw).catch(() => undefined);
    if (real === undefined || !(await this.#isManagedRepoRoot(real))) {
      throw invalidPath(`Repository path is outside the executor's managed repositories: ${raw}`);
    }
    return real;
  }

  /** Resolves `session/new`'s `cwd`: either `@repo/<owner>/<repo>` or a path inside a managed repository. */
  async resolveSessionCwd(raw: string): Promise<string> {
    if (raw.startsWith(VIRTUAL_REPO_PREFIX)) return this.resolveRepoRoot(raw);
    if (!isAbsolute(raw) || raw.includes("\0")) {
      throw invalidPath(`Working directory must be absolute or @repo/<owner>/<repo>: ${raw}`);
    }
    const real = await realpath(raw).catch(() => undefined);
    if (real === undefined || !(await this.#isWithinManagedRepo(real))) {
      throw invalidPath(`Working directory is outside the executor's managed repositories: ${raw}`);
    }
    return real;
  }

  /** Validates an `additionalDirectories` entry on `session/new`: managed repo/worktree or staged `executor-context`. */
  async assertAllowedAdditionalDir(raw: string): Promise<string> {
    if (!isAbsolute(raw) || raw.includes("\0")) {
      throw invalidPath(`Additional directory must be an absolute path: ${raw}`);
    }
    const real = await realpath(raw).catch(() => undefined);
    if (real === undefined) {
      throw invalidPath(`Additional directory does not exist: ${raw}`);
    }
    if (await this.#isWithinManagedRepo(real)) return real;
    const contextBase = await realpath(join(this.#dataDir, "executor-context")).catch(
      () => undefined,
    );
    if (contextBase !== undefined && within(real, contextBase) && real !== contextBase) {
      return real;
    }
    throw invalidPath(`Additional directory is outside managed executor boundaries: ${raw}`);
  }

  /** Validates a worktree `cwd` for `_cycle/worktree/verify`, `_cycle/worktree/git`, and `_cycle/worktree/context`. */
  async assertManagedWorktreeCwd(raw: string): Promise<string> {
    if (!isAbsolute(raw) || raw.includes("\0")) {
      throw invalidPath(`Worktree path must be an absolute path: ${raw}`);
    }
    const real = await realpath(raw).catch(() => undefined);
    if (real === undefined || !(await this.#isWithinManagedRepo(real))) {
      throw invalidPath(`Worktree path is outside the executor's managed repositories: ${raw}`);
    }
    return real;
  }
}
