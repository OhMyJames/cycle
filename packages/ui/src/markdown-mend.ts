const FENCE = /^\s*(`{3,}|~{3,})/;

export const inOpenFence = (text: string): boolean => {
  let open: string | undefined;
  for (const line of text.split("\n")) {
    const fence = FENCE.exec(line)?.[1];
    if (fence === undefined) continue;
    if (open === undefined) open = fence;
    else if (fence[0] === open[0] && fence.length >= open.length && line.trim() === fence)
      open = undefined;
  }
  return open !== undefined;
};

const isRow = (line: string): boolean => line.trimStart().startsWith("|");
const isDelimiter = (line: string): boolean =>
  /^\s*\|?\s*:?-+:?\s*(\|\s*:?-*:?\s*)*\|?\s*$/.test(line);
const cellsOf = (row: string): number =>
  row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").length;

const mendTable = (text: string): string => {
  const lines = text.split("\n");
  const last = lines.at(-1) ?? "";
  const before = lines.at(-2);
  if (isRow(last) && (before === undefined || !isRow(before))) return lines.slice(0, -1).join("\n");
  if (last === "" && before !== undefined && isRow(before) && !isRow(lines.at(-3) ?? ""))
    return lines.slice(0, -2).join("\n");
  if (
    before !== undefined &&
    isRow(before) &&
    (lines.at(-3) === undefined || !isRow(lines.at(-3) ?? ""))
  ) {
    if (last.includes("-") && isDelimiter(last)) {
      const delimiter = `|${" --- |".repeat(cellsOf(before))}`;
      return [...lines.slice(0, -1), delimiter].join("\n");
    }
    if (/^\s*\|[\s|:]*$/.test(last)) return lines.slice(0, -2).join("\n");
  }
  return text;
};

const BARE_MARK = /(^|\s)(\*{1,3}|_{1,3}|~~|`+)$/;

export const mendStreaming = (text: string): string => {
  if (inOpenFence(text)) return text;
  const table = mendTable(text);
  if (table !== text) return table;
  return text.replace(BARE_MARK, "$1");
};
