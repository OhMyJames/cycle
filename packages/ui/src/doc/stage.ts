import type { Item } from "../model/index.ts";

export type DocStage = "working" | "reading" | "editing" | "replying";

const EDITS = new Set(["edit", "delete", "move"]);
const LOOKS = new Set(["read", "search", "fetch"]);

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
