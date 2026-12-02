import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix } from "node:path";

export type ToolCallCheckInput = {
  name?: string | undefined;
  input?: unknown;
  locations?: ReadonlyArray<{ path: string; line?: number | null }> | undefined;
  cwd?: string | undefined;
  home?: string | undefined;
  platform?: NodeJS.Platform | undefined;
};

const toPosix = (raw: string): string => raw.replace(/\\/g, "/");

const normalizeAbsolute = (raw: string): string => {
  const normalized = posix.normalize(toPosix(raw));
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
};

const realVariants = (absolutePath: string): string[] => {
  const out = new Set<string>([normalizeAbsolute(absolutePath)]);
  try {
    out.add(normalizeAbsolute(realpathSync(absolutePath)));
  } catch {
    try {
      out.add(normalizeAbsolute(join(realpathSync(dirname(absolutePath)), basename(absolutePath))));
    } catch {}
  }
  return [...out];
};

const normalizeDenied = (denyRead: readonly string[]): string[] => {
  const out = new Set<string>();
  for (const entry of denyRead) {
    if (!entry || !isAbsolute(entry)) continue;
    for (const variant of realVariants(entry)) out.add(variant);
  }
  return [...out];
};

const escapeSeatbelt = (value: string): string => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

export const seatbeltProfile = (denyRead: readonly string[] | undefined): string | undefined => {
  if (!denyRead || denyRead.length === 0) return undefined;
  const denied = normalizeDenied(denyRead);
  if (denied.length === 0) return undefined;
  const rules = denied
    .map((path) => {
      const escaped = escapeSeatbelt(path);
      return `(literal "${escaped}") (subpath "${escaped}")`;
    })
    .join(" ");
  return `(version 1)\n(allow default)\n(deny file-read* ${rules})\n(deny file-write* ${rules})\n`;
};

let seatbeltAvailable: boolean | undefined;

export const canUseSeatbelt = (): boolean => {
  if (process.platform !== "darwin") return false;
  if (seatbeltAvailable !== undefined) return seatbeltAvailable;
  try {
    const res = Bun.spawnSync([
      "/usr/bin/sandbox-exec",
      "-p",
      "(version 1)(allow default)",
      "/usr/bin/true",
    ]);
    seatbeltAvailable = res.exitCode === 0;
  } catch {
    seatbeltAvailable = false;
  }
  return seatbeltAvailable;
};

const fold = (value: string, caseInsensitive: boolean): string =>
  caseInsensitive ? value.toLowerCase() : value;

const expandHome = (raw: string, home?: string): string => {
  if (!home) return raw;
  let value = raw.replace(/\$\{HOME\}/g, home).replace(/\$HOME(?![A-Za-z0-9_])/g, home);
  if (value === "~") value = home;
  else if (value.startsWith("~/")) value = `${home}${value.slice(1)}`;
  return value;
};

const stripQuotes = (raw: string): string => {
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return raw.slice(1, -1);
    }
  }
  return raw;
};

const matchesDenied = (
  candidate: string,
  denied: readonly string[],
  caseInsensitive: boolean,
): boolean => {
  const c = fold(candidate, caseInsensitive);
  for (const path of denied) {
    const d = fold(path, caseInsensitive);
    if (c === d || c.startsWith(`${d}/`)) return true;
  }
  return false;
};

const matchesParent = (
  candidate: string,
  parents: readonly string[],
  caseInsensitive: boolean,
): boolean => {
  const c = fold(candidate, caseInsensitive);
  for (const parent of parents) {
    if (c === fold(parent, caseInsensitive)) return true;
  }
  return false;
};

const isDeniedPath = (
  raw: string,
  denied: readonly string[],
  caseInsensitive: boolean,
  cwd?: string,
  home?: string,
): boolean => {
  let value = stripQuotes(raw.trim());
  if (!value) return false;
  if (value.startsWith("file://")) value = value.slice("file://".length);
  value = expandHome(value, home);
  const resolved = isAbsolute(value) ? value : cwd ? join(cwd, value) : undefined;
  if (resolved === undefined) return false;
  for (const variant of realVariants(resolved)) {
    if (matchesDenied(variant, denied, caseInsensitive)) return true;
  }
  return false;
};

const HAS_GLOB_OR_VAR = /[*?[\]{}$]/;

const isDeniedPathOrParent = (
  raw: string,
  denied: readonly string[],
  parents: readonly string[],
  caseInsensitive: boolean,
  cwd?: string,
  home?: string,
): boolean => {
  let value = stripQuotes(raw.trim());
  if (!value) return false;
  if (value.startsWith("file://")) value = value.slice("file://".length);
  value = expandHome(value, home);
  const resolved = isAbsolute(value) ? value : cwd ? join(cwd, value) : undefined;
  if (resolved === undefined) return false;
  for (const variant of realVariants(resolved)) {
    if (matchesDenied(variant, denied, caseInsensitive)) return true;
    if (matchesParent(variant, parents, caseInsensitive)) return true;
    if (HAS_GLOB_OR_VAR.test(value)) {
      let dir = dirname(variant);
      while (dir !== "/" && dir !== ".") {
        if (matchesParent(dir, parents, caseInsensitive)) return true;
        const next = dirname(dir);
        if (next === dir) break;
        dir = next;
      }
    }
  }
  return false;
};

type ParsedShell = {
  segments: string[][];
  substitutions: string[];
};

const parseShell = (command: string): ParsedShell => {
  const segments: string[][] = [];
  const substitutions: string[] = [];
  let words: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  const pushWord = () => {
    if (inToken || current !== "") {
      words.push(current);
      current = "";
      inToken = false;
    }
  };
  const pushSegment = () => {
    pushWord();
    if (words.length > 0) {
      segments.push(words);
      words = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] as string;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command[i + 1] as string;
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      while (j < command.length && depth > 0) {
        if (command[j] === "\\" && j + 1 < command.length) {
          j += 2;
          continue;
        }
        if (command[j] === "(") depth += 1;
        else if (command[j] === ")") depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        substitutions.push(command.slice(i + 2, j - 1));
        i = j - 1;
        continue;
      }
    }
    if (ch === "`") {
      let j = i + 1;
      while (j < command.length && command[j] !== "`") {
        if (command[j] === "\\" && j + 1 < command.length) j += 2;
        else j += 1;
      }
      if (j < command.length) {
        substitutions.push(command.slice(i + 1, j));
        i = j;
        continue;
      }
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "<" || ch === ">") {
      pushWord();
      const next = command[i + 1];
      if (next === ch || (ch === "<" && next === ">") || (ch === ">" && next === "&")) i += 1;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
      pushSegment();
      if ((ch === "|" || ch === "&") && command[i + 1] === ch) i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      pushWord();
      continue;
    }
    current += ch;
    inToken = true;
  }
  pushSegment();
  return { segments, substitutions };
};

const tokenCandidates = (token: string): string[] => {
  const candidates = [token];
  const eq = token.indexOf("=");
  if (eq !== -1 && eq + 1 < token.length) candidates.push(token.slice(eq + 1));
  const at = token.indexOf("@");
  if (at !== -1 && at + 1 < token.length) candidates.push(token.slice(at + 1));
  return candidates;
};

const nextCwd = (words: readonly string[], current: string | undefined, home?: string) => {
  if (words[0] !== "cd") return current;
  const target = words[1];
  if (!target || target === "-") return current;
  const expanded = expandHome(target, home);
  if (isAbsolute(expanded)) return normalizeAbsolute(expanded);
  return current ? normalizeAbsolute(join(current, expanded)) : current;
};

const rawReferencesParent = (
  expandedRaw: string,
  parents: readonly string[],
  caseInsensitive: boolean,
  home?: string,
): boolean => {
  let scrubbed = fold(expandedRaw, caseInsensitive);
  if (home) {
    const homeVariants = realVariants(home).map((v) => fold(v, caseInsensitive));
    for (const hv of homeVariants) {
      scrubbed = scrubbed.split(`${hv}/`).join(" ").split(hv).join(" ");
    }
  }
  for (const parent of parents) {
    const p = fold(parent, caseInsensitive);
    let idx = scrubbed.indexOf(p);
    while (idx !== -1) {
      const after = scrubbed[idx + p.length];
      if (after === undefined || after === "/" || /[\s"'`;&|<>),]/.test(after)) return true;
      idx = scrubbed.indexOf(p, idx + 1);
    }
  }
  return false;
};

const isDeniedCommand = (
  command: string,
  denied: readonly string[],
  parents: readonly string[],
  caseInsensitive: boolean,
  cwd?: string,
  home?: string,
  depth = 0,
): boolean => {
  if (depth > 5) return false;
  const expandedRaw = expandHome(command, home);
  const foldedRaw = fold(expandedRaw, caseInsensitive);
  for (const path of denied) {
    if (foldedRaw.includes(fold(path, caseInsensitive))) return true;
  }
  if (rawReferencesParent(expandedRaw, parents, caseInsensitive, home)) return true;
  const { segments, substitutions } = parseShell(command);
  for (const sub of substitutions) {
    if (isDeniedCommand(sub, denied, parents, caseInsensitive, cwd, home, depth + 1)) return true;
  }
  let segCwd = cwd;
  for (const words of segments) {
    for (const token of words) {
      for (const candidate of tokenCandidates(token)) {
        if (isDeniedPathOrParent(candidate, denied, parents, caseInsensitive, segCwd, home)) {
          return true;
        }
      }
    }
    segCwd = nextCwd(words, segCwd, home);
  }
  return false;
};

const COMMAND_KEYS = new Set(["CommandLine", "command", "cmd"]);
const CWD_KEYS = ["Cwd", "cwd", "workingDirectory"] as const;
const PATH_KEY = /(?:path|file|dir|target|source|src|dest|uri|url|location|cwd|root)/i;

const effectiveCwdOf = (input: unknown, fallback?: string): string | undefined => {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    for (const key of CWD_KEYS) {
      const value = record[key];
      if (typeof value === "string" && value.trim() !== "") {
        if (isAbsolute(value)) return normalizeAbsolute(value);
        if (fallback) return normalizeAbsolute(join(fallback, value));
      }
    }
  }
  return fallback;
};

const inspectPathValue = (
  value: unknown,
  denied: readonly string[],
  caseInsensitive: boolean,
  cwd: string | undefined,
  home: string | undefined,
  depth = 0,
): boolean => {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === "string") return isDeniedPath(value, denied, caseInsensitive, cwd, home);
  if (Array.isArray(value)) {
    return value.some((item) =>
      inspectPathValue(item, denied, caseInsensitive, cwd, home, depth + 1),
    );
  }
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      inspectPathValue(entry, denied, caseInsensitive, cwd, home, depth + 1),
    );
  }
  return false;
};

const inspectInput = (
  value: unknown,
  denied: readonly string[],
  parents: readonly string[],
  caseInsensitive: boolean,
  cwd: string | undefined,
  home: string | undefined,
  isShellTool: boolean,
  depth = 0,
): boolean => {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === "string") {
    return isShellTool
      ? isDeniedCommand(value, denied, parents, caseInsensitive, cwd, home)
      : false;
  }
  if (Array.isArray(value)) {
    return value.some((item) =>
      inspectInput(item, denied, parents, caseInsensitive, cwd, home, false, depth + 1),
    );
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === "string" && COMMAND_KEYS.has(key)) {
        if (isDeniedCommand(entry, denied, parents, caseInsensitive, cwd, home)) return true;
        continue;
      }
      if (PATH_KEY.test(key)) {
        if (inspectPathValue(entry, denied, caseInsensitive, cwd, home, depth + 1)) return true;
        continue;
      }
      if (typeof entry === "object" && entry !== null) {
        if (inspectInput(entry, denied, parents, caseInsensitive, cwd, home, false, depth + 1)) {
          return true;
        }
      }
    }
  }
  return false;
};

export const isDeniedToolCall = (
  call: ToolCallCheckInput,
  denyRead: readonly string[] | undefined,
): boolean => {
  if (!denyRead || denyRead.length === 0) return false;
  const denied = normalizeDenied(denyRead);
  if (denied.length === 0) return false;
  const parents = [...new Set(denied.map((p) => dirname(p)).filter((d) => d !== "/" && d !== "."))];
  const caseInsensitive = (call.platform ?? process.platform) === "darwin";
  const cwd = effectiveCwdOf(call.input, call.cwd);
  for (const loc of call.locations ?? []) {
    if (isDeniedPath(loc.path, denied, caseInsensitive, cwd, call.home)) return true;
  }
  return inspectInput(
    call.input,
    denied,
    parents,
    caseInsensitive,
    cwd,
    call.home,
    call.name === "run_command",
  );
};
