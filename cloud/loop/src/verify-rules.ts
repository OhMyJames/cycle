// A Project's own verification commands (DECISIONS D5, D5.1, D14): for a repository that is not built with bun, the
// loop.json entry names its install command, its gate (what replaces `bun run check`) and the shapes an acceptance
// command may take. A Project without `verification` keeps the bun rules in `criteria.ts` unchanged (A5).
//
// The allowlist is the only way a command reaches a run with no one watching: every command is argv (never a shell
// line), every word is plain, and a path stays inside the repository.

import { WORKTREE_ENV_KEY } from "@cycle/protocol";
import { z } from "zod";
import type { ExecResult } from "./types.ts";

/** A word a command may hold: no shell syntax, no quotes, no spaces. */
export const SAFE_WORD = /^[\w.:/@=+-]+$/;
/** A path argument: not an option, not absolute. `..` segments are refused separately. */
export const SAFE_PATH = /^(?!-)(?!\/)[\w./-]+$/;

export const pathInRepo = (word: string): boolean =>
  SAFE_PATH.test(word) && !word.split("/").includes("..");

const NODE_ID = /^[A-Za-z_]\w*$/;

/** `tests/test_a.py` or `tests/test_a.py::TestA::test_b` (D18 N2); no parametrized `[...]` ids. */
export const pytestNodeInRepo = (word: string): boolean => {
  const at = word.indexOf("::");
  if (at === -1) return pathInRepo(word);
  const ids = word.slice(at + 2).split("::");
  return pathInRepo(word.slice(0, at)) && ids.every((id) => NODE_ID.test(id));
};

const word = z.string().regex(SAFE_WORD, "must be a plain word (letters, digits, . : / @ = + -)");
const argv = z.array(word).min(1);

export const ShapeSchema = z
  .object({
    argv,
    rest: z.enum(["none", "paths", "pytest-nodes"]),
    evidence: z.literal("pytest").optional(),
  })
  .strict();
export type Shape = z.infer<typeof ShapeSchema>;

/** Programs that run whatever they are given: none of them may start an allowed shape. */
const RUNS_ANYTHING = new Set(["sh", "bash", "zsh", "env", "sudo", "xargs"]);
const PYTHON = new Set(["python", "python3"]);
/** Launchers that must be followed by the tool they launch. */
const LAUNCHERS = [["uv", "run"], ["poetry", "run"], ["pipx", "run"], ["npx"]];

export const VerificationSchema = z
  .object({
    /** Replaces `bun install`. Left out: nothing is installed. */
    install: argv.optional(),
    /** Replaces `bun run check`: run in order, the first that fails stops the rest. Each is also an allowed command. */
    gate: z.array(argv).min(1),
    /** The shapes an acceptance command may take. */
    allow: z.array(ShapeSchema).min(1),
    /** For whoever writes the work item; replaces the bun-only UI guide. */
    guide: z.string().max(2000).optional(),
    /**
     * Added to the install, gate and verify commands' environment (D25): uv's, pip's and PYTHONDONTWRITEBYTECODE only,
     * the list the daemon also checks (`WORKTREE_ENV_KEY`, docs/protocol.md §19).
     */
    env: z
      .record(
        z.string().regex(WORKTREE_ENV_KEY, "only UV_*, PIP_* and PYTHONDONTWRITEBYTECODE"),
        z
          .string()
          .max(4096)
          .refine((value) => !value.includes("\0"), "no NUL"),
      )
      .refine((env) => Object.keys(env).length <= 32, "at most 32 variables")
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    value.allow.forEach((shape, at) => {
      const path = ["allow", at, "argv"];
      const [first] = shape.argv;
      if (first !== undefined && RUNS_ANYTHING.has(first))
        ctx.addIssue({ code: "custom", path, message: `${first} runs any command` });
      shape.argv.forEach((w, i) => {
        const next = shape.argv[i + 1];
        if (PYTHON.has(w) && (next === "-c" || next === "-m"))
          ctx.addIssue({ code: "custom", path, message: `${w} ${next} runs any code` });
      });
      for (const launcher of LAUNCHERS) {
        if (shape.argv.length === launcher.length && launcher.every((w, i) => shape.argv[i] === w))
          ctx.addIssue({
            code: "custom",
            path,
            message: `${launcher.join(" ")} must name the tool it runs`,
          });
      }
    });
  });
export type Verification = z.infer<typeof VerificationSchema>;

const startsWith = (words: readonly string[], prefix: readonly string[]): boolean =>
  words.length >= prefix.length && prefix.every((w, i) => words[i] === w);

const sameWords = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && startsWith(a, b);

/** Whether the words after a shape's prefix are what its `rest` allows. */
export const restAllowed = (rest: readonly string[], kind: Shape["rest"]): boolean => {
  if (kind === "none") return rest.length === 0;
  if (kind === "paths") return rest.length > 0 && rest.every(pathInRepo);
  return rest.length > 0 && rest.every(pytestNodeInRepo);
};

/** The command as argv when the Project allows it (a gate command as written, or an `allow` shape), else undefined. */
export const parseProjectVerify = (command: string, v: Verification): string[] | undefined => {
  const words = command.trim().split(/\s+/);
  if (words.some((w) => !SAFE_WORD.test(w))) return undefined;
  if (v.gate.some((gate) => sameWords(words, gate))) return words;
  const fits = v.allow.some(
    (shape) =>
      startsWith(words, shape.argv) && restAllowed(words.slice(shape.argv.length), shape.rest),
  );
  return fits ? words : undefined;
};

/** Whether an `evidence: "pytest"` shape covers this argv: by prefix, wherever the command came from (gate included). */
export const needsPytestEvidence = (command: readonly string[], v: Verification): boolean =>
  v.allow.some((shape) => shape.evidence === "pytest" && startsWith(command, shape.argv));

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const SUMMARY =
  /\b(?:\d+ (?:passed|failed|skipped|errors?|deselected|xfailed|xpassed|warnings?)|no tests ran)\b.*\bin [\d.]+s\b/;

/** pytest's last summary line (`3 passed, 1 skipped in 0.12s`, with or without `===`), or undefined when there is none. */
export const readPytestSummary = (raw: string): { passed: number; skipped: number } | undefined => {
  const lines = raw.replace(ANSI, "").split("\n");
  const last = lines.filter((line) => SUMMARY.test(line)).at(-1);
  if (last === undefined) return undefined;
  const count = (w: string) => Number(new RegExp(`(\\d+) ${w}\\b`).exec(last)?.[1] ?? 0);
  return { passed: count("passed"), skipped: count("skipped") };
};

/** D14: exit code 0 is not enough for a pytest shape; some test must have passed. */
export const pytestOutcome = (result: ExecResult): { failed: boolean; note: string } => {
  const summary = readPytestSummary(result.output);
  if (summary === undefined)
    return { failed: true, note: "输出里没有 pytest 汇总行，无法确认有测试跑过\n" };
  if (summary.passed === 0)
    return { failed: true, note: `0 passed, ${summary.skipped} skipped：没有测试通过\n` };
  return {
    failed: false,
    note: summary.skipped > 0 ? `${summary.passed} passed, ${summary.skipped} skipped\n` : "",
  };
};

const restHint: Record<Shape["rest"], string> = {
  none: "",
  paths: " <path>",
  "pytest-nodes": " <path>[::test]",
};

/** The commands the Project allows, as a person or a session reads them (replaces `ALLOWED_COMMANDS`). */
export const projectAllowedText = (v: Verification): string =>
  [
    ...v.allow.map((shape) => `${shape.argv.join(" ")}${restHint[shape.rest]}`),
    ...v.gate.map((gate) => gate.join(" ")),
  ]
    .filter((text, at, all) => all.indexOf(text) === at)
    .join(", ");

/** The gate as verify commands: `bun run check` when the Project has no verification of its own. */
export const gateCommands = (v?: Verification | null): string[] =>
  v ? v.gate.map((argv) => argv.join(" ")) : ["bun run check"];

/** What a person is told when the executor does not run a Project's program (D21.1). */
export const notAllowedText = (program: string): string =>
  `执行机没有放行 \`${program}\`：请在执行机 daemon 的 config.json 的 executor.verifyPrograms 里加上它`;

/** What a person is told when the executor's daemon cannot install with a Project's own command. */
export const TOO_OLD_TO_INSTALL =
  "执行机 daemon 版本过旧，不支持按项目装依赖（缺少 worktreeExecPrograms 能力）：请把执行机换成支持它的 daemon";

/** What a person is told when the executor's daemon cannot run a command with a Project's env (D25). */
export const TOO_OLD_FOR_ENV =
  "执行机 daemon 版本过旧，不支持项目的环境变量（缺少 worktreeExecPrograms 能力）：请把执行机换成支持它的 daemon";
