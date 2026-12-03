import type { Block, ToolItem } from "./conversation.ts";

export type DiffLine = {
  kind: "add" | "del" | "context" | "hunk";
  text: string;
  line?: number;
  id: string;
};

export type ToolFacts = {
  edit?: {
    created: boolean;
    additions: number;
    deletions: number;
    lines?: DiffLine[];
    staged: boolean;
  };
  read?: { start: number; count: number; total?: number };
  search?: { files: number; matches?: number; lines?: number; more: boolean };
  fetch?: { status: number; bytes?: number };
  links: { key: string; uri: string; name: string }[];
  run?: {
    interrupted: boolean;
    timedOutMs?: number;
    background: boolean;
    exitCode?: number;
    durationMs?: number;
  };
  images: { key: string; block: Block }[];
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
const unwrap = (b: Block): Block =>
  b.type === "content" && isObj(b.content) ? (b.content as Block) : b;

export const diffLines = (patch: string): DiffLine[] => {
  const lines: DiffLine[] = [];
  let [inHunk, before, after] = [false, 0, 0];
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      [inHunk, before, after] = [true, Number(hunk[1]), Number(hunk[2])];
      lines.push({ kind: "hunk", text: line, id: `h${lines.length}` });
      continue;
    }
    if (!inHunk) continue;
    const at = lines.length;
    if (line.startsWith("+"))
      lines.push({ kind: "add", text: line.slice(1), line: after++, id: `a${at}` });
    else if (line.startsWith("-"))
      lines.push({ kind: "del", text: line.slice(1), line: before++, id: `d${at}` });
    else if (line.startsWith(" ")) {
      lines.push({ kind: "context", text: line.slice(1), line: after++, id: `c${at}` });
      before++;
    }
  }
  return lines;
};

const partOf = (t: ToolItem, k: string): Record<string, unknown> | undefined =>
  isObj(t.result) && isObj(t.result[k]) ? t.result[k] : undefined;

const editOf = (t: ToolItem): ToolFacts["edit"] => {
  const diff = t.content.find((b) => b.type === "diff");
  if (!diff) return undefined;
  const changes = Array.isArray(diff.changes) ? diff.changes : [];
  const said = partOf(t, "edit") ?? {};
  const created = said.created === true || changes.some((c) => isObj(c) && c.operation === "add");
  const lines =
    isObj(diff.patch) && typeof diff.patch.text === "string"
      ? diffLines(diff.patch.text)
      : undefined;
  const additions = num(said.additions) ?? lines?.filter((l) => l.kind === "add").length;
  const deletions = num(said.deletions) ?? lines?.filter((l) => l.kind === "del").length;
  return additions === undefined || deletions === undefined
    ? undefined
    : { created, additions, deletions, ...(lines ? { lines } : {}), staged: said.staged === true };
};

const runOf = (t: ToolItem): ToolFacts["run"] => {
  const s = partOf(t, "run");
  if (!s) return undefined;
  const [timedOutMs, exitCode, durationMs] = [
    num(s.timedOutMs),
    num(s.exitCode),
    num(s.durationMs),
  ];
  return {
    interrupted: s.interrupted === true,
    ...(timedOutMs !== undefined ? { timedOutMs } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    background: s.background === true,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
};

const fetchOf = (t: ToolItem): ToolFacts["fetch"] => {
  const s = partOf(t, "fetch") ?? {};
  const [status, bytes] = [num(s.status), num(s.bytes)];
  return status === undefined ? undefined : { status, ...(bytes !== undefined ? { bytes } : {}) };
};

export const streamsOf = (tool: ToolItem): { out: string; err: string } => {
  let [out, err] = ["", ""];
  for (const b of tool.content) {
    const inner = unwrap(b);
    if (inner.type !== "text") continue;
    const text = String(inner.text ?? "");
    if (isObj(b._meta) && b._meta["cycle/stream"] === "stderr") err += text;
    else out += text;
  }
  return { out, err };
};

export const toolFacts = (tool: ToolItem): ToolFacts => {
  const images: ToolFacts["images"] = [];
  const links: ToolFacts["links"] = [];
  for (const [i, b] of tool.content.entries()) {
    const inner = unwrap(b);
    if (inner.type === "image") images.push({ key: `image-${i}`, block: inner });
    if (inner.type === "resource_link" && typeof inner.uri === "string")
      links.push({
        key: `link-${i}`,
        uri: inner.uri,
        name: typeof inner.name === "string" && inner.name !== "" ? inner.name : inner.uri,
      });
  }
  if (tool.status === "failed") {
    const [run, fetch] = [runOf(tool), fetchOf(tool)];
    return { images, links, ...(run ? { run } : {}), ...(fetch ? { fetch } : {}) };
  }
  if (tool.status !== "completed") return { images, links };
  const rs = partOf(tool, "read") ?? {};
  const [start, count, total] = [num(rs.startLine), num(rs.numLines), num(rs.totalLines)];
  const read =
    start !== undefined && count !== undefined
      ? { start: Math.max(1, start), count, ...(total !== undefined ? { total } : {}) }
      : undefined;
  const ss = partOf(tool, "search") ?? {};
  const [files, matches, lines] = [num(ss.files), num(ss.matches), num(ss.lines)];
  const search =
    files !== undefined
      ? {
          files,
          ...(matches !== undefined ? { matches } : {}),
          ...(lines !== undefined ? { lines } : {}),
          more: ss.more === true,
        }
      : undefined;
  const [edit, run, fetch] = [editOf(tool), runOf(tool), fetchOf(tool)];
  return {
    images,
    links,
    ...(edit ? { edit } : {}),
    ...(run ? { run } : {}),
    ...(fetch ? { fetch } : {}),
    ...(read ? { read } : {}),
    ...(search ? { search } : {}),
  };
};
