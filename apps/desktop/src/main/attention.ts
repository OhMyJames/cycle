import type { AppEvent, Translator } from "@cycle/ui";
import { BackgroundNotifications, type NotificationHost } from "./background-notifications.ts";
import type { AttentionNotice, AttentionRound, AttentionSink } from "./watcher.ts";

export type AttentionDeps = NotificationHost & {
  translator: () => Translator;
  emit: (event: AppEvent) => void;
  enabled: () => { session: boolean; loop: boolean };
};

export const MAX_TITLE = 80;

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

const nameOf = (notice: AttentionNotice): string => {
  const line = oneLine(notice.session.title ?? "");
  return line === "" ? folderOf(notice.session.cwd) : line;
};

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
    if (summarized.size === 0) shown.dismiss(SUMMARY_KEY);
  },
});

const summarize = (deps: AttentionDeps, list: AttentionNotice[]): void => {
  const t = deps.translator().t;
  const loops = list.filter(isLoop);
  const mostlyLoop = loops.length * 2 > list.length;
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

let summarized = new Set<string>();

export const heldNotifications = (): number => shown.size;
