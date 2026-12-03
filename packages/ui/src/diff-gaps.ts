import type { DiffLine } from "./model/index.ts";

export const skippedLines = (lines: readonly DiffLine[]): Map<string, number> => {
  const skipped = new Map<string, number>();
  let next = 1;
  for (const line of lines) {
    if (line.kind === "hunk") {
      const start = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line.text)?.[1];
      if (start === undefined) continue;
      if (Number(start) > next) skipped.set(line.id, Number(start) - next);
      next = Number(start);
    } else if (line.kind !== "del") next += 1;
  }
  return skipped;
};
