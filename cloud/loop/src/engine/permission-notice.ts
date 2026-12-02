// D27: a session of a run that has waited for a person longer than `permissionNoticeMs` gets one comment on its work
// item, so the tracker tells whoever follows it. The loop still waits: it does not answer the request. One comment per
// stretch of waiting; once every request of the session is answered, the next wait is timed afresh. 0 is off.

import type { LoopStore, RunRecord } from "../store.ts";
import { PHASE_NAMES } from "./flow.ts";
import { type Reconciler, writeIntent } from "./reconcile.ts";

export type PermissionNoticeDeps = {
  /** Read at the start of each wait, so a changed `tuning` holds for the next one. */
  delayMs: () => number;
  /** The wait has lasted `delayMs`: tell the work item, if the session still waits. */
  fire: (sessionId: string, title: string, since: Date) => Promise<void>;
  now: () => Date;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export class PermissionNotices {
  readonly #d: PermissionNoticeDeps;
  readonly #timers = new Map<string, unknown>();

  constructor(deps: PermissionNoticeDeps) {
    this.#d = deps;
  }

  waiting(sessionId: string, title: string): void {
    const ms = this.#d.delayMs();
    if (ms <= 0 || this.#timers.has(sessionId)) return;
    const since = this.#d.now();
    const set = this.#d.setTimer ?? ((fn, wait) => setTimeout(fn, wait));
    const handle = set(() => {
      this.#timers.delete(sessionId);
      void this.#d.fire(sessionId, title, since).catch(() => {});
    }, ms);
    this.#timers.set(sessionId, handle);
  }

  answered(sessionId: string): void {
    const handle = this.#timers.get(sessionId);
    if (handle === undefined) return;
    this.#timers.delete(sessionId);
    this.#clear(handle);
  }

  close(): void {
    for (const handle of this.#timers.values()) this.#clear(handle);
    this.#timers.clear();
  }

  #clear(handle: unknown): void {
    (this.#d.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(handle);
  }
}

const TITLE_LINES = 3;
const TITLE_CHARS = 300;

/** The request's title as the comment shows it: its first lines, cut short, with no code fence inside. */
const titleExcerpt = (title: string): string => {
  const lines = title.replaceAll("```", "'''").split("\n").slice(0, TITLE_LINES).join("\n");
  const chars = Array.from(lines);
  return chars.length > TITLE_CHARS ? `${chars.slice(0, TITLE_CHARS - 1).join("")}…` : lines;
};

export const permissionComment = (args: {
  phase: string;
  minutes: number;
  sessionKind: string;
  title: string;
}): string => {
  const phase = PHASE_NAMES[args.phase] ?? args.phase;
  const excerpt = titleExcerpt(args.title.trim());
  const request = excerpt === "" ? "" : `\n\n\`\`\`\n${excerpt}\n\`\`\``;
  return `自动化在「${phase}」等人批准一个请求，已等 ${args.minutes} 分钟（${args.sessionKind} 会话）：${request}\n\n请在 Cycle 桌面端打开这个会话，允许或拒绝。在那之前自动化会一直等。`;
};

/** One comment on the run's work item (once per `dedupe`) and a `permission_noticed` event with it, then sent. */
export const tellWaiting = async (
  d: { store: LoopStore; reconcile: Pick<Reconciler, "flush"> },
  run: RunRecord,
  note: { body: string; dedupe: string; minutes: number },
): Promise<boolean> => {
  const issue = { id: run.issueId, number: run.issueNumber };
  const written = d.store.transaction((tx) => {
    const payload = { body: note.body };
    if (!writeIntent(tx, { run: run.key, issue, kind: "comment", dedupe: note.dedupe, payload }))
      return false;
    tx.event(run.key, "permission_noticed", { minutes: note.minutes });
    return true;
  });
  if (written) await d.reconcile.flush(issue.id, { capMs: 10_000 });
  return written;
};
