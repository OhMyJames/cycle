import * as H from "@cycle/harness";
import { type AgentAuthMethod, META, type RuntimeProperty } from "@cycle/protocol";
import type { ClaudeConfig } from "./harness.ts";
export const CLAUDE_RUNTIME_DEFAULTS = { warmStart: true, maxWarm: 3, progressSummaries: true };
export const CLAUDE_RUNTIME_SCHEMA: Record<string, RuntimeProperty> = {
  warmStart: {
    type: "boolean",
    title: "Warm start",
    description:
      "Start a Claude process when a new session is created so slash commands appear before the first message.",
    default: true,
    _meta: { [META.applyScope]: "immediate" },
  },
  maxWarm: {
    type: "integer",
    title: "Max warm processes",
    description: "Maximum number of unprompted sessions kept warm before the oldest is reclaimed.",
    minimum: 1,
    maximum: 10,
    default: 3,
    _meta: {
      [META.applyScope]: "immediate",
      [META.enabledWhen]: { key: "warmStart", equals: true },
    },
  },
  progressSummaries: {
    type: "boolean",
    title: "Sub-agent progress summaries",
    description: "Ask Claude for short model-written progress lines for running sub-agents.",
    default: true,
    _meta: { [META.applyScope]: "next_idle_restart" },
  },
};
export const claudeEffectiveRuntime = (
  config: ClaudeConfig,
  settings?: H.AgentRuntimeSettingsReader,
) => {
  const fromConfig = {
    warmStart: config.warmStart,
    maxWarm: Math.min(10, Math.max(1, config.maxWarm)),
    progressSummaries: config.progressSummaries,
  };
  return settings
    ? settings.effective("claude", CLAUDE_RUNTIME_DEFAULTS, fromConfig)
    : { values: fromConfig, overrides: [] as string[], revision: 0 };
};
const CLAUDE_AUTH_ENV_NAMES =
  "ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY".split(
    " ",
  );
const mapAuthMethod = (raw: unknown, provider: unknown): AgentAuthMethod => {
  const [v, p] = [
    typeof raw === "string" ? raw.toLowerCase() : "",
    typeof provider === "string" ? provider.toLowerCase() : "",
  ];
  if (v === "none" || !v) return "none";
  if (v === "api_key" || v === "apikey") return "api_key";
  if (v === "oauth_token") return "oauth_token";
  if (v === "third_party" || p === "bedrock" || p === "vertex" || p === "foundry")
    return "third_party";
  return ["claudeai", "claude.ai", "oauth", "subscription", "firstparty"].includes(v)
    ? "subscription"
    : "unknown";
};
export type ClaudeSetupOptions = {
  config: ClaudeConfig;
  dataDir: string;
  inherited: Record<string, string | undefined>;
  env: () => Record<string, string>;
  locateBinary: H.LocateBinary;
  runCommand?: H.AgentSetupRunCommand;
  startCodeAuth?: H.StartCliCodeAuth;
  timeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => number;
};
export const CLAUDE_AUTH_URL_RE =
  /https:\/\/(?:claude\.com|claude\.ai|platform\.claude\.com)\/[^\s"'<>]+/;
export const createClaudeSetupProvider = (options: ClaudeSetupOptions): H.AgentSetupProvider => {
  const [startCodeAuth, timeoutMs] = [
    options.startCodeAuth ?? H.startCliCodeAuth,
    options.timeoutMs ?? 8000,
  ];
  return H.createSetupProvider({
    ...options,
    agentId: "claude",
    binaryLabel: "Claude",
    resolvedDataDir: () => options.env().CLAUDE_CONFIG_DIR,
    authEnvNames: CLAUDE_AUTH_ENV_NAMES,
    timeoutMs,
    signInModes: [{ mode: "code", requiresLocalLoopback: false }],
    runtimeSchema: CLAUDE_RUNTIME_SCHEMA,
    effectiveRuntime: (s) => claudeEffectiveRuntime(options.config, s),
    probeAuth: async ({ executable, env: getEnv, run, via }) => {
      const env = getEnv();
      H.ensurePrivateDir(env.CLAUDE_CONFIG_DIR);
      const res = await run([executable, "auth", "status", "--json"], { env, timeoutMs });
      if (res.timedOut) return H.unknownAuth("", via, true);
      const parsed = H.parseJson(res.stdout.trim());
      if (!H.isJsonObject(parsed) || typeof parsed.loggedIn !== "boolean")
        return H.unknownAuth(`${res.stdout}\n${res.stderr}`, via);
      if (!parsed.loggedIn) return { state: "signed_out", method: "none", ...via };
      return {
        state: "signed_in",
        method: mapAuthMethod(parsed.authMethod, parsed.apiProvider),
        ...via,
        ...H.compactAccount({
          email: parsed.email,
          organization: parsed.organization ?? parsed.orgName,
          plan: parsed.subscriptionType,
          ...(() => {
            const exp =
              H.parseTimestampMs(parsed.loginExpiresAt) ?? H.parseTimestampMs(parsed.expiresAt);
            return exp !== undefined ? { expiresAt: exp } : {};
          })(),
        }),
      };
    },
    startAuth: async ({ mode, signal, requireBinary, env: getEnv }) => {
      if (mode !== "code")
        throw new H.AgentAuthDriverError("process_failed", `Unsupported Claude auth mode: ${mode}`);
      const [executable, env] = [await requireBinary(), getEnv()];
      H.ensurePrivateDir(env.CLAUDE_CONFIG_DIR);
      return startCodeAuth({
        command: [executable, "auth", "login", "--claudeai"],
        env,
        urlPattern: CLAUDE_AUTH_URL_RE,
        startTimeoutMs: Math.max(timeoutMs, 15_000),
        signal,
      });
    },
    logout: async ({ requireBinary, env: getEnv, run, invalidate }) => {
      const [executable, env] = [await requireBinary(), getEnv()];
      H.ensurePrivateDir(env.CLAUDE_CONFIG_DIR);
      const res = await run([executable, "auth", "logout"], { env, timeoutMs });
      invalidate();
      if (res.timedOut) throw new H.AgentAuthDriverError("timeout", "Claude logout timed out");
      if (res.exitCode !== 0)
        throw new H.AgentAuthDriverError("process_failed", "Claude logout failed");
    },
  });
};
