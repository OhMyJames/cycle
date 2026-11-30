// Tells the person, with a system notification, that a Project needs them: Blocked, escalated review, stuck run, stuck
// tracker write or a supervisor note. A session waiting on a permission is NOT told here: the session's own attention
// notification (attention.ts) already does, and a second one would repeat it; nor is the pending-approval queue. Only a
// Notice that was not there at the last read is told, and the first read of a Project says nothing (it is what was
// already there), as `attentionOf` does for sessions. While the window is in front nothing is shown, and it is not
// offered again later (the person saw it on the page). A Notice that goes away takes its notification back.
import type { LoopNotice, LoopNoticesAnswer, LoopProjectInfo } from "@cycle/ui/api";
import { BackgroundNotifications, type NotificationHost } from "./background-notifications.ts";

export type Alertable = LoopNotice & {
  kind: "blocked" | "review" | "stuck" | "intent_stuck" | "supervisor";
};

const KINDS: ReadonlySet<string> = new Set([
  "blocked",
  "review",
  "stuck",
  "intent_stuck",
  "supervisor",
]);

// `stuck` Notices are keyed by notice id so a long-lived round-warning Notice on a ticket does not suppress a later
// stale-heartbeat or watchdog escalation on the same ticket. Other kinds deduplicate per kind+ticket.
const keyOf = (n: LoopNotice): string =>
  n.kind === "stuck" ? `${n.kind}:${n.id}` : `${n.kind}:${n.identifier ?? `#${n.id}`}`;

/**
 * The Notices to tell now: the ones of a told kind not in `before`, deduplicated by kind+ticket within the same poll
 * batch (multiple stuck intents on one ticket fire one notification). `before` undefined is the first read: nothing.
 * Only a `supervisor` Notice may have no ticket.
 */
export const newAlerts = (
  before: ReadonlySet<string> | undefined,
  notices: LoopNotice[],
): Alertable[] => {
  if (before === undefined) return [];
  const seen = new Set<string>();
  const out: Alertable[] = [];
  for (const n of notices) {
    if (!KINDS.has(n.kind)) continue;
    if (n.identifier === null && n.kind !== "supervisor") continue;
    const key = keyOf(n);
    if (before.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(n as Alertable);
  }
  return out;
};

export type PollDeps = {
  projects: () => Promise<LoopProjectInfo[]>;
  read: (projectKey: string) => Promise<LoopNoticesAnswer>;
  alert: (projectKey: string, notice: Alertable) => unknown;
  /** A Notice that was there at the last look is gone: takes its notification back. */
  dismiss?: (projectKey: string, notice: LoopNotice) => void;
};

/** One look at every Project. A Project that cannot be read keeps what was known of it: it is not "all clear". */
export const noticePoller = (deps: PollDeps) => {
  const seen = new Map<string, Map<string, LoopNotice>>();
  const dismissed = (projectKey: string, gone: Iterable<LoopNotice>) => {
    for (const notice of gone) {
      try {
        deps.dismiss?.(projectKey, notice);
      } catch {
        // A notification that cannot be taken back is not a poll that failed.
      }
    }
  };
  let running = false;
  const once = async (): Promise<void> => {
    let projects: LoopProjectInfo[];
    try {
      projects = await deps.projects();
    } catch {
      return;
    }
    // A Project that is gone is forgotten: when it is added again, its first read is a first read.
    const listed = new Set(projects.map((p) => p.projectKey));
    for (const [key, notices] of [...seen]) {
      if (listed.has(key)) continue;
      seen.delete(key);
      dismissed(key, notices.values());
    }
    for (const { projectKey } of projects) {
      const answer = await deps.read(projectKey).catch(() => undefined);
      if (answer?.kind !== "ok") continue;
      const before = seen.get(projectKey);
      const alerts = newAlerts(
        before === undefined ? undefined : new Set(before.keys()),
        answer.notices,
      );
      const known = new Map(answer.notices.map((n) => [keyOf(n), n] as const));
      seen.set(projectKey, known);
      if (before !== undefined)
        dismissed(
          projectKey,
          [...before].filter(([k]) => !known.has(k)).map(([, n]) => n),
        );
      for (const notice of alerts) {
        try {
          deps.alert(projectKey, notice);
        } catch {
          // A notification that cannot be shown is one missed, not a poll that failed.
        }
      }
    }
  };
  return {
    /** A tick that finds the one before still reading does nothing: two would tell the same new Notice twice. */
    async tick(): Promise<void> {
      if (running) return;
      running = true;
      try {
        await once();
      } finally {
        running = false;
      }
    },
  };
};

export type AlertDeps = NotificationHost & {
  say: (kind: Alertable["kind"]) => string;
  /** `identifier` is null for a Notice about the Project itself: its Console. */
  open: (projectKey: string, identifier: string | null) => void;
  track: (kind: Alertable["kind"]) => void;
  /** Whether the person wants Loop notifications (Settings → General). */
  enabled?: () => boolean;
};

const held = new BackgroundNotifications();

const noticeKeyOf = (projectKey: string, notice: LoopNotice): string =>
  `loop/${projectKey}/${keyOf(notice)}`;

/** Takes back the system notification of a Notice that is gone. */
export const dismissAlert = (projectKey: string, notice: LoopNotice): void =>
  held.dismiss(noticeKeyOf(projectKey, notice));

/** How many Loop notifications are held, for the tests. */
export const heldAlerts = (): number => held.size;

/** The system notification for one Notice, only while the window is not in front: on the page the Notice is seen. */
export const showAlert = (deps: AlertDeps) => (projectKey: string, notice: Alertable) => {
  if (deps.enabled?.() === false) return undefined;
  const shown = held.show(
    deps,
    noticeKeyOf(projectKey, notice),
    () => ({
      // The Project key and ticket number identify the Notice without exposing its text.
      title: Array.from(`${projectKey} · ${notice.identifier ?? "Loop"}`)
        .slice(0, 80)
        .join(""),
      body: deps.say(notice.kind),
    }),
    () => deps.open(projectKey, notice.identifier),
  );
  if (shown) deps.track(notice.kind);
  return shown;
};
