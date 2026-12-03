import * as H from "@cycle/harness";
import type { AgentAuthMethod } from "@cycle/protocol";
import type { CodexConfig } from "./harness.ts";
import { planWindowsOf } from "./plan-usage.ts";
import { codexAppServerArgs } from "./protocol.ts";
import type { RateLimitSnapshot } from "./wire.generated.ts";

export type CodexAppServerProbeResult = {
  account?: unknown;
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

const spawnCodex = (
  exe: string,
  env: Record<string, string>,
  onNotify?: (m: H.RpcMessage) => void,
) => {
  H.ensurePrivateDir(env.CODEX_HOME);
  try {
    return H.startRpcChild([exe, ...codexAppServerArgs()], env, onNotify);
  } catch {
    throw new H.AgentAuthDriverError("process_failed", "Failed to launch codex app-server");
  }
};

export const runCodexAppServerProbe: RunCodexAppServerProbe = async ({
  executable,
  env,
  refreshUsage,
  timeoutMs,
}) => {
  H.ensurePrivateDir(env.CODEX_HOME);
  let child: H.RpcChild;
  try {
    child = H.startRpcChild([executable, ...codexAppServerArgs()], env);
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  const left = H.deadlineIn(timeoutMs);
  try {
    const init = await child.request("initialize", { clientInfo: H.SETUP_CLIENT_INFO }, left());
    if (init.error !== undefined) return { error: "codex_init_failed" };
    child.notify("initialized", {});
    const accResp = await child.request("account/read", { refreshToken: false }, left());
    if (accResp.error !== undefined) return { error: "codex_account_read_failed" };
    const accRes = accResp.result as
      | { account?: unknown; requiresOpenaiAuth?: unknown }
      | undefined;
    const account = accRes?.account ?? null;
    const requiresOpenaiAuth =
      typeof accRes?.requiresOpenaiAuth === "boolean" ? accRes.requiresOpenaiAuth : undefined;
    let rateLimits: RateLimitSnapshot | null | undefined;
    if (refreshUsage && H.isJsonObject(account) && account.type === "chatgpt") {
      const r = await child.request("account/rateLimits/read", {}, left()).catch(() => undefined);
      if (r && r.error === undefined)
        rateLimits =
          (r.result as { rateLimits?: RateLimitSnapshot | null } | undefined)?.rateLimits ?? null;
    }
    return {
      account,
      ...(requiresOpenaiAuth !== undefined ? { requiresOpenaiAuth } : {}),
      ...(rateLimits !== undefined ? { rateLimits } : {}),
    };
  } catch (e) {
    if (e instanceof H.RpcChildError)
      return e.kind === "timeout"
        ? { timedOut: true, error: "codex_timeout" }
        : { error: "codex_exited" };
    return { error: e instanceof Error ? e.message : String(e) };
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
) => Promise<H.AgentAuthFlowHandle>;
export type CodexLogoutOptions = {
  executable: string;
  env: Record<string, string>;
  timeoutMs?: number;
};
export type RunCodexAppServerLogout = (options: CodexLogoutOptions) => Promise<void>;

export const startCodexAppServerAuth: StartCodexAppServerAuth = async ({
  executable,
  env,
  mode,
  startTimeoutMs = 15_000,
  signal,
}) => {
  if (signal?.aborted === true)
    throw new H.AgentAuthDriverError("cancelled", "Sign-in was cancelled before it started");
  let [loginId, cancelled, settled] = [undefined as string | undefined, false, false];
  let resolveCompleted!: (o: H.AgentAuthFlowOutcome) => void;
  const completed = new Promise<H.AgentAuthFlowOutcome>((r) => {
    resolveCompleted = (o) => {
      if (!settled) {
        settled = true;
        r(o);
      }
    };
  });
  const child = spawnCodex(executable, env, (msg) => {
    if (msg.method !== "account/login/completed" || !H.isJsonObject(msg.params)) return;
    if (loginId !== undefined && msg.params.loginId !== undefined && msg.params.loginId !== loginId)
      return;
    resolveCompleted(
      msg.params.success === true
        ? { ok: true }
        : { ok: false, reason: cancelled ? "cancelled" : "process_failed" },
    );
    void child.close();
  });
  void child.ended.then(() =>
    resolveCompleted({ ok: false, reason: cancelled ? "cancelled" : "process_failed" }),
  );
  const onAbort = () => {
    cancelled = true;
    void child.close();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await H.driverCall(
      child,
      "initialize",
      { clientInfo: H.SETUP_CLIENT_INFO, capabilities: {} },
      startTimeoutMs,
    );
    child.notify("initialized", {});
    const type = mode === "browser" ? "chatgpt" : "chatgptDeviceCode";
    const res = (await H.driverCall(child, "account/login/start", { type }, startTimeoutMs)) as
      | Record<string, unknown>
      | undefined;
    loginId = H.nonEmptyString(res?.loginId);
    const authorizationUrl = mode === "browser" ? H.nonEmptyString(res?.authUrl) : undefined;
    const verificationUrl =
      mode === "device_code" ? H.nonEmptyString(res?.verificationUrl) : undefined;
    const userCode = mode === "device_code" ? H.nonEmptyString(res?.userCode) : undefined;
    if (
      !loginId ||
      (mode === "browser" && !authorizationUrl) ||
      (mode === "device_code" && (!verificationUrl || !userCode))
    )
      throw new H.AgentAuthDriverError(
        "parse_failed",
        "Unexpected Codex account/login/start response",
      );
    return {
      ...(authorizationUrl !== undefined ? { authorizationUrl } : {}),
      ...(verificationUrl !== undefined ? { verificationUrl } : {}),
      ...(userCode !== undefined ? { userCode } : {}),
      completed,
      cancel: async () => {
        cancelled = true;
        if (!child.isClosing() && loginId !== undefined)
          await child.request("account/login/cancel", { loginId }, 1_500).catch(() => {});
        await child.close();
      },
    };
  } catch (e) {
    await child.close();
    if (cancelled)
      throw new H.AgentAuthDriverError("cancelled", "Sign-in was cancelled before it started");
    if (e instanceof H.AgentAuthDriverError) throw e;
    throw new H.AgentAuthDriverError("process_failed", "Failed to start Codex sign-in");
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
};

export const runCodexAppServerLogout: RunCodexAppServerLogout = async ({
  executable,
  env,
  timeoutMs = 10_000,
}) => {
  const child = spawnCodex(executable, env);
  const left = H.deadlineIn(timeoutMs);
  try {
    await H.driverCall(
      child,
      "initialize",
      { clientInfo: H.SETUP_CLIENT_INFO, capabilities: {} },
      left(),
    );
    child.notify("initialized", {});
    await H.driverCall(child, "account/logout", {}, left());
  } finally {
    await child.close();
  }
};

export type CodexSetupOptions = {
  config: CodexConfig;
  dataDir: string;
  inherited: Record<string, string | undefined>;
  env: () => Record<string, string>;
  locateBinary: H.LocateBinary;
  runCommand?: H.AgentSetupRunCommand;
  probeAppServer?: RunCodexAppServerProbe;
  startAuth?: StartCodexAppServerAuth;
  logoutAppServer?: RunCodexAppServerLogout;
  timeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => number;
};

export const createCodexSetupProvider = (options: CodexSetupOptions): H.AgentSetupProvider => {
  const [probeAppServer, startAuth, logoutAppServer, timeoutMs] = [
    options.probeAppServer ?? runCodexAppServerProbe,
    options.startAuth ?? startCodexAppServerAuth,
    options.logoutAppServer ?? runCodexAppServerLogout,
    options.timeoutMs ?? 10_000,
  ];
  return H.createSetupProvider({
    agentId: "codex",
    binaryLabel: "Codex",
    config: options.config,
    dataDir: options.dataDir,
    resolvedDataDir: () => options.env().CODEX_HOME,
    inherited: options.inherited,
    env: options.env,
    locateBinary: options.locateBinary,
    authEnvNames: ["OPENAI_API_KEY", "CODEX_API_KEY"],
    runCommand: options.runCommand,
    timeoutMs,
    cacheTtlMs: options.cacheTtlMs,
    now: options.now,
    signInModes: [
      { mode: "browser", requiresLocalLoopback: true },
      { mode: "device_code", requiresLocalLoopback: false },
    ],
    canRefreshUsage: true,
    probeAuth: async ({ executable, env: getEnv, via, refreshUsage, now }) => {
      const p = await probeAppServer({ executable, env: getEnv(), refreshUsage, timeoutMs });
      if (p.timedOut) return H.unknownAuth("", via, true);
      if (p.error !== undefined) return H.unknownAuth(p.error, via);
      if (p.account == null)
        return p.requiresOpenaiAuth === false
          ? { state: "signed_in", method: "third_party", ...via }
          : { state: "signed_out", method: "none", ...via };
      if (!H.isJsonObject(p.account)) return H.unknownAuth("", via);
      const raw = p.account;
      const method: AgentAuthMethod =
        raw.type === "chatgpt"
          ? "subscription"
          : raw.type === "apiKey"
            ? "api_key"
            : raw.type === "amazonBedrock" || raw.type === "gcp"
              ? "third_party"
              : "unknown";
      const windows = p.rateLimits ? planWindowsOf(p.rateLimits) : [];
      return {
        state: "signed_in",
        method,
        ...via,
        ...H.compactAccount({
          email: raw.email,
          organization: raw.workspaceName,
          plan: raw.planType,
        }),
        ...(windows.length > 0 ? { planUsage: { windows, at: now() } } : {}),
      };
    },
    startAuth: async ({ mode, signal, requireBinary, env: getEnv }) => {
      if (mode !== "browser" && mode !== "device_code")
        throw new H.AgentAuthDriverError("process_failed", `Unsupported Codex auth mode: ${mode}`);
      return startAuth({
        executable: await requireBinary(),
        env: getEnv(),
        mode,
        startTimeoutMs: timeoutMs,
        signal,
      });
    },
    logout: async ({ requireBinary, env: getEnv, invalidate }) => {
      const executable = await requireBinary();
      try {
        await logoutAppServer({ executable, env: getEnv(), timeoutMs });
      } finally {
        invalidate();
      }
    },
  });
};
