import type { DocThread } from "../api.ts";

/** The threads of a document in the order of the text they are about; those whose text is gone come last. */
export const byPlace = (threads: readonly DocThread[]): DocThread[] =>
  [...threads].sort((a, b) => {
    if (a.anchor.lost !== b.anchor.lost) return a.anchor.lost ? 1 : -1;
    return (
      a.anchor.startLine - b.anchor.startLine ||
      a.anchor.startColumn - b.anchor.startColumn ||
      // The one made first first, when two are about the same place.
      (a.comments[0]?.timestamp ?? "").localeCompare(b.comments[0]?.timestamp ?? "")
    );
  });
