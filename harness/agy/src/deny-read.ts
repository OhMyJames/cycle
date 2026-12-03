import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix } from "node:path";
import { isJsonObject } from "@cycle/harness";

export type ToolCallCheckInput = {
  name?: string | undefined;
  input?: unknown;
  locations?: ReadonlyArray<{ path: string; line?: number | null }> | undefined;
  cwd?: string | undefined;
  home?: string | undefined;
  platform?: NodeJS.Platform | undefined;
};

const normAbs = (raw: string): string => {
  const n = posix.normalize(raw.replace(/\\/g, "/"));
  return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n;
};

const realVariants = (p: string): string[] => {
  const out = new Set<string>([normAbs(p)]);
  try {
    out.add(normAbs(realpathSync(p)));
  } catch {
    try {
      out.add(normAbs(join(realpathSync(dirname(p)), basename(p))));
    } catch {}
  }
  return [...out];
};

const normalizeDenied = (denyRead: readonly string[]): string[] => {
  const out = new Set<string>();
  for (const e of denyRead) if (e && isAbsolute(e)) for (const v of realVariants(e)) out.add(v);
  return [...out];
};

const ROOT_DIRS =
  "/ . /tmp /private/tmp /var /var/tmp /private/var /private/var/tmp /etc /Users /home".split(" ");

const scopedParents = (denied: readonly string[], home?: string): string[] => {
  const roots = new Set<string>([
    ...ROOT_DIRS,
    ...realVariants(tmpdir()),
    ...(home && isAbsolute(home) ? realVariants(home) : []),
  ]);
  const counts = new Map<string, number>();
  for (const p of denied) {
    const parent = normAbs(dirname(p));
    if (!roots.has(parent)) counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  const homeParent = new Set(home && isAbsolute(home) ? realVariants(dirname(home)) : []);
  const multiDir = [...counts.values()].some((c) => c >= 2);
  return [...counts].flatMap(([p, c]) => (c >= 2 || homeParent.has(p) || !multiDir ? [p] : []));
};

export const seatbeltProfile = (denyRead: readonly string[] | undefined): string | undefined => {
  const denied = denyRead?.length ? normalizeDenied(denyRead) : [];
  if (!denied.length) return undefined;
  const rules = denied
    .map((p) => {
      const e = p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      return `(literal "${e}") (subpath "${e}")`;
    })
    .join(" ");
  return `(version 1)\n(allow default)\n(deny file-read* ${rules})\n(deny file-write* ${rules})\n`;
};

let seatbeltAvailable: boolean | undefined;
export const canUseSeatbelt = (): boolean => {
  if (process.platform !== "darwin") return false;
  if (seatbeltAvailable === undefined) {
    try {
      const r = Bun.spawnSync([
        "/usr/bin/sandbox-exec",
        "-p",
        "(version 1)(allow default)",
        "/usr/bin/true",
      ]);
      seatbeltAvailable = r.exitCode === 0;
    } catch {
      seatbeltAvailable = false;
    }
  }
  return seatbeltAvailable;
};

const expandHome = (raw: string, home?: string): string => {
  if (!home) return raw;
  const v = raw.replace(/\$\{HOME\}/g, home).replace(/\$HOME(?![A-Za-z0-9_])/g, home);
  return v === "~" ? home : v.startsWith("~/") ? `${home}${v.slice(1)}` : v;
};

const parseShell = (cmd: string): { segments: string[][]; substitutions: string[] } => {
  const [segments, substitutions]: [string[][], string[]] = [[], []];
  let [words, cur, inTok, quote] = [[] as string[], "", false, null as "'" | '"' | null];
  const pushWord = () => {
    if (inTok || cur !== "") {
      words.push(cur);
      [cur, inTok] = ["", false];
    }
  };
  const pushSeg = () => {
    pushWord();
    if (words.length > 0) {
      segments.push(words);
      words = [];
    }
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i] as string;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
    } else if (ch === "\\" && i + 1 < cmd.length) {
      cur += cmd[++i] as string;
      inTok = true;
    } else if (ch === "$" && cmd[i + 1] === "(") {
      let [depth, j] = [1, i + 2];
      while (j < cmd.length && depth > 0) {
        if (cmd[j] === "\\" && j + 1 < cmd.length) j += 2;
        else {
          if (cmd[j] === "(") depth++;
          else if (cmd[j] === ")") depth--;
          j++;
        }
      }
      if (depth === 0) {
        substitutions.push(cmd.slice(i + 2, j - 1));
        i = j - 1;
      } else {
        cur += ch;
        inTok = true;
      }
    } else if (ch === "`") {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== "`") j += cmd[j] === "\\" && j + 1 < cmd.length ? 2 : 1;
      if (j < cmd.length) {
        substitutions.push(cmd.slice(i + 1, j));
        i = j;
      } else {
        cur += ch;
        inTok = true;
      }
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inTok = true;
    } else if (ch === "<" || ch === ">") {
      pushWord();
      const n = cmd[i + 1];
      if (n === ch || (ch === "<" && n === ">") || (ch === ">" && n === "&")) i++;
    } else if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
      pushSeg();
      if ((ch === "|" || ch === "&") && cmd[i + 1] === ch) i++;
    } else if (ch === " " || ch === "\t" || ch === "\r") pushWord();
    else {
      cur += ch;
      inTok = true;
    }
  }
  pushSeg();
  return { segments, substitutions };
};

const COMMAND_KEY = /(?:command|cmd|script|shell|code|exec|args|argv)/i;
const SHELL_TOOL_NAME = /(?:command|shell|bash|zsh|\bsh\b|exec|terminal|run_checks|run_script)/i;
const PATH_KEY = /(?:path|file|dir|target|source|src|dest|uri|url|location|cwd|root)/i;
const SAFE_TEXT_KEY =
  /^(?:content|replacement|oldtext|newtext|old_string|new_string|query|pattern|summary|description|message|title|prompt|reason)$/i;
const KNOWN_FILE_TOOL =
  /^(?:read_file|view_file|write_file|edit_file|replace_file_content|multi_replace_file_content|grep_search|find_by_name|list_dir|delete_file)$/i;

export const isDeniedToolCall = (
  call: ToolCallCheckInput,
  denyRead: readonly string[] | undefined,
): boolean => {
  const denied = denyRead?.length ? normalizeDenied(denyRead) : [];
  if (!denied.length) return false;
  const home = call.home;
  const parents = scopedParents(denied, home);
  const ci = (call.platform ?? process.platform) === "darwin";
  const fold = (v: string) => (ci ? v.toLowerCase() : v);
  const [foldedDenied, foldedParents] = [denied.map(fold), parents.map(fold)];
  const homeVariants = home ? realVariants(home).map(fold) : [];

  let baseCwd = call.cwd;
  if (isJsonObject(call.input)) {
    for (const k of ["Cwd", "cwd", "workingDirectory"]) {
      const v = call.input[k];
      if (typeof v === "string" && v.trim()) {
        baseCwd = isAbsolute(v) ? normAbs(v) : baseCwd ? normAbs(join(baseCwd, v)) : baseCwd;
        break;
      }
    }
  }

  const matchesParent = (dir: string, anc: boolean): boolean => {
    const c = fold(dir);
    return anc
      ? foldedParents.some(
          (p) => c === p || (c === "/" && p.startsWith("/")) || p.startsWith(`${c}/`),
        )
      : foldedParents.includes(c);
  };

  const checkPath = (raw: string, anc: boolean, cwd?: string): boolean => {
    let val = raw.trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    )
      val = val.slice(1, -1);
    if (!val) return false;
    if (val.startsWith("file://")) val = val.slice(7);
    val = expandHome(val, home);
    const resolved = isAbsolute(val) ? val : cwd ? join(cwd, val) : undefined;
    if (!resolved) return false;
    const hasGlob = /[*?[\]{}$]/.test(val);
    for (const variant of realVariants(resolved)) {
      const c = fold(variant);
      if (foldedDenied.some((d) => c === d || c.startsWith(`${d}/`)) || matchesParent(variant, anc))
        return true;
      if (hasGlob) {
        let dir = dirname(variant);
        while (dir !== "/" && dir !== ".") {
          if (matchesParent(dir, anc)) return true;
          const next = dirname(dir);
          if (next === dir) break;
          dir = next;
        }
        if (anc && dir === "/" && parents.length > 0) return true;
      }
    }
    return false;
  };

  const isDeniedCmd = (cmd: string, cwd?: string, depth = 0): boolean => {
    if (depth > 5) return false;
    const folded = fold(expandHome(cmd, home));
    if (foldedDenied.some((d) => folded.includes(d))) return true;
    let scrubbed = folded;
    for (const hv of homeVariants)
      scrubbed = scrubbed.split(`${hv}/`).join(" ").split(hv).join(" ");
    for (const p of foldedParents) {
      for (let idx = scrubbed.indexOf(p); idx !== -1; idx = scrubbed.indexOf(p, idx + 1)) {
        const after = scrubbed[idx + p.length];
        if (after === undefined || after === "/" || /[\s"'`;&|<>),]/.test(after)) return true;
      }
    }
    const { segments, substitutions } = parseShell(cmd);
    if (substitutions.some((sub) => isDeniedCmd(sub, cwd, depth + 1))) return true;
    let segCwd = cwd;
    for (const words of segments) {
      for (const tok of words) {
        const [eq, at] = [tok.indexOf("="), tok.indexOf("@")];
        const cands = [
          tok,
          ...(eq !== -1 && eq + 1 < tok.length ? [tok.slice(eq + 1)] : []),
          ...(at !== -1 && at + 1 < tok.length ? [tok.slice(at + 1)] : []),
        ];
        if (cands.some((c) => checkPath(c, false, segCwd))) return true;
      }
      if (words[0] === "cd" && words[1] && words[1] !== "-") {
        const exp = expandHome(words[1], home);
        segCwd = isAbsolute(exp) ? normAbs(exp) : segCwd ? normAbs(join(segCwd, exp)) : segCwd;
      }
    }
    return false;
  };

  const inspectPath = (v: unknown, d = 0): boolean =>
    d > 8 || v == null
      ? false
      : typeof v === "string"
        ? checkPath(v, true, baseCwd)
        : Array.isArray(v)
          ? v.some((x) => inspectPath(x, d + 1))
          : typeof v === "object" &&
            Object.values(v as Record<string, unknown>).some((x) => inspectPath(x, d + 1));

  const inspectCmd = (v: unknown, d = 0): boolean => {
    if (d > 8 || v == null) return false;
    if (typeof v === "string") return isDeniedCmd(v, baseCwd);
    if (Array.isArray(v)) {
      const strs = v.filter((x): x is string => typeof x === "string");
      return (
        (strs.length > 0 && isDeniedCmd(strs.join(" "), baseCwd)) ||
        v.some((x) => inspectCmd(x, d + 1))
      );
    }
    return (
      typeof v === "object" &&
      Object.values(v as Record<string, unknown>).some((x) => inspectCmd(x, d + 1))
    );
  };

  const inspect = (v: unknown, shell: boolean, unk: boolean, d = 0): boolean => {
    if (d > 8 || v == null) return false;
    if (typeof v === "string")
      return shell
        ? isDeniedCmd(v, baseCwd)
        : unk && (checkPath(v, true, baseCwd) || isDeniedCmd(v, baseCwd));
    if (Array.isArray(v))
      return shell ? inspectCmd(v, d + 1) : v.some((x) => inspect(x, false, unk, d + 1));
    if (typeof v === "object") {
      for (const [k, entry] of Object.entries(v as Record<string, unknown>)) {
        if (COMMAND_KEY.test(k) || shell) {
          if (inspectCmd(entry, d + 1)) return true;
        } else if (PATH_KEY.test(k)) {
          if (inspectPath(entry, d + 1)) return true;
        } else if (unk && !SAFE_TEXT_KEY.test(k)) {
          if (inspect(entry, false, true, d + 1)) return true;
        } else if (typeof entry === "object" && entry !== null && inspect(entry, false, unk, d + 1))
          return true;
      }
    }
    return false;
  };

  if ((call.locations ?? []).some((loc) => checkPath(loc.path, true, baseCwd))) return true;
  const isShell = call.name !== undefined && SHELL_TOOL_NAME.test(call.name);
  return inspect(call.input, isShell, !isShell && (!call.name || !KNOWN_FILE_TOOL.test(call.name)));
};
