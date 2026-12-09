import { randomUUID } from "node:crypto";
import type { ContentBlock, PromptResponse } from "@agentclientprotocol/sdk/experimental/v2";
import { type DocJob, META, type QueueEntry, type QueueReason } from "@cycle/protocol";
import { asPrompt } from "./acp.ts";
import { logUnavailable } from "./errors.ts";
import { firstTitle } from "./first-title.ts";
import { type DocTurnBefore, HISTORY_NOT_SAVED, type Session } from "./session.ts";

type Prompt = {
  prompt: ContentBlock[];
  meta?: Record<string, unknown> | null | undefined;
  doc?: DocJob;
};
type Effects = {
  closing(): boolean;
  draining(): boolean;
  returnStale(s: Session): void;
  markPrompted(s: Session, title?: string): void;
  prepareDoc(s: Session, job: DocJob): Promise<DocTurnBefore | undefined>;
  changed(): void;
  publish(s: Session): Promise<boolean>;
  steer(s: Session, prompt: ContentBlock[]): Promise<PromptResponse | undefined>;
  send(
    s: Session,
    prompt: ContentBlock[],
    stopsBefore: number,
    ready: () => boolean,
  ): Promise<PromptResponse>;
  failed(s: Session, error: unknown): void;
  returnQueue(s: Session, reason: QueueReason): void;
  abandonDoc(s: Session, job: DocJob): void;
};

export class TurnScheduler {
  readonly #reserved = new WeakMap<Session, QueueEntry>();
  readonly docFailures = new WeakSet<object>();
  constructor(private readonly fx: Effects) {}

  async #persist(s: Session): Promise<void> {
    if (!(await this.fx.publish(s)))
      throw logUnavailable(s.id, s.historyError ?? HISTORY_NOT_SAVED);
  }

  async submit(s: Session, inp: Prompt): Promise<PromptResponse> {
    this.fx.returnStale(s);
    if (s.entry.prompted !== true)
      this.fx.markPrompted(
        s,
        s.entry.prompted === false && s.entry.title === undefined
          ? firstTitle(inp.prompt)
          : undefined,
      );
    const sug = inp.meta?.[META.promptSuggestions];
    if (typeof sug === "boolean") s.promptSuggestions = sug;
    if (s.busy() && inp.meta?.[META.steer] === true) {
      const ans = await this.fx.steer(s, inp.prompt);
      if (ans !== undefined) return ans;
    }
    const draining = this.fx.draining();
    if (!s.busy() && !draining) return this.#start(s, inp.prompt, inp.doc);
    const queueId = randomUUID();
    const docPart = inp.doc ? { doc: inp.doc } : {};
    const holdPart = draining ? { hold: "update" as const } : {};
    await s.queue.enqueue(s.id, { queueId, prompt: inp.prompt, ...docPart, ...holdPart }, () =>
      this.#persist(s),
    );
    return { messageId: queueId, _meta: { [META.queued]: true } };
  }

  dispatchNext(s: Session): void {
    if (s.historyError !== undefined || s.closed || this.#reserved.has(s)) return;
    const entry = s.queue.takeNext();
    if (!entry) return;
    this.#reserved.set(s, entry);
    s.queue.dispatching = entry;
    void this.#start(s, asPrompt(entry.prompt), entry.doc, entry).catch(() => undefined);
  }

  restoreReserved(s: Session): boolean {
    const entry = this.#reserved.get(s);
    if (!entry) return false;
    this.#reserved.delete(s);
    s.queue.dispatching = undefined;
    s.queue.restore([entry, ...s.queue.snapshot()]);
    return true;
  }

  afterTurn(s: Session, reason: string): void {
    if (!this.#reserved.has(s)) this.#finishDispatch(s);
    if (reason !== "end_turn")
      this.fx.returnQueue(s, reason === "cancelled" ? "cancelled" : "error");
    else if (!this.fx.draining()) this.dispatchNext(s);
  }

  agentClosed(s: Session): void {
    if (this.#reserved.has(s)) return;
    if (s.queue.dispatching) s.queue.retry(s.queue.dispatching);
    this.#finishDispatch(s);
  }

  #finishDispatch(s: Session): void {
    s.turnGeneration++;
    if (!s.queue.dispatching) return;
    s.queue.dispatching = undefined;
    void this.fx.publish(s);
  }

  async #start(
    s: Session,
    prompt: ContentBlock[],
    doc?: DocJob,
    queued?: QueueEntry,
  ): Promise<PromptResponse> {
    const stopsBefore = s.startingCancels;
    s.beginTurn();
    const gen = s.turnGeneration;
    const turnDoc = doc && {
      job: doc,
      said: new Map<string, string>(),
      lastId: undefined,
      before: this.fx.prepareDoc(s, doc),
    };
    let released = false;
    const claim = () => {
      if (gen !== s.turnGeneration) return false;
      if (!queued) return true;
      if (this.#reserved.get(s) !== queued) return false;
      this.#reserved.delete(s);
      s.turnDoc = turnDoc;
      released = true;
      return true;
    };
    if (!queued) {
      s.turnDoc = turnDoc;
      this.fx.changed();
    }
    try {
      if (queued) await Promise.all([this.#persist(s), turnDoc?.before]);
      else if (turnDoc?.before) await turnDoc.before;
      if (queued && this.#reserved.get(s) !== queued) return { messageId: queued.queueId };
      const res = await this.fx.send(s, prompt, stopsBefore, claim);
      if (queued && released && s.queue.dispatching === queued) {
        s.queue.dispatching = undefined;
        await this.#persist(s);
      }
      return res;
    } catch (e) {
      if (!queued && doc && typeof e === "object" && e !== null) this.docFailures.add(e);
      if (
        gen !== s.turnGeneration ||
        (queued && !released && (this.fx.closing() || !claim())) ||
        (queued && s.queue.dispatching !== queued)
      )
        throw e;
      this.fx.failed(s, e);
      if (queued) {
        s.queue.dispatching = undefined;
        s.queue.retry(queued);
        void this.fx.publish(s);
      }
      this.fx.returnQueue(s, "error");
      throw e;
    }
  }

  dequeue = async (s: Session, queueId: string) => {
    const entry = await s.queue.dequeue(s.id, queueId, () => this.#persist(s));
    if (entry.doc) this.fx.abandonDoc(s, entry.doc);
    return { prompt: entry.prompt };
  };
}
