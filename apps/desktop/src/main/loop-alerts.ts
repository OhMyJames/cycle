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
const keyOf = (n: LoopNotice) =>
  n.kind === "stuck" ? `${n.kind}:${n.id}` : `${n.kind}:${n.identifier ?? `#${n.id}`}`;

export const newAlerts = (
  before: ReadonlySet<string> | undefined,
  notices: LoopNotice[],
): Alertable[] => {
  if (!before) return [];
  const [seen, out] = [new Set<string>(), [] as Alertable[]];
  for (const n of notices) {
    if (!KINDS.has(n.kind) || (n.identifier === null && n.kind !== "supervisor")) continue;
    const k = keyOf(n);
    if (before.has(k) || seen.has(k)) continue;
    seen.add(k);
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
  const dismissed = (pk: string, gone: Iterable<LoopNotice>) => {
    for (const n of gone) {
      try {
        deps.dismiss?.(pk, n);
      } catch {}
    }
  };
  let running = false;
  return {
    async tick(): Promise<void> {
      if (running) return;
      running = true;
      try {
        let projects: LoopProjectInfo[];
        try {
          projects = await deps.projects();
        } catch {
          return;
        }
        const listed = new Set(projects.map((p) => p.projectKey));
        for (const [k, ns] of [...seen]) {
          if (!listed.has(k)) {
            seen.delete(k);
            dismissed(k, ns.values());
          }
        }
        for (const { projectKey: pk } of projects) {
          const ans = await deps.read(pk).catch(() => undefined);
          if (ans?.kind !== "ok") continue;
          const before = seen.get(pk);
          const alerts = newAlerts(before ? new Set(before.keys()) : undefined, ans.notices);
          const known = new Map(ans.notices.map((n) => [keyOf(n), n] as const));
          seen.set(pk, known);
          if (before)
            dismissed(
              pk,
              [...before].filter(([k]) => !known.has(k)).map(([, n]) => n),
            );
          for (const n of alerts) {
            try {
              deps.alert(pk, n);
            } catch {}
          }
        }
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
const noticeKeyOf = (pk: string, n: LoopNotice) => `loop/${pk}/${keyOf(n)}`;
export const dismissAlert = (pk: string, n: LoopNotice): void => held.dismiss(noticeKeyOf(pk, n));
export const heldAlerts = (): number => held.size;

export const showAlert = (deps: AlertDeps) => (pk: string, n: Alertable) => {
  if (deps.enabled?.() === false) return undefined;
  const title = Array.from(`${pk} · ${n.identifier ?? "Loop"}`)
    .slice(0, 80)
    .join("");
  const s = held.show(
    deps,
    noticeKeyOf(pk, n),
    () => ({ title, body: deps.say(n.kind) }),
    () => deps.open(pk, n.identifier),
  );
  if (s) deps.track(n.kind);
  return s;
};
