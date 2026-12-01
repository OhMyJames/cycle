// What a streaming reply shows only moves forward (markdown-mend.ts's own rule): a line once drawn is never taken
// back while the reply is still arriving. A table header used to show, hide, and show again.
import { expect, test } from "bun:test";
import fc from "fast-check";
import { mendStreaming } from "../src/markdown-mend.ts";
import { RUNS } from "./arbitraries.ts";

const LINES = [
  "|a|b|",
  "|---|---|",
  "| c | d |",
  "text",
  "**bold** and",
  "- item",
  "",
  "```",
  "code",
];
const DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-*:?\s*)*\|?\s*$/;

/** How many of the finished lines (those a newline follows) are drawn as written: a delimiter row, as one. */
const shown = (prefix: string): number => {
  const lines = prefix.split("\n").slice(0, -1);
  const drawn = mendStreaming(prefix).split("\n");
  let count = 0;
  for (const [at, line] of lines.entries()) {
    const out = drawn[at];
    if (out === line || (out !== undefined && DELIMITER.test(line) && DELIMITER.test(out))) count++;
    else break;
  }
  return count;
};

test("a finished line, once drawn, stays drawn as more of the reply arrives", () => {
  fc.assert(
    fc.property(fc.array(fc.constantFrom(...LINES), { minLength: 1, maxLength: 8 }), (lines) => {
      const text = lines.join("\n");
      let before = 0;
      for (let end = 1; end <= text.length; end++) {
        const now = shown(text.slice(0, end));
        expect(now).toBeGreaterThanOrEqual(before);
        before = now;
      }
    }),
    RUNS,
  );
});
