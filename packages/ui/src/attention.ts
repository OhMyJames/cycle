import type { SessionSummary } from "./api.ts";

export type Attention = "needs-you" | "finished" | "stopped";

const going = (state: SessionSummary["state"] | undefined): boolean =>
  state === "running" || state === "requires_action";

export const attentionOf = (
  before: SessionSummary | undefined,
  after: SessionSummary,
): Attention | undefined => {
  if (before === undefined || after.archived) return undefined;
  if (after.origin?.kind === "loop") return loopAttentionOf(before, after);
  return humanAttentionOf(before, after);
};

const loopAttentionOf = (before: SessionSummary, after: SessionSummary): Attention | undefined =>
  after.state === "requires_action" && before.state !== "requires_action" ? "needs-you" : undefined;

const humanAttentionOf = (before: SessionSummary, after: SessionSummary): Attention | undefined => {
  if (after.state === "requires_action")
    return before.state === "requires_action" ? undefined : "needs-you";
  if (!going(before.state))
    return after.state === "idle" && before.unread === false && after.unread === true
      ? "finished"
      : undefined;
  if (after.state === "idle") return "finished";
  if (after.state === "stopped") return "stopped";
  return undefined;
};
