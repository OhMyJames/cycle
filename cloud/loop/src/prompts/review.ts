// What the PR review session is told.

import type { Criterion } from "../criteria.ts";
import type { Issue } from "../types.ts";
import { criteriaTable, diffBlock, MAX_DIFF } from "./common.ts";

/**
 * Independent PR review prompt run after a PR is open and CI has finished (CYC-332). `instructions` are the reviewer
 * Role Profile's (`cloud/loop/roles/reviewer.md`: read-only, REVIEW.md); this adds what this review is given and the
 * contract the loop reads: one of three structured `<review>` JSON conclusions (`merge`, `reject`, or `escalate`).
 */
export const reviewBrief = (
  instructions: string,
  issue: Issue,
  prUrl: string,
  criteria: Criterion[],
  diff: string,
  ciChecks: readonly string[],
  retryNote?: string,
  resolvedFiles: readonly string[] = [],
): string => `${instructions}

The pull request under review: ${prUrl} (${issue.key}: ${issue.title}).

The work item:
---
${issue.description}
---

Required CI checks that passed on this PR: ${ciChecks.length > 0 ? ciChecks.join(", ") : "(none)"}
${resolvedFiles.length > 0 ? `\nThe base branch was merged into this branch and the loop's Dev resolved conflicts in: ${resolvedFiles.join(", ")}. The merge commit is not a change of the work item: read how each of those files was resolved (both sides kept where they should be, nothing of the base or of the work item lost) and judge the merged result.\n` : ""}
The criteria, each run by the loop, with its result:
${criteriaTable(criteria, true)}

The change (git diff against the base${diff.length > MAX_DIFF ? ", cut short" : ""}):
${diffBlock(diff)}

Choose exactly ONE of the three decisions:
- "merge": every requirement in REVIEW.md is satisfied, there is no blocker or major finding, and no human judgment is needed. When CI is all green, the loop enables GitHub auto-merge (squash).
- "reject": there is at least one blocker or major issue that Dev should fix (bugs, missing tests, broken criteria, fixable AGENTS.md violations, or out-of-scope edits). The loop posts your review and sends the work item back to Dev to fix, re-run CI, and re-review. List concrete issues in "findings" and/or "reasons".
- "escalate": human judgment is required (weakened security/CI/review boundaries, irreversible data changes, unauthorized architectural/product trade-offs, business ambiguity, or risk that cannot be verified read-only). The loop moves the work item to In Review without enabling auto-merge. List concrete reasons in "reasons".
${retryNote != null && retryNote.trim() !== "" ? `\nNote from previous review attempt: ${retryNote.trim()}\n` : ""}
Before your conclusion, write a short "What I checked" list: the files you opened and the commands you ran. A "merge" decision without this list is not accepted.

End with one structured JSON block and nothing after it:
<review>
{"decision": "merge" | "reject" | "escalate", "summary": "one-sentence conclusion", "reasons": ["concrete reason 1", "..."], "findings": [{"severity": "blocker" | "major" | "minor", "where": "file or area", "problem": "what is wrong", "fix": "what to do"}]}
</review>
Choose exactly one of "merge", "reject", or "escalate"; leaving no conclusion is not allowed. Use "merge" only when every requirement in REVIEW.md is satisfied, there is no blocker or major finding, and no human judgment is needed.`;
