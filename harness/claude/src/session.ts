import {
  type AgentContext,
  methods,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2";
import type { EffortLevel, Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AdvisorModel, PermissionMode } from "./config-options.ts";
import type { SdkContent } from "./content.ts";
import { Schedules } from "./schedules.ts";
import type { SessionSetup } from "./setup.ts";
import { Subagents } from "./subagents.ts";
import { BackgroundTasks } from "./tasks.ts";
import { Transcripts } from "./transcripts.ts";
import { PlanState, TurnTranslator } from "./translate.ts";

export type QueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options: Options;
}) => Query;

export type AdapterConfig = {
  env: Record<string, string>;
  sessionEnvFile?: string;
  denyRead?: string[];
  sandboxDenied?: boolean;
  loopRole?: string;
  claudeExecutable?: string;
  idleMs?: number;
  cancelGraceMs?: number;
  warmStart?: boolean;
  maxWarm?: number;
  progressSummaries?: boolean;
  sessionInfo?: (sessionId: string, cwd: string) => Promise<SessionInfo | undefined>;
};

export type SessionInfo = { summary?: string; customTitle?: string; firstPrompt?: string };

export type Turn = {
  translator: TurnTranslator;
  permissions: AbortController;
  cancelled: boolean;
  done: boolean;
  steers: Set<string>;
  pushed: boolean;
  process: Live | undefined;
  killTimer: ReturnType<typeof setTimeout> | undefined;
};

export type Live = {
  query: Query;
  abort: AbortController;
  push: (content: string | SdkContent[], uuid: string, priority?: "next") => void;
  end: () => void;
  idle: ReturnType<typeof setTimeout> | undefined;
  suggestions: boolean;
};

export type SessionState = {
  id: string;
  cwd: string;
  started: boolean;
  subagents: Subagents;
  transcripts: Transcripts;
  tasks: BackgroundTasks;
  schedules: Schedules;
  commandsKey: string | undefined;
  configKey: string | undefined;
  mode: PermissionMode;
  model: string | undefined;
  effort: EffortLevel | undefined;
  advisor: AdvisorModel | undefined;
  turn: Turn | undefined;
  live: Live | undefined;
  plan: PlanState;
  setup: SessionSetup;
  title: string | undefined;
  compaction: string | undefined;
  compacted: number | undefined;
  contextSize: number | undefined;
  client: AgentContext | undefined;
  modeChanging: number;
  suggestions: boolean;
};

export const newSession = (fields: {
  id: string;
  cwd: string;
  started: boolean;
  mode: PermissionMode;
  setup: SessionSetup;
}): SessionState => ({
  ...fields,
  subagents: new Subagents(),
  transcripts: new Transcripts(),
  tasks: new BackgroundTasks(),
  schedules: new Schedules(),
  commandsKey: undefined,
  configKey: undefined,
  model: undefined,
  effort: undefined,
  advisor: undefined,
  turn: undefined,
  live: undefined,
  plan: new PlanState(),
  title: undefined,
  compaction: undefined,
  compacted: undefined,
  contextSize: undefined,
  client: undefined,
  modeChanging: 0,
  suggestions: false,
});

export const newTurn = (session: SessionState, process?: Live): Turn => ({
  translator: new TurnTranslator(session.plan, Object.keys(session.setup.mcpServers)),
  permissions: new AbortController(),
  cancelled: false,
  done: false,
  steers: new Set(),
  pushed: process !== undefined,
  process,
  killTimer: undefined,
});

export const notify = (client: AgentContext, sessionId: string, update: SessionUpdate) =>
  client.notify(methods.client.session.update, { sessionId, update });

export const tell = (session: SessionState, update: SessionUpdate, sessionId = session.id) => {
  if (session.client === undefined) return;
  void notify(session.client, sessionId, update).catch(() => undefined);
};
