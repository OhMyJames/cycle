import { useEffect, useRef } from "react";
import type { ConnectionState, PermissionRequest } from "../api.ts";
import { type Conversation, subagentCallOf } from "../model/conversation.ts";
import { viewKey } from "../store/index.ts";
import { FormCard } from "./form.tsx";
import { useI18n } from "./i18n.tsx";
import { PermissionCard } from "./permission.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { toolDescription } from "./tool.tsx";

/** What the sub-agent that asks was sent to do, as its own card titles it; undefined when that is not known. */
const askerOf = (conversation: Conversation, subagentId: string): string | undefined => {
  const call = subagentCallOf(conversation, subagentId);
  return call !== undefined ? toolDescription(call) : undefined;
};

/**
 * What the main column shows with no session open: a way to start one, or why the location cannot, and what to do
 * about it.
 */
export function NoSession({
  locationId,
  state,
  error,
  incompatible,
  onNewSession,
}: {
  locationId: string | undefined;
  state: ConnectionState | undefined;
  error: string | undefined;
  incompatible: boolean;
  /** Undefined when no location can have a session started. */
  onNewSession: (() => void) | undefined;
}) {
  const store = useAppStore();
  const { t } = useI18n();
  return (
    <div data-slot="empty">
      {state === "connected" ? (
        <StateBlock
          tone="empty"
          title={t("empty.chooseOrStart")}
          action={
            onNewSession !== undefined
              ? { label: t("empty.startSession"), onAction: onNewSession }
              : undefined
          }
        />
      ) : incompatible ? (
        // Connecting again would not change it: why, and where it says what to update.
        <StateBlock
          tone="away"
          title={t("location.notConnected")}
          body={t("location.incompatible")}
        />
      ) : state === "connecting" || state === "reconnecting" ? (
        <StateBlock tone="loading" title={t("location.connecting")} />
      ) : (
        <StateBlock
          tone="error"
          title={t("location.notConnected")}
          reason={error}
          action={
            locationId !== undefined
              ? {
                  label: t("location.connectAgain"),
                  onAction: () => void store.connectLocation(locationId),
                }
              : undefined
          }
        />
      )}
    </div>
  );
}

/** One request at a time, in the order they came: the one to answer, and how many wait behind it. */
export function PendingRequest({
  permissions,
  conversation,
  connected,
  sessionKey,
}: {
  /** The open session's key once its messages are loaded. */
  sessionKey?: string | undefined;
  permissions: readonly PermissionRequest[];
  conversation: Conversation | undefined;
  connected: boolean;
}) {
  const store = useAppStore();
  const request = permissions[0];
  const locate = useAppState((s) => s.locatePermission);
  const located =
    locate !== undefined &&
    sessionKey !== undefined &&
    viewKey(locate.locationId, locate.sessionId) === sessionKey;
  const root = useRef<HTMLDivElement>(null);
  // A notification asked for the waiting request: once the session has loaded, bring its card into view and mark it a moment.
  useEffect(() => {
    if (!located) return;
    store.clearLocatePermission();
    const card = root.current?.querySelector<HTMLElement>('[data-slot="permission"]');
    if (card == null) return;
    card.scrollIntoView({ block: "center" });
    card.focus({ preventScroll: true });
    card.setAttribute("data-located", "");
    setTimeout(() => card.removeAttribute("data-located"), 2000);
  }, [located, store]);
  return (
    <div ref={root} data-slot="permissions">
      {request === undefined ? null : request.form !== undefined ? (
        <FormCard
          key={request.key}
          request={{ ...request, form: request.form }}
          disabled={!connected}
          onAnswer={store.answerForm}
        />
      ) : (
        <PermissionCard
          key={request.key}
          request={request}
          asker={
            request.subagentId !== undefined && conversation !== undefined
              ? (askerOf(conversation, request.subagentId) ?? "")
              : undefined
          }
          disabled={!connected}
          onAnswer={store.answerPermission}
          waiting={permissions.length - 1}
        />
      )}
    </div>
  );
}
