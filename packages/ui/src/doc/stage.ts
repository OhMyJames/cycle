// What the agent is doing on a comment, in a word, from what it has really done since the comment was given to it
// (docs/protocol.md §8 "文档批注"). Nothing here is timed or guessed: with nothing to go by it says only that it works.
import type { Item } from "../model/index.ts";

export type DocStage = "working" | "reading" | "editing" | "replying";

/** The kinds of tool call that change files. */
const EDITS = new Set(["edit", "delete", "move"]);
/** The kinds that look at them. */
const LOOKS = new Set(["read", "search", "fetch"]);

/**
 * `items` are the session's, `since` the index of the item the comment was given as (the message that carries it).
 * What is said, or called last, is what it is doing: a call still going shows what kind it is; the agent's own words
 * after the calls are the reply.
 */
export const stageOf = (items: readonly Item[], since: number): DocStage => {
  for (let i = items.length - 1; i > since; i--) {
    const item = items[i];
    if (item === undefined) continue;
    if (item.kind === "agent") return "replying";
    if (item.kind !== "tool") continue;
    if (item.toolKind !== undefined && EDITS.has(item.toolKind)) return "editing";
    if (item.toolKind !== undefined && LOOKS.has(item.toolKind)) return "reading";
    return "working";
  }
  return "working";
};
