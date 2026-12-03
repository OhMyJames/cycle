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

const askerOf = (conversation: Conversation, subagentId: string): string | undefined => {
  const call = subagentCallOf(conversation, subagentId);
  return call !== undefined ? toolDescription(call) : undefined;
};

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

export function PendingRequest({
  permissions,
  conversation,
  connected,
  sessionKey,
}: {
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
