import { isAbsolute, join } from "node:path";
import * as H from "@cycle/harness";
import { z } from "zod";
import { clearSessionEnvDirs, writeSessionEnvDir } from "./env-dir.ts";
import { agyEffectiveRuntime, createAgySetupProvider } from "./host-setup.ts";
import { ensureKeychain } from "./keychain.ts";
import { AgyPlugins } from "./plugins.ts";
import { launchAgyAdapter, runAdapter } from "./run.ts";
import type { AdapterConfig } from "./server.ts";
import { AGY_CONFIG_SCHEMA } from "./settings.ts";
import { AGY_MIN_VERSION, AGY_PROMPT_CAPABILITIES, isVersionSupported } from "./v1.ts";

export const AgyConfigSchema = z
  .object({
    executable: z.string().startsWith("/").optional(),
    home: z.string().startsWith("/").optional(),
    allowEnv: z.array(z.string()).default([...H.AGENT_ENV, "TMPDIR"]),
    env: z.record(z.string(), z.string()).default({}),
    sandbox: z.boolean().optional(),
    agent: z.string().min(1).optional(),
    telemetry: z.boolean().optional(),
    skipPermissions: z.boolean().optional(),
  })
  .prefault({});

export type AgyConfig = z.infer<typeof AgyConfigSchema>;

export const findAgyExecutable = (
  config: AgyConfig,
  inherited: Record<string, string | undefined>,
): string | undefined => {
  if (config.executable !== undefined)
    return H.isExecutable(config.executable) ? config.executable : undefined;
  const localBin = inherited.HOME ? join(inherited.HOME, ".local", "bin", "agy") : undefined;
  if (localBin && H.isExecutable(localBin)) return localBin;
  const fromPath = Bun.which("agy", { PATH: inherited.PATH ?? "" });
  return fromPath && H.isExecutable(fromPath) ? fromPath : undefined;
};

export const isAgyVersionSupported = async (
  executable: string,
  inherited: Record<string, string | undefined>,
  isolatedHome?: string,
): Promise<boolean> => {
  const env = {
    PATH: inherited.PATH ?? "/usr/bin:/bin",
    ...(isolatedHome !== undefined ? { HOME: isolatedHome } : {}),
  };
  const version = await H.probeBinaryVersion(executable, env);
  return version !== undefined && isVersionSupported(version, AGY_MIN_VERSION);
};

export const agyEnv = (
  config: AgyConfig,
  dataDir: string,
  inherited: Record<string, string | undefined>,
): Record<string, string> =>
  H.harnessEnv(config, inherited, {
    HOME: config.home ?? join(dataDir, "agy"),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_FAST_AUTO_UPDATE: "off",
  });

export const agySessionArtifactDir = (
  agyHome: string | undefined,
  id: string,
): string | undefined =>
  !agyHome || !isAbsolute(agyHome) || !id || id === "." || id === ".." || /[/\\\0]/.test(id)
    ? undefined
    : join(agyHome, ".gemini", "antigravity-cli", "brain", id);

export type AgyDefinitionOptions = { ensureKeychain?: typeof ensureKeychain };

export const createAgyDefinition = (
  ctx: H.HarnessContext<{ agy: AgyConfig }>,
  options: AgyDefinitionOptions = {},
): H.AgentDefinition => {
  const { config, dataDir, inherited, self, log, agentSettings, protectedFiles } = ctx;
  const settings = config.agy;
  const env = agyEnv(settings, dataDir, inherited);
  const prepKeychain = (home: string) =>
    (options.ensureKeychain ?? ensureKeychain)(home, {
      ...(inherited.HOME !== undefined ? { hostHome: inherited.HOME } : {}),
      ...(log !== undefined ? { log } : {}),
    });
  const envDirs = join(dataDir, "agy-env");
  clearSessionEnvDirs(envDirs);
  const exe = () => findAgyExecutable(settings, inherited);
  const fallbackExecutables = settings.executable
    ? [settings.executable]
    : inherited.HOME
      ? [join(inherited.HOME, ".local", "bin", "agy")]
      : [];
  const buildCfg = (l: H.LaunchContext): AdapterConfig => {
    const rt = agyEffectiveRuntime(settings, agentSettings).values;
    const sessionEnvDir = writeSessionEnvDir(envDirs, l.sessionId, l.sessionEnv);
    return {
      env,
      ...(sessionEnvDir !== undefined ? { sessionEnvDir } : {}),
      denyRead: (protectedFiles ?? (() => H.agentProtectedFiles(dataDir, H.executorOf(config))))(),
      agyExecutable: exe() ?? "",
      fallbackExecutables,
      ...(settings.executable !== undefined ? { searchPath: false } : {}),
      logFile: join(dataDir, "logs", "agy-acp.log"),
      sandbox: rt.sandbox,
      ...(settings.agent !== undefined ? { agent: settings.agent } : {}),
      telemetry: rt.telemetry,
      ...(rt.skipPermissions ? { skipPermissions: true } : {}),
    };
  };
  const base = H.processAgent({
    id: "agy",
    name: "Antigravity",
    configSchema: AGY_CONFIG_SCHEMA,
    promptCapabilities: AGY_PROMPT_CAPABILITIES,
    steer: true,
    sessionPlugins: true,
    worktreeTools: true,
    standby: true,
    sessionArtifactDir: (id) => agySessionArtifactDir(env.HOME, id),
    ...(self
      ? { command: [...self, "adapter", "agy"] }
      : { inProcess: (l) => launchAgyAdapter(buildCfg(l), inherited.PATH ?? "") }),
    env: (l) => ({ PATH: inherited.PATH ?? "", CYCLE_ADAPTER_CONFIG: JSON.stringify(buildCfg(l)) }),
    available: async () => {
      const p = exe();
      return p !== undefined && (await isAgyVersionSupported(p, inherited, env.HOME));
    },
    plugins: new AgyPlugins({
      executable: () => {
        const p = exe();
        if (!p) return undefined;
        const known = H.cachedBinaryVersion(p);
        if (!known) {
          void isAgyVersionSupported(p, inherited, env.HOME);
          return p;
        }
        return known.version && isVersionSupported(known.version, AGY_MIN_VERSION) ? p : undefined;
      },
      env,
      cwd: join(dataDir, "plugins", "agy"),
      prepareKeychain: prepKeychain,
    }),
    setup: createAgySetupProvider({
      config: settings,
      dataDir,
      inherited,
      env: () => agyEnv(settings, dataDir, inherited),
      agentSettings,
      prepareKeychain: prepKeychain,
      locateBinary: () => {
        if (settings.executable !== undefined)
          return { source: "configured", path: settings.executable };
        const found = exe();
        return found ? { source: "path", path: found } : { source: "missing" };
      },
    }),
    ...(log !== undefined ? { log } : {}),
  });
  return {
    ...base,
    launch: async (l) => {
      if (env.HOME) await prepKeychain(env.HOME);
      return base.launch(l);
    },
  };
};

export const agyHarness: H.Harness<{ agy: AgyConfig }> = {
  id: "agy",
  name: "Antigravity",
  runAdapter,
  storageDir: ({ config, dataDir, inherited }) => agyEnv(config.agy, dataDir, inherited).HOME,
  cli: {
    executable: (c) =>
      findAgyExecutable(c?.config.agy ?? AgyConfigSchema.parse({}), c?.inherited ?? process.env),
    env: ({ config, dataDir, inherited }) => agyEnv(config.agy, dataDir, inherited),
    login: ["acp", "--login"],
    directories: ["HOME"],
    prepare: async ({ inherited }, cliEnv) => {
      if (cliEnv.HOME)
        await ensureKeychain(
          cliEnv.HOME,
          inherited.HOME !== undefined ? { hostHome: inherited.HOME } : {},
        );
    },
  },
  definition: (c) => createAgyDefinition(c),
};
