type Json = Record<string, unknown>;

export const TOOL_RESULT_META = "cycle/toolResult";

export type ToolResultMeta =
  | { edit: { additions: number; deletions: number; created?: true; staged?: true } }
  | { read: { startLine: number; numLines: number; totalLines?: number } }
  | { search: { files: number; matches?: number; lines?: number; more?: true } }
  | {
      run: { interrupted?: true; timedOutMs?: number; background?: true; exitCode?: number };
    }
  | { fetch: { status: number; bytes?: number } };

export const STREAM_META = "cycle/stream";

export type Content =
  | {
      type: "content";
      content:
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
        | { type: "resource_link"; uri: string; name: string };
      _meta?: Record<string, unknown>;
    }
  | {
      type: "diff";
      changes: { operation: "add" | "modify"; path: string }[];
      patch?: { format: "git_patch"; text: string } | null;
    };

export type Result = {
  content: Content[];
  meta?: ToolResultMeta;
  locations?: { path: string; line?: number }[];
};

type Hunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
};

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

const hunksOf = (value: unknown): Hunk[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const hunks: Hunk[] = [];
  for (const hunk of value) {
    if (!isObject(hunk) || !Array.isArray(hunk.lines)) return undefined;
    const [oldStart, oldLines, newStart, newLines] = [
      num(hunk.oldStart),
      num(hunk.oldLines),
      num(hunk.newStart),
      num(hunk.newLines),
    ];
    if (
      oldStart === undefined ||
      oldLines === undefined ||
      newStart === undefined ||
      newLines === undefined
    )
      return undefined;
    hunks.push({ oldStart, oldLines, newStart, newLines, lines: hunk.lines.map(String) });
  }
  return hunks;
};

export const MAX_PATCH = 100_000;
export const MAX_TOOL_TEXT = 100_000;
export const CODE_MODE_MAX_TEXT = 4_096;

export const clipToolText = (text: string, limit: number): string => {
  if (text.length <= limit) return text;
  const code = limit > 0 ? text.charCodeAt(limit - 1) : 0;
  const end = code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
  return `${text.slice(0, end)}\n… (${text.length - end} more characters)`;
};

export const clipContent = (items: Content[], limit: number): Content[] =>
  items.map((item) =>
    item.type === "content" && item.content.type === "text" && item.content.text.length > limit
      ? { ...item, content: { type: "text", text: clipToolText(item.content.text, limit) } }
      : item,
  );

const header = (path: string, created: boolean): string => {
  const at = path.startsWith("/") ? path : `/${path}`;
  return [`diff --git a${at} b${at}`, created ? "--- /dev/null" : `--- a${at}`, `+++ b${at}`].join(
    "\n",
  );
};

const patchOf = (path: string, hunks: Hunk[], created: boolean): string => {
  const parts = [header(path, created)];
  for (const hunk of hunks) {
    parts.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    parts.push(...hunk.lines);
  }
  return `${parts.join("\n")}\n`;
};

const count = (hunks: Hunk[], sign: string): number =>
  hunks.reduce((n, hunk) => n + hunk.lines.filter((line) => line.startsWith(sign)).length, 0);

const linesOf = (text: string): string[] => {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

const lineCount = (text: string): number => {
  if (text === "") return 0;
  let n = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) n++;
  return text.endsWith("\n") ? n : n + 1;
};

const flags = (out: Json, created: boolean) => ({
  ...(created ? { created: true as const } : {}),
  ...(out.staged === true ? { staged: true as const } : {}),
});

const changed = (path: string, hunks: Hunk[], out: Json): Result | undefined => {
  if (hunks.length === 0 && out.staged === true) {
    return {
      content: [{ type: "diff", changes: [{ operation: "modify", path }], patch: null }],
      meta: { edit: { additions: 0, deletions: 0, staged: true } },
      locations: [{ path }],
    };
  }
  if (hunks.length === 0) return undefined;
  const text = patchOf(path, hunks, false);
  return {
    content: [
      {
        type: "diff",
        changes: [{ operation: "modify", path }],
        patch: text.length <= MAX_PATCH ? { format: "git_patch", text } : null,
      },
    ],
    meta: {
      edit: { additions: count(hunks, "+"), deletions: count(hunks, "-"), ...flags(out, false) },
    },
    locations: [{ path, line: Math.max(1, hunks[0]?.newStart ?? 1) }],
  };
};

const edit = (out: Json): Result | undefined => {
  const hunks = hunksOf(out.structuredPatch);
  if (typeof out.filePath !== "string" || hunks === undefined) return undefined;
  return changed(out.filePath, hunks, out);
};

const write = (out: Json): Result | undefined => {
  if (typeof out.filePath !== "string") return undefined;
  if (out.type === "update") {
    const hunks = hunksOf(out.structuredPatch);
    return hunks === undefined ? undefined : changed(out.filePath, hunks, out);
  }
  if (out.type !== "create" || typeof out.content !== "string") return undefined;
  const path = out.filePath;
  const small = out.content.length <= MAX_PATCH;
  const lines = small ? linesOf(out.content) : undefined;
  const additions = lines?.length ?? lineCount(out.content);
  const text =
    lines !== undefined && lines.length > 0
      ? patchOf(
          path,
          [
            {
              oldStart: 0,
              oldLines: 0,
              newStart: 1,
              newLines: lines.length,
              lines: lines.map((l) => `+${l}`),
            },
          ],
          true,
        )
      : undefined;
  return {
    content: [
      {
        type: "diff",
        changes: [{ operation: "add", path }],
        patch:
          text !== undefined && text.length <= MAX_PATCH ? { format: "git_patch", text } : null,
      },
    ],
    meta: { edit: { additions, deletions: 0, ...flags(out, true) } },
    locations: [{ path }],
  };
};

const notebook = (out: Json): Result | undefined => {
  if (typeof out.notebook_path !== "string" || out.error !== undefined) return undefined;
  const mode = out.edit_mode;
  if (mode !== "insert" && mode !== "delete" && typeof out.old_source !== "string")
    return undefined;
  const before =
    mode === "insert" ? [] : linesOf(typeof out.old_source === "string" ? out.old_source : "");
  const after =
    mode === "delete" ? [] : linesOf(typeof out.new_source === "string" ? out.new_source : "");
  if (before.length === 0 && after.length === 0) return undefined;
  const hunk: Hunk = {
    oldStart: before.length > 0 ? 1 : 0,
    oldLines: before.length,
    newStart: after.length > 0 ? 1 : 0,
    newLines: after.length,
    lines: [...before.map((l) => `-${l}`), ...after.map((l) => `+${l}`)],
  };
  const result = changed(out.notebook_path, [hunk], out);
  return result === undefined ? undefined : { ...result, locations: [{ path: out.notebook_path }] };
};

const read = (out: Json, text: Content[]): Result | undefined => {
  const file = out.file;
  if (out.type !== "text" || !isObject(file)) return undefined;
  const [startLine, numLines, totalLines] = [
    num(file.startLine),
    num(file.numLines),
    num(file.totalLines),
  ];
  if (typeof file.filePath !== "string" || startLine === undefined || numLines === undefined)
    return undefined;
  return {
    content: text,
    meta: {
      read: {
        startLine: Math.max(1, startLine),
        numLines,
        ...(totalLines !== undefined ? { totalLines } : {}),
      },
    },
    locations: [{ path: file.filePath, line: Math.max(1, startLine) }],
  };
};

const more = (yes: boolean) => (yes ? { more: true as const } : {});

const glob = (out: Json, text: Content[]): Result | undefined => {
  const found = num(out.numFiles);
  if (found === undefined) return undefined;
  const total = num(out.totalMatches);
  const floor = out.countIsComplete === false || out.timedOut === true;
  const files = total ?? found;
  return {
    content: text,
    meta: { search: { files, ...more(floor || (total === undefined && out.truncated === true)) } },
  };
};

const grep = (out: Json, text: Content[]): Result | undefined => {
  const files = num(out.numFiles);
  if (files === undefined) return undefined;
  const [matches, lines] = [num(out.numMatches), num(out.numLines)];
  return {
    content: text,
    meta: {
      search: {
        files,
        ...(out.mode === "count" && matches !== undefined ? { matches } : {}),
        ...(out.mode === "content" && lines !== undefined ? { lines } : {}),
        ...more(out.timedOut === true || num(out.appliedLimit) !== undefined),
      },
    },
  };
};

const withoutCwdNote = (text: string): string =>
  text.replace(/(?:^|(?:\r?\n)+)Shell cwd was reset to [^\r\n]*\s*$/, "");

const textWithoutCwdNote = (text: Content[]): Content[] =>
  text.map((c) => {
    if (c.type !== "content" || c.content.type !== "text") return c;
    const left = withoutCwdNote(c.content.text);
    return left === c.content.text ? c : { ...c, content: { ...c.content, text: left } };
  });

const bash = (out: Json, text: Content[], failed: boolean): Result | undefined => {
  if (typeof out.stdout !== "string" || typeof out.stderr !== "string" || out.isImage === true)
    return undefined;
  if (out.persistedOutputPath !== undefined) return undefined;
  if (typeof out.returnCodeInterpretation === "string" && out.returnCodeInterpretation !== "")
    return undefined;
  const said = text.find((c) => c.type === "content" && c.content.type === "text");
  const code =
    failed && said?.type === "content" && said.content.type === "text"
      ? /^Exit code (\d+)/.exec(said.content.text)?.[1]
      : undefined;
  const stderr = withoutCwdNote(out.stderr);
  const quiet = out.stdout === "" && stderr === "";
  const content: Content[] = quiet
    ? text
    : [{ type: "content", content: { type: "text", text: out.stdout } }];
  if (stderr !== "") {
    content.push({
      type: "content",
      content: { type: "text", text: stderr },
      _meta: { [STREAM_META]: "stderr" },
    });
  }
  const timedOutMs = num(out.timedOutAfterMs);
  const background = typeof out.backgroundTaskId === "string" || out.backgroundedByUser === true;
  return {
    content,
    meta: {
      run: {
        ...(out.interrupted === true ? { interrupted: true as const } : {}),
        ...(timedOutMs !== undefined ? { timedOutMs: Math.round(timedOutMs) } : {}),
        ...(background || timedOutMs !== undefined ? { background: true as const } : {}),
        ...(code !== undefined ? { exitCode: Number(code) } : {}),
      },
    },
  };
};

const failedCommand = (text: Content[]): Result | undefined => {
  const said = text.find((c) => c.type === "content" && c.content.type === "text");
  const code =
    said?.type === "content" && said.content.type === "text"
      ? /^Exit code (\d+)/.exec(said.content.text)?.[1]
      : undefined;
  return code === undefined
    ? undefined
    : { content: text, meta: { run: { exitCode: Number(code) } } };
};

const webFetch = (out: Json, text: Content[]): Result | undefined => {
  const status = num(out.code);
  if (status === undefined || status < 100 || status > 599) return undefined;
  const bytes = num(out.bytes);
  return {
    content: text,
    meta: {
      fetch: {
        status: Math.round(status),
        ...(bytes !== undefined ? { bytes: Math.round(bytes) } : {}),
      },
    },
  };
};

const webSearch = (out: Json): Result | undefined => {
  if (!Array.isArray(out.results)) return undefined;
  const content: Content[] = [];
  const seen = new Set<string>();
  for (const result of out.results) {
    if (typeof result === "string") {
      if (result.trim() !== "")
        content.push({ type: "content", content: { type: "text", text: result } });
    } else if (isObject(result) && Array.isArray(result.content)) {
      for (const hit of result.content) {
        if (!isObject(hit) || typeof hit.url !== "string" || seen.has(hit.url)) continue;
        seen.add(hit.url);
        const name = titleOfHit(hit.title) ?? hit.url;
        content.push({ type: "content", content: { type: "resource_link", uri: hit.url, name } });
      }
    }
  }
  return content.length > 0 ? { content } : undefined;
};

const titleOfHit = (title: unknown): string | undefined => {
  if (typeof title !== "string") return undefined;
  const line = title
    .replace(/^[\s>#*_-]+/, "")
    .replace(/[\s#*_]+$/, "")
    .trim();
  return line === "" ? undefined : line;
};

const monitor = (out: Json, text: Content[]): Result | undefined =>
  typeof out.taskId === "string"
    ? { content: text, meta: { run: { background: true } } }
    : undefined;

export const contentOf = (content: unknown): Content[] => {
  if (typeof content === "string")
    return [{ type: "content", content: { type: "text", text: content } }];
  if (!Array.isArray(content)) {
    const text = content === undefined ? "" : JSON.stringify(content);
    return [{ type: "content", content: { type: "text", text } }];
  }
  const texts: string[] = [];
  const images: Content[] = [];
  for (const part of content) {
    if (!isObject(part)) continue;
    if (part.type === "image" && isObject(part.source) && part.source.type === "base64") {
      const { data, media_type: mimeType } = part.source;
      if (
        typeof data === "string" &&
        typeof mimeType === "string" &&
        mimeType.startsWith("image/")
      ) {
        images.push({ type: "content", content: { type: "image", data, mimeType } });
      }
    } else if ("text" in part) texts.push(String(part.text ?? ""));
  }
  const text: Content[] =
    texts.length > 0 || images.length === 0
      ? [{ type: "content", content: { type: "text", text: texts.join("") } }]
      : [];
  return [...text, ...images];
};

const carried = (part: Json): boolean =>
  part.type === "image" &&
  isObject(part.source) &&
  part.source.type === "base64" &&
  typeof part.source.data === "string" &&
  typeof part.source.media_type === "string" &&
  part.source.media_type.startsWith("image/");

const clipRawValue = (value: unknown, limit: number, depth = 0): unknown => {
  if (depth > 8) return value;
  if (typeof value === "string") return clipToolText(value, limit);
  if (Array.isArray(value)) return value.map((item) => clipRawValue(item, limit, depth + 1));
  if (!isObject(value)) return value;
  let changed = false;
  const out: Json = {};
  for (const [key, child] of Object.entries(value)) {
    const next =
      (key === "data" || key === "blob") && typeof child === "string" && child.length > limit
        ? ""
        : clipRawValue(child, limit, depth + 1);
    if (next !== child) changed = true;
    out[key] = next;
  }
  return changed ? out : value;
};

export const rawOutputOf = (content: unknown, limit = MAX_TOOL_TEXT): unknown => {
  if (!Array.isArray(content)) return undefined;
  const plain = content.every((part) => isObject(part) && (part.type === "text" || carried(part)));
  if (plain) return undefined;
  return content.map((part) => {
    if (isObject(part) && carried(part) && isObject(part.source)) {
      return { ...part, source: { ...part.source, data: "" } };
    }
    return clipRawValue(part, limit);
  });
};

export const resultOf = (
  name: string,
  structured: unknown,
  content: unknown,
  failed = false,
  options: { virtual?: boolean } = {},
): Result | undefined => {
  const virtual = options.virtual === true;
  if (name === "Bash") {
    const said = contentOf(content);
    const text = textWithoutCwdNote(said);
    const read =
      failed && !isObject(structured)
        ? failedCommand(text)
        : isObject(structured)
          ? bash(structured, text, failed)
          : undefined;
    return read ?? (text.every((c, i) => c === said[i]) ? undefined : { content: text });
  }
  if (!isObject(structured)) return undefined;
  if (name === "WebFetch") return webFetch(structured, contentOf(content));
  if (failed) return undefined;
  switch (name) {
    case "Edit":
      return edit(structured);
    case "Write":
      return write(structured);
    case "NotebookEdit":
      return notebook(structured);
    case "Read":
      return read(structured, virtual ? [] : contentOf(content));
    case "Glob":
      return glob(structured, contentOf(content));
    case "Grep":
      return grep(structured, contentOf(content));
    case "Monitor":
      return monitor(structured, contentOf(content));
    case "WebSearch":
      return webSearch(structured);
    default:
      return undefined;
  }
};
