import type { Intent, StoreOps } from "../db/store.ts";
import { isNetworkError } from "../network.ts";
import type { Tracker } from "../ports/tracker.ts";
import type { LoopStore } from "../store.ts";
import type { Clock, Config, Issue, Logger, LoopPhase, Stage } from "../types.ts";

export const MAX_ATTEMPTS = 10;
export const BACKOFF_MS = [30_000, 60_000, 120_000, 240_000, 480_000, 600_000] as const;
export const backoffMs = (waits: number): number =>
  BACKOFF_MS[Math.min(waits, BACKOFF_MS.length - 1)] as number;
const [PARALLEL, RECENT] = [4, 50];
type Target = { issueId: number; issueNumber: number };
export const marker = (dedupe: string): string => `<!-- loop:${dedupe} -->`;
export const writeIntent = (
  tx: StoreOps,
  args: {
    run: string;
    issue: Pick<Issue, "id" | "number">;
    kind: "comment" | "move" | "label" | "phase";
    dedupe: string;
    payload: Record<string, unknown>;
  },
): boolean =>
  tx.intent(
    args.run,
    args.kind,
    { issueId: args.issue.id, issueNumber: args.issue.number, ...args.payload },
    args.dedupe,
  );

type Parts = { tracker: Tracker; store: LoopStore; config: Config; clock: Clock; log: Logger };
class IssueNotFound extends Error {}
export const failureKind = (error: unknown): string => {
  if (error instanceof IssueNotFound) return "not_found";
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  return error instanceof Error && isNetworkError(error.message) ? "network" : "error";
};
const targetOf = (intent: Intent): Target | undefined => {
  const p = intent.payload as Partial<Target> | null;
  return p !== null && typeof p.issueId === "number" && typeof p.issueNumber === "number"
    ? { issueId: p.issueId, issueNumber: p.issueNumber }
    : undefined;
};
const stateTypeOf = (config: Config, column: unknown): string => {
  const c = config.columns;
  const id = typeof column === "string" ? c[column as Stage] : column;
  if (id === c.todo) return "unstarted";
  if (id === c.inProgress || id === c.inReview || id === c.blocked) return "started";
  return id === c.done ? "completed" : id === c.canceled ? "canceled" : "other";
};
const KINDS = new Set(["comment", "move", "label", "phase"]);

export class Reconciler {
  readonly #parts: () => Parts;
  readonly #chains = new Map<string, Promise<void>>();
  constructor(parts: () => Parts) {
    this.#parts = parts;
  }

  async flush(issueId?: number, opts: { capMs?: number } = {}): Promise<void> {
    const work = this.#flush(issueId).catch((e) =>
      this.#parts().log(`reconcile: ${failureKind(e)}`),
    );
    if (opts.capMs === undefined) return work;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      work,
      new Promise<void>((r) => {
        timer = setTimeout(r, opts.capMs);
      }),
    ]);
    clearTimeout(timer);
  }

  async #flush(issueId?: number): Promise<void> {
    const lanes = new Map<string, { id: number; phase: boolean }>();
    for (const intent of this.#pending()) {
      const target = targetOf(intent);
      if (!target || (issueId !== undefined && target.issueId !== issueId)) continue;
      const phase = intent.kind === "phase";
      lanes.set(`${target.issueId}:${phase}`, { id: target.issueId, phase });
    }
    const queue = [...lanes.values()];
    await Promise.all(
      Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
        for (let l = queue.shift(); l !== undefined; l = queue.shift())
          await this.#chain(l.id, l.phase);
      }),
    );
  }

  #pending = (): Intent[] =>
    this.#parts()
      .store.transaction((tx) => tx.pendingIntents())
      .filter((i) => KINDS.has(i.kind));

  #chain(issueId: number, phase: boolean): Promise<void> {
    const lane = `${issueId}:${phase}`;
    const next = (this.#chains.get(lane) ?? Promise.resolve())
      .then(() => this.#issue(issueId, phase))
      .catch(() => {});
    this.#chains.set(lane, next);
    void next.then(() => {
      if (this.#chains.get(lane) === next) this.#chains.delete(lane);
    });
    return next;
  }

  async #issue(issueId: number, phase: boolean): Promise<void> {
    const mine = this.#pending().filter(
      (i) => targetOf(i)?.issueId === issueId && (i.kind === "phase") === phase,
    );
    const held = phase
      ? Number.POSITIVE_INFINITY
      : Math.min(
          Number.POSITIVE_INFINITY,
          ...this.#parts()
            .store.transaction((tx) => tx.stuckIntents())
            .filter(
              (i) =>
                (i.kind === "comment" || i.kind === "move") && targetOf(i)?.issueId === issueId,
            )
            .map((i) => i.id),
        );
    for (const intent of mine) {
      if (intent.id > held) continue;
      const current = this.#pending().find((i) => i.id === intent.id);
      if (!current) continue;
      if (
        current.nextAt !== null &&
        Date.parse(current.nextAt) > this.#parts().clock.now().getTime()
      )
        return;
      if (!(await this.#attempt(current))) return;
    }
  }

  async #attempt(intent: Intent): Promise<boolean> {
    const { store, log, clock } = this.#parts();
    try {
      await this.#apply(intent);
      store.transaction((tx) => tx.markIntent(intent.id, "done"));
      return true;
    } catch (e) {
      const kind = failureKind(e);
      if (kind === "network" || kind === "timeout") {
        store.transaction((tx) =>
          tx.deferIntent(
            intent.id,
            kind,
            new Date(clock.now().getTime() + backoffMs(intent.waits)).toISOString(),
          ),
        );
        return false;
      }
      const stuck = kind === "not_found" || intent.attempts + 1 > MAX_ATTEMPTS;
      store.transaction((tx) => {
        tx.markIntent(intent.id, stuck ? "stuck" : "pending", kind);
        if (stuck)
          tx.event(intent.runKey, "intent_stuck", {
            intent: intent.id,
            what: intent.kind,
            failure: kind,
          });
      });
      if (stuck) log(`${intent.runKey}: intent ${intent.dedupe} is stuck (${kind})`);
      return false;
    }
  }

  async #get(number: number): Promise<Issue> {
    try {
      return await this.#parts().tracker.get(number);
    } catch (e) {
      if (e instanceof Error && /not found|\b404\b/i.test(e.message))
        throw new IssueNotFound("work item not found");
      throw e;
    }
  }

  async #apply(intent: Intent): Promise<void> {
    const { tracker, config, store } = this.#parts();
    const [target, p] = [targetOf(intent) as Target, intent.payload as Record<string, unknown>];
    const superseded = () =>
      this.#pending().some(
        (i) => i.kind === intent.kind && i.runKey === intent.runKey && i.id > intent.id,
      );
    if (intent.kind === "phase") {
      if (superseded()) return;
      await tracker.setLoopPhase(
        await this.#get(target.issueNumber),
        p.phase as LoopPhase | null,
        new Date(p.at as string),
      );
      return;
    }
    const issue = await this.#get(target.issueNumber);
    if (intent.kind === "move") {
      const to = p.to as Stage;
      if (superseded()) return;
      const run = store.load(intent.runKey);
      if (run) {
        const cancelled =
          run.phase === "done" && store.latestEvent(intent.runKey, "run_cancelled") !== undefined;
        if (
          (to === "blocked" && run.phase !== "blocked") ||
          (to === "inProgress" &&
            (run.phase === "blocked" ||
              cancelled ||
              (run.phase === "done" && p.from === undefined)))
        )
          return;
      }
      if (issue.columnId === config.columns[to]) return;
      const wanted = [p.from].flat();
      if (
        !wanted.some((f) => typeof f === "string" && config.columns[f as Stage] === issue.columnId)
      ) {
        store.transaction((tx) =>
          tx.event(intent.runKey, "intent_overridden", {
            intent: "move",
            from: stateTypeOf(config, wanted[0]),
            at: stateTypeOf(config, issue.columnId),
          }),
        );
        return;
      }
      await tracker.move(issue, to);
    } else if (intent.kind === "label") {
      const labelId = p.labelId as number;
      const has = issue.labelIds.includes(labelId);
      if (p.add === true ? !has : has)
        await (p.add === true
          ? tracker.addLabel(issue, labelId)
          : tracker.removeLabel(issue, labelId));
    } else {
      const tag = marker(intent.dedupe);
      if (!(await tracker.listComments(issue)).slice(-RECENT).some((c) => c.body.includes(tag)))
        await tracker.comment(issue, `${p.body as string}\n\n${tag}`);
    }
  }
}
