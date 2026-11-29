// What is worth telling the person when a session they may not be looking at changes. Pure: the main process uses it to
// decide when to show a notification, and it is tested without one.
//
// Only a change is worth telling: the first time a list is read says nothing, and neither does a session that goes on
// being what it was.
import type { SessionSummary } from "./api.ts";

export type Attention =
  /** It asks the person something (a permission, a question) and waits. */
  | "needs-you"
  /** It was working, and is done. */
  | "finished"
  /** It was working, and its agent is gone: not the quiet release of an idle one. */
  | "stopped";

const going = (state: SessionSummary["state"] | undefined): boolean =>
  state === "running" || state === "requires_action";

/** What to tell the person about a session that has gone from `before` to `after`, or nothing. */
export const attentionOf = (
  before: SessionSummary | undefined,
  after: SessionSummary,
): Attention | undefined => {
  // New to the list (or the first list): nothing changed that anyone saw. An archived session is put away.
  if (before === undefined || after.archived) return undefined;
  // A Loop session ends a turn at every step: only its asking is for the person (the Console tells the rest).
  if (after.origin?.kind === "loop") return loopAttentionOf(before, after);
  return humanAttentionOf(before, after);
};

const loopAttentionOf = (before: SessionSummary, after: SessionSummary): Attention | undefined =>
  after.state === "requires_action" && before.state !== "requires_action" ? "needs-you" : undefined;

const humanAttentionOf = (before: SessionSummary, after: SessionSummary): Attention | undefined => {
  if (after.state === "requires_action")
    return before.state === "requires_action" ? undefined : "needs-you";
  // A turn so short that no list caught it running: still idle, but a turn has ended since (docs/protocol.md §6, unread).
  if (!going(before.state))
    return after.state === "idle" && before.unread === false && after.unread === true
      ? "finished"
      : undefined;
  if (after.state === "idle") return "finished";
  if (after.state === "stopped") return "stopped";
  return undefined;
};
