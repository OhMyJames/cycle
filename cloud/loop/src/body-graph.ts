// D23 N2 (spec §11): a Project may read a small work item's execution graph from the work item's own body, under
// 「## 执行图」, as a Plan document's graph is read. Kept apart from `preflight.ts`, which `graph.ts` reads.

import { parsePlanGraph } from "./graph.ts";
import { type Preflight, type PreflightConfig, preflight } from "./preflight.ts";
import type { Issue } from "./types.ts";

/**
 * The preflight, and for a dev work item of a Project that reads it, the graph in its body: checked as a Plan
 * document's would be, with the Project's own commands, and carried as `graphSpecs` (`issue_body`). A graph that
 * cannot be run sends the work item back, naming why. Off, or with no such section, it is the preflight alone.
 */
export const preflightWithBodyGraph = (issue: Issue, config: PreflightConfig): Preflight => {
  const pre = preflight(issue, config);
  if (!config.graphFromIssueBody || (pre.ok && pre.kind !== "dev")) return pre;
  // Research and design work items are not dev ones whatever the preflight said of them.
  if (config.research != null && issue.typeId === config.research.typeId) return pre;
  if (config.design != null && issue.typeId === config.design.typeId) return pre;
  const graph = parsePlanGraph(issue.description, config.verification);
  if (!graph.found) return pre;
  if (!graph.ok) {
    const reasons = graph.reasons.map((r) => `执行图：${r}`);
    return pre.ok
      ? { ok: false, reasons, codes: ["invalid_verify"] }
      : {
          ok: false,
          reasons: [...pre.reasons, ...reasons],
          codes: [...new Set([...(pre.codes ?? []), "invalid_verify" as const])],
        };
  }
  if (!pre.ok || pre.kind !== "dev") return pre;
  return { ...pre, graphSpecs: graph.specs, graphSource: "issue_body" };
};
