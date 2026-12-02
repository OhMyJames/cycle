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
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  CycleErrorCode,
  WORKTREE_BUNDLE_MAX_BYTES,
  WORKTREE_CONTEXT_MAX_BYTES,
  WORKTREE_ENV_KEY,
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
import type { Activity } from "./turns.ts";

const SAFE_KEY = /^[A-Za-z0-9._-]{1,64}$/;
const MANAGED_REF = /^refs\/(?:remotes\/origin|loop-pr|heads\/loop-pr)\/[A-Za-z0-9._/-]+$/;
/** What any connection may run for the Loop; an executor adds its owner's `executor.verifyPrograms` (§19, §20). */
const VERIFY_ALLOWLIST: ReadonlySet<string> = new Set(["bun"]);

/** The programs a call may run: `bun`, and the executor's own when it is the executor channel. */
const allowedPrograms = (programs: readonly string[] | undefined): ReadonlySet<string> =>
  programs === undefined || programs.length === 0
    ? VERIFY_ALLOWLIST
    : new Set([...VERIFY_ALLOWLIST, ...programs]);

/**
 * The program to run, when the owner allows it: a name on PATH as it is, or a path inside the worktree as that file,
 * which must really be in the worktree (a link that leads out of it is refused, however it is listed).
 */
const checkProgram = async (
  argv: readonly string[],
  programs: readonly string[] | undefined,
  worktree: string,
): Promise<string> => {
  const [command] = argv;
  const refuse = () => execError("command_not_allowed", `Command is not allowed: ${command ?? ""}`);
  if (
    command === undefined ||
    !allowedPrograms(programs).has(command) ||
    argv.some((arg) => arg.includes("\0"))
  )
    throw refuse();
  if (!command.includes("/")) return command;
  const path = join(worktree, command);
  const [real, root] = await Promise.all([realpath(path), realpath(worktree)]).catch(() => {
    throw refuse();
  });
  if (real !== root && !real.startsWith(`${root}/`)) throw refuse();
  return path;
};

/**
 * A Project's own variables (docs/protocol.md §19), checked here again whatever the schema said: only uv's, pip's and
 * PYTHONDONTWRITEBYTECODE, so nothing a client sends can change HOME, PATH or what a program loads.
 */
const projectEnv = (env: Readonly<Record<string, string>> | undefined): Record<string, string> => {
  if (env === undefined) return {};
  for (const [key, value] of Object.entries(env))
    if (!WORKTREE_ENV_KEY.test(key) || typeof value !== "string" || value.includes("\0"))
      throw execError("env_not_allowed", `Environment variable is not allowed: ${key}`);
  return { ...env };
};

/**
 * uv keeps its downloads in a shared cache, as bun does, so a run does not fetch every dependency again. Every program
 * a Project runs besides `bun` gets it, since a Project's script or test may call uv itself; `bun`'s environment stays
 * as it always was.
 */
const withProgramCache = async (
  dataDir: string,
  command: string,
  env: Record<string, string>,
): Promise<Record<string, string>> =>
  VERIFY_ALLOWLIST.has(command)
    ? env
    : { ...env, UV_CACHE_DIR: await ensureDir0700(join(dataDir, "executor-cache", "uv")) };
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
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgSign=false",
  "-c",
  "gpg.program=/bin/false",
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

const assertSafeCheckPath = (relPath: string): string => {
  if (
    relPath === "" ||
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    relPath.includes("\0") ||
    relPath.split(/[/\\]/).includes("..")
  ) {
    throw execError("invalid_path", `Path must be relative and inside the worktree: ${relPath}`);
  }
  return relPath;
};

const assertSafeRelativePath = (relPath: string): string => {
  if (relPath === ".") {
    throw execError("invalid_path", `Path must be relative and inside the worktree: ${relPath}`);
  }
  return assertSafeCheckPath(relPath);
};

const assertManagedRef = (ref: string): string => {
  if (!MANAGED_REF.test(ref) || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock")) {
    throw execError("invalid_bundle", `Unmanaged ref destination: ${ref}`);
  }
  return ref;
};

const executorHomeDir = (dataDir: string, runKey: string): string =>
  join(dataDir, "executor-home", runKey);

const executorInternalDir = (dataDir: string, name: "git-home" | "install-home"): string =>
  join(dataDir, "executor-internal", name);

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
  runKey?: string,
): Promise<{ home: string; bunCache: string; playwright: string; electron: string }> => {
  const home = await ensureDir0700(
    runKey !== undefined
      ? executorHomeDir(dataDir, runKey)
      : executorInternalDir(dataDir, "install-home"),
  );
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
  const gitHome = await ensureDir0700(executorInternalDir(dataDir, "git-home"));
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

type SpawnResult = {
  code: number;
  out: string;
  err: string;
  timedOut: boolean;
  truncated: boolean;
};

type TrackedProc = {
  id: number;
  connectionId: string | undefined;
  label: string;
  kill: () => void;
  done: Promise<void>;
};

/**
 * Tracks live worktree-exec process groups (`_cycle/worktree/verify` and `_cycle/worktree/git`) so daemon idle/update
 * checks wait for them, and client disconnect or daemon shutdown reaps their process groups cleanly.
 */
export class WorktreeExecTracker {
  readonly #now: () => number;
  readonly #onSettled: (() => void) | undefined;
  readonly #active = new Map<number, TrackedProc>();
  #seq = 0;
  #lastActive = 0;
  #closed = false;

  constructor(options: { now?: () => number; onSettled?: () => void } = {}) {
    this.#now = options.now ?? Date.now;
    this.#onSettled = options.onSettled;
  }

  get size(): number {
    return this.#active.size;
  }

  get lastActive(): number {
    return this.#lastActive;
  }

  activities(): Activity[] {
    return [...this.#active.values()].map((entry) => ({
      sessionId: `worktree-exec:${entry.id}`,
      title: entry.label,
      turn: false,
      pending: 0,
      background: 1,
      queued: 0,
    }));
  }

  register(entry: {
    connectionId?: string | undefined;
    label: string;
    kill: () => void;
    done: Promise<void>;
  }): () => void {
    const id = ++this.#seq;
    if (this.#closed) {
      entry.kill();
      return () => undefined;
    }
    this.#active.set(id, {
      id,
      connectionId: entry.connectionId,
      label: entry.label,
      kill: entry.kill,
      done: entry.done,
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active.delete(id);
      this.#lastActive = this.#now();
      if (this.#active.size === 0) this.#onSettled?.();
    };
  }

  abortConnection(connectionId: string): void {
    for (const entry of [...this.#active.values()]) {
      if (entry.connectionId === connectionId) entry.kill();
    }
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    const pending: Promise<void>[] = [];
    for (const entry of [...this.#active.values()]) {
      entry.kill();
      pending.push(entry.done);
    }
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolveWait) => {
        timer = setTimeout(resolveWait, KILL_GRACE_MS + 1_500);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type ExecTracking = {
  tracker?: WorktreeExecTracker;
  connectionId?: string;
  /** Programs this connection may run besides `bun` (an executor's `executor.verifyPrograms`, §19/§20). */
  programs?: readonly string[] | undefined;
};

const readStream = async (
  stream: ReadableStream<Uint8Array>,
  maxChars: number,
  mode: "head" | "tail",
  onUpdate: (text: string, truncated: boolean) => void,
): Promise<void> => {
  const decoder = new TextDecoder();
  let text = "";
  let truncated = false;
  const push = (chunkText: string) => {
    if (chunkText === "") return;
    if (mode === "head") {
      if (text.length < maxChars) {
        const remaining = maxChars - text.length;
        if (chunkText.length <= remaining) {
          text += chunkText;
        } else {
          text += chunkText.slice(0, remaining);
          truncated = true;
        }
      } else {
        truncated = true;
      }
    } else {
      text += chunkText;
      if (text.length > maxChars) {
        text = text.slice(text.length - maxChars);
        truncated = true;
      }
    }
    onUpdate(text, truncated);
  };
  try {
    for await (const chunk of stream) {
      push(decoder.decode(chunk, { stream: true }));
    }
    push(decoder.decode());
  } catch {
    // Stream aborted when process group was reaped; keep whatever was already read.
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
    keep?: "head" | "tail";
    tracker?: WorktreeExecTracker;
    connectionId?: string;
    label?: string;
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
    return { code: 127, out: "", err: String(error), timedOut: false, truncated: false };
  }
  let timedOut = false;
  let aborted = false;
  let exited = false;
  let reaped = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  let abortForceTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });
  const reapGroup = () => {
    if (reaped) return;
    reaped = true;
    killGroup(proc, "SIGKILL");
  };
  const abort = () => {
    if (aborted) return;
    aborted = true;
    killGroup(proc, "SIGTERM");
    abortForceTimer = setTimeout(reapGroup, KILL_GRACE_MS);
  };
  const unregister = options.tracker?.register({
    connectionId: options.connectionId,
    label: options.label ?? argv[0],
    kill: abort,
    done,
  });
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(proc, "SIGTERM");
    forceKillTimer = setTimeout(reapGroup, KILL_GRACE_MS);
  }, options.timeoutMs);
  let out = "";
  let err = "";
  let outTruncated = false;
  let errTruncated = false;
  const mode = options.keep ?? "tail";
  try {
    const reading = Promise.all([
      readStream(proc.stdout, options.maxChars, mode, (text, trunc) => {
        out = text;
        outTruncated = trunc;
      }),
      readStream(proc.stderr, options.maxChars, mode, (text, trunc) => {
        err = text;
        errTruncated = trunc;
      }),
    ]);
    await proc.exited;
    exited = true;
    clearTimeout(timer);
    if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
    if (abortForceTimer !== undefined) clearTimeout(abortForceTimer);
    if (timedOut || aborted) {
      // Ensure any lingering grandchildren in the process group are gone immediately.
      reapGroup();
      if (aborted) {
        void reading.catch(() => undefined);
        throw new RpcError(
          CycleErrorCode.DaemonStopped,
          "Worktree command was interrupted because the daemon or connection closed",
        );
      }
    } else {
      // A grandchild that outlives the command may hold stdout/stderr open: wait briefly for buffered output, then
      // reap the process group only if streams are still open (avoiding signaling a recycled pgid after clean exit).
      let readingDone = false;
      await Promise.race([
        reading.then(() => {
          readingDone = true;
        }),
        new Promise<void>((resolveGrace) => {
          graceTimer = setTimeout(resolveGrace, 2_000);
        }),
      ]);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      if (!readingDone) reapGroup();
    }
    void reading.catch(() => undefined);
    return {
      code: proc.exitCode ?? 1,
      out,
      err,
      timedOut,
      truncated: outTruncated || errTruncated,
    };
  } finally {
    clearTimeout(timer);
    if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
    if (abortForceTimer !== undefined) clearTimeout(abortForceTimer);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    if (!exited || timedOut || aborted) reapGroup();
    unregister?.();
    resolveDone();
  }
};

const runHardenedGit = async (
  dataDir: string,
  cwd: string,
  args: readonly string[],
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
  options: ExecTracking & { maxChars?: number; keep?: "head" | "tail"; label?: string } = {},
): Promise<SpawnResult> =>
  spawnIsolated(["git", "-C", cwd, ...GIT_SAFE, ...args], {
    cwd,
    env: await buildGitEnv(dataDir),
    timeoutMs,
    maxChars: options.maxChars ?? MAX_GIT_OUTPUT,
    keep: options.keep ?? "head",
    ...(options.tracker !== undefined ? { tracker: options.tracker } : {}),
    ...(options.connectionId !== undefined ? { connectionId: options.connectionId } : {}),
    label: options.label ?? `git:${args[0] ?? "op"}`,
  });

const lines = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

const completeLines = (text: string, truncated: boolean): string[] => {
  if (!truncated) return lines(text);
  const lastNl = text.lastIndexOf("\n");
  return lastNl === -1 ? [] : lines(text.slice(0, lastNl));
};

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
  if (section === "core" && key === "worktree") {
    return "git config contains forbidden key core.worktree";
  }
  if ((section === "commit" || section === "tag") && key === "gpgsign") {
    return `git config contains forbidden key ${section}.gpgsign`;
  }
  if (section === "gpg" && key === "program") {
    return "git config contains forbidden key gpg.program";
  }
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

const assertCleanWorktreeConfig = async (wtPath: string): Promise<void> => {
  const wtGitDir = await resolveGitDir(wtPath);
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

const assertCleanRepoConfig = async (wt: ManagedWorktree): Promise<void> => {
  await assertCleanMainRepoConfig(wt.root);
  await assertCleanWorktreeConfig(wt.path);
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
  tracking: ExecTracking = {},
): Promise<WorktreeVerifyResult> => {
  const runKey = assertSafeKey(params.runKey, "invalid_run_key");
  const wt = await resolveManagedWorktree(dataDir, params.cwd);
  const [command, ...rest] = params.argv;
  const program = await checkProgram(params.argv, tracking.programs, wt.path);
  const extra = projectEnv(params.env);
  const dirs = await ensureExecutorDirs(dataDir, runKey);
  // The daemon's own variables are laid over the Project's: its isolation and its caches are not the Project's to move.
  const env = await withProgramCache(dataDir, command, { ...extra, ...buildVerifyEnv(dirs) });
  const res = await spawnIsolated([program, ...rest], {
    cwd: wt.path,
    env,
    timeoutMs: params.timeoutMs,
    maxChars: MAX_VERIFY_OUTPUT,
    keep: "tail",
    ...(tracking.tracker !== undefined ? { tracker: tracking.tracker } : {}),
    ...(tracking.connectionId !== undefined ? { connectionId: tracking.connectionId } : {}),
    label: `verify:${runKey}`,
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
  options: ExecTracking & { maxBundleBytes?: number; maxGitOutputChars?: number } = {},
): Promise<WorktreeGitResult> => {
  const timeoutMs = params.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBundleBytes = options.maxBundleBytes ?? WORKTREE_BUNDLE_MAX_BYTES;
  const gitOpts = {
    ...(options.tracker !== undefined ? { tracker: options.tracker } : {}),
    ...(options.connectionId !== undefined ? { connectionId: options.connectionId } : {}),
    ...(options.maxGitOutputChars !== undefined ? { maxChars: options.maxGitOutputChars } : {}),
  };
  const git = (cwd: string, args: readonly string[]) =>
    runHardenedGit(dataDir, cwd, args, timeoutMs, gitOpts);

  switch (params.op) {
    case "has_commit": {
      const root = await resolveRepoRoot(dataDir, params.repoRoot);
      await assertCleanMainRepoConfig(root);
      const targetRef = params.ref ?? "refs/remotes/origin/main";
      const refRes = await git(root, ["rev-parse", "--verify", "--quiet", `${targetRef}^{commit}`]);
      const refSha = refRes.code === 0 ? refRes.out.trim() : null;
      let exists = refSha !== null;
      let isAncestor: boolean | undefined;
      if (params.sha !== undefined) {
        const hasRes = await git(root, ["cat-file", "-e", `${params.sha}^{commit}`]);
        exists = hasRes.code === 0;
        if (exists && refSha !== null) {
          const anc = await git(root, ["merge-base", "--is-ancestor", params.sha, refSha]);
          isAncestor = anc.code === 0;
        }
      }
      return {
        op: "has_commit",
        exists,
        refSha,
        ...(isAncestor !== undefined ? { isAncestor } : {}),
      };
    }

    case "import_bundle": {
      const root = await resolveRepoRoot(dataDir, params.repoRoot);
      await assertCleanMainRepoConfig(root);
      for (const mapping of params.refs) assertManagedRef(mapping.dst);
      return withRepoLock(root, async () => {
        if (params.bundleBase64 === undefined) {
          for (const { src, dst } of params.refs) {
            const rev = await git(root, ["rev-parse", "--verify", "--quiet", `${src}^{commit}`]);
            if (rev.code !== 0) {
              throw execError("invalid_bundle", `Commit ${src} does not exist in repository`);
            }
            const upd = await git(root, ["update-ref", dst, rev.out.trim()]);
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
          const verified = await git(root, ["bundle", "verify", tmpFile]);
          if (verified.code !== 0) {
            throw execError(
              "invalid_bundle",
              `Bundle verification failed: ${redactText(`${verified.out}${verified.err}`).trim()}`,
            );
          }
          const unbundled = await git(root, ["bundle", "unbundle", tmpFile]);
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
              const rev = await git(root, ["rev-parse", "--verify", "--quiet", `${src}^{commit}`]);
              if (rev.code === 0) sha = rev.out.trim();
            }
            if (sha === undefined) {
              throw execError("invalid_bundle", `Source ref ${src} not found in bundle`);
            }
            const upd = await git(root, ["update-ref", dst, sha]);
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
      // Confine branch deletions strictly to this worktree's own checked-out branch or its exact `worktree-<relPath>` branch.
      const listed = await git(root, ["worktree", "list", "--porcelain"]);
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
      const relWt = relative(realBase, resolvedWt).replaceAll("\\", "/");
      const expectedBranch = `worktree-${relWt}`;
      for (const branch of params.branches) {
        if (branch !== worktreeBranch && branch !== expectedBranch) {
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
        await assertCleanWorktreeConfig(resolvedWt);
        if (params.force !== true) {
          const st = await git(resolvedWt, ["status", "--porcelain"]);
          if (st.code !== 0) return { op: "remove", status: "failed" };
          if (st.out.trim() !== "") return { op: "remove", status: "dirty" };
        }
        const removed = await git(root, [
          "worktree",
          "remove",
          ...(params.force === true ? ["--force"] : []),
          resolvedWt,
        ]);
        if (removed.code !== 0) return { op: "remove", status: "failed" };
      } else {
        const pruned = await git(root, ["worktree", "prune"]);
        if (pruned.code !== 0) return { op: "remove", status: "failed" };
      }
      for (const branch of params.branches) {
        const exists = await git(root, [
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/heads/${branch}`,
        ]);
        if (exists.code !== 0) continue;
        const deleted = await git(root, ["branch", "-D", branch]);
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

  // All remaining ops target a managed worktree; verify main + worktree git config before touching the worktree or index.
  const wt = await resolveManagedWorktree(dataDir, params.cwd);
  await assertCleanRepoConfig(wt);

  switch (params.op) {
    case "head": {
      const r = await git(wt.path, ["rev-parse", "HEAD"]);
      return r.code === 0
        ? { op: "head", ok: true, sha: r.out.trim() }
        : { op: "head", ok: false, error: redactText(`${r.out}${r.err}`) };
    }

    case "diff": {
      const r = await git(wt.path, [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        `${params.base}...HEAD`,
      ]);
      if (r.code !== 0 || r.timedOut) {
        throw execError(
          "not_found",
          `git diff failed for base "${params.base}": ${redactText(`${r.out}${r.err}`).trim()}`,
        );
      }
      return { op: "diff", output: r.out, ...(r.truncated ? { truncated: true } : {}) };
    }

    case "changed_files": {
      const r = await git(wt.path, [
        "diff",
        "--no-ext-diff",
        "--name-only",
        ...(params.filter !== undefined ? [`--diff-filter=${params.filter}`] : []),
        `${params.base}...HEAD`,
      ]);
      if (r.code !== 0 || r.timedOut) {
        throw execError(
          "not_found",
          `git diff --name-only failed for base "${params.base}": ${redactText(`${r.out}${r.err}`).trim()}`,
        );
      }
      return {
        op: "changed_files",
        files: completeLines(r.out, r.truncated),
        ...(r.truncated ? { truncated: true } : {}),
      };
    }

    case "log": {
      const r = await git(wt.path, ["log", "--oneline", `${params.base}..HEAD`]);
      if (r.code !== 0 || r.timedOut) {
        throw execError(
          "not_found",
          `git log failed for base "${params.base}": ${redactText(`${r.out}${r.err}`).trim()}`,
        );
      }
      return { op: "log", output: r.out, ...(r.truncated ? { truncated: true } : {}) };
    }

    case "commit_subjects": {
      const r = await git(wt.path, [
        "log",
        "--reverse",
        "--no-merges",
        "--format=%s",
        `${params.base}..HEAD`,
      ]);
      if (r.code !== 0 || r.timedOut) {
        throw execError(
          "not_found",
          `git log failed for base "${params.base}": ${redactText(`${r.out}${r.err}`).trim()}`,
        );
      }
      return { op: "commit_subjects", output: r.out, ...(r.truncated ? { truncated: true } : {}) };
    }

    case "snapshot": {
      const head = await git(wt.path, ["rev-parse", "HEAD"]);
      const status = await git(wt.path, ["status", "--porcelain"]);
      if (head.code !== 0 || status.code !== 0) {
        return {
          op: "snapshot",
          snapshot: `snapshot-error:${randomBytes(8).toString("hex")}\n`,
        };
      }
      return { op: "snapshot", snapshot: `${head.out.trim()}\n${status.out}` };
    }

    case "status": {
      const r = await git(wt.path, ["status", "--porcelain"]);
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
        ...(options.tracker !== undefined ? { tracker: options.tracker } : {}),
        ...(options.connectionId !== undefined ? { connectionId: options.connectionId } : {}),
        label: "git:free_kb",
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
      const status = await git(wt.path, ["status", "--porcelain"]);
      if (status.code !== 0) return { op: "node_modules_dirs", ok: false, reason: "status_failed" };
      if (status.out.trim() !== "") return { op: "node_modules_dirs", ok: false, reason: "dirty" };
      const listed = await git(wt.path, [
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
      ]);
      if (listed.code !== 0) return { op: "node_modules_dirs", ok: false, reason: "list_failed" };
      const rawOut = listed.truncated
        ? listed.out.slice(0, Math.max(0, listed.out.lastIndexOf("\0")))
        : listed.out;
      const dirs = rawOut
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
        params.runKey !== undefined ? assertSafeKey(params.runKey, "invalid_run_key") : undefined;
      // A Project's own install command (§19): checked like a verify command; without one, `bun install` as ever.
      const argv = params.argv ?? ["bun", "install"];
      const program =
        params.argv !== undefined
          ? await checkProgram(params.argv, options.programs, wt.path)
          : "bun";
      const extra = projectEnv(params.env);
      const dirs = await ensureExecutorDirs(dataDir, runKey);
      const res = await spawnIsolated([program, ...argv.slice(1)], {
        cwd: wt.path,
        env: await withProgramCache(dataDir, argv[0], { ...extra, ...buildVerifyEnv(dirs) }),
        timeoutMs: params.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
        maxChars: MAX_VERIFY_OUTPUT,
        keep: "tail",
        ...(options.tracker !== undefined ? { tracker: options.tracker } : {}),
        ...(options.connectionId !== undefined ? { connectionId: options.connectionId } : {}),
        label: `install:${runKey ?? "shared"}`,
      });
      return doneOf("install", res);
    }

    case "release_node_modules": {
      type ValidatedTarget = {
        dir: string;
        target: string;
        parentPath: string;
        parentDev: number | undefined;
        parentIno: number | undefined;
        targetDev: number | undefined;
        targetIno: number | undefined;
      };
      const targets: ValidatedTarget[] = [];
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
        const parentPath = dirname(candidate);
        const parentLink = await lstat(parentPath).catch(() => undefined);
        if (parentLink?.isSymbolicLink()) {
          throw execError("invalid_path", `Directory parent is a symlink: ${dir}`);
        }
        const parentReal = await resolveWithExistingAncestor(parentPath);
        if (!within(parentReal, wt.path)) {
          throw execError("invalid_path", `Directory parent escapes worktree via symlink: ${dir}`);
        }
        targets.push({
          dir,
          target: candidate,
          parentPath,
          parentDev: parentLink?.dev,
          parentIno: parentLink?.ino,
          targetDev: linkInfo?.dev,
          targetIno: linkInfo?.ino,
        });
      }
      try {
        for (const item of targets) {
          // Re-verify parent & target identity immediately before rm to narrow TOCTOU symlink swaps.
          const curTarget = await lstat(item.target).catch(() => undefined);
          if (curTarget === undefined) continue;
          if (
            curTarget.isSymbolicLink() ||
            (item.targetDev !== undefined &&
              (curTarget.dev !== item.targetDev || curTarget.ino !== item.targetIno))
          ) {
            throw execError("invalid_path", `Target changed before removal: ${item.dir}`);
          }
          const curParent = await lstat(item.parentPath).catch(() => undefined);
          if (
            curParent === undefined ||
            curParent.isSymbolicLink() ||
            (item.parentDev !== undefined &&
              (curParent.dev !== item.parentDev || curParent.ino !== item.parentIno))
          ) {
            throw execError("invalid_path", `Parent changed before removal: ${item.dir}`);
          }
          const curParentReal = await realpath(item.parentPath).catch(() => undefined);
          if (curParentReal === undefined || !within(curParentReal, wt.path)) {
            throw execError("invalid_path", `Parent escapes worktree before removal: ${item.dir}`);
          }
          await rm(item.target, { recursive: true, force: true });
        }
        return { op: "release_node_modules", ok: true };
      } catch (error) {
        if (error instanceof RpcError) throw error;
        return {
          op: "release_node_modules",
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    case "checkpoint": {
      const dirty = await git(wt.path, ["status", "--porcelain"]);
      if (dirty.code !== 0 || dirty.out.trim() === "") {
        return { op: "checkpoint", committed: false };
      }
      const added = await git(wt.path, ["add", "-A"]);
      if (added.code !== 0) return { op: "checkpoint", committed: false };
      const committed = await git(wt.path, ["commit", "-m", params.message]);
      return { op: "checkpoint", committed: committed.code === 0 };
    }

    case "merge_state": {
      const head = await git(wt.path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
      const unmerged = await git(wt.path, [
        "diff",
        "--no-ext-diff",
        "--name-only",
        "--diff-filter=U",
      ]);
      return {
        op: "merge_state",
        inProgress: head.code === 0,
        unmergedFiles: completeLines(unmerged.out, unmerged.truncated),
      };
    }

    case "merge_base": {
      const r = await git(wt.path, ["merge", "--no-edit", params.base]);
      return doneOf("merge_base", r);
    }

    case "abort_merge": {
      const r = await git(wt.path, ["merge", "--abort"]);
      return doneOf("abort_merge", r);
    }

    case "reset_hard": {
      const r = await git(wt.path, ["reset", "--hard", params.sha]);
      return doneOf("reset_hard", r);
    }

    case "is_ancestor": {
      const r = await git(wt.path, ["merge-base", "--is-ancestor", params.ref, "HEAD"]);
      return { op: "is_ancestor", isAncestor: r.code === 0 };
    }

    case "their_commits": {
      for (const file of params.files) assertSafeRelativePath(file);
      const r = await git(wt.path, [
        "--literal-pathspecs",
        "log",
        "--format=%s",
        `${params.preMergeSha}..${params.base}`,
        "--",
        ...params.files,
      ]);
      return { op: "their_commits", subjects: completeLines(r.out, r.truncated) };
    }

    case "conflict_markers": {
      if (params.files.length === 0) return { op: "conflict_markers", kind: "clean" };
      for (const file of params.files) await assertConfinedFile(wt.path, file);
      const r = await git(wt.path, [
        "--literal-pathspecs",
        "grep",
        "--no-index",
        "-l",
        "-E",
        "-e",
        `^(${"<".repeat(7)}|${">".repeat(7)})( |$)`,
        "--",
        ...params.files,
      ]);
      if (r.code === 0) {
        return {
          op: "conflict_markers",
          kind: "found",
          files: completeLines(r.out, r.truncated),
        };
      }
      if (r.code === 1) return { op: "conflict_markers", kind: "clean" };
      return { op: "conflict_markers", kind: "error", output: redactText(`${r.out}${r.err}`) };
    }

    case "stage": {
      for (const file of params.files) await assertConfinedFile(wt.path, file);
      const r = await git(wt.path, ["--literal-pathspecs", "add", "-A", "--", ...params.files]);
      return doneOf("stage", r);
    }

    case "commit_merge": {
      const r = await git(wt.path, ["commit", "--no-edit"]);
      return doneOf("commit_merge", r);
    }

    case "conflict_probe": {
      const merged = await git(wt.path, [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "HEAD",
        params.base,
      ]);
      if (merged.code !== 1) return { op: "conflict_probe", files: [] };
      return {
        op: "conflict_probe",
        files: completeLines(merged.out.split("\n").slice(1).join("\n"), merged.truncated),
      };
    }

    case "export_bundle": {
      const headRes = await git(wt.path, ["rev-parse", "--verify", "HEAD"]);
      if (headRes.code !== 0) {
        throw execError(
          "invalid_bundle",
          `Cannot resolve HEAD: ${redactText(`${headRes.out}${headRes.err}`).trim()}`,
        );
      }
      const headSha = headRes.out.trim();
      const baseRes = await git(wt.path, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${params.baseRef}^{commit}`,
      ]);
      if (baseRes.code !== 0) {
        throw execError("invalid_bundle", `Base ref does not exist: ${params.baseRef}`);
      }
      const [changedRes, subjectsRes, countRes] = await Promise.all([
        git(wt.path, ["diff", "--no-ext-diff", "--name-only", `${params.baseRef}...HEAD`]),
        git(wt.path, ["log", "--reverse", "--no-merges", "--format=%s", `${params.baseRef}..HEAD`]),
        git(wt.path, ["rev-list", "--count", `${params.baseRef}..HEAD`]),
      ]);
      const commitCount = Number(countRes.out.trim());
      if (countRes.code === 0 && commitCount === 0) {
        return {
          op: "export_bundle",
          headSha,
          bundleBase64: "",
          changedFiles: completeLines(changedRes.out, changedRes.truncated),
          commitSubjects: subjectsRes.out,
        };
      }
      return withTempBundle(dataDir, "export", async (tmpFile) => {
        const created = await git(wt.path, [
          "bundle",
          "create",
          tmpFile,
          `${params.baseRef}..HEAD`,
        ]);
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
          changedFiles: completeLines(changedRes.out, changedRes.truncated),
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
      const fileKeys = new Set<string>();
      const dirPrefixes = new Set<string>();
      for (const [key, content] of entries) {
        const parts = key.split("/");
        if (
          key.startsWith("/") ||
          key.endsWith("/") ||
          key.includes("\\") ||
          hasControlChar(key) ||
          parts.some((part) => part === "" || part === "." || part === "..")
        ) {
          throw execError("invalid_path", `Invalid context file path: ${key}`);
        }
        fileKeys.add(key);
        for (let i = 1; i < parts.length; i += 1) {
          dirPrefixes.add(parts.slice(0, i).join("/"));
        }
        totalBytes += Buffer.byteLength(content, "utf8");
        if (totalBytes > WORKTREE_CONTEXT_MAX_BYTES) {
          throw execError("too_large", "Staged context files exceed size limit");
        }
      }
      for (const key of fileKeys) {
        if (dirPrefixes.has(key)) {
          throw execError("invalid_path", `Conflicting file and directory context key: ${key}`);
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
      const preInfo = await lstat(real).catch(() => undefined);
      if (preInfo === undefined) throw execError("not_found", `File not found: ${params.path}`);
      if (!preInfo.isFile()) {
        throw execError("invalid_path", `Not a regular file: ${params.path}`);
      }
      const openFlags =
        fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
      let handle: Awaited<ReturnType<typeof open>>;
      try {
        handle = await open(real, openFlags);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") throw execError("not_found", `File not found: ${params.path}`);
        if (code === "ELOOP") {
          throw execError("invalid_path", `Refusing to follow symlink during read: ${params.path}`);
        }
        throw execError("invalid_path", `Cannot open file: ${params.path}`);
      }
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          throw execError("invalid_path", `Not a regular file: ${params.path}`);
        }
        if (info.dev !== preInfo.dev || info.ino !== preInfo.ino) {
          throw execError("invalid_path", `File changed during read: ${params.path}`);
        }
        const parentReal = await realpath(dirname(real)).catch(() => undefined);
        if (parentReal === undefined || !within(parentReal, wt.path)) {
          throw execError("invalid_path", `File parent escaped worktree: ${params.path}`);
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
        assertSafeCheckPath(relPath);
        const candidate = resolve(wt.path, relPath);
        if (!within(candidate, wt.path)) {
          throw execError("invalid_path", `Path escapes worktree: ${relPath}`);
        }
        if (candidate === wt.path) {
          exists[relPath] = true;
          continue;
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
