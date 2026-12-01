import { randomUUID } from "node:crypto";
import type { ContentBlock, PromptResponse } from "@agentclientprotocol/sdk/experimental/v2";
import { type DocJob, META, type QueueEntry, type QueueReason } from "@cycle/protocol";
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
  closing(): boolean;
  draining(): boolean;
  returnStale(session: Session): void;
  markPrompted(session: Session, title?: string): void;
  docVersion(session: Session, path: string): Promise<string | undefined>;
  changed(): void;
  publish(session: Session): Promise<boolean>;
  steer(session: Session, prompt: ContentBlock[]): Promise<PromptResponse | undefined>;
  send(
    session: Session,
    prompt: ContentBlock[],
    stopsBefore: number,
    ready: () => boolean,
  ): Promise<PromptResponse>;
  failed(session: Session, error: unknown): void;
  returnQueue(session: Session, reason: QueueReason): void;
  abandonDoc(session: Session, job: DocJob): void;
};

export class TurnScheduler {
  readonly #reserved = new WeakMap<Session, QueueEntry>();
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
    if (session.historyError !== undefined || session.closed || this.#reserved.has(session)) return;
    const entry = session.queue.takeNext();
    if (!entry) return;
    this.#reserved.set(session, entry);
    session.queue.dispatching = entry;
    void this.#start(session, asPrompt(entry.prompt), entry.doc, entry).catch(() => undefined);
  }

  restoreReserved(session: Session): boolean {
    const entry = this.#reserved.get(session);
    if (entry) {
      this.#reserved.delete(session);
      session.queue.dispatching = undefined;
      session.queue.restore([entry, ...session.queue.snapshot()]);
      return true;
    }
    return false;
  }

  afterTurn(session: Session, reason: string): void {
    if (!this.#reserved.has(session)) this.#finishDispatch(session);
    if (reason !== "end_turn")
      this.effects.returnQueue(session, reason === "cancelled" ? "cancelled" : "error");
    else if (!this.effects.draining()) this.dispatchNext(session);
  }

  agentClosed(session: Session): void {
    if (this.#reserved.has(session)) return;
    const entry = session.queue.dispatching;
    if (entry) session.queue.retry(entry);
    this.#finishDispatch(session);
  }

  #finishDispatch(session: Session): void {
    session.turnGeneration++;
    if (!session.queue.dispatching) return;
    session.queue.dispatching = undefined;
    void this.effects.publish(session);
  }

  async #start(
    session: Session,
    prompt: ContentBlock[],
    doc?: DocJob,
    queued?: QueueEntry,
  ): Promise<PromptResponse> {
    const stopsBefore = session.startingCancels;
    session.beginTurn();
    const generation = session.turnGeneration;
    const turnDoc: Session["turnDoc"] = doc && {
      job: doc,
      said: new Map(),
      lastId: undefined,
      before: this.effects.docVersion(session, doc.path),
    };
    let released = false;
    const claim = () => {
      if (generation !== session.turnGeneration) return false;
      if (!queued) return true;
      if (this.#reserved.get(session) !== queued) return false;
      this.#reserved.delete(session);
      session.turnDoc = turnDoc;
      released = true;
      return true;
    };
    if (!queued) {
      session.turnDoc = turnDoc;
      this.effects.changed();
    }
    try {
      const before = turnDoc?.before;
      if (queued) await Promise.all([this.#persist(session), before]);
      else if (before) await before;
      if (queued && this.#reserved.get(session) !== queued) return { messageId: queued.queueId };
      const response = await this.effects.send(session, prompt, stopsBefore, claim);
      if (queued && released && session.queue.dispatching === queued) {
        session.queue.dispatching = undefined;
        await this.#persist(session);
      }
      return response;
    } catch (error) {
      if (!queued && doc && typeof error === "object" && error !== null)
        this.docFailures.add(error);
      if (generation !== session.turnGeneration) throw error;
      if (queued && !released && (this.effects.closing() || !claim())) throw error;
      if (queued && session.queue.dispatching !== queued) throw error;
      this.effects.failed(session, error);
      if (queued) {
        session.queue.dispatching = undefined;
        session.queue.retry(queued);
        void this.effects.publish(session);
      }
      this.effects.returnQueue(session, "error");
      throw error;
    }
  }

  async dequeue(session: Session, queueId: string) {
    const entry = await session.queue.dequeue(session.id, queueId, () => this.#persist(session));
    if (entry.doc) this.effects.abandonDoc(session, entry.doc);
    return { prompt: entry.prompt };
  }
}
