import { randomUUID } from "node:crypto";
import type { AgentContext, SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type { ModelInfo, SDKMessage, SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { retryNotice as formatRetryNotice } from "@cycle/harness/adapter";
import { configOptions, PERMISSION_MODES, type PermissionMode } from "./config-options.ts";
import { notify, type SessionState } from "./session.ts";
import { goalUpdateOf } from "./tasks.ts";
import { compactedUsage, type PlanUsage } from "./usage.ts";

export type AsideHost = {
  readonly planUsage: PlanUsage;
  readonly models: readonly ModelInfo[] | undefined;
  scheduleIdle(session: SessionState): void;
};

const PROMPT_SUGGESTION_UPDATE = "_cycle/prompt_suggestion";

export const announceCommands = async (
  client: AgentContext,
  session: SessionState,
  commands: readonly SlashCommand[],
) => {
  const update = commandsUpdate(commands);
  const key = JSON.stringify((update as { availableCommands: unknown }).availableCommands);
  if (key === session.commandsKey) return;
  await notify(client, session.id, update);
  session.commandsKey = key;
};

export const announceConfigOptions = async (
  client: AgentContext,
  session: SessionState,
  models: readonly ModelInfo[] | undefined,
) => {
  const options = configOptions(session, models);
  const key = JSON.stringify(options);
  if (key === session.configKey) return;
  const previous = session.configKey;
  session.configKey = key;
  try {
    await notify(client, session.id, {
      sessionUpdate: "config_option_update",
      configOptions: options,
    } as SessionUpdate);
  } catch (error) {
    if (session.configKey === key) session.configKey = previous;
    throw error;
  }
};

const commandsUpdate = (commands: readonly SlashCommand[]): SessionUpdate => {
  const seen = new Set<string>();
  const availableCommands = [];
  for (const command of commands) {
    if (seen.has(command.name)) continue;
    seen.add(command.name);
    availableCommands.push({
      type: "command",
      name: command.name,
      description: command.description,
      ...(command.argumentHint ? { input: { type: "text", hint: command.argumentHint } } : {}),
    });
  }
  return { sessionUpdate: "available_commands_update", availableCommands } as SessionUpdate;
};

const retryNotice = (m: Record<string, unknown>): SessionUpdate =>
  formatRetryNotice({
    attempt: m.attempt,
    maxRetries: m.max_retries,
    delayMs: m.retry_delay_ms,
    status: m.error_status,
  });

export const aside = async (
  lifecycle: AsideHost,
  client: AgentContext,
  session: SessionState,
  message: SDKMessage,
) => {
  if (message.type === "rate_limit_event") {
    await lifecycle.planUsage.tell(
      client,
      session,
      (message as { rate_limit_info?: unknown }).rate_limit_info,
    );
    return;
  }
  if ((message as { type: string }).type === "prompt_suggestion") {
    const suggestion = (message as { suggestion?: unknown }).suggestion;
    if (
      session.suggestions &&
      (session.turn === undefined || session.turn.done) &&
      typeof suggestion === "string" &&
      suggestion.trim() !== ""
    )
      await notify(client, session.id, {
        sessionUpdate: PROMPT_SUGGESTION_UPDATE,
        suggestion,
      } as unknown as SessionUpdate);
    return;
  }
  if ((message as { type: string }).type === "active_goal") {
    const update = goalUpdateOf(message);
    if (update !== undefined) await notify(client, session.id, update);
    return;
  }
  if (message.type !== "system") return;
  const m = message as unknown as Record<string, unknown> & { subtype: string };
  if (message.subtype === "background_tasks_changed") {
    const updates = [
      ...session.subagents.reconcile(message.tasks),
      ...session.tasks.reconcile(message.tasks),
    ];
    lifecycle.scheduleIdle(session);
    for (const update of updates) await notify(client, session.id, update);
  } else if (m.subtype.startsWith("task_")) {
    const update = session.subagents.update(m);
    if (update !== undefined) {
      lifecycle.scheduleIdle(session);
      const sub = update as { sessionId: string; state?: { state?: string } };
      if (sub.state?.state === "idle")
        for (const call of session.transcripts.end(sub.sessionId))
          await notify(client, sub.sessionId, call);
      else if (sub.state?.state === "running") session.transcripts.resume(sub.sessionId);
      await notify(client, session.id, update);
    }
    const task = session.tasks.update(m);
    if (task !== undefined) {
      lifecycle.scheduleIdle(session);
      await notify(client, session.id, task);
    }
  } else if (m.subtype === "commands_changed") {
    await announceCommands(client, session, m.commands as SlashCommand[]);
  } else if (m.subtype === "api_retry") {
    await notify(client, session.id, retryNotice(m));
  } else if (m.subtype === "status") {
    const mode = m.permissionMode as PermissionMode | undefined;
    if (
      mode !== undefined &&
      PERMISSION_MODES.includes(mode) &&
      mode !== session.mode &&
      session.modeChanging === 0
    ) {
      session.mode = mode;
      const options = configOptions(session, lifecycle.models);
      session.configKey = JSON.stringify(options);
      await notify(client, session.id, {
        sessionUpdate: "config_option_update",
        configOptions: options,
      } as SessionUpdate);
    }
    if (m.status === "compacting" && session.compaction === undefined) {
      session.compaction = randomUUID();
      await notify(client, session.id, {
        sessionUpdate: "compaction_update",
        compactionId: session.compaction,
        status: "in_progress",
      } as SessionUpdate);
    } else if (m.status !== "compacting" && session.compaction !== undefined) {
      const failed = m.compact_result === "failed";
      const compactionId = session.compaction;
      const compacted = session.compacted;
      session.compaction = undefined;
      session.compacted = undefined;
      await notify(client, session.id, {
        sessionUpdate: "compaction_update",
        compactionId,
        status: failed ? "failed" : "completed",
        ...(failed && typeof m.compact_error === "string" ? { error: m.compact_error } : {}),
      } as SessionUpdate);
      if (!failed && compacted !== undefined) {
        session.turn?.translator.compacted(compacted);
        await compactedUsage(client, session, compacted);
      }
    }
  } else if (m.subtype === "compact_boundary") {
    const post = (m.compact_metadata as { post_tokens?: unknown } | undefined)?.post_tokens;
    if (typeof post !== "number" || !Number.isFinite(post) || post < 0) return;
    if (session.compaction !== undefined) session.compacted = post;
    else {
      session.turn?.translator.compacted(post);
      await compactedUsage(client, session, post);
    }
  }
};
