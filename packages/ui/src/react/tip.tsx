import { Tooltip, TooltipContent, TooltipShortcut, TooltipTrigger } from "@ui-sdk/react/tooltip";
import type { ReactElement } from "react";

export function Tip({
  label,
  shortcut,
  side = "top",
  children,
}: {
  label: string;
  shortcut?: string;
  side?: "top" | "bottom" | "left" | "right";
  children: ReactElement<Record<string, unknown>>;
}) {
  return (
    <Tooltip type="label" {...(shortcut !== undefined ? { shortcut } : {})}>
      <TooltipTrigger render={children} />
      <TooltipContent side={side} sideOffset={6} collisionPadding={8}>
        {label}
        {shortcut !== undefined ? <TooltipShortcut /> : null}
      </TooltipContent>
    </Tooltip>
  );
}
