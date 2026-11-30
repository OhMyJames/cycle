// What a person has selected in a drawn document, as a place in its source (docs/protocol.md §8 "文档批注"): from the
// first character they took to the last, in lines and columns, and the text as they saw it. A selection that cannot be
// commented on says why instead.
import type { DocAnchor } from "../api.ts";
import { NO_SOURCE } from "./align.ts";

/** Why a selection cannot be commented on: nothing is selected, it runs over more than one paragraph, or it is code. */
export type SelectionRefusal = "empty" | "across" | "code";

export type DocSelection =
  | { ok: true; anchor: DocAnchor }
  | { ok: false; reason: SelectionRefusal };

/** The longest `quote` the protocol takes (`DOC_LIMITS.quote`). */
const QUOTE_LIMIT = 2_000;

/** Elements that hold a stretch of text of their own: a selection is within one of them. */
const BLOCK = "p, h1, h2, h3, h4, h5, h6, li, td, th, dt, dd";
/** What a code block is drawn in: Cycle's fold around it, Streamdown's own block, or a `pre`. */
const CODE = 'pre, [data-slot="code-fold"], [data-streamdown="code-block"]';

const elementOf = (node: Node): Element | null =>
  node instanceof Element ? node : node.parentElement;

/** Where each line of `source` starts, so that an offset can be given as a line and a column. */
export const lineStartsOf = (source: string): number[] => {
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === "\n") starts.push(i + 1);
  return starts;
};

/** The line (from 1) and column (from 0) of a source offset. */
const placeOf = (starts: readonly number[], offset: number): { line: number; column: number } => {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((starts[mid] ?? 0) <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: offset - (starts[low] ?? 0) };
};

/**
 * The anchor of `range`, a selection inside `root` (a document drawn and set against `source` by `alignText`).
 * The ends are the first and last characters selected that are text and have a place in the source, so that space around
 * the selection, and a marker's, is not part of it.
 */
export const anchorOf = (
  root: Element,
  source: string,
  maps: ReadonlyMap<Text, readonly number[]>,
  range: Range,
): DocSelection => {
  if (range.collapsed) return { ok: false, reason: "empty" };
  const texts: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode())
    if (range.intersectsNode(node)) texts.push(node as Text);
  let first: { text: Text; at: number } | undefined;
  let last: { text: Text; at: number } | undefined;
  let quote = "";
  for (const text of texts) {
    const from = text === range.startContainer ? range.startOffset : 0;
    const to = text === range.endContainer ? range.endOffset : text.data.length;
    const map = maps.get(text);
    for (let i = from; i < to; i++) {
      const ch = text.data[i] ?? "";
      if (map === undefined || (map[i] ?? NO_SOURCE) === NO_SOURCE) continue;
      quote += ch;
      if (/\s/.test(ch)) continue;
      first ??= { text, at: i };
      last = { text, at: i };
    }
  }
  if (first === undefined || last === undefined) return { ok: false, reason: "empty" };
  const block = (text: Text) => elementOf(text)?.closest(BLOCK) ?? null;
  const inCode = (text: Text) => elementOf(text)?.closest(CODE) != null;
  if (inCode(first.text) || inCode(last.text)) return { ok: false, reason: "code" };
  const [from, to] = [block(first.text), block(last.text)];
  if (from === null || from !== to) return { ok: false, reason: "across" };
  const start = maps.get(first.text)?.[first.at];
  const end = maps.get(last.text)?.[last.at];
  if (start === undefined || end === undefined) return { ok: false, reason: "empty" };
  const starts = lineStartsOf(source);
  const a = placeOf(starts, start);
  // The last character is included: the end is the offset after it.
  const b = placeOf(starts, end + 1);
  return {
    ok: true,
    anchor: {
      startLine: a.line,
      startColumn: a.column,
      endLine: b.line,
      endColumn: b.column,
      quote: quote.trim().slice(0, QUOTE_LIMIT),
    },
  };
};

/**
 * The drawn text a comment is about, as a range: from the first drawn character that is in the anchor's part of the
 * source to the last. The other way from `anchorOf`. Undefined when none of it is drawn (the text is gone, or is only a
 * marker).
 */
export const rangeOf = (
  root: Element,
  source: string,
  maps: ReadonlyMap<Text, readonly number[]>,
  anchor: Pick<DocAnchor, "startLine" | "startColumn" | "endLine" | "endColumn">,
): Range | undefined => {
  const starts = lineStartsOf(source);
  const lineAt = (line: number) => starts[line - 1];
  const a = lineAt(anchor.startLine);
  const b = lineAt(anchor.endLine);
  if (a === undefined || b === undefined) return undefined;
  const from = a + anchor.startColumn;
  const to = b + anchor.endColumn;
  let first: { text: Text; at: number } | undefined;
  let last: { text: Text; at: number } | undefined;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node as Text;
    const map = maps.get(text);
    if (map === undefined) continue;
    for (let i = 0; i < map.length; i++) {
      const at = map[i] ?? NO_SOURCE;
      if (at === NO_SOURCE || at < from || at >= to || /\s/.test(text.data[i] ?? "")) continue;
      first ??= { text, at: i };
      last = { text, at: i };
    }
  }
  if (first === undefined || last === undefined) return undefined;
  const range = document.createRange();
  range.setStart(first.text, first.at);
  range.setEnd(last.text, last.at + 1);
  return range;
};
