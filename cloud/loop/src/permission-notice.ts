import { PHASE_NAMES } from "./engine/flow.ts";
import { type Reconciler, writeIntent } from "./engine/reconcile.ts";
import type { LoopStore, RunRecord } from "./store.ts";

type Timer = (fn: () => void, ms: number) => unknown;
export type PermissionNoticeDeps = {
  delayMs: () => number;
  fire: (sessionId: string, title: string, since: Date) => Promise<void>;
  now: () => Date;
  setTimer?: Timer;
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
    const set: Timer =
      this.#d.setTimer ??
      ((fn, wait) => {
        const t = setTimeout(fn, wait);
        t.unref?.();
        return t;
      });
    const handle = set(() => {
      this.#timers.delete(sessionId);
      void this.#d.fire(sessionId, title, since).catch(() => {});
    }, ms);
    this.#timers.set(sessionId, handle);
  }
  answered(sessionId: string): void {
    if (!this.#timers.has(sessionId)) return;
    this.#clear(this.#timers.get(sessionId));
    this.#timers.delete(sessionId);
  }
  close(): void {
    for (const h of this.#timers.values()) this.#clear(h);
    this.#timers.clear();
  }
  #clear(handle: unknown): void {
    (this.#d.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(handle);
  }
}

const excerpt = (title: string): string => {
  const lines = title.replaceAll("```", "'''").split("\n").slice(0, 3).join("\n");
  const chars = Array.from(lines);
  return chars.length > 300 ? `${chars.slice(0, 299).join("")}…` : lines;
};

export const permissionComment = (a: {
  phase: string;
  minutes: number;
  sessionKind: string;
  title: string;
}): string => {
  const shown = excerpt(a.title.trim());
  const request = shown === "" ? "" : `\n\n\`\`\`\n${shown}\n\`\`\``;
  return `自动化在「${PHASE_NAMES[a.phase] ?? a.phase}」等人批准一个请求，已等 ${a.minutes} 分钟（${a.sessionKind} 会话）：${request}\n\n请在 Cycle 桌面端打开这个会话，允许或拒绝。在那之前自动化会一直等。`;
};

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

export const fireWaiting = async (
  d: {
    store: LoopStore;
    reconcile: Pick<Reconciler, "flush">;
    now: () => Date;
    stillWaiting: (sessionId: string) => boolean;
    sessionKind: (run: RunRecord, sessionId: string) => string | undefined;
  },
  sessionId: string,
  title: string,
  since: Date,
): Promise<boolean> => {
  if (!d.stillWaiting(sessionId)) return false;
  const run = (await d.store.unfinished()).find((r) => d.sessionKind(r, sessionId) !== undefined);
  if (!run || run.phase === "blocked" || run.phase === "done") return false;
  const minutes = Math.max(1, Math.round((d.now().getTime() - since.getTime()) / 60_000));
  const sessionKind = d.sessionKind(run, sessionId) ?? "dev";
  return tellWaiting(d, run, {
    body: permissionComment({ phase: run.phase, minutes, sessionKind, title }),
    dedupe: `permission_wait:${sessionId}:${since.toISOString()}`,
    minutes,
  });
};
