// Where each drawn element of a document came from in its source, so that a selection of drawn text can be taken back to
// the source text (docs/protocol.md §8 "文档批注", .agents/notes/2026-11-30-doc-annotation-three-premises.md).
// A rehype step: it goes after the steps that clean the HTML, which would take the attribute off, and the document is
// drawn whole (`mode="static"`), because a block drawn alone counts its positions from its own start.

/** The attribute: the element's first and last source offset, `"12-89"` (the end is not included). */
export const SOURCE_RANGE = "data-sp";

type Hast = {
  type: string;
  position?: { start: { offset?: number | undefined }; end: { offset?: number | undefined } };
  properties?: Record<string, unknown>;
  children?: Hast[];
};

/** Marks every element that has a place in the source with `SOURCE_RANGE`. */
export const docPositions = () => (tree: Hast) => {
  const walk = (node: Hast): void => {
    const from = node.position?.start.offset;
    const to = node.position?.end.offset;
    if (node.type === "element" && from !== undefined && to !== undefined)
      node.properties = { ...(node.properties ?? {}), [SOURCE_RANGE]: `${from}-${to}` };
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
};

/** The range an element is marked with, if it is. */
export const sourceRangeOf = (el: Element): [number, number] | undefined => {
  const value = el.getAttribute(SOURCE_RANGE);
  if (value === null) return undefined;
  const [from, to] = value.split("-").map(Number);
  return from === undefined || to === undefined || Number.isNaN(from) || Number.isNaN(to)
    ? undefined
    : [from, to];
};
