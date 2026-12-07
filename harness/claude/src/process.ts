import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AskingOptions } from "./permissions.ts";
import type { AdapterConfig, Live, QueryFn, SessionState } from "./session.ts";
import { claudeJsonPath, recordTrust } from "./trust.ts";

export const TASK_TOOLS = ["TaskCreate", "TaskGet", "TaskUpdate", "TaskList"];

export type ProcessCallbacks = AskingOptions & { hooks: NonNullable<Options["hooks"]> };

export const spawn = (
  config: AdapterConfig,
  runQuery: QueryFn,
  session: SessionState,
  callbacks: ProcessCallbacks,
): Live => {
  if (session.setup.trusted !== undefined) {
    const file = claudeJsonPath(config.env);
    const result =
      file === undefined ? undefined : recordTrust(file, session.cwd, session.setup.trusted);
    if (typeof result === "object") {
      console.error(`cycle: folder trust not recorded for ${session.cwd}: ${result.failed}`);
    }
  }
  const queue: SDKUserMessage[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  async function* input(): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (queue.length > 0) yield queue.shift() as SDKUserMessage;
      if (closed) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }
  const abort = new AbortController();
  const denied = (config.denyRead ?? []).filter(
    (path) => path.startsWith("/") && !/[()*?[\]{}!]/.test(path),
  );
  const options: Options = {
    cwd: session.cwd,
    // 0.3.337 ends the turn as an error when auto mode cannot check an action; keep the old behaviour.
    env: {
      CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR: "1",
      ...config.env,
      ...(config.sessionEnvFile !== undefined ? { CLAUDE_ENV_FILE: config.sessionEnvFile } : {}),
    },
    ...(session.setup.additionalDirectories.length > 0
      ? { additionalDirectories: session.setup.additionalDirectories }
      : {}),
    ...(Object.keys(session.setup.mcpServers).length > 0
      ? { mcpServers: session.setup.mcpServers, mcpServersDelivery: "initialize" as const }
      : {}),
    ...(session.setup.systemPrompt !== undefined
      ? { systemPrompt: session.setup.systemPrompt }
      : {}),
    ...(session.setup.plugins.length > 0
      ? {
          plugins: session.setup.plugins.map((path) => ({
            type: "local" as const,
            path,
            skipMcpDiscovery: true,
          })),
        }
      : {}),
    ...callbacks,
    abortController: abort,
    includePartialMessages: true,
    ...(denied.length > 0 && config.sandboxDenied === true
      ? {
          sandbox: {
            enabled: true,
            failIfUnavailable: false,
            allowUnsandboxedCommands: false,
            autoAllowBashIfSandboxed: false,
            filesystem: { denyRead: denied },
          },
        }
      : {}),
    settings: {
      ...(denied.length > 0
        ? { permissions: { deny: denied.flatMap((path) => [`Read(/${path})`, `Edit(/${path})`]) } }
        : {}),
      showThinkingSummaries: true,
      env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" },
      ...(session.suggestions ? {} : { promptSuggestionEnabled: false }),
      ...(session.advisor !== undefined ? { advisorModel: session.advisor } : {}),
    },
    promptSuggestions: true,
    ...(config.progressSummaries === true ? { agentProgressSummaries: true } : {}),
    forwardSubagentText: true,
    allowedTools: TASK_TOOLS,
    permissionMode: session.mode,
    allowDangerouslySkipPermissions: true,
    ...(session.model !== undefined ? { model: session.model } : {}),
    ...(session.effort !== undefined ? { effort: session.effort } : {}),
    ...(config.claudeExecutable !== undefined
      ? { pathToClaudeCodeExecutable: config.claudeExecutable }
      : {}),
    ...(session.started ? { resume: session.id } : { sessionId: session.id }),
  };
  const query = runQuery({ prompt: input(), options });
  return {
    query,
    abort,
    push: (content, uuid, priority) => {
      queue.push({
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
        uuid,
        ...(priority !== undefined ? { priority } : {}),
      } as SDKUserMessage);
      wake?.();
    },
    end: () => {
      closed = true;
      wake?.();
    },
    idle: undefined,
    suggestions: session.suggestions,
  };
};
