import { useEffect, useState } from "react";
import type { ContextState } from "../model/conversation.ts";
import { useI18n } from "./i18n.tsx";
import { MessageIcon } from "./icons.tsx";
import { NoticeLine } from "./notice-line.tsx";
import { sessionTitle } from "./session-list.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";

export const LONG_CONTEXT = 200_000;
export const IDLE_MS = 55 * 60_000;
export const IDLE_CONTEXT = 100_000;

export const HIGH_RATIO = 0.75;
export const REPEATED_COMPACTIONS = 3;

export type HintReason = "context" | "idle" | "high_ratio" | "repeated_compaction";

export const highRatio = (usage: ContextState["usage"]): boolean =>
  usage !== undefined &&
  usage.beforeCompaction !== true &&
  usage.size > 0 &&
  usage.used / usage.size >= HIGH_RATIO;

const dismissals = new Map<string, { updatedAt: string | undefined; compactions: number }>();

export function useContinueHint(params: {
  locationId: string;
  sessionId: string | undefined;
  sessionKey: string;
  idle: boolean;
  connected: boolean;
  context: ContextState | undefined;
}) {
  const { locationId, sessionId, sessionKey, idle, connected, context } = params;
  const store = useAppStore();
  const canMention = useAppState(
    (s) => s.status[locationId]?.capabilities?.sessionMentions === true,
  );
  const session = useAppState((s) =>
    sessionId === undefined
      ? undefined
      : s.sessions[locationId]?.find((x) => x.sessionId === sessionId),
  );
  const updatedAt = session?.updatedAt;
  const [, redraw] = useState(0);
  const [lateFor, setLateFor] = useState<string | undefined>();
  const late = updatedAt !== undefined && lateFor === updatedAt;
  useEffect(() => {
    const at = updatedAt === undefined ? Number.NaN : Date.parse(updatedAt);
    if (updatedAt === undefined || Number.isNaN(at)) return;
    const wait = at + IDLE_MS - Date.now();
    if (wait <= 0) {
      setLateFor(updatedAt);
      return;
    }
    const timer = setTimeout(() => setLateFor(updatedAt), Math.min(wait, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [updatedAt]);

  const usage = context?.usage;
  const used = usage !== undefined && usage.beforeCompaction !== true ? usage.used : 0;
  const compactions = context?.compactions ?? 0;
  const reason: HintReason | undefined =
    compactions >= REPEATED_COMPACTIONS
      ? "repeated_compaction"
      : used > LONG_CONTEXT
        ? "context"
        : highRatio(usage)
          ? "high_ratio"
          : late && used > IDLE_CONTEXT
            ? "idle"
            : undefined;
  const was = dismissals.get(sessionKey);
  const dismissed =
    was !== undefined && was.updatedAt === updatedAt && was.compactions === compactions;
  const shown =
    reason !== undefined &&
    sessionId !== undefined &&
    session !== undefined &&
    idle &&
    (session.background ?? 0) === 0 &&
    connected &&
    canMention &&
    !dismissed;

  useEffect(() => {
    if (shown) store.track("continue_hint_shown", { reason });
  }, [shown, reason, store]);

  return {
    reason: shown ? reason : undefined,
    session,
    dismiss: () => {
      dismissals.set(sessionKey, { updatedAt, compactions });
      redraw((n) => n + 1);
    },
  };
}

export function ContinueNotice(params: Parameters<typeof useContinueHint>[0]) {
  const { t } = useI18n();
  const store = useAppStore();
  const { reason, session, dismiss } = useContinueHint(params);
  const { locationId, sessionId } = params;
  if (reason === undefined || session === undefined || sessionId === undefined) return null;
  return (
    <NoticeLine
      kind="continue"
      tone="info"
      icon={<MessageIcon />}
      text={t(`composer.continue.${reason}` as const)}
      action={{
        label: t("composer.continue.action"),
        onAction: () => {
          if (store.continueInNewSession(locationId, sessionId, sessionTitle(session)))
            store.track("continue_hint_used", { reason });
        },
      }}
      onDismiss={dismiss}
    />
  );
}
