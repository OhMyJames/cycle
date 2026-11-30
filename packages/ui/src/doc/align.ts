// The drawn text of a document set against its source: for each character a person can select, where it is in the
// Markdown. A document is drawn without its markers (`**`, `[`, `](url)`, `\`, a table's `|`), so a selection of what is
// drawn has to be taken back to what was written before it can be a place in the file.
import { sourceRangeOf } from "./positions.ts";

/** A character that is drawn but has nothing in the source (the newline a hard break leaves). */
export const NO_SOURCE = -1;

/** What a block's source begins with that is not drawn as its text: a list number or bullet, a task box, `#`s, `>`. */
const BLOCK_MARKER =
  /^(?:[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+|>[ \t]?)+/;
const MARKED = new Set(["LI", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE"]);

/**
 * For each text node under `root`, the source offset (UTF-16) of each of its characters, `NO_SOURCE` where there is none.
 *
 * The text of an element is matched to its source in order. A child that has a range of its own (a link, bold text, code)
 * is matched inside that range only, and the text around it in the gaps between such children, so that what a marker
 * holds (the address of a link) is never taken for the text beside it. The text of a hard break's newline has no source
 * character: it is skipped, and does not carry what follows it away from where it is.
 */
export const alignText = (root: Element, source: string): Map<Text, number[]> => {
  const out = new Map<Text, number[]>();
  const visit = (el: Element, from: number, to: number): void => {
    // Past the marker a block begins with, so that `2` of `2. 2 apples` is not found in the list's number.
    let cursor = MARKED.has(el.tagName)
      ? from + (BLOCK_MARKER.exec(source.slice(from, to))?.[0].length ?? 0)
      : from;
    const kids = [...el.childNodes];
    for (let i = 0; i < kids.length; i++) {
      const kid = kids[i];
      if (kid === undefined) continue;
      if (kid.nodeType === Node.TEXT_NODE) {
        const text = kid as Text;
        // It ends where the next child that has a place of its own begins, or where its parent ends.
        let limit = to;
        for (let j = i + 1; j < kids.length; j++) {
          const next = kids[j];
          const range = next instanceof Element ? sourceRangeOf(next) : undefined;
          if (range !== undefined) {
            limit = range[0];
            break;
          }
        }
        const map: number[] = [];
        let at = cursor;
        for (const ch of text.data) {
          // Only up to the limit: a character that is not in the source must not scan the rest of the document.
          const found = at < limit ? source.slice(at, limit).indexOf(ch) : -1;
          const hit = found >= 0 ? at + found : NO_SOURCE;
          for (let u = 0; u < ch.length; u++) map.push(hit >= 0 ? hit + u : NO_SOURCE);
          if (hit >= 0) at = hit + ch.length;
        }
        out.set(text, map);
        const last = map.findLast((x) => x >= 0);
        if (last !== undefined) cursor = last + 1;
      } else if (kid instanceof Element) {
        const range = sourceRangeOf(kid);
        if (range !== undefined) {
          visit(kid, range[0], range[1]);
          cursor = range[1];
        } else {
          // Something the renderer put in that has no place of its own: its text is looked for from here.
          visit(kid, cursor, to);
        }
      }
    }
  };
  for (const el of root.querySelectorAll("*")) {
    const range = sourceRangeOf(el);
    if (range === undefined) continue;
    // Only the outermost: what is inside is reached from it.
    let inside = false;
    for (let p = el.parentElement; p !== null && p !== root; p = p.parentElement)
      if (sourceRangeOf(p) !== undefined) {
        inside = true;
        break;
      }
    if (!inside) visit(el, range[0], range[1]);
  }
  return out;
};
