// Runs the adapter on this process's stdin and stdout. Everything it needs comes in as
// CYCLE_ADAPTER_CONFIG (JSON), never from this process's own environment. See AdapterConfig.

import { getSessionInfo, query } from "@anthropic-ai/claude-agent-sdk";
import type { AgentTarget } from "@cycle/harness";
import { connectInProcessAdapter, readAdapterConfig, serveAcpStdio } from "@cycle/harness/adapter";
import { type AdapterConfig, createAdapter } from "./agent.ts";

export const withSessionInfo = (config: AdapterConfig): AdapterConfig => {
  const configDir = config.env.CLAUDE_CONFIG_DIR;
  if (configDir === undefined || config.sessionInfo !== undefined) return config;
  return {
    ...config,
    sessionInfo: (sessionId, cwd) => {
      const prev = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = configDir;
      try {
        return getSessionInfo(sessionId, { dir: cwd });
      } finally {
        if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = prev;
      }
    },
  };
};

export const launchClaudeAdapter = (config: AdapterConfig): Promise<AgentTarget> =>
  connectInProcessAdapter(() => createAdapter(withSessionInfo(config), query));

export const runAdapter = async (): Promise<void> => {
  let config: AdapterConfig;
  try {
    config = readAdapterConfig<AdapterConfig>();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  const adapter = createAdapter(withSessionInfo(config), query);
  await serveAcpStdio(adapter.app, { close: () => adapter.close() });
};
