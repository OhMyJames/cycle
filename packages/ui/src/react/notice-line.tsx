import { Button } from "@ui-sdk/react/button";
import type { ReactNode } from "react";
import type { AppState } from "../store/index.ts";
import { useI18n } from "./i18n.tsx";
import { CloseIcon, ErrorCircleIcon, RefreshIcon, WarningIcon } from "./icons.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";

export function NoticeLine({
  kind,
  tone,
  icon,
  text,
  busy = false,
  action,
  onDismiss,
}: {
  kind?: string | undefined;
  tone: "info" | "warning" | "error";
  icon: ReactNode;
  text: string;
  busy?: boolean;
  action?: { label: string; onAction: () => void } | undefined;
  onDismiss?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  return (
    <div
      data-slot="notice-line"
      data-kind={kind}
      data-tone={tone}
      data-busy={busy || undefined}
      role={tone === "error" ? "alert" : "status"}
    >
      {icon}
      {}
      <span data-slot="notice-text" title={text}>
        {text}
      </span>
      {action !== undefined ? (
        <Button data-variant="ghost" data-kind="notice-action" onClick={action.onAction}>
          {action.label}
        </Button>
      ) : null}
      {onDismiss !== undefined ? (
        <Tip label={t("banner.dismiss")} side="bottom">
          <Button data-variant="ghost" data-kind="notice-dismiss" onClick={onDismiss}>
            <CloseIcon />
          </Button>
        </Tip>
      ) : null}
    </div>
  );
}

export const errorText = (
  error: NonNullable<AppState["error"]>,
  t: ReturnType<typeof useI18n>["t"],
): string => (typeof error === "string" ? error : t(error.key, error.params));

export function SessionNotices({
  locationId,
  shows,
  errors = true,
}: {
  locationId: string | undefined;
  shows: "session" | "blank" | "nothing";
  errors?: boolean;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const error = useAppState((s) => s.error);
  const status = useAppState((s) => (locationId === undefined ? undefined : s.status[locationId]));
  const name = useAppState(
    (s) => s.locations.find((e) => e.id === locationId)?.name ?? locationId ?? "",
  );
  const state = status?.state ?? "closed";
  const reason = status?.error;
  const incompatible = status?.incompatible !== undefined;
  const lines: ReactNode[] = [];
  const kept = (said: string): string =>
    `${/[.。…!?！？]$/.test(said) ? said : `${said}.`} ${t("notice.draftKept")}`;
  if (errors && error !== undefined)
    lines.push(
      <NoticeLine
        key="error"
        tone="error"
        icon={<ErrorCircleIcon />}
        text={errorText(error, t)}
        onDismiss={store.dismissError}
      />,
    );
  const open = shows === "session";
  if (shows !== "nothing" && state === "reconnecting" && !incompatible)
    lines.push(
      <NoticeLine
        key="location"
        tone="warning"
        busy
        icon={<RefreshIcon />}
        text={kept(t("location.reconnectingBanner"))}
      />,
    );
  else if (open && state === "connecting" && !incompatible)
    lines.push(
      <NoticeLine
        key="location"
        tone="warning"
        busy
        icon={<RefreshIcon />}
        text={kept(t("notice.connecting", { location: name }))}
      />,
    );
  else if (
    open &&
    locationId !== undefined &&
    (state === "closed" || (incompatible && state !== "connected"))
  )
    lines.push(
      <NoticeLine
        key="location"
        tone="warning"
        icon={<WarningIcon />}
        text={kept(
          incompatible
            ? t("session.awayIncompatible", { location: name })
            : reason !== undefined
              ? t("session.awayBecause", { location: name, reason })
              : t("session.awayBanner", { location: name }),
        )}
        action={
          incompatible
            ? undefined
            : {
                label: t("location.connectAgain"),
                onAction: () => {
                  store.track("session_connect_pressed", {});
                  void store.connectLocation(locationId);
                },
              }
        }
      />,
    );
  if (lines.length === 0) return null;
  return <div data-slot="notice-stack">{lines}</div>;
}
