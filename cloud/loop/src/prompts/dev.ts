// What Dev is told: the first brief, the fix rounds, a conflict, going on and a hand-over.

import type { Criterion } from "../criteria.ts";
import { formatGraphTable, type TaskGraph, type TaskNode } from "../graph.ts";
import type { Issue } from "../types.ts";
import { criteriaTable, docBlock, PROGRESS_RULE as PROGRESS } from "./common.ts";

/** Dev's way to ask a person (CYC-494): the loop does not check, count a round or let it go on until they answer. */
const QUESTION_RULE = `If, and only if, the work item does not say enough, or doing it as written would delete or change existing features or go beyond its scope, so that a person must decide: put one <question>...</question> block in your reply with the question and the options you see. Then stop; do not decide it yourself or do that thing. Do not ask about anything else.`;
const PROGRESS_RULE = `${QUESTION_RULE}\n\n${PROGRESS}`;

/** 大档 (CYC-453): the full text of the documents a session works from; absent for a small work item. */
export type DevDocs = { design: string; plan: string };
export type FullFlowTexts = DevDocs & { spec: string };

const DEV_DOCS_RULE = `- This is a 完整流程 work item: build it by the Design and the Plan above, in the order the Plan gives. If you must depart from the Plan (a step done differently, skipped, added or reordered), say what and why in the progress block, under "done" for that turn. A departure with no reason written there is a defect.`;

const devDocs = (docs: DevDocs | undefined): string =>
  docs === undefined
    ? ""
    : `\nThe work item is judged by its documents. The Design and the Plan were adopted by a person:\n${docBlock("Design", docs.design)}\n\n${docBlock("Plan", docs.plan)}\n`;

export const devBrief = (
  issue: Issue,
  criteria: Criterion[],
  docs?: DevDocs,
): string => `You are the developer for work item ${issue.key}: ${issue.title}.

Work in the current directory: it is a git worktree made for this work item. Do not leave it and do not switch worktrees. Read AGENTS.md first and follow it, including the notes it points to for the area you change.

The work item:
---
${issue.description}
---
${devDocs(docs)}
The loop will check these criteria itself by running the commands; saying they pass does not make them pass:
${criteriaTable(criteria, false)}

How to work:
- Make the change and the tests it needs. Run \`bun run check\` before you finish.
- Commit as you go (\`git add -A && git commit -m "<what and why>"\`). Do not push and do not open a pull request: the loop does that.
- If the work item cannot be done as written, say so in the progress block under "next" and stop; do not guess.${docs === undefined ? "" : `\n${DEV_DOCS_RULE}`}

${PROGRESS_RULE}`;

export const fixBrief = (
  round: number,
  findings: string,
): string => `The checks did not pass (fix round ${round}). Fix what is listed, run \`bun run check\`, commit, and report.

${findings}

${PROGRESS_RULE}`;

/** CYC-467: a person edited the work item while it was blocked; said before whatever the turn is about. */
export const bodyChangedNotice = (
  issue: Issue,
  criteria: Criterion[],
): string => `A person edited ${issue.key} after it was blocked. What you concluded before may no longer hold: judge the work by the work item as it is now, not by what it said then. The work item now:
---
${issue.description}
---

The acceptance criteria, read again from it:
${criteriaTable(criteria, false)}

`;

export const conflictBrief = (
  issue: Issue,
  baseRef: string,
  files: string[],
  theirCommits: string[],
): string => `The loop merged ${baseRef} into this branch and the merge stopped on a conflict. It is left open in the worktree for you to resolve. Work item ${issue.key}: ${issue.title}.

The work item, so you know what this branch is for:
---
${issue.description}
---

Conflicted files:
${files.map((f) => `- ${f}`).join("\n")}

What changed on ${baseRef} in those files (commit titles):
${theirCommits.length > 0 ? theirCommits.map((c) => `- ${c}`).join("\n") : "- (none found)"}

How to work:
- Resolve each conflicted file so that the intent of both sides is kept: this work item's goal and what ${baseRef} changed. Remove every conflict marker.
- Do not run \`git merge --abort\`, do not rebase, and do not push: the loop pushes.
- Finish the merge with a merge commit (\`git add\` the files, then \`git commit --no-edit\`).
- Run \`bun run check\` before you finish.
- If you cannot resolve it, say so in the progress block under "next" and stop; do not guess.

${PROGRESS_RULE}`;

export const continueBrief = (issue: Issue, resumedByPerson: boolean): string => `${
  resumedByPerson
    ? `A person looked at ${issue.key} and put it back: what they said is in this conversation. The work item may have changed; here it is now:\n---\n${issue.description}\n---\n`
    : `The loop was restarted. Carry on with ${issue.key}.\n`
}
${resumedByPerson ? "First read the latest comments and the body of the work item: the answer to your question is there.\n" : ""}Look at \`git log\` and \`git status\` to see where the work is, finish what is left, run \`bun run check\`, commit, and report.

${PROGRESS_RULE}`;

/** For a new session that takes over from one that could not be continued. */
export const handoffBrief = (
  issue: Issue,
  criteria: Criterion[],
  progress: string,
  gitLog: string,
  findings?: string | null,
  docs?: DevDocs,
): string => `You take over work item ${issue.key}: ${issue.title}. The developer before you could not be continued. Work in the current directory (a git worktree that already holds their commits). Read AGENTS.md first.

The work item:
---
${issue.description}
---
${devDocs(docs)}${docs === undefined ? "" : `${DEV_DOCS_RULE}\n`}
Criteria and where they stand:
${criteriaTable(criteria, true)}

What the developer reported so far:
${progress.trim() === "" ? "(nothing)" : progress.trim().slice(docs === undefined ? -6000 : -20000)}

Commits so far:
${gitLog.trim() === "" ? "(none)" : gitLog.trim()}${
  findings != null && findings.trim() !== ""
    ? `\n\nLatest findings to fix:\n${findings.trim()}`
    : ""
}

Finish what is left, run \`bun run check\`, commit (do not push), and report.

${PROGRESS_RULE}`;

/** Longest research report a Dev node's prompt (or whole-item QA's) carries; longer ones are cut and say where the rest is. */
export const MAX_NODE_REPORT = 12_000;

/** A research node's full report for a prompt, cut to `MAX_NODE_REPORT` with a note of where the whole report is. */
export const nodeReportBlock = (n: TaskNode): string => {
  const report = n.report ?? "";
  const body =
    report.length > MAX_NODE_REPORT
      ? `${report.slice(0, MAX_NODE_REPORT)}\n\n(报告已截断，全文见执行图节点 ${n.id})`
      : report;
  return `Research report of node \`${n.id}\` (${n.title}):\n<<<\n${body}\n>>>`;
};

const nodeSection = (graph: TaskGraph, node: TaskNode, gitLog: string): string => {
  const upstream = node.dependsOn
    .map((depId) => graph.nodes.find((n) => n.id === depId))
    .filter((n): n is TaskNode => n !== undefined)
    .map(
      (n) =>
        `- \`${n.id}\` (${n.title}): commit ${n.commitSha ? `\`${n.commitSha.slice(0, 8)}\`` : "none"}${n.summary ? ` — ${n.summary.replace(/\n/g, " ").slice(0, 240)}` : ""}`,
    );
  const reports = node.dependsOn
    .map((depId) => graph.nodes.find((n) => n.id === depId))
    .filter((n): n is TaskNode => n !== undefined && n.role === "research" && n.report !== null)
    .map(nodeReportBlock);
  return `Task Graph (${graph.nodes.filter((n) => n.status === "passed" || n.status === "skipped").length}/${graph.nodes.length} completed):
${formatGraphTable(graph)}

${upstream.length > 0 ? `Upstream dependencies already committed on this branch:\n${upstream.join("\n")}\n\n` : ""}${reports.length > 0 ? `Research done for this node (use its findings; it was read-only and changed no code):\n${reports.join("\n\n")}\n\n` : ""}Commits already on this branch:
${gitLog.trim() === "" ? "(none)" : gitLog.trim()}

Your assigned Level-2 Task Node — \`${node.id}\` (${node.origin}): ${node.title}
Goal:
${node.goal}
${node.filesHint.length > 0 ? `\nSuggested files/directories:\n${node.filesHint.map((f) => `- \`${f}\``).join("\n")}\n` : ""}
Node verification commands (the loop runs these after your turn; saying they pass does not make them pass):
${node.verify.map((cmd) => `- \`${cmd}\``).join("\n")}`;
};

/** CYC-508: first Dev turn for one Level-2 Task Node in its own fresh session on the shared worktree. */
export const nodeDevBrief = (
  issue: Issue,
  graph: TaskGraph,
  node: TaskNode,
  gitLog: string,
  docs?: { spec?: string; design?: string },
): string => `You are the developer executing Task Node \`${node.id}\` (${node.title}) for Level-1 work item ${issue.key}: ${issue.title}.

Work in the current directory: it is the shared git worktree for ${issue.key}. Do not leave it and do not switch worktrees. Read AGENTS.md first and follow it. Stay focused on THIS node's goal—do not implement unrelated downstream nodes, and inspect upstream commits on this branch directly rather than guessing.

Level-1 work item:
---
${issue.description}
---
${docs?.spec ? `\nAdopted Spec:\n${docBlock("Spec", docs.spec)}\n` : ""}${docs?.design ? `\nAdopted Design (contracts you must follow):\n${docBlock("Design", docs.design)}\n` : ""}
${nodeSection(graph, node, gitLog)}

How to work:
- Implement this node's goal and its tests cleanly on top of the current branch HEAD.
- Run this node's verification commands before finishing.
- Commit as you go (\`git add -A && git commit -m "<what and why>"\`). Do not push and do not open a pull request: the loop handles delivery once every node and whole-item QA pass.
- If a contract in Design or an upstream commit conflicts with this node so a person must decide, use <question>...</question> and stop.

${PROGRESS_RULE}`;

/** CYC-508: local fix turn for a Task Node whose node-local verification commands failed. */
export const WHOLE_VERIFY_MARKER = "[整单验收失败]";

export const nodeFixBrief = (node: TaskNode, round: number, error: string): string => {
  const nodeCommands = `Node verification commands:
${node.verify.map((cmd) => `- \`${cmd}\``).join("\n")}`;
  if (error.startsWith(WHOLE_VERIFY_MARKER))
    return `Node \`${node.id}\` (${node.title}) passed its own checks, but the whole-item acceptance (the gates for the changed files and the ticket's acceptance criteria) did not pass (fix round ${round}). Fix what is listed in this same session, re-run the failing command(s) shown below, then the node's verification commands, commit, and report.

${error.slice(WHOLE_VERIFY_MARKER.length).trim()}

${nodeCommands}

${PROGRESS_RULE}`;
  return `Node \`${node.id}\` (${node.title}) verification failed (node fix round ${round}). Fix what is listed, re-run the node's verification commands, commit, and report.

${error}

${nodeCommands}

${PROGRESS_RULE}`;
};

/** CYC-508: handoff to a fresh session when a node's Dev session was lost mid-node. */
export const nodeHandoffBrief = (
  issue: Issue,
  graph: TaskGraph,
  node: TaskNode,
  gitLog: string,
  docs?: { spec?: string; design?: string },
): string => `You take over Task Node \`${node.id}\` (${node.title}) for ${issue.key}: ${issue.title}. The previous session for this node could not be continued. Work in the current directory (the shared worktree already holding prior commits). Read AGENTS.md first.

${nodeSection(graph, node, gitLog)}
${docs?.spec ? `\nAdopted Spec:\n${docBlock("Spec", docs.spec)}\n` : ""}${docs?.design ? `\nAdopted Design:\n${docBlock("Design", docs.design)}\n` : ""}${node.lastError ? `\nLatest verification error for this node:\n${node.lastError}\n` : ""}
Finish this node, run its verification commands, commit (do not push), and report.

${PROGRESS_RULE}`;
