import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { fullTime, relativeTime } from "../message-time.ts";
import { useI18n } from "./i18n.tsx";
import { useNow } from "./now.ts";

export function MessageTime({ at, kind }: { at: number | undefined; kind: "sent" | "finished" }) {
  const i18n = useI18n();
  const now = useNow();
  if (at === undefined) return null;
  return (
    <Tooltip type="description">
      {}
      <TooltipTrigger data-kind="message-time">
        <time dateTime={new Date(at).toISOString()}>{relativeTime(i18n, at, now)}</time>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={4} collisionPadding={8}>
        {i18n.t(kind === "sent" ? "time.sent" : "time.finished", { time: fullTime(i18n, at) })}
      </TooltipContent>
    </Tooltip>
  );
}
