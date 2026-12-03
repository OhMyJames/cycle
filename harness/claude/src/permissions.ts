import { type AgentContext, methods } from "@agentclientprotocol/sdk/experimental/v2";
import type { CanUseTool, ElicitationRequest, Options } from "@anthropic-ai/claude-agent-sdk";
import { askForm as sendAskForm } from "@cycle/harness/adapter";
import { answersOf, formOf, type Question, questionsOf } from "./ask.ts";
import type { SessionState } from "./session.ts";
import { toolKind } from "./translate.ts";

export type Asker = { client: AgentContext; session: SessionState; canElicit: () => boolean };

const askForm = (
  { client, session, canElicit }: Asker,
  form: { message: string; requestedSchema: unknown },
  signal: AbortSignal,
) => {
  const all = session.turn ? AbortSignal.any([signal, session.turn.permissions.signal]) : signal;
  return sendAskForm(client, session.id, canElicit, form, all);
};

const elicit = async (asker: Asker, request: ElicitationRequest, signal: AbortSignal) => {
  if (request.mode === "url" || request.requestedSchema === undefined) {
    return { action: "decline" as const };
  }
  const answer = await askForm(
    asker,
    { message: request.message, requestedSchema: request.requestedSchema },
    signal,
  );
  if (answer === "aborted") return { action: "cancel" as const };
  if (answer === "unavailable") return { action: "decline" as const };
  if (answer.action === "accept") {
    return {
      action: "accept" as const,
      content: (answer.content ?? {}) as Record<string, string>,
    };
  }
  return { action: answer.action === "decline" ? ("decline" as const) : ("cancel" as const) };
};

const askQuestions = async (
  asker: Asker,
  input: Record<string, unknown>,
  context: { signal: AbortSignal },
): Promise<
  | { behavior: "allow"; updatedInput: Record<string, unknown> }
  | { behavior: "deny"; message: string; interrupt?: boolean }
  | undefined
> => {
  const questions: Question[] | undefined = questionsOf(input);
  if (questions === undefined) return undefined;
  const answer = await askForm(asker, formOf(questions), context.signal);
  if (answer === "aborted") return { behavior: "deny", message: "Cancelled", interrupt: true };
  if (answer === "unavailable") return undefined;
  if (answer.action === "cancel")
    return { behavior: "deny", message: "Cancelled", interrupt: true };
  if (answer.action !== "accept") {
    return { behavior: "deny", message: "The user declined to answer" };
  }
  const answers = answersOf(questions, answer.content);
  if (Object.keys(answers).length === 0) {
    return { behavior: "deny", message: "The user did not answer" };
  }
  return { behavior: "allow", updatedInput: { ...input, answers } };
};

const canUseTool =
  (asker: Asker): CanUseTool =>
  async (toolName, toolInput, context) => {
    const { client, session } = asker;
    if (toolName === "AskUserQuestion") {
      const answered = await askQuestions(asker, toolInput, context);
      if (answered !== undefined) return answered;
    }
    const signal = session.turn
      ? AbortSignal.any([context.signal, session.turn.permissions.signal])
      : context.signal;
    const aborted = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new Error("cancelled"));
      signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    });
    aborted.catch(() => undefined);
    const owner =
      session.transcripts.ownerOf(context.toolUseID) ??
      (context.agentID !== undefined && session.subagents.announced(context.agentID)
        ? context.agentID
        : undefined);
    const outcome = await Promise.race([
      client.request(
        methods.client.session.requestPermission,
        {
          sessionId: owner ?? session.id,
          title: `Allow ${toolName}?`,
          subject: {
            type: "tool_call",
            toolCall: {
              toolCallId: context.toolUseID,
              name: toolName,
              kind: toolKind(toolName),
              rawInput: toolInput,
            },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        } as never,
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      ),
      aborted,
    ]).catch((error) => {
      if (signal.aborted) return { outcome: { outcome: "cancelled" } };
      throw error;
    });
    const decision = (outcome as { outcome: { outcome: string; optionId?: string } }).outcome;
    if (decision.outcome === "selected" && decision.optionId === "allow") {
      return { behavior: "allow", updatedInput: toolInput };
    }
    return {
      behavior: "deny",
      message: decision.outcome === "cancelled" ? "Cancelled" : "The user denied it",
      ...(decision.outcome === "cancelled" ? { interrupt: true } : {}),
    };
  };

export type AskingOptions = Required<Pick<Options, "canUseTool" | "onElicitation">>;

export const askingOptions = (asker: Asker): AskingOptions => ({
  canUseTool: canUseTool(asker),
  onElicitation: (request, { signal }) => elicit(asker, request, signal),
});
