import { isVersionSupported as checkVersion, parseVersion } from "@cycle/harness";
import type { PromptCapabilities } from "@cycle/protocol";

export const AGY_MIN_VERSION = "1.5.10";
export const AGY_PROMPT_CAPABILITIES = {
  image: {},
  embeddedContext: {},
} as const satisfies PromptCapabilities;
export { parseVersion };
export const isVersionSupported = (raw: string, min = AGY_MIN_VERSION): boolean =>
  checkVersion(raw, min);

export type V1InitializeResult = {
  protocolVersion: number;
  agentInfo?: { name?: string; version?: string };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    sessionCapabilities?: Record<string, unknown>;
    mcpCapabilities?: { http?: boolean; sse?: boolean };
    auth?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  };
  authMethods?: Array<{ id: string; name?: string; description?: string }>;
};
export type V1ConfigOptionChoice = { value: string; name: string; description?: string };
export type V1ConfigOption = {
  id: string;
  name: string;
  category?: string;
  type: "select" | string;
  currentValue: string;
  options?: V1ConfigOptionChoice[];
};
export type V1ModeInfo = { id: string; name: string; description?: string };
export type V1ModelInfo = { modelId: string; name: string };
export type V1SessionResponse = {
  sessionId: string;
  modes?: { currentModeId: string; availableModes: V1ModeInfo[] };
  models?: { currentModelId: string; availableModels: V1ModelInfo[] };
  configOptions?: V1ConfigOption[];
  _meta?: Record<string, unknown>;
};
export type V1ResumeResponse = Omit<V1SessionResponse, "sessionId"> & { sessionId?: string };
export type V1PromptResult = { stopReason: string; usage?: Record<string, number | undefined> };
export type V1PermissionOption = { optionId: string; name: string; kind: string };
export type V1PermissionRequest = {
  sessionId: string;
  toolCall: V1ToolCallPayload;
  options: V1PermissionOption[];
};
export type V1ElicitationRequest = {
  sessionId: string;
  toolCallId?: string;
  mode?: string;
  message?: string;
  requestedSchema?: Record<string, unknown>;
  [key: string]: unknown;
};
export type V1ToolCallContent =
  | { type: "content"; content: Record<string, unknown> }
  | { type: "diff"; path: string; oldText?: string | null; newText: string }
  | { type: "terminal"; terminalId: string };
export type V1ToolCallPayload = {
  sessionUpdate?: string;
  toolCallId: string;
  name?: string;
  args?: Record<string, unknown>;
  title?: string;
  kind?: string;
  status?: string;
  locations?: Array<{ path: string; line?: number | null }>;
  content?: V1ToolCallContent[];
  rawInput?: unknown;
  rawOutput?: unknown;
};
export type V1Command = { name: string; description: string; input?: { hint: string } | null };
export type V1SessionUpdate =
  | {
      sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk";
      content: Record<string, unknown>;
    }
  | ({ sessionUpdate: "tool_call" | "tool_call_update" } & V1ToolCallPayload)
  | {
      sessionUpdate: "plan";
      entries: Array<{ content: string; priority?: string; status: string }>;
    }
  | { sessionUpdate: "available_commands_update"; availableCommands: V1Command[] }
  | { sessionUpdate: "current_mode_update"; currentModeId: string }
  | { sessionUpdate: "config_option_update"; configOptions: V1ConfigOption[] }
  | { sessionUpdate: "session_info_update"; title?: string | null; updatedAt?: string | null }
  | {
      sessionUpdate: "usage_update";
      used: number;
      size: number;
      cost?: { amount: number; currency: string } | null;
    }
  | { sessionUpdate: string; [key: string]: unknown };
export type V1UpdateNotification = { sessionId: string; update: V1SessionUpdate };
