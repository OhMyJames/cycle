import type { AgentApp, Stream } from "@agentclientprotocol/sdk/experimental/v2";
import type { PromptCapabilities } from "@cycle/protocol";
import type { PluginProvider } from "./plugins.ts";
import type { AgentSetupProvider } from "./setup.ts";

/** Structural descriptor of an owner/team model offered through Cycle's model gateway. */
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

/**
 * What a launch is for: the one session the process will serve (each session has its own, decision 0014). Its
 * variables are what its environment sets for the commands the agent runs (docs/protocol.md §6 "环境"); never the
 * agent's own settings, which the definition keeps.
 */
export type LaunchContext = {
  sessionId: string;
  sessionEnv: Record<string, string>;
  /** Present when the session's `origin.kind === "loop"`: the loop role name, or `"unknown"` when omitted. */
  loopRole?: string;
};

/** Where an agent is reached: a stream to a process, or an app in this process (tests). */
export type AgentTarget = { target: Stream | AgentApp; kill?: () => void };

/**
 * An agent the daemon can run. How it is started is the definition's business: the daemon only
 * speaks ACP v2 to what `launch` returns, whether that is a child process, a remote one or a
 * sandbox (decision 0001).
 */
export type AgentDefinition = {
  id: string;
  name: string;
  /** JSON Schema of what can be configured, for a client to draw a form from. */
  configSchema: Record<string, unknown>;
  /**
   * What a new session is set to before the person's saved defaults and the session's own choices: Cycle's defaults for
   * this agent, each a key of `configSchema` with its schema `default`. Only a new session: one resumed replays what it
   * was set to, so a later change here does not reach it. None when absent: the agent's own.
   */
  newSession?: Record<string, string>;
  /** What the agent takes in a prompt beyond text and links (ACP `PromptCapabilities`). None when absent. */
  promptCapabilities?: PromptCapabilities;
  /** It takes a prompt into the turn that is running (`_meta["cycle/steer"]`, docs/protocol.md §8). */
  steer?: boolean;
  /**
   * The owner's own models this agent can run, beside its own: added to the `model` choices a client is shown, and kept
   * out of the cache of what the agent itself offers (they change with the owner's settings, not the agent's).
   */
  providerModels?: () => HarnessProviderModel[];
  available?: () => boolean | Promise<boolean>;
  /**
   * How many of its sessions may hold a process that has had no prompt yet; past it the oldest such is let go
   * (decision 0014). Counted among this agent's sessions only. No limit when absent; 0 disables warm pool retention.
   */
  maxAhead?: number | (() => number | undefined);
  /**
   * It can be started before any session wants it (`Daemon.prewarmAgent`): the process is up and initialised, and the
   * first new session without environment variables takes it over (sessions carrying environment variables launch
   * with their own `LaunchContext`, CYC-314). None when absent.
   */
  standby?: boolean;
  /**
   * Its launch context consumes `LaunchContext.loopRole` (e.g. Claude's in-memory `PreToolUse` Loop guard), so Loop
   * sessions must not adopt a generic prewarmed standby process. Agents without it keep standby reuse on Loop sessions.
   */
  usesLoopRole?: boolean;
  /**
   * It loads the session plugins it is told of in `_meta["cycle/plugins"]` of `session/new` and `session/resume`, into
   * that session only (docs/protocol.md §6 "会话插件"). A session that asks for them is refused by an agent without it.
   */
  sessionPlugins?: boolean;
  /**
   * Receive Cycle's built-in worktree MCP tools over the connector gateway (Claude uses native hooks instead).
   */
  worktreeTools?: boolean;
  /** Its plugins, when it has them (docs/protocol.md §15). */
  plugins?: PluginProvider;
  /** Read-only status, diagnostics, auth, and runtime settings provider (docs/protocol.md §16). */
  setup?: AgentSetupProvider;
  /**
   * The session's own read-only artifact directory on this machine, when this agent keeps one per session
   * (docs/protocol.md §6, §8). Given `entry.agentSessionId`; absent or returning `undefined` means none.
   */
  sessionArtifactDir?: (agentSessionId: string) => string | undefined;
  launch: (context?: LaunchContext) => Promise<AgentTarget>;
};
