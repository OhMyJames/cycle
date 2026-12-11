import { posix } from "node:path";
import type { PermissionAnswer } from "@cycle/client";
import type { SessionRole } from "./types.ts";
import { restAllowed, type Verification } from "./verify-rules.ts";

export type Role = SessionRole | "design";
export type Decision = { decision: "allow" | "deny" | "ask"; reason: string };
type ToolCall = { name?: unknown; kind?: unknown; rawInput?: unknown; locations?: unknown };
const toolCallOf = (request: Record<string, unknown>): ToolCall | undefined => {
  const call =
    (request.subject as { toolCall?: unknown } | undefined)?.toolCall ?? request.toolCall;
  return typeof call === "object" && call !== null ? (call as ToolCall) : undefined;
};
const PATH_KEY = /(?:path|file|dir|target|cwd|source|destination)/i;
const BOUNDED_PATH_KEY =
  /(?:^|[_-])(?:from|to|src|dest|root)(?:$|[_-]|[A-Z])|(?:From|To|Src|Dest|Root)(?:$|[_-]|[A-Z])/;
const isPathKey = (key: string): boolean => PATH_KEY.test(key) || BOUNDED_PATH_KEY.test(key);
const normalizeRoot = (p: string): string => posix.normalize(p).replace(/(.)\/+$/, "$1");
const resolveIn = (worktree: string, p: string): string =>
  p.startsWith("/") ? posix.normalize(p) : posix.join(worktree, p);
const inside = (root: string, path: string): boolean =>
  path === root || path.startsWith(`${root}/`);
const touchesGit = (worktree: string, path: string): boolean =>
  posix.relative(worktree, path).split("/").includes(".git");
const pathsOf = (call: ToolCall, worktree: string): string[] => {
  const found: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string" && v !== "") found.push(v);
  };
  if (Array.isArray(call.locations))
    for (const loc of call.locations) add((loc as { path?: unknown })?.path);
  if (typeof call.rawInput === "object" && call.rawInput !== null)
    for (const [k, v] of Object.entries(call.rawInput)) {
      if (!isPathKey(k)) continue;
      if (Array.isArray(v)) v.forEach(add);
      else add(v);
    }
  return found.map((p) => resolveIn(worktree, p));
};
const CODEX_PLUGIN_FILE =
  /\/plugins\/cache\/cycle-session\/([a-z][a-z0-9-]*)\/[^/]+\/skills\/[^/]+(\/|$)/;
const AGY_PLUGIN_FILE = /\/cycle-session-skills\/[^/]+\/\.agents\/skills\/[^/]+(\/|$)/;
const SECRET_NAME =
  /^(\.env.*|.*\.pem|.*\.key|id_.*|\.netrc|\.npmrc|auto-loop\.json|loop\.json|credentials.*|.*\.secret.*)$/i;
const secretIn = (path: string): boolean => {
  const parts = path.split("/");
  return parts.some(
    (part, i) =>
      SECRET_NAME.test(part) ||
      (/^config(\..*)?$/i.test(part) && parts.slice(0, i).includes(".git")),
  );
};
const pluginFile = (path: string, plugins: readonly string[] | undefined): boolean => {
  if (!plugins?.length || !path.startsWith("/") || path.split("/").includes("..") || secretIn(path))
    return false;
  const codex = CODEX_PLUGIN_FILE.exec(path);
  return codex ? plugins.includes(codex[1] as string) : AGY_PLUGIN_FILE.test(path);
};
export const splitCommand = (command: string): string[][] | undefined => {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else word += c;
      continue;
    }
    if (c === "\n" || c === "\r" || c === "`") return undefined;
    if ((c === "$" || c === "<" || c === ">") && (quote === undefined || c === "$"))
      return undefined;
    if (quote === '"') {
      if (c === '"') quote = undefined;
      else if (c === "\\") {
        const next = command[++i];
        if (!next || next === "\n" || next === "\r") return undefined;
        word += next;
      } else word += c;
      continue;
    }
    if (c === "(" || c === ")") return undefined;
    if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === "\\") {
      const next = command[++i];
      if (!next || next === "\n" || next === "\r") return undefined;
      word += next;
      inWord = true;
    } else if (c === " " || c === "\t") endWord();
    else if (c === ";") endSegment();
    else if (c === "|") {
      if (command[i + 1] === "|") i++;
      endSegment();
    } else if (c === "&") {
      if (command[i + 1] !== "&") return undefined;
      i++;
      endSegment();
    } else {
      word += c;
      inWord = true;
    }
  }
  if (quote !== undefined) return undefined;
  endSegment();
  return segments;
};
const READ_ONLY = "ls cat head tail wc rg grep pwd echo".split(" ");
const GIT_READ = "status diff log show rev-parse ls-files".split(" ");
const RESEARCH_READ = "du find stat file".split(" ");
const RESEARCH_ROLES = new Set<string>(
  "research design research_qa triage shape shape_qa graph_planner operator".split(" "),
);
const isResearch = (role: Role): boolean => RESEARCH_ROLES.has(role);
const safeWorktreePath = (arg: string, worktree?: string): boolean => {
  if (
    !arg ||
    arg.startsWith("-") ||
    arg.startsWith("~") ||
    /[{}]/.test(arg) ||
    arg.split("/").includes("..")
  )
    return false;
  if (worktree === undefined) return !arg.startsWith("/") && !arg.split("/").includes(".git");
  const resolved = resolveIn(worktree, arg);
  return inside(worktree, resolved) && !touchesGit(worktree, resolved);
};
export type CommandShape = {
  argv: readonly string[];
  rest: "none" | ((args: string[], worktree?: string) => boolean);
};
const BUN_SIMPLE = new Set(["check", "format", "lint", "typecheck", "test:browser"]);
const DEV_ALLOW: readonly CommandShape[] = [
  {
    argv: ["bun", "run"],
    rest: (a) =>
      (a.length === 1 && BUN_SIMPLE.has(a[0] as string)) ||
      (a[0] === "test:integration" &&
        (a.length === 1 || (a.length === 2 && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(a[1] as string)))),
  },
  {
    argv: ["bun", "test"],
    rest: (args, wt) => {
      for (let i = 0; i < args.length; i++) {
        const a = args[i] as string;
        if (a === "-t") {
          if (!args[++i]) return false;
        } else if (!a.startsWith("./") || !safeWorktreePath(a, wt)) return false;
      }
      return true;
    },
  },
  {
    argv: ["bun", "install"],
    rest: (a) => a.length === 0 || (a.length === 1 && a[0] === "--frozen-lockfile"),
  },
  {
    argv: ["git", "add"],
    rest: (args, wt) => {
      let dash = false;
      let saw = false;
      for (const a of args)
        if (!dash && a === "--") dash = true;
        else if (!dash && (a === "-A" || a === "--all" || a === "-u" || a === "--update"))
          saw = true;
        else if (!safeWorktreePath(a, wt)) return false;
        else saw = true;
      return saw;
    },
  },
  {
    argv: ["git", "commit"],
    rest: (args, wt) => {
      let saw = false;
      for (let i = 0; i < args.length; i += 2) {
        const [flag, val] = [args[i], args[i + 1]];
        if (
          (flag === "-m" && val !== undefined) ||
          (flag === "-F" && val !== undefined && safeWorktreePath(val, wt))
        )
          saw = true;
        else return false;
      }
      return saw;
    },
  },
  { argv: ["git", "branch", "--show-current"], rest: "none" },
];
export const devShapes = (v: Verification | null | undefined): CommandShape[] =>
  v
    ? [
        ...[...v.gate, ...(v.install ? [v.install] : [])].map(
          (argv): CommandShape => ({ argv, rest: "none" }),
        ),
        ...v.allow.map(
          (s): CommandShape => ({
            argv: s.argv,
            rest: (args, wt) =>
              restAllowed(args, s.rest) &&
              args.every((a) => safeWorktreePath(a.split("::")[0] as string, wt)),
          }),
        ),
      ]
    : [];
const simpleAllowed = (
  words: string[],
  role: Role,
  worktree?: string,
  devAllow: readonly CommandShape[] = [],
): boolean => {
  const [program, sub] = words;
  if (!program) return false;
  if (
    READ_ONLY.includes(program) ||
    (isResearch(role) && RESEARCH_READ.includes(program)) ||
    (program === "git" && sub !== undefined && GIT_READ.includes(sub))
  )
    return true;
  return (
    role === "dev" &&
    [...DEV_ALLOW, ...devAllow].some(
      (s) =>
        words.length >= s.argv.length &&
        s.argv.every((w, i) => words[i] === w) &&
        (s.rest === "none"
          ? words.length === s.argv.length
          : s.rest(words.slice(s.argv.length), worktree)),
    )
  );
};
const DANGEROUS_FLAG =
  /^--?(pre|pre-glob|hostname-bin|output|ext-diff|textconv|exec|open-files-in-pager|O)(=|$)/;
const FIND_WRITES = new Set(
  "-exec -execdir -ok -okdir -delete -fprint -fprint0 -fprintf -fls".split(" "),
);
const FILE_WRITES = /^(-C|--compile|-[A-Za-z]*C[A-Za-z]*)$/;
const globs = (command: string): boolean => {
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (quote) {
      if (c === quote) quote = undefined;
      else if (quote === '"' && c === "\\") i++;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "\\") i++;
    else if (c === "*" || c === "?" || c === "[") return true;
  }
  return false;
};
const commandOf = (call: ToolCall): string | undefined => {
  if (typeof call.rawInput !== "object" || call.rawInput === null) return undefined;
  const r = call.rawInput as Record<string, unknown>;
  for (const k of ["command", "CommandLine", "cmd"]) {
    const v = r[k];
    if (typeof v === "string") return v;
    if (Array.isArray(v) && v.every((p) => typeof p === "string")) return (v as string[]).join(" ");
  }
  return undefined;
};
type PolicyScope = {
  worktree: string;
  roots: string[];
  plugins: readonly string[] | undefined;
  forbidSecrets: boolean;
};
const pathAllowed = (scope: PolicyScope, path: string): boolean =>
  (scope.roots.some((r) => inside(r, path)) && (!scope.forbidSecrets || !secretIn(path))) ||
  pluginFile(path, scope.plugins);
const wordEscapes = (scope: PolicyScope, word: string, splitColon: boolean): boolean => {
  if (/[{}]/.test(word) || DANGEROUS_FLAG.test(word)) return true;
  const parts = (splitColon ? word.split(/[=:]/) : word.split("=")).filter(Boolean);
  return parts.some((part) => {
    if (part.startsWith("~")) return true;
    if (!splitColon && !part.startsWith("/") && !part.split("/").includes(".."))
      return (
        scope.forbidSecrets &&
        word
          .split(/[=:]/)
          .filter(Boolean)
          .some((p) => !pluginFile(p, scope.plugins) && secretIn(resolveIn(scope.worktree, p)))
      );
    return !pathAllowed(scope, resolveIn(scope.worktree, part));
  });
};
const pluginSkill = (call: ToolCall, plugins: readonly string[] | undefined): boolean => {
  if (
    call.name !== "Skill" ||
    call.kind !== "other" ||
    !plugins ||
    typeof call.rawInput !== "object" ||
    call.rawInput === null ||
    Object.keys(call.rawInput).some((k) => k !== "skill" && k !== "args")
  )
    return false;
  const rawSkill = (call.rawInput as { skill?: unknown }).skill;
  const m =
    typeof rawSkill === "string" ? /^([a-z][a-z0-9-]*):[a-z0-9][a-z0-9-]*$/.exec(rawSkill) : null;
  return m !== null && plugins.includes(m[1] as string);
};
type DecideContext = {
  role: Role;
  worktree: string;
  readRoots?: string[];
  plugins?: readonly string[];
  devAllow?: readonly CommandShape[];
};
export const decide = (request: Record<string, unknown>, context: DecideContext): Decision => {
  const { role, plugins } = context;
  const worktree = normalizeRoot(context.worktree);
  const call = toolCallOf(request);
  if (call && pluginSkill(call, plugins))
    return { decision: "allow", reason: "a skill of the role's session plugins" };
  const research = isResearch(role);
  const readOnly = research || role === "qa" || role === "result_doc" || role === "review";
  const reject = (reason: string): Decision => ({ decision: readOnly ? "deny" : "ask", reason });
  if (!call) return reject("no tool call in the request");
  const kind = typeof call.kind === "string" ? call.kind : "other";
  const roots = research ? [worktree, ...(context.readRoots ?? []).map(normalizeRoot)] : [worktree];
  const scope: PolicyScope = { worktree, roots, plugins, forbidSecrets: readOnly };
  switch (kind) {
    case "think":
      return { decision: "allow", reason: "thinking" };
    case "read":
    case "search": {
      const paths = pathsOf(call, worktree);
      return paths.length > 0 && paths.every((p) => pathAllowed(scope, p))
        ? { decision: "allow", reason: `${kind} in the ${research ? "read roots" : "worktree"}` }
        : reject(
            research
              ? `${kind} outside the read roots or of a secret`
              : `${kind} outside the worktree`,
          );
    }
    case "edit":
    case "delete":
    case "move": {
      if (readOnly)
        return {
          decision: "deny",
          reason: `${research ? "Research" : role === "review" ? "Review" : role === "result_doc" ? "Result doc" : "QA"} is read-only`,
        };
      const paths = pathsOf(call, worktree);
      return paths.length === 0
        ? { decision: "ask", reason: "an edit that names no file" }
        : paths.every((p) => inside(worktree, p) && !touchesGit(worktree, p))
          ? { decision: "allow", reason: "edit in the worktree" }
          : { decision: "ask", reason: "an edit outside the worktree or in .git" };
    }
    case "execute": {
      const command = commandOf(call);
      if (command === undefined) return reject("a command that could not be read");
      const segments = splitCommand(command);
      if (!segments?.length || globs(command))
        return reject("a command with shell syntax the policy does not read");
      for (const words of segments) {
        if (!simpleAllowed(words, research ? "research" : role, worktree, context.devAllow))
          return reject("a command outside the allowlist");
        if (research) {
          const [prog] = words;
          if (prog === "find" && words.some((w) => FIND_WRITES.has(w)))
            return reject("a find that runs a program, deletes or writes");
          if (prog === "file" && words.some((w) => FILE_WRITES.test(w)))
            return reject("a file that writes");
          if (
            prog === "grep" &&
            words.some(
              (w, i) =>
                /^-[^-]*[rR]/.test(w) ||
                /^--(recursive|dereference-recursive|directories=recurse)$/.test(w) ||
                ((w === "-d" || w === "--directories") && words[i + 1] === "recurse"),
            )
          )
            return reject("a recursive grep, which reads ignored files");
          if (
            prog === "rg" &&
            words.some(
              (w) => /^-[^-]*[u.L]/.test(w) || /^--(no-ignore|hidden|follow|unrestricted)/.test(w),
            )
          )
            return reject("an rg that reads ignored or hidden files");
        }
        if (words.slice(1).some((w) => wordEscapes(scope, w, research)))
          return reject(
            research
              ? "a command that reaches outside the read roots or names a secret"
              : "a command that reaches outside the worktree",
          );
      }
      return { decision: "allow", reason: "an allowlisted command" };
    }
    default:
      return reject(`a ${kind} request`);
  }
};
const KINDS = new Set(
  "read edit delete move search execute think fetch switch_mode other".split(" "),
);
const SUBCOMMAND_PROGRAMS = new Set(
  "git bun bunx npm npx pnpm yarn gh cargo docker kubectl go uv pip brew systemctl".split(" "),
);
export const kindOf = (request: Record<string, unknown>): string => {
  const k = toolCallOf(request)?.kind;
  return typeof k === "string" && KINDS.has(k) ? k : "other";
};
export const commandPrefix = (request: Record<string, unknown>, role: Role): string | undefined => {
  const call = toolCallOf(request);
  if (call?.kind !== "execute") return undefined;
  const cmd = commandOf(call);
  const segments = cmd !== undefined ? splitCommand(cmd) : undefined;
  if (!segments?.length) return undefined;
  const words = [...(segments.find((w) => !simpleAllowed(w, role)) ?? segments[0] ?? [])];
  while (words[0] !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  const [prog, sub] = words;
  if (!prog || !/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,39}$/.test(prog)) return undefined;
  return sub && SUBCOMMAND_PROGRAMS.has(prog) && /^[A-Za-z][A-Za-z0-9_.:-]{0,39}$/.test(sub)
    ? `${prog} ${sub}`
    : prog;
};
type Option = { optionId?: unknown; kind?: unknown };
export const answeredAs = (request: Record<string, unknown>, outcome: unknown) => {
  let s = outcome as { outcome?: unknown; optionId?: unknown } | undefined;
  if (typeof s?.outcome === "object" && s.outcome !== null) s = s.outcome as typeof s;
  if (s?.outcome !== "selected") return undefined;
  const opts = Array.isArray(request.options) ? (request.options as Option[]) : [];
  const kind = opts.find((o) => o.optionId === s.optionId)?.kind;
  if (typeof kind !== "string") return undefined;
  return kind.startsWith("allow") ? "allow" : kind.startsWith("reject") ? "deny" : undefined;
};
export const answerFor = (
  request: Record<string, unknown>,
  verdict: Decision,
): PermissionAnswer | undefined => {
  if (verdict.decision === "ask") return undefined;
  const opts = Array.isArray(request.options) ? (request.options as Option[]) : [];
  const want = verdict.decision === "allow" ? "allow_once" : "reject_once";
  const opt = opts.find((c) => c.kind === want);
  if (opt && typeof opt.optionId === "string")
    return { outcome: "selected", optionId: opt.optionId };
  return verdict.decision === "deny" ? { outcome: "cancelled" } : undefined;
};
