import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  agentProtectedFiles,
  ensureHomeKeychain,
  executorOf,
  type Harness,
  HOST_HOME_AGENT_ENV,
  harnessEnv,
  hasSecrets as hasHostSecrets,
  processAgent,
  shippedExecutable,
} from "@cycle/harness";
import { META } from "@cycle/protocol";
import { z } from "zod";
import { type AdapterConfig, CLAUDE_PROMPT_CAPABILITIES } from "./agent.ts";
import { sdkBundledClaude } from "./binary.ts";

export { sdkBundledClaude };

import {
  CLAUDE_ADVISORS,
  CLAUDE_EFFORT_LEVELS,
  CLAUDE_MODELS,
  CLAUDE_PERMISSION_MODES,
  DEFAULT_PERMISSION_MODE,
} from "./config-options.ts";
import { clearSessionEnvFiles, writeSessionEnvFile } from "./env-file.ts";
import { claudeEffectiveRuntime, createClaudeSetupProvider } from "./host-setup.ts";
import { ClaudePlugins } from "./plugins.ts";
import { launchClaudeAdapter, runAdapter } from "./run.ts";

export const ClaudeConfigSchema = z
  .object({
    configDir: z.string().optional(),
    allowEnv: z.array(z.string()).default(HOST_HOME_AGENT_ENV),
    env: z.record(z.string(), z.string()).default({}),
    warmStart: z.boolean().default(true),
    maxWarm: z.number().int().min(1).default(3),
    progressSummaries: z.boolean().default(true),
  })
  .default({
    allowEnv: HOST_HOME_AGENT_ENV,
    env: {},
    warmStart: true,
    maxWarm: 3,
    progressSummaries: true,
  });

export type ClaudeConfig = z.infer<typeof ClaudeConfigSchema>;

const BINARY = "claude";
const claudeExecutable = () => shippedExecutable(BINARY);

export const locateClaudeBinary = ():
  | { source: "builtin"; path: string }
  | { source: "missing" } => {
  const shipped = claudeExecutable();
  if (shipped !== undefined) {
    return existsSync(shipped) ? { source: "builtin", path: shipped } : { source: "missing" };
  }
  const bundled = sdkBundledClaude();
  return bundled !== undefined && existsSync(bundled)
    ? { source: "builtin", path: bundled }
    : { source: "missing" };
};

export const CLAUDE_NEW_SESSION = { model: "sonnet", effort: "medium", advisor: "opus" } as const;

export const CLAUDE_CONFIG_SCHEMA = {
  type: "object",
  properties: {
    mode: {
      type: "string",
      title: "Permission mode",
      oneOf: CLAUDE_PERMISSION_MODES.map((m) => ({
        const: m.value,
        title: m.name,
        description: m.description,
        ...("_meta" in m ? { _meta: m._meta } : {}),
      })),
      default: DEFAULT_PERMISSION_MODE,
    },
    model: {
      type: "string",
      title: "Model",
      oneOf: CLAUDE_MODELS.map((m) => ({
        const: m.value,
        title: m.name,
        ...(m.description !== undefined ? { description: m.description } : {}),
      })),
      _meta: { [META.open]: true },
      default: CLAUDE_NEW_SESSION.model,
    },
    effort: {
      type: "string",
      title: "Effort",
      oneOf: CLAUDE_EFFORT_LEVELS.map((e) => ({
        const: e.value,
        title: e.name,
        description: e.description,
      })),
      default: CLAUDE_NEW_SESSION.effort,
    },
    advisor: {
      type: "string",
      title: "Advisor",
      description:
        "A stronger model Claude may consult at hard moments. Each consultation reads the whole conversation and is billed at the advisor's rates. An advisor must be at least as capable as the session's model: a Fable session uses only Fable.",
      oneOf: CLAUDE_ADVISORS.map((a) => ({
        const: a.value,
        title: a.name,
        description: a.description,
      })),
      default: CLAUDE_NEW_SESSION.advisor,
      _meta: { [META.composer]: false },
    },
  },
} as const;

export const claudeEnv = (
  config: ClaudeConfig,
  dataDir: string,
  inherited: Record<string, string | undefined>,
): Record<string, string> => {
  const configDir = config.configDir ?? join(dataDir, "claude");
  const merged = harnessEnv(config, inherited, { CLAUDE_CONFIG_DIR: configDir });
  if (!merged.HOME) merged.HOME = merged.CLAUDE_CONFIG_DIR || configDir;
  return merged;
};

const keychainIfMadeUp = (env: Record<string, string>): void => {
  if (env.HOME === env.CLAUDE_CONFIG_DIR) ensureHomeKeychain(env.HOME);
};

export const claudeHarness: Harness<{ claude: ClaudeConfig }> = {
  id: "claude",
  name: "Claude",
  runAdapter,
  binary: BINARY,
  storageDir: ({ config, dataDir, inherited }) =>
    claudeEnv(config.claude, dataDir, inherited).CLAUDE_CONFIG_DIR,
  cli: {
    executable: () => claudeExecutable() ?? sdkBundledClaude() ?? Bun.which("claude") ?? undefined,
    env: ({ config, dataDir, inherited }) => claudeEnv(config.claude, dataDir, inherited),
    login: ["auth", "login"],
    directories: ["CLAUDE_CONFIG_DIR"],
    prepare: async (_context, env) => keychainIfMadeUp(env),
  },
  definition: ({
    config,
    dataDir,
    inherited,
    self,
    log,
    agentSettings,
    protectedFiles,
    hasSecrets,
  }) => {
    keychainIfMadeUp(claudeEnv(config.claude, dataDir, inherited));
    const envFiles = join(dataDir, "claude-env");
    clearSessionEnvFiles(envFiles);
    const buildAdapterConfig = ({
      sessionId,
      sessionEnv,
      loopRole,
    }: {
      sessionId: string;
      sessionEnv: Record<string, string>;
      loopRole?: string | undefined;
    }): AdapterConfig => {
      const runtime = claudeEffectiveRuntime(config.claude, agentSettings).values;
      const sessionEnvFile = writeSessionEnvFile(envFiles, sessionId, sessionEnv);
      const shipped = claudeExecutable();
      return {
        env: claudeEnv(config.claude, dataDir, inherited),
        ...(sessionEnvFile !== undefined ? { sessionEnvFile } : {}),
        denyRead: (protectedFiles ?? (() => agentProtectedFiles(dataDir, executorOf(config))))(),
        sandboxDenied: (
          hasSecrets ?? (() => hasHostSecrets(dataDir) || executorOf(config) !== undefined)
        )(),
        ...(loopRole !== undefined ? { loopRole } : {}),
        warmStart: runtime.warmStart,
        progressSummaries: runtime.progressSummaries,
        ...(shipped !== undefined ? { claudeExecutable: shipped } : {}),
      };
    };
    return processAgent({
      id: "claude",
      name: "Claude",
      configSchema: CLAUDE_CONFIG_SCHEMA,
      newSession: CLAUDE_NEW_SESSION,
      promptCapabilities: CLAUDE_PROMPT_CAPABILITIES,
      steer: true,
      sessionPlugins: true,
      usesLoopRole: true,
      available: () => claudeExecutable() === undefined || existsSync(claudeExecutable() as string),
      maxAhead: () => {
        const runtime = claudeEffectiveRuntime(config.claude, agentSettings).values;
        return runtime.warmStart ? runtime.maxWarm : 0;
      },
      ...(self !== undefined
        ? { command: [...self, "adapter", "claude"] }
        : { inProcess: (ctx) => launchClaudeAdapter(buildAdapterConfig(ctx)) }),
      plugins: new ClaudePlugins({
        executable: claudeExecutable(),
        env: { PATH: inherited.PATH ?? "", ...claudeEnv(config.claude, dataDir, inherited) },
        cwd: join(dataDir, "plugins", "claude"),
      }),
      setup: createClaudeSetupProvider({
        config: config.claude,
        dataDir,
        inherited,
        env: () => claudeEnv(config.claude, dataDir, inherited),
        locateBinary: locateClaudeBinary,
      }),
      ...(log !== undefined ? { log } : {}),
      env: (ctx) => ({
        PATH: inherited.PATH ?? "",
        CYCLE_ADAPTER_CONFIG: JSON.stringify(buildAdapterConfig(ctx)),
      }),
    });
  },
};
