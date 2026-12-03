import type { AgentContext, SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { PlanUsageNotifier } from "@cycle/harness/adapter";
import { CONTEXT_META, type ContextBreakdown } from "./context.ts";
import { planWindowsOf } from "./plan-usage.ts";
import { notify, type SessionState } from "./session.ts";

export const withContext = (
  usage: SessionUpdate,
  context: ContextBreakdown | undefined,
  known: number | undefined,
): SessionUpdate =>
  context !== undefined
    ? ({ ...usage, size: context.window, _meta: { [CONTEXT_META]: context } } as SessionUpdate)
    : known !== undefined
      ? ({ ...usage, size: known } as SessionUpdate)
      : usage;

export class PlanUsage {
  readonly #notifier = new PlanUsageNotifier();

  async tell(client: AgentContext, session: SessionState, info: unknown): Promise<void> {
    await this.#notifier.emit(planWindowsOf(info), (update) => notify(client, session.id, update));
  }
}

export const compactedUsage = async (client: AgentContext, session: SessionState, used: number) => {
  if (session.contextSize === undefined) return;
  await notify(client, session.id, {
    sessionUpdate: "usage_update",
    used,
    size: session.contextSize,
  } as SessionUpdate);
};
