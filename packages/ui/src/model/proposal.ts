import type { DiffLine } from "./facts.ts";

export type Proposal =
  | {
      kind: "edit";
      path: string;
      whole: boolean;
      everywhere: boolean;
      lines: DiffLine[];
      additions: number;
      deletions: number;
    }
  | { kind: "command"; command: string; description?: string; rest?: Record<string, unknown> }
  | { kind: "input"; input: unknown };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

type Op = { kind: "add" | "del" | "context"; text: string };
const split = (s: string, trim: boolean): string[] =>
  s === "" ? [] : (trim ? s.replace(/\n$/, "") : s).split("\n");

const operations = (before: string[], after: string[]): Op[] => {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  )
    tail++;
  const [a, b] = [before.slice(head, before.length - tail), after.slice(head, after.length - tail)];
  const mid: Op[] = [];
  if (a.length * b.length > 1_000_000) {
    for (const text of a) mid.push({ kind: "del", text });
    for (const text of b) mid.push({ kind: "add", text });
  } else {
    const w = b.length + 1;
    const len = new Uint32Array((a.length + 1) * w);
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--)
        len[i * w + j] =
          a[i] === b[j]
            ? (len[(i + 1) * w + j + 1] ?? 0) + 1
            : Math.max(len[(i + 1) * w + j] ?? 0, len[i * w + j + 1] ?? 0);
    let [i, j] = [0, 0];
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) {
        mid.push({ kind: "context", text: a[i++] ?? "" });
        j++;
      } else if (
        i < a.length &&
        (j === b.length || (len[(i + 1) * w + j] ?? 0) >= (len[i * w + j + 1] ?? 0))
      )
        mid.push({ kind: "del", text: a[i++] ?? "" });
      else mid.push({ kind: "add", text: b[j++] ?? "" });
    }
  }
  return [
    ...before.slice(0, head).map((text): Op => ({ kind: "context", text })),
    ...mid,
    ...before.slice(before.length - tail).map((text): Op => ({ kind: "context", text })),
  ];
};

export const lineDiff = (before: string, after: string): DiffLine[] => {
  const trim = before === "" || before.endsWith("\n") === after.endsWith("\n");
  const ops = operations(split(before, trim), split(after, trim));
  const near = new Array<boolean>(ops.length).fill(false);
  ops.forEach((op, at) => {
    if (op.kind !== "context")
      for (let k = Math.max(0, at - 3); k <= Math.min(ops.length - 1, at + 3); k++) near[k] = true;
  });
  const lines: DiffLine[] = [];
  let skipped = false;
  ops.forEach((op, at) => {
    if (!near[at]) {
      skipped = true;
      return;
    }
    if (skipped && lines.length > 0) lines.push({ kind: "hunk", text: "", id: `h${lines.length}` });
    skipped = false;
    lines.push({ kind: op.kind, text: op.text, id: `${op.kind[0]}${lines.length}` });
  });
  return lines;
};

const edited = (
  path: string,
  whole: boolean,
  everywhere: boolean,
  lines: DiffLine[],
): Proposal => ({
  kind: "edit",
  path,
  whole,
  everywhere,
  lines,
  additions: lines.filter((l) => l.kind === "add").length,
  deletions: lines.filter((l) => l.kind === "del").length,
});

export const proposalOf = (call: { rawInput?: unknown }): Proposal | undefined => {
  const input = call.rawInput;
  if (!isObj(input)) return input === undefined ? undefined : { kind: "input", input };
  const command = str(input.command);
  if (command) {
    const description = str(input.description)?.trim();
    const rest = Object.fromEntries(
      Object.entries(input).filter(([k]) => k !== "command" && k !== "description"),
    );
    return {
      kind: "command",
      command,
      ...(description ? { description } : {}),
      ...(Object.keys(rest).length > 0 ? { rest } : {}),
    };
  }
  const path = str(input.file_path);
  if (path !== undefined) {
    const [before, after] = [str(input.old_string), str(input.new_string)];
    if (before !== undefined && after !== undefined)
      return edited(path, false, input.replace_all === true, lineDiff(before, after));
    if (Array.isArray(input.edits)) {
      const everywhere = input.edits.some((e) => isObj(e) && e.replace_all === true);
      const parts = input.edits.flatMap((e) => {
        if (!isObj(e)) return [];
        const [from, to] = [str(e.old_string), str(e.new_string)];
        return from !== undefined && to !== undefined ? [lineDiff(from, to)] : [];
      });
      if (parts.length > 0) {
        const lines = parts.flatMap((p, i) =>
          i === 0 ? p : [{ kind: "hunk" as const, text: "", id: "" }, ...p],
        );
        return edited(
          path,
          false,
          everywhere,
          lines.map((l, i) => ({ ...l, id: `${l.kind[0]}${i}` })),
        );
      }
    }
    const content = str(input.content);
    if (content !== undefined) return edited(path, true, false, lineDiff("", content));
  }
  return Object.keys(input).length > 0 ? { kind: "input", input } : undefined;
};
