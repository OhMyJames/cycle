import type { Criterion } from "./criteria.ts";
import { formatGraphTable, type TaskGraph } from "./graph.ts";
import type { CiStatus, Forge, ReadCiStatusResult } from "./ports/forge.ts";
import type { ReviewVerdict } from "./prompts/index.ts";
import type { Issue } from "./types.ts";

export { DEFAULT_CI_CHECKS } from "./ports/forge.ts";

const firstLine = (text: string | null): string =>
  (text ?? "").split("\n").find((line) => line.trim() !== "" && !line.startsWith("$")) ?? "";

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const MAX_PR_TITLE_LENGTH = 256;

/** Strips a leading team prefix (`infra.CYC-626` -> `CYC-626`) for tracker closing keywords. */
export const shortIssueKey = (key: string): string => key.replace(/^[a-z0-9][a-z0-9-]*\./, "");

/** Whether `text` contains the exact closing keyword `Closes <key>` (not a prefix of a larger number). */
export const hasClosingKeyword = (text: string, key: string): boolean =>
  new RegExp(`(?:^|\\W)Closes ${escapeRegExp(key)}(?=$|\\W)`).test(text);

/**
 * The pull request's title. Always carries unprefixed `Closes <shortKey>` within GitHub's 256-character cap so the
 * tracker's GitHub integration moves the work item to Done when the pull request is merged.
 */
export const renderPrTitle = (issue: Pick<Issue, "key" | "title">): string => {
  const prefix = `${issue.key} `;
  const suffix = ` (Closes ${shortIssueKey(issue.key)})`;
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

/**
 * Checks that the title (within 256 chars) and the first line of the body carry unprefixed `Closes <shortKey>` before
 * opening a PR.
 */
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
  const firstBodyLine = body.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!hasClosingKeyword(firstBodyLine, closingKey))
    return { ok: false, reason: `PR 正文首行缺少关闭关键词「Closes ${closingKey}」。` };
  return { ok: true };
};

/**
 * The base of a document page's address, `<origin of planUrl>/<team>/<project>/docs`, from the `projectKey` (`infra.CYC`).
 * Null when the key has no team prefix (or the url is unusable): the address cannot be made, so none is made up.
 */
export const docsBaseOf = (planUrl: string, projectKey: string): string | null => {
  const [team, project, ...rest] = projectKey.split(".");
  if (
    team === undefined ||
    team === "" ||
    project === undefined ||
    project === "" ||
    rest.length > 0
  )
    return null;
  try {
    return `${new URL(planUrl).origin}/${encodeURIComponent(team)}/${encodeURIComponent(project)}/docs`;
  } catch {
    return null;
  }
};

/** The 「依据文档」 section of a 大档 pull request: each document's title, linked when the base is known. */
const renderDocuments = (
  documents: { id: number; title: string }[],
  docsBase: string | null,
): string =>
  documents.length === 0
    ? ""
    : `## 依据文档

${documents
  .map((d) => {
    const title = d.title.replace(/\s+/g, " ").trim();
    return docsBase === null
      ? `- ${title}`
      : `- [${title.replace(/([[\]\\])/g, "\\$1")}](${docsBase}/${d.id})`;
  })
  .join("\n")}

`;

/**
 * The pull request's text. Leads with `Closes <key>` so merging closes the work item in the tracker, followed by what
 * the change is for and whether each criterion held, so a person reads the intent and the evidence, not the diff first.
 */
export const renderPr = (input: {
  issue: Issue;
  criteria: Criterion[];
  checks: { command: string; passed: boolean }[];
  rounds: number;
  summary: string;
  sessions: { dev: string | null; qa: string | null };
  /** 大档 (CYC-454): the Intent / Spec / Design / Plan documents; omitted or empty for a small one. */
  documents?: { id: number; title: string }[];
  docsBase?: string | null;
  /** CYC-508: Level-2 Task Graph executed for this Level-1 work item, when present. */
  graph?: TaskGraph;
}): string => {
  const rows = input.criteria
    .map(
      (c) =>
        `| ${c.id} | ${c.text.replace(/\|/g, "\\|").replace(/\n/g, " ")} | ${c.verify.map((argv) => `\`${argv.join(" ")}\``).join("<br>")} | ${c.status === "passed" ? "✅ 通过" : "❌ 未通过"} | ${firstLine(c.evidence).replace(/\|/g, "\\|").slice(0, 80)} |`,
    )
    .join("\n");
  const checks = input.checks.map((c) => `- ${c.passed ? "✅" : "❌"} \`${c.command}\``).join("\n");
  const graphSection =
    input.graph === undefined
      ? ""
      : `## 执行图（Task Graph）

${formatGraphTable(input.graph, { includeCommits: true })}

`;
  return `Closes ${shortIssueKey(input.issue.key)}

## 目的

${input.issue.key} ${input.issue.title}

${renderDocuments(input.documents ?? [], input.docsBase ?? null)}${graphSection}## 这次改了什么

${input.summary.trim() === "" ? "（Dev 没有给出摘要）" : input.summary.trim()}

## 验收标准逐条核对

每一条都由自动化执行验证命令得出，不是会话自述。

| # | 标准 | 验证 | 结果 | 输出 |
|---|---|---|---|---|
${rows}

## 测试

${checks}

独立 QA 审查通过；修复轮数：${input.rounds}。

## 会话

- Dev：\`${input.sessions.dev ?? "-"}\`
- QA：\`${input.sessions.qa ?? "-"}\`

由 cloud/loop 自动生成（${input.issue.key}）。
`;
};

export type ReadCiOnceResult =
  | { outcome: "passed"; status: CiStatus }
  | { outcome: "failed"; status: CiStatus; logs: string }
  | { outcome: "pending"; status: CiStatus }
  | { outcome: "conflict"; status: CiStatus }
  | { outcome: "error"; error: string };

/**
 * Reads CI once (CYC-550): passed, failed (with the failure logs), conflict (still running, but the PR conflicts with
 * its base) or pending. The dev step and the checker both call this, so they agree on whether CI is done.
 */
export const readCiOnce = async (input: {
  prRef: string;
  requiredChecks?: readonly string[] | undefined;
  expectedHeadSha?: string | undefined;
  /** Epoch ms when waiting for this head began (e.g. `ciWait.since`), used for the post-push settle window. */
  sinceMs?: number | undefined;
  forge: Forge;
  cwd: string;
  commandTimeoutMs: number;
  /** Job links of a red attempt that was just rerun: while only these are red, the new attempt has not shown up yet. */
  staleFailedUrls?: ReadonlySet<string> | undefined;
  /** Wraps the status read, so a caller can retry a failed one (CYC-444). */
  guardRead?: (read: () => Promise<ReadCiStatusResult>) => Promise<ReadCiStatusResult>;
  /** The checker only needs to know that CI is done: it does not fetch the logs of a red run. */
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
  const stale = input.staleFailedUrls;
  const onlyOldAttempt =
    stale !== undefined &&
    read.status.state === "failed" &&
    read.status.failed.every((c) => c.detailsUrl !== null && stale.has(c.detailsUrl));
  if (read.status.state === "failed" && !onlyOldAttempt) {
    const logs =
      input.withLogs === false ? "" : await input.forge.failedLogs(at, read.status.failed);
    return { outcome: "failed", status: read.status, logs };
  }
  // GitHub runs no CI on a PR that conflicts with its base, so pending checks would never finish. UNKNOWN (not yet
  // computed) and unreadable states count as pending.
  const merge = await input.forge.prMergeStatus(at, input.prRef);
  if (merge.ok && merge.status === "conflicting") {
    return { outcome: "conflict", status: read.status };
  }
  return { outcome: "pending", status: read.status };
};

/** Names of every check counted in a `CiStatus`, falling back to `fallback` when no status was read. */
export const countedCiChecks = (
  status: Pick<CiStatus, "checks"> | undefined,
  fallback: readonly string[] = [],
): string[] =>
  status !== undefined && status.checks.length > 0
    ? status.checks.map((c) => c.name)
    : [...fallback];

/**
 * Formats the independent PR review conclusion posted as a GitHub PR comment (CYC-332).
 */
export const renderReviewComment = (input: {
  issueKey: string;
  /** Fallback check names when `ciStatus` is not given (or has no checks). */
  ciChecks?: readonly string[] | undefined;
  /** Actual CI status read for the commit; every counted check in `ciStatus.checks` is listed. */
  ciStatus?: Pick<CiStatus, "checks"> | undefined;
  ciGreen: boolean;
  sessionId: string | null;
  verdict?: ReviewVerdict | undefined;
  rejectLimitReached?: boolean | undefined;
  systemError?: { reason: string; attempts: number } | null | undefined;
  /** D4.2: the Project does not auto-merge; a merge conclusion waits for a person. */
  held?: boolean | undefined;
}): string => {
  const checks = countedCiChecks(input.ciStatus, input.ciChecks);
  const ciLine = input.ciGreen
    ? `CI（${checks.join(" / ")}）：✅ 全绿`
    : `CI（${checks.join(" / ")}）：❌ 未确认全绿`;
  const sessionLine = `评审会话：\`${input.sessionId ?? "-"}\` · 依据：\`REVIEW.md\` · 工单：${input.issueKey}`;

  if (input.systemError != null) {
    return `## 独立评审结论：⚠️ 评审系统故障（已升级给人，非代码问题）

本次升级是**评审系统故障而非代码问题**。按 \`REVIEW.md\` 重试规则已尝试 ${input.systemError.attempts} 次仍未获得有效结论，未开启自动合并。

- 原因：${input.systemError.reason}
- ${ciLine}
- 后续动作：未开启自动合并，工单移入 In Review 等待人工处理

${sessionLine}
`;
  }

  if (input.verdict?.decision === "merge" && input.ciGreen) {
    const reasons =
      input.verdict.reasons.length > 0
        ? `\n### 评审说明\n\n${input.verdict.reasons.map((r) => `- ${r}`).join("\n")}\n`
        : "";
    return `## 独立评审结论：✅ 合并（merge）

${input.verdict.summary}
${reasons}
- ${ciLine}
- 后续动作：${input.held === true ? "按配置不自动合并，等人合并" : "开启 GitHub 自动合并（squash）"}

${sessionLine}
`;
  }

  if (input.verdict?.decision === "reject") {
    const reasonsSection =
      input.verdict.reasons.length > 0
        ? `\n### 评审意见\n\n${input.verdict.reasons.map((r) => `- ${r}`).join("\n")}\n`
        : "";
    const findingsSection =
      input.verdict.findings.length > 0
        ? `\n### 问题清单\n\n${input.verdict.findings
            .map(
              (f, i) =>
                `${i + 1}. **[${f.severity}]** \`${f.where}\`：${f.problem}（建议：${f.fix}）`,
            )
            .join("\n")}\n`
        : "";
    const nextAction = input.rejectLimitReached
      ? "未开启自动合并；已达修复轮数上限，升级给人并将工单移入 In Review"
      : "未开启自动合并；已带评审意见打回 Dev 修改，修复后将重新跑 CI 和评审";
    return `## 独立评审结论：🔁 拒绝（reject）

${input.verdict.summary}
${reasonsSection}${findingsSection}
- ${ciLine}
- 后续动作：${nextAction}

${sessionLine}
`;
  }

  const summary =
    input.verdict?.summary ??
    (input.ciGreen ? "评审要求升级给人。" : "CI 未确认全绿，不能开启自动合并。");
  const reasonsList =
    input.verdict !== undefined && input.verdict.reasons.length > 0
      ? input.verdict.reasons
      : [summary];
  const findingsSection =
    input.verdict !== undefined && input.verdict.findings.length > 0
      ? `\n### 相关发现\n\n${input.verdict.findings
          .map(
            (f, i) =>
              `${i + 1}. **[${f.severity}]** \`${f.where}\`：${f.problem}（建议：${f.fix}）`,
          )
          .join("\n")}\n`
      : "";
  return `## 独立评审结论：👀 升级给人（escalate）

${summary}

### 原因

${reasonsList.map((r) => `- ${r}`).join("\n")}
${findingsSection}
- ${ciLine}
- 后续动作：未开启自动合并，工单移入 In Review 等待人工审阅

${sessionLine}
`;
};

/**
 * The repository and number of a pull request or merge request URL (D13): `github.com/<owner>/<name>/pull/<n>`, or a
 * GitLab `https://<host>/<group…>/<project>/-/merge_requests/<iid>` (groups may nest; an anchor or query is ignored).
 * Null when it is neither.
 */
export const parsePrRef = (url: string): { repo: string; pr: number } | null => {
  const github = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
  if (github !== null) return { repo: github[1] as string, pr: Number(github[2]) };
  const gitlab = /^https?:\/\/[^/]+\/(.+?)\/-\/merge_requests\/(\d+)(?=[/?#]|$)/.exec(url);
  if (gitlab !== null) return { repo: gitlab[1] as string, pr: Number(gitlab[2]) };
  return null;
};
