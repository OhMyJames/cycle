// What independent QA is told.

import type { Criterion } from "../criteria.ts";
import { formatGraphTable, type TaskGraph } from "../graph.ts";
import { formatUnexpectedFilesNotice } from "../hygiene.ts";
import type { Issue } from "../types.ts";
import { criteriaTable, diffBlock, docBlock, MAX_DIFF } from "./common.ts";
import { type FullFlowTexts, nodeReportBlock } from "./dev.ts";

/** The reports of the graph's research nodes: what the Dev nodes were told, so QA can judge the change by it. */
const researchReports = (graph: TaskGraph | undefined): string => {
  const nodes = (graph?.nodes ?? []).filter((n) => n.role === "research" && n.report !== null);
  return nodes.length === 0
    ? ""
    : `\nThe graph's read-only research nodes reported the following; the Dev nodes were told it:\n${nodes.map(nodeReportBlock).join("\n\n")}\n\n`;
};

export const qaBrief = (
  instructions: string,
  issue: Issue,
  criteria: Criterion[],
  diff: string,
  checks: string,
  conflictFiles: string[] = [],
  docs?: FullFlowTexts,
  graph?: TaskGraph,
  previousReport?: string,
  unexpectedFiles: readonly string[] = [],
): string => `${instructions}

Your work item: ${issue.key}: ${issue.title}.

The work item:
---
${issue.description}
---
${
  docs === undefined
    ? ""
    : `\nThis is a 完整流程 work item. A person adopted these documents; judge the change against them, not only the description:\n${docBlock("Spec", docs.spec)}\n\n${docBlock("Design", docs.design)}\n\n${docBlock("Plan", docs.plan)}\n\nReport every place where the change departs from the Plan (a step not done, done differently, added, or out of order) as a finding, even when the code works. You are not told why the developer departed: judge by effect. A departure that changes behavior the Spec or Design asks for, or leaves a Plan step undone, is "major"; one that reaches the same result by another way is "minor". Also check it still follows the Design and meets the Spec.\n`
}${
  graph === undefined
    ? ""
    : `\nExecution Task Graph (executed sequentially on this branch; verify that all nodes fit together with no integration gaps):\n${formatGraphTable(graph, { includeCommits: true })}\n`
}
${researchReports(graph)}${
  previousReport === undefined
    ? ""
    : `An earlier independent review of this work item reported the following. Confirm for yourself whether each problem is now solved, and report any that is not:\n---\n${previousReport}\n---\n\n`
}The loop ran these checks, and these are their results:
${checks}

The criteria, each run by the loop, with its result:
${criteriaTable(criteria, true)}

${
  conflictFiles.length > 0
    ? `The branch merged the base after a merge conflict, which the developer resolved by hand in these files. Look at them with care: the resolution must keep the intent of both sides.\n${conflictFiles.map((f) => `- ${f}`).join("\n")}\n\n`
    : ""
}${formatUnexpectedFilesNotice(unexpectedFiles)}The change (git diff against the base${diff.length > MAX_DIFF ? ", cut short" : ""}):
${diffBlock(diff)}

Before the verdict, write a short "What I checked" list: the files you opened and the commands you ran. A verdict with no such list is not accepted.

End with one block and nothing after it:
<verdict>
{"pass": true or false, "findings": [{"severity": "blocker" | "major" | "minor", "where": "file or area", "problem": "what is wrong", "fix": "what to do"}]}
</verdict>
"pass": true only when there is no blocker or major finding.`;
