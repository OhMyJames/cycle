export const FIRST_TITLE_LIMIT = 60;

const SCAN = FIRST_TITLE_LIMIT * 32;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const HIDDEN = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;

export const firstTitle = (prompt: readonly unknown[]): string | undefined => {
  for (const block of prompt) {
    const b = block as { type?: unknown; text?: unknown } | null;
    if (b === null || typeof b !== "object" || b.type !== "text" || typeof b.text !== "string")
      continue;
    const title = titleOf(b.text);
    if (title !== undefined) return title;
  }
  return undefined;
};

const titleOf = (text: string): string | undefined => {
  const start = text.search(/[^\s\p{Cc}]/u);
  if (start < 0) return undefined;
  const ends = /\r|\n/g;
  ends.lastIndex = start;
  const end = ends.exec(text)?.index ?? text.length;
  const cut = end - start > SCAN;
  const line = text
    .slice(start, Math.min(end, start + SCAN))
    .replace(HIDDEN, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (line === "") return undefined;
  const kept: string[] = [];
  for (const { segment } of graphemes.segment(line)) {
    if (kept.length === FIRST_TITLE_LIMIT) return ellipsis(kept.slice(0, -1));
    kept.push(segment);
  }
  return cut
    ? ellipsis(kept.length === FIRST_TITLE_LIMIT ? kept.slice(0, -1) : kept)
    : kept.join("");
};

const ellipsis = (kept: readonly string[]): string => `${kept.join("").trimEnd()}…`;
