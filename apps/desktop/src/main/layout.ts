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

export const daemonCommand = (o: {
  here: string;
  env: Record<string, string | undefined>;
  platform: string;
  arch: string;
  exists: (path: string) => boolean;
  managedDir: string;
}): string[] => {
  const appDir = join(o.here, "..");
  if (o.exists(join(appDir, BUILD_FILE))) {
    const bundled = join(appDir, DAEMON_BIN);
    if (!o.exists(bundled)) throw new Error(`The app is missing its daemon: ${bundled}`);
    for (const bin of AGENT_BINS)
      if (!o.exists(join(appDir, bin)))
        throw new Error(`The app is missing an agent's binary: ${join(appDir, bin)}`);
    return [join(o.managedDir, "cycle")];
  }
  if (o.env.CYCLE_DAEMON_BIN !== undefined) return [o.env.CYCLE_DAEMON_BIN];
  const built = join(o.here, `../../daemon/dist/cycle-${o.platform}-${o.arch}/cycle`);
  return o.exists(built)
    ? [built]
    : [
        o.env.CYCLE_BUN ?? "bun",
        o.env.CYCLE_DAEMON_MAIN ?? join(o.here, "../../daemon/src/main.ts"),
      ];
};

export const loginShellPath = async (
  shell: string | undefined,
  run: (shell: string, args: string[], timeoutMs: number) => Promise<string>,
): Promise<string | undefined> => {
  if (!shell) return undefined;
  try {
    const out = await run(shell, ["-ilc", 'printf "__CYCLE_PATH__%s__CYCLE_PATH__" "$PATH"'], 3000);
    return /__CYCLE_PATH__(.*?)__CYCLE_PATH__/s.exec(out)?.[1] || undefined;
  } catch {
    return undefined;
  }
};
