import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import {
  agentProtectedFiles,
  ensureHomeKeychain,
  executorOf,
  type Harness,
  HOST_HOME_AGENT_ENV,
  harnessEnv,
  processAgent,
  shippedExecutable,
} from "@cycle/harness";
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
    allowEnv: z.array(z.string()).default(HOST_HOME_AGENT_ENV),
    env: z.record(z.string(), z.string()).default({}),
  })
  .prefault({});

export type CodexConfig = z.infer<typeof CodexConfigSchema>;

/** What the Codex process is allowed to see, and nothing else: the allowlist, what config.json names, its own home. */
export const codexEnv = (
  config: CodexConfig,
  dataDir: string,
  inherited: Record<string, string | undefined>,
): Record<string, string> => {
  const env = harnessEnv(config, inherited);
  env.CODEX_HOME = config.configDir ?? join(dataDir, "codex");
  // Host HOME is passed through via allowEnv so macOS login.keychain-db and host dev tools (git/gh/ssh) work,
  // while CODEX_HOME + file credential stores keep Codex isolated from ~/.codex (CYC-401).
  // Fall back to CODEX_HOME when no non-empty HOME was inherited or configured.
  if (!env.HOME) env.HOME = env.CODEX_HOME;
  return env;
};

/** When `codexEnv` made HOME up (it is CODEX_HOME), that HOME gets a keychain before Codex or its tools run in it. */
const keychainIfMadeUp = (env: Record<string, string>): void => {
  if (env.HOME === env.CODEX_HOME) ensureHomeKeychain(env.HOME);
};

/** The source checkout's locked native package; absent in the compiled daemon, where the shipped one is used. */
const sourceBinary = () => {
  try {
    return nativeBinary();
  } catch {
    return undefined;
  }
};

export const codexHarness: Harness<{ codex: CodexConfig }> = {
  id: "codex",
  name: "Codex",
  binary: "codex",
  companions: ["codex-code-mode-host"],
  runAdapter: () => runAdapter(shippedExecutable("codex")),
  storageDir: ({ config, dataDir, inherited }) =>
    codexEnv(config.codex, dataDir, inherited).CODEX_HOME,
  cli: {
    executable: () =>
      shippedExecutable("codex") ?? sourceBinary() ?? Bun.which("codex") ?? undefined,
    env: ({ config, dataDir, inherited }) => codexEnv(config.codex, dataDir, inherited),
    // CLI auth and MCP OAuth credentials stay in `$CODEX_HOME` files, never the system keychain.
    args: [...CODEX_FIXED_ARGS],
    login: ["login"],
    directories: ["CODEX_HOME"],
    prepare: async (_context, env) => keychainIfMadeUp(env),
  },
  definition: ({ config, dataDir, inherited, self, log, providers, protectedFiles }) => {
    const settings = config.codex;
    const env = codexEnv(settings, dataDir, inherited);
    keychainIfMadeUp(env);
    const executable = () => settings.executable ?? shippedExecutable("codex") ?? sourceBinary();
    const buildAdapterConfig = ({
      sessionEnv,
    }: {
      sessionEnv: Record<string, string>;
    }): LaunchCodexConfig => {
      const own = providers?.adapterConfig();
      return {
        env,
        sessionEnv,
        denyRead: (protectedFiles ?? (() => agentProtectedFiles(dataDir, executorOf(config))))(),
        ...(settings.executable !== undefined ? { codexExecutable: settings.executable } : {}),
        ...(own !== undefined ? { providers: own } : {}),
      };
    };
    return processAgent({
      id: "codex",
      name: "Codex",
      configSchema,
      promptCapabilities: CODEX_PROMPT_CAPABILITIES,
      steer: true,
      sessionPlugins: true,
      worktreeTools: true,
      ...(providers !== undefined ? { providerModels: () => providers.models() } : {}),
      ...(self !== undefined
        ? { command: [...self, "adapter", "codex"] }
        : {
            inProcess: (ctx) =>
              launchCodexAdapter(buildAdapterConfig(ctx), shippedExecutable("codex")),
          }),
      env: (ctx) => ({
        PATH: inherited.PATH ?? "",
        CYCLE_ADAPTER_CONFIG: JSON.stringify(buildAdapterConfig(ctx)),
      }),
      // Codex's own command line, with the environment a session gets, in a folder that is no project.
      plugins: new CodexPlugins({
        executable,
        args: CODEX_FIXED_ARGS,
        env: { PATH: inherited.PATH ?? "", ...env },
        cwd: join(dataDir, "plugins", "codex"),
      }),
      available: () => {
        const path = executable();
        if (path === undefined) return false;
        try {
          accessSync(path, constants.X_OK);
          return true;
        } catch {
          return false;
        }
      },
      setup: createCodexSetupProvider({
        config: settings,
        dataDir,
        inherited,
        env: () => codexEnv(settings, dataDir, inherited),
        locateBinary: () => {
          // Exactly the binary the session's app-server runs (never one found on PATH, which it does not use).
          if (settings.executable !== undefined) {
            return { source: "configured", path: settings.executable };
          }
          const shipped = executable();
          return shipped !== undefined
            ? { source: "builtin", path: shipped }
            : { source: "missing" };
        },
      }),
      ...(log ? { log } : {}),
    });
  },
};
