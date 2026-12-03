import { sourceRangeOf } from "./positions.ts";

export const NO_SOURCE = -1;

const BLOCK_MARKER =
  /^(?:[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+|>[ \t]?)+/;
const MARKED = new Set(["LI", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE"]);

export const alignText = (root: Element, source: string): Map<Text, number[]> => {
  const out = new Map<Text, number[]>();
  const visit = (el: Element, from: number, to: number): void => {
    let cursor = MARKED.has(el.tagName)
      ? from + (BLOCK_MARKER.exec(source.slice(from, to))?.[0].length ?? 0)
      : from;
    const kids = [...el.childNodes];
    for (let i = 0; i < kids.length; i++) {
      const kid = kids[i];
      if (kid === undefined) continue;
      if (kid.nodeType === Node.TEXT_NODE) {
        const text = kid as Text;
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
          visit(kid, cursor, to);
        }
      }
    }
  };
  for (const el of root.querySelectorAll("*")) {
    const range = sourceRangeOf(el);
    if (range === undefined) continue;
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
