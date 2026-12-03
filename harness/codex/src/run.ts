import { mkdir } from "node:fs/promises";
import type { AgentTarget } from "@cycle/harness";
import {
  connectInProcessAdapter,
  exitAfterFlush,
  readAdapterConfig,
  serveAcpStdio,
} from "@cycle/harness/adapter";
import { type AdapterConfig, createAdapter } from "./agent.ts";
import { nativeBinary } from "./binary.ts";

export type LaunchCodexConfig = Omit<AdapterConfig, "codexExecutable"> & {
  codexExecutable?: string | undefined;
};

const startAdapter = async (
  cfg: LaunchCodexConfig,
  shipped: string | undefined,
  onServerExit: () => void,
) => {
  if (!cfg.env.CODEX_HOME) throw new Error("CODEX_HOME is required");
  await mkdir(cfg.env.CODEX_HOME, { recursive: true, mode: 0o700 });
  return createAdapter({
    ...cfg,
    codexExecutable: cfg.codexExecutable ?? shipped ?? nativeBinary(),
    onServerExit,
  });
};

export const launchCodexAdapter = (
  cfg: LaunchCodexConfig,
  shipped?: string,
): Promise<AgentTarget> =>
  connectInProcessAdapter((onServerExit) => startAdapter(cfg, shipped, onServerExit));

export async function runAdapter(shipped?: string) {
  const adapter = await startAdapter(readAdapterConfig<AdapterConfig>(), shipped, () =>
    exitAfterFlush(1, 200),
  );
  await serveAcpStdio(adapter.app, { close: () => adapter.close() });
}
