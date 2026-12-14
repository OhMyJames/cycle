import {
  type Criterion,
  type FenceState,
  headingNamePattern,
  listUnder,
  stepFence,
} from "./criteria.ts";
import { criteriaTable, diffBlock } from "./prompts/index.ts";
import type { Issue } from "./types.ts";

export const RESULT_DOC_SECTIONS = [
  "做了什么",
  "证据",
  "你怎么试",
  "没把握的地方",
  "要你验收的条目",
] as const;

export type ResultDocSection = (typeof RESULT_DOC_SECTIONS)[number];

export const HUMAN_ACCEPTANCE_HEADING = "合并后由人验收";

export type LoopCheckResult = {
  command: string;
  passed: boolean;
  output?: string | undefined;
};

export type LoopCommandRun = {
  command: string;
  outcome: string;
  passed: boolean;
  output: string;
};

export type ResultDocPromptInput = {
  instructions: string;
  issue: Pick<Issue, "key" | "title" | "description">;
  criteria: readonly Criterion[];
  checks?: readonly LoopCheckResult[] | undefined;
  diff?: string | undefined;
  retryNote?: string | undefined;
};

export type ResultDocValidation =
  | { ok: true; sections: Record<ResultDocSection, string> }
  | { ok: false; reasons: string[] };

const normalizeCommand = (cmd: string): string => cmd.trim().replace(/\s+/g, " ");

export const extractHumanAcceptanceItems = (description: string): string[] =>
  listUnder(description.replace(/\r\n/g, "\n"), headingNamePattern(HUMAN_ACCEPTANCE_HEADING))
    .map((item) => item.text.trim())
    .filter((text) => text !== "");

const EVIDENCE_OUTCOME = /^(?:exit \d+|timed out)$/;

const parseEvidenceBlocks = (
  evidence: string,
  criterionPassed: boolean,
): LoopCommandRun[] | undefined => {
  const lines = evidence.replace(/\r\n/g, "\n").split("\n");
  const blocks: { command: string; outcome: string; outputLines: string[] }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const next = lines[i + 1]?.trim();
    if (line.startsWith("$ ") && next !== undefined && EVIDENCE_OUTCOME.test(next)) {
      blocks.push({ command: normalizeCommand(line.slice(2)), outcome: next, outputLines: [] });
      i++;
    } else if (blocks.length > 0) {
      blocks[blocks.length - 1]?.outputLines.push(line);
    }
  }
  if (blocks.length === 0) return undefined;
  return blocks.map((block, index) => {
    const output = block.outputLines.join("\n").trim();
    const isLast = index === blocks.length - 1;
    const passed = block.outcome === "exit 0" && (!isLast || criterionPassed);
    return { command: block.command, outcome: block.outcome, passed, output };
  });
};

export const extractLoopCommandRuns = (
  criteria: readonly Criterion[],
  extraChecks?: readonly LoopCheckResult[],
): LoopCommandRun[] => {
  const runs: LoopCommandRun[] = [];
  for (const c of criteria) {
    if (c.status === "pending" || c.evidence === null) continue;
    const parsed = parseEvidenceBlocks(c.evidence, c.status === "passed");
    if (parsed) {
      runs.push(...parsed);
    } else {
      const outcome = c.status === "passed" ? "exit 0" : "failed";
      for (const argv of c.verify) {
        runs.push({
          command: normalizeCommand(argv.join(" ")),
          outcome,
          passed: c.status === "passed",
          output: c.evidence.trim(),
        });
      }
    }
  }
  for (const check of extraChecks ?? []) {
    runs.push({
      command: normalizeCommand(check.command),
      outcome: check.passed ? "exit 0" : "failed",
      passed: check.passed,
      output: (check.output ?? "").trim(),
    });
  }
  return runs;
};

const formatLoopRuns = (runs: readonly LoopCommandRun[]): string => {
  if (runs.length === 0) return "(none)";
  return runs
    .map((r) => {
      const summary = r.output
        ? `\n  output:\n${r.output
            .split("\n")
            .slice(0, 12)
            .map((line) => `    ${line}`)
            .join("\n")}`
        : "";
      return `- \`${r.command}\` — ${r.passed ? "passed" : "failed"} (${r.outcome})${summary}`;
    })
    .join("\n");
};

export const resultDocBrief = (input: ResultDocPromptInput): string => {
  const runs = extractLoopCommandRuns(input.criteria, input.checks);
  const humanItems = extractHumanAcceptanceItems(input.issue.description);
  const humanSection =
    humanItems.length > 0
      ? humanItems.map((item) => `- ${item}`).join("\n")
      : "(工单正文未提供「合并后由人验收」条目；如有建议条目，请全部标「建议」)";
  const diffSection = input.diff
    ? `\n\nThe change (git diff against the base):\n${diffBlock(input.diff)}`
    : "";
  const retrySection = input.retryNote?.trim()
    ? `\n\nPrevious result document did not pass validation; fix every issue below:\n${input.retryNote.trim()}`
    : "";
  const headingsList = RESULT_DOC_SECTIONS.map((s) => `## ${s}`).join("\n");

  return `${input.instructions}

Work item: ${input.issue.key}: ${input.issue.title}

Work item body:
---
${input.issue.description}
---

Criteria table (run by the loop):
${criteriaTable([...input.criteria], true)}

Loop-run command results (the ONLY evidence you may cite in 「证据」):
${formatLoopRuns(runs)}

Items from 「${HUMAN_ACCEPTANCE_HEADING}」 (copy EVERY item verbatim into 「要你验收的条目」; mark any extra item you suggest with 「[建议]」):
${humanSection}${diffSection}${retrySection}

Output format:
- Put the entire result document inside ONE fenced block tagged \`result-doc\` (use four backticks \`\`\`\`result-doc if you include code blocks inside).
- Use EXACTLY these five \`##\` sections in order, with no missing, extra, or empty sections:
${headingsList}
- In 「## 证据」, write a bullet list where each item cites a command from "Loop-run command results" above in backticks and its actual outcome (for example: \`- \`<command>\`：通过（exit 0）\`). Do not include prose outside the list and do not cite any command not run by the loop.
- In 「## 要你验收的条目」, copy every item from 「${HUMAN_ACCEPTANCE_HEADING}」 verbatim as a bullet item. Any additional item you propose must be marked with \`[建议]\`.`;
};

type FencedBlock = { lang: string; body: string };

const extractFencedBlocks = (text: string): FencedBlock[] => {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: FencedBlock[] = [];
  let open: { char: string; len: number; lang: string; lines: string[] } | undefined;

  for (const line of lines) {
    if (!open) {
      const m = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (m) {
        const delim = m[1] as string;
        const ch = delim[0] as string;
        const info = (m[2] ?? "").trim();
        if (ch !== "`" || !info.includes("`")) {
          const lang = (info.split(/\s+/)[0] ?? "").toLowerCase();
          open = { char: ch, len: delim.length, lang, lines: [] };
        }
      }
      continue;
    }
    const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (close) {
      const delim = close[1] as string;
      if (delim[0] === open.char && delim.length >= open.len) {
        blocks.push({ lang: open.lang, body: open.lines.join("\n").trim() });
        open = undefined;
        continue;
      }
    }
    open.lines.push(line);
  }
  return blocks;
};

export const parseResultDoc = (text: string): string | undefined => {
  const blocks = extractFencedBlocks(text);
  const preferred = blocks.filter((b) => b.lang === "result-doc").at(-1);
  if (preferred) return preferred.body || undefined;
  const fallback = blocks
    .filter((b) => b.lang === "markdown" || b.lang === "md" || b.lang === "")
    .at(-1);
  return fallback?.body || undefined;
};

const parseH2Sections = (
  markdown: string,
): { headings: string[]; bodies: string[]; h1Error?: string } => {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const headings: string[] = [];
  const bodies: string[][] = [];
  let fence: FenceState;
  let h1Count = 0;
  let h1Error: string | undefined;

  for (const line of lines) {
    const st = stepFence(line, fence);
    fence = st.fence;
    if (!st.fenced) {
      const trimmed = line.trim();
      const h1 = /^#\s+\S/.exec(trimmed);
      if (h1) {
        h1Count += 1;
        if (headings.length > 0 || h1Count > 1) {
          h1Error = "结果文档除开头可选标题外不能包含额外一级标题。";
        }
        continue;
      }
      const h2 = /^##\s+(.+)$/.exec(trimmed);
      if (h2) {
        headings.push((h2[1] ?? "").trim());
        bodies.push([]);
        continue;
      }
    }
    if (bodies.length > 0) bodies[bodies.length - 1]?.push(line);
  }

  return {
    headings,
    bodies: bodies.map((b) => b.join("\n").trim()),
    ...(h1Error !== undefined ? { h1Error } : {}),
  };
};

const LIST_ITEM_LINE = /^([ \t]*)(\d+[.)]|[-*+])\s+(?:\[[ xX]\]\s+)?(.+)$/;

const indentOf = (prefix: string): number => {
  let w = 0;
  for (const ch of prefix) w = ch === "\t" ? w + 4 - (w % 4) : w + 1;
  return w;
};

const parseStrictList = (sectionBody: string): { items: string[]; nonListLines: string[] } => {
  const lines = sectionBody.replace(/\r\n/g, "\n").split("\n");
  const items: string[] = [];
  const nonListLines: string[] = [];
  let baseIndent: number | undefined;
  let fence: FenceState;

  for (const line of lines) {
    const st = stepFence(line, fence);
    fence = st.fence;
    if (st.fenced) {
      if (items.length > 0) items[items.length - 1] += `\n${line}`;
      else nonListLines.push(line);
      continue;
    }
    if (line.trim() === "") continue;
    const m = LIST_ITEM_LINE.exec(line);
    if (m) {
      const indent = indentOf(m[1] ?? "");
      if (baseIndent === undefined || indent <= baseIndent) {
        baseIndent ??= indent;
        items.push((m[3] ?? "").trim());
      } else if (items.length > 0) {
        items[items.length - 1] += ` ${line.trim()}`;
      }
    } else if (/^\s+/.test(line) && items.length > 0) {
      items[items.length - 1] += ` ${line.trim()}`;
    } else {
      nonListLines.push(line.trim());
    }
  }
  return { items, nonListLines };
};

const inlineCodeSpans = (text: string): string[] => {
  const spans: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      let len = 1;
      while (text[i + len] === "`") len++;
      const end = text.indexOf("`".repeat(len), i + len);
      if (end === -1) break;
      const code = text.slice(i + len, end).trim();
      if (code) spans.push(code);
      i = end + len;
      continue;
    }
    i++;
  }
  return spans;
};

const NEGATED_PASS = /(?:未通过|不通过|没通过|没有通过|未能通过|\b(?:not|never)\s+passed\b)/gi;
const NEGATED_FAIL =
  /(?:无失败|没有失败|未失败|零失败|0\s*失败|无超时|未超时|没有超时|\b(?:0|no|zero|not|without)\s+(?:failed|failures?|timed\s*out|timeouts?)\b)/gi;
const PASS_SIGNAL = /(?:通过|✅|\bpassed\b|\bexit\s+0\b)/i;
const FAIL_SIGNAL = /(?:失败|❌|timed\s*out|超时|\bfailed\b|\bexit\s+[1-9]\d*\b)/i;
const COMMAND_LIKE = /^(?:bun|npm|npx|pnpm|yarn|pytest|python|cargo|go|git|make|sh|bash)\s+/i;

const validateEvidenceSection = (body: string, runs: readonly LoopCommandRun[]): string[] => {
  const reasons: string[] = [];
  const { items, nonListLines } = parseStrictList(body);

  if (nonListLines.length > 0) {
    reasons.push("「证据」只能包含逐条命令结果列表，不接受额外自述段落。");
  }
  if (items.length === 0) {
    reasons.push("「证据」缺少 Loop 实际执行过的命令与结果。");
    return reasons;
  }
  if (runs.length === 0) {
    reasons.push("Loop 尚未产出可引用的命令结果，「证据」不能引用未经 Loop 执行的结果。");
    return reasons;
  }

  const byCommand = new Map<string, LoopCommandRun[]>();
  for (const run of runs) {
    const list = byCommand.get(run.command) ?? [];
    list.push(run);
    byCommand.set(run.command, list);
  }

  for (const item of items) {
    const spans = inlineCodeSpans(item);
    if (spans.length === 0) {
      reasons.push(`「证据」条目未引用 Loop 命令（疑似 Agent 自述）：${item}`);
      continue;
    }
    const matchedRuns: LoopCommandRun[] = [];
    for (const span of spans) {
      const norm = normalizeCommand(span);
      const found = byCommand.get(norm);
      if (found) matchedRuns.push(...found);
      else if (COMMAND_LIKE.test(norm)) {
        reasons.push(`「证据」引用了 Loop 未执行过的命令：\`${norm}\``);
      }
    }
    if (matchedRuns.length === 0) {
      reasons.push(`「证据」条目中的命令不在 Loop 实际执行结果中：${item}`);
      continue;
    }

    const withoutNegatedPass = item.replace(NEGATED_PASS, " ");
    const hasNegatedPass = withoutNegatedPass !== item;
    const textForSignals = withoutNegatedPass.replace(NEGATED_FAIL, " ");
    const claimsPass = PASS_SIGNAL.test(textForSignals);
    const claimsFail = hasNegatedPass || FAIL_SIGNAL.test(textForSignals);
    if (!claimsPass && !claimsFail) {
      reasons.push(`「证据」条目未写明命令执行结果（通过或失败）：${item}`);
      continue;
    }

    const exitMatch = /\bexit\s+(\d+)\b/i.exec(item);
    const statedExit = exitMatch ? `exit ${exitMatch[1]}` : undefined;
    const statesTimedOut = /timed\s*out|超时/i.test(textForSignals);

    const matchesAny = matchedRuns.some((run) => {
      if (run.passed && (!claimsPass || claimsFail)) return false;
      if (!run.passed && (!claimsFail || claimsPass)) return false;
      if (statedExit !== undefined && run.outcome !== statedExit) return false;
      if (statesTimedOut && run.outcome !== "timed out") return false;
      return true;
    });

    if (!matchesAny) {
      const expected = matchedRuns
        .map((r) => `${r.passed ? "通过" : "失败"}(${r.outcome})`)
        .join(" / ");
      reasons.push(`「证据」条目结果与 Loop 实际执行结果不一致（实际为 ${expected}）：${item}`);
    }
  }

  return reasons;
};

const SUGGESTION_MARKER =
  /^(?:[[【(（]\s*建议\s*[\]】)）]|建议\s*[:：])|[[【(（]\s*建议\s*[\]】)）]\s*[。.]?$/;
const EMPTY_PLACEHOLDER = /^(?:无|暂无|无额外(?:需要人工验收的)?条目)[。.]?$/;

const isMarkedSuggestion = (item: string): boolean => {
  const plain = item.replace(/\*\*/g, "").trim();
  return SUGGESTION_MARKER.test(plain);
};

const validateAcceptanceSection = (body: string, issueDescription: string): string[] => {
  const reasons: string[] = [];
  const humanItems = extractHumanAcceptanceItems(issueDescription);
  const { items } = parseStrictList(body);

  const itemSet = new Set(items);
  for (const required of humanItems) {
    if (!itemSet.has(required)) {
      reasons.push(
        `「要你验收的条目」缺少工单「${HUMAN_ACCEPTANCE_HEADING}」原文条目：${required}`,
      );
    }
  }

  const requiredSet = new Set(humanItems);
  for (const item of items) {
    if (requiredSet.has(item)) continue;
    if (humanItems.length === 0 && items.length === 1 && EMPTY_PLACEHOLDER.test(item)) continue;
    if (!isMarkedSuggestion(item)) {
      reasons.push(`「要你验收的条目」中 Agent 补充的条目未标「建议」：${item}`);
    }
  }

  return reasons;
};

export function validateResultDoc(
  markdown: string,
  input: {
    issueDescription: string;
    criteria: readonly Criterion[];
    checks?: readonly LoopCheckResult[] | undefined;
  },
): ResultDocValidation {
  const reasons: string[] = [];
  const parsed = parseH2Sections(markdown);
  if (parsed.h1Error) reasons.push(parsed.h1Error);

  const expected = [...RESULT_DOC_SECTIONS];
  const exactSections =
    parsed.headings.length === expected.length &&
    parsed.headings.every((h, i) => h === expected[i]);

  if (!exactSections) {
    reasons.push(
      `结果文档必须严格包含且仅包含五节（${expected.join("、")}），实际为：${parsed.headings.join("、") || "（无）"}`,
    );
    return { ok: false, reasons };
  }

  const sections = Object.fromEntries(
    RESULT_DOC_SECTIONS.map((name, i) => [name, parsed.bodies[i] ?? ""]),
  ) as Record<ResultDocSection, string>;

  for (const name of RESULT_DOC_SECTIONS) {
    if (sections[name].trim() === "") {
      reasons.push(`「${name}」不能为空。`);
    }
  }

  const runs = extractLoopCommandRuns(input.criteria, input.checks);
  reasons.push(...validateEvidenceSection(sections.证据, runs));
  reasons.push(...validateAcceptanceSection(sections.要你验收的条目, input.issueDescription));

  return reasons.length === 0 ? { ok: true, sections } : { ok: false, reasons };
}
