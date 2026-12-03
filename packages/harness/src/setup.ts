import { accessSync, constants, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type * as P from "@cycle/protocol";
import type { AgentRuntimeSettingsReader } from "./index.ts";
import { compact, parseJson, pumpText, tryOk, tryRun } from "./util.ts";
export const parseVersion = (raw: string): [number, number, number] | undefined => {
  const m = /^\s*v?(\d+)\.(\d+)\.(\d+)/.exec(raw);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
};
export const isVersionSupported = (raw: string, min: string): boolean => {
  const [a, b] = [parseVersion(raw), parseVersion(min)];
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] as number) > (b[i] as number);
  return true;
};
type StrMap = Record<string, string>;
type Inherited = Record<string, string | undefined>;
export type CommandResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};
export type AgentSetupRunCommand = (
  cmd: string[],
  opts: { env: StrMap; timeoutMs: number },
) => Promise<CommandResult>;
export type AgentAuthProbeResult = {
  state: P.AgentAuthState;
  unknownReason?: P.AgentAuthUnknownReason;
  method: P.AgentAuthMethod;
  viaEnv?: string;
  account?: P.AgentAccountInfo;
  planUsage?: P.PlanUsage;
};
export type AgentEnvironmentDetails = {
  dataDir: string;
  customDataDir: boolean;
  allowEnv: string[];
  envNames: string[];
};
export class AgentAuthDriverError extends Error {
  constructor(
    readonly reason: P.AgentAuthFailureReason,
    message = `Agent auth failed: ${reason}`,
  ) {
    super(message);
    this.name = "AgentAuthDriverError";
  }
}
const authErr = (r: P.AgentAuthFailureReason, m?: string) => new AgentAuthDriverError(r, m);
export type AgentAuthFlowOutcome = { ok: true } | { ok: false; reason: P.AgentAuthFailureReason };
export type AgentAuthFlowHandle = {
  authorizationUrl?: string | undefined;
  verificationUrl?: string | undefined;
  userCode?: string | undefined;
  completed: Promise<AgentAuthFlowOutcome>;
  submit?: (code: string) => Promise<AgentAuthFlowOutcome>;
  cancel: () => Promise<void> | void;
};
export type AgentAuthDriver = {
  start: (mode: P.AgentAuthMode, signal?: AbortSignal) => Promise<AgentAuthFlowHandle>;
  logout?: () => Promise<void>;
  invalidateCache?: () => void;
};
export type AgentSetupProvider = {
  probeBinary: (opts?: {
    forceRefresh?: boolean;
  }) => Promise<P.AgentBinaryStatus> | P.AgentBinaryStatus;
  readAuth: (opts?: {
    refreshUsage?: boolean;
    forceRefresh?: boolean;
  }) => Promise<AgentAuthProbeResult>;
  signInModes: () => readonly P.AgentSignInMode[];
  canSignOut: () => boolean;
  canRefreshUsage: boolean;
  loginCommand: string;
  diagnostics: () => AgentEnvironmentDetails;
  runtimeSchema?: Record<string, P.RuntimeProperty>;
  runtimeSnapshot: (settings?: AgentRuntimeSettingsReader) => P.AgentRuntimeSnapshot;
  authDriver?: AgentAuthDriver;
};
const signalGroup = (
  p: { pid: number; kill: (s?: number | NodeJS.Signals) => void },
  sig: NodeJS.Signals,
) => {
  if (!tryOk(() => process.kill(-p.pid, sig))) tryOk(() => p.kill(sig));
};
const settlesWithin = (p: Promise<unknown>, ms: number): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.catch(() => {}).then(() => true),
    new Promise<false>((r) => {
      timer = setTimeout(r, ms, false);
    }),
  ]).finally(() => clearTimeout(timer));
};
export const terminateProcess = async (proc: ReturnType<typeof Bun.spawn>, graceMs = 500) => {
  signalGroup(proc, "SIGTERM");
  const exited = await settlesWithin(proc.exited, graceMs);
  signalGroup(proc, "SIGKILL");
  if (!exited) await settlesWithin(proc.exited, graceMs);
};
export const isExecutable = (path: string) => tryOk(() => accessSync(path, constants.X_OK));
const collectText = (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader();
  let text = "";
  const done = pumpText(reader, (t) => {
    if (text.length < 1_000_000) text += t;
  });
  return { done, text: () => text, cancel: () => reader.cancel().catch(() => {}) };
};
export const runIsolatedCommand: AgentSetupRunCommand = async (cmd, { env, timeoutMs }) => {
  let spawnErr = "";
  const proc = tryRun(() =>
    Bun.spawn(cmd, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true }),
  );
  if (!proc) {
    try {
      Bun.spawn(cmd, { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    } catch (e) {
      spawnErr = e instanceof Error ? e.message : String(e);
    }
    return { exitCode: null, stdout: "", stderr: spawnErr, timedOut: false };
  }
  const [stdout, stderr] = [collectText(proc.stdout), collectText(proc.stderr)];
  const timedOut = !(await settlesWithin(proc.exited, timeoutMs));
  if (timedOut) await terminateProcess(proc);
  const output = Promise.all([stdout.done, stderr.done]);
  if (!(await settlesWithin(output, 250))) {
    signalGroup(proc, "SIGKILL");
    await Promise.all([stdout.cancel(), stderr.cancel()]);
    await settlesWithin(output, 250);
  }
  return { exitCode: proc.exitCode, stdout: stdout.text(), stderr: stderr.text(), timedOut };
};
export const extractVersion = (raw: string): string | undefined => {
  const t = raw.trim();
  const semver = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(t)?.[1];
  return !t ? undefined : (semver ?? (t.split(/\r?\n/, 1)[0]?.trim() || undefined));
};
export const VERSION_FAILURE_TTL_MS = 5000;
const versionCache = new Map<string, { version: string | undefined; at: number }>();
const versionInFlight = new Map<string, Promise<string | undefined>>();
const versionKey = (exe: string) =>
  tryRun(() => {
    const s = statSync(exe);
    return `${exe}:${s.mtimeMs}:${s.size}`;
  });
export const cachedBinaryVersion = (exe: string, now = Date.now()) => {
  const hit = versionCache.get(versionKey(exe) ?? "");
  return !hit || (hit.version === undefined && now - hit.at >= VERSION_FAILURE_TTL_MS)
    ? undefined
    : { version: hit.version };
};
export const probeBinaryVersion = (
  exe: string,
  env: StrMap,
  opts: { run?: AgentSetupRunCommand; forceRefresh?: boolean; now?: () => number } = {},
): Promise<string | undefined> => {
  const key = versionKey(exe);
  if (!key) return Promise.resolve(undefined);
  const now = opts.now ?? Date.now;
  if (opts.forceRefresh !== true) {
    const hit = cachedBinaryVersion(exe, now());
    if (hit !== undefined) return Promise.resolve(hit.version);
  }
  const pending = versionInFlight.get(key);
  if (pending) return pending;
  const probe = (opts.run ?? runIsolatedCommand)([exe, "--version"], { env, timeoutMs: 3000 })
    .then((r) =>
      !r.timedOut && r.exitCode === 0
        ? (extractVersion(r.stdout) ?? extractVersion(r.stderr))
        : undefined,
    )
    .catch(() => undefined)
    .then((version) => {
      versionCache.set(key, { version, at: now() });
      versionInFlight.delete(key);
      return version;
    });
  versionInFlight.set(key, probe);
  return probe;
};
export const isolatedEnv = (inh: Inherited, env: () => StrMap) => (): StrMap => ({
  PATH: inh.PATH ?? "/usr/bin:/bin",
  ...env(),
});
export const ensurePrivateDir = (dir: string | undefined) => {
  if (dir) tryRun(() => mkdirSync(dir, { recursive: true, mode: 0o700 }));
};
export type LocateBinary = () => { source: P.AgentBinarySource; path?: string };
export const binaryProber =
  (locate: LocateBinary, env: () => StrMap, run: AgentSetupRunCommand, minVersion?: string) =>
  async (opts?: { forceRefresh?: boolean }): Promise<P.AgentBinaryStatus> => {
    const f = locate();
    if (f.source === "missing" || !f.path || !isExecutable(f.path))
      return compact({ source: "missing" as const, minVersion, problem: "missing" as const });
    const version = await probeBinaryVersion(f.path, env(), {
      run,
      forceRefresh: opts?.forceRefresh === true,
    });
    if (minVersion === undefined) return compact({ source: f.source, path: f.path, version });
    const problem =
      version === undefined
        ? ("probe_failed" as const)
        : isVersionSupported(version, minVersion)
          ? undefined
          : ("version_too_old" as const);
    return compact({ source: f.source, path: f.path, version, minVersion, problem });
  };
export const AUTH_CACHE_TTL_MS = 10_000;
export const authCache = (ttlMs: number, now: () => number) => {
  let cached: { at: number; result: AgentAuthProbeResult } | undefined;
  let inFlight: { gen: number; usage: boolean; promise: Promise<AgentAuthProbeResult> } | undefined;
  let gen = 0;
  return {
    read: (
      opts: { refreshUsage?: boolean; forceRefresh?: boolean } | undefined,
      probe: () => Promise<AgentAuthProbeResult>,
    ) => {
      const usage = opts?.refreshUsage === true;
      if (opts?.forceRefresh !== true && !usage && cached && now() - cached.at < ttlMs)
        return Promise.resolve(cached.result);
      if (inFlight?.gen === gen && (inFlight.usage || !usage)) return inFlight.promise;
      const started = gen;
      const promise = probe()
        .then((res) => {
          if (gen === started) {
            const { planUsage: _, ...rest } = res;
            cached =
              res.state === "signed_in" || res.state === "signed_out"
                ? { at: now(), result: rest }
                : undefined;
          }
          return res;
        })
        .finally(() => {
          if (inFlight?.promise === promise) inFlight = undefined;
        });
      inFlight = { gen: started, usage, promise };
      return promise;
    },
    invalidate: () => {
      gen += 1;
      [cached, inFlight] = [undefined, undefined];
    },
  };
};
export const loginCommandFor = (agent: string, dataDir: string): string => {
  const arg = /^[\w@%+=:,./-]+$/.test(dataDir) ? dataDir : `'${dataDir.replaceAll("'", `'\\''`)}'`;
  return resolve(dataDir) === resolve(join(homedir(), ".cycle"))
    ? `cycle login ${agent}`
    : `cycle --data-dir ${arg} login ${agent}`;
};
export const dataDirDiagnostics = (resolved: string | undefined, fallback: string) => {
  const dataDir = resolved ?? fallback;
  return { dataDir, customDataDir: resolve(dataDir) !== resolve(fallback) };
};
export const detectViaEnv = (
  cands: readonly string[],
  cfgEnv: StrMap,
  allowEnv: readonly string[],
  inh: Inherited,
) => {
  for (const n of cands) if (cfgEnv[n]) return n;
  const allowed = new Set(allowEnv);
  return cands.find((n) => allowed.has(n) && Boolean(inh[n]));
};
export const parseTimestampMs = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v) && v > 0)
    return Math.round(v < 1e12 ? v * 1000 : v);
  const parsed = typeof v === "string" && v.trim() !== "" ? Date.parse(v) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};
export const nonEmptyString = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
export const NETWORK_ERROR_RE =
  /econnrefused|enotfound|etimedout|eai_again|network|fetch failed|dns|tls|certificate|502|503|504|offline|socket hang up/i;
export const unknownAuth = (
  text: string,
  via: { viaEnv?: string },
  timedOut = false,
): AgentAuthProbeResult => ({
  state: "auth_unknown",
  method: "unknown",
  ...via,
  unknownReason: timedOut
    ? "timeout"
    : NETWORK_ERROR_RE.test(text)
      ? "network_error"
      : "probe_failed",
});
export const compactAccount = (raw: {
  email?: unknown;
  organization?: unknown;
  plan?: unknown;
  expiresAt?: number;
}) => {
  const account = compact({
    email: nonEmptyString(raw.email),
    organization: nonEmptyString(raw.organization),
    plan: nonEmptyString(raw.plan),
    expiresAt: raw.expiresAt,
  });
  return Object.keys(account).length > 0 ? { account } : {};
};
export const createSetupProvider = (init: {
  agentId: string;
  binaryLabel?: string;
  config: { allowEnv: readonly string[]; env: StrMap };
  dataDir: string;
  resolvedDataDir: () => string | undefined;
  inherited: Inherited;
  env: () => StrMap;
  locateBinary: LocateBinary;
  minVersion?: string;
  authEnvNames: readonly string[];
  runCommand?: AgentSetupRunCommand | undefined;
  timeoutMs: number;
  cacheTtlMs?: number | undefined;
  now?: (() => number) | undefined;
  signInModes: readonly P.AgentSignInMode[];
  canRefreshUsage?: boolean;
  runtimeSchema?: Record<string, P.RuntimeProperty>;
  effectiveRuntime?: (s?: AgentRuntimeSettingsReader) => {
    values: Record<string, P.AgentRuntimeValue>;
    overrides: string[];
    revision: number;
  };
  probeAuth: (ctx: {
    executable: string;
    env: () => StrMap;
    run: AgentSetupRunCommand;
    viaEnv: string | undefined;
    via: { viaEnv?: string };
    refreshUsage: boolean;
    now: () => number;
  }) => Promise<AgentAuthProbeResult>;
  startAuth: (ctx: {
    mode: P.AgentAuthMode;
    signal?: AbortSignal | undefined;
    requireBinary: () => Promise<string>;
    env: () => StrMap;
  }) => Promise<AgentAuthFlowHandle>;
  logout: (ctx: {
    requireBinary: () => Promise<string>;
    env: () => StrMap;
    run: AgentSetupRunCommand;
    invalidate: () => void;
  }) => Promise<void>;
}): AgentSetupProvider => {
  const [run, now] = [init.runCommand ?? runIsolatedCommand, init.now ?? Date.now];
  const [cache, env] = [
    authCache(init.cacheTtlMs ?? AUTH_CACHE_TTL_MS, now),
    isolatedEnv(init.inherited, init.env),
  ];
  const probeBinary = binaryProber(init.locateBinary, env, run, init.minVersion);
  const { allowEnv, env: cfgEnv } = init.config;
  const viaEnv = detectViaEnv(init.authEnvNames, cfgEnv, allowEnv, init.inherited);
  const [via, schema] = [compact({ viaEnv }), init.runtimeSchema ?? {}];
  const requireBinary = async () => {
    const b = await probeBinary();
    if (b.problem !== undefined || !b.path)
      throw authErr(
        "binary_unavailable",
        `${init.binaryLabel ?? init.agentId} binary is unavailable`,
      );
    return b.path;
  };
  return {
    probeBinary,
    readAuth: async (opts) => {
      const b = await probeBinary(opts?.forceRefresh === true ? { forceRefresh: true } : {});
      if (b.problem !== undefined || !b.path) {
        cache.invalidate();
        return { state: "binary_unavailable", method: "none", ...via };
      }
      const executable = b.path;
      return cache.read(opts, () =>
        init.probeAuth({
          executable,
          env,
          run,
          viaEnv,
          via,
          refreshUsage: opts?.refreshUsage === true,
          now,
        }),
      );
    },
    signInModes: () => init.signInModes,
    canSignOut: () => true,
    canRefreshUsage: init.canRefreshUsage ?? false,
    loginCommand: loginCommandFor(init.agentId, init.dataDir),
    authDriver: {
      start: (mode, signal) => init.startAuth({ mode, signal, requireBinary, env }),
      logout: () => init.logout({ requireBinary, env, run, invalidate: cache.invalidate }),
      invalidateCache: cache.invalidate,
    },
    diagnostics: () => ({
      ...dataDirDiagnostics(init.resolvedDataDir(), join(init.dataDir, init.agentId)),
      allowEnv: [...allowEnv],
      envNames: Object.keys(cfgEnv).sort(),
    }),
    runtimeSchema: schema,
    runtimeSnapshot: (s) => ({
      schemaVersion: 1,
      schema: { type: "object", properties: schema },
      ...(init.effectiveRuntime?.(s) ?? {
        values: {},
        overrides: [],
        revision: s?.revisionOf(init.agentId) ?? 0,
      }),
      ...compact({ fileError: s?.fileError() }),
    }),
  };
};
const ANSI_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const INVALID_CODE_RE =
  /invalid[_ -]?code|invalid[_ -]?grant|incorrect code|expired code|code.*(?:invalid|expired|rejected)/i;
export const extractAuthUrl = (text: string, pattern: RegExp): string | undefined =>
  text
    .replace(ANSI_RE, "")
    .match(new RegExp(`(${pattern.source})(?=[\\s\\r\\n])`))?.[1]
    ?.replace(/[.,;)]+$/, "");
const onceDeferred = <T, E = Error>() => {
  let [done, resolve, reject] = [
    false,
    undefined as unknown as (v: T) => void,
    undefined as unknown as (e: E) => void,
  ];
  const promise = new Promise<T>((res, rej) => {
    resolve = (v) => {
      if (!done) {
        done = true;
        res(v);
      }
    };
    reject = (e) => {
      if (!done) {
        done = true;
        rej(e);
      }
    };
  });
  return { promise, resolve, reject, done: () => done };
};
export type CliCodeAuthOptions = {
  command: string[];
  env: StrMap;
  urlPattern: RegExp;
  startTimeoutMs?: number;
  submitTimeoutMs?: number;
  signal?: AbortSignal | undefined;
};
export type StartCliCodeAuth = (options: CliCodeAuthOptions) => Promise<AgentAuthFlowHandle>;
export const startCliCodeAuth: StartCliCodeAuth = async ({
  command,
  env,
  urlPattern,
  startTimeoutMs = 15_000,
  submitTimeoutMs = 30_000,
  signal,
}) => {
  const spawnEnv = { ...env, BROWSER: existsSync("/usr/bin/true") ? "/usr/bin/true" : "/bin/true" };
  const proc = tryRun(() =>
    Bun.spawn(command, {
      env: spawnEnv,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    }),
  );
  if (!proc) throw authErr("process_failed", "Failed to start CLI login process");
  const stdin = proc.stdin as Bun.FileSink;
  const [outR, errR] = [
    (proc.stdout as ReadableStream<Uint8Array>).getReader(),
    (proc.stderr as ReadableStream<Uint8Array>).getReader(),
  ];
  let [combined, afterSubmit, cancelled, killP] = [
    "",
    undefined as string | undefined,
    false,
    undefined as Promise<void> | undefined,
  ];
  const [comp, url] = [onceDeferred<AgentAuthFlowOutcome>(), onceDeferred<string, Error>()];
  const killProc = () => {
    killP ??= (async () => {
      tryRun(() => stdin.end());
      await Promise.allSettled([outR.cancel(), errR.cancel()]);
      await terminateProcess(proc);
    })();
    return killP;
  };
  const onChunk = (t: string) => {
    combined = (combined + t).slice(-64_000);
    if (afterSubmit !== undefined) afterSubmit = (afterSubmit + t).slice(-64_000);
    const found = !url.done() ? extractAuthUrl(combined, urlPattern) : undefined;
    if (found) url.resolve(found);
  };
  const streams = Promise.allSettled([pumpText(outR, onChunk), pumpText(errR, onChunk)]);
  void proc.exited.then(async (code) => {
    await streams;
    if (!url.done()) {
      const atEof = extractAuthUrl(`${combined}\n`, urlPattern);
      if (atEof) url.resolve(atEof);
      else
        url.reject(authErr("parse_failed", "CLI exited before printing a valid authorization URL"));
    }
    const badCode = afterSubmit !== undefined && INVALID_CODE_RE.test(afterSubmit);
    comp.resolve(
      cancelled
        ? { ok: false, reason: "cancelled" }
        : code === 0
          ? { ok: true }
          : { ok: false, reason: badCode ? "invalid_code" : "process_failed" },
    );
  });
  const startTimer = setTimeout(
    () => url.reject(authErr("timeout", "Timed out waiting for authorization URL")),
    startTimeoutMs,
  );
  const onAbort = () => {
    cancelled = true;
    url.reject(authErr("cancelled", "Sign-in was cancelled before it started"));
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  const authorizationUrl = await url.promise
    .catch(async (e) => {
      clearTimeout(startTimer);
      await killProc();
      throw e;
    })
    .finally(() => {
      clearTimeout(startTimer);
      signal?.removeEventListener("abort", onAbort);
    });
  return {
    authorizationUrl,
    completed: comp.promise,
    submit: async (code: string): Promise<AgentAuthFlowOutcome> => {
      if (comp.done()) return { ok: false, reason: "process_failed" };
      const line = code.trim();
      if (
        !line ||
        [...line].some((c) => (c.codePointAt(0) ?? 0) < 0x20 || c.codePointAt(0) === 127)
      )
        return { ok: false, reason: "invalid_code" };
      const wrote = tryOk(() => {
        afterSubmit = "";
        stdin.write(`${line}\n`);
        stdin.flush();
      });
      if (!wrote) return { ok: false, reason: "process_failed" };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const out = await Promise.race([
        comp.promise,
        new Promise<AgentAuthFlowOutcome>((r) => {
          timer = setTimeout(r, submitTimeoutMs, { ok: false, reason: "timeout" } as const);
        }),
      ]).finally(() => clearTimeout(timer));
      if (!comp.done() && !out.ok && out.reason === "timeout") {
        await killProc();
        comp.resolve(out);
      }
      return out;
    },
    cancel: async () => {
      cancelled = true;
      await killProc();
      comp.resolve({ ok: false, reason: "cancelled" });
    },
  };
};
export type RpcMessage = Record<string, unknown>;
export class RpcChildError extends Error {
  constructor(
    readonly kind: "timeout" | "exited",
    message: string,
  ) {
    super(message);
    this.name = "RpcChildError";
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
  cmd: string[],
  env: StrMap,
  onNotification?: (m: RpcMessage) => void,
): RpcChild => {
  const proc = Bun.spawn(cmd, {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    detached: true,
  });
  const [stdin, reader, pending] = [
    proc.stdin,
    proc.stdout.getReader(),
    new Map<number, (m: RpcMessage | RpcChildError) => void>(),
  ];
  let [seq, ended, closing, buf] = [0, false, undefined as Promise<void> | undefined, ""];
  const send = (p: RpcMessage) => {
    stdin.write(`${JSON.stringify(p)}\n`);
    stdin.flush();
  };
  const endedPromise = pumpText(reader, (t) => {
    buf += t;
    for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      const msg = line ? (parseJson(line) as RpcMessage | undefined) : undefined;
      if (!msg) continue;
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const w = pending.get(msg.id);
        pending.delete(msg.id);
        w?.(msg);
      } else if (msg.id === undefined && typeof msg.method === "string") onNotification?.(msg);
    }
  }).finally(() => {
    ended = true;
    for (const w of pending.values())
      w(new RpcChildError("exited", "The process ended before answering"));
    pending.clear();
  });
  return {
    request: (method, params, timeoutMs) =>
      new Promise<RpcMessage>((res, rej) => {
        if (ended) return rej(new RpcChildError("exited", "The process has ended"));
        const id = ++seq;
        const timer = setTimeout(() => {
          if (pending.delete(id)) rej(new RpcChildError("timeout", `${method} timed out`));
        }, timeoutMs);
        pending.set(id, (v) => {
          clearTimeout(timer);
          if (v instanceof RpcChildError) rej(v);
          else res(v);
        });
        if (!tryOk(() => send({ jsonrpc: "2.0", id, method, params }))) {
          clearTimeout(timer);
          pending.delete(id);
          rej(new RpcChildError("exited", "Could not write to the process"));
        }
      }),
    notify: (method, params) => tryRun(() => send({ jsonrpc: "2.0", method, params })),
    ended: endedPromise,
    close: () => {
      closing ??= (async () => {
        tryRun(() => stdin.end());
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
  const reply = await child.request(method, params, timeoutMs).catch((e) => {
    const t = e instanceof RpcChildError && e.kind === "timeout";
    throw authErr(
      t ? "timeout" : "process_failed",
      t ? `${method} timed out` : `${method} got no answer`,
    );
  });
  if (reply.error !== undefined) throw authErr("process_failed", `${method} failed`);
  return reply.result;
};
export const deadlineIn = (timeoutMs: number) => {
  const d = Date.now() + timeoutMs;
  return () => Math.max(1, d - Date.now());
};
export const SETUP_CLIENT_INFO = { name: "cycle", version: "0.2" };
