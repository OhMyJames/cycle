import { Button } from "@ui-sdk/react/button";
import { ErrorCircleIcon, WarningIcon } from "./icons.tsx";

export type StateTone = "empty" | "loading" | "error" | "away";

export function StateBlock({
  tone,
  title,
  body,
  reason,
  action,
  secondaryAction,
  size = "page",
  align = "center",
}: {
  tone: StateTone;
  title: string;
  body?: string | undefined;
  reason?: string | undefined;
  action?: { label: string; onAction: () => void } | undefined;
  secondaryAction?: { label: string; onAction: () => void } | undefined;
  size?: "page" | "inline";
  align?: "center" | "start";
}) {
  const icon =
    tone === "loading" ? (
      <span data-slot="spinner" aria-hidden="true" />
    ) : tone === "error" ? (
      <ErrorCircleIcon size={size === "page" ? 20 : 16} aria-hidden="true" />
    ) : tone === "away" ? (
      <WarningIcon size={size === "page" ? 20 : 16} aria-hidden="true" />
    ) : null;
  return (
    <div
      data-slot="state"
      data-tone={tone}
      data-size={size}
      data-align={align}
      role={tone === "error" ? "alert" : tone === "empty" ? undefined : "status"}
      aria-busy={tone === "loading" || undefined}
    >
      {icon}
      <p data-slot="state-title">{title}</p>
      {body !== undefined ? <p data-slot="state-body">{body}</p> : null}
      {reason !== undefined ? <code data-slot="reason">{reason}</code> : null}
      {action !== undefined || secondaryAction !== undefined ? (
        <div data-slot="state-actions">
          {action !== undefined ? (
            <Button data-variant="outline" onClick={action.onAction}>
              {action.label}
            </Button>
          ) : null}
          {secondaryAction !== undefined ? (
            <Button data-variant="ghost" onClick={secondaryAction.onAction}>
              {secondaryAction.label}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
