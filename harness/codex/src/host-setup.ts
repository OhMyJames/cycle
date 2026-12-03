import { join } from "node:path";
import {
  AgentAuthDriverError,
  type AgentAuthFlowHandle,
  type AgentAuthFlowOutcome,
  type AgentAuthProbeResult,
  type AgentSetupProvider,
  type AgentSetupRunCommand,
  AUTH_CACHE_TTL_MS,
  authCache,
  binaryProber,
  dataDirDiagnostics,
  deadlineIn,
  detectViaEnv,
  driverCall,
  ensurePrivateDir,
  isolatedEnv,
  type LocateBinary,
  loginCommandFor,
  NETWORK_ERROR_RE,
  nonEmptyString,
  type RpcChild,
  RpcChildError,
  runIsolatedCommand,
  SETUP_CLIENT_INFO,
  startRpcChild,
} from "@cycle/harness";
import type { AgentAccountInfo, AgentAuthMethod, PlanUsage } from "@cycle/protocol";
import type { CodexConfig } from "./harness.ts";
import { planWindowsOf } from "./plan-usage.ts";
import { codexAppServerArgs } from "./protocol.ts";
import type { RateLimitSnapshot } from "./wire.generated.ts";

const CODEX_AUTH_ENV_NAMES = ["OPENAI_API_KEY", "CODEX_API_KEY"] as const;

export type CodexAppServerProbeResult = {
  account?: unknown;
  /** `account/read`'s `requiresOpenaiAuth`: `false` when the configured provider needs no OpenAI sign-in. */
  requiresOpenaiAuth?: boolean;
  rateLimits?: RateLimitSnapshot | null;
  timedOut?: boolean;
  error?: string;
};

export type RunCodexAppServerProbe = (options: {
  executable: string;
  env: Record<string, string>;
  refreshUsage: boolean;
  timeoutMs: number;
}) => Promise<CodexAppServerProbeResult>;

/**
 * Spawn a short-lived `codex app-server` (the session's arguments, `codexAppServerArgs`), query `account/read` and
 * optionally `account/rateLimits/read`, then tear it down cleanly within `timeoutMs`.
 */
export const runCodexAppServerProbe: RunCodexAppServerProbe = async ({
  executable,
  env,
  refreshUsage,
  timeoutMs,
}) => {
  ensurePrivateDir(env.CODEX_HOME);
  let child: RpcChild;
  try {
    child = startRpcChild([executable, ...codexAppServerArgs()], env);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const left = deadlineIn(timeoutMs);

  try {
    const init = await child.request("initialize", { clientInfo: SETUP_CLIENT_INFO }, left());
    if (init.error !== undefined) return { error: "codex_init_failed" };
    child.notify("initialized", {});

    const accountResp = await child.request("account/read", { refreshToken: false }, left());
    if (accountResp.error !== undefined) return { error: "codex_account_read_failed" };
    const accountResult = accountResp.result as
      | { account?: unknown; requiresOpenaiAuth?: unknown }
      | undefined;
    const account = accountResult?.account ?? null;
    const requiresOpenaiAuth =
      typeof accountResult?.requiresOpenaiAuth === "boolean"
        ? accountResult.requiresOpenaiAuth
        : undefined;

    let rateLimits: RateLimitSnapshot | null | undefined;
    const isChatGpt =
      typeof account === "object" &&
      account !== null &&
      (account as { type?: unknown }).type === "chatgpt";
    if (refreshUsage && isChatGpt) {
      // Usage is extra: without it the account answer still stands.
      const limitsResp = await child
        .request("account/rateLimits/read", {}, left())
        .catch(() => undefined);
      if (limitsResp !== undefined && limitsResp.error === undefined) {
        const limitsResult = limitsResp.result as
          | { rateLimits?: RateLimitSnapshot | null }
          | undefined;
        rateLimits = limitsResult?.rateLimits ?? null;
      }
    }

    return {
      account,
      ...(requiresOpenaiAuth !== undefined ? { requiresOpenaiAuth } : {}),
      ...(rateLimits !== undefined ? { rateLimits } : {}),
    };
  } catch (error) {
    if (error instanceof RpcChildError) {
      return error.kind === "timeout"
        ? { timedOut: true, error: "codex_timeout" }
        : { error: "codex_exited" };
    }
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    await child.close();
  }
};

export type CodexAuthStartOptions = {
  executable: string;
  env: Record<string, string>;
  mode: "browser" | "device_code";
  startTimeoutMs?: number;
  signal?: AbortSignal | undefined;
};

export type StartCodexAppServerAuth = (
  options: CodexAuthStartOptions,
) => Promise<AgentAuthFlowHandle>;

export type CodexLogoutOptions = {
  executable: string;
  env: Record<string, string>;
  timeoutMs?: number;
};

export type RunCodexAppServerLogout = (options: CodexLogoutOptions) => Promise<void>;

/**
 * Spawns a short-lived `codex app-server` to drive `account/login/start` (`chatgpt` or `chatgptDeviceCode`),
 * listens for `account/login/completed`, and tears down cleanly on completion or `cancel()`.
 * Verified against codex-cli 0.166.0 in an isolated `$CODEX_HOME` alongside a concurrent session server.
 */
export const startCodexAppServerAuth: StartCodexAppServerAuth = async ({
  executable,
  env,
  mode,
  startTimeoutMs = 15_000,
  signal,
}) => {
  ensurePrivateDir(env.CODEX_HOME);
  if (signal?.aborted === true) {
    throw new AgentAuthDriverError("cancelled", "Sign-in was cancelled before it started");
  }

  let loginId: string | undefined;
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

  let child: RpcChild;
  try {
    child = startRpcChild([executable, ...codexAppServerArgs()], env, (message) => {
      if (message.method !== "account/login/completed") return;
      if (typeof message.params !== "object" || message.params === null) return;
      const p = message.params as { loginId?: unknown; success?: unknown };
      if (loginId !== undefined && p.loginId !== undefined && p.loginId !== loginId) return;
      resolveCompleted(
        p.success === true
          ? { ok: true }
          : { ok: false, reason: cancelled ? "cancelled" : "process_failed" },
      );
      void child.close();
    });
  } catch {
    throw new AgentAuthDriverError("process_failed", "Failed to launch codex app-server");
  }
  void child.ended.then(() => {
    resolveCompleted({ ok: false, reason: cancelled ? "cancelled" : "process_failed" });
  });
  // Aborted while starting: closing the child fails the pending request, and the start rejects as cancelled.
  const onAbort = () => {
    cancelled = true;
    void child.close();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await driverCall(
      child,
      "initialize",
      { clientInfo: SETUP_CLIENT_INFO, capabilities: {} },
      startTimeoutMs,
    );
    child.notify("initialized", {});

    const startParams = mode === "browser" ? { type: "chatgpt" } : { type: "chatgptDeviceCode" };
    const result = (await driverCall(child, "account/login/start", startParams, startTimeoutMs)) as
      | Record<string, unknown>
      | undefined;

    loginId = nonEmptyString(result?.loginId);
    const authorizationUrl = mode === "browser" ? nonEmptyString(result?.authUrl) : undefined;
    const verificationUrl =
      mode === "device_code" ? nonEmptyString(result?.verificationUrl) : undefined;
    const userCode = mode === "device_code" ? nonEmptyString(result?.userCode) : undefined;

    if (
      loginId === undefined ||
      (mode === "browser" && authorizationUrl === undefined) ||
      (mode === "device_code" && (verificationUrl === undefined || userCode === undefined))
    ) {
      throw new AgentAuthDriverError(
        "parse_failed",
        "Unexpected Codex account/login/start response",
      );
    }

    return {
      ...(authorizationUrl !== undefined ? { authorizationUrl } : {}),
      ...(verificationUrl !== undefined ? { verificationUrl } : {}),
      ...(userCode !== undefined ? { userCode } : {}),
      completed,
      cancel: async () => {
        cancelled = true;
        if (!child.isClosing() && loginId !== undefined) {
          await child.request("account/login/cancel", { loginId }, 1_500).catch(() => {});
        }
        await child.close();
      },
    };
  } catch (error) {
    await child.close();
    if (cancelled)
      throw new AgentAuthDriverError("cancelled", "Sign-in was cancelled before it started");
    if (error instanceof AgentAuthDriverError) throw error;
    throw new AgentAuthDriverError("process_failed", "Failed to start Codex sign-in");
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
};

/** Runs `account/logout` against a short-lived `codex app-server` in the agent's isolated `$CODEX_HOME`. */
export const runCodexAppServerLogout: RunCodexAppServerLogout = async ({
  executable,
  env,
  timeoutMs = 10_000,
}) => {
  ensurePrivateDir(env.CODEX_HOME);
  let child: RpcChild;
  try {
    child = startRpcChild([executable, ...codexAppServerArgs()], env);
  } catch {
    throw new AgentAuthDriverError("process_failed", "Failed to launch codex app-server");
  }
  const left = deadlineIn(timeoutMs);
  try {
    await driverCall(
      child,
      "initialize",
      { clientInfo: SETUP_CLIENT_INFO, capabilities: {} },
      left(),
    );
    child.notify("initialized", {});
    await driverCall(child, "account/logout", {}, left());
  } finally {
    await child.close();
  }
};

export type CodexSetupOptions = {
  config: CodexConfig;
  dataDir: string;
  inherited: Record<string, string | undefined>;
  env: () => Record<string, string>;
  locateBinary: LocateBinary;
  runCommand?: AgentSetupRunCommand;
  probeAppServer?: RunCodexAppServerProbe;
  startAuth?: StartCodexAppServerAuth;
  logoutAppServer?: RunCodexAppServerLogout;
  timeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => number;
};

export const createCodexSetupProvider = (options: CodexSetupOptions): AgentSetupProvider => {
  const run = options.runCommand ?? runIsolatedCommand;
  const probeAppServer = options.probeAppServer ?? runCodexAppServerProbe;
  const startAuth = options.startAuth ?? startCodexAppServerAuth;
  const logoutAppServer = options.logoutAppServer ?? runCodexAppServerLogout;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const now = options.now ?? Date.now;
  const cache = authCache(options.cacheTtlMs ?? AUTH_CACHE_TTL_MS, now);
  const minimalEnv = isolatedEnv(options.inherited, options.env);
  const probeBinary = binaryProber(options.locateBinary, minimalEnv, run);
  const viaEnv = detectViaEnv(
    CODEX_AUTH_ENV_NAMES,
    options.config.env,
    options.config.allowEnv,
    options.inherited,
  );
  const via = viaEnv !== undefined ? { viaEnv } : {};

  const requireBinary = async (): Promise<string> => {
    const binary = await probeBinary();
    if (binary.problem !== undefined || !binary.path) {
      throw new AgentAuthDriverError("binary_unavailable", "Codex binary is unavailable");
    }
    return binary.path;
  };

  const probeAuth = async (
    executable: string,
    refreshUsage: boolean,
  ): Promise<AgentAuthProbeResult> => {
    const probed = await probeAppServer({ executable, env: minimalEnv(), refreshUsage, timeoutMs });

    if (probed.timedOut) {
      return { state: "auth_unknown", unknownReason: "timeout", method: "unknown", ...via };
    }
    if (probed.error !== undefined) {
      return {
        state: "auth_unknown",
        unknownReason: NETWORK_ERROR_RE.test(probed.error) ? "network_error" : "probe_failed",
        method: "unknown",
        ...via,
      };
    }

    if (probed.account === null || probed.account === undefined) {
      // No account, and none needed: the configured model provider is not OpenAI's (config.toml `model_provider`).
      if (probed.requiresOpenaiAuth === false) {
        return { state: "signed_in", method: "third_party", ...via };
      }
      return { state: "signed_out", method: "none", ...via };
    }

    if (typeof probed.account !== "object" || Array.isArray(probed.account)) {
      return { state: "auth_unknown", unknownReason: "probe_failed", method: "unknown", ...via };
    }

    const raw = probed.account as Record<string, unknown>;
    const type = typeof raw.type === "string" ? raw.type : "";
    let method: AgentAuthMethod = "unknown";
    if (type === "chatgpt") method = "subscription";
    else if (type === "apiKey") method = "api_key";
    else if (type === "amazonBedrock" || type === "gcp") method = "third_party";

    const email = nonEmptyString(raw.email);
    const plan = nonEmptyString(raw.planType);
    const organization = nonEmptyString(raw.workspaceName);
    const account: AgentAccountInfo = {
      ...(email !== undefined ? { email } : {}),
      ...(organization !== undefined ? { organization } : {}),
      ...(plan !== undefined ? { plan } : {}),
    };

    const windows = probed.rateLimits ? planWindowsOf(probed.rateLimits) : [];
    const planUsage: PlanUsage | undefined =
      windows.length > 0 ? { windows, at: now() } : undefined;

    return {
      state: "signed_in",
      method,
      ...via,
      ...(Object.keys(account).length > 0 ? { account } : {}),
      ...(planUsage !== undefined ? { planUsage } : {}),
    };
  };

  const readAuth: AgentSetupProvider["readAuth"] = async (opts) => {
    const binary = await probeBinary(opts?.forceRefresh === true ? { forceRefresh: true } : {});
    if (binary.problem !== undefined || !binary.path) {
      cache.invalidate();
      return { state: "binary_unavailable", method: "none", ...via };
    }
    const executable = binary.path;
    return cache.read(opts, () => probeAuth(executable, opts?.refreshUsage === true));
  };

  return {
    probeBinary,
    readAuth,
    signInModes: () => [
      { mode: "browser", requiresLocalLoopback: true },
      { mode: "device_code", requiresLocalLoopback: false },
    ],
    canSignOut: () => true,
    canRefreshUsage: true,
    loginCommand: loginCommandFor("codex", options.dataDir),
    authDriver: {
      start: async (mode, signal) => {
        if (mode !== "browser" && mode !== "device_code") {
          throw new AgentAuthDriverError("process_failed", `Unsupported Codex auth mode: ${mode}`);
        }
        return startAuth({
          executable: await requireBinary(),
          env: minimalEnv(),
          mode,
          startTimeoutMs: timeoutMs,
          signal,
        });
      },
      logout: async () => {
        const executable = await requireBinary();
        try {
          await logoutAppServer({ executable, env: minimalEnv(), timeoutMs });
        } finally {
          cache.invalidate();
        }
      },
      invalidateCache: cache.invalidate,
    },
    diagnostics: () => ({
      ...dataDirDiagnostics(options.env().CODEX_HOME, join(options.dataDir, "codex")),
      allowEnv: [...options.config.allowEnv],
      envNames: Object.keys(options.config.env).sort(),
    }),
    runtimeSchema: {},
    runtimeSnapshot: (settings) => {
      const fileError = settings?.fileError();
      return {
        schemaVersion: 1,
        schema: { type: "object", properties: {} },
        values: {},
        overrides: [],
        revision: settings?.revisionOf("codex") ?? 0,
        ...(fileError !== undefined ? { fileError } : {}),
      };
    },
  };
};
