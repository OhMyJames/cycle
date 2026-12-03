export type Slice = { start: number; end: number };

export const offsetOf = (sizes: readonly number[], gap: number, index: number): number => {
  let at = 0;
  for (let i = 0; i < index && i < sizes.length; i++) at += (sizes[i] ?? 0) + gap;
  return at;
};

export const sliceOf = (
  sizes: readonly number[],
  gap: number,
  top: number,
  height: number,
  lead: number,
): Slice => {
  const n = sizes.length;
  if (n === 0) return { start: 0, end: 0 };
  let total = -gap;
  for (const s of sizes) total += s + gap;
  const at = Math.min(Math.max(0, top), Math.max(0, total - height));
  const [from, to] = [at - lead, at + height + lead];
  let [start, end, pos, found] = [n - 1, n, 0, false];
  for (let i = 0; i < n; i++) {
    const s = sizes[i] ?? 0;
    if (!found && pos + s > from) {
      start = i;
      found = true;
    }
    if (pos >= to) {
      end = Math.max(i, start + 1);
      break;
    }
    pos += s + gap;
  }
  return { start, end };
};

export const spaceOf = (
  sizes: readonly number[],
  gap: number,
  from: number,
  to: number,
): number => {
  if (to <= from) return 0;
  let space = -gap;
  for (let i = from; i < to; i++) space += (sizes[i] ?? 0) + gap;
  return Math.max(0, space);
};
