export type PatchChangeKind =
  | { type: "add" | "delete" }
  | { type: "update"; move_path: string | null };
export type FileUpdateChange = { path: string; kind: PatchChangeKind; diff: string };
export type UserInput =
  | { type: "text"; text: string; text_elements: unknown[] }
  | { type: "image"; detail?: string; url: string }
  | { type: "skill"; name: string; path: string };

type EditStatus = "inProgress" | "completed" | "failed" | "declined";
type CollabState = { status: string; message: string | null } | undefined;
type SubAgentKind = "started" | "interacted" | "interrupted" | "completed";
type OtherItemType =
  | "userMessage"
  | "hookPrompt"
  | "functionCallOutput"
  | "dynamicToolCall"
  | "imageView"
  | "sleep"
  | "imageGeneration"
  | "enteredReviewMode"
  | "exitedReviewMode";

export type ThreadItem = { startedAtMs?: number | null; completedAtMs?: number | null } & (
  | { type: "agentMessage"; id: string; text: string; [key: string]: unknown }
  | { type: "plan"; id: string; text: string }
  | { type: "reasoning"; id: string; summary: string[]; content: string[] }
  | {
      type: "commandExecution";
      id: string;
      command: string;
      cwd: string;
      status: EditStatus;
      aggregatedOutput: string | null;
      exitCode: number | null;
      durationMs: number | null;
      [key: string]: unknown;
    }
  | { type: "fileChange"; id: string; changes: FileUpdateChange[]; status: EditStatus }
  | {
      type: "mcpToolCall";
      id: string;
      server: string;
      tool: string;
      status: "inProgress" | "completed" | "failed";
      arguments: unknown;
      result: { content: unknown[]; [key: string]: unknown } | null;
      error: { message: string } | null;
      [key: string]: unknown;
    }
  | {
      type: "collabAgentToolCall";
      id: string;
      tool: string;
      status: "inProgress" | "completed" | "failed" | "interrupted";
      receiverThreadIds: string[];
      prompt: string | null;
      model: string | null;
      agentsStates: Record<string, CollabState>;
      [key: string]: unknown;
    }
  | {
      type: "subAgentActivity";
      id: string;
      kind: SubAgentKind;
      agentThreadId: string;
      agentPath: string;
      model: string | null;
      [key: string]: unknown;
    }
  | { type: "webSearch"; id: string; query: string; [key: string]: unknown }
  | { type: "contextCompaction"; id: string }
  | { type: OtherItemType; id: string; [key: string]: unknown }
);

type TurnRef = { threadId: string; turnId: string };
export type ItemCompletedNotification = TurnRef & { item: ThreadItem; completedAtMs: number };
export type TurnError = {
  message: string;
  codexErrorInfo: string | Record<string, unknown> | null;
};
export type TurnCompletedNotification = {
  threadId: string;
  turn: {
    id: string;
    status: "completed" | "interrupted" | "failed" | "inProgress";
    error: TurnError | null;
  };
};
export type AgentMessageDeltaNotification = TurnRef & { itemId: string; delta: string };
export type PlanDeltaNotification = AgentMessageDeltaNotification;

export type CommandExecutionRequestApprovalParams = TurnRef & {
  kind?: "command" | "humanCommand" | "writeStdin";
  itemId: string;
  reason?: string | null;
  networkApprovalContext?: { host: string; protocol: string } | null;
  command?: string | null;
  cwd?: string | null;
};
export type FileChangeRequestApprovalParams = TurnRef & {
  itemId: string;
  reason?: string | null;
  grantRoot?: string | null;
};
export type PermissionsRequestApprovalParams = TurnRef & {
  itemId: string;
  reason: string | null;
  permissions: {
    network?: { enabled: boolean | null } | null;
    fileSystem?: { read: string[] | null; write: string[] | null; [key: string]: unknown } | null;
  };
};

export type Model = {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>;
  defaultReasoningEffort: string;
  isDefault: boolean;
  [key: string]: unknown;
};
export type TurnPlanUpdatedNotification = TurnRef & {
  explanation: string | null;
  plan: Array<{ step: string; status: "pending" | "inProgress" | "completed" }>;
};
export type ThreadTokenUsageUpdatedNotification = TurnRef & {
  tokenUsage: { last: { totalTokens: number }; modelContextWindow: number | null };
};
export type ThreadNameUpdatedNotification = { threadId: string; threadName?: string };

export type ToolRequestUserInputParams = TurnRef & {
  itemId: string;
  questions: Array<{
    id: string;
    header: string;
    question: string;
    isOther: boolean;
    isSecret: boolean;
    options: Array<{ label: string; description: string }> | null;
  }>;
};
export type ToolRequestUserInputResponse = {
  answers: Record<string, { answers: string[] } | undefined>;
};

export type McpServerElicitationRequestParams = {
  threadId: string;
  turnId: string | null;
  serverName: string;
} & (
  | { mode: "form" | "openai/form" | "openaiForm"; message: string; requestedSchema: unknown }
  | { mode: "url"; message: string; url: string; elicitationId: string }
);
export type McpServerElicitationRequestResponse = {
  action: "accept" | "decline" | "cancel";
  content: unknown;
  _meta: unknown;
};

export type RateLimitWindow = {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
};
export type RateLimitSnapshot = {
  limitId: string | null;
  primary: RateLimitWindow | null;
  secondary: RateLimitWindow | null;
  [key: string]: unknown;
};
export type AccountRateLimitsUpdatedNotification = { rateLimits: RateLimitSnapshot };
export type GetAccountRateLimitsResponse = {
  rateLimits: RateLimitSnapshot;
  [key: string]: unknown;
};

export type SkillMetadata = {
  name: string;
  description: string;
  shortDescription?: string;
  interface?: { shortDescription?: string; [key: string]: unknown };
  path: string;
  scope: "user" | "repo" | "system" | "admin";
  enabled: boolean;
  pluginId: string | null;
};
export type SkillsListResponse = { data: Array<{ cwd: string; skills: SkillMetadata[] }> };
