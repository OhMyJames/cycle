import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { PlanState, TurnTranslator } from "./translate.ts";

const CHILD_UPDATE_KINDS: ReadonlySet<string> = new Set([
  "agent_message",
  "agent_message_chunk",
  "agent_thought",
  "agent_thought_chunk",
  "tool_call_update",
  "tool_call_content_chunk",
]);

const childOnly = (updates: SessionUpdate[]): SessionUpdate[] =>
  updates.filter((update) =>
    CHILD_UPDATE_KINDS.has((update as { sessionUpdate: string }).sessionUpdate),
  );

export class Transcripts {
  readonly #translators = new Map<string, TurnTranslator>();
  readonly #owners = new Map<string, string>();
  readonly #ended = new Set<string>();

  feed(childId: string, message: SDKMessage, servers: readonly string[] = []): SessionUpdate[] {
    if (this.#ended.has(childId)) {
      const late = new TurnTranslator(new PlanState(), servers, true);
      return [...childOnly(late.feed(message)), ...late.unfinished()];
    }
    let translator = this.#translators.get(childId);
    if (translator === undefined) {
      translator = new TurnTranslator(new PlanState(), servers, true);
      this.#translators.set(childId, translator);
    }
    const updates = childOnly(translator.feed(message));
    for (const update of updates) {
      const call = update as { sessionUpdate: string; toolCallId?: unknown };
      if (call.sessionUpdate === "tool_call_update" && typeof call.toolCallId === "string")
        this.#owners.set(call.toolCallId, childId);
    }
    return updates;
  }

  ownerOf(toolCallId: string): string | undefined {
    return this.#owners.get(toolCallId);
  }

  end(childId: string): SessionUpdate[] {
    this.#ended.add(childId);
    const translator = this.#translators.get(childId);
    if (translator === undefined) return [];
    this.#translators.delete(childId);
    for (const [call, owner] of this.#owners) if (owner === childId) this.#owners.delete(call);
    return translator.unfinished();
  }

  resume(childId: string): void {
    this.#ended.delete(childId);
  }

  endAll(): { childId: string; updates: SessionUpdate[] }[] {
    return [...this.#translators.keys()]
      .map((childId) => ({ childId, updates: this.end(childId) }))
      .filter((ended) => ended.updates.length > 0);
  }
}
