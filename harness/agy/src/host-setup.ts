import * as H from "@cycle/harness";
import { META, type RuntimeProperty } from "@cycle/protocol";
import type { AgyConfig } from "./harness.ts";
import { AGY_MIN_VERSION } from "./v1.ts";

export const AGY_RUNTIME_DEFAULTS = { sandbox: false, telemetry: true, skipPermissions: false };

export const AGY_RUNTIME_SCHEMA: Record<string, RuntimeProperty> = {
  sandbox: {
    type: "boolean",
    title: "Sandbox",
    description: "Run agy acp with --sandbox enabled to restrict filesystem and shell access.",
    default: false,
    _meta: { [META.applyScope]: "next_idle_restart", [META.danger]: true },
  },
  telemetry: {
    type: "boolean",
    title: "Telemetry",
    description:
      "Send usage telemetry to Google Antigravity. When disabled, Cycle passes --disable-telemetry.",
    default: true,
    _meta: { [META.applyScope]: "next_idle_restart" },
  },
  skipPermissions: {
    type: "boolean",
    title: "Skip all permission prompts",
    description:
      "New sessions start with agy's tool permission at always-proceed: every edit, command and tool call goes ahead without asking, whatever the session's mode. A session can still change it.",
    default: false,
    _meta: { [META.applyScope]: "next_idle_restart", [META.danger]: true },
  },
};

export const agyEffectiveRuntime = (config: AgyConfig, settings?: H.AgentRuntimeSettingsReader) => {
  const fromConfig: Partial<typeof AGY_RUNTIME_DEFAULTS> = {
    ...(config.sandbox !== undefined ? { sandbox: config.sandbox } : {}),
    ...(config.telemetry !== undefined ? { telemetry: config.telemetry } : {}),
    ...(config.skipPermissions !== undefined ? { skipPermissions: config.skipPermissions } : {}),
  };
  return settings
    ? settings.effective("agy", AGY_RUNTIME_DEFAULTS, fromConfig)
    : {
        values: { ...AGY_RUNTIME_DEFAULTS, ...fromConfig },
        overrides: [] as string[],
        revision: 0,
      };
};

export const AGY_AUTH_URL_RE = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/;
const AGY_SIGNED_OUT_RE =
  /please sign in|not signed in|sign in to view|unauthenticated|login required/i;

export type AgyLogoutOptions = {
  executable: string;
  env: Record<string, string>;
  timeoutMs?: number;
  args?: readonly string[];
};
export type RunAgyAcpLogout = (options: AgyLogoutOptions) => Promise<void>;

export const runAgyAcpLogout: RunAgyAcpLogout = async ({
  executable,
  env,
  timeoutMs = 15_000,
  args = [],
}) => {
  H.ensurePrivateDir(env.HOME);
  let child: H.RpcChild;
  try {
    child = H.startRpcChild([executable, "acp", ...args], env);
  } catch {
    throw new H.AgentAuthDriverError("process_failed", "Failed to launch agy acp");
  }
  const left = H.deadlineIn(timeoutMs);
  try {
    const init = { protocolVersion: 1, clientInfo: H.SETUP_CLIENT_INFO, clientCapabilities: {} };
    await H.driverCall(child, "initialize", init, left());
    await H.driverCall(child, "logout", {}, left());
  } finally {
    await child.close();
  }
};

export const agyAcpFlags = (
  config: AgyConfig,
  settings?: H.AgentRuntimeSettingsReader,
): string[] =>
  agyEffectiveRuntime(config, settings).values.telemetry === false ? ["--disable-telemetry"] : [];

export type AgySetupOptions = {
  config: AgyConfig;
  dataDir: string;
  inherited: Record<string, string | undefined>;
  env: () => Record<string, string>;
  locateBinary: H.LocateBinary;
  agentSettings?: H.AgentRuntimeSettingsReader | undefined;
  prepareKeychain?: (home: string) => Promise<void>;
  runCommand?: H.AgentSetupRunCommand;
  startCodeAuth?: H.StartCliCodeAuth;
  logoutAcp?: RunAgyAcpLogout;
  timeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => number;
};

export const createAgySetupProvider = (options: AgySetupOptions): H.AgentSetupProvider => {
  const [startCodeAuth, logoutAcp, timeoutMs] = [
    options.startCodeAuth ?? H.startCliCodeAuth,
    options.logoutAcp ?? runAgyAcpLogout,
    options.timeoutMs ?? 15_000,
  ];
  const acpFlags = () => agyAcpFlags(options.config, options.agentSettings);
  const prepEnv = async (getEnv: () => Record<string, string>) => {
    const env = getEnv();
    H.ensurePrivateDir(env.HOME);
    if (env.HOME) await options.prepareKeychain?.(env.HOME);
    return env;
  };
  return H.createSetupProvider({
    agentId: "agy",
    config: options.config,
    dataDir: options.dataDir,
    resolvedDataDir: () => options.env().HOME,
    inherited: options.inherited,
    env: options.env,
    locateBinary: options.locateBinary,
    minVersion: AGY_MIN_VERSION,
    authEnvNames: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    runCommand: options.runCommand,
    timeoutMs,
    cacheTtlMs: options.cacheTtlMs ?? 45_000,
    now: options.now,
    signInModes: [{ mode: "code", requiresLocalLoopback: false }],
    runtimeSchema: AGY_RUNTIME_SCHEMA,
    effectiveRuntime: (s) => agyEffectiveRuntime(options.config, s),
    probeAuth: async ({ executable, env: getEnv, run, viaEnv, via }) => {
      const res = await run([executable, "models"], { env: await prepEnv(getEnv), timeoutMs });
      if (res.timedOut) return H.unknownAuth("", via, true);
      if (res.exitCode === 0)
        return {
          state: "signed_in",
          method: viaEnv !== undefined ? "api_key" : "subscription",
          ...via,
        };
      const combined = `${res.stdout}\n${res.stderr}`;
      return AGY_SIGNED_OUT_RE.test(combined)
        ? { state: "signed_out", method: "none", ...via }
        : H.unknownAuth(combined, via);
    },
    startAuth: async ({ mode, signal, requireBinary, env: getEnv }) => {
      if (mode !== "code")
        throw new H.AgentAuthDriverError("process_failed", `Unsupported agy auth mode: ${mode}`);
      const [executable, env] = await Promise.all([requireBinary(), prepEnv(getEnv)]);
      return startCodeAuth({
        command: [executable, "acp", "--login", ...acpFlags()],
        env,
        urlPattern: AGY_AUTH_URL_RE,
        startTimeoutMs: Math.max(timeoutMs, 15_000),
        signal,
      });
    },
    logout: async ({ requireBinary, env: getEnv, invalidate }) => {
      const [executable, env] = await Promise.all([requireBinary(), prepEnv(getEnv)]);
      try {
        await logoutAcp({ executable, env, timeoutMs, args: acpFlags() });
      } finally {
        invalidate();
      }
    },
  });
};
