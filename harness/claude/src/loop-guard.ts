// In-memory SDK PreToolUse guard for automated Loop sessions (`origin.kind === "loop"`, CYC-594).
//
// In Claude Code's `auto` permission mode, the SDK's classifier handles tool requests without calling `canUseTool`, so
// outer client policies cannot intercept worktree `git push` or `.git/config` tampering. Registering this guard as an
// in-memory `PreToolUse` hook provides best-effort defense-in-depth inside the adapter process (out of reach of
// workspace edits):
// - Every Loop role: parses Bash commands and file tool paths to deny `git push`, `git remote` mutations, `git config`
//   writes, dangerous `git -c` overrides, `.git/config` / `.git/hooks/*` access, and sensitive credential file access.
// - Non-`dev` (read-only) Loop roles: additionally denies Write / Edit / MultiEdit / NotebookEdit.
//
// Because text-based shell inspection cannot exhaustively block every shell construct, this guard is defense-in-depth
// rather than a hard isolation boundary; the credential boundary is enforced by keeping remote push credentials and
// `delivery.git` exclusively on the control plane.
//
// When a tool call is not blocked, the hook returns `{}` (never `permissionDecision: "allow"`) so the session's normal
// permission mode and `canUseTool` policy still run.

import { readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import type { HookCallback, HookJSONOutput, Options } from "@anthropic-ai/claude-agent-sdk";

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const PATH_KEY = /^(file_path|notebook_path|path|paths|file|files|dir|directory|target|cwd)$/i;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const SHELL_VALUE_FLAGS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);
const MAX_SCRIPT_INSPECT_BYTES = 256 * 1024;
const INTERPRETERS = new Set(["node", "bun", "python", "python3", "perl", "ruby", "php"]);
const WRAPPERS = new Set([
  "env",
  "command",
  "builtin",
  "exec",
  "sudo",
  "nohup",
  "time",
  "timeout",
  "xargs",
  "nice",
  "stdbuf",
  "setsid",
  "ionice",
  "chrt",
  "taskset",
]);
const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  sudo: new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U"]),
  exec: new Set(["-a"]),
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  nice: new Set(["-n", "--adjustment"]),
  stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "-P", "-u"]),
  xargs: new Set(["-I", "-J", "-L", "-l", "-n", "-P", "-s", "-E", "-d", "-a", "-R", "-S"]),
  chrt: new Set(["-p"]),
  taskset: new Set(["-c"]),
};
const WRAPPER_POSITIONAL_ARGS: Record<string, number> = {
  timeout: 1,
  chrt: 1,
  taskset: 1,
};
const EXPORT_BUILTINS = new Set(["export", "declare", "typeset", "local", "readonly"]);
const FIND_EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const SEARCH_PROGRAMS = new Set(["rg", "grep", "egrep", "fgrep"]);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

const DANGEROUS_GIT_CONFIG_KEY =
  /^(alias\.|core\.(hooksPath|sshCommand|fsmonitor|pager|editor|gitProxy|askPass|attributesFile)|credential\.|url\.|remote\..*\.(url|pushurl|uploadpack|receivepack)|merge\..*\.driver|diff\.(external|.*\.textconv|.*\.command)|include\.|includeIf\.|filter\.)/i;

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--list-cmds",
]);

const GIT_CONFIG_WRITE_FLAGS = new Set([
  "--add",
  "--unset",
  "--unset-all",
  "--replace-all",
  "--remove-section",
  "--rename-section",
  "-e",
  "--edit",
]);

const GIT_CONFIG_READ_FLAGS = new Set([
  "-l",
  "--list",
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
]);

const GIT_CONFIG_VALUE_FLAGS = new Set(["-f", "--file", "--blob", "--type", "--default"]);

const GIT_CONFIG_WRITE_SUBCOMMANDS = new Set([
  "set",
  "unset",
  "edit",
  "remove-section",
  "rename-section",
]);

const GIT_REMOTE_READ_SUBCOMMANDS = new Set(["show", "get-url"]);

const ENV_TEMPLATE = /^\.env\.(example|sample|template)$/i;
const SENSITIVE_BASENAME =
  /^(\.env(\..+)?|[^./][^/]*\.pem|[^./][^/]*\.key|id_(rsa|ed25519|ecdsa|dsa)(\..*)?|\.netrc|\.npmrc|\.git-credentials|secrets\.env|providers\.json|gateway\.json|team-provider\.json|loop\.json|auto-loop\.json|[^./][^/]*\.secret.*)$/i;
const SENSITIVE_DOT_EXT = /^\.(pem|key|secret(\..*)?)$/i;
const SENSITIVE_CREDENTIALS = /^credentials(\.(?!([tj]sx?|md|txt\.example)$)[^/]+)?$/i;

const DANGEROUS_GIT_ENV_PREFIX =
  /^(GIT_CONFIG|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_SSH|GIT_SSH_COMMAND|GIT_ASKPASS)(?:=|$)/;
const DANGEROUS_GIT_ENV =
  /^(GIT_CONFIG|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_SSH|GIT_SSH_COMMAND|GIT_ASKPASS)=/;

const INLINE_SCRIPT_DENY =
  /(?:^|[\s"'`(/\\])(?:\.git\/(?:config|hooks|worktrees\/[^"'`\s)]*\/config)|git\s+push\b|git\s+remote\s+(?:set-url|add|remove|rm|rename)\b|git\s+config\b|\.ssh\/|secrets\.env\b|providers\.json\b|gateway\.json\b|loop\.json\b)/i;

const deny = (reason: string): HookJSONOutput => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
});

const toPosix = (raw: string): string => raw.replaceAll("\\", "/");
const hasGlob = (part: string): boolean => /[*?[\]]/.test(part);

const globMatches = (pattern: string, literal: string): boolean => {
  let src = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] as string;
    if (ch === "*") {
      src += ".*";
    } else if (ch === "?") {
      src += ".";
    } else if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close === -1) {
        src += "\\[";
      } else {
        let cls = pattern.slice(i + 1, close);
        if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
        src += `[${cls}]`;
        i = close;
      }
    } else if (/[.+^${}()|\\]/.test(ch)) {
      src += `\\${ch}`;
    } else {
      src += ch;
    }
  }
  src += "$";
  try {
    return new RegExp(src, "i").test(literal);
  } catch {
    return true;
  }
};

const isDotGitPart = (part: string): boolean =>
  part === ".git" || (part.startsWith(".") && hasGlob(part) && globMatches(part, ".git"));

const resolveDir = (target: string, currentCwd: string | undefined): string => {
  const p = toPosix(target.trim());
  if (p.startsWith("/") || p.startsWith("~")) return posix.normalize(p);
  if (currentCwd === undefined || currentCwd === "") return posix.normalize(p);
  const c = toPosix(currentCwd);
  return c.startsWith("/") ? posix.resolve(c, p) : posix.normalize(posix.join(c, p));
};

const pathCandidates = (raw: string, cwd?: string): string[] => {
  const p = toPosix(raw.trim());
  if (p === "") return [];
  const out = [posix.normalize(p)];
  if (!p.startsWith("/") && !p.startsWith("~") && cwd !== undefined && cwd !== "") {
    out.push(resolveDir(p, cwd));
  }
  return out;
};

const readScriptFile = (diskPath: string): string | undefined => {
  try {
    const info = statSync(diskPath);
    if (!info.isFile() || info.size > MAX_SCRIPT_INSPECT_BYTES) return undefined;
    return readFileSync(diskPath, "utf8");
  } catch {
    return undefined;
  }
};

const isGitInternalPath = (raw: string, cwd?: string): boolean => {
  for (const candidate of pathCandidates(raw, cwd)) {
    const parts = candidate.split("/").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      if (!isDotGitPart(parts[i] as string)) continue;
      const tail = parts.slice(i + 1);
      if (tail.some((part) => part === "hooks" || /^config(\..*)?$/i.test(part) || hasGlob(part))) {
        return true;
      }
    }
  }
  return false;
};

const touchesGitDir = (raw: string, cwd?: string): boolean => {
  for (const candidate of pathCandidates(raw, cwd)) {
    const parts = candidate.split("/").filter(Boolean);
    if (parts.some((part) => isDotGitPart(part))) return true;
  }
  return false;
};

const isSensitivePath = (raw: string, denyRead: readonly string[], cwd?: string): boolean => {
  const normalizedDenied = denyRead.map((p) => posix.normalize(toPosix(p)));
  const isExplicitPath = raw.includes("/") || raw.includes("\\") || raw.startsWith("~");
  for (const candidate of pathCandidates(raw, cwd)) {
    for (const denied of normalizedDenied) {
      if (candidate === denied || candidate.startsWith(`${denied}/`)) return true;
    }
    const parts = candidate.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    if (parts.includes(".ssh")) return true;
    const joined = `/${parts.join("/")}`;
    if (
      joined.endsWith("/.aws/credentials") ||
      joined.endsWith("/.config/gh/hosts.yml") ||
      joined.endsWith("/.docker/config.json") ||
      joined.endsWith("/.kube/config")
    ) {
      return true;
    }
    const base = parts[parts.length - 1] ?? "";
    if (ENV_TEMPLATE.test(base)) continue;
    if (
      SENSITIVE_BASENAME.test(base) ||
      SENSITIVE_CREDENTIALS.test(base) ||
      (isExplicitPath && SENSITIVE_DOT_EXT.test(base))
    ) {
      return true;
    }
  }
  return false;
};

type Heredoc = { body: string; quoted: boolean };
type Segment = {
  words: string[];
  redirections: string[];
  heredocs: Heredoc[];
  pipedFromPrev: boolean;
};
type PendingHeredoc = {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
  target: Heredoc[];
};

const parseHeredocOperator = (
  source: string,
  start: number,
): { delimiter: string; stripTabs: boolean; quoted: boolean; end: number } | undefined => {
  if (source[start] !== "<" || source[start + 1] !== "<" || source[start + 2] === "<") {
    return undefined;
  }
  let j = start + 2;
  let stripTabs = false;
  if (source[j] === "-") {
    stripTabs = true;
    j++;
  }
  while (j < source.length && (source[j] === " " || source[j] === "\t")) j++;
  let delimiter = "";
  let quoted = false;
  let q: "'" | '"' | undefined;
  while (j < source.length) {
    const ch = source[j] as string;
    if (q === "'") {
      if (ch === "'") q = undefined;
      else delimiter += ch;
      j++;
      continue;
    }
    if (q === '"') {
      if (ch === '"') q = undefined;
      else if (ch === "\\") {
        j++;
        delimiter += source[j] ?? "";
      } else delimiter += ch;
      j++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quoted = true;
      q = ch;
      j++;
      continue;
    }
    if (ch === "\\") {
      quoted = true;
      j++;
      delimiter += source[j] ?? "";
      j++;
      continue;
    }
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "<" ||
      ch === ">" ||
      ch === "(" ||
      ch === ")"
    ) {
      break;
    }
    delimiter += ch;
    j++;
  }
  if (delimiter === "") return undefined;
  return { delimiter, stripTabs, quoted, end: j };
};

const consumeHeredocs = (
  source: string,
  startAfterNewline: number,
  pending: readonly PendingHeredoc[],
): number => {
  let pos = startAfterNewline;
  for (const hd of pending) {
    const bodyLines: string[] = [];
    while (pos < source.length) {
      const nl = source.indexOf("\n", pos);
      const lineEnd = nl === -1 ? source.length : nl;
      let line = source.slice(pos, lineEnd);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      pos = nl === -1 ? source.length : nl + 1;
      const candidate = hd.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === hd.delimiter) break;
      bodyLines.push(line);
    }
    hd.target.push({ body: bodyLines.join("\n"), quoted: hd.quoted });
  }
  return pos;
};

/** Scans a `$(...)` starting at index `open` (pointing at `$`), skipping quotes and heredoc bodies inside it. */
const scanDollarParen = (source: string, open: number): { inner: string; end: number } => {
  let depth = 1;
  let j = open + 2;
  let innerQuote: "'" | '"' | undefined;
  let pending: PendingHeredoc[] = [];
  while (j < source.length && depth > 0) {
    const ch = source[j] as string;
    if (innerQuote === "'") {
      if (ch === "'") innerQuote = undefined;
      j++;
      continue;
    }
    if (innerQuote === '"') {
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === '"') innerQuote = undefined;
      j++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      innerQuote = ch;
      j++;
      continue;
    }
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === "<") {
      const hd = parseHeredocOperator(source, j);
      if (hd !== undefined) {
        pending.push({
          delimiter: hd.delimiter,
          stripTabs: hd.stripTabs,
          quoted: hd.quoted,
          target: [],
        });
        j = hd.end;
        continue;
      }
    }
    if (ch === "\n" && pending.length > 0) {
      j = consumeHeredocs(source, j + 1, pending);
      pending = [];
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    j++;
  }
  return { inner: source.slice(open + 2, depth === 0 ? j - 1 : j), end: j };
};

/** Extracts `$(...)` and `` `...` `` command substitutions from an unquoted heredoc body. */
const extractUnquotedSubstitutions = (body: string): string[] => {
  const subs: string[] = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "$" && body[i + 1] === "(") {
      const { inner, end } = scanDollarParen(body, i);
      subs.push(inner);
      i = end - 1;
      continue;
    }
    if (c === "`") {
      let j = i + 1;
      while (j < body.length && body[j] !== "`") {
        if (body[j] === "\\") j++;
        j++;
      }
      subs.push(body.slice(i + 1, j));
      i = j;
    }
  }
  return subs;
};

/**
 * Splits a shell command into segments while preserving redirection targets, consuming `<<WORD` / `<<-WORD` heredoc
 * bodies as data attached to their owning segment, and extracting `$(...)` / `` `...` `` command substitutions.
 */
const parseShell = (command: string): { segments: Segment[]; substitutions: string[] } => {
  const segments: Segment[] = [];
  const substitutions: string[] = [];
  let words: string[] = [];
  let redirections: string[] = [];
  let heredocs: Heredoc[] = [];
  let pendingHeredocs: PendingHeredoc[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  let nextIsRedirect = false;
  let nextIsHereString = false;
  let pipedFromPrev = false;

  const endWord = () => {
    if (!inWord) return;
    if (nextIsRedirect) {
      redirections.push(word);
      nextIsRedirect = false;
    } else if (nextIsHereString) {
      heredocs.push({ body: word, quoted: true });
      nextIsHereString = false;
    } else {
      words.push(word);
    }
    word = "";
    inWord = false;
  };

  const endSegment = (nextPiped = false) => {
    endWord();
    nextIsRedirect = false;
    nextIsHereString = false;
    if (words.length > 0 || redirections.length > 0 || heredocs.length > 0) {
      segments.push({ words, redirections, heredocs, pipedFromPrev });
    }
    words = [];
    redirections = [];
    heredocs = [];
    pipedFromPrev = nextPiped;
  };

  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else word += c;
      continue;
    }
    // Extract $(...) command substitutions in unquoted and double-quoted contexts.
    if (c === "$" && command[i + 1] === "(") {
      const { inner, end } = scanDollarParen(command, i);
      substitutions.push(inner);
      word += command.slice(i, end);
      inWord = true;
      i = end - 1;
      continue;
    }
    // Extract `...` command substitutions in unquoted and double-quoted contexts.
    if (c === "`") {
      let j = i + 1;
      while (j < command.length && command[j] !== "`") {
        if (command[j] === "\\") j++;
        j++;
      }
      substitutions.push(command.slice(i + 1, j));
      word += command.slice(i, j + 1);
      inWord = true;
      i = j;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = undefined;
      else if (c === "\\") {
        i++;
        word += command[i] ?? "";
      } else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === "\\") {
      i++;
      word += command[i] ?? "";
      inWord = true;
    } else if (c === " " || c === "\t") {
      endWord();
    } else if (c === "\n") {
      endSegment();
      if (pendingHeredocs.length > 0) {
        const nextPos = consumeHeredocs(command, i + 1, pendingHeredocs);
        for (const hd of pendingHeredocs) {
          const latest = hd.target[hd.target.length - 1];
          if (latest !== undefined && !latest.quoted) {
            substitutions.push(...extractUnquotedSubstitutions(latest.body));
          }
        }
        pendingHeredocs = [];
        i = nextPos - 1;
      }
    } else if (c === ";" || c === "(" || c === ")") {
      endSegment(false);
    } else if (c === "|") {
      if (command[i + 1] === "|") {
        i++;
        endSegment(false);
      } else {
        if (command[i + 1] === "&") i++;
        endSegment(true);
      }
    } else if (c === "&") {
      if (command[i + 1] === ">") {
        endWord();
        i++;
        if (command[i + 1] === ">") i++;
        nextIsRedirect = true;
      } else {
        if (command[i + 1] === "&") i++;
        endSegment(false);
      }
    } else if (c === ">" || c === "<") {
      // Handle leading fd digits like `2>` or `1>>`
      if (inWord && /^\d+$/.test(word)) {
        word = "";
        inWord = false;
      } else {
        endWord();
      }
      if (c === "<") {
        const hd = parseHeredocOperator(command, i);
        if (hd !== undefined) {
          // Ensure this segment owns the heredoc even if no more words follow on the line.
          pendingHeredocs.push({
            delimiter: hd.delimiter,
            stripTabs: hd.stripTabs,
            quoted: hd.quoted,
            target: heredocs,
          });
          i = hd.end - 1;
          continue;
        }
      }
      const next = command[i + 1];
      if (c === "<" && next === "<" && command[i + 2] === "<") {
        // Here-string (`<<< word`): attach word as heredoc data so stdin-consuming shells/interpreters inspect it.
        i += 2;
        nextIsHereString = true;
        continue;
      }
      if (
        (c === ">" && (next === ">" || next === "|" || next === "&")) ||
        (c === "<" && next === ">")
      ) {
        i++;
      }
      nextIsRedirect = true;
    } else {
      word += c;
      inWord = true;
    }
  }
  endSegment();
  return { segments, substitutions };
};

const programOf = (token: string): string => posix.basename(toPosix(token));

const unwrapCommand = (
  words: readonly string[],
): { words: string[]; dangerousEnv?: string; chdir?: string; embeddedCommands: string[] } => {
  let i = 0;
  let dangerousEnv: string | undefined;
  let chdir: string | undefined;
  const embeddedCommands: string[] = [];
  while (i < words.length) {
    const token = words[i] as string;
    if (ENV_ASSIGN.test(token)) {
      if (DANGEROUS_GIT_ENV.test(token)) dangerousEnv = token.slice(0, token.indexOf("="));
      i++;
      continue;
    }
    const prog = programOf(token);
    if (!WRAPPERS.has(prog)) break;
    i++;
    const valueFlags = WRAPPER_VALUE_FLAGS[prog];
    let positionalRemaining = WRAPPER_POSITIONAL_ARGS[prog] ?? 0;
    // Skip flags (with optional flag arguments), env assignments, and wrapper-specific positional args (e.g. timeout duration).
    while (i < words.length) {
      const arg = words[i] as string;
      if (arg === "--") {
        i++;
        break;
      }
      if ((prog === "env" || prog === "sudo") && ENV_ASSIGN.test(arg)) {
        if (DANGEROUS_GIT_ENV.test(arg)) dangerousEnv = arg.slice(0, arg.indexOf("="));
        i++;
        continue;
      }
      if (arg.startsWith("-")) {
        if (prog === "env") {
          if (arg.startsWith("--split-string=")) {
            embeddedCommands.push(arg.slice("--split-string=".length));
            i++;
            continue;
          }
          if (arg === "-S" || arg === "--split-string" || /^-[A-Za-z]+S$/.test(arg)) {
            if (i + 1 < words.length) {
              embeddedCommands.push(words[i + 1] as string);
              i += 2;
            } else {
              i++;
            }
            continue;
          }
          if (/^-[A-Za-z]*S.+/.test(arg)) {
            embeddedCommands.push(arg.slice(arg.indexOf("S") + 1));
            i++;
            continue;
          }
          if (arg.startsWith("--chdir=")) {
            chdir = arg.slice("--chdir=".length);
          } else if ((arg === "-C" || arg === "--chdir") && i + 1 < words.length) {
            chdir = words[i + 1];
          }
        } else if (prog === "sudo" && arg === "-D" && i + 1 < words.length) {
          chdir = words[i + 1];
        }
        i++;
        if (valueFlags?.has(arg) && i < words.length) i++;
        continue;
      }
      if (positionalRemaining > 0) {
        positionalRemaining--;
        i++;
        continue;
      }
      break;
    }
  }
  return {
    words: words.slice(i),
    ...(dangerousEnv !== undefined ? { dangerousEnv } : {}),
    ...(chdir !== undefined ? { chdir } : {}),
    embeddedCommands,
  };
};

const nextCwdOf = (
  rawWords: readonly string[],
  currentCwd: string | undefined,
  initialCwd: string | undefined,
): string | undefined => {
  const { words } = unwrapCommand(rawWords);
  if (words.length === 0) return currentCwd;
  const prog = programOf(words[0] as string);
  if (prog !== "cd" && prog !== "pushd") return currentCwd;
  let target: string | undefined;
  let afterDoubleDash = false;
  for (let i = 1; i < words.length; i++) {
    const arg = words[i] as string;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg !== "-" && arg.startsWith("-")) continue;
    target = arg;
    break;
  }
  if (target === undefined) return "~";
  if (target === "-") return initialCwd;
  return resolveDir(target, currentCwd);
};

const checkGitCommand = (args: readonly string[]): string | undefined => {
  let i = 0;
  while (i < args.length) {
    const arg = args[i] as string;
    if (arg === "--") {
      i++;
      break;
    }
    if (arg === "-c" || arg === "--config-env") {
      const pair = args[i + 1] ?? "";
      const key = pair.split("=")[0] ?? "";
      if (DANGEROUS_GIT_CONFIG_KEY.test(key)) {
        return `git ${arg} ${key} is blocked in Loop sessions`;
      }
      i += 2;
      continue;
    }
    if (arg.startsWith("--config-env=")) {
      const key = arg.slice("--config-env=".length).split("=")[0] ?? "";
      if (DANGEROUS_GIT_CONFIG_KEY.test(key)) {
        return `git --config-env=${key} is blocked in Loop sessions`;
      }
      i++;
      continue;
    }
    if (arg.startsWith("-c") && arg.length > 2) {
      const key = arg.slice(2).split("=")[0] ?? "";
      if (DANGEROUS_GIT_CONFIG_KEY.test(key)) {
        return `git -c ${key} is blocked in Loop sessions`;
      }
      i++;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === undefined) return undefined;

  if (sub === "push" || sub === "send-pack") {
    return "git push is blocked in Loop sessions";
  }

  if (sub === "remote") {
    const subArg = rest.find((a) => !a.startsWith("-"));
    if (subArg !== undefined && !GIT_REMOTE_READ_SUBCOMMANDS.has(subArg)) {
      return `git remote ${subArg} is blocked in Loop sessions`;
    }
    return undefined;
  }

  if (sub === "config") {
    let readOnlyFlag = false;
    const positional: string[] = [];
    for (let j = 0; j < rest.length; j++) {
      const arg = rest[j] as string;
      if (arg === "--") {
        positional.push(...rest.slice(j + 1));
        break;
      }
      if (GIT_CONFIG_WRITE_FLAGS.has(arg)) {
        return `git config ${arg} is blocked in Loop sessions`;
      }
      if (GIT_CONFIG_READ_FLAGS.has(arg)) {
        readOnlyFlag = true;
        continue;
      }
      if (GIT_CONFIG_VALUE_FLAGS.has(arg)) {
        j++;
        continue;
      }
      if (arg.startsWith("-")) continue;
      positional.push(arg);
    }
    const first = positional[0];
    if (first !== undefined && GIT_CONFIG_WRITE_SUBCOMMANDS.has(first)) {
      return `git config ${first} is blocked in Loop sessions`;
    }
    if (first === "list" || first === "get" || readOnlyFlag) return undefined;
    if (positional.length >= 2) {
      return "git config write is blocked in Loop sessions";
    }
  }

  return undefined;
};

const checkInlineCode = (code: string, denyRead: readonly string[]): string | undefined => {
  if (INLINE_SCRIPT_DENY.test(code)) {
    return "inline script modifying git config/hooks or pushing is blocked in Loop sessions";
  }
  for (const denied of denyRead) {
    if (denied !== "" && code.includes(denied)) {
      return "inline script accessing protected credential files is blocked in Loop sessions";
    }
  }
  return undefined;
};

const checkInlineScript = (
  program: string,
  args: readonly string[],
  denyRead: readonly string[],
): string | undefined => {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    let code: string | undefined;
    if (
      arg === "-e" ||
      arg === "--eval" ||
      arg === "-c" ||
      arg === "-p" ||
      arg === "--print" ||
      arg === "-E" ||
      (program === "php" && arg === "-r") ||
      (program === "perl" && /^-[A-Za-z]*[eE]$/.test(arg)) ||
      ((program === "node" || program === "bun") && /^-[A-Za-z]*[ep]$/.test(arg)) ||
      (program === "bun" && i === 0 && arg === "eval")
    ) {
      code = args[i + 1];
    } else if (arg.startsWith("--eval=")) {
      code = arg.slice("--eval=".length);
    } else if (arg.startsWith("--print=")) {
      code = arg.slice("--print=".length);
    } else if (/^-[epcE].+/.test(arg)) {
      code = arg.slice(2);
    }
    if (code === undefined) continue;
    const reason = checkInlineCode(code, denyRead);
    if (reason !== undefined) return reason;
  }
  return undefined;
};

const skippedArgIndices = (program: string, words: readonly string[]): Set<number> => {
  const skipped = new Set<number>();
  if (program === "git") {
    // Skip `git commit -m <msg>` / `--message <msg>` so commit messages mentioning `.git/config` are allowed.
    const commitIdx = words.indexOf("commit");
    if (commitIdx > 0) {
      for (let i = commitIdx + 1; i < words.length; i++) {
        const arg = words[i] as string;
        if (arg === "-m" || arg === "--message") skipped.add(i + 1);
        else if ((arg.startsWith("-m") && arg.length > 2) || arg.startsWith("--message=")) {
          skipped.add(i);
        }
      }
    }
  } else if (SEARCH_PROGRAMS.has(program)) {
    // Skip the search pattern argument of rg/grep, still inspecting file/dir path arguments.
    let sawPattern = false;
    for (let i = 1; i < words.length; i++) {
      const arg = words[i] as string;
      if (arg === "-e" || arg === "--regexp" || arg === "-f") {
        skipped.add(i + 1);
        sawPattern = true;
        i++;
        continue;
      }
      if (arg.startsWith("-")) continue;
      if (!sawPattern) {
        skipped.add(i);
        sawPattern = true;
      }
    }
  }
  return skipped;
};

const inspectShellScriptFile = (
  scriptFile: string,
  denyRead: readonly string[],
  cwd: string | undefined,
  depth: number,
  writtenFiles: ReadonlyMap<string, string>,
): string | undefined => {
  if (scriptFile === "-" || scriptFile === "/dev/stdin") return undefined;
  for (const key of pathCandidates(scriptFile, cwd)) {
    const body = writtenFiles.get(key);
    if (body !== undefined) {
      return checkBashCommand(body, denyRead, cwd, depth + 1, writtenFiles);
    }
  }
  const diskPath = scriptFile.startsWith("/")
    ? scriptFile
    : cwd?.startsWith("/")
      ? posix.resolve(toPosix(cwd), toPosix(scriptFile))
      : undefined;
  if (diskPath === undefined) return undefined;
  const content = readScriptFile(diskPath);
  if (content === undefined) return undefined;
  return checkBashCommand(content, denyRead, cwd, depth + 1, writtenFiles);
};

const checkSegmentWords = (
  rawWords: readonly string[],
  heredocs: readonly Heredoc[],
  denyRead: readonly string[],
  cwd: string | undefined,
  depth: number,
  writtenFiles: ReadonlyMap<string, string>,
  pipedFromPrev = false,
): string | undefined => {
  if (depth > 5) return "command nesting depth limit exceeded in Loop session";
  const { words, dangerousEnv, chdir, embeddedCommands } = unwrapCommand(rawWords);
  if (dangerousEnv !== undefined) {
    return `${dangerousEnv} override is blocked in Loop sessions`;
  }
  const segCwd = chdir !== undefined ? resolveDir(chdir, cwd) : cwd;
  for (const embedded of embeddedCommands) {
    const embeddedReason = checkBashCommand(embedded, denyRead, segCwd, depth + 1, writtenFiles);
    if (embeddedReason !== undefined) return embeddedReason;
    if (words.length > 0) {
      const combinedReason = checkBashCommand(
        `${embedded} ${words.join(" ")}`,
        denyRead,
        segCwd,
        depth + 1,
        writtenFiles,
      );
      if (combinedReason !== undefined) return combinedReason;
    }
  }
  if (words.length === 0) return undefined;
  const program = programOf(words[0] as string);
  const args = words.slice(1);

  if (EXPORT_BUILTINS.has(program)) {
    for (const arg of args) {
      if (arg.startsWith("-")) continue;
      const match = DANGEROUS_GIT_ENV_PREFIX.exec(arg);
      if (match?.[1] !== undefined) {
        return `${match[1]} override is blocked in Loop sessions`;
      }
    }
  } else if (SHELLS.has(program)) {
    let sawC = false;
    let scriptFile: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] as string;
      if (arg === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
        sawC = true;
        const script = args[i + 1];
        if (script !== undefined) {
          const reason = checkBashCommand(script, denyRead, segCwd, depth + 1, writtenFiles);
          if (reason !== undefined) return reason;
        }
        break;
      }
      if (arg === "--") {
        scriptFile = args[i + 1];
        break;
      }
      if (SHELL_VALUE_FLAGS.has(arg)) {
        i++;
        continue;
      }
      if (arg.startsWith("-") || arg.startsWith("+")) continue;
      scriptFile = arg;
      break;
    }
    if (!sawC && scriptFile !== undefined) {
      const reason = inspectShellScriptFile(scriptFile, denyRead, segCwd, depth, writtenFiles);
      if (reason !== undefined) return reason;
    }
    if (
      !sawC &&
      pipedFromPrev &&
      (scriptFile === undefined || scriptFile === "-" || scriptFile === "/dev/stdin")
    ) {
      return `piping into ${program} is blocked in Loop sessions`;
    }
    for (const hd of heredocs) {
      const reason = checkBashCommand(hd.body, denyRead, segCwd, depth + 1, writtenFiles);
      if (reason !== undefined) return reason;
    }
  } else if (program === "source" || program === ".") {
    const scriptFile = args[0] === "--" ? args[1] : args[0];
    if (scriptFile !== undefined) {
      const reason = inspectShellScriptFile(scriptFile, denyRead, segCwd, depth, writtenFiles);
      if (reason !== undefined) return reason;
    }
  } else if (program === "eval" && args.length > 0) {
    const reason = checkBashCommand(args.join(" "), denyRead, segCwd, depth + 1, writtenFiles);
    if (reason !== undefined) return reason;
  } else if (program === "git") {
    const reason = checkGitCommand(args);
    if (reason !== undefined) return reason;
  } else if (INTERPRETERS.has(program)) {
    const reason = checkInlineScript(program, args, denyRead);
    if (reason !== undefined) return reason;
    for (const hd of heredocs) {
      const hdReason = checkInlineCode(hd.body, denyRead);
      if (hdReason !== undefined) return hdReason;
    }
  } else if (program === "find") {
    for (let i = 0; i < args.length; i++) {
      if (!FIND_EXEC_FLAGS.has(args[i] as string)) continue;
      const execWords: string[] = [];
      let j = i + 1;
      while (j < args.length && args[j] !== ";" && args[j] !== "+") {
        execWords.push(args[j] as string);
        j++;
      }
      if (execWords.length > 0) {
        const reason = checkSegmentWords(execWords, [], denyRead, segCwd, depth + 1, writtenFiles);
        if (reason !== undefined) return reason;
      }
      i = j;
    }
  }

  const skipped = skippedArgIndices(program, words);
  // Defense in depth: catch any later `git` invocation nested inside an unrecognized wrapper command.
  if (program !== "git" && !SEARCH_PROGRAMS.has(program)) {
    for (let i = 1; i < words.length; i++) {
      if (skipped.has(i)) continue;
      if (programOf(words[i] as string) === "git") {
        const reason = checkGitCommand(words.slice(i + 1));
        if (reason !== undefined) return reason;
      }
    }
  }

  for (let i = 1; i < words.length; i++) {
    if (skipped.has(i)) continue;
    const token = words[i] as string;
    const parts = token.includes("=") ? [token, token.slice(token.indexOf("=") + 1)] : [token];
    for (const part of parts) {
      if (part === "") continue;
      if (isGitInternalPath(part, segCwd)) {
        return "access to .git/config or .git/hooks is blocked in Loop sessions";
      }
      if (isSensitivePath(part, denyRead, segCwd)) {
        return "access to sensitive credential files is blocked in Loop sessions";
      }
    }
  }

  return undefined;
};

const checkBashCommand = (
  command: string,
  denyRead: readonly string[],
  cwd: string | undefined,
  depth = 0,
  inheritedWrittenFiles?: ReadonlyMap<string, string>,
): string | undefined => {
  if (depth > 5) return "command nesting depth limit exceeded in Loop session";
  const { segments, substitutions } = parseShell(command);
  const writtenFiles = new Map(inheritedWrittenFiles);

  for (const sub of substitutions) {
    const reason = checkBashCommand(sub, denyRead, cwd, depth + 1, writtenFiles);
    if (reason !== undefined) return reason;
  }

  let effectiveCwd = cwd;
  for (const segment of segments) {
    for (const target of segment.redirections) {
      if (isGitInternalPath(target, effectiveCwd)) {
        return "redirecting to or from .git/config or .git/hooks is blocked in Loop sessions";
      }
      if (isSensitivePath(target, denyRead, effectiveCwd)) {
        return "accessing sensitive credential files is blocked in Loop sessions";
      }
    }
    const reason = checkSegmentWords(
      segment.words,
      segment.heredocs,
      denyRead,
      effectiveCwd,
      depth,
      writtenFiles,
      segment.pipedFromPrev,
    );
    if (reason !== undefined) return reason;

    if (segment.redirections.length > 0 && segment.heredocs.length > 0) {
      const body = segment.heredocs.map((hd) => hd.body).join("\n");
      for (const target of segment.redirections) {
        for (const key of pathCandidates(target, effectiveCwd)) {
          writtenFiles.set(key, body);
        }
      }
    }
    effectiveCwd = nextCwdOf(segment.words, effectiveCwd, cwd);
  }

  return undefined;
};

const extractPaths = (toolInput: unknown): string[] => {
  if (typeof toolInput !== "object" || toolInput === null) return [];
  const found: string[] = [];
  for (const [key, value] of Object.entries(toolInput as Record<string, unknown>)) {
    if (!PATH_KEY.test(key)) continue;
    if (typeof value === "string" && value !== "") found.push(value);
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item !== "") found.push(item);
      }
    }
  }
  return found;
};

const extractCommand = (toolInput: unknown): string | undefined => {
  if (typeof toolInput !== "object" || toolInput === null) return undefined;
  const record = toolInput as Record<string, unknown>;
  for (const key of ["command", "CommandLine", "cmd"]) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
};

/**
 * Evaluates a `PreToolUse` event for a Loop session. Returns a denial reason when the call violates Loop security
 * boundaries, or `undefined` to defer to the session's normal permission mode and `canUseTool`.
 */
const checkLoopToolUse = (
  role: string,
  toolName: string,
  toolInput: unknown,
  denyRead: readonly string[],
  cwd?: string,
): string | undefined => {
  const isReadOnlyRole = role !== "dev";
  if (isReadOnlyRole && WRITE_TOOLS.has(toolName)) {
    return `${toolName} is blocked for read-only Loop role "${role}"`;
  }

  if (toolName === "Bash") {
    const command = extractCommand(toolInput);
    if (command !== undefined) return checkBashCommand(command, denyRead, cwd);
    return undefined;
  }

  const paths = extractPaths(toolInput);
  for (const path of paths) {
    if (WRITE_TOOLS.has(toolName) && touchesGitDir(path, cwd)) {
      return `modifying .git metadata via ${toolName} is blocked in Loop sessions`;
    }
    if (isGitInternalPath(path, cwd)) {
      return "access to .git/config or .git/hooks is blocked in Loop sessions";
    }
    if (isSensitivePath(path, denyRead, cwd)) {
      return "access to sensitive credential files is blocked in Loop sessions";
    }
  }

  return undefined;
};

/** In-memory SDK `PreToolUse` hooks for Loop sessions. Registered whenever `AdapterConfig.loopRole` is set. */
export const loopGuardHooks = (
  role: string,
  denyRead: readonly string[] = [],
): NonNullable<Options["hooks"]> => {
  const guard: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    try {
      const reason = checkLoopToolUse(role, input.tool_name, input.tool_input, denyRead, input.cwd);
      return reason !== undefined ? deny(reason) : {};
    } catch {
      return deny("Loop PreToolUse guard failed closed");
    }
  };
  return {
    PreToolUse: [{ hooks: [guard] }],
  };
};
