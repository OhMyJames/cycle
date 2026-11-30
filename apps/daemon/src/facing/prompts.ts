// Prompts and the queue (docs/protocol.md §8 "排队"): a prompt starts a turn, steers the running one, or waits for it
// to end; a cancel stops the turn and hands what waits back; a client takes back one that waits, or what was handed
// back to it.
import { randomUUID } from "node:crypto";
import {
  type AgentApp,
  type ContentBlock,
  methods,
  type PromptResponse,
} from "@agentclientprotocol/sdk/experimental/v2";
import {
  CycleErrorCode,
  checkPrompt,
  type DocJob,
  describePromptProblem,
  META,
  promptAckReturn,
  promptDequeue,
  QUEUE_LIMIT,
} from "@cycle/protocol";
import { INVALID_PARAMS, logUnavailable, queueFull, RpcError } from "../errors.ts";
import { firstTitle } from "../first-title.ts";
import { HISTORY_NOT_SAVED, type Session } from "../session.ts";
import { type Core, cycleOn, type Me } from "./core.ts";

/**
 * Gives a prompt to a session: the agent starts a turn on it, or takes it into the running one, or it waits its turn in
 * the queue (docs/protocol.md §8). A prompt that is the agent's turn on a comment on a document carries it, `doc`.
 */
export const submitPrompt = async (
  core: Core,
  session: Session,
  input: {
    prompt: ContentBlock[];
    meta?: Record<string, unknown> | null | undefined;
    doc?: DocJob | undefined;
  },
): Promise<PromptResponse> => {
  core.returnStale(session);
  // Taken: from now on the session is in the list (docs/protocol.md §6), whatever the agent makes of it. Not left to
  // the agent's echo of the message, which an agent that fails, or never echoes, would not send. Announced below.
  if (session.entry.prompted !== true) {
    // The first message names the session until the agent does (CYCL-224): as the agent's, so its own title
    // replaces it. Not a name the person gave, and not for an entry from before `prompted` was kept (it was prompted).
    const title =
      session.entry.prompted === false && session.entry.title === undefined
        ? firstTitle(input.prompt)
        : undefined;
    const named = title === undefined ? {} : { title, titleFromAgent: true };
    core.remember(session, { prompted: true, ...named }, false);
  }
  const busy = () => session.status() !== "idle" && session.status() !== "stopped";
  const meta = input.meta;
  const steer = meta?.[META.steer];
  // Whoever sent last says whether a suggestion of what to say next is wanted: it goes with every prompt from now.
  const suggestions = meta?.[META.promptSuggestions];
  if (typeof suggestions === "boolean") session.promptSuggestions = suggestions;
  if (busy() && steer === true) {
    // Into the running turn, where the agent can take it; otherwise it is queued as any other.
    const steered = await core.steer(session, input.prompt);
    if (steered !== undefined) return steered;
  }
  // Draining for an update: no new turn starts, even in an idle session; the prompt waits for the switch.
  const held = !busy() && core.draining();
  if (busy() || held) {
    // The agent is busy: the prompt waits here, and goes when the turn ends well.
    if (session.queue.length >= QUEUE_LIMIT) throw queueFull(session.id, QUEUE_LIMIT);
    const queueId = randomUUID();
    const queued = {
      queueId,
      prompt: input.prompt,
      ...(input.doc !== undefined ? { doc: input.doc } : {}),
      ...(held || core.draining() ? { hold: "update" as const } : {}),
    };
    session.queue.push(queued);
    if (!(await core.publishQueue(session))) {
      // Not on record, so not taken: the sender keeps what they wrote, and the queue is as it was.
      // (If the turn has ended meanwhile and sent it, it is gone from the queue and is not undone.)
      const at = session.queue.indexOf(queued);
      if (at >= 0) {
        session.queue.splice(at, 1);
        throw logUnavailable(session.id, session.historyError ?? HISTORY_NOT_SAVED);
      }
    }
    return { messageId: queueId, _meta: { [META.queued]: true } };
  }
  // Marked at once: the agent's own "running" comes later, and a second prompt must not slip in.
  session.agentState = "running";
  session.turnEnded = false;
  // The comment this turn answers, if it is one: taken when the turn ends (`Daemon.#finishDoc`).
  session.turnDoc =
    input.doc === undefined
      ? undefined
      : {
          job: input.doc,
          said: new Map(),
          lastId: undefined,
          before: core.docs.versionOrUndefined(core.cwdOf(session.id), input.doc.path),
        };
  core.changed();
  try {
    // The document as it is before the agent starts on it: what is compared when the turn ends.
    if (session.turnDoc !== undefined) await session.turnDoc.before;
    return await core.send(session, input.prompt);
  } catch (error) {
    core.promptFailed(session, error);
    if (input.doc !== undefined && typeof error === "object" && error !== null)
      docWritten.add(error);
    // The prompt never reached the agent, so no turn will end to send or return what was queued behind it.
    core.returnQueue(session, "error");
    throw error;
  }
};

/** Errors of a comment's prompt whose failure `promptFailed` has already written to the document. */
export const docWritten = new WeakSet<object>();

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
    // Refused whole, before anything is started or written: a block is never dropped (decision 0010).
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
    return submitPrompt(core, session, { prompt: params.prompt, meta: params._meta });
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
    const at = session.queue.findIndex((entry) => entry.queueId === params.queueId);
    const [entry] = at < 0 ? [] : session.queue.splice(at, 1);
    if (entry === undefined) {
      throw new RpcError(CycleErrorCode.NotQueued, "That prompt is not waiting", {
        sessionId: session.id,
        queueId: params.queueId,
      });
    }
    if (!(await core.publishQueue(session))) {
      // Not on record: the prompt stays where it was, and the person is told it did not come back.
      session.queue.splice(Math.min(at, session.queue.length), 0, entry);
      throw logUnavailable(session.id, session.historyError ?? HISTORY_NOT_SAVED);
    }
    // A comment on a document that is taken back is told so: it does not wait for an answer that will not come.
    if (entry.doc !== undefined) core.abandonDoc(session, entry.doc);
    return { prompt: entry.prompt };
  });
};
