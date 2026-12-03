import type { DocThread } from "../api.ts";

export const byPlace = (threads: readonly DocThread[]): DocThread[] =>
  [...threads].sort((a, b) => {
    if (a.anchor.lost !== b.anchor.lost) return a.anchor.lost ? 1 : -1;
    return (
      a.anchor.startLine - b.anchor.startLine ||
      a.anchor.startColumn - b.anchor.startColumn ||
      (a.comments[0]?.timestamp ?? "").localeCompare(b.comments[0]?.timestamp ?? "")
    );
  });
