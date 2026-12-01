import { type AgentApp, methods } from "@agentclientprotocol/sdk/experimental/v2";
import {
  checkPrompt,
  describePromptProblem,
  promptAckReturn,
  promptDequeue,
} from "@cycle/protocol";
import { INVALID_PARAMS, logUnavailable, RpcError } from "../errors.ts";
import { type Core, cycleOn, type Me } from "./core.ts";

export const registerPrompts = (
  app: AgentApp,
  core: Core,
  me: Me,
  options: { checkSession?: (sessionId: string) => void } = {},
): void => {
  const cycle = cycleOn(app, core.log);
  app.onRequest(methods.agent.session.prompt, async ({ params }) => {
    options.checkSession?.(params.sessionId);
    const session = await core.session(params.sessionId);
    // A turn that could not be written down is not started: it would be lost on the next restart.
    if (session.historyError !== undefined) throw logUnavailable(session.id, session.historyError);
    // Refused whole, before anything is started or written: a block is never dropped.
    const problem = checkPrompt(
      params.prompt,
      core.definition(session.entry.agent).promptCapabilities,
    );
    if (problem !== undefined)
      throw new RpcError(
        INVALID_PARAMS,
        `The prompt cannot be sent: ${describePromptProblem(problem)}`,
        {
          sessionId: session.id,
          ...problem,
        },
      );
    return core.turns.submit(session, { prompt: params.prompt, meta: params._meta });
  });

  app.onNotification(methods.agent.session.cancel, async ({ params }) => {
    if (options.checkSession !== undefined) {
      try {
        options.checkSession(params.sessionId);
      } catch {
        return;
      }
    }
    const session = core.sessions.get(params.sessionId);
    if (session === undefined) return;
    // ACP: every pending permission request is answered "cancelled" when a turn is cancelled.
    for (const pending of [...session.pending.values()])
      core.settle(session, pending, pending.cancelled);
    // A stop means the person wants to change direction: what waits goes back to the input box.
    core.returnQueue(session, "cancelled");
    // The agent is still starting, or a prompt is still being made ready: there is no turn to stop, so what is about to
    // be given to it is held back.
    if (session.starting !== undefined || session.preparing > 0) session.startingCancels++;
    await session.link?.agent
      .notify(methods.agent.session.cancel, { sessionId: session.entry.agentSessionId })
      .catch(() => undefined);
  });

  cycle(promptAckReturn, async ({ sessionId, returnId }) => {
    options.checkSession?.(sessionId);
    return {
      acknowledged: await core.ackReturn(await core.session(sessionId), me(), returnId),
    };
  });
  cycle(promptDequeue, async (params) => {
    options.checkSession?.(params.sessionId);
    const session = await core.session(params.sessionId);
    return core.turns.dequeue(session, params.queueId);
  });
};
