import { accessSync, constants, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
  AgentAccountInfo,
  AgentAuthFailureReason,
  AgentAuthMethod,
  AgentAuthMode,
  AgentAuthState,
  AgentAuthUnknownReason,
  AgentBinarySource,
  AgentBinaryStatus,
  AgentRuntimeSnapshot,
  AgentSignInMode,
  PlanUsage,
  RuntimeProperty,
} from "@cycle/protocol";
import type { AgentRuntimeSettingsReader } from "./harness.ts";
import { isVersionSupported } from "./version.ts";

export type CommandResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

export type AgentSetupRunCommand = (
  command: string[],
  options: { env: Record<string, string>; timeoutMs: number },
) => Promise<CommandResult>;

export type AgentAuthProbeResult = {
  state: AgentAuthState;
  unknownReason?: AgentAuthUnknownReason;
  method: AgentAuthMethod;
  /** Env variable name from config.json `env` or `allowEnv` overriding subscription auth, never its value. */
  viaEnv?: string;
  account?: AgentAccountInfo;
  /** Fresh plan usage fetched during this probe (e.g. Codex `account/rateLimits/read`). */
  planUsage?: PlanUsage;
};

export type AgentEnvironmentDetails = {
  dataDir: string;
  customDataDir: boolean;
  allowEnv: string[];
  envNames: string[];
};

/** Structured error thrown by an agent auth driver; maps cleanly to `-32021` + fixed `data.reason`. */
export class AgentAuthDriverError extends Error {
  readonly reason: AgentAuthFailureReason;
  constructor(reason: AgentAuthFailureReason, message?: string) {
    super(message ?? `Agent auth failed: ${reason}`);
    this.name = "AgentAuthDriverError";
    this.reason = reason;
  }
}

export type AgentAuthFlowOutcome = { ok: true } | { ok: false; reason: AgentAuthFailureReason };

export type AgentAuthFlowHandle = {
  authorizationUrl?: string | undefined;
  verificationUrl?: string | undefined;
  userCode?: string | undefined;
  /** Resolves when the underlying login process/RPC completes or fails. */
  completed: Promise<AgentAuthFlowOutcome>;
  /** Submit a short-lived one-time code for `"code"` mode (memory-only, never persisted/logged). */
  submit?: (code: string) => Promise<AgentAuthFlowOutcome>;
  /** Terminate subprocess / cancel remote login cleanly. Must be idempotent and never throw. */
  cancel: () => Promise<void> | void;
};

export type AgentAuthDriver = {
  /** `signal` aborts a start still waiting for its URL: the child is killed at once, and the start rejects. */
  start: (mode: AgentAuthMode, signal?: AbortSignal) => Promise<AgentAuthFlowHandle>;
  logout?: () => Promise<void>;
  /** Clear any short-TTL in-memory auth probe cache (e.g. agy 45s cache). */
  invalidateCache?: () => void;
};

export type AgentSetupProvider = {
  /** `forceRefresh` re-runs the `--version` probe instead of using its cache. */
  probeBinary: (options?: {
    forceRefresh?: boolean;
  }) => Promise<AgentBinaryStatus> | AgentBinaryStatus;
  readAuth: (options?: {
    refreshUsage?: boolean;
    forceRefresh?: boolean;
  }) => Promise<AgentAuthProbeResult>;
  signInModes: () => readonly AgentSignInMode[];
  canSignOut: () => boolean;
  canRefreshUsage: boolean;
  loginCommand: string;
  diagnostics: () => AgentEnvironmentDetails;
  /** Closed v1 runtime property schema enforced by the daemon on `_cycle/agent_setup/set_runtime`. */
  runtimeSchema?: Record<string, RuntimeProperty>;
  runtimeSnapshot: (settings?: AgentRuntimeSettingsReader) => AgentRuntimeSnapshot;
  /** Optional interactive login/logout driver (Phase 3). */
  authDriver?: AgentAuthDriver;
};

/** How long a stopped subprocess gets between `SIGTERM` and `SIGKILL`. */
const KILL_GRACE_MS = 500;
/** How long output is still read after the command itself has exited (a grandchild may hold the pipes). */
const OUTPUT_DRAIN_MS = 250;
/** Captured output beyond this is dropped: a probe's answer is short. */
const MAX_OUTPUT_CHARS = 1_000_000;

/**
 * Signal a setup subprocess and everything it started. Every setup subprocess is spawned `detached` (its own process
 * group, see `Bun.spawn`), so the group id is its pid; when the group is already gone, the child itself is signalled.
 */
const signalGroup = (
  proc: { pid: number; kill: (signal?: number | NodeJS.Signals) => void },
  signal: NodeJS.Signals,
): void => {
  try {
    process.kill(-proc.pid, signal);
    return;
  } catch {
    // no such group: fall back to the child alone
  }
  try {
    proc.kill(signal);
  } catch {
    // already exited
  }
};

/** Whether `promise` settles within `ms` (its outcome is not looked at). Never leaves a timer behind. */
const settlesWithin = async (promise: Promise<unknown>, ms: number): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Stops a setup subprocess and its process group: `SIGTERM`, then `SIGKILL` after `graceMs`, and waits for the child's
 * exit (bounded: a child that ignores even `SIGKILL` does not hang the caller).
 */
export const terminateProcess = async (
  proc: ReturnType<typeof Bun.spawn>,
  graceMs = KILL_GRACE_MS,
): Promise<void> => {
  signalGroup(proc, "SIGTERM");
  if (await settlesWithin(proc.exited, graceMs)) {
    // The child is gone; anything it left in its group is not kept either.
    signalGroup(proc, "SIGKILL");
    return;
  }
  signalGroup(proc, "SIGKILL");
  await settlesWithin(proc.exited, graceMs);
};

export const isExecutable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Reads a stream to text in the background; `cancel()` stops it, keeping what was read. */
const collectText = (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (text.length < MAX_OUTPUT_CHARS) text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
    } catch {
      // cancelled
    }
  })();
  return {
    done,
    text: () => text,
    cancel: () => reader.cancel().catch(() => {}),
  };
};

/**
 * Run a subprocess with an explicit isolated environment (never inherits `process.env`) and a hard timeout that bounds
 * the whole call: the command's exit, and its output. A grandchild that keeps the pipes open (agy starts a language
 * server) is given a short drain, then its process group is killed and the readers are cancelled.
 */
export const runIsolatedCommand: AgentSetupRunCommand = async (command, { env, timeoutMs }) => {
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(command, {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (error) {
    return {
      exitCode: null,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      timedOut: false,
    };
  }
  const stdout = collectText(proc.stdout);
  const stderr = collectText(proc.stderr);
  let timedOut = false;
  if (!(await settlesWithin(proc.exited, timeoutMs))) {
    timedOut = true;
    await terminateProcess(proc);
  }
  const output = Promise.all([stdout.done, stderr.done]);
  if (!(await settlesWithin(output, OUTPUT_DRAIN_MS))) {
    signalGroup(proc, "SIGKILL");
    await Promise.all([stdout.cancel(), stderr.cancel()]);
    await settlesWithin(output, OUTPUT_DRAIN_MS);
  }
  return { exitCode: proc.exitCode, stdout: stdout.text(), stderr: stderr.text(), timedOut };
};

/**
 * The one rule every agent's `--version` output is read with (Claude, Codex, agy, the setup page and agy's
 * `available()` alike): the first `x.y.z[-pre]` anywhere, else the first non-empty line.
 */
export const extractVersion = (raw: string): string | undefined => {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const semver = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(trimmed);
  if (semver?.[1]) return semver[1];
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim();
  return firstLine || undefined;
};

const VERSION_TIMEOUT_MS = 3000;
/** A failed `--version` (timeout, crash, unreadable output) is remembered this long, a good one until the file changes. */
export const VERSION_FAILURE_TTL_MS = 5000;

const versionCache = new Map<string, { version: string | undefined; at: number }>();
const versionInFlight = new Map<string, Promise<string | undefined>>();

/** The cache key: the file and what it is now, so an upgrade in place is probed again. */
const versionKey = (executable: string): string | undefined => {
  try {
    const st = statSync(executable);
    return `${executable}:${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }
};

/**
 * What is known of `executable --version` without running anything: `{ version }` (version `undefined` for a recent
 * failure), or `undefined` when nothing is known.
 */
export const cachedBinaryVersion = (
  executable: string,
  now: number = Date.now(),
): { version: string | undefined } | undefined => {
  const key = versionKey(executable);
  if (key === undefined) return undefined;
  const hit = versionCache.get(key);
  if (hit === undefined) return undefined;
  if (hit.version === undefined && now - hit.at >= VERSION_FAILURE_TTL_MS) return undefined;
  return { version: hit.version };
};

/**
 * `executable --version`, shared by every caller: one subprocess at a time per binary (concurrent callers share it),
 * a good answer cached until the file changes, a failure for `VERSION_FAILURE_TTL_MS`; `forceRefresh` skips the cache.
 */
export const probeBinaryVersion = (
  executable: string,
  env: Record<string, string>,
  options: { run?: AgentSetupRunCommand; forceRefresh?: boolean; now?: () => number } = {},
): Promise<string | undefined> => {
  const key = versionKey(executable);
  if (key === undefined) return Promise.resolve(undefined);
  const now = options.now ?? Date.now;
  if (options.forceRefresh !== true) {
    const hit = cachedBinaryVersion(executable, now());
    if (hit !== undefined) return Promise.resolve(hit.version);
  }
  const pending = versionInFlight.get(key);
  if (pending !== undefined) return pending;
  const run = options.run ?? runIsolatedCommand;
  const probe = (async () => {
    let version: string | undefined;
    try {
      const result = await run([executable, "--version"], { env, timeoutMs: VERSION_TIMEOUT_MS });
      version =
        !result.timedOut && result.exitCode === 0
          ? (extractVersion(result.stdout) ?? extractVersion(result.stderr))
          : undefined;
    } catch {
      version = undefined;
    }
    versionCache.set(key, { version, at: now() });
    versionInFlight.delete(key);
    return version;
  })();
  versionInFlight.set(key, probe);
  return probe;
};

/** The environment every setup subprocess gets: `PATH`, and the agent's own isolated environment. */
export const isolatedEnv =
  (inherited: Record<string, string | undefined>, env: () => Record<string, string>) =>
  (): Record<string, string> => ({
    PATH: inherited.PATH ?? "/usr/bin:/bin",
    ...env(),
  });

/** Create an agent's private directory if it is missing; the agent reports it if it cannot be. */
export const ensurePrivateDir = (dir: string | undefined): void => {
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // let the agent report an unwritable directory
  }
};

export type LocateBinary = () => { source: AgentBinarySource; path?: string };

/** `probeBinary` for a provider: where the binary is, its version, and (with `minVersion`) whether it is new enough. */
export const binaryProber =
  (
    locate: LocateBinary,
    env: () => Record<string, string>,
    run: AgentSetupRunCommand,
    minVersion?: string,
  ) =>
  async (options?: { forceRefresh?: boolean }): Promise<AgentBinaryStatus> => {
    const min = minVersion !== undefined ? { minVersion } : {};
    const found = locate();
    if (found.source === "missing" || !found.path || !isExecutable(found.path)) {
      return { source: "missing", ...min, problem: "missing" };
    }
    const version = await probeBinaryVersion(found.path, env(), {
      run,
      forceRefresh: options?.forceRefresh === true,
    });
    const at = { source: found.source, path: found.path };
    if (minVersion === undefined) return { ...at, ...(version !== undefined ? { version } : {}) };
    if (version === undefined) return { ...at, ...min, problem: "probe_failed" };
    if (!isVersionSupported(version, minVersion)) {
      return { ...at, version, ...min, problem: "version_too_old" };
    }
    return { ...at, version, ...min };
  };

/** How long a definitive Claude / Codex account answer is reused (agy's own default is longer, its probe is slower). */
export const AUTH_CACHE_TTL_MS = 10_000;

/**
 * One agent's account reads: a definitive answer (`signed_in` / `signed_out`) is reused for `ttlMs`, and reads that
 * overlap share one probe (every `_cycle/agent_setup_changed` makes every client read at once). `forceRefresh` skips the
 * cached answer; `refreshUsage` needs a probe that fetched usage. `invalidate()` (sign-in, sign-out) drops both the
 * cached answer and any probe already running, whose answer may predate the change.
 */
export const authCache = (ttlMs: number, now: () => number) => {
  let cached: { at: number; result: AgentAuthProbeResult } | undefined;
  let inFlight: { gen: number; usage: boolean; promise: Promise<AgentAuthProbeResult> } | undefined;
  let gen = 0;
  return {
    read: (
      options: { refreshUsage?: boolean; forceRefresh?: boolean } | undefined,
      probe: () => Promise<AgentAuthProbeResult>,
    ): Promise<AgentAuthProbeResult> => {
      const usage = options?.refreshUsage === true;
      if (
        options?.forceRefresh !== true &&
        !usage &&
        cached !== undefined &&
        now() - cached.at < ttlMs
      ) {
        return Promise.resolve(cached.result);
      }
      if (inFlight !== undefined && inFlight.gen === gen && (inFlight.usage || !usage)) {
        return inFlight.promise;
      }
      const startedGen = gen;
      const entry = {
        gen: startedGen,
        usage,
        promise: probe().then(
          (result) => {
            if (gen === startedGen) {
              if (result.state === "signed_in" || result.state === "signed_out") {
                // Usage is reported once, when it is fetched: a cached answer does not repeat it.
                const { planUsage: _planUsage, ...rest } = result;
                cached = { at: now(), result: rest };
              } else {
                cached = undefined;
              }
            }
            if (inFlight === entry) inFlight = undefined;
            return result;
          },
          (error: unknown) => {
            if (inFlight === entry) inFlight = undefined;
            throw error;
          },
        ),
      };
      inFlight = entry;
      return entry.promise;
    },
    invalidate: () => {
      gen += 1;
      cached = undefined;
      inFlight = undefined;
    },
  };
};

const shellArg = (word: string): string =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/**
 * The copyable sign-in fallback: `cycle login <agent>`, with `--data-dir` (a Cycle option, so before the command) when
 * the daemon keeps its data anywhere but the default `~/.cycle`, so the command signs in to the same place.
 */
export const loginCommandFor = (agent: string, dataDir: string): string =>
  resolve(dataDir) === resolve(join(homedir(), ".cycle"))
    ? `cycle login ${agent}`
    : `cycle --data-dir ${shellArg(dataDir)} login ${agent}`;

/** Where an agent's state lives as its environment says (config.json `env` may override the default). */
export const dataDirDiagnostics = (
  resolved: string | undefined,
  fallback: string,
): Pick<AgentEnvironmentDetails, "dataDir" | "customDataDir"> => {
  const dataDir = resolved ?? fallback;
  return { dataDir, customDataDir: resolve(dataDir) !== resolve(fallback) };
};

/**
 * Detect whether `config.json` `env` or `allowEnv` (present in `inherited`) sets one of an agent's auth override
 * env variables. Returns ONLY the variable name, never its value.
 */
export const detectViaEnv = (
  candidates: readonly string[],
  configEnv: Record<string, string>,
  allowEnv: readonly string[],
  inherited: Record<string, string | undefined>,
): string | undefined => {
  for (const name of candidates) {
    const explicit = configEnv[name];
    if (typeof explicit === "string" && explicit.length > 0) return name;
  }
  const allowed = new Set(allowEnv);
  for (const name of candidates) {
    if (!allowed.has(name)) continue;
    const value = inherited[name];
    if (typeof value === "string" && value.length > 0) return name;
  }
  return undefined;
};

export const parseTimestampMs = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
};

export const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

export const NETWORK_ERROR_RE =
  /econnrefused|enotfound|etimedout|eai_again|network|fetch failed|dns|tls|certificate|502|503|504|offline|socket hang up/i;

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

const INVALID_CODE_RE =
  /invalid[_ -]?code|invalid[_ -]?grant|incorrect code|expired code|code.*(?:invalid|expired|rejected)/i;

/** A one-time code is one line of printable text: anything else could answer more than the code prompt. */
const hasControlChar = (text: string): boolean => {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

/** Strips ANSI sequences and extracts the first complete authorization URL matching `pattern`. */
export const extractAuthUrl = (text: string, pattern: RegExp): string | undefined => {
  const clean = text.replace(ANSI_ESCAPE_RE, "");
  // Only match URLs followed by whitespace or newline so we don't capture a half-streamed chunk.
  const match = clean.match(new RegExp(`(${pattern.source})(?=[\\s\\r\\n])`));
  if (!match?.[1]) return undefined;
  return match[1].replace(/[.,;)]+$/, "");
};

export type CliCodeAuthOptions = {
  command: string[];
  env: Record<string, string>;
  urlPattern: RegExp;
  startTimeoutMs?: number;
  submitTimeoutMs?: number;
  signal?: AbortSignal | undefined;
};

export type StartCliCodeAuth = (options: CliCodeAuthOptions) => Promise<AgentAuthFlowHandle>;

const noopBrowser = (): string => (existsSync("/usr/bin/true") ? "/usr/bin/true" : "/bin/true");

/**
 * Drives a non-TTY hosted-callback CLI login (`claude auth login --claudeai` or `agy acp --login`):
 * - Sets `BROWSER=/usr/bin/true` so the CLI never silently launches a browser on the daemon host.
 * - Extracts the authorization URL from stdout/stderr (stripping ANSI).
 * - Writes the user's one-time code to stdin in memory on `submit(code)` (never persisted or logged).
 * - Cleans up via `SIGTERM` + 500ms grace `SIGKILL` on `cancel()`.
 */
export const startCliCodeAuth: StartCliCodeAuth = async ({
  command,
  env,
  urlPattern,
  startTimeoutMs = 15_000,
  submitTimeoutMs = 30_000,
  signal,
}) => {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(command, {
      env: { ...env, BROWSER: noopBrowser() },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch {
    throw new AgentAuthDriverError("process_failed", "Failed to start CLI login process");
  }

  const stdin = proc.stdin as Bun.FileSink;
  const stdout = proc.stdout as ReadableStream<Uint8Array>;
  const stderr = proc.stderr as ReadableStream<Uint8Array>;
  const outReader = stdout.getReader();
  const errReader = stderr.getReader();

  let combined = "";
  // Only what the CLI says after the code is written can say the code was wrong (not, say, a URL's `code=` before it).
  let afterSubmit: string | undefined;
  let cancelled = false;
  let settled = false;
  let resolveCompleted!: (outcome: AgentAuthFlowOutcome) => void;
  const completed = new Promise<AgentAuthFlowOutcome>((resolve) => {
    resolveCompleted = (outcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
  });

  let resolveUrl!: (url: string) => void;
  let rejectUrl!: (error: AgentAuthDriverError) => void;
  let urlSettled = false;
  const urlPromise = new Promise<string>((resolve, reject) => {
    resolveUrl = (url) => {
      if (urlSettled) return;
      urlSettled = true;
      resolve(url);
    };
    rejectUrl = (error) => {
      if (urlSettled) return;
      urlSettled = true;
      reject(error);
    };
  });

  let killPromise: Promise<void> | undefined;
  const killProc = (): Promise<void> => {
    killPromise ??= (async () => {
      try {
        stdin.end();
      } catch {
        // ignore
      }
      try {
        await outReader.cancel();
      } catch {
        // ignore
      }
      try {
        await errReader.cancel();
      } catch {
        // ignore
      }
      await terminateProcess(proc);
    })();
    return killPromise;
  };

  const onChunk = (text: string) => {
    combined += text;
    if (combined.length > 64_000) combined = combined.slice(-32_000);
    if (afterSubmit !== undefined) {
      afterSubmit += text;
      if (afterSubmit.length > 64_000) afterSubmit = afterSubmit.slice(-32_000);
    }
    if (!urlSettled) {
      const found = extractAuthUrl(combined, urlPattern);
      if (found !== undefined) resolveUrl(found);
    }
  };

  const pump = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    const decoder = new TextDecoder();
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        onChunk(decoder.decode(chunk.value, { stream: true }));
      }
      const tail = decoder.decode();
      if (tail) onChunk(tail);
    } catch {
      // cancelled
    }
  };

  const outDone = pump(outReader);
  const errDone = pump(errReader);

  void proc.exited.then(async (exitCode) => {
    await Promise.allSettled([outDone, errDone]);
    if (!urlSettled) {
      // Final check with trailing newline in case URL was at EOF without trailing space.
      const atEof = extractAuthUrl(`${combined}\n`, urlPattern);
      if (atEof !== undefined) {
        resolveUrl(atEof);
      } else {
        rejectUrl(
          new AgentAuthDriverError(
            "parse_failed",
            "CLI exited before printing a valid authorization URL",
          ),
        );
      }
    }
    if (!settled) {
      if (cancelled) {
        resolveCompleted({ ok: false, reason: "cancelled" });
      } else if (exitCode === 0) {
        resolveCompleted({ ok: true });
      } else {
        const reason =
          afterSubmit !== undefined && INVALID_CODE_RE.test(afterSubmit)
            ? "invalid_code"
            : "process_failed";
        resolveCompleted({ ok: false, reason });
      }
    }
  });

  const startTimer = setTimeout(() => {
    rejectUrl(new AgentAuthDriverError("timeout", "Timed out waiting for authorization URL"));
  }, startTimeoutMs);
  const onAbort = () => {
    cancelled = true;
    rejectUrl(new AgentAuthDriverError("cancelled", "Sign-in was cancelled before it started"));
  };
  if (signal?.aborted === true) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  let authorizationUrl: string;
  try {
    authorizationUrl = await urlPromise;
  } catch (error) {
    clearTimeout(startTimer);
    await killProc();
    throw error;
  } finally {
    clearTimeout(startTimer);
    signal?.removeEventListener("abort", onAbort);
  }

  return {
    authorizationUrl,
    completed,
    submit: async (code: string): Promise<AgentAuthFlowOutcome> => {
      if (settled) return { ok: false, reason: "process_failed" };
      const oneLine = code.trim();
      if (oneLine === "" || hasControlChar(oneLine)) {
        return { ok: false, reason: "invalid_code" };
      }
      try {
        afterSubmit = "";
        stdin.write(`${oneLine}\n`);
        stdin.flush();
      } catch {
        return { ok: false, reason: "process_failed" };
      }

      let submitTimer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<AgentAuthFlowOutcome>((resolve) => {
        submitTimer = setTimeout(() => {
          resolve({ ok: false, reason: "timeout" });
        }, submitTimeoutMs);
      });
      const outcome = await Promise.race([completed, timeoutPromise]);
      clearTimeout(submitTimer);
      if (!settled && !outcome.ok && outcome.reason === "timeout") {
        await killProc();
        resolveCompleted(outcome);
      }
      return outcome;
    },
    cancel: async () => {
      cancelled = true;
      await killProc();
      resolveCompleted({ ok: false, reason: "cancelled" });
    },
  };
};

export type RpcMessage = Record<string, unknown>;

/** Why a request to a short-lived JSON-RPC child got no answer. */
export class RpcChildError extends Error {
  readonly kind: "timeout" | "exited";
  constructor(kind: "timeout" | "exited", message: string) {
    super(message);
    this.name = "RpcChildError";
    this.kind = kind;
  }
}

export type RpcChild = {
  /** Resolves with the whole response message (`result` or `error`); rejects with `RpcChildError`. */
  request: (method: string, params: unknown, timeoutMs: number) => Promise<RpcMessage>;
  notify: (method: string, params: unknown) => void;
  /** Resolves when the child's stdout ends (it exited, or `close()` was called). */
  ended: Promise<void>;
  /** End stdin, stop reading, and stop the child's process group. Idempotent. */
  close: () => Promise<void>;
  isClosing: () => boolean;
};

/**
 * A short-lived NDJSON JSON-RPC child (`codex app-server`, `agy acp`) on stdio, in its own process group: requests with
 * their own deadline, notifications to `onNotification`, other output ignored. Throws if it cannot be spawned.
 */
export const startRpcChild = (
  command: string[],
  env: Record<string, string>,
  onNotification?: (message: RpcMessage) => void,
): RpcChild => {
  const proc = Bun.spawn(command, {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    detached: true,
  });
  const stdin = proc.stdin;
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  const pending = new Map<
    number,
    { resolve: (message: RpcMessage) => void; reject: (error: RpcChildError) => void }
  >();
  let seq = 0;
  let ended = false;

  const send = (payload: RpcMessage) => {
    stdin.write(`${JSON.stringify(payload)}\n`);
    stdin.flush();
  };

  const endedPromise = (async () => {
    let buffer = "";
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          let message: RpcMessage;
          try {
            message = JSON.parse(line) as RpcMessage;
          } catch {
            continue; // non-JSON chatter
          }
          if (typeof message.id === "number" && pending.has(message.id)) {
            const waiter = pending.get(message.id);
            pending.delete(message.id);
            waiter?.resolve(message);
          } else if (message.id === undefined && typeof message.method === "string") {
            onNotification?.(message);
          }
        }
      }
    } catch {
      // cancelled
    } finally {
      ended = true;
      for (const waiter of pending.values()) {
        waiter.reject(new RpcChildError("exited", "The process ended before answering"));
      }
      pending.clear();
    }
  })();

  let closing: Promise<void> | undefined;
  return {
    request: (method, params, timeoutMs) =>
      new Promise<RpcMessage>((resolve, reject) => {
        if (ended) {
          reject(new RpcChildError("exited", "The process has ended"));
          return;
        }
        seq += 1;
        const id = seq;
        const timer = setTimeout(() => {
          if (pending.delete(id)) reject(new RpcChildError("timeout", `${method} timed out`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (message) => {
            clearTimeout(timer);
            resolve(message);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        try {
          send({ jsonrpc: "2.0", id, method, params });
        } catch {
          clearTimeout(timer);
          pending.delete(id);
          reject(new RpcChildError("exited", "Could not write to the process"));
        }
      }),
    notify: (method, params) => {
      try {
        send({ jsonrpc: "2.0", method, params });
      } catch {
        // the process is gone; the next request says so
      }
    },
    ended: endedPromise,
    close: () => {
      closing ??= (async () => {
        try {
          stdin.end();
        } catch {
          // ignore
        }
        await reader.cancel().catch(() => {});
        await terminateProcess(proc);
      })();
      return closing;
    },
    isClosing: () => closing !== undefined,
  };
};

/** A request whose error answer, timeout or missing answer is the driver error the auth manager reports. */
export const driverCall = async (
  child: RpcChild,
  method: string,
  params: unknown,
  timeoutMs: number,
): Promise<unknown> => {
  let reply: RpcMessage;
  try {
    reply = await child.request(method, params, timeoutMs);
  } catch (error) {
    if (error instanceof RpcChildError && error.kind === "timeout") {
      throw new AgentAuthDriverError("timeout", `${method} timed out`);
    }
    throw new AgentAuthDriverError("process_failed", `${method} got no answer`);
  }
  if (reply.error !== undefined) {
    throw new AgentAuthDriverError("process_failed", `${method} failed`);
  }
  return reply.result;
};

/** Milliseconds left until a deadline `timeoutMs` from now (at least 1). */
export const deadlineIn = (timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  return () => Math.max(1, deadline - Date.now());
};

export const SETUP_CLIENT_INFO = { name: "cycle", version: "0.2" };
