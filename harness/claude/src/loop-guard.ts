// In-memory SDK PreToolUse guard for automated Loop sessions (`origin.kind === "loop"`, CYC-594).
//
// In Claude Code's `auto` permission mode, the SDK's classifier handles tool requests without calling `canUseTool`, so
// outer client policies cannot intercept worktree `git push` or `.git/config` tampering. Registering this guard as an
// in-memory `PreToolUse` hook enforces hard boundaries inside the adapter process (out of reach of workspace edits):
// - Every Loop role: denies `git push`, `git remote` mutations, `git config` writes, dangerous `git -c` overrides,
//   `.git/config` / `.git/hooks/*` access, and sensitive credential file access across Bash and file tools.
// - Non-`dev` (read-only) Loop roles: additionally hard-denies Write / Edit / MultiEdit / NotebookEdit.
//
// When a tool call is not blocked, the hook returns `{}` (never `permissionDecision: "allow"`) so the session's normal
// permission mode and `canUseTool` policy still run.

import { posix } from "node:path";
import type { HookCallback, HookJSONOutput, Options } from "@anthropic-ai/claude-agent-sdk";

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const PATH_KEY = /^(file_path|notebook_path|path|paths|file|files|dir|directory|target|cwd)$/i;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const INTERPRETERS = new Set(["node", "bun", "python", "python3", "perl", "ruby", "php"]);
const WRAPPERS = new Set(["env", "command", "builtin", "exec", "sudo", "nohup", "time"]);
const SEARCH_PROGRAMS = new Set(["rg", "grep", "egrep", "fgrep"]);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

const DANGEROUS_GIT_CONFIG_KEY =
  /^(core\.(hooksPath|sshCommand|fsmonitor|pager|editor|gitProxy|askPass)|credential\.|url\.|remote\..*\.url)/i;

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
  /^(\.env(\..+)?|.*\.pem|.*\.key|id_(rsa|ed25519|ecdsa|dsa)(\..*)?|\.netrc|\.npmrc|\.git-credentials|secrets\.env|providers\.json|gateway\.json|team-provider\.json|loop\.json|auto-loop\.json|.*\.secret.*)$/i;
const SENSITIVE_CREDENTIALS = /^credentials(\.(?!([tj]sx?|md|txt\.example)$)[^/]+)?$/i;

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

const pathCandidates = (raw: string, cwd?: string): string[] => {
  const p = toPosix(raw.trim());
  if (p === "") return [];
  const out = [posix.normalize(p)];
  if (!p.startsWith("/") && !p.startsWith("~") && cwd !== undefined && cwd !== "") {
    out.push(posix.resolve(toPosix(cwd), p));
  }
  return out;
};

const isGitInternalPath = (raw: string, cwd?: string): boolean => {
  for (const candidate of pathCandidates(raw, cwd)) {
    const parts = candidate.split("/").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] !== ".git") continue;
      const tail = parts.slice(i + 1);
      if (tail.some((part) => part === "hooks" || /^config(\..*)?$/i.test(part))) return true;
    }
  }
  return false;
};

const touchesGitDir = (raw: string, cwd?: string): boolean => {
  for (const candidate of pathCandidates(raw, cwd)) {
    const parts = candidate.split("/").filter(Boolean);
    if (parts.includes(".git")) return true;
  }
  return false;
};

const isSensitivePath = (raw: string, denyRead: readonly string[], cwd?: string): boolean => {
  const normalizedDenied = denyRead.map((p) => posix.normalize(toPosix(p)));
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
    if (SENSITIVE_BASENAME.test(base) || SENSITIVE_CREDENTIALS.test(base)) return true;
  }
  return false;
};

type Segment = { words: string[]; redirections: string[] };

/**
 * Splits a shell command into segments while preserving redirection targets and extracting `$(...)` / `` `...` ``
 * command substitutions for recursive inspection.
 */
const parseShell = (command: string): { segments: Segment[]; substitutions: string[] } => {
  const segments: Segment[] = [];
  const substitutions: string[] = [];
  let words: string[] = [];
  let redirections: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  let nextIsRedirect = false;

  const endWord = () => {
    if (!inWord) return;
    if (nextIsRedirect) {
      redirections.push(word);
      nextIsRedirect = false;
    } else {
      words.push(word);
    }
    word = "";
    inWord = false;
  };

  const endSegment = () => {
    endWord();
    nextIsRedirect = false;
    if (words.length > 0 || redirections.length > 0) segments.push({ words, redirections });
    words = [];
    redirections = [];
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
      let depth = 1;
      let j = i + 2;
      let innerQuote: "'" | '"' | undefined;
      while (j < command.length && depth > 0) {
        const ch = command[j] as string;
        if (innerQuote === "'") {
          if (ch === "'") innerQuote = undefined;
        } else if (innerQuote === '"') {
          if (ch === "\\") j++;
          else if (ch === '"') innerQuote = undefined;
        } else if (ch === "'" || ch === '"') innerQuote = ch;
        else if (ch === "\\") j++;
        else if (ch === "(") depth++;
        else if (ch === ")") depth--;
        j++;
      }
      substitutions.push(command.slice(i + 2, depth === 0 ? j - 1 : j));
      word += command.slice(i, j);
      inWord = true;
      i = j - 1;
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
    } else if (c === "\n" || c === ";" || c === "(" || c === ")") {
      endSegment();
    } else if (c === "|" || c === "&") {
      if (c === "&" && command[i + 1] === ">") {
        endWord();
        i++;
        if (command[i + 1] === ">") i++;
        nextIsRedirect = true;
      } else {
        if (command[i + 1] === c) i++;
        endSegment();
      }
    } else if (c === ">" || c === "<") {
      // Handle leading fd digits like `2>` or `1>>`
      if (inWord && /^\d+$/.test(word)) {
        word = "";
        inWord = false;
      } else {
        endWord();
      }
      const next = command[i + 1];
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

const unwrapCommand = (words: readonly string[]): { words: string[]; dangerousEnv?: string } => {
  let i = 0;
  let dangerousEnv: string | undefined;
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
    // Skip flags of wrapper commands (e.g. `env -i`, `command -p`, `sudo -E`).
    while (i < words.length) {
      const arg = words[i] as string;
      if (arg === "--") {
        i++;
        break;
      }
      if (prog === "env" && ENV_ASSIGN.test(arg)) {
        if (DANGEROUS_GIT_ENV.test(arg)) dangerousEnv = arg.slice(0, arg.indexOf("="));
        i++;
        continue;
      }
      if (arg.startsWith("-")) {
        i++;
        continue;
      }
      break;
    }
  }
  return { words: words.slice(i), ...(dangerousEnv !== undefined ? { dangerousEnv } : {}) };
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
    if (INLINE_SCRIPT_DENY.test(code)) {
      return "inline script modifying git config/hooks or pushing is blocked in Loop sessions";
    }
    for (const denied of denyRead) {
      if (denied !== "" && code.includes(denied)) {
        return "inline script accessing protected credential files is blocked in Loop sessions";
      }
    }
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
        if (words[i] === "-m" || words[i] === "--message") skipped.add(i + 1);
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

const checkBashCommand = (
  command: string,
  denyRead: readonly string[],
  cwd: string | undefined,
  depth = 0,
): string | undefined => {
  if (depth > 5) return "command nesting depth limit exceeded in Loop session";
  const { segments, substitutions } = parseShell(command);

  for (const sub of substitutions) {
    const reason = checkBashCommand(sub, denyRead, cwd, depth + 1);
    if (reason !== undefined) return reason;
  }

  for (const segment of segments) {
    for (const target of segment.redirections) {
      if (isGitInternalPath(target, cwd)) {
        return "redirecting to or from .git/config or .git/hooks is blocked in Loop sessions";
      }
      if (isSensitivePath(target, denyRead, cwd)) {
        return "accessing sensitive credential files is blocked in Loop sessions";
      }
    }

    const { words, dangerousEnv } = unwrapCommand(segment.words);
    if (dangerousEnv !== undefined) {
      return `${dangerousEnv} override is blocked in Loop sessions`;
    }
    if (words.length === 0) continue;
    const program = programOf(words[0] as string);
    const args = words.slice(1);

    if (SHELLS.has(program)) {
      for (let i = 0; i < args.length; i++) {
        const arg = args[i] as string;
        if (arg === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
          const script = args[i + 1];
          if (script !== undefined) {
            const reason = checkBashCommand(script, denyRead, cwd, depth + 1);
            if (reason !== undefined) return reason;
          }
          break;
        }
      }
    } else if (program === "eval" && args.length > 0) {
      const reason = checkBashCommand(args.join(" "), denyRead, cwd, depth + 1);
      if (reason !== undefined) return reason;
    } else if (program === "git") {
      const reason = checkGitCommand(args);
      if (reason !== undefined) return reason;
    } else if (INTERPRETERS.has(program)) {
      const reason = checkInlineScript(program, args, denyRead);
      if (reason !== undefined) return reason;
    }

    const skipped = skippedArgIndices(program, words);
    for (let i = 1; i < words.length; i++) {
      if (skipped.has(i)) continue;
      const token = words[i] as string;
      const parts = token.includes("=") ? [token, token.slice(token.indexOf("=") + 1)] : [token];
      for (const part of parts) {
        if (part === "") continue;
        if (isGitInternalPath(part, cwd)) {
          return "access to .git/config or .git/hooks is blocked in Loop sessions";
        }
        if (isSensitivePath(part, denyRead, cwd)) {
          return "access to sensitive credential files is blocked in Loop sessions";
        }
      }
    }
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
