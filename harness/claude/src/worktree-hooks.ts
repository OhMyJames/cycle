import type { AgentContext } from "@agentclientprotocol/sdk/experimental/v2";
import type { HookCallback, Options } from "@anthropic-ai/claude-agent-sdk";
import type { SessionState } from "./session.ts";

export const WORKTREE_HOOK = "_cycle/worktree/hook";

const AFTER_ENTER_SECONDS = 11 * 60;
const BEFORE_EXIT_SECONDS = 2 * 60;

const tell =
  (client: AgentContext, session: SessionState, phase: "before" | "after"): HookCallback =>
  async (input, _id, { signal }) => {
    if (input.hook_event_name !== "PreToolUse" && input.hook_event_name !== "PostToolUse")
      return {};
    const answer = await client
      .request<unknown, unknown, string>(
        WORKTREE_HOOK,
        {
          sessionId: session.id,
          phase,
          tool: input.tool_name,
          toolUseId: input.tool_use_id,
          input: input.tool_input,
          ...(input.hook_event_name === "PostToolUse" ? { response: input.tool_response } : {}),
        },
        { cancellationSignal: signal },
      )
      .catch(() => undefined);
    const note = (answer as { note?: unknown } | undefined)?.note;
    if (typeof note !== "string" || note === "") return {};
    return input.hook_event_name === "PostToolUse"
      ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: note } }
      : {};
  };

export const worktreeHooks = (
  client: AgentContext,
  session: SessionState,
): NonNullable<Options["hooks"]> => ({
  PreToolUse: [
    { matcher: "EnterWorktree", hooks: [tell(client, session, "before")] },
    {
      matcher: "ExitWorktree",
      hooks: [tell(client, session, "before")],
      timeout: BEFORE_EXIT_SECONDS,
    },
  ],
  PostToolUse: [
    {
      matcher: "EnterWorktree",
      hooks: [tell(client, session, "after")],
      timeout: AFTER_ENTER_SECONDS,
    },
    { matcher: "ExitWorktree", hooks: [tell(client, session, "after")] },
  ],
});
