// Runs the adapter on this process's stdin and stdout. Everything it needs comes in as
// CYCLE_ADAPTER_CONFIG (JSON), never from this process's own environment. See AdapterConfig.

import { getSessionInfo, query } from "@anthropic-ai/claude-agent-sdk";
import { readAdapterConfig, serveAcpStdio } from "@cycle/harness/adapter";
import { type AdapterConfig, createAgent } from "./agent.ts";

export const runAdapter = async (): Promise<void> => {
  let config: AdapterConfig;
  try {
    config = readAdapterConfig<AdapterConfig>();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }

  // The SDK reads a session's record from the Claude config directory named in this process's own
  // environment. That is the one Claude was given, and never anything else: with none, no titles.
  const configDir = config.env.CLAUDE_CONFIG_DIR;
  if (configDir !== undefined) {
    process.env.CLAUDE_CONFIG_DIR = configDir;
    config.sessionInfo = (sessionId, cwd) => getSessionInfo(sessionId, { dir: cwd });
  }

  await serveAcpStdio(createAgent(config, query));
};
