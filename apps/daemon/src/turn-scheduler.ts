import { randomUUID } from "node:crypto";
import type { ContentBlock, PromptResponse } from "@agentclientprotocol/sdk/experimental/v2";
import { type DocJob, META, type QueueEntry } from "@cycle/protocol";
import { asPrompt } from "./acp.ts";
import { logUnavailable } from "./errors.ts";
import { firstTitle } from "./first-title.ts";
import { HISTORY_NOT_SAVED, type Session } from "./session.ts";

type Prompt = {
  prompt: ContentBlock[];
  meta?: Record<string, unknown> | null | undefined;
  doc?: DocJob;
};

type Effects = {
  draining(): boolean;
  returnStale(session: Session): void;
  markPrompted(session: Session, title?: string): void;
  docVersion(session: Session, path: string): Promise<string | undefined>;
  changed(): void;
  publish(session: Session): Promise<boolean>;
  steer(session: Session, prompt: ContentBlock[]): Promise<PromptResponse | undefined>;
  send(session: Session, prompt: ContentBlock[]): Promise<PromptResponse>;
  failed(session: Session, error: unknown): void;
  returnFailed(session: Session): void;
  abandonDoc(session: Session, job: DocJob): void;
};

export class TurnScheduler {
  readonly docFailures = new WeakSet<object>();
  constructor(private readonly effects: Effects) {}

  async #persist(session: Session): Promise<void> {
    if (!(await this.effects.publish(session)))
      throw logUnavailable(session.id, session.historyError ?? HISTORY_NOT_SAVED);
  }

  async submit(session: Session, input: Prompt): Promise<PromptResponse> {
    this.effects.returnStale(session);
    if (session.entry.prompted !== true) {
      const title =
        session.entry.prompted === false && session.entry.title === undefined
          ? firstTitle(input.prompt)
          : undefined;
      this.effects.markPrompted(session, title);
    }
    const suggestions = input.meta?.[META.promptSuggestions];
    if (typeof suggestions === "boolean") session.promptSuggestions = suggestions;
    if (session.busy() && input.meta?.[META.steer] === true) {
      const answer = await this.effects.steer(session, input.prompt);
      if (answer !== undefined) return answer;
    }
    const draining = this.effects.draining();
    if (!session.busy() && !draining) return this.#start(session, input.prompt, input.doc);
    const queueId = randomUUID();
    await session.queue.enqueue(
      session.id,
      {
        queueId,
        prompt: input.prompt,
        ...(input.doc && { doc: input.doc }),
        ...(draining && { hold: "update" }),
      },
      () => this.#persist(session),
    );
    return { messageId: queueId, _meta: { [META.queued]: true } };
  }

  dispatchNext(session: Session): void {
    const entry = session.queue.takeNext();
    if (!entry) return;
    void this.effects.publish(session);
    void this.#start(session, asPrompt(entry.prompt), entry.doc, entry).catch(() => undefined);
  }

  async #start(
    session: Session,
    prompt: ContentBlock[],
    doc?: DocJob,
    queued?: QueueEntry,
  ): Promise<PromptResponse> {
    session.beginTurn(doc, (path) => this.effects.docVersion(session, path));
    if (!queued) this.effects.changed();
    try {
      if (session.turnDoc) await session.turnDoc.before;
      return await this.effects.send(session, prompt);
    } catch (error) {
      this.effects.failed(session, error);
      if (queued) session.queue.retry(queued);
      else if (doc && typeof error === "object" && error !== null) this.docFailures.add(error);
      this.effects.returnFailed(session);
      throw error;
    }
  }

  async dequeue(session: Session, queueId: string) {
    const entry = await session.queue.dequeue(session.id, queueId, () => this.#persist(session));
    if (entry.doc) this.effects.abandonDoc(session, entry.doc);
    return { prompt: entry.prompt };
  }
}
