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

export const resolveExecutable = (
  config: AdapterConfig,
  path: string = process.env.PATH ?? "",
): string | undefined => {
  if (config.agyExecutable && isExecutable(config.agyExecutable)) return config.agyExecutable;
  for (const c of config.fallbackExecutables ?? []) if (isExecutable(c)) return c;
  if (config.searchPath === false) return undefined;
  const fromPath = Bun.which("agy", { PATH: path });
  return fromPath && isExecutable(fromPath) ? fromPath : undefined;
};

const prepareConfig = async (
  config: AdapterConfig,
  path: string,
  onServerExit: () => void,
  seq?: number,
): Promise<AdapterConfig> => {
  if (!config.env.HOME) throw new Error("HOME is required for agy");
  const agyExecutable = resolveExecutable(config, path);
  if (!agyExecutable) throw new Error("agy binary not found");
  await mkdir(config.env.HOME, { recursive: true, mode: 0o700 });
  const logFile = config.logFile ? logFileFor(config.logFile, process.pid, seq) : undefined;
  if (config.logFile && logFile) {
    await mkdir(dirname(config.logFile), { recursive: true, mode: 0o700 });
    pruneLogs(config.logFile, { current: logFile });
  }
  return { ...config, ...(logFile !== undefined ? { logFile } : {}), agyExecutable, onServerExit };
};

export const launchAgyAdapter = (
  config: AdapterConfig,
  path: string = process.env.PATH ?? "",
): Promise<AgentTarget> =>
  connectInProcessAdapter(async (onServerExit) =>
    createAdapter(await prepareConfig(config, path, onServerExit, ++inProcessSeq)),
  );

export async function runAdapter() {
  const cfg = await prepareConfig(readAdapterConfig<AdapterConfig>(), process.env.PATH ?? "", () =>
    exitAfterFlush(1, 200),
  );
  const adapter = createAdapter(cfg);
  await serveAcpStdio(adapter.app, { close: () => adapter.close() });
}
