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

const keyOf = (n: LoopNotice): string =>
  n.kind === "stuck" ? `${n.kind}:${n.id}` : `${n.kind}:${n.identifier ?? `#${n.id}`}`;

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
  dismiss?: (projectKey: string, notice: LoopNotice) => void;
};

export const noticePoller = (deps: PollDeps) => {
  const seen = new Map<string, Map<string, LoopNotice>>();
  const dismissed = (projectKey: string, gone: Iterable<LoopNotice>) => {
    for (const notice of gone) {
      try {
        deps.dismiss?.(projectKey, notice);
      } catch {}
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
        } catch {}
      }
    }
  };
  return {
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
  open: (projectKey: string, identifier: string | null) => void;
  track: (kind: Alertable["kind"]) => void;
  enabled?: () => boolean;
};

const held = new BackgroundNotifications();

const noticeKeyOf = (projectKey: string, notice: LoopNotice): string =>
  `loop/${projectKey}/${keyOf(notice)}`;

export const dismissAlert = (projectKey: string, notice: LoopNotice): void =>
  held.dismiss(noticeKeyOf(projectKey, notice));

export const heldAlerts = (): number => held.size;

export const showAlert = (deps: AlertDeps) => (projectKey: string, notice: Alertable) => {
  if (deps.enabled?.() === false) return undefined;
  const shown = held.show(
    deps,
    noticeKeyOf(projectKey, notice),
    () => ({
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
