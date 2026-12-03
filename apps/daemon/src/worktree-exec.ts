import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import * as P from "@cycle/protocol";
import { INVALID_PARAMS, RpcError } from "./errors.ts";
import { characterBoundary } from "./fs.ts";
import { redactText } from "./redact.ts";
import { within } from "./trust-file.ts";
import type { Activity } from "./turns.ts";

const SAFE_KEY = /^[A-Za-z0-9._-]{1,64}$/;
const MANAGED_REF = /^refs\/(?:remotes\/origin|loop-pr|heads\/loop-pr)\/[A-Za-z0-9._/-]+$/;
const VERIFY_ALLOWLIST: ReadonlySet<string> = new Set(["bun"]);
const BASE_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ"] as const;
const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 300_000;
const MAX_VERIFY_OUTPUT = 200_000;
const MAX_GIT_OUTPUT = 8 * 1024 * 1024;
const KILL_GRACE_MS = 500;
const GIT_SAFE = [
  "--no-pager",
  ...(
    "core.hooksPath=/dev/null core.fsmonitor=false core.sshCommand=ssh credential.helper= " +
    "core.askPass= core.pager=cat protocol.ext.allow=never commit.gpgsign=false " +
    "tag.gpgSign=false gpg.program=/bin/false"
  )
    .split(" ")
    .flatMap((x) => ["-c", x]),
];
const EXECUTOR_GITCONFIG =
  "[user]\n\tname = Cycle Loop\n\temail = loop@cycle.local\n[safe]\n\tdirectory = *\n";

const execError = (reason: P.WorktreeExecReason, msg: string, detail?: Record<string, unknown>) =>
  new RpcError(INVALID_PARAMS, msg, { reason, ...detail });
const lstatOrUndef = (p: string) => fsp.lstat(p).catch(() => undefined);
const realOrUndef = (p: string) => fsp.realpath(p).catch(() => undefined);

const hasControlChar = (v: string): boolean => {
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
};

const assertSafeKey = (v: string, reason: "invalid_run_key" | "invalid_scope"): string => {
  if (!SAFE_KEY.test(v) || v === "." || v === ".." || v.includes(".."))
    throw execError(reason, `Invalid key: ${v}`);
  return v;
};

const assertSafeCheckPath = (rel: string): string => {
  if (
    rel === "" ||
    rel.startsWith("/") ||
    rel.startsWith("\\") ||
    rel.includes("\0") ||
    rel.split(/[/\\]/).includes("..")
  )
    throw execError("invalid_path", `Path must be relative and inside the worktree: ${rel}`);
  return rel;
};

const assertSafeRelativePath = (rel: string): string => {
  if (rel === ".")
    throw execError("invalid_path", `Path must be relative and inside the worktree: ${rel}`);
  return assertSafeCheckPath(rel);
};

const assertManagedRef = (ref: string): string => {
  if (!MANAGED_REF.test(ref) || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock"))
    throw execError("invalid_bundle", `Unmanaged ref destination: ${ref}`);
  return ref;
};

const executorHomeDir = (dataDir: string, runKey: string) => join(dataDir, "executor-home", runKey);
const executorInternalDir = (dataDir: string, name: "git-home" | "install-home") =>
  join(dataDir, "executor-internal", name);
const executorContextDir = (dataDir: string, scope: string) =>
  join(dataDir, "executor-context", scope);

const ensureDir0700 = async (dir: string): Promise<string> => {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(dir, 0o700);
  return dir;
};

const withTempBundle = async <T>(
  dataDir: string,
  prefix: string,
  fn: (tmp: string) => Promise<T>,
): Promise<T> => {
  const tmpFile = join(
    await ensureDir0700(join(dataDir, "executor-tmp")),
    `${prefix}-${randomBytes(8).toString("hex")}.bundle`,
  );
  try {
    return await fn(tmpFile);
  } finally {
    await fsp.rm(tmpFile, { force: true }).catch(() => undefined);
  }
};

const ensureExecutorDirs = async (dataDir: string, runKey?: string) => {
  const home = await ensureDir0700(
    runKey !== undefined
      ? executorHomeDir(dataDir, runKey)
      : executorInternalDir(dataDir, "install-home"),
  );
  const cacheRoot = await ensureDir0700(join(dataDir, "executor-cache"));
  const [bunCache, playwright, electron] = (await Promise.all(
    ["bun", "ms-playwright", "electron"].map((n) => ensureDir0700(join(cacheRoot, n))),
  )) as [string, string, string];
  return { home, bunCache, playwright, electron };
};

const ensureExecutorGitConfig = async (dataDir: string): Promise<string> => {
  await fsp.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, "executor-gitconfig");
  if ((await fsp.readFile(path, "utf8").catch(() => undefined)) === EXECUTOR_GITCONFIG) {
    await fsp.chmod(path, 0o600).catch(() => undefined);
    return path;
  }
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fsp.writeFile(tmp, EXECUTOR_GITCONFIG, { mode: 0o600 });
  await fsp.chmod(tmp, 0o600);
  await fsp.rename(tmp, path);
  return path;
};

const pickBaseEnv = (src: Record<string, string | undefined>): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const k of BASE_ENV_KEYS) if (src[k] !== undefined) env[k] = src[k];
  return env;
};

const buildVerifyEnv = (
  d: { home: string; bunCache: string; playwright: string; electron: string },
  src: Record<string, string | undefined> = process.env,
): Record<string, string> => ({
  ...pickBaseEnv(src),
  HOME: d.home,
  BUN_INSTALL_CACHE_DIR: d.bunCache,
  PLAYWRIGHT_BROWSERS_PATH: d.playwright,
  ELECTRON_CACHE: d.electron,
  CI: "1",
});

const buildGitEnv = async (
  dataDir: string,
  src: Record<string, string | undefined> = process.env,
): Promise<Record<string, string>> => {
  const [HOME, GIT_CONFIG_GLOBAL] = await Promise.all([
    ensureDir0700(executorInternalDir(dataDir, "git-home")),
    ensureExecutorGitConfig(dataDir),
  ]);
  return {
    ...pickBaseEnv(src),
    HOME,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL,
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

export class WorktreeExecTracker {
  readonly #now: () => number;
  readonly #onSettled: (() => void) | undefined;
  readonly #active = new Map<number, TrackedProc>();
  #seq = 0;
  #lastActive = 0;
  #closed = false;

  constructor(opts: { now?: () => number; onSettled?: () => void } = {}) {
    this.#now = opts.now ?? Date.now;
    this.#onSettled = opts.onSettled;
  }

  get size(): number {
    return this.#active.size;
  }
  get lastActive(): number {
    return this.#lastActive;
  }

  activities = (): Activity[] =>
    [...this.#active.values()].map((e) => ({
      sessionId: `worktree-exec:${e.id}`,
      title: e.label,
      turn: false,
      pending: 0,
      background: 1,
      queued: 0,
    }));

  register(e: {
    connectionId?: string | undefined;
    label: string;
    kill: () => void;
    done: Promise<void>;
  }): () => void {
    const id = ++this.#seq;
    if (this.#closed) {
      e.kill();
      return () => undefined;
    }
    this.#active.set(id, {
      id,
      connectionId: e.connectionId,
      label: e.label,
      kill: e.kill,
      done: e.done,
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

  abortConnection = (cid: string): void => {
    for (const e of [...this.#active.values()]) if (e.connectionId === cid) e.kill();
  };

  async closeAll(): Promise<void> {
    this.#closed = true;
    const pending: Promise<void>[] = [];
    for (const e of [...this.#active.values()]) {
      e.kill();
      pending.push(e.done);
    }
    if (!pending.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((r) => {
        timer = setTimeout(r, KILL_GRACE_MS + 1_500);
      }),
    ]);
    clearTimeout(timer);
  }
}

export type ExecTracking = {
  tracker?: WorktreeExecTracker;
  connectionId?: string;
  programs?: readonly string[] | undefined;
};

const checkProgram = async (
  argv: readonly string[],
  programs: readonly string[] | undefined,
  worktree: string,
): Promise<string> => {
  const [cmd] = argv;
  const refuse = () => execError("command_not_allowed", `Command is not allowed: ${cmd ?? ""}`);
  const allowed = cmd !== undefined && (VERIFY_ALLOWLIST.has(cmd) || !!programs?.includes(cmd));
  if (!allowed || argv.some((a) => a.includes("\0"))) throw refuse();
  if (!cmd.includes("/")) return cmd;
  const path = join(worktree, cmd);
  const [real, root] = await Promise.all([fsp.realpath(path), fsp.realpath(worktree)]).catch(() => {
    throw refuse();
  });
  if (real !== root && !real.startsWith(`${root}/`)) throw refuse();
  return path;
};

const projectEnv = (env: Readonly<Record<string, string>> | undefined): Record<string, string> => {
  for (const [k, v] of Object.entries(env ?? {}))
    if (!P.WORKTREE_ENV_KEY.test(k) || typeof v !== "string" || v.includes("\0"))
      throw execError("env_not_allowed", `Environment variable is not allowed: ${k}`);
  return { ...env };
};

const programEnv = async (
  dataDir: string,
  cmd: string,
  extra: Record<string, string>,
  base: Record<string, string>,
): Promise<Record<string, string>> =>
  VERIFY_ALLOWLIST.has(cmd)
    ? { ...extra, ...base }
    : {
        ...extra,
        ...base,
        UV_CACHE_DIR: await ensureDir0700(join(dataDir, "executor-cache", "uv")),
      };

const readStream = async (
  stream: ReadableStream<Uint8Array>,
  maxChars: number,
  mode: "head" | "tail",
  onUpdate: (text: string, truncated: boolean) => void,
): Promise<void> => {
  const dec = new TextDecoder();
  let [text, truncated] = ["", false];
  const push = (chunk: string) => {
    if (!chunk) return;
    if (mode === "head") {
      const rem = maxChars - text.length;
      if (rem <= 0) truncated = true;
      else if (chunk.length <= rem) text += chunk;
      else {
        text += chunk.slice(0, rem);
        truncated = true;
      }
    } else {
      text += chunk;
      if (text.length > maxChars) {
        text = text.slice(text.length - maxChars);
        truncated = true;
      }
    }
    onUpdate(text, truncated);
  };
  try {
    for await (const c of stream) push(dec.decode(c, { stream: true }));
    push(dec.decode());
  } catch {}
};

const killGroup = (proc: Bun.Subprocess<"ignore", "pipe", "pipe">, sig: NodeJS.Signals): void => {
  try {
    process.kill(-proc.pid, sig);
  } catch {
    try {
      proc.kill(sig);
    } catch {}
  }
};

type SpawnOpts = {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxChars: number;
  keep?: "head" | "tail";
  tracker?: WorktreeExecTracker;
  connectionId?: string;
  label?: string;
};

const spawnIsolated = async (
  argv: [string, ...string[]],
  opts: SpawnOpts,
): Promise<SpawnResult> => {
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(argv, {
      cwd: opts.cwd,
      env: opts.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (e) {
    return { code: 127, out: "", err: String(e), timedOut: false, truncated: false };
  }
  let [timedOut, aborted, exited, reaped] = [false, false, false, false];
  let [forceTimer, abortTimer, graceTimer] = [undefined, undefined, undefined] as (
    | ReturnType<typeof setTimeout>
    | undefined
  )[];
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });
  const reap = () => {
    if (!reaped) {
      reaped = true;
      killGroup(proc, "SIGKILL");
    }
  };
  const abort = () => {
    if (!aborted) {
      aborted = true;
      killGroup(proc, "SIGTERM");
      abortTimer = setTimeout(reap, KILL_GRACE_MS);
    }
  };
  const unregister = opts.tracker?.register({
    connectionId: opts.connectionId,
    label: opts.label ?? argv[0],
    kill: abort,
    done,
  });
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(proc, "SIGTERM");
    forceTimer = setTimeout(reap, KILL_GRACE_MS);
  }, opts.timeoutMs);
  let [out, err, outTrunc, errTrunc] = ["", "", false, false];
  const mode = opts.keep ?? "tail";
  try {
    const reading = Promise.all([
      readStream(proc.stdout, opts.maxChars, mode, (t, tr) => {
        out = t;
        outTrunc = tr;
      }),
      readStream(proc.stderr, opts.maxChars, mode, (t, tr) => {
        err = t;
        errTrunc = tr;
      }),
    ]);
    await proc.exited;
    exited = true;
    for (const tm of [timer, forceTimer, abortTimer]) clearTimeout(tm);
    if (timedOut || aborted) {
      reap();
      if (aborted) {
        void reading.catch(() => undefined);
        throw new RpcError(
          P.CycleErrorCode.DaemonStopped,
          "Worktree command was interrupted because the daemon or connection closed",
        );
      }
    } else {
      let readingDone = false;
      await Promise.race([
        reading.then(() => {
          readingDone = true;
        }),
        new Promise<void>((r) => {
          graceTimer = setTimeout(r, 2_000);
        }),
      ]);
      clearTimeout(graceTimer);
      if (!readingDone) reap();
    }
    void reading.catch(() => undefined);
    return { code: proc.exitCode ?? 1, out, err, timedOut, truncated: outTrunc || errTrunc };
  } finally {
    for (const tm of [timer, forceTimer, abortTimer, graceTimer]) clearTimeout(tm);
    if (!exited || timedOut || aborted) reap();
    unregister?.();
    resolveDone();
  }
};

const trackOpts = (t: ExecTracking) => ({
  ...(t.tracker !== undefined ? { tracker: t.tracker } : {}),
  ...(t.connectionId !== undefined ? { connectionId: t.connectionId } : {}),
});

const runHardenedGit = async (
  dataDir: string,
  cwd: string,
  args: readonly string[],
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
  opts: ExecTracking & { maxChars?: number; keep?: "head" | "tail"; label?: string } = {},
): Promise<SpawnResult> =>
  spawnIsolated(["git", "-C", cwd, ...GIT_SAFE, ...args], {
    cwd,
    env: await buildGitEnv(dataDir),
    timeoutMs,
    maxChars: opts.maxChars ?? MAX_GIT_OUTPUT,
    keep: opts.keep ?? "head",
    ...trackOpts(opts),
    label: opts.label ?? `git:${args[0] ?? "op"}`,
  });

const lines = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
const completeLines = (text: string, truncated: boolean): string[] => {
  if (!truncated) return lines(text);
  const nl = text.lastIndexOf("\n");
  return nl === -1 ? [] : lines(text.slice(0, nl));
};

type ListedWorktree = { path: string; branch?: string };
const parseWorktreeList = (porcelain: string): ListedWorktree[] => {
  const entries: ListedWorktree[] = [];
  for (const block of porcelain.split("\n\n")) {
    let [path, branch] = [undefined, undefined] as [string | undefined, string | undefined];
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice(9);
      else if (line.startsWith("branch refs/heads/")) branch = line.slice(18);
    }
    if (path !== undefined) entries.push({ path, ...(branch !== undefined ? { branch } : {}) });
  }
  return entries;
};

const realDirectory = async (raw: string, missingReason: P.WorktreeExecReason): Promise<string> => {
  if (!isAbsolute(raw) || raw.includes("\0"))
    throw execError("invalid_path", `Path must be an absolute path: ${raw}`);
  const real = await fsp.realpath(raw).catch(() => {
    throw execError(missingReason, `Directory does not exist: ${raw}`);
  });
  if (!(await fsp.stat(real).catch(() => undefined))?.isDirectory())
    throw execError(missingReason, `Not a directory: ${raw}`);
  return real;
};

const resolveRepoRoot = async (dataDir: string, repoRoot: string): Promise<string> => {
  const real = await realDirectory(repoRoot, "not_a_repository");
  const listed = await runHardenedGit(dataDir, real, ["worktree", "list", "--porcelain"]);
  const mainEntry = listed.code === 0 ? parseWorktreeList(listed.out)[0] : undefined;
  if (!mainEntry) throw execError("not_a_repository", `${repoRoot} is not a git repository`);
  const mainRoot = (await realOrUndef(mainEntry.path)) ?? resolve(mainEntry.path);
  if (real !== mainRoot)
    throw execError("not_a_repository", `${repoRoot} is not the repository main checkout`);
  return mainRoot;
};

type ManagedWorktree = { root: string; path: string; branch?: string };

const resolveManagedWorktree = async (dataDir: string, cwd: string): Promise<ManagedWorktree> => {
  const realCwd = await realDirectory(cwd, "not_a_worktree");
  const listed = await runHardenedGit(dataDir, realCwd, ["worktree", "list", "--porcelain"]);
  const entries = listed.code === 0 ? parseWorktreeList(listed.out) : [];
  const mainEntry = entries[0];
  if (!mainEntry) throw execError("not_a_worktree", `${cwd} is not in a git repository`);
  const mainRoot = (await realOrUndef(mainEntry.path)) ?? resolve(mainEntry.path);
  if (realCwd === mainRoot)
    throw execError("not_a_worktree", "The main checkout is not a managed worktree");
  let matched: ListedWorktree | undefined;
  for (const e of entries)
    if (((await realOrUndef(e.path)) ?? resolve(e.path)) === realCwd) {
      matched = e;
      break;
    }
  if (!matched) throw execError("not_a_worktree", `${cwd} is not a registered git worktree`);
  const realBase = await realOrUndef(join(mainRoot, ".agents", "worktree"));
  if (
    !realBase ||
    !within(realBase, mainRoot) ||
    !within(realCwd, realBase) ||
    realCwd === realBase
  )
    throw execError("not_a_worktree", `${cwd} is outside the managed .agents/worktree directory`);
  return {
    root: mainRoot,
    path: realCwd,
    ...(matched.branch !== undefined ? { branch: matched.branch } : {}),
  };
};

const resolveWithExistingAncestor = async (raw: string): Promise<string> => {
  const [abs, tail] = [resolve(raw), [] as string[]];
  for (let cur = abs; ; ) {
    const real = await realOrUndef(cur);
    if (real !== undefined) return tail.length === 0 ? real : join(real, ...tail.reverse());
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.push(basename(cur));
    cur = parent;
  }
};

const assertConfinedFile = async (
  wtReal: string,
  relPath: string,
  opts: { requireExisting?: boolean } = {},
): Promise<{ candidate: string; real: string | undefined }> => {
  assertSafeRelativePath(relPath);
  const candidate = resolve(wtReal, relPath);
  if (!within(candidate, wtReal) || candidate === wtReal)
    throw execError("invalid_path", `Path escapes worktree: ${relPath}`);
  try {
    const real = await fsp.realpath(candidate);
    if (!within(real, wtReal))
      throw execError("invalid_path", `Path escapes worktree via symlink: ${relPath}`);
    return { candidate, real };
  } catch (e) {
    if (e instanceof RpcError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR")
      throw execError("invalid_path", `Path cannot be inspected: ${relPath}`);
    if ((await lstatOrUndef(candidate))?.isSymbolicLink())
      throw execError("invalid_path", `Symlink cannot be resolved inside worktree: ${relPath}`);
    if (opts.requireExisting) throw execError("not_found", `File not found: ${relPath}`);
    if (!within(await resolveWithExistingAncestor(candidate), wtReal))
      throw execError("invalid_path", `Parent path escapes worktree via symlink: ${relPath}`);
    return { candidate, real: undefined };
  }
};

const stripUnquotedComment = (raw: string): string => {
  let [inQuotes, escaped] = [false, false];
  for (let i = 0; i < raw.length; i++) {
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
  while (i < line.length && /[A-Za-z0-9.-]/.test(line[i] ?? "")) i++;
  const rawName = line.slice(1, i);
  const dot = rawName.indexOf(".");
  const section = (dot !== -1 ? rawName.slice(0, dot) : rawName).toLowerCase();
  if (!rawName || !section) return { valid: false };
  while (line[i] === " " || line[i] === "\t") i++;
  if (line[i] === '"') {
    if (dot !== -1) return { valid: false };
    i++;
    let closed = false;
    while (i < line.length) {
      if (line[i] === "\\") {
        i += 2;
        if (i > line.length) return { valid: false };
        continue;
      }
      if (line[i++] === '"') {
        closed = true;
        break;
      }
    }
    if (!closed) return { valid: false };
    while (line[i] === " " || line[i] === "\t") i++;
  }
  return line[i] === "]"
    ? { valid: true, section, rest: line.slice(i + 1).trim() }
    : { valid: false };
};

const FORBIDDEN_SECTIONS = new Set(["include", "includeif", "filter"]);
const GLOBAL_BAD_KEYS: Record<string, string> = {
  sshcommand: "core.sshCommand",
  attributesfile: "core.attributesFile",
  insteadof: "url.*.insteadof",
  pushinsteadof: "url.*.pushinsteadof",
  pushurl: "remote.*.pushurl",
  uploadpack: "remote.*.uploadpack",
  receivepack: "remote.*.receivepack",
};

const checkGitDirective = (section: string, entry: string): string | undefined => {
  const eq = entry.indexOf("=");
  if (!entry || eq === -1) return undefined;
  const key = entry.slice(0, eq).trim().toLowerCase();
  if (GLOBAL_BAD_KEYS[key]) return `git config contains forbidden key ${GLOBAL_BAD_KEYS[key]}`;
  if (FORBIDDEN_SECTIONS.has(section))
    return `git config contains forbidden directive in [${section}]`;
  const pair = `${section}.${key}`;
  const badPair =
    pair === "core.worktree"
      ? pair
      : (section === "commit" || section === "tag") && key === "gpgsign"
        ? pair
        : pair === "gpg.program"
          ? pair
          : pair === "merge.driver"
            ? "merge.*.driver"
            : pair === "diff.external"
              ? pair
              : section === "diff" && (key === "textconv" || key === "command")
                ? `diff.*.${key}`
                : undefined;
  return badPair ? `git config contains forbidden key ${badPair}` : undefined;
};

const inspectGitConfigText = (text: string): string | undefined => {
  if (text.includes("\0")) return "git config contains NUL byte";
  let section = "";
  for (const raw of text.split(/\r?\n/)) {
    let entry = stripUnquotedComment(raw);
    if (!entry) continue;
    while (entry.startsWith("[")) {
      const h = parseSectionHeader(entry);
      if (!h.valid) return "git config contains malformed section header";
      section = h.section;
      if (FORBIDDEN_SECTIONS.has(section))
        return `git config contains forbidden section [${section}]`;
      entry = h.rest;
    }
    const v = checkGitDirective(section, entry);
    if (v) return v;
  }
  return undefined;
};

const resolveGitDir = async (dir: string): Promise<string | undefined> => {
  const dotGit = join(dir, ".git");
  const info = await lstatOrUndef(dotGit);
  if (info?.isDirectory()) return dotGit;
  if (!info?.isFile()) return undefined;
  const raw = /^gitdir:\s*(.+)$/m
    .exec(await fsp.readFile(dotGit, "utf8").catch(() => ""))?.[1]
    ?.trim();
  return raw ? (isAbsolute(raw) ? raw : resolve(dir, raw)) : undefined;
};

const assertCleanMainRepoConfig = async (repoRoot: string): Promise<void> => {
  const gitDir = await resolveGitDir(repoRoot);
  if (!gitDir) throw execError("config_tampered", "Repository .git directory not found");
  const text = await fsp.readFile(join(gitDir, "config"), "utf8").catch(() => undefined);
  if (text === undefined) throw execError("config_tampered", "Repository .git/config not found");
  const prob = inspectGitConfigText(text);
  if (prob) throw execError("config_tampered", prob);
};

const assertCleanWorktreeConfig = async (wtPath: string): Promise<void> => {
  const gitDir = await resolveGitDir(wtPath);
  if (!gitDir) return;
  const text = await fsp.readFile(join(gitDir, "config.worktree"), "utf8").catch(() => undefined);
  const prob = text !== undefined ? inspectGitConfigText(text) : undefined;
  if (prob) throw execError("config_tampered", prob);
};

const repoLocks = new Map<string, Promise<void>>();
const withRepoLock = async <T>(repoRoot: string, fn: () => Promise<T>): Promise<T> => {
  const prev = repoLocks.get(repoRoot) ?? Promise.resolve();
  let release!: () => void;
  const chained = prev.then(
    () =>
      new Promise<void>((r) => {
        release = r;
      }),
  );
  repoLocks.set(repoRoot, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(repoRoot) === chained) repoLocks.delete(repoRoot);
  }
};

export const runWorktreeVerify = async (
  dataDir: string,
  params: P.WorktreeVerifyParams,
  tracking: ExecTracking = {},
): Promise<P.WorktreeVerifyResult> => {
  const [runKey, wt] = [
    assertSafeKey(params.runKey, "invalid_run_key"),
    await resolveManagedWorktree(dataDir, params.cwd),
  ];
  const [cmd, ...rest] = params.argv;
  const program = await checkProgram(params.argv, tracking.programs, wt.path);
  const extra = projectEnv(params.env);
  const env = await programEnv(
    dataDir,
    cmd,
    extra,
    buildVerifyEnv(await ensureExecutorDirs(dataDir, runKey)),
  );
  const res = await spawnIsolated([program, ...rest], {
    cwd: wt.path,
    env,
    timeoutMs: params.timeoutMs,
    maxChars: MAX_VERIFY_OUTPUT,
    keep: "tail",
    ...trackOpts(tracking),
    label: `verify:${runKey}`,
  });
  const combined = `${res.out}${res.err}`;
  return {
    code: res.code,
    output: redactText(
      combined.length > MAX_VERIFY_OUTPUT ? combined.slice(-MAX_VERIFY_OUTPUT) : combined,
    ),
    timedOut: res.timedOut,
  };
};

const doneOf = <Op extends string>(
  op: Op,
  r: SpawnResult,
): { op: Op; ok: true } | { op: Op; ok: false; error: string } =>
  r.code === 0 && !r.timedOut
    ? { op, ok: true }
    : { op, ok: false, error: redactText(`${r.out}${r.err}`) };
const outText = (r: SpawnResult) => redactText(`${r.out}${r.err}`).trim();

export const runWorktreeGit = async (
  dataDir: string,
  params: P.WorktreeGitParams,
  opts: ExecTracking & { maxBundleBytes?: number; maxGitOutputChars?: number } = {},
): Promise<P.WorktreeGitResult> => {
  const [timeoutMs, maxBundleBytes] = [
    params.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    opts.maxBundleBytes ?? P.WORKTREE_BUNDLE_MAX_BYTES,
  ];
  const gitOpts = {
    ...trackOpts(opts),
    ...(opts.maxGitOutputChars !== undefined ? { maxChars: opts.maxGitOutputChars } : {}),
  };
  const git = (cwd: string, args: readonly string[]) =>
    runHardenedGit(dataDir, cwd, args, timeoutMs, gitOpts);
  const mustGit = async (
    cwd: string,
    args: readonly string[],
    reason: P.WorktreeExecReason,
    prefix: string,
  ) => {
    const r = await git(cwd, args);
    if (r.code !== 0 || r.timedOut) throw execError(reason, `${prefix}: ${outText(r)}`);
    return r;
  };

  if (params.op === "has_commit") {
    const root = await resolveRepoRoot(dataDir, params.repoRoot);
    await assertCleanMainRepoConfig(root);
    const refRes = await git(root, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${params.ref ?? "refs/remotes/origin/main"}^{commit}`,
    ]);
    const refSha = refRes.code === 0 ? refRes.out.trim() : null;
    let [exists, isAncestor] = [refSha !== null, undefined as boolean | undefined];
    if (params.sha !== undefined) {
      exists = (await git(root, ["cat-file", "-e", `${params.sha}^{commit}`])).code === 0;
      if (exists && refSha !== null)
        isAncestor =
          (await git(root, ["merge-base", "--is-ancestor", params.sha, refSha])).code === 0;
    }
    return {
      op: "has_commit",
      exists,
      refSha,
      ...(isAncestor !== undefined ? { isAncestor } : {}),
    };
  }

  if (params.op === "import_bundle") {
    const root = await resolveRepoRoot(dataDir, params.repoRoot);
    await assertCleanMainRepoConfig(root);
    for (const m of params.refs) assertManagedRef(m.dst);
    return withRepoLock(root, async () => {
      if (params.bundleBase64 === undefined) {
        for (const { src, dst } of params.refs) {
          const rev = await git(root, ["rev-parse", "--verify", "--quiet", `${src}^{commit}`]);
          if (rev.code !== 0)
            throw execError("invalid_bundle", `Commit ${src} does not exist in repository`);
          await mustGit(
            root,
            ["update-ref", dst, rev.out.trim()],
            "invalid_bundle",
            `Failed to update ref ${dst}`,
          );
        }
        return { op: "import_bundle", updated: params.refs.length };
      }
      const bytes = Buffer.from(params.bundleBase64, "base64");
      if (!bytes.byteLength) throw execError("invalid_bundle", "Empty bundle");
      if (bytes.byteLength > maxBundleBytes)
        throw execError(
          "bundle_too_large",
          `Bundle exceeds ${maxBundleBytes} bytes (${bytes.byteLength} bytes)`,
        );
      return withTempBundle(dataDir, "import", async (tmpFile) => {
        await fsp.writeFile(tmpFile, bytes, { mode: 0o600 });
        await mustGit(
          root,
          ["bundle", "verify", tmpFile],
          "invalid_bundle",
          "Bundle verification failed",
        );
        const unbundled = await mustGit(
          root,
          ["bundle", "unbundle", tmpFile],
          "invalid_bundle",
          "Bundle unbundle failed",
        );
        const bundleRefs = new Map<string, string>();
        for (const line of lines(unbundled.out)) {
          const sp = line.indexOf(" ");
          if (sp > 0 && line.slice(0, sp).trim() && line.slice(sp + 1).trim())
            bundleRefs.set(line.slice(sp + 1).trim(), line.slice(0, sp).trim());
        }
        for (const { src, dst } of params.refs) {
          let sha = bundleRefs.get(src);
          if (!sha) {
            const rev = await git(root, ["rev-parse", "--verify", "--quiet", `${src}^{commit}`]);
            if (rev.code === 0) sha = rev.out.trim();
          }
          if (!sha) throw execError("invalid_bundle", `Source ref ${src} not found in bundle`);
          await mustGit(
            root,
            ["update-ref", dst, sha],
            "invalid_bundle",
            `Failed to update ref ${dst}`,
          );
        }
        return { op: "import_bundle", updated: params.refs.length };
      });
    });
  }

  if (params.op === "remove") {
    const root = await resolveRepoRoot(dataDir, params.repoRoot);
    await assertCleanMainRepoConfig(root);
    if (params.runKey !== undefined) assertSafeKey(params.runKey, "invalid_run_key");
    if (params.contextScope !== undefined) assertSafeKey(params.contextScope, "invalid_scope");
    if (!isAbsolute(params.worktree) || params.worktree.includes("\0"))
      throw execError("invalid_path", `Worktree path must be absolute: ${params.worktree}`);
    const managedBase = join(root, ".agents", "worktree");
    const realBase = (await realOrUndef(managedBase)) ?? managedBase;
    if (!within(realBase, root))
      throw execError("not_a_worktree", "Managed worktree base escapes repository");
    if ((await lstatOrUndef(params.worktree))?.isSymbolicLink())
      throw execError("not_a_worktree", `Refusing to remove symlink path: ${params.worktree}`);
    const resolvedWt = await resolveWithExistingAncestor(params.worktree);
    if (!within(resolvedWt, realBase) || resolvedWt === realBase)
      throw execError(
        "not_a_worktree",
        `Worktree ${params.worktree} is outside the managed .agents/worktree directory`,
      );
    const listed = await git(root, ["worktree", "list", "--porcelain"]);
    let wtBranch: string | undefined;
    if (listed.code === 0) {
      for (const e of parseWorktreeList(listed.out))
        if (((await realOrUndef(e.path)) ?? resolve(e.path)) === resolvedWt) {
          wtBranch = e.branch;
          break;
        }
    }
    const expected = `worktree-${relative(realBase, resolvedWt).replaceAll("\\", "/")}`;
    for (const b of params.branches)
      if (b !== wtBranch && b !== expected)
        throw execError("invalid_path", `Refusing to delete branch outside worktree scope: ${b}`);
    if (await lstatOrUndef(resolvedWt)) {
      await assertCleanWorktreeConfig(resolvedWt);
      if (params.force !== true) {
        const st = await git(resolvedWt, ["status", "--porcelain"]);
        if (st.code !== 0) return { op: "remove", status: "failed" };
        if (st.out.trim() !== "") return { op: "remove", status: "dirty" };
      }
      if (
        (
          await git(root, [
            "worktree",
            "remove",
            ...(params.force === true ? ["--force"] : []),
            resolvedWt,
          ])
        ).code !== 0
      )
        return { op: "remove", status: "failed" };
    } else if ((await git(root, ["worktree", "prune"])).code !== 0)
      return { op: "remove", status: "failed" };
    for (const b of params.branches) {
      if ((await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`])).code !== 0)
        continue;
      if ((await git(root, ["branch", "-D", b])).code !== 0)
        return { op: "remove", status: "failed" };
    }
    if (params.runKey !== undefined)
      await fsp.rm(executorHomeDir(dataDir, params.runKey), { recursive: true, force: true });
    if (params.contextScope !== undefined)
      await fsp.rm(executorContextDir(dataDir, params.contextScope), {
        recursive: true,
        force: true,
      });
    return { op: "remove", status: "removed" };
  }

  const wt = await resolveManagedWorktree(dataDir, params.cwd);
  await assertCleanMainRepoConfig(wt.root);
  await assertCleanWorktreeConfig(wt.path);
  const baseGit = (args: string[], label: string) =>
    mustGit(
      wt.path,
      args,
      "not_found",
      `${label} failed for base "${(params as { base?: string }).base}"`,
    );

  switch (params.op) {
    case "head": {
      const r = await git(wt.path, ["rev-parse", "HEAD"]);
      return r.code === 0
        ? { op: "head", ok: true, sha: r.out.trim() }
        : { op: "head", ok: false, error: redactText(`${r.out}${r.err}`) };
    }
    case "diff": {
      const r = await baseGit(
        ["diff", "--no-ext-diff", "--no-textconv", `${params.base}...HEAD`],
        "git diff",
      );
      return { op: "diff", output: r.out, ...(r.truncated ? { truncated: true } : {}) };
    }
    case "changed_files": {
      const r = await baseGit(
        [
          "diff",
          "--no-ext-diff",
          "--name-only",
          ...(params.filter ? [`--diff-filter=${params.filter}`] : []),
          `${params.base}...HEAD`,
        ],
        "git diff --name-only",
      );
      return {
        op: "changed_files",
        files: completeLines(r.out, r.truncated),
        ...(r.truncated ? { truncated: true } : {}),
      };
    }
    case "log": {
      const r = await baseGit(["log", "--oneline", `${params.base}..HEAD`], "git log");
      return { op: "log", output: r.out, ...(r.truncated ? { truncated: true } : {}) };
    }
    case "commit_subjects": {
      const r = await baseGit(
        ["log", "--reverse", "--no-merges", "--format=%s", `${params.base}..HEAD`],
        "git log",
      );
      return { op: "commit_subjects", output: r.out, ...(r.truncated ? { truncated: true } : {}) };
    }
    case "snapshot": {
      const [head, st] = [
        await git(wt.path, ["rev-parse", "HEAD"]),
        await git(wt.path, ["status", "--porcelain"]),
      ];
      return head.code !== 0 || st.code !== 0
        ? { op: "snapshot", snapshot: `snapshot-error:${randomBytes(8).toString("hex")}\n` }
        : { op: "snapshot", snapshot: `${head.out.trim()}\n${st.out}` };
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
        ...trackOpts(opts),
        label: "git:free_kb",
      });
      const rows = res.code === 0 && !res.timedOut ? res.out.trim().split("\n") : [];
      if (rows.length !== 2 || !/avail/i.test(rows[0] ?? ""))
        return { op: "free_kb", freeKb: null };
      const cols = (rows[1] ?? "").trim().split(/\s+/);
      const cap = cols.findIndex((t) => /^\d+%$/.test(t));
      const field = cap > 0 ? (cols[cap - 1] ?? "") : "";
      const free = /^\d+$/.test(field) ? Number(field) : Number.NaN;
      return { op: "free_kb", freeKb: Number.isSafeInteger(free) ? free : null };
    }
    case "node_modules_dirs": {
      const st = await git(wt.path, ["status", "--porcelain"]);
      if (st.code !== 0) return { op: "node_modules_dirs", ok: false, reason: "status_failed" };
      if (st.out.trim() !== "") return { op: "node_modules_dirs", ok: false, reason: "dirty" };
      const ls = await git(wt.path, [
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
      ]);
      if (ls.code !== 0) return { op: "node_modules_dirs", ok: false, reason: "list_failed" };
      const rawOut = ls.truncated ? ls.out.slice(0, Math.max(0, ls.out.lastIndexOf("\0"))) : ls.out;
      const dirs = rawOut
        .split("\0")
        .map((e) => e.trim().replace(/\/+$/, ""))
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
      const argv = params.argv ?? ["bun", "install"];
      const program =
        params.argv !== undefined ? await checkProgram(params.argv, opts.programs, wt.path) : "bun";
      const extra = projectEnv(params.env);
      const env = await programEnv(
        dataDir,
        argv[0],
        extra,
        buildVerifyEnv(await ensureExecutorDirs(dataDir, runKey)),
      );
      const res = await spawnIsolated([program, ...argv.slice(1)], {
        cwd: wt.path,
        env,
        timeoutMs: params.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
        maxChars: MAX_VERIFY_OUTPUT,
        keep: "tail",
        ...trackOpts(opts),
        label: `install:${runKey ?? "shared"}`,
      });
      return doneOf("install", res);
    }
    case "release_node_modules": {
      type Item = {
        dir: string;
        target: string;
        parent: string;
        pDev: number | undefined;
        pIno: number | undefined;
        tDev: number | undefined;
        tIno: number | undefined;
      };
      const targets: Item[] = [];
      for (const dir of params.dirs) {
        assertSafeRelativePath(dir);
        const trimmed = dir.replace(/\/+$/, "");
        if (trimmed.split("/").at(-1) !== "node_modules")
          throw execError("invalid_path", `Only node_modules directories may be released: ${dir}`);
        const target = resolve(wt.path, trimmed);
        if (!within(target, wt.path) || target === wt.path)
          throw execError("invalid_path", `Directory escapes worktree: ${dir}`);
        const [link, parent] = [await lstatOrUndef(target), dirname(target)];
        if (link?.isSymbolicLink())
          throw execError("invalid_path", `Refusing to remove symlinked node_modules: ${dir}`);
        const pLink = await lstatOrUndef(parent);
        if (pLink?.isSymbolicLink())
          throw execError("invalid_path", `Directory parent is a symlink: ${dir}`);
        if (!within(await resolveWithExistingAncestor(parent), wt.path))
          throw execError("invalid_path", `Directory parent escapes worktree via symlink: ${dir}`);
        targets.push({
          dir,
          target,
          parent,
          pDev: pLink?.dev,
          pIno: pLink?.ino,
          tDev: link?.dev,
          tIno: link?.ino,
        });
      }
      try {
        for (const it of targets) {
          const curT = await lstatOrUndef(it.target);
          if (!curT) continue;
          if (
            curT.isSymbolicLink() ||
            (it.tDev !== undefined && (curT.dev !== it.tDev || curT.ino !== it.tIno))
          )
            throw execError("invalid_path", `Target changed before removal: ${it.dir}`);
          const curP = await lstatOrUndef(it.parent);
          if (
            !curP ||
            curP.isSymbolicLink() ||
            (it.pDev !== undefined && (curP.dev !== it.pDev || curP.ino !== it.pIno))
          )
            throw execError("invalid_path", `Parent changed before removal: ${it.dir}`);
          const curPReal = await realOrUndef(it.parent);
          if (!curPReal || !within(curPReal, wt.path))
            throw execError("invalid_path", `Parent escapes worktree before removal: ${it.dir}`);
          await fsp.rm(it.target, { recursive: true, force: true });
        }
        return { op: "release_node_modules", ok: true };
      } catch (e) {
        if (e instanceof RpcError) throw e;
        return {
          op: "release_node_modules",
          ok: false,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    }
    case "checkpoint": {
      const dirty = await git(wt.path, ["status", "--porcelain"]);
      if (dirty.code !== 0 || !dirty.out.trim() || (await git(wt.path, ["add", "-A"])).code !== 0)
        return { op: "checkpoint", committed: false };
      return {
        op: "checkpoint",
        committed: (await git(wt.path, ["commit", "-m", params.message])).code === 0,
      };
    }
    case "merge_state": {
      const [head, unmerged] = [
        await git(wt.path, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]),
        await git(wt.path, ["diff", "--no-ext-diff", "--name-only", "--diff-filter=U"]),
      ];
      return {
        op: "merge_state",
        inProgress: head.code === 0,
        unmergedFiles: completeLines(unmerged.out, unmerged.truncated),
      };
    }
    case "merge_base":
      return doneOf("merge_base", await git(wt.path, ["merge", "--no-edit", params.base]));
    case "abort_merge":
      return doneOf("abort_merge", await git(wt.path, ["merge", "--abort"]));
    case "reset_hard":
      return doneOf("reset_hard", await git(wt.path, ["reset", "--hard", params.sha]));
    case "is_ancestor":
      return {
        op: "is_ancestor",
        isAncestor:
          (await git(wt.path, ["merge-base", "--is-ancestor", params.ref, "HEAD"])).code === 0,
      };
    case "their_commits": {
      for (const f of params.files) assertSafeRelativePath(f);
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
      if (!params.files.length) return { op: "conflict_markers", kind: "clean" };
      for (const f of params.files) await assertConfinedFile(wt.path, f);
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
      if (r.code === 0)
        return { op: "conflict_markers", kind: "found", files: completeLines(r.out, r.truncated) };
      return r.code === 1
        ? { op: "conflict_markers", kind: "clean" }
        : { op: "conflict_markers", kind: "error", output: redactText(`${r.out}${r.err}`) };
    }
    case "stage": {
      for (const f of params.files) await assertConfinedFile(wt.path, f);
      return doneOf(
        "stage",
        await git(wt.path, ["--literal-pathspecs", "add", "-A", "--", ...params.files]),
      );
    }
    case "commit_merge":
      return doneOf("commit_merge", await git(wt.path, ["commit", "--no-edit"]));
    case "conflict_probe": {
      const m = await git(wt.path, [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "HEAD",
        params.base,
      ]);
      return m.code !== 1
        ? { op: "conflict_probe", files: [] }
        : {
            op: "conflict_probe",
            files: completeLines(m.out.split("\n").slice(1).join("\n"), m.truncated),
          };
    }
    case "export_bundle": {
      const headSha = (
        await mustGit(
          wt.path,
          ["rev-parse", "--verify", "HEAD"],
          "invalid_bundle",
          "Cannot resolve HEAD",
        )
      ).out.trim();
      if (
        (await git(wt.path, ["rev-parse", "--verify", "--quiet", `${params.baseRef}^{commit}`]))
          .code !== 0
      )
        throw execError("invalid_bundle", `Base ref does not exist: ${params.baseRef}`);
      const [changedRes, subjectsRes, countRes] = await Promise.all([
        git(wt.path, ["diff", "--no-ext-diff", "--name-only", `${params.baseRef}...HEAD`]),
        git(wt.path, ["log", "--reverse", "--no-merges", "--format=%s", `${params.baseRef}..HEAD`]),
        git(wt.path, ["rev-list", "--count", `${params.baseRef}..HEAD`]),
      ]);
      const [changedFiles, commitSubjects] = [
        completeLines(changedRes.out, changedRes.truncated),
        subjectsRes.out,
      ];
      if (countRes.code === 0 && Number(countRes.out.trim()) === 0)
        return { op: "export_bundle", headSha, bundleBase64: "", changedFiles, commitSubjects };
      return withTempBundle(dataDir, "export", async (tmpFile) => {
        await mustGit(
          wt.path,
          ["bundle", "create", tmpFile, `${params.baseRef}..HEAD`],
          "invalid_bundle",
          "Failed to create bundle",
        );
        const { size } = await fsp.stat(tmpFile);
        if (size > maxBundleBytes)
          throw execError(
            "bundle_too_large",
            `Bundle size ${size} bytes exceeds limit of ${maxBundleBytes} bytes`,
          );
        return {
          op: "export_bundle",
          headSha,
          bundleBase64: (await fsp.readFile(tmpFile)).toString("base64"),
          changedFiles,
          commitSubjects,
        };
      });
    }
  }
};

export const runWorktreeContext = async (
  dataDir: string,
  params: P.WorktreeContextParams,
): Promise<P.WorktreeContextResult> => {
  switch (params.op) {
    case "stage": {
      const [scope, entries] = [
        assertSafeKey(params.scope, "invalid_scope"),
        Object.entries(params.files),
      ];
      let totalBytes = 0;
      const [fileKeys, dirPrefixes] = [new Set<string>(), new Set<string>()];
      for (const [key, content] of entries) {
        const parts = key.split("/");
        if (
          key.startsWith("/") ||
          key.endsWith("/") ||
          key.includes("\\") ||
          hasControlChar(key) ||
          parts.some((p) => !p || p === "." || p === "..")
        )
          throw execError("invalid_path", `Invalid context file path: ${key}`);
        fileKeys.add(key);
        for (let i = 1; i < parts.length; i++) dirPrefixes.add(parts.slice(0, i).join("/"));
        totalBytes += Buffer.byteLength(content, "utf8");
        if (totalBytes > P.WORKTREE_CONTEXT_MAX_BYTES)
          throw execError("too_large", "Staged context files exceed size limit");
      }
      for (const key of fileKeys)
        if (dirPrefixes.has(key))
          throw execError("invalid_path", `Conflicting file and directory context key: ${key}`);
      const dir = executorContextDir(dataDir, scope);
      await fsp.rm(dir, { recursive: true, force: true });
      await ensureDir0700(dir);
      const realDir = await fsp.realpath(dir);
      for (const [key, content] of entries) {
        const target = resolve(realDir, key);
        if (!within(target, realDir) || target === realDir)
          throw execError("invalid_path", `Context file escapes scope directory: ${key}`);
        await fsp.mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await fsp.writeFile(target, content, { encoding: "utf8", mode: 0o400 });
        await fsp.chmod(target, 0o400);
      }
      return { op: "stage", dir: realDir };
    }
    case "clean": {
      const dir = executorContextDir(dataDir, assertSafeKey(params.scope, "invalid_scope"));
      if (!(await lstatOrUndef(dir))) return { op: "clean", removed: false };
      await fsp.rm(dir, { recursive: true, force: true });
      return { op: "clean", removed: true };
    }
    case "read_text": {
      const wt = await resolveManagedWorktree(dataDir, params.cwd);
      const limit = params.maxBytes ?? P.WORKTREE_READ_TEXT_MAX_BYTES;
      if (limit > P.WORKTREE_READ_TEXT_MAX_BYTES)
        throw execError("too_large", `maxBytes exceeds limit (${P.WORKTREE_READ_TEXT_MAX_BYTES})`);
      const { real } = await assertConfinedFile(wt.path, params.path, { requireExisting: true });
      const preInfo = real ? await lstatOrUndef(real) : undefined;
      if (!real || !preInfo) throw execError("not_found", `File not found: ${params.path}`);
      if (!preInfo.isFile()) throw execError("invalid_path", `Not a regular file: ${params.path}`);
      const flags =
        fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
      let handle: Awaited<ReturnType<typeof fsp.open>>;
      try {
        handle = await fsp.open(real, flags);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "ENOENT") throw execError("not_found", `File not found: ${params.path}`);
        throw execError(
          "invalid_path",
          code === "ELOOP"
            ? `Refusing to follow symlink during read: ${params.path}`
            : `Cannot open file: ${params.path}`,
        );
      }
      try {
        const info = await handle.stat();
        if (!info.isFile()) throw execError("invalid_path", `Not a regular file: ${params.path}`);
        if (info.dev !== preInfo.dev || info.ino !== preInfo.ino)
          throw execError("invalid_path", `File changed during read: ${params.path}`);
        const parentReal = await realOrUndef(dirname(real));
        if (!parentReal || !within(parentReal, wt.path))
          throw execError("invalid_path", `File parent escaped worktree: ${params.path}`);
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
      const [wt, exists] = [
        await resolveManagedWorktree(dataDir, params.cwd),
        {} as Record<string, boolean>,
      ];
      for (const relPath of params.paths) {
        assertSafeCheckPath(relPath);
        const candidate = resolve(wt.path, relPath);
        if (!within(candidate, wt.path))
          throw execError("invalid_path", `Path escapes worktree: ${relPath}`);
        if (candidate === wt.path) {
          exists[relPath] = true;
          continue;
        }
        const real = await realOrUndef(candidate);
        exists[relPath] =
          real !== undefined &&
          within(real, wt.path) &&
          Boolean(await fsp.stat(real).catch(() => undefined));
      }
      return { op: "check_paths", exists };
    }
  }
};
