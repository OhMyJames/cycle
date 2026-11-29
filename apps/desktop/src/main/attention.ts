// Tells the person, with a notification, that a session wants them while the app is not in front of them. The parts that
// are Electron's (the window, Notification) come in as arguments, so this is tested without Electron, and the whole of what
// it decides is the few lines below.
import type { AppEvent, Translator } from "@cycle/ui";
import { BackgroundNotifications, type NotificationHost } from "./background-notifications.ts";
import type { AttentionNotice, AttentionRound, AttentionSink } from "./watcher.ts";

export type AttentionDeps = NotificationHost & {
  /** The language of what is said, asked for each notification: the person may have changed it since the start. */
  translator: () => Translator;
  emit: (event: AppEvent) => void;
  /** Which kinds the person wants, asked each time: they may have changed it since the start. */
  enabled: () => { session: boolean; loop: boolean };
};

/** The longest title of a notification: a session's title is the agent's or the daemon's word, and may be long. */
export const MAX_TITLE = 80;

/** From this many notifications in one reading, one says them all. */
export const MERGE_AT = 3;

const folderOf = (cwd: string): string => cwd.split("/").filter(Boolean).at(-1) ?? cwd;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const clip = (title: string): string =>
  Array.from(title).length > MAX_TITLE
    ? `${Array.from(title)
        .slice(0, MAX_TITLE - 1)
        .join("")}…`
    : title;

const isLoop = (notice: AttentionNotice): boolean => notice.session.origin?.kind === "loop";

/** The session's own words, or its folder when it says nothing. */
const nameOf = (notice: AttentionNotice): string => {
  const line = oneLine(notice.session.title ?? "");
  return line === "" ? folderOf(notice.session.cwd) : line;
};

/**
 * One line, no longer than a notification can use. A Loop session is `run · role`; a person's is its title (or folder),
 * with its branch when `withBranch` (another notification of the same reading has the same name).
 */
export const titleOf = (
  notice: AttentionNotice,
  t: Translator["t"] = (key) => key,
  withBranch = false,
): string => {
  const origin = notice.session.origin;
  if (origin?.kind === "loop") {
    const role = origin.role === undefined ? undefined : t(`attention.role.${origin.role}`);
    const parts = [origin.run, role].filter((p): p is string => p !== undefined && p !== "");
    if (parts.length > 0) return clip(parts.join(" · "));
    return clip(nameOf(notice));
  }
  const branch = notice.session.worktree?.branch;
  const name = nameOf(notice);
  if (withBranch && branch !== undefined && branch !== "") {
    const suffix = ` · ${oneLine(branch)}`;
    const room = Math.max(1, MAX_TITLE - Array.from(suffix).length);
    return clip(
      `${
        Array.from(name).length > room
          ? `${Array.from(name)
              .slice(0, room - 1)
              .join("")}…`
          : name
      }${suffix}`,
    );
  }
  return clip(name);
};

/** Project of a Loop session (and the machine when it is not this one); a person's session says only the machine. */
const subtitleOf = (notice: AttentionNotice): string | undefined => {
  const where = notice.locationId === "local" ? undefined : notice.locationName;
  const project =
    notice.session.origin?.kind === "loop" ? notice.session.origin.project : undefined;
  const parts = [project, where].filter((p): p is string => p !== undefined && p !== "");
  return parts.length > 0 ? parts.join(" · ") : undefined;
};

const keyOf = (notice: AttentionNotice): string =>
  `${notice.locationId}/${notice.session.sessionId}`;

const shown = new BackgroundNotifications();

/**
 * What the manager calls. While the window is in front the person can see the sidebar, and a notification would only
 * repeat it: it is for when they are elsewhere. Pressing one brings the window back and shows the session.
 */
export const notifyAttention = (deps: AttentionDeps): AttentionSink => ({
  notify: ({ notices }: AttentionRound) => {
    const wanted = deps.enabled();
    const list = notices.filter((n) => (isLoop(n) ? wanted.loop : wanted.session));
    if (list.length === 0) return;
    const t = deps.translator().t;
    if (list.length >= MERGE_AT) {
      summarize(deps, list);
      return;
    }
    const names = new Map<string, number>();
    for (const n of list) names.set(nameOf(n), (names.get(nameOf(n)) ?? 0) + 1);
    for (const notice of list) {
      const subtitle = subtitleOf(notice);
      shown.show(
        deps,
        keyOf(notice),
        () => ({
          title: titleOf(notice, t, !isLoop(notice) && (names.get(nameOf(notice)) ?? 0) > 1),
          ...(subtitle !== undefined ? { subtitle } : {}),
          body: t(`attention.${notice.kind}`),
        }),
        () => {
          deps.emit({
            type: "focus-session",
            locationId: notice.locationId,
            sessionId: notice.session.sessionId,
            ...(notice.kind === "needs-you" ? { focus: "pending-permission" as const } : {}),
          });
        },
      );
    }
  },
  dismiss: (locationId, sessionIds) => {
    for (const id of sessionIds) {
      shown.dismiss(`${locationId}/${id}`);
      summarized.delete(`${locationId}/${id}`);
    }
    // The summary stands for its sessions: when none of them is left asking, it goes too.
    if (summarized.size === 0) shown.dismiss(SUMMARY_KEY);
  },
});

/** Several at once are one notification: the ones it stands for are taken back, and pressing it opens Loop or the list. */
const summarize = (deps: AttentionDeps, list: AttentionNotice[]): void => {
  const t = deps.translator().t;
  const loops = list.filter(isLoop);
  const mostlyLoop = loops.length * 2 > list.length;
  // One of the Loop sessions names where to go; without one, only the window comes back.
  const target = loops.find((n) => n.session.origin?.project && n.session.origin.run);
  for (const n of list) shown.dismiss(keyOf(n));
  summarized = new Set(list.map(keyOf));
  shown.show(
    deps,
    SUMMARY_KEY,
    () => ({
      title: t("attention.summary", { count: list.length }),
      body: t("attention.summary.body"),
    }),
    () => {
      const origin = target?.session.origin;
      if (mostlyLoop && origin?.project !== undefined && origin.run !== undefined)
        deps.emit({ type: "open-loop-ticket", projectKey: origin.project, identifier: origin.run });
    },
  );
};

const SUMMARY_KEY = "attention/summary";

/** The sessions the summary on show stands for. */
let summarized = new Set<string>();

/** How many notifications are being held, for the tests. */
export const heldNotifications = (): number => shown.size;
