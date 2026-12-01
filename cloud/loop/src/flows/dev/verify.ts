import type { CriteriaBook } from "../../criteria.ts";
import type { Issue } from "../../types.ts";
import { gateCommands } from "../../verify-rules.ts";
import type { DevRun, FlowHost, Save } from "./context.ts";
import { nodeVerify, reopenLastDevNode } from "./graph.ts";
import { nextRound } from "./qa.ts";
import { runWholeVerify } from "./whole-verify.ts";

export async function verify(
  h: FlowHost,
  run: DevRun,
  issue: Issue,
  book: CriteriaBook,
  save: Save,
): Promise<void> {
  if (run.dev.activeNodeId != null) {
    // A QA node that is still open means a run going on from `qa`: only a Dev node has node-local checks.
    const graph = await h.d.store.loadGraph(run.key);
    const active = graph?.nodes.find((n) => n.id === run.dev.activeNodeId);
    if (active === undefined || active.role === "dev") {
      await nodeVerify(h, run, issue, book, save);
      return;
    }
  }
  const whole = await runWholeVerify(h, run, book, save);
  if (!whole.ok) {
    const failures = whole.failures;
    if (await reopenLastDevNode(h, run, issue, failures, save)) return;
    const failedVerify = book.items
      .filter((c) => c.status === "failed")
      .flatMap((c) => c.verify.map((argv) => argv.join(" ")));
    await nextRound(h, run, issue, failures.join("\n\n"), save, "dev", {
      fixTitle: "修复整单验收失败",
      fixVerify: failedVerify.length > 0 ? failedVerify : gateCommands(h.d.config.verification),
      stage: "verify",
      failureEntries: failures,
    });
    return;
  }
  // The person's edit has been judged by the checks: a later fix turn need not be told of it again.
  await save({ phase: "qa", dev: { bodyChanged: false } });
}
