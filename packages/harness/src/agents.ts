import type { AgentApp, Stream } from "@agentclientprotocol/sdk/experimental/v2";
import type { PromptCapabilities } from "@cycle/protocol";
import type { PluginProvider } from "./plugins.ts";
import type { AgentSetupProvider } from "./setup.ts";

export type HarnessProviderModel = {
  id: string;
  name: string;
  description: string;
  efforts: { id: string; description: string }[];
  defaultEffort: string | null;
  images: boolean;
  contextWindow: number;
  provider: { id: string; name: string };
};

export type HarnessAdapterProviders = {
  url: string;
  token: string;
  models: HarnessProviderModel[];
};

export interface HarnessModelProviders {
  models(): HarnessProviderModel[];
  adapterConfig(): HarnessAdapterProviders | undefined;
}

export type LaunchContext = {
  sessionId: string;
  sessionEnv: Record<string, string>;
  loopRole?: string;
};

export type AgentTarget = { target: Stream | AgentApp; kill?: () => void };

export type AgentDefinition = {
  id: string;
  name: string;
  configSchema: Record<string, unknown>;
  newSession?: Record<string, string>;
  promptCapabilities?: PromptCapabilities;
  steer?: boolean;
  providerModels?: () => HarnessProviderModel[];
  available?: () => boolean | Promise<boolean>;
  maxAhead?: number | (() => number | undefined);
  standby?: boolean;
  usesLoopRole?: boolean;
  sessionPlugins?: boolean;
  worktreeTools?: boolean;
  plugins?: PluginProvider;
  setup?: AgentSetupProvider;
  sessionArtifactDir?: (agentSessionId: string) => string | undefined;
  launch: (context?: LaunchContext) => Promise<AgentTarget>;
};
