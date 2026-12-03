export const SOURCE_RANGE = "data-sp";

type Hast = {
  type: string;
  position?: { start: { offset?: number | undefined }; end: { offset?: number | undefined } };
  properties?: Record<string, unknown>;
  children?: Hast[];
};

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

export const sourceRangeOf = (el: Element): [number, number] | undefined => {
  const value = el.getAttribute(SOURCE_RANGE);
  if (value === null) return undefined;
  const [from, to] = value.split("-").map(Number);
  return from === undefined || to === undefined || Number.isNaN(from) || Number.isNaN(to)
    ? undefined
    : [from, to];
};
