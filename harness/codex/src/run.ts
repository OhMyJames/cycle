import { mkdir } from "node:fs/promises";
import { exitAfterFlush, readAdapterConfig, serveAcpStdio } from "@cycle/harness/adapter";
import { createAdapter } from "./agent.ts";
import { nativeBinary } from "./binary.ts";
import type { AdapterConfig } from "./server.ts";

export async function runAdapter(shipped?: string) {
  const config = readAdapterConfig<AdapterConfig>();
  if (!config.env.CODEX_HOME) throw new Error("CODEX_HOME is required");
  await mkdir(config.env.CODEX_HOME, { recursive: true, mode: 0o700 });
  const adapter = createAdapter({
    ...config,
    codexExecutable: config.codexExecutable ?? shipped ?? nativeBinary(),
    // The daemon sees the adapter exit, ends the turn, and the next prompt starts and resumes a new one. A moment
    // first, for the turn's end to be written out.
    onServerExit: () => exitAfterFlush(1, 200),
  });
  await serveAcpStdio(adapter.app, { close: () => adapter.close() });
}
