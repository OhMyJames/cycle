import type { AppEvent, Translator } from "@cycle/ui";
import { BackgroundNotifications, type NotificationHost } from "./background-notifications.ts";
import type { AttentionNotice, AttentionRound, AttentionSink } from "./watcher.ts";

export type AttentionDeps = NotificationHost & {
  translator: () => Translator;
  emit: (event: AppEvent) => void;
  enabled: () => { session: boolean; loop: boolean };
};

export const [MAX_TITLE, MERGE_AT] = [80, 3];
const SUMMARY_KEY = "attention/summary";
const shown = new BackgroundNotifications();
let summarized = new Set<string>();

const folderOf = (cwd: string) => cwd.split("/").filter(Boolean).at(-1) ?? cwd;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const trunc = (s: string, max: number) => {
  const cp = Array.from(s);
  return cp.length > max ? `${cp.slice(0, max - 1).join("")}…` : s;
};
const clip = (title: string) => trunc(title, MAX_TITLE);
const isLoop = (n: AttentionNotice) => n.session.origin?.kind === "loop";
const nameOf = (n: AttentionNotice) => oneLine(n.session.title ?? "") || folderOf(n.session.cwd);
const nonEmpty = (v: readonly (string | undefined)[]) => v.filter((p): p is string => !!p);
const keyOf = (n: AttentionNotice) => `${n.locationId}/${n.session.sessionId}`;

export const titleOf = (
  n: AttentionNotice,
  t: Translator["t"] = (k) => k,
  withBranch = false,
): string => {
  const o = n.session.origin;
  if (o?.kind === "loop") {
    const parts = nonEmpty([o.run, o.role ? t(`attention.role.${o.role}`) : undefined]);
    return clip(parts.length ? parts.join(" · ") : nameOf(n));
  }
  const [name, branch] = [nameOf(n), n.session.worktree?.branch];
  if (!withBranch || !branch) return clip(name);
  const suffix = ` · ${oneLine(branch)}`;
  return clip(`${trunc(name, Math.max(1, MAX_TITLE - Array.from(suffix).length))}${suffix}`);
};

const subtitleOf = (n: AttentionNotice): string | undefined => {
  const parts = nonEmpty([
    n.session.origin?.kind === "loop" ? n.session.origin.project : undefined,
    n.locationId === "local" ? undefined : n.locationName,
  ]);
  return parts.length ? parts.join(" · ") : undefined;
};

export const notifyAttention = (deps: AttentionDeps): AttentionSink => ({
  notify: ({ notices }: AttentionRound) => {
    const w = deps.enabled();
    const list = notices.filter((n) => (isLoop(n) ? w.loop : w.session));
    if (!list.length) return;
    const t = deps.translator().t;
    if (list.length >= MERGE_AT) {
      const loops = list.filter(isLoop);
      const target = loops.find(
        (n) =>
          n.session.origin?.kind === "loop" && n.session.origin.project && n.session.origin.run,
      );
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
          const o = target?.session.origin;
          if (loops.length * 2 > list.length && o?.kind === "loop" && o.project && o.run)
            deps.emit({ type: "open-loop-ticket", projectKey: o.project, identifier: o.run });
        },
      );
      return;
    }
    const counts = new Map<string, number>();
    for (const n of list) counts.set(nameOf(n), (counts.get(nameOf(n)) ?? 0) + 1);
    for (const n of list) {
      const sub = subtitleOf(n);
      shown.show(
        deps,
        keyOf(n),
        () => ({
          title: titleOf(n, t, !isLoop(n) && (counts.get(nameOf(n)) ?? 0) > 1),
          ...(sub !== undefined ? { subtitle: sub } : {}),
          body: t(`attention.${n.kind}`),
        }),
        () =>
          deps.emit({
            type: "focus-session",
            locationId: n.locationId,
            sessionId: n.session.sessionId,
            ...(n.kind === "needs-you" ? { focus: "pending-permission" as const } : {}),
          }),
      );
    }
  },
  dismiss: (locationId, sessionIds) => {
    for (const id of sessionIds) {
      shown.dismiss(`${locationId}/${id}`);
      summarized.delete(`${locationId}/${id}`);
    }
    if (!summarized.size) shown.dismiss(SUMMARY_KEY);
  },
});

export const heldNotifications = (): number => shown.size;
