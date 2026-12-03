import { join } from "node:path";
import * as H from "@cycle/harness";
import { z } from "zod";
import { nativeBinary } from "./binary.ts";
import { createCodexSetupProvider } from "./host-setup.ts";
import { CodexPlugins } from "./plugins.ts";
import { CODEX_FIXED_ARGS, CODEX_PROMPT_CAPABILITIES } from "./protocol.ts";
import { type LaunchCodexConfig, launchCodexAdapter, runAdapter } from "./run.ts";
import { configSchema } from "./settings.ts";

export const CodexConfigSchema = z
  .object({
    configDir: z.string().startsWith("/").optional(),
    executable: z.string().startsWith("/").optional(),
    allowEnv: z.array(z.string()).default(H.HOST_HOME_AGENT_ENV),
    env: z.record(z.string(), z.string()).default({}),
  })
  .prefault({});
export type CodexConfig = z.infer<typeof CodexConfigSchema>;

export const codexEnv = (
  config: CodexConfig,
  dataDir: string,
  inherited: Record<string, string | undefined>,
): Record<string, string> => {
  const env = H.harnessEnv(config, inherited);
  env.CODEX_HOME = config.configDir ?? join(dataDir, "codex");
  if (!env.HOME) env.HOME = env.CODEX_HOME;
  return env;
};

const keychainIfMadeUp = (env: Record<string, string>) => {
  if (env.HOME === env.CODEX_HOME) H.ensureHomeKeychain(env.HOME);
};
const sourceBinary = () => {
  try {
    return nativeBinary();
  } catch {
    return undefined;
  }
};

export const codexHarness: H.Harness<{ codex: CodexConfig }> = {
  id: "codex",
  name: "Codex",
  binary: "codex",
  companions: ["codex-code-mode-host"],
  runAdapter: () => runAdapter(H.shippedExecutable("codex")),
  storageDir: ({ config, dataDir, inherited }) =>
    codexEnv(config.codex, dataDir, inherited).CODEX_HOME,
  cli: {
    executable: () =>
      H.shippedExecutable("codex") ?? sourceBinary() ?? Bun.which("codex") ?? undefined,
    env: ({ config, dataDir, inherited }) => codexEnv(config.codex, dataDir, inherited),
    args: [...CODEX_FIXED_ARGS],
    login: ["login"],
    directories: ["CODEX_HOME"],
    prepare: async (_ctx, env) => keychainIfMadeUp(env),
  },
  definition: ({ config, dataDir, inherited, self, log, providers, protectedFiles }) => {
    const settings = config.codex;
    const env = codexEnv(settings, dataDir, inherited);
    keychainIfMadeUp(env);
    const exe = () => settings.executable ?? H.shippedExecutable("codex") ?? sourceBinary();
    const buildCfg = ({
      sessionEnv,
    }: {
      sessionEnv: Record<string, string>;
    }): LaunchCodexConfig => {
      const own = providers?.adapterConfig();
      return {
        env,
        sessionEnv,
        denyRead: (
          protectedFiles ?? (() => H.agentProtectedFiles(dataDir, H.executorOf(config)))
        )(),
        ...(settings.executable !== undefined ? { codexExecutable: settings.executable } : {}),
        ...(own !== undefined ? { providers: own } : {}),
      };
    };
    return H.processAgent({
      id: "codex",
      name: "Codex",
      configSchema,
      promptCapabilities: CODEX_PROMPT_CAPABILITIES,
      steer: true,
      sessionPlugins: true,
      worktreeTools: true,
      ...(providers ? { providerModels: () => providers.models() } : {}),
      ...(self
        ? { command: [...self, "adapter", "codex"] }
        : { inProcess: (c) => launchCodexAdapter(buildCfg(c), H.shippedExecutable("codex")) }),
      env: (c) => ({
        PATH: inherited.PATH ?? "",
        CYCLE_ADAPTER_CONFIG: JSON.stringify(buildCfg(c)),
      }),
      plugins: new CodexPlugins({
        executable: exe,
        args: CODEX_FIXED_ARGS,
        env: { PATH: inherited.PATH ?? "", ...env },
        cwd: join(dataDir, "plugins", "codex"),
      }),
      available: () => {
        const p = exe();
        return p !== undefined && H.isExecutable(p);
      },
      setup: createCodexSetupProvider({
        config: settings,
        dataDir,
        inherited,
        env: () => codexEnv(settings, dataDir, inherited),
        locateBinary: () => {
          if (settings.executable !== undefined)
            return { source: "configured", path: settings.executable };
          const p = exe();
          return p ? { source: "builtin", path: p } : { source: "missing" };
        },
      }),
      ...(log ? { log } : {}),
    });
  },
};
