import { mkdir } from "node:fs/promises";
import type { AgentTarget } from "@cycle/harness";
import {
  connectInProcessAdapter,
  exitAfterFlush,
  readAdapterConfig,
  serveAcpStdio,
} from "@cycle/harness/adapter";
import { createAdapter } from "./agent.ts";
import { nativeBinary } from "./binary.ts";
import type { AdapterConfig } from "./server.ts";

export type LaunchCodexConfig = Omit<AdapterConfig, "codexExecutable"> & {
  codexExecutable?: string | undefined;
};

export const launchCodexAdapter = (
  config: LaunchCodexConfig,
  shipped?: string,
): Promise<AgentTarget> =>
  connectInProcessAdapter(async (onServerExit) => {
    if (!config.env.CODEX_HOME) throw new Error("CODEX_HOME is required");
    await mkdir(config.env.CODEX_HOME, { recursive: true, mode: 0o700 });
    return createAdapter({
      ...config,
      codexExecutable: config.codexExecutable ?? shipped ?? nativeBinary(),
      onServerExit,
    });
  });

export async function runAdapter(shipped?: string) {
  const config = readAdapterConfig<AdapterConfig>();
  if (!config.env.CODEX_HOME) throw new Error("CODEX_HOME is required");
  await mkdir(config.env.CODEX_HOME, { recursive: true, mode: 0o700 });
  const adapter = createAdapter({
    ...config,
    codexExecutable: config.codexExecutable ?? shipped ?? nativeBinary(),
    onServerExit: () => exitAfterFlush(1, 200),
  });
  await serveAcpStdio(adapter.app, { close: () => adapter.close() });
}
