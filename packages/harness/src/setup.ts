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
  viaEnv?: string;
  account?: AgentAccountInfo;
  planUsage?: PlanUsage;
};

export type AgentEnvironmentDetails = {
  dataDir: string;
  customDataDir: boolean;
  allowEnv: string[];
  envNames: string[];
};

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
  completed: Promise<AgentAuthFlowOutcome>;
  submit?: (code: string) => Promise<AgentAuthFlowOutcome>;
  cancel: () => Promise<void> | void;
};

export type AgentAuthDriver = {
  start: (mode: AgentAuthMode, signal?: AbortSignal) => Promise<AgentAuthFlowHandle>;
  logout?: () => Promise<void>;
  invalidateCache?: () => void;
};

export type AgentSetupProvider = {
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
  runtimeSchema?: Record<string, RuntimeProperty>;
  runtimeSnapshot: (settings?: AgentRuntimeSettingsReader) => AgentRuntimeSnapshot;
  authDriver?: AgentAuthDriver;
};

const KILL_GRACE_MS = 500;
const OUTPUT_DRAIN_MS = 250;
const MAX_OUTPUT_CHARS = 1_000_000;

const signalGroup = (
  proc: { pid: number; kill: (signal?: number | NodeJS.Signals) => void },
  signal: NodeJS.Signals,
): void => {
  try {
    process.kill(-proc.pid, signal);
    return;
  } catch {}
  try {
    proc.kill(signal);
  } catch {}
};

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

export const terminateProcess = async (
  proc: ReturnType<typeof Bun.spawn>,
  graceMs = KILL_GRACE_MS,
): Promise<void> => {
  signalGroup(proc, "SIGTERM");
  if (await settlesWithin(proc.exited, graceMs)) {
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
    } catch {}
  })();
  return {
    done,
    text: () => text,
    cancel: () => reader.cancel().catch(() => {}),
  };
};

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

export const extractVersion = (raw: string): string | undefined => {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const semver = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(trimmed);
  if (semver?.[1]) return semver[1];
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim();
  return firstLine || undefined;
};

const VERSION_TIMEOUT_MS = 3000;
export const VERSION_FAILURE_TTL_MS = 5000;

const versionCache = new Map<string, { version: string | undefined; at: number }>();
const versionInFlight = new Map<string, Promise<string | undefined>>();

const versionKey = (executable: string): string | undefined => {
  try {
    const st = statSync(executable);
    return `${executable}:${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }
};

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

export const isolatedEnv =
  (inherited: Record<string, string | undefined>, env: () => Record<string, string>) =>
  (): Record<string, string> => ({
    PATH: inherited.PATH ?? "/usr/bin:/bin",
    ...env(),
  });

export const ensurePrivateDir = (dir: string | undefined): void => {
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {}
};

export type LocateBinary = () => { source: AgentBinarySource; path?: string };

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

export const AUTH_CACHE_TTL_MS = 10_000;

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

export const loginCommandFor = (agent: string, dataDir: string): string =>
  resolve(dataDir) === resolve(join(homedir(), ".cycle"))
    ? `cycle login ${agent}`
    : `cycle --data-dir ${shellArg(dataDir)} login ${agent}`;

export const dataDirDiagnostics = (
  resolved: string | undefined,
  fallback: string,
): Pick<AgentEnvironmentDetails, "dataDir" | "customDataDir"> => {
  const dataDir = resolved ?? fallback;
  return { dataDir, customDataDir: resolve(dataDir) !== resolve(fallback) };
};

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

const hasControlChar = (text: string): boolean => {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

export const extractAuthUrl = (text: string, pattern: RegExp): string | undefined => {
  const clean = text.replace(ANSI_ESCAPE_RE, "");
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
      } catch {}
      try {
        await outReader.cancel();
      } catch {}
      try {
        await errReader.cancel();
      } catch {}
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
    } catch {}
  };

  const outDone = pump(outReader);
  const errDone = pump(errReader);

  void proc.exited.then(async (exitCode) => {
    await Promise.allSettled([outDone, errDone]);
    if (!urlSettled) {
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

export class RpcChildError extends Error {
  readonly kind: "timeout" | "exited";
  constructor(kind: "timeout" | "exited", message: string) {
    super(message);
    this.name = "RpcChildError";
    this.kind = kind;
  }
}

export type RpcChild = {
  request: (method: string, params: unknown, timeoutMs: number) => Promise<RpcMessage>;
  notify: (method: string, params: unknown) => void;
  ended: Promise<void>;
  close: () => Promise<void>;
  isClosing: () => boolean;
};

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
            continue;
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
      } catch {}
    },
    ended: endedPromise,
    close: () => {
      closing ??= (async () => {
        try {
          stdin.end();
        } catch {}
        await reader.cancel().catch(() => {});
        await terminateProcess(proc);
      })();
      return closing;
    },
    isClosing: () => closing !== undefined,
  };
};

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

export const deadlineIn = (timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  return () => Math.max(1, deadline - Date.now());
};

export const SETUP_CLIENT_INFO = { name: "cycle", version: "0.2" };
