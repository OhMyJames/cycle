import { z } from "zod";
import type { CriterionSpec, ParsedCriterion } from "../criteria.ts";
import { verifyArgv } from "../criteria.ts";
import type { Verification } from "../verify-rules.ts";

const ATTR_CHUNK = `(?:[^>"'/]|/(?!>)|"[^"]*"|'[^']*')*`;
export const last = (text: string, tag: string): string | null => {
  const found = Array.from(text.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))).at(-1);
  return found === undefined ? null : (found[1] as string).trim();
};

export const tagBlocks = (text: string, tag: string): { attributes: string; body: string }[] =>
  Array.from(
    text.matchAll(
      new RegExp(`<${tag}\\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\\s\\S]*?)<\\/${tag}>`, "g"),
    ),
    (m) => ({ attributes: m[1] ?? "", body: (m[2] ?? "").trim() }),
  );

export const attribute = (attributes: string, name: string): string | undefined => {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attributes);
  return match?.[1] ?? match?.[2];
};

const unfenceJson = (raw: string): string => {
  const trimmed = raw.trim();
  const match = /^(?:`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n?(?:`{3,}|~{3,})[ \t]*$/.exec(trimmed);
  return match !== null ? (match[1] ?? "").trim() : trimmed;
};

export const RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

export const criterionSpecs = (
  parsed: ParsedCriterion[],
  label: (n: number) => string,
  allowed: string,
  v?: Verification | null,
): { specs: CriterionSpec[]; reasons: string[] } => {
  const [specs, reasons] = [[] as CriterionSpec[], [] as string[]];
  parsed.forEach((criterion, index) => {
    const name = label(index + 1);
    if (criterion.commands.length === 0) {
      reasons.push(
        v
          ? `${name} names no command to check it. Add 「验证：\`<command>\`」 naming one of: ${allowed}.`
          : `${name} names no command to check it. Add 「验证：\`bun test <path>\`」.`,
      );
      return;
    }
    const argv = verifyArgv(criterion.commands, v);
    if (!argv.ok)
      reasons.push(
        `${name} names a command the loop may not run: ${argv.rejected.map((c) => `\`${c}\``).join(", ")}. Allowed: ${allowed}.`,
      );
    else specs.push({ text: criterion.text, verify: argv.argv });
  });
  return { specs, reasons };
};

export const parseProgress = (text: string): string | undefined =>
  last(text, "progress") ?? undefined;
export const parseQuestion = (text: string): string | undefined =>
  last(text, "question") || undefined;

const SeveritySchema = z.enum(["blocker", "major", "minor"]);
const VerdictSchema = z.object({
  pass: z.boolean(),
  findings: z
    .array(
      z.object({
        severity: SeveritySchema,
        where: z.string(),
        problem: z.string(),
        fix: z.string(),
      }),
    )
    .default([]),
});
export type Verdict = z.infer<typeof VerdictSchema>;

export const parseVerdict = (text: string): Verdict | undefined => {
  const block = last(text, "verdict");
  if (block === null) return undefined;
  try {
    const verdict = VerdictSchema.parse(JSON.parse(unfenceJson(block)));
    return {
      ...verdict,
      pass: verdict.pass && !verdict.findings.some((f) => f.severity !== "minor"),
    };
  } catch {
    return undefined;
  }
};

const nonEmpty = z.string().trim().min(1);
const ReviewVerdictSchema = z.object({
  decision: z.enum(["merge", "reject", "escalate"]),
  summary: nonEmpty,
  reasons: z.array(nonEmpty).default([]),
  findings: z
    .array(
      z.object({ severity: SeveritySchema, where: nonEmpty, problem: nonEmpty, fix: nonEmpty }),
    )
    .default([]),
});
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export const parseReviewVerdict = (text: string): ReviewVerdict | undefined => {
  const block = last(text, "review");
  if (block === null) return undefined;
  try {
    const verdict = ReviewVerdictSchema.parse(JSON.parse(unfenceJson(block)));
    return verdict.decision === "merge" && verdict.findings.some((f) => f.severity !== "minor")
      ? { ...verdict, decision: "reject" }
      : verdict;
  } catch {
    return undefined;
  }
};

const findingLines = (findings: Verdict["findings"]) =>
  findings.map((f, i) => `${i + 1}. [${f.severity}] ${f.where}: ${f.problem}\n   fix: ${f.fix}`);
export const formatFindings = (verdict: Verdict): string =>
  findingLines(verdict.findings).join("\n");
export const formatReviewFindings = (verdict: ReviewVerdict): string =>
  [
    verdict.summary,
    ...(verdict.reasons.length > 0 ? ["", ...verdict.reasons.map((r) => `- ${r}`)] : []),
    ...(verdict.findings.length > 0 ? ["", ...findingLines(verdict.findings)] : []),
  ].join("\n");

export const listsWhatWasChecked = (text: string): boolean => {
  const at = text.search(/what i checked/i);
  return (
    at !== -1 &&
    /^\s*(?:[-*]|\d+[.)])\s+\S/m.test(text.slice(at).split(/<(?:verdict|review)>/)[0] ?? "")
  );
};

export const checkQaVerdict = (
  text: string,
): { ok: true; verdict: Verdict } | { ok: false; reason: string } => {
  const parsed = parseVerdict(text);
  if (!parsed) return { ok: false, reason: "QA 没有给出可以读取的审查结论。" };
  return listsWhatWasChecked(text)
    ? { ok: true, verdict: parsed }
    : { ok: false, reason: "QA 没有写明它检查了什么，自动化不接受没有依据的通过。" };
};

const ACTION_OPEN = new RegExp(`<action(?:\\s+${ATTR_CHUNK})?\\s*\\/?>`);
const ACTION_BLOCK = new RegExp(`<action\\b(${ATTR_CHUNK})(?:\\/>|>([\\s\\S]*?)<\\/action>)`, "g");

export const parseOperatorReply = (
  text: string,
): { diagnosis: string | null; actionIgnored: boolean } => ({
  diagnosis: last(text, "diagnosis") || null,
  actionIgnored: ACTION_OPEN.test(text),
});

export const parseOperatorUnreadable = (text: string): string | null =>
  last(text, "unreadable") || null;

export type RawOperatorAction = { verb: string | undefined; run: string | undefined; body: string };
export const parseOperatorActions = (text: string): RawOperatorAction[] => {
  const end = text.lastIndexOf("</diagnosis>");
  if (end === -1) return [];
  const rest = text
    .slice(end + "</diagnosis>".length)
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\1[`~]*[ \t]*$|(?![\s\S]))/gm, "");
  return Array.from(rest.matchAll(ACTION_BLOCK), (m) => ({
    verb: attribute(m[1] ?? "", "verb"),
    run: attribute(m[1] ?? "", "run"),
    body: (m[2] ?? "").trim(),
  }));
};
