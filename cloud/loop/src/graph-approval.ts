// D16 (spec §7): an execution graph is shown to a person before Dev starts. The comment it is shown in, the labels
// that say where it stands, and reading what the person said. Shared by the dev flow and the operator (D17), which
// writes the graph it proposes the same way.

import type { StoreOps } from "./db/store.ts";
import { writeIntent } from "./engine/reconcile.ts";
import type { TaskGraph } from "./graph.ts";
import type { GraphApprovalConfig, Issue, IssueComment } from "./types.ts";

/** What a run waiting for the approval waits on: a signal on it (the operator's new graph) wakes it early. */
export const approvalSubject = (key: string): string => `graph-approval:${key}`;

/** How often a waiting run looks at the work item's labels again. */
export const APPROVAL_RECHECK_MS = 60_000;

/** The comment a version of the graph is shown in, one per version. */
export const approvalDedupe = (key: string, attempt: number): string =>
  `graph-approval:${key}:${attempt}`;

const cell = (text: string): string =>
  text
    .replace(/\|/g, "\\|")
    .replace(/\s*\n\s*/g, " ")
    .trim();

const commands = (verify: readonly string[]): string =>
  verify.length === 0 ? "—" : verify.map((c) => `\`${c}\``).join("<br>");

/**
 * The graph as a person approves it (D16.1): each node's title, goal, acceptance commands and dependencies. Without a
 * graph (one Dev session for the whole work item), one row stands for it, with all of its criteria (D16.3).
 */
export const approvalTable = (
  graph: TaskGraph | undefined,
  issue: Pick<Issue, "title">,
  criteria: readonly { verify: readonly (readonly string[])[] }[],
): string => {
  const rows =
    graph === undefined
      ? [
          [
            "n1",
            issue.title,
            "按工单描述完成",
            commands(criteria.flatMap((c) => c.verify.map((argv) => argv.join(" ")))),
            "—",
          ],
        ]
      : graph.nodes
          .filter((node) => node.role !== "qa")
          .map((node) => [
            node.id,
            node.title,
            node.goal,
            commands(node.verify),
            node.dependsOn.length === 0 ? "—" : node.dependsOn.join(", "),
          ]);
  return [
    "| # | 标题 | 目标 | 验收命令 | 依赖 |",
    "|---|---|---|---|---|",
    ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`),
  ].join("\n");
};

/** The comment that asks for the approval. */
export const approvalComment = (
  labels: GraphApprovalConfig,
  attempt: number,
  table: string,
  options: { byOperator?: boolean; intro?: string } = {},
): string =>
  [
    `## 执行图待批（${options.byOperator === true ? "运营 agent 调整，" : ""}第 ${attempt} 版）`,
    `批准：把标签「${labels.pending.name}」换成「${labels.approved.name}」。打回：打上「${labels.returned.name}」，并在评论里写原因。`,
    "",
    ...(options.intro !== undefined && options.intro.trim() !== ""
      ? [options.intro.trim(), ""]
      : []),
    table,
  ].join("\n");

/** The tracker writes for one version: the comment, and the pending label on with the other two off. */
export const writeApprovalRequest = (
  tx: StoreOps,
  input: {
    key: string;
    issue: Pick<Issue, "id" | "number">;
    labels: GraphApprovalConfig;
    attempt: number;
    body: string;
    nodes: number;
  },
): void => {
  const { key, issue, labels, attempt } = input;
  writeIntent(tx, {
    run: key,
    issue,
    kind: "comment",
    dedupe: approvalDedupe(key, attempt),
    payload: { body: input.body },
  });
  writeLabels(tx, key, issue, `${attempt}`, [
    [labels.pending.id, true],
    [labels.approved.id, false],
    [labels.returned.id, false],
  ]);
  tx.event(key, "graph_awaiting_approval", { nodes: input.nodes, attempt });
};

/** Label changes as intents, once each per `step`. */
export const writeLabels = (
  tx: StoreOps,
  key: string,
  issue: Pick<Issue, "id" | "number">,
  step: string,
  changes: readonly (readonly [number, boolean])[],
): void => {
  for (const [labelId, add] of changes)
    writeIntent(tx, {
      run: key,
      issue,
      kind: "label",
      dedupe: `graph-approval:${key}:${step}:label:${labelId}:${add ? "on" : "off"}`,
      payload: { labelId, add },
    });
};

/**
 * What the person wrote since the loop last wrote: the comments after the newest one the loop made (each carries a
 * `<!-- loop:` marker). Empty when they wrote nothing. Untrusted text: whoever reads it is told so.
 */
export const personSaid = (comments: readonly IssueComment[]): string => {
  const lastLoop = comments.findLastIndex((c) => c.body.includes("<!-- loop:"));
  return comments
    .slice(lastLoop + 1)
    .filter((c) => !c.body.includes("<!-- loop:"))
    .map((c) => c.body.trim())
    .filter((body) => body !== "")
    .join("\n\n");
};
