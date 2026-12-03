import { join } from "node:path";
import {
  AgentAuthDriverError,
  type AgentAuthProbeResult,
  type AgentRuntimeSettingsReader,
  type AgentSetupProvider,
  type AgentSetupRunCommand,
  AUTH_CACHE_TTL_MS,
  authCache,
  binaryProber,
  dataDirDiagnostics,
  detectViaEnv,
  ensurePrivateDir,
  isolatedEnv,
  type LocateBinary,
  loginCommandFor,
  NETWORK_ERROR_RE,
  nonEmptyString,
  parseTimestampMs,
  runIsolatedCommand,
  type StartCliCodeAuth,
  startCliCodeAuth,
} from "@cycle/harness";
import {
  type AgentAccountInfo,
  type AgentAuthMethod,
  META,
  type RuntimeProperty,
} from "@cycle/protocol";
import type { ClaudeConfig } from "./harness.ts";

export const CLAUDE_RUNTIME_DEFAULTS = {
  warmStart: true,
  maxWarm: 3,
  progressSummaries: true,
};

export const CLAUDE_RUNTIME_SCHEMA: Record<string, RuntimeProperty> = {
  warmStart: {
    type: "boolean",
    title: "Warm start",
    description:
      "Start a Claude process when a new session is created so slash commands appear before the first message.",
    default: CLAUDE_RUNTIME_DEFAULTS.warmStart,
    _meta: { [META.applyScope]: "immediate" },
  },
  maxWarm: {
    type: "integer",
    title: "Max warm processes",
    description: "Maximum number of unprompted sessions kept warm before the oldest is reclaimed.",
    minimum: 1,
    maximum: 10,
    default: CLAUDE_RUNTIME_DEFAULTS.maxWarm,
    _meta: {
      [META.applyScope]: "immediate",
      [META.enabledWhen]: { key: "warmStart", equals: true },
    },
  },
  progressSummaries: {
    type: "boolean",
    title: "Sub-agent progress summaries",
    description: "Ask Claude for short model-written progress lines for running sub-agents.",
    default: CLAUDE_RUNTIME_DEFAULTS.progressSummaries,
    _meta: { [META.applyScope]: "next_idle_restart" },
  },
};

export const claudeEffectiveRuntime = (
  config: ClaudeConfig,
  settings?: AgentRuntimeSettingsReader,
) => {
  const fromConfig = {
    warmStart: config.warmStart,
    maxWarm: Math.min(10, Math.max(1, config.maxWarm)),
    progressSummaries: config.progressSummaries,
  };
  return settings !== undefined
    ? settings.effective("claude", CLAUDE_RUNTIME_DEFAULTS, fromConfig)
    : { values: fromConfig, overrides: [] as string[], revision: 0 };
};

const CLAUDE_AUTH_ENV_NAMES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

const mapClaudeAuthMethod = (raw: unknown, apiProvider: unknown): AgentAuthMethod => {
  const value = typeof raw === "string" ? raw.toLowerCase() : "";
  const provider = typeof apiProvider === "string" ? apiProvider.toLowerCase() : "";
  if (value === "none" || value === "") return "none";
  if (value === "api_key" || value === "apikey") return "api_key";
  if (value === "oauth_token") return "oauth_token";
  if (
    value === "third_party" ||
    provider === "bedrock" ||
    provider === "vertex" ||
    provider === "foundry"
  ) {
    return "third_party";
  }
  if (
    value === "claudeai" ||
    value === "claude.ai" ||
    value === "oauth" ||
    value === "subscription" ||
    value === "firstparty"
  ) {
    return "subscription";
  }
  return "unknown";
};

export type ClaudeSetupOptions = {
  config: ClaudeConfig;
  dataDir: string;
  inherited: Record<string, string | undefined>;
  env: () => Record<string, string>;
  locateBinary: LocateBinary;
  runCommand?: AgentSetupRunCommand;
  startCodeAuth?: StartCliCodeAuth;
  timeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => number;
};

export const CLAUDE_AUTH_URL_RE =
  /https:\/\/(?:claude\.com|claude\.ai|platform\.claude\.com)\/[^\s"'<>]+/;

export const createClaudeSetupProvider = (options: ClaudeSetupOptions): AgentSetupProvider => {
  const run = options.runCommand ?? runIsolatedCommand;
  const startCodeAuth = options.startCodeAuth ?? startCliCodeAuth;
  const timeoutMs = options.timeoutMs ?? 8000;
  const cache = authCache(options.cacheTtlMs ?? AUTH_CACHE_TTL_MS, options.now ?? Date.now);
  const minimalEnv = isolatedEnv(options.inherited, options.env);
  const probeBinary = binaryProber(options.locateBinary, minimalEnv, run);
  const viaEnv = detectViaEnv(
    CLAUDE_AUTH_ENV_NAMES,
    options.config.env,
    options.config.allowEnv,
    options.inherited,
  );
  const via = viaEnv !== undefined ? { viaEnv } : {};

  /** A usable binary or the `binary_unavailable` driver error. */
  const requireBinary = async (): Promise<string> => {
    const binary = await probeBinary();
    if (binary.problem !== undefined || !binary.path) {
      throw new AgentAuthDriverError("binary_unavailable", "Claude binary is unavailable");
    }
    return binary.path;
  };

  const probeAuth = async (executable: string): Promise<AgentAuthProbeResult> => {
    const env = minimalEnv();
    ensurePrivateDir(env.CLAUDE_CONFIG_DIR);
    const result = await run([executable, "auth", "status", "--json"], { env, timeoutMs });
    if (result.timedOut) {
      return { state: "auth_unknown", unknownReason: "timeout", method: "unknown", ...via };
    }

    let parsed: Record<string, unknown> | undefined;
    try {
      const candidate = JSON.parse(result.stdout.trim());
      if (typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }

    if (!parsed || typeof parsed.loggedIn !== "boolean") {
      const combined = `${result.stdout}\n${result.stderr}`;
      return {
        state: "auth_unknown",
        unknownReason: NETWORK_ERROR_RE.test(combined) ? "network_error" : "probe_failed",
        method: "unknown",
        ...via,
      };
    }

    if (!parsed.loggedIn) return { state: "signed_out", method: "none", ...via };

    const method = mapClaudeAuthMethod(parsed.authMethod, parsed.apiProvider);
    const email = nonEmptyString(parsed.email);
    const organization = nonEmptyString(parsed.organization) ?? nonEmptyString(parsed.orgName);
    const plan = nonEmptyString(parsed.subscriptionType);
    const expiresAt = parseTimestampMs(parsed.loginExpiresAt) ?? parseTimestampMs(parsed.expiresAt);
    const account: AgentAccountInfo = {
      ...(email !== undefined ? { email } : {}),
      ...(organization !== undefined ? { organization } : {}),
      ...(plan !== undefined ? { plan } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };

    return {
      state: "signed_in",
      method,
      ...via,
      ...(Object.keys(account).length > 0 ? { account } : {}),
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
    loginCommand: loginCommandFor("claude", options.dataDir),
    authDriver: {
      start: async (mode, signal) => {
        if (mode !== "code") {
          throw new AgentAuthDriverError("process_failed", `Unsupported Claude auth mode: ${mode}`);
        }
        const executable = await requireBinary();
        const env = minimalEnv();
        ensurePrivateDir(env.CLAUDE_CONFIG_DIR);
        return startCodeAuth({
          command: [executable, "auth", "login", "--claudeai"],
          env,
          urlPattern: CLAUDE_AUTH_URL_RE,
          startTimeoutMs: Math.max(timeoutMs, 15_000),
          signal,
        });
      },
      logout: async () => {
        const executable = await requireBinary();
        const env = minimalEnv();
        ensurePrivateDir(env.CLAUDE_CONFIG_DIR);
        const result = await run([executable, "auth", "logout"], { env, timeoutMs });
        cache.invalidate();
        if (result.timedOut) {
          throw new AgentAuthDriverError("timeout", "Claude logout timed out");
        }
        if (result.exitCode !== 0) {
          throw new AgentAuthDriverError("process_failed", "Claude logout failed");
        }
      },
      invalidateCache: cache.invalidate,
    },
    diagnostics: () => ({
      ...dataDirDiagnostics(options.env().CLAUDE_CONFIG_DIR, join(options.dataDir, "claude")),
      allowEnv: [...options.config.allowEnv],
      envNames: Object.keys(options.config.env).sort(),
    }),
    runtimeSchema: CLAUDE_RUNTIME_SCHEMA,
    runtimeSnapshot: (settings) => {
      const merged = claudeEffectiveRuntime(options.config, settings);
      const fileError = settings?.fileError();
      return {
        schemaVersion: 1,
        schema: { type: "object", properties: CLAUDE_RUNTIME_SCHEMA },
        values: merged.values,
        overrides: merged.overrides,
        revision: merged.revision,
        ...(fileError !== undefined ? { fileError } : {}),
      };
    },
  };
};
