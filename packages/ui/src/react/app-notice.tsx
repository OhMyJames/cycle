import { Button } from "@ui-sdk/react/button";
import type { ReactNode } from "react";
import { useI18n } from "./i18n.tsx";
import { CloseIcon } from "./icons.tsx";
import { Tip } from "./tip.tsx";

export function AppNotice({
  tone,
  icon,
  text,
  busy = false,
  command,
  commandLabel,
  actions,
  onDismiss,
  dismissLabel,
}: {
  tone: "info" | "warning" | "error";
  icon?: ReactNode;
  text: string;
  busy?: boolean;
  command?: string | undefined;
  commandLabel?: string | undefined;
  actions?: ReactNode;
  onDismiss?: (() => void) | undefined;
  dismissLabel?: string | undefined;
}) {
  const { t } = useI18n();
  return (
    <section
      data-slot="app-notice"
      data-tone={tone}
      data-busy={busy || undefined}
      role={tone === "error" ? "alert" : "status"}
    >
      <div data-slot="app-notice-head">
        {icon}
        <p data-slot="app-notice-text" title={text}>
          {text}
        </p>
        {onDismiss !== undefined ? (
          <Tip label={dismissLabel ?? t("banner.dismiss")} side="top">
            <Button data-variant="ghost" data-kind="notice-dismiss" onClick={onDismiss}>
              <CloseIcon />
            </Button>
          </Tip>
        ) : null}
      </div>
      {command !== undefined ? (
        <code data-slot="command" title={commandLabel}>
          {command}
        </code>
      ) : null}
      {actions !== undefined && actions !== null ? (
        <div data-slot="app-notice-actions">{actions}</div>
      ) : null}
    </section>
  );
}
