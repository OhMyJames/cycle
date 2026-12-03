import { dirname, join } from "node:path";

export const APP_NAME = "Cycle";
export const BUNDLE_ID = "dev.cycle.app";
export const MAC_BUNDLE = `${APP_NAME}.app`;

export const BUILD_FILE = "build.json";
export const DAEMON_BIN = "bin/cycle";
export const AGENT_BINS = ["bin/claude", "bin/codex", "bin/codex-code-mode-host"] as const;
export const DIST_DIR = "dist";
export const MAIN = `${DIST_DIR}/main.mjs`;

export const bundledDaemonDir = (here: string): string => join(here, "..", dirname(DAEMON_BIN));

export const daemonCommand = (options: {
  here: string;
  env: Record<string, string | undefined>;
  platform: string;
  arch: string;
  exists: (path: string) => boolean;
  managedDir: string;
}): string[] => {
  const { here, env, exists } = options;
  const appDir = join(here, "..");
  if (exists(join(appDir, BUILD_FILE))) {
    const bundled = join(appDir, DAEMON_BIN);
    if (!exists(bundled)) throw new Error(`The app is missing its daemon: ${bundled}`);
    for (const bin of AGENT_BINS) {
      if (!exists(join(appDir, bin)))
        throw new Error(`The app is missing an agent's binary: ${join(appDir, bin)}`);
    }
    return [join(options.managedDir, "cycle")];
  }
  if (env.CYCLE_DAEMON_BIN !== undefined) return [env.CYCLE_DAEMON_BIN];
  const built = join(here, `../../daemon/dist/cycle-${options.platform}-${options.arch}/cycle`);
  if (exists(built)) return [built];
  return [env.CYCLE_BUN ?? "bun", env.CYCLE_DAEMON_MAIN ?? join(here, "../../daemon/src/main.ts")];
};

export const loginShellPath = async (
  shell: string | undefined,
  run: (shell: string, args: string[], timeoutMs: number) => Promise<string>,
): Promise<string | undefined> => {
  if (shell === undefined || shell === "") return undefined;
  try {
    const out = await run(shell, ["-ilc", 'printf "__CYCLE_PATH__%s__CYCLE_PATH__" "$PATH"'], 3000);
    return /__CYCLE_PATH__(.*?)__CYCLE_PATH__/s.exec(out)?.[1] || undefined;
  } catch {
    return undefined;
  }
};
