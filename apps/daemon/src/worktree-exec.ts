// Controlled worktree execution primitives (docs/protocol.md §19, CYC-594):
// - `_cycle/worktree/verify`: allowlisted command execution in an isolated temporary HOME with shared caches
// - `_cycle/worktree/git`: credential-free, GIT_SAFE-hardened git queries, maintenance, merge helpers & bundle sync
// - `_cycle/worktree/context`: scoped read-only context file staging/cleanup and worktree-confined file checks
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  WORKTREE_BUNDLE_MAX_BYTES,
  WORKTREE_CONTEXT_MAX_BYTES,
  WORKTREE_READ_TEXT_MAX_BYTES,
  type WorktreeContextParams,
  type WorktreeContextResult,
  type WorktreeExecReason,
  type WorktreeGitParams,
  type WorktreeGitResult,
  type WorktreeVerifyParams,
  type WorktreeVerifyResult,
} from "@cycle/protocol";
import { INVALID_PARAMS, RpcError } from "./errors.ts";
import { characterBoundary } from "./fs.ts";
import { redactText } from "./redact.ts";
import { within } from "./trust-file.ts";

const SAFE_KEY = /^[A-Za-z0-9._-]{1,64}$/;
const MANAGED_REF = /^refs\/(?:remotes\/origin|loop-pr|heads\/loop-pr)\/[A-Za-z0-9._/-]+$/;
const VERIFY_ALLOWLIST = new Set(["bun"]);
const BASE_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ"] as const;

const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 300_000;
const MAX_VERIFY_OUTPUT = 200_000;
const MAX_GIT_OUTPUT = 8 * 1024 * 1024;
const KILL_GRACE_MS = 500;

/**
 * Hardened git flags matching Loop's `GIT_SAFE` (CYC-318, CYC-478): neutralize repo hooks, fsmonitor, custom ssh,
 * credential helpers, askpass, pager, and `ext::` transports. Diff calls also pass `--no-ext-diff --no-textconv`.
 */
const GIT_SAFE = [
  "--no-pager",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.sshCommand=ssh",
  "-c",
  "credential.helper=",
  "-c",
  "core.askPass=",
  "-c",
  "core.pager=cat",
  "-c",
  "protocol.ext.allow=never",
] as const;

const EXECUTOR_GITCONFIG =
  "[user]\n\tname = Cycle Loop\n\temail = loop@cycle.local\n[safe]\n\tdirectory = *\n";

const execError = (
  reason: WorktreeExecReason,
  message: string,
  detail?: Record<string, unknown>,
): RpcError => new RpcError(INVALID_PARAMS, message, { reason, ...detail });

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const assertSafeKey = (value: string, reason: "invalid_run_key" | "invalid_scope"): string => {
  if (!SAFE_KEY.test(value) || value === "." || value === ".." || value.includes("..")) {
    throw execError(reason, `Invalid key: ${value}`);
  }
  return value;
};

const assertSafeRelativePath = (relPath: string): string => {
  if (
    relPath === "" ||
    relPath === "." ||
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    relPath.includes("\0") ||
    relPath.split(/[/\\]/).includes("..")
  ) {
    throw execError("invalid_path", `Path must be relative and inside the worktree: ${relPath}`);
  }
  return relPath;
};

const assertManagedRef = (ref: string): string => {
  if (!MANAGED_REF.test(ref) || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock")) {
    throw execError("invalid_bundle", `Unmanaged ref destination: ${ref}`);
  }
  return ref;
};

const executorHomeDir = (dataDir: string, runKey: string): string =>
  join(dataDir, "executor-home", runKey);

const executorContextDir = (dataDir: string, scope: string): string =>
  join(dataDir, "executor-context", scope);

const executorTmpDir = (dataDir: string): string => join(dataDir, "executor-tmp");

const withTempBundle = async <T>(
  dataDir: string,
  prefix: string,
  fn: (tmpFile: string) => Promise<T>,
): Promise<T> => {
  const tmpDir = await ensureDir0700(executorTmpDir(dataDir));
  const tmpFile = join(tmpDir, `${prefix}-${randomBytes(8).toString("hex")}.bundle`);
  try {
    return await fn(tmpFile);
  } finally {
    await rm(tmpFile, { force: true }).catch(() => undefined);
  }
};

const ensureDir0700 = async (dir: string): Promise<string> => {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  return dir;
};

const ensureExecutorDirs = async (
  dataDir: string,
  runKey: string,
): Promise<{ home: string; bunCache: string; playwright: string; electron: string }> => {
  const home = await ensureDir0700(executorHomeDir(dataDir, runKey));
  const cacheRoot = await ensureDir0700(join(dataDir, "executor-cache"));
  const bunCache = await ensureDir0700(join(cacheRoot, "bun"));
  const playwright = await ensureDir0700(join(cacheRoot, "ms-playwright"));
  const electron = await ensureDir0700(join(cacheRoot, "electron"));
  return { home, bunCache, playwright, electron };
};

const ensureExecutorGitConfig = async (dataDir: string): Promise<string> => {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, "executor-gitconfig");
  const current = await readFile(path, "utf8").catch(() => undefined);
  if (current === EXECUTOR_GITCONFIG) {
    await chmod(path, 0o600).catch(() => undefined);
    return path;
  }
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, EXECUTOR_GITCONFIG, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
  return path;
};

const pickBaseEnv = (source: Record<string, string | undefined>): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const key of BASE_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
};

const buildVerifyEnv = (
  dirs: { home: string; bunCache: string; playwright: string; electron: string },
  source: Record<string, string | undefined> = process.env,
): Record<string, string> => ({
  ...pickBaseEnv(source),
  HOME: dirs.home,
  BUN_INSTALL_CACHE_DIR: dirs.bunCache,
  PLAYWRIGHT_BROWSERS_PATH: dirs.playwright,
  ELECTRON_CACHE: dirs.electron,
  CI: "1",
});

const buildGitEnv = async (
  dataDir: string,
  source: Record<string, string | undefined> = process.env,
): Promise<Record<string, string>> => {
  const gitHome = await ensureDir0700(join(dataDir, "executor-home", "_git"));
  const gitConfig = await ensureExecutorGitConfig(dataDir);
  return {
    ...pickBaseEnv(source),
    HOME: gitHome,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
};

type SpawnResult = { code: number; out: string; err: string; timedOut: boolean };

const readStreamTail = async (
  stream: ReadableStream<Uint8Array>,
  maxChars: number,
  onUpdate: (text: string) => void,
): Promise<void> => {
  const decoder = new TextDecoder();
  let text = "";
  try {
    for await (const chunk of stream) {
      text += decoder.decode(chunk, { stream: true });
      if (text.length > maxChars) text = text.slice(text.length - maxChars);
      onUpdate(text);
    }
    text += decoder.decode();
    if (text.length > maxChars) text = text.slice(text.length - maxChars);
    onUpdate(text);
  } catch {
    // Stream aborted when process group was reaped; keep whatever tail was already read.
  }
};

const killGroup = (
  proc: Bun.Subprocess<"ignore", "pipe", "pipe">,
  signal: NodeJS.Signals,
): void => {
  try {
    process.kill(-proc.pid, signal);
  } catch {
    try {
      proc.kill(signal);
    } catch {
      // Process already exited.
    }
  }
};

const spawnIsolated = async (
  argv: [string, ...string[]],
  options: {
    cwd: string;
    env: Record<string, string>;
    timeoutMs: number;
    maxChars: number;
  },
): Promise<SpawnResult> => {
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(argv, {
      cwd: options.cwd,
      env: options.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (error) {
    return { code: 127, out: "", err: String(error), timedOut: false };
  }
  let timedOut = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(proc, "SIGTERM");
    forceKillTimer = setTimeout(() => killGroup(proc, "SIGKILL"), KILL_GRACE_MS);
  }, options.timeoutMs);
  let out = "";
  let err = "";
  try {
    const reading = Promise.all([
      readStreamTail(proc.stdout, options.maxChars, (text) => {
        out = text;
      }),
      readStreamTail(proc.stderr, options.maxChars, (text) => {
        err = text;
      }),
    ]);
    await proc.exited;
    clearTimeout(timer);
    if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
    if (timedOut) {
      // Ensure any lingering grandchildren in the process group are gone too.
      killGroup(proc, "SIGKILL");
    }
    // A grandchild that outlives the command may hold stdout/stderr open: wait briefly for buffered tail, then reap
    // the entire process group while preserving everything read so far.
    await Promise.race([
      reading,
      new Promise<void>((resolveGrace) => {
        graceTimer = setTimeout(resolveGrace, 2_000);
      }),
    ]);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    killGroup(proc, "SIGKILL");
    void reading.catch(() => undefined);
    return {
      code: proc.exitCode ?? 1,
      out,
      err,
      timedOut,
    };
  } finally {
    clearTimeout(timer);
    if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
  }
};

const runHardenedGit = async (
  dataDir: string,
  cwd: string,
  args: readonly string[],
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
): Promise<SpawnResult> =>
  spawnIsolated(["git", "-C", cwd, ...GIT_SAFE, ...args], {
    cwd,
    env: await buildGitEnv(dataDir),
    timeoutMs,
    maxChars: MAX_GIT_OUTPUT,
  });

const lines = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

type ListedWorktree = { path: string; branch?: string };

const parseWorktreeList = (porcelain: string): ListedWorktree[] => {
  const entries: ListedWorktree[] = [];
  for (const block of porcelain.split("\n\n")) {
    let path: string | undefined;
    let branch: string | undefined;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice(9);
      else if (line.startsWith("branch refs/heads/")) branch = line.slice(18);
    }
    if (path !== undefined) entries.push({ path, ...(branch !== undefined ? { branch } : {}) });
  }
  return entries;
};

const realDirectory = async (raw: string, missingReason: WorktreeExecReason): Promise<string> => {
  if (!isAbsolute(raw) || raw.includes("\0")) {
    throw execError("invalid_path", `Path must be an absolute path: ${raw}`);
  }
  let real: string;
  try {
    real = await realpath(raw);
  } catch {
    throw execError(missingReason, `Directory does not exist: ${raw}`);
  }
  const info = await stat(real).catch(() => undefined);
  if (info === undefined || !info.isDirectory()) {
    throw execError(missingReason, `Not a directory: ${raw}`);
  }
  return real;
};

/** Resolves a repository's main checkout root and verifies `repoRoot` points at it. */
const resolveRepoRoot = async (dataDir: string, repoRoot: string): Promise<string> => {
  const real = await realDirectory(repoRoot, "not_a_repository");
  const listed = await runHardenedGit(dataDir, real, ["worktree", "list", "--porcelain"]);
  const entries = listed.code === 0 ? parseWorktreeList(listed.out) : [];
  const mainEntry = entries[0];
  if (mainEntry === undefined) {
    throw execError("not_a_repository", `${repoRoot} is not a git repository`);
  }
  const mainRoot = await realpath(mainEntry.path).catch(() => resolve(mainEntry.path));
  if (real !== mainRoot) {
    throw execError("not_a_repository", `${repoRoot} is not the repository main checkout`);
  }
  return mainRoot;
};

type ManagedWorktree = { root: string; path: string; branch?: string };

/**
 * Resolves `cwd` and verifies it is a registered git worktree strictly inside `<mainRoot>/.agents/worktree/`,
 * never the main checkout and never outside the managed worktree directory.
 */
const resolveManagedWorktree = async (dataDir: string, cwd: string): Promise<ManagedWorktree> => {
  const realCwd = await realDirectory(cwd, "not_a_worktree");
  const listed = await runHardenedGit(dataDir, realCwd, ["worktree", "list", "--porcelain"]);
  const entries = listed.code === 0 ? parseWorktreeList(listed.out) : [];
  const mainEntry = entries[0];
  if (mainEntry === undefined) {
    throw execError("not_a_worktree", `${cwd} is not in a git repository`);
  }
  const mainRoot = await realpath(mainEntry.path).catch(() => resolve(mainEntry.path));
  if (realCwd === mainRoot) {
    throw execError("not_a_worktree", "The main checkout is not a managed worktree");
  }
  let matched: ListedWorktree | undefined;
  for (const entry of entries) {
    const entryReal = await realpath(entry.path).catch(() => resolve(entry.path));
    if (entryReal === realCwd) {
      matched = entry;
      break;
    }
  }
  if (matched === undefined) {
    throw execError("not_a_worktree", `${cwd} is not a registered git worktree`);
  }
  const managedBase = join(mainRoot, ".agents", "worktree");
  const realBase = await realpath(managedBase).catch(() => undefined);
  if (
    realBase === undefined ||
    !within(realBase, mainRoot) ||
    !within(realCwd, realBase) ||
    realCwd === realBase
  ) {
    throw execError("not_a_worktree", `${cwd} is outside the managed .agents/worktree directory`);
  }
  return {
    root: mainRoot,
    path: realCwd,
    ...(matched.branch !== undefined ? { branch: matched.branch } : {}),
  };
};

/** Resolves a path that may not exist on disk by resolving its deepest existing ancestor via `realpath`. */
const resolveWithExistingAncestor = async (raw: string): Promise<string> => {
  const abs = resolve(raw);
  const tail: string[] = [];
  let current = abs;
  for (;;) {
    try {
      const real = await realpath(current);
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return abs;
      tail.push(basename(current));
      current = parent;
    }
  }
};

/**
 * Verifies a worktree-relative file stays inside `worktreeReal` lexically and (when present) via `realpath`,
 * rejecting symlinks that escape the worktree.
 */
const assertConfinedFile = async (
  worktreeReal: string,
  relPath: string,
  options: { requireExisting?: boolean } = {},
): Promise<{ candidate: string; real: string | undefined }> => {
  assertSafeRelativePath(relPath);
  const candidate = resolve(worktreeReal, relPath);
  if (!within(candidate, worktreeReal) || candidate === worktreeReal) {
    throw execError("invalid_path", `Path escapes worktree: ${relPath}`);
  }
  try {
    const real = await realpath(candidate);
    if (!within(real, worktreeReal)) {
      throw execError("invalid_path", `Path escapes worktree via symlink: ${relPath}`);
    }
    return { candidate, real };
  } catch (error) {
    if (error instanceof RpcError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      // Reject dangling symlinks that might point outside the worktree.
      const link = await lstat(candidate).catch(() => undefined);
      if (link?.isSymbolicLink()) {
        throw execError("invalid_path", `Symlink cannot be resolved inside worktree: ${relPath}`);
      }
      if (options.requireExisting) {
        throw execError("not_found", `File not found: ${relPath}`);
      }
      // Also check that no ancestor directory escapes the worktree via symlink.
      const resolvedAncestor = await resolveWithExistingAncestor(candidate);
      if (!within(resolvedAncestor, worktreeReal)) {
        throw execError("invalid_path", `Parent path escapes worktree via symlink: ${relPath}`);
      }
      return { candidate, real: undefined };
    }
    throw execError("invalid_path", `Path cannot be inspected: ${relPath}`);
  }
};

// ---- Git config tamper inspection (matches cloud/loop/src/ports/git.ts `inspectGitConfig`) ----

const stripUnquotedComment = (raw: string): string => {
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inQuotes) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === "#" || ch === ";") return raw.slice(0, i).trim();
  }
  return raw.trim();
};

const parseSectionHeader = (
  line: string,
): { valid: true; section: string; rest: string } | { valid: false } => {
  if (!line.startsWith("[")) return { valid: false };
  let i = 1;
  const start = i;
  while (i < line.length && /[A-Za-z0-9.-]/.test(line[i] ?? "")) i += 1;
  const rawName = line.slice(start, i);
  if (rawName === "") return { valid: false };
  const dot = rawName.indexOf(".");
  const section = (dot !== -1 ? rawName.slice(0, dot) : rawName).toLowerCase();
  if (section === "") return { valid: false };
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  if (line[i] === '"') {
    if (dot !== -1) return { valid: false };
    i += 1;
    let closed = false;
    while (i < line.length) {
      const ch = line[i];
      if (ch === "\\") {
        i += 2;
        if (i > line.length) return { valid: false };
        continue;
      }
      if (ch === '"') {
        i += 1;
        closed = true;
        break;
      }
      i += 1;
    }
    if (!closed) return { valid: false };
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  }
  if (line[i] !== "]") return { valid: false };
  return { valid: true, section, rest: line.slice(i + 1).trim() };
};

const checkGitDirective = (section: string, entry: string): string | undefined => {
  if (entry === "") return undefined;
  const eq = entry.indexOf("=");
  if (eq === -1) return undefined;
  const key = entry.slice(0, eq).trim().toLowerCase();
  if (key === "sshcommand") return "git config contains forbidden key core.sshCommand";
  if (key === "attributesfile") return "git config contains forbidden key core.attributesFile";
  if (key === "insteadof" || key === "pushinsteadof") {
    return `git config contains forbidden key url.*.${key}`;
  }
  if (key === "pushurl") return "git config contains forbidden key remote.*.pushurl";
  if (key === "uploadpack" || key === "receivepack") {
    return `git config contains forbidden key remote.*.${key}`;
  }
  if (section === "include" || section === "includeif" || section === "filter") {
    return `git config contains forbidden directive in [${section}]`;
  }
  if (section === "merge" && key === "driver") {
    return "git config contains forbidden key merge.*.driver";
  }
  if (section === "diff" && (key === "external" || key === "textconv" || key === "command")) {
    return key === "external"
      ? "git config contains forbidden key diff.external"
      : `git config contains forbidden key diff.*.${key}`;
  }
  return undefined;
};

const inspectGitConfigText = (text: string): string | undefined => {
  if (text.includes("\0")) return "git config contains NUL byte";
  let section = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = stripUnquotedComment(raw);
    if (line === "") continue;
    let entry = line;
    while (entry.startsWith("[")) {
      const header = parseSectionHeader(entry);
      if (!header.valid) return "git config contains malformed section header";
      section = header.section;
      if (section === "include" || section === "includeif" || section === "filter") {
        return `git config contains forbidden section [${section}]`;
      }
      entry = header.rest;
    }
    const violation = checkGitDirective(section, entry);
    if (violation !== undefined) return violation;
  }
  return undefined;
};

const resolveGitDir = async (dir: string): Promise<string | undefined> => {
  const dotGit = join(dir, ".git");
  const info = await lstat(dotGit).catch(() => undefined);
  if (info === undefined) return undefined;
  if (info.isDirectory()) return dotGit;
  if (!info.isFile()) return undefined;
  const text = await readFile(dotGit, "utf8").catch(() => "");
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  const raw = match?.[1]?.trim();
  if (raw === undefined || raw === "") return undefined;
  return isAbsolute(raw) ? raw : resolve(dir, raw);
};

const assertCleanMainRepoConfig = async (repoRoot: string): Promise<void> => {
  const mainGitDir = await resolveGitDir(repoRoot);
  if (mainGitDir === undefined) {
    throw execError("config_tampered", "Repository .git directory not found");
  }
  const mainConfig = join(mainGitDir, "config");
  const mainText = await readFile(mainConfig, "utf8").catch(() => undefined);
  if (mainText === undefined) {
    throw execError("config_tampered", "Repository .git/config not found");
  }
  const mainProblem = inspectGitConfigText(mainText);
  if (mainProblem !== undefined) {
    throw execError("config_tampered", mainProblem);
  }
};

const assertCleanRepoConfig = async (wt: ManagedWorktree): Promise<void> => {
  await assertCleanMainRepoConfig(wt.root);
  // Also inspect worktree-local `config.worktree` if present.
  const wtGitDir = await resolveGitDir(wt.path);
  if (wtGitDir !== undefined) {
    const wtConfigText = await readFile(join(wtGitDir, "config.worktree"), "utf8").catch(
      () => undefined,
    );
    if (wtConfigText !== undefined) {
      const wtProblem = inspectGitConfigText(wtConfigText);
      if (wtProblem !== undefined) {
        throw execError("config_tampered", wtProblem);
      }
    }
  }
};

// Per-repo serialization for bundle imports to prevent concurrent ref-update races.
const repoLocks = new Map<string, Promise<void>>();
const withRepoLock = async <T>(repoRoot: string, fn: () => Promise<T>): Promise<T> => {
  const prev = repoLocks.get(repoRoot) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });
  const chained = prev.then(() => next);
  repoLocks.set(repoRoot, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(repoRoot) === chained) repoLocks.delete(repoRoot);
  }
};

// ---- `_cycle/worktree/verify` ----

export const runWorktreeVerify = async (
  dataDir: string,
  params: WorktreeVerifyParams,
): Promise<WorktreeVerifyResult> => {
  const runKey = assertSafeKey(params.runKey, "invalid_run_key");
  const wt = await resolveManagedWorktree(dataDir, params.cwd);
  const [command, ...rest] = params.argv;
  if (!VERIFY_ALLOWLIST.has(command) || params.argv.some((arg) => arg.includes("\0"))) {
    throw execError("command_not_allowed", `Command is not allowed: ${command}`);
  }
  const dirs = await ensureExecutorDirs(dataDir, runKey);
  const env = buildVerifyEnv(dirs);
  const res = await spawnIsolated([command, ...rest], {
    cwd: wt.path,
    env,
    timeoutMs: params.timeoutMs,
    maxChars: MAX_VERIFY_OUTPUT,
  });
  let combined = `${res.out}${res.err}`;
  if (combined.length > MAX_VERIFY_OUTPUT) {
    combined = combined.slice(combined.length - MAX_VERIFY_OUTPUT);
  }
  return {
    code: res.code,
    output: redactText(combined),
    timedOut: res.timedOut,
  };
};

// ---- `_cycle/worktree/git` ----

const doneOf = <Op extends string>(
  op: Op,
  res: SpawnResult,
): { op: Op; ok: true } | { op: Op; ok: false; error: string } =>
  res.code === 0 && !res.timedOut
    ? { op, ok: true }
    : { op, ok: false, error: redactText(`${res.out}${res.err}`) };

export const runWorktreeGit = async (
  dataDir: string,
  params: WorktreeGitParams,
  options: { maxBundleBytes?: number } = {},
): Promise<WorktreeGitResult> => {
  const timeoutMs = params.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBundleBytes = options.maxBundleBytes ?? WORKTREE_BUNDLE_MAX_BYTES;

  switch (params.op) {
    case "has_commit": {
      const root = await resolveRepoRoot(dataDir, params.repoRoot);
      await assertCleanMainRepoConfig(root);
      const targetRef = params.ref ?? "refs/remotes/origin/main";
      const refRes = await runHardenedGit(
        dataDir,
        root,
        ["rev-parse", "--verify", "--quiet", `${targetRef}^{commit}`],
        timeoutMs,
      );
      const refSha = refRes.code === 0 ? refRes.out.trim() : null;
      let exists = refSha !== null;
      if (params.sha !== undefined) {
        const hasRes = await runHardenedGit(
          dataDir,
          root,
          ["cat-file", "-e", `${params.sha}^{commit}`],
          timeoutMs,
        );
        exists = hasRes.code === 0;
      }
      return { op: "has_commit", exists, refSha };
    }

    case "import_bundle": {
      const root = await resolveRepoRoot(dataDir, params.repoRoot);
      await assertCleanMainRepoConfig(root);
      for (const mapping of params.refs) assertManagedRef(mapping.dst);
      return withRepoLock(root, async () => {
        if (params.bundleBase64 === undefined) {
          for (const { src, dst } of params.refs) {
            const rev = await runHardenedGit(
              dataDir,
              root,
              ["rev-parse", "--verify", "--quiet", `${src}^{commit}`],
              timeoutMs,
            );
            if (rev.code !== 0) {
              throw execError("invalid_bundle", `Commit ${src} does not exist in repository`);
            }
            const upd = await runHardenedGit(
              dataDir,
              root,
              ["update-ref", dst, rev.out.trim()],
              timeoutMs,
            );
            if (upd.code !== 0) {
              throw execError(
                "invalid_bundle",
                `Failed to update ref ${dst}: ${redactText(`${upd.out}${upd.err}`).trim()}`,
              );
            }
          }
          return { op: "import_bundle", updated: params.refs.length };
        }

        const bytes = Buffer.from(params.bundleBase64, "base64");
        if (bytes.byteLength === 0) {
          throw execError("invalid_bundle", "Empty bundle");
        }
        if (bytes.byteLength > maxBundleBytes) {
          throw execError(
            "bundle_too_large",
            `Bundle exceeds ${maxBundleBytes} bytes (${bytes.byteLength} bytes)`,
          );
        }

        return withTempBundle(dataDir, "import", async (tmpFile) => {
          await writeFile(tmpFile, bytes, { mode: 0o600 });
          const verified = await runHardenedGit(
            dataDir,
            root,
            ["bundle", "verify", tmpFile],
            timeoutMs,
          );
          if (verified.code !== 0) {
            throw execError(
              "invalid_bundle",
              `Bundle verification failed: ${redactText(`${verified.out}${verified.err}`).trim()}`,
            );
          }
          const unbundled = await runHardenedGit(
            dataDir,
            root,
            ["bundle", "unbundle", tmpFile],
            timeoutMs,
          );
          if (unbundled.code !== 0) {
            throw execError(
              "invalid_bundle",
              `Bundle unbundle failed: ${redactText(`${unbundled.out}${unbundled.err}`).trim()}`,
            );
          }
          const bundleRefs = new Map<string, string>();
          for (const line of lines(unbundled.out)) {
            const space = line.indexOf(" ");
            if (space <= 0) continue;
            const sha = line.slice(0, space).trim();
            const refName = line.slice(space + 1).trim();
            if (sha !== "" && refName !== "") bundleRefs.set(refName, sha);
          }
          for (const { src, dst } of params.refs) {
            let sha = bundleRefs.get(src);
            if (sha === undefined) {
              const rev = await runHardenedGit(
                dataDir,
                root,
                ["rev-parse", "--verify", "--quiet", `${src}^{commit}`],
                timeoutMs,
              );
              if (rev.code === 0) sha = rev.out.trim();
            }
            if (sha === undefined) {
              throw execError("invalid_bundle", `Source ref ${src} not found in bundle`);
            }
            const upd = await runHardenedGit(dataDir, root, ["update-ref", dst, sha], timeoutMs);
            if (upd.code !== 0) {
              throw execError(
                "invalid_bundle",
                `Failed to update ref ${dst}: ${redactText(`${upd.out}${upd.err}`).trim()}`,
              );
            }
          }
          return { op: "import_bundle", updated: params.refs.length };
        });
      });
    }

    case "remove": {
      const root = await resolveRepoRoot(dataDir, params.repoRoot);
      await assertCleanMainRepoConfig(root);
      if (params.runKey !== undefined) assertSafeKey(params.runKey, "invalid_run_key");
      if (params.contextScope !== undefined) assertSafeKey(params.contextScope, "invalid_scope");
      if (!isAbsolute(params.worktree) || params.worktree.includes("\0")) {
        throw execError("invalid_path", `Worktree path must be absolute: ${params.worktree}`);
      }
      const managedBase = join(root, ".agents", "worktree");
      const realBase = await realpath(managedBase).catch(() => managedBase);
      if (!within(realBase, root)) {
        throw execError("not_a_worktree", "Managed worktree base escapes repository");
      }
      const linkCheck = await lstat(params.worktree).catch(() => undefined);
      if (linkCheck?.isSymbolicLink()) {
        throw execError("not_a_worktree", `Refusing to remove symlink path: ${params.worktree}`);
      }
      const resolvedWt = await resolveWithExistingAncestor(params.worktree);
      if (!within(resolvedWt, realBase) || resolvedWt === realBase) {
        throw execError(
          "not_a_worktree",
          `Worktree ${params.worktree} is outside the managed .agents/worktree directory`,
        );
      }
      // Confine branch deletions to this worktree's own branch or `worktree-`-prefixed local branches before mutating.
      const listed = await runHardenedGit(dataDir, root, ["worktree", "list", "--porcelain"]);
      let worktreeBranch: string | undefined;
      if (listed.code === 0) {
        for (const entry of parseWorktreeList(listed.out)) {
          const entryReal = await realpath(entry.path).catch(() => resolve(entry.path));
          if (entryReal === resolvedWt) {
            worktreeBranch = entry.branch;
            break;
          }
        }
      }
      for (const branch of params.branches) {
        if (!branch.startsWith("worktree-") && branch !== worktreeBranch) {
          throw execError(
            "invalid_path",
            `Refusing to delete branch outside worktree scope: ${branch}`,
          );
        }
      }
      const existsOnDisk = await lstat(resolvedWt).then(
        () => true,
        () => false,
      );
      if (existsOnDisk) {
        if (params.force !== true) {
          const st = await runHardenedGit(
            dataDir,
            resolvedWt,
            ["status", "--porcelain"],
            timeoutMs,
          );
          if (st.code !== 0) return { op: "remove", status: "failed" };
          if (st.out.trim() !== "") return { op: "remove", status: "dirty" };
        }
        const removed = await runHardenedGit(
          dataDir,
          root,
          ["worktree", "remove", ...(params.force === true ? ["--force"] : []), resolvedWt],
          timeoutMs,
        );
        if (removed.code !== 0) return { op: "remove", status: "failed" };
      } else {
        const pruned = await runHardenedGit(dataDir, root, ["worktree", "prune"], timeoutMs);
        if (pruned.code !== 0) return { op: "remove", status: "failed" };
      }
      for (const branch of params.branches) {
        const exists = await runHardenedGit(
          dataDir,
          root,
          ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
          timeoutMs,
        );
        if (exists.code !== 0) continue;
        const deleted = await runHardenedGit(dataDir, root, ["branch", "-D", branch], timeoutMs);
        if (deleted.code !== 0) return { op: "remove", status: "failed" };
      }
      if (params.runKey !== undefined) {
        await rm(executorHomeDir(dataDir, params.runKey), { recursive: true, force: true });
      }
      if (params.contextScope !== undefined) {
        await rm(executorContextDir(dataDir, params.contextScope), {
          recursive: true,
          force: true,
        });
      }
      return { op: "remove", status: "removed" };
    }

    default:
      break;
  }

  // All remaining ops target a managed worktree.
  const wt = await resolveManagedWorktree(dataDir, params.cwd);

  switch (params.op) {
    case "head": {
      const r = await runHardenedGit(dataDir, wt.path, ["rev-parse", "HEAD"], timeoutMs);
      return r.code === 0
        ? { op: "head", ok: true, sha: r.out.trim() }
        : { op: "head", ok: false, error: redactText(`${r.out}${r.err}`) };
    }

    case "diff": {
      const r = await runHardenedGit(
        dataDir,
        wt.path,
        ["diff", "--no-ext-diff", "--no-textconv", `${params.base}...HEAD`],
        timeoutMs,
      );
      return { op: "diff", output: r.out };
    }

    case "changed_files": {
      const r = await runHardenedGit(
        dataDir,
        wt.path,
        [
          "diff",
          "--no-ext-diff",
          "--name-only",
          ...(params.filter !== undefined ? [`--diff-filter=${params.filter}`] : []),
          `${params.base}...HEAD`,
        ],
        timeoutMs,
      );
      return { op: "changed_files", files: lines(r.out) };
    }

    case "log": {
      const r = await runHardenedGit(
        dataDir,
        wt.path,
        ["log", "--oneline", `${params.base}..HEAD`],
        timeoutMs,
      );
      return { op: "log", output: r.out };
    }

    case "commit_subjects": {
      const r = await runHardenedGit(
        dataDir,
        wt.path,
        ["log", "--reverse", "--no-merges", "--format=%s", `${params.base}..HEAD`],
        timeoutMs,
      );
      return { op: "commit_subjects", output: r.out };
    }

    case "snapshot": {
      const head = await runHardenedGit(dataDir, wt.path, ["rev-parse", "HEAD"], timeoutMs);
      const status = await runHardenedGit(dataDir, wt.path, ["status", "--porcelain"], timeoutMs);
      if (head.code !== 0 || status.code !== 0) {
        return {
          op: "snapshot",
          snapshot: `snapshot-error:${randomBytes(8).toString("hex")}\n`,
        };
      }
      return { op: "snapshot", snapshot: `${head.out.trim()}\n${status.out}` };
    }

    case "status": {
      const r = await runHardenedGit(dataDir, wt.path, ["status", "--porcelain"], timeoutMs);
      return r.code === 0
        ? { op: "status", ok: true, porcelain: r.out }
        : { op: "status", ok: false, error: redactText(`${r.out}${r.err}`) };
    }

    case "free_kb": {
      const res = await spawnIsolated(["df", "-kP", wt.path], {
        cwd: wt.path,
        env: pickBaseEnv(process.env),
        timeoutMs: Math.min(timeoutMs, 10_000),
        maxChars: 4096,
      });
      if (res.code !== 0 || res.timedOut) return { op: "free_kb", freeKb: null };
      const rows = res.out.trim().split("\n");
      if (rows.length !== 2 || !/avail/i.test(rows[0] ?? ""))
        return { op: "free_kb", freeKb: null };
      const cols = (rows[1] ?? "").trim().split(/\s+/);
      const cap = cols.findIndex((token) => /^\d+%$/.test(token));
      const field = cap > 0 ? (cols[cap - 1] ?? "") : "";
      const free = /^\d+$/.test(field) ? Number(field) : Number.NaN;
      return { op: "free_kb", freeKb: Number.isSafeInteger(free) ? free : null };
    }

    case "node_modules_dirs": {
      const status = await runHardenedGit(dataDir, wt.path, ["status", "--porcelain"], timeoutMs);
      if (status.code !== 0) return { op: "node_modules_dirs", ok: false, reason: "status_failed" };
      if (status.out.trim() !== "") return { op: "node_modules_dirs", ok: false, reason: "dirty" };
      const listed = await runHardenedGit(
        dataDir,
        wt.path,
        ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
        timeoutMs,
      );
      if (listed.code !== 0) return { op: "node_modules_dirs", ok: false, reason: "list_failed" };
      const dirs = listed.out
        .split("\0")
        .map((entry) => entry.trim().replace(/\/+$/, ""))
        .filter(
          (d) =>
            d !== "" &&
            !d.startsWith("/") &&
            !d.split("/").includes("..") &&
            d.split("/").at(-1) === "node_modules",
        );
      return { op: "node_modules_dirs", ok: true, dirs };
    }

    case "install": {
      const runKey =
        params.runKey !== undefined ? assertSafeKey(params.runKey, "invalid_run_key") : "_install";
      const dirs = await ensureExecutorDirs(dataDir, runKey);
      const res = await spawnIsolated(["bun", "install"], {
        cwd: wt.path,
        env: buildVerifyEnv(dirs),
        timeoutMs: params.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
        maxChars: MAX_VERIFY_OUTPUT,
      });
      return doneOf("install", res);
    }

    case "release_node_modules": {
      const targets: string[] = [];
      for (const dir of params.dirs) {
        assertSafeRelativePath(dir);
        const trimmed = dir.replace(/\/+$/, "");
        if (trimmed.split("/").at(-1) !== "node_modules") {
          throw execError("invalid_path", `Only node_modules directories may be released: ${dir}`);
        }
        const candidate = resolve(wt.path, trimmed);
        if (!within(candidate, wt.path) || candidate === wt.path) {
          throw execError("invalid_path", `Directory escapes worktree: ${dir}`);
        }
        // Reject symlinks on the target or any parent component escaping the worktree.
        const linkInfo = await lstat(candidate).catch(() => undefined);
        if (linkInfo?.isSymbolicLink()) {
          throw execError("invalid_path", `Refusing to remove symlinked node_modules: ${dir}`);
        }
        const parentReal = await resolveWithExistingAncestor(dirname(candidate));
        if (!within(parentReal, wt.path)) {
          throw execError("invalid_path", `Directory parent escapes worktree via symlink: ${dir}`);
        }
        targets.push(candidate);
      }
      try {
        for (const target of targets) {
          await rm(target, { recursive: true, force: true });
        }
        return { op: "release_node_modules", ok: true };
      } catch (error) {
        return {
          op: "release_node_modules",
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    case "checkpoint": {
      await assertCleanRepoConfig(wt);
      const dirty = await runHardenedGit(dataDir, wt.path, ["status", "--porcelain"], timeoutMs);
      if (dirty.code !== 0 || dirty.out.trim() === "") {
        return { op: "checkpoint", committed: false };
      }
      const added = await runHardenedGit(dataDir, wt.path, ["add", "-A"], timeoutMs);
      if (added.code !== 0) return { op: "checkpoint", committed: false };
      const committed = await runHardenedGit(
        dataDir,
        wt.path,
        ["commit", "-m", params.message],
        timeoutMs,
      );
      return { op: "checkpoint", committed: committed.code === 0 };
    }

    case "merge_state": {
      const head = await runHardenedGit(
        dataDir,
        wt.path,
        ["rev-parse", "-q", "--verify", "MERGE_HEAD"],
        timeoutMs,
      );
      const unmerged = await runHardenedGit(
        dataDir,
        wt.path,
        ["diff", "--no-ext-diff", "--name-only", "--diff-filter=U"],
        timeoutMs,
      );
      return {
        op: "merge_state",
        inProgress: head.code === 0,
        unmergedFiles: lines(unmerged.out),
      };
    }

    case "merge_base": {
      await assertCleanRepoConfig(wt);
      const r = await runHardenedGit(
        dataDir,
        wt.path,
        ["merge", "--no-edit", params.base],
        timeoutMs,
      );
      return doneOf("merge_base", r);
    }

    case "abort_merge": {
      await assertCleanRepoConfig(wt);
      const r = await runHardenedGit(dataDir, wt.path, ["merge", "--abort"], timeoutMs);
      return doneOf("abort_merge", r);
    }

    case "reset_hard": {
      await assertCleanRepoConfig(wt);
      const r = await runHardenedGit(dataDir, wt.path, ["reset", "--hard", params.sha], timeoutMs);
      return doneOf("reset_hard", r);
    }

    case "is_ancestor": {
      const r = await runHardenedGit(
        dataDir,
        wt.path,
        ["merge-base", "--is-ancestor", params.ref, "HEAD"],
        timeoutMs,
      );
      return { op: "is_ancestor", isAncestor: r.code === 0 };
    }

    case "their_commits": {
      for (const file of params.files) assertSafeRelativePath(file);
      const r = await runHardenedGit(
        dataDir,
        wt.path,
        [
          "--literal-pathspecs",
          "log",
          "--format=%s",
          `${params.preMergeSha}..${params.base}`,
          "--",
          ...params.files,
        ],
        timeoutMs,
      );
      return { op: "their_commits", subjects: lines(r.out) };
    }

    case "conflict_markers": {
      if (params.files.length === 0) return { op: "conflict_markers", kind: "clean" };
      for (const file of params.files) await assertConfinedFile(wt.path, file);
      const r = await runHardenedGit(
        dataDir,
        wt.path,
        [
          "--literal-pathspecs",
          "grep",
          "--no-index",
          "-l",
          "-E",
          "-e",
          `^(${"<".repeat(7)}|${">".repeat(7)})( |$)`,
          "--",
          ...params.files,
        ],
        timeoutMs,
      );
      if (r.code === 0) return { op: "conflict_markers", kind: "found", files: lines(r.out) };
      if (r.code === 1) return { op: "conflict_markers", kind: "clean" };
      return { op: "conflict_markers", kind: "error", output: redactText(`${r.out}${r.err}`) };
    }

    case "stage": {
      await assertCleanRepoConfig(wt);
      for (const file of params.files) await assertConfinedFile(wt.path, file);
      const r = await runHardenedGit(
        dataDir,
        wt.path,
        ["--literal-pathspecs", "add", "-A", "--", ...params.files],
        timeoutMs,
      );
      return doneOf("stage", r);
    }

    case "commit_merge": {
      await assertCleanRepoConfig(wt);
      const r = await runHardenedGit(dataDir, wt.path, ["commit", "--no-edit"], timeoutMs);
      return doneOf("commit_merge", r);
    }

    case "conflict_probe": {
      const merged = await runHardenedGit(
        dataDir,
        wt.path,
        ["merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", params.base],
        timeoutMs,
      );
      if (merged.code !== 1) return { op: "conflict_probe", files: [] };
      return { op: "conflict_probe", files: lines(merged.out.split("\n").slice(1).join("\n")) };
    }

    case "export_bundle": {
      await assertCleanRepoConfig(wt);
      const headRes = await runHardenedGit(
        dataDir,
        wt.path,
        ["rev-parse", "--verify", "HEAD"],
        timeoutMs,
      );
      if (headRes.code !== 0) {
        throw execError(
          "invalid_bundle",
          `Cannot resolve HEAD: ${redactText(`${headRes.out}${headRes.err}`).trim()}`,
        );
      }
      const headSha = headRes.out.trim();
      const baseRes = await runHardenedGit(
        dataDir,
        wt.path,
        ["rev-parse", "--verify", "--quiet", `${params.baseRef}^{commit}`],
        timeoutMs,
      );
      if (baseRes.code !== 0) {
        throw execError("invalid_bundle", `Base ref does not exist: ${params.baseRef}`);
      }
      const [changedRes, subjectsRes, countRes] = await Promise.all([
        runHardenedGit(
          dataDir,
          wt.path,
          ["diff", "--no-ext-diff", "--name-only", `${params.baseRef}...HEAD`],
          timeoutMs,
        ),
        runHardenedGit(
          dataDir,
          wt.path,
          ["log", "--reverse", "--no-merges", "--format=%s", `${params.baseRef}..HEAD`],
          timeoutMs,
        ),
        runHardenedGit(
          dataDir,
          wt.path,
          ["rev-list", "--count", `${params.baseRef}..HEAD`],
          timeoutMs,
        ),
      ]);
      const commitCount = Number(countRes.out.trim());
      if (countRes.code === 0 && commitCount === 0) {
        return {
          op: "export_bundle",
          headSha,
          bundleBase64: "",
          changedFiles: lines(changedRes.out),
          commitSubjects: subjectsRes.out,
        };
      }
      return withTempBundle(dataDir, "export", async (tmpFile) => {
        const created = await runHardenedGit(
          dataDir,
          wt.path,
          ["bundle", "create", tmpFile, `${params.baseRef}..HEAD`],
          timeoutMs,
        );
        if (created.code !== 0) {
          throw execError(
            "invalid_bundle",
            `Failed to create bundle: ${redactText(`${created.out}${created.err}`).trim()}`,
          );
        }
        const info = await stat(tmpFile);
        if (info.size > maxBundleBytes) {
          throw execError(
            "bundle_too_large",
            `Bundle size ${info.size} bytes exceeds limit of ${maxBundleBytes} bytes`,
          );
        }
        const bytes = await readFile(tmpFile);
        return {
          op: "export_bundle",
          headSha,
          bundleBase64: bytes.toString("base64"),
          changedFiles: lines(changedRes.out),
          commitSubjects: subjectsRes.out,
        };
      });
    }
  }
};

// ---- `_cycle/worktree/context` ----

export const runWorktreeContext = async (
  dataDir: string,
  params: WorktreeContextParams,
): Promise<WorktreeContextResult> => {
  switch (params.op) {
    case "stage": {
      const scope = assertSafeKey(params.scope, "invalid_scope");
      const entries = Object.entries(params.files);
      let totalBytes = 0;
      for (const [key, content] of entries) {
        if (
          key.startsWith("/") ||
          key.endsWith("/") ||
          key.includes("\\") ||
          hasControlChar(key) ||
          key.split("/").some((part) => part === "" || part === "." || part === "..")
        ) {
          throw execError("invalid_path", `Invalid context file path: ${key}`);
        }
        totalBytes += Buffer.byteLength(content, "utf8");
        if (totalBytes > WORKTREE_CONTEXT_MAX_BYTES) {
          throw execError("too_large", "Staged context files exceed size limit");
        }
      }
      const dir = executorContextDir(dataDir, scope);
      await rm(dir, { recursive: true, force: true });
      await ensureDir0700(dir);
      const realDir = await realpath(dir);
      for (const [key, content] of entries) {
        const target = resolve(realDir, key);
        if (!within(target, realDir) || target === realDir) {
          throw execError("invalid_path", `Context file escapes scope directory: ${key}`);
        }
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, content, { encoding: "utf8", mode: 0o400 });
        await chmod(target, 0o400);
      }
      return { op: "stage", dir: realDir };
    }

    case "clean": {
      const scope = assertSafeKey(params.scope, "invalid_scope");
      const dir = executorContextDir(dataDir, scope);
      const existed = await lstat(dir).then(
        () => true,
        () => false,
      );
      if (!existed) return { op: "clean", removed: false };
      await rm(dir, { recursive: true, force: true });
      return { op: "clean", removed: true };
    }

    case "read_text": {
      const wt = await resolveManagedWorktree(dataDir, params.cwd);
      const limit = params.maxBytes ?? WORKTREE_READ_TEXT_MAX_BYTES;
      if (limit > WORKTREE_READ_TEXT_MAX_BYTES) {
        throw execError("too_large", `maxBytes exceeds limit (${WORKTREE_READ_TEXT_MAX_BYTES})`);
      }
      const { real } = await assertConfinedFile(wt.path, params.path, { requireExisting: true });
      if (real === undefined) throw execError("not_found", `File not found: ${params.path}`);
      const preInfo = await stat(real).catch(() => undefined);
      if (preInfo === undefined) throw execError("not_found", `File not found: ${params.path}`);
      if (!preInfo.isFile()) {
        throw execError("invalid_path", `Not a regular file: ${params.path}`);
      }
      const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
      const handle = await open(real, openFlags);
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          throw execError("invalid_path", `Not a regular file: ${params.path}`);
        }
        const buf = Buffer.alloc(limit + 1);
        const { bytesRead } = await handle.read(buf, 0, limit + 1, 0);
        const truncated = bytesRead > limit;
        const end = truncated ? characterBoundary(buf.subarray(0, limit)) : bytesRead;
        return {
          op: "read_text",
          content: new TextDecoder().decode(buf.subarray(0, end)),
          truncated,
        };
      } finally {
        await handle.close();
      }
    }

    case "check_paths": {
      const wt = await resolveManagedWorktree(dataDir, params.cwd);
      const exists: Record<string, boolean> = {};
      for (const relPath of params.paths) {
        assertSafeRelativePath(relPath);
        const candidate = resolve(wt.path, relPath);
        if (!within(candidate, wt.path) || candidate === wt.path) {
          throw execError("invalid_path", `Path escapes worktree: ${relPath}`);
        }
        const real = await realpath(candidate).catch(() => undefined);
        if (real === undefined || !within(real, wt.path)) {
          exists[relPath] = false;
        } else {
          exists[relPath] = await stat(real).then(
            () => true,
            () => false,
          );
        }
      }
      return { op: "check_paths", exists };
    }
  }
};
