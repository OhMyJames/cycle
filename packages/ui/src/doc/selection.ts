import type { DocAnchor } from "../api.ts";
import { NO_SOURCE } from "./align.ts";

export type SelectionRefusal = "empty" | "across" | "code";

export type DocSelection =
  | { ok: true; anchor: DocAnchor }
  | { ok: false; reason: SelectionRefusal };

const QUOTE_LIMIT = 2_000;

const BLOCK = "p, h1, h2, h3, h4, h5, h6, li, td, th, dt, dd";
const CODE = 'pre, [data-slot="code-fold"], [data-streamdown="code-block"]';

const elementOf = (node: Node): Element | null =>
  node instanceof Element ? node : node.parentElement;

export const lineStartsOf = (source: string): number[] => {
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === "\n") starts.push(i + 1);
  return starts;
};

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
