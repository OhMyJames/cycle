import type { ToolItem } from "./conversation.ts";
import { streamsOf } from "./facts.ts";

export const REVIEW_TOOLS: ReadonlySet<string> = new Set(["ReportFindings"]);
const SKILL_TOOL = "Skill";
const REVIEW_SKILL = /^\/?(?:[\w.-]+:)?code-review$/;
const LEVELS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);
const OUTCOMES: ReadonlySet<string> = new Set(["fixed", "skipped", "no_change_needed"]);
const SKILL_HEAD = /^[\s\S]*?completed \(forked execution\)\.[ \t]*\n\s*Result:[ \t]*\n/;
const JSON_BLOCK = /^```json[ \t]*\n([\s\S]*?)\n?```[ \t]*$/gim;

export type Verdict = "confirmed" | "plausible";
export type Outcome = "fixed" | "skipped" | "no_change_needed";
export type Finding = {
  file: string;
  line?: number;
  summary: string;
  short?: string;
  scenario: string;
  category?: string;
  verdict?: Verdict;
  outcome?: Outcome;
};
export type Review = { level?: string; findings: Finding[]; prose?: string };

const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, 4_000) : undefined;
const levelOf = (v: unknown): { level?: string } =>
  typeof v === "string" && LEVELS.has(v) ? { level: v } : {};

const findingOf = (val: unknown): Finding | undefined => {
  if (typeof val !== "object" || val === null) return undefined;
  const v = val as Record<string, unknown>;
  const [file, summary, scenario] = [text(v.file), text(v.summary), text(v.failure_scenario)];
  if (!file || !summary || !scenario) return undefined;
  const [short, category] = [text(v.short_summary), text(v.category)];
  const verdict =
    v.verdict === "CONFIRMED" ? "confirmed" : v.verdict === "PLAUSIBLE" ? "plausible" : undefined;
  const outcome =
    typeof v.outcome === "string" && OUTCOMES.has(v.outcome) ? (v.outcome as Outcome) : undefined;
  return {
    file,
    ...(Number.isInteger(v.line) && (v.line as number) > 0 ? { line: v.line as number } : {}),
    summary,
    ...(short && short !== summary ? { short } : {}),
    scenario,
    ...(category ? { category } : {}),
    ...(verdict ? { verdict } : {}),
    ...(outcome ? { outcome } : {}),
  };
};

const findingsOf = (v: unknown): Finding[] | undefined => {
  if (!Array.isArray(v) || v.length > 32) return undefined;
  const read = v.map(findingOf);
  return read.some((f) => f === undefined) ? undefined : (read as Finding[]);
};

const isReviewCall = (t: ToolItem): boolean => {
  if (REVIEW_TOOLS.has(t.name ?? "")) return true;
  if (t.name !== SKILL_TOOL || typeof t.rawInput !== "object" || t.rawInput === null) return false;
  const skill = (t.rawInput as { skill?: unknown }).skill;
  return typeof skill === "string" && REVIEW_SKILL.test(skill.trim());
};

const fromSkill = (tool: ToolItem): Review | undefined => {
  if (tool.status !== "completed") return undefined;
  const result = streamsOf(tool).out;
  if (result.length > 1_000_000) return undefined;
  const body = result.replace(/\r\n?/g, "\n").replace(SKILL_HEAD, "");
  const blocks = [...body.matchAll(JSON_BLOCK)].flatMap((match) => {
    try {
      const findings = findingsOf(JSON.parse(match[1] ?? ""));
      return findings ? [{ match, findings }] : [];
    } catch {
      return [];
    }
  });
  const [only] = blocks;
  if (blocks.length !== 1 || !only) return undefined;
  const { match: b, findings } = only;
  const prose = text(
    `${body.slice(0, b.index)}\n\n${body.slice(b.index + b[0].length)}`.replace(/\n{3,}/g, "\n\n"),
  );
  const args = (tool.rawInput as { args?: unknown }).args;
  const level = typeof args === "string" ? args.trim().split(/\s+/)[0] : undefined;
  return { ...levelOf(level), findings, ...(prose ? { prose } : {}) };
};

const parsed = new WeakMap<ToolItem, Review | undefined>();
export const reviewOf = (tool: ToolItem): Review | undefined => {
  if (!isReviewCall(tool)) return undefined;
  if (parsed.has(tool)) return parsed.get(tool);
  let rev: Review | undefined;
  if (tool.name === SKILL_TOOL) rev = fromSkill(tool);
  else if (
    tool.status !== "failed" &&
    tool.status !== "cancelled" &&
    typeof tool.rawInput === "object" &&
    tool.rawInput !== null
  ) {
    const { findings, level } = tool.rawInput as Record<string, unknown>;
    const read = findingsOf(findings);
    if (read) rev = { ...levelOf(level), findings: read };
  }
  parsed.set(tool, rev);
  return rev;
};

const isPendingSkill = (t: ToolItem): boolean =>
  t.name === SKILL_TOOL &&
  t.subagent === undefined &&
  ["pending", "in_progress", "paused"].includes(t.status ?? "") &&
  (t.rawInput == null || isReviewCall(t));

export const isPendingReview = (t: ToolItem): boolean =>
  t.name === SKILL_TOOL
    ? isPendingSkill(t)
    : isReviewCall(t) &&
      !["completed", "failed", "cancelled"].includes(t.status ?? "pending") &&
      reviewOf(t) === undefined;

export const isRunningReview = (t: ToolItem): boolean => isPendingSkill(t) && isReviewCall(t);

export const reviewTally = (r: Review) => ({
  total: r.findings.length,
  confirmed: r.findings.filter((f) => f.verdict === "confirmed").length,
  plausible: r.findings.filter((f) => f.verdict === "plausible").length,
  fixed: r.findings.filter((f) => f.outcome === "fixed").length,
});
