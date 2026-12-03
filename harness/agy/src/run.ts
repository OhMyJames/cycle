import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { type AgentTarget, isExecutable } from "@cycle/harness";
import {
  connectInProcessAdapter,
  exitAfterFlush,
  readAdapterConfig,
  serveAcpStdio,
} from "@cycle/harness/adapter";
import { createAdapter } from "./agent.ts";
import { logFileFor, pruneLogs } from "./logs.ts";
import type { AdapterConfig } from "./server.ts";

let inProcessSeq = 0;

/** The `agy` to run: the one resolved by the daemon, then its fallbacks, then `PATH` unless one was configured. */
export const resolveExecutable = (
  config: AdapterConfig,
  path: string = process.env.PATH ?? "",
): string | undefined => {
  if (config.agyExecutable && isExecutable(config.agyExecutable)) return config.agyExecutable;
  for (const candidate of config.fallbackExecutables ?? []) {
    if (isExecutable(candidate)) return candidate;
  }
  if (config.searchPath === false) return undefined;
  const fromPath = Bun.which("agy", { PATH: path });
  return fromPath && isExecutable(fromPath) ? fromPath : undefined;
};

export const launchAgyAdapter = (
  config: AdapterConfig,
  path: string = process.env.PATH ?? "",
): Promise<AgentTarget> =>
  connectInProcessAdapter(async (onServerExit) => {
    if (!config.env.HOME) throw new Error("HOME is required for agy");
    const agyExecutable = resolveExecutable(config, path);
    if (!agyExecutable) throw new Error("agy binary not found");
    await mkdir(config.env.HOME, { recursive: true, mode: 0o700 });
    const logFile = config.logFile
      ? logFileFor(config.logFile, process.pid, ++inProcessSeq)
      : undefined;
    if (config.logFile && logFile) {
      await mkdir(dirname(config.logFile), { recursive: true, mode: 0o700 });
      pruneLogs(config.logFile, { current: logFile });
    }
    return createAdapter({
      ...config,
      ...(logFile !== undefined ? { logFile } : {}),
      agyExecutable,
      onServerExit,
    });
  });

export async function runAdapter() {
  const config = readAdapterConfig<AdapterConfig>();
  if (!config.env.HOME) throw new Error("HOME is required for agy");
  const agyExecutable = resolveExecutable(config);
  if (!agyExecutable) throw new Error("agy binary not found");
  await mkdir(config.env.HOME, { recursive: true, mode: 0o700 });
  // Each adapter's frontend has its own log (`agy-acp.<pid>.log`), and the logs of earlier runs are cleared away.
  const logFile = config.logFile ? logFileFor(config.logFile) : undefined;
  if (config.logFile && logFile) {
    await mkdir(dirname(config.logFile), { recursive: true, mode: 0o700 });
    pruneLogs(config.logFile, { current: logFile });
  }
  const adapter = createAdapter({
    ...config,
    ...(logFile !== undefined ? { logFile } : {}),
    agyExecutable,
    onServerExit: () => exitAfterFlush(1, 200),
  });
  await serveAcpStdio(adapter.app, { close: () => adapter.close() });
}
