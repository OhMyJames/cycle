import type { AgentApp, ContentBlock } from "@agentclientprotocol/sdk/experimental/v2";
import { DOC_CHANGED, docComment, docRead, QUEUE_LIMIT } from "@cycle/protocol";
import { docPrompt } from "../doc-prompt.ts";
import { humanAuthor } from "../docs.ts";
import { logUnavailable, queueFull } from "../errors.ts";
import { type Core, cycleOn } from "./core.ts";

export const registerDoc = (app: AgentApp, core: Core): void => {
  const cycle = cycleOn(app, core.log);
  cycle(docRead, (params) => core.docs.read(core.cwdOf(params.sessionId), params.path));
  cycle(docComment, async (params) => {
    const session = await core.session(params.sessionId);
    if (session.historyError !== undefined) throw logUnavailable(session.id, session.historyError);
    if ((session.busy() || core.draining()) && session.queue.length >= QUEUE_LIMIT)
      throw queueFull(session.id, QUEUE_LIMIT);
    const cwd = core.cwdOf(session.id);
    const { commentId } = await core.docs.addThread(cwd, params.path, {
      version: params.version,
      anchor: params.anchor,
      intent: params.intent,
      text: params.text,
      author: await humanAuthor(cwd),
    });
    const prompt: ContentBlock[] = [
      {
        type: "text",
        text: docPrompt({
          path: params.path,
          anchor: params.anchor,
          intent: params.intent,
          text: params.text,
        }),
      },
    ];
    try {
      await core.turns.submit(session, {
        prompt,
        doc: { path: params.path, commentId, intent: params.intent },
      });
    } catch (error) {
      if (typeof error === "object" && error !== null && core.turns.docFailures.has(error))
        throw error;
      await core.docs
        .reply(cwd, params.path, commentId, {
          text: "This could not be given to the agent. Ask again.",
          author: { name: "cycle", kind: "agent" },
          resolve: false,
        })
        .then(({ version }) =>
          core.clients.broadcast(DOC_CHANGED, {
            sessionId: session.id,
            path: params.path,
            version,
            comment: { commentId, outcome: "failed" },
          }),
        )
        .catch(() => undefined);
      throw error;
    }
    return { commentId };
  });
};
