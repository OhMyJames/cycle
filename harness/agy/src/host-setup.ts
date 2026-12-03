import { join } from "node:path";
import {
  AgentAuthDriverError,
  type AgentAuthProbeResult,
  type AgentRuntimeSettingsReader,
  type AgentSetupProvider,
  type AgentSetupRunCommand,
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
  type RpcChild,
  runIsolatedCommand,
  SETUP_CLIENT_INFO,
  type StartCliCodeAuth,
  startCliCodeAuth,
  startRpcChild,
} from "@cycle/harness";
import { META, type RuntimeProperty } from "@cycle/protocol";
import type { AgyConfig } from "./harness.ts";
import { AGY_MIN_VERSION } from "./v1.ts";

export const AGY_RUNTIME_DEFAULTS = {
  sandbox: false,
  telemetry: true,
  skipPermissions: false,
};

export const AGY_RUNTIME_SCHEMA: Record<string, RuntimeProperty> = {
  sandbox: {
    type: "boolean",
    title: "Sandbox",
    description: "Run agy acp with --sandbox enabled to restrict filesystem and shell access.",
    default: AGY_RUNTIME_DEFAULTS.sandbox,
    _meta: { [META.applyScope]: "next_idle_restart", [META.danger]: true },
  },
  telemetry: {
    type: "boolean",
    title: "Telemetry",
    description:
      "Send usage telemetry to Google Antigravity. When disabled, Cycle passes --disable-telemetry.",
    default: AGY_RUNTIME_DEFAULTS.telemetry,
    _meta: { [META.applyScope]: "next_idle_restart" },
  },
  skipPermissions: {
    type: "boolean",
    title: "Skip all permission prompts",
    description:
      "New sessions start with agy's tool permission at always-proceed: every edit, command and tool call goes ahead without asking, whatever the session's mode. A session can still change it.",
    default: AGY_RUNTIME_DEFAULTS.skipPermissions,
    _meta: { [META.applyScope]: "next_idle_restart", [META.danger]: true },
  },
};

export const agyEffectiveRuntime = (config: AgyConfig, settings?: AgentRuntimeSettingsReader) => {
  const fromConfig: Partial<typeof AGY_RUNTIME_DEFAULTS> = {
    ...(config.sandbox !== undefined ? { sandbox: config.sandbox } : {}),
    ...(config.telemetry !== undefined ? { telemetry: config.telemetry } : {}),
    ...(config.skipPermissions !== undefined ? { skipPermissions: config.skipPermissions } : {}),
  };
  return settings !== undefined
    ? settings.effective("agy", AGY_RUNTIME_DEFAULTS, fromConfig)
    : {
        values: { ...AGY_RUNTIME_DEFAULTS, ...fromConfig },
        overrides: [] as string[],
        revision: 0,
      };
};

const AGY_AUTH_ENV_NAMES = ["GEMINI_API_KEY", "GOOGLE_API_KEY"] as const;

export const AGY_AUTH_URL_RE = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/;

const AGY_SIGNED_OUT_RE =
  /please sign in|not signed in|sign in to view|unauthenticated|login required/i;

export type AgyLogoutOptions = {
  executable: string;
  env: Record<string, string>;
  timeoutMs?: number;
  /** Extra `agy acp` flags (e.g. `--disable-telemetry`), the same the sessions get. */
  args?: readonly string[];
};

export type RunAgyAcpLogout = (options: AgyLogoutOptions) => Promise<void>;

/**
 * Signs out of Antigravity strictly through `agy acp`'s native `logout` JSON-RPC method.
 * Hard red line: Cycle never reads, parses, stores, or deletes agy's OAuth token files directly.
 */
export const runAgyAcpLogout: RunAgyAcpLogout = async ({
  executable,
  env,
  timeoutMs = 15_000,
  args = [],
}) => {
  ensurePrivateDir(env.HOME);
  let child: RpcChild;
  try {
    child = startRpcChild([executable, "acp", ...args], env);
  } catch {
    throw new AgentAuthDriverError("process_failed", "Failed to launch agy acp");
  }
  const left = deadlineIn(timeoutMs);
  try {
    await driverCall(
      child,
      "initialize",
      { protocolVersion: 1, clientInfo: SETUP_CLIENT_INFO, clientCapabilities: {} },
      left(),
    );
    await driverCall(child, "logout", {}, left());
  } finally {
    await child.close();
  }
};

/** The `agy acp` flags a session gets from the effective runtime settings that sign-in and sign-out must share. */
export const agyAcpFlags = (config: AgyConfig, settings?: AgentRuntimeSettingsReader): string[] =>
  agyEffectiveRuntime(config, settings).values.telemetry === false ? ["--disable-telemetry"] : [];

export type AgySetupOptions = {
  config: AgyConfig;
  dataDir: string;
  inherited: Record<string, string | undefined>;
  env: () => Record<string, string>;
  locateBinary: LocateBinary;
  /** The daemon's runtime settings (`agent-settings.json`), so setup subprocesses honour e.g. telemetry off. */
  agentSettings?: AgentRuntimeSettingsReader | undefined;
  /** Optional hook run with agy's isolated HOME before auth probes, sign-in, and sign-out (macOS fallback keychain). */
  prepareKeychain?: (home: string) => Promise<void>;
  runCommand?: AgentSetupRunCommand;
  startCodeAuth?: StartCliCodeAuth;
  logoutAcp?: RunAgyAcpLogout;
  timeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => number;
};

export const createAgySetupProvider = (options: AgySetupOptions): AgentSetupProvider => {
  const run = options.runCommand ?? runIsolatedCommand;
  const startCodeAuth = options.startCodeAuth ?? startCliCodeAuth;
  const logoutAcp = options.logoutAcp ?? runAgyAcpLogout;
  const prepareKeychain = options.prepareKeychain;
  // Probed at ~1.5s on isolated HOME when signed out, up to ~5s+ on keychain-fallback platforms.
  const timeoutMs = options.timeoutMs ?? 15_000;
  const cache = authCache(options.cacheTtlMs ?? 45_000, options.now ?? Date.now);
  const minimalEnv = isolatedEnv(options.inherited, options.env);
  const probeBinary = binaryProber(options.locateBinary, minimalEnv, run, AGY_MIN_VERSION);
  const acpFlags = () => agyAcpFlags(options.config, options.agentSettings);
  const viaEnv = detectViaEnv(
    AGY_AUTH_ENV_NAMES,
    options.config.env,
    options.config.allowEnv,
    options.inherited,
  );
  const via = viaEnv !== undefined ? { viaEnv } : {};

  const requireBinary = async (): Promise<string> => {
    const binary = await probeBinary();
    if (binary.problem !== undefined || !binary.path) {
      throw new AgentAuthDriverError("binary_unavailable", "agy binary is unavailable");
    }
    return binary.path;
  };

  const probeAuth = async (executable: string): Promise<AgentAuthProbeResult> => {
    const env = minimalEnv();
    ensurePrivateDir(env.HOME);
    if (env.HOME) await prepareKeychain?.(env.HOME);
    // Hard red line: never read, stat, parse, or touch agy's OAuth token files; probe only via `agy models`
    // (which takes no `--disable-telemetry`: that flag is `agy acp`'s).
    const result = await run([executable, "models"], { env, timeoutMs });
    if (result.timedOut) {
      return { state: "auth_unknown", unknownReason: "timeout", method: "unknown", ...via };
    }
    if (result.exitCode === 0) {
      // An API key from config.json is what answered, not a Google sign-in.
      return {
        state: "signed_in",
        method: viaEnv !== undefined ? "api_key" : "subscription",
        ...via,
      };
    }
    const combined = `${result.stdout}\n${result.stderr}`;
    if (AGY_SIGNED_OUT_RE.test(combined)) return { state: "signed_out", method: "none", ...via };
    return {
      state: "auth_unknown",
      unknownReason: NETWORK_ERROR_RE.test(combined) ? "network_error" : "probe_failed",
      method: "unknown",
      ...via,
    };
  };

  const readAuth: AgentSetupProvider["readAuth"] = async (opts) => {
    const binary = await probeBinary(opts?.forceRefresh === true ? { forceRefresh: true } : {});
    if (binary.problem !== undefined || !binary.path) {
      cache.invalidate();
      return { state: "binary_unavailable", method: "none", ...via };
    }
    const executable = binary.path;
    return cache.read(opts, () => probeAuth(executable));
  };

  return {
    probeBinary,
    readAuth,
    signInModes: () => [{ mode: "code", requiresLocalLoopback: false }],
    canSignOut: () => true,
    canRefreshUsage: false,
    loginCommand: loginCommandFor("agy", options.dataDir),
    authDriver: {
      start: async (mode, signal) => {
        if (mode !== "code") {
          throw new AgentAuthDriverError("process_failed", `Unsupported agy auth mode: ${mode}`);
        }
        const executable = await requireBinary();
        const env = minimalEnv();
        ensurePrivateDir(env.HOME);
        if (env.HOME) await prepareKeychain?.(env.HOME);
        // Hard red line: drive ONLY `agy acp --login`; never touch token files directly.
        return startCodeAuth({
          command: [executable, "acp", "--login", ...acpFlags()],
          env,
          urlPattern: AGY_AUTH_URL_RE,
          startTimeoutMs: Math.max(timeoutMs, 15_000),
          signal,
        });
      },
      logout: async () => {
        const executable = await requireBinary();
        const env = minimalEnv();
        ensurePrivateDir(env.HOME);
        if (env.HOME) await prepareKeychain?.(env.HOME);
        try {
          await logoutAcp({ executable, env, timeoutMs, args: acpFlags() });
        } finally {
          cache.invalidate();
        }
      },
      invalidateCache: cache.invalidate,
    },
    diagnostics: () => ({
      ...dataDirDiagnostics(options.env().HOME, join(options.dataDir, "agy")),
      allowEnv: [...options.config.allowEnv],
      envNames: Object.keys(options.config.env).sort(),
    }),
    runtimeSchema: AGY_RUNTIME_SCHEMA,
    runtimeSnapshot: (settings) => {
      const merged = agyEffectiveRuntime(options.config, settings);
      const fileError = settings?.fileError();
      return {
        schemaVersion: 1,
        schema: { type: "object", properties: AGY_RUNTIME_SCHEMA },
        values: merged.values,
        overrides: merged.overrides,
        revision: merged.revision,
        ...(fileError !== undefined ? { fileError } : {}),
      };
    },
  };
};
