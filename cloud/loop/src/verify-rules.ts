import { WORKTREE_ENV_KEY } from "@cycle/protocol";
import { z } from "zod";
import type { ExecResult } from "./types.ts";

export const SAFE_WORD = /^[\w.:/@=+-]+$/;
export const SAFE_PATH = /^(?!-)(?!\/)[\w./-]+$/;
export const pathInRepo = (w: string): boolean => SAFE_PATH.test(w) && !w.split("/").includes("..");
const NODE_ID = /^[A-Za-z_]\w*$/;
export const pytestNodeInRepo = (w: string): boolean => {
  const at = w.indexOf("::");
  if (at === -1) return pathInRepo(w);
  return (
    pathInRepo(w.slice(0, at)) &&
    w
      .slice(at + 2)
      .split("::")
      .every((id) => NODE_ID.test(id))
  );
};

const word = z.string().regex(SAFE_WORD, "must be a plain word (letters, digits, . : / @ = + -)");
const argv = z.array(word).min(1);
const ShapeSchema = z
  .object({
    argv,
    rest: z.enum(["none", "paths", "pytest-nodes"]),
    evidence: z.literal("pytest").optional(),
  })
  .strict();
export type Shape = z.infer<typeof ShapeSchema>;

const RUNS_ANYTHING = new Set(["sh", "bash", "zsh", "env", "sudo", "xargs"]);
const PYTHON = new Set(["python", "python3"]);
const LAUNCHERS = [["uv", "run"], ["poetry", "run"], ["pipx", "run"], ["npx"]];
const EnvSchema = z
  .record(
    z.string().regex(WORKTREE_ENV_KEY, "only UV_*, PIP_* and PYTHONDONTWRITEBYTECODE"),
    z
      .string()
      .max(4096)
      .refine((v) => !v.includes("\0"), "no NUL"),
  )
  .refine((e) => Object.keys(e).length <= 32, "at most 32 variables");

export const VerificationSchema = z
  .object({
    install: argv.optional(),
    gate: z.array(argv).min(1),
    allow: z.array(ShapeSchema).min(1),
    guide: z.string().max(2000).optional(),
    env: EnvSchema.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    v.allow.forEach((shape, at) => {
      const path = ["allow", at, "argv"];
      const issue = (message: string) => ctx.addIssue({ code: "custom", path, message });
      const [first] = shape.argv;
      if (first !== undefined && RUNS_ANYTHING.has(first)) issue(`${first} runs any command`);
      shape.argv.forEach((w, i) => {
        const next = shape.argv[i + 1];
        if (PYTHON.has(w) && (next === "-c" || next === "-m")) issue(`${w} ${next} runs any code`);
      });
      for (const l of LAUNCHERS)
        if (shape.argv.length === l.length && l.every((w, i) => shape.argv[i] === w))
          issue(`${l.join(" ")} must name the tool it runs`);
    });
  });
export type Verification = z.infer<typeof VerificationSchema>;

const startsWith = (words: readonly string[], prefix: readonly string[]): boolean =>
  words.length >= prefix.length && prefix.every((w, i) => words[i] === w);

export const restAllowed = (rest: readonly string[], kind: Shape["rest"]): boolean =>
  kind === "none"
    ? rest.length === 0
    : rest.length > 0 && rest.every(kind === "paths" ? pathInRepo : pytestNodeInRepo);

export const parseProjectVerify = (command: string, v: Verification): string[] | undefined => {
  const words = command.trim().split(/\s+/);
  if (words.some((w) => !SAFE_WORD.test(w))) return undefined;
  if (v.gate.some((g) => g.length === words.length && startsWith(words, g))) return words;
  return v.allow.some(
    (s) => startsWith(words, s.argv) && restAllowed(words.slice(s.argv.length), s.rest),
  )
    ? words
    : undefined;
};

export const needsPytestEvidence = (command: readonly string[], v: Verification): boolean =>
  v.allow.some((s) => s.evidence === "pytest" && startsWith(command, s.argv));

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const SUMMARY =
  /\b(?:\d+ (?:passed|failed|skipped|errors?|deselected|xfailed|xpassed|warnings?)|no tests ran)\b.*\bin [\d.]+s\b/;
export const readPytestSummary = (raw: string): { passed: number; skipped: number } | undefined => {
  const last = raw
    .replace(ANSI, "")
    .split("\n")
    .filter((l) => SUMMARY.test(l))
    .at(-1);
  if (last === undefined) return undefined;
  const count = (w: string) => Number(new RegExp(`(\\d+) ${w}\\b`).exec(last)?.[1] ?? 0);
  return { passed: count("passed"), skipped: count("skipped") };
};

export const pytestOutcome = (result: ExecResult): { failed: boolean; note: string } => {
  const s = readPytestSummary(result.output);
  if (s === undefined)
    return { failed: true, note: "输出里没有 pytest 汇总行，无法确认有测试跑过\n" };
  if (s.passed === 0)
    return { failed: true, note: `0 passed, ${s.skipped} skipped：没有测试通过\n` };
  return { failed: false, note: s.skipped > 0 ? `${s.passed} passed, ${s.skipped} skipped\n` : "" };
};

const REST_HINT: Record<Shape["rest"], string> = {
  none: "",
  paths: " <path>",
  "pytest-nodes": " <path>[::test]",
};
export const projectAllowedText = (v: Verification): string =>
  [
    ...new Set([
      ...v.allow.map((s) => `${s.argv.join(" ")}${REST_HINT[s.rest]}`),
      ...v.gate.map((g) => g.join(" ")),
    ]),
  ].join(", ");

export const gateCommands = (v?: Verification | null): string[] =>
  v ? v.gate.map((g) => g.join(" ")) : ["bun run check"];

export const notAllowedText = (program: string): string =>
  `执行机没有放行 \`${program}\`：请在执行机 daemon 的 config.json 的 executor.verifyPrograms 里加上它`;
export const TOO_OLD_TO_INSTALL =
  "执行机 daemon 版本过旧，不支持按项目装依赖（缺少 worktreeExecPrograms 能力）：请把执行机换成支持它的 daemon";
export const TOO_OLD_FOR_ENV =
  "执行机 daemon 版本过旧，不支持项目的环境变量（缺少 worktreeExecPrograms 能力）：请把执行机换成支持它的 daemon";
