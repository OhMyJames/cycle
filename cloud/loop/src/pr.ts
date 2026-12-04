import type { Criterion } from "./criteria.ts";
import { formatGraphTable, type TaskGraph } from "./graph.ts";
import type { CiCheckItem, CiStatus, Forge, ReadCiStatusResult } from "./ports/forge.ts";
import type { ReviewVerdict } from "./prompts/index.ts";
import { type Issue, shortProjectKey } from "./types.ts";

export { DEFAULT_CI_CHECKS } from "./ports/forge.ts";

const firstLine = (text: string | null): string =>
  (text ?? "").split("\n").find((line) => line.trim() !== "" && !line.startsWith("$")) ?? "";
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const MAX_PR_TITLE_LENGTH = 256;
export const shortIssueKey = (key: string): string => key.replace(/^[a-z0-9][a-z0-9-]*\./, "");

export const hasClosingKeyword = (text: string, key: string): boolean => {
  const short = shortProjectKey(key);
  const keys = short === key ? escapeRegExp(key) : `${escapeRegExp(key)}|${escapeRegExp(short)}`;
  return new RegExp(`(?<![A-Za-z0-9._-])Closes\\s+(?:${keys})(?![A-Za-z0-9._-])`).test(text);
};

export const renderPrTitle = (issue: Pick<Issue, "key" | "title">): string => {
  const [prefix, suffix] = [`${issue.key} `, ` (Closes ${shortIssueKey(issue.key)})`];
  const cleanTitle = issue.title.replace(/\s+/g, " ").trim();
  const budget = MAX_PR_TITLE_LENGTH - prefix.length - suffix.length;
  const text =
    budget <= 0
      ? ""
      : cleanTitle.length <= budget
        ? cleanTitle
        : `${cleanTitle
            .slice(0, budget - 1)
            .replace(/[\uD800-\uDBFF]$/, "")
            .trimEnd()}…`;
  return text === "" ? `${issue.key}${suffix}` : `${prefix}${text}${suffix}`;
};

export const validatePr = (
  key: string,
  title: string,
  body: string,
): { ok: true } | { ok: false; reason: string } => {
  const closingKey = shortIssueKey(key);
  if (title.length > MAX_PR_TITLE_LENGTH)
    return { ok: false, reason: `PR 标题超过 ${MAX_PR_TITLE_LENGTH} 字符上限。` };
  if (!hasClosingKeyword(title, closingKey))
    return { ok: false, reason: `PR 标题缺少关闭关键词「Closes ${closingKey}」。` };
  if (!hasClosingKeyword(body.split(/\r?\n/, 1)[0]?.trim() ?? "", closingKey))
    return { ok: false, reason: `PR 正文首行缺少关闭关键词「Closes ${closingKey}」。` };
  return { ok: true };
};

export const docsBaseOf = (planUrl: string, projectKey: string): string | null => {
  const [team, project, ...rest] = projectKey.split(".");
  if (!team || !project || rest.length > 0) return null;
  try {
    return `${new URL(planUrl).origin}/${encodeURIComponent(team)}/${encodeURIComponent(project)}/docs`;
  } catch {
    return null;
  }
};

const renderDocuments = (documents: { id: number; title: string }[], docsBase: string | null) =>
  documents.length === 0
    ? ""
    : `## 依据文档\n\n${documents
        .map((d) => {
          const title = d.title.replace(/\s+/g, " ").trim();
          return docsBase === null
            ? `- ${title}`
            : `- [${title.replace(/([[\]\\])/g, "\\$1")}](${docsBase}/${d.id})`;
        })
        .join("\n")}\n\n`;

export const renderPr = (input: {
  issue: Issue;
  criteria: Criterion[];
  checks: { command: string; passed: boolean }[];
  rounds: number;
  summary: string;
  sessions: { dev: string | null; qa: string | null };
  documents?: { id: number; title: string }[];
  docsBase?: string | null;
  graph?: TaskGraph;
}): string => {
  const rows = input.criteria
    .map(
      (c) =>
        `| ${c.id} | ${c.text.replace(/\|/g, "\\|").replace(/\n/g, " ")} | ${c.verify.map((argv) => `\`${argv.join(" ")}\``).join("<br>")} | ${c.status === "passed" ? "✅ 通过" : "❌ 未通过"} | ${firstLine(c.evidence).replace(/\|/g, "\\|").slice(0, 80)} |`,
    )
    .join("\n");
  const checks = input.checks.map((c) => `- ${c.passed ? "✅" : "❌"} \`${c.command}\``).join("\n");
  const graphSection = input.graph
    ? `## 执行图（Task Graph）\n\n${formatGraphTable(input.graph, { includeCommits: true })}\n\n`
    : "";
  return `Closes ${shortIssueKey(input.issue.key)}\n\n## 目的\n\n${input.issue.key} ${input.issue.title}\n\n${renderDocuments(input.documents ?? [], input.docsBase ?? null)}${graphSection}## 这次改了什么\n\n${input.summary.trim() || "（Dev 没有给出摘要）"}\n\n## 验收标准逐条核对\n\n每一条都由自动化执行验证命令得出，不是会话自述。\n\n| # | 标准 | 验证 | 结果 | 输出 |\n|---|---|---|---|---|\n${rows}\n\n## 测试\n\n${checks}\n\n独立 QA 审查通过；修复轮数：${input.rounds}。\n\n## 会话\n\n- Dev：\`${input.sessions.dev ?? "-"}\`\n- QA：\`${input.sessions.qa ?? "-"}\`\n\n由 cloud/loop 自动生成（${input.issue.key}）。\n`;
};

export type ReadCiOnceResult =
  | { outcome: "passed"; status: CiStatus }
  | { outcome: "failed"; status: CiStatus; logs: string }
  | { outcome: "pending"; status: CiStatus }
  | { outcome: "conflict"; status: CiStatus }
  | { outcome: "error"; error: string };

export const readCiOnce = async (input: {
  prRef: string;
  requiredChecks?: readonly string[] | undefined;
  expectedHeadSha?: string | undefined;
  sinceMs?: number | undefined;
  forge: Forge;
  cwd: string;
  commandTimeoutMs: number;
  staleFailedUrls?: ReadonlySet<string> | undefined;
  guardRead?: (read: () => Promise<ReadCiStatusResult>) => Promise<ReadCiStatusResult>;
  withLogs?: boolean;
}): Promise<ReadCiOnceResult> => {
  const at = { cwd: input.cwd, timeoutMs: input.commandTimeoutMs };
  const poll = () =>
    input.forge.ciStatus(
      at,
      input.prRef,
      input.expectedHeadSha,
      input.requiredChecks,
      input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : undefined,
    );
  const read = await (input.guardRead ? input.guardRead(poll) : poll());
  if (!read.ok) return { outcome: "error", error: read.error };
  if (read.status.state === "passed") return { outcome: "passed", status: read.status };
  const onlyOld =
    input.staleFailedUrls !== undefined &&
    read.status.state === "failed" &&
    read.status.failed.every(
      (c: CiCheckItem) => c.detailsUrl !== null && input.staleFailedUrls?.has(c.detailsUrl),
    );
  if (read.status.state === "failed" && !onlyOld)
    return {
      outcome: "failed",
      status: read.status,
      logs: input.withLogs === false ? "" : await input.forge.failedLogs(at, read.status.failed),
    };
  const merge = await input.forge.prMergeStatus(at, input.prRef);
  return merge.ok && merge.status === "conflicting"
    ? { outcome: "conflict", status: read.status }
    : { outcome: "pending", status: read.status };
};

export const countedCiChecks = (
  status: Pick<CiStatus, "checks"> | undefined,
  fallback: readonly string[] = [],
): string[] =>
  status && status.checks.length > 0 ? status.checks.map((c) => c.name) : [...fallback];

const renderFindings = (heading: string, findings: ReviewVerdict["findings"]): string =>
  findings.length > 0
    ? `\n### ${heading}\n\n${findings.map((f, i) => `${i + 1}. **[${f.severity}]** \`${f.where}\`：${f.problem}（建议：${f.fix}）`).join("\n")}\n`
    : "";
const renderBullets = (heading: string, items: readonly string[]): string =>
  items.length > 0 ? `\n### ${heading}\n\n${items.map((r) => `- ${r}`).join("\n")}\n` : "";

export const renderReviewComment = (input: {
  issueKey: string;
  ciChecks?: readonly string[] | undefined;
  ciStatus?: Pick<CiStatus, "checks"> | undefined;
  ciGreen: boolean;
  sessionId: string | null;
  verdict?: ReviewVerdict | undefined;
  rejectLimitReached?: boolean | undefined;
  systemError?: { reason: string; attempts: number } | null | undefined;
  held?: boolean | undefined;
}): string => {
  const checks = countedCiChecks(input.ciStatus, input.ciChecks);
  const ciLine = `CI（${checks.join(" / ")}）：${input.ciGreen ? "✅ 全绿" : "❌ 未确认全绿"}`;
  const sessionLine = `评审会话：\`${input.sessionId ?? "-"}\` · 依据：\`REVIEW.md\` · 工单：${input.issueKey}`;
  if (input.systemError != null)
    return `## 独立评审结论：⚠️ 评审系统故障（已升级给人，非代码问题）\n\n本次升级是**评审系统故障而非代码问题**。按 \`REVIEW.md\` 重试规则已尝试 ${input.systemError.attempts} 次仍未获得有效结论，未开启自动合并。\n\n- 原因：${input.systemError.reason}\n- ${ciLine}\n- 后续动作：未开启自动合并，工单移入 In Review 等待人工处理\n\n${sessionLine}\n`;
  if (input.verdict?.decision === "merge" && input.ciGreen)
    return `## 独立评审结论：✅ 合并（merge）\n\n${input.verdict.summary}\n${renderBullets("评审说明", input.verdict.reasons)}\n- ${ciLine}\n- 后续动作：${input.held ? "按配置不自动合并，等人合并" : "开启 GitHub 自动合并（squash）"}\n\n${sessionLine}\n`;
  if (input.verdict?.decision === "reject") {
    const nextAction = input.rejectLimitReached
      ? "未开启自动合并；已达修复轮数上限，升级给人并将工单移入 In Review"
      : "未开启自动合并；已带评审意见打回 Dev 修改，修复后将重新跑 CI 和评审";
    return `## 独立评审结论：🔁 拒绝（reject）\n\n${input.verdict.summary}\n${renderBullets("评审意见", input.verdict.reasons)}${renderFindings("问题清单", input.verdict.findings)}\n- ${ciLine}\n- 后续动作：${nextAction}\n\n${sessionLine}\n`;
  }
  const summary =
    input.verdict?.summary ??
    (input.ciGreen ? "评审要求升级给人。" : "CI 未确认全绿，不能开启自动合并。");
  const reasonsList = input.verdict?.reasons.length ? input.verdict.reasons : [summary];
  return `## 独立评审结论：👀 升级给人（escalate）\n\n${summary}\n${renderBullets("原因", reasonsList)}${input.verdict ? renderFindings("相关发现", input.verdict.findings) : ""}\n- ${ciLine}\n- 后续动作：未开启自动合并，工单移入 In Review 等待人工审阅\n\n${sessionLine}\n`;
};
