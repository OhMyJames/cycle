// D16 (spec §7): the execution graph waits for a person's approval in the tracker before Dev starts. `graph_plan`
// makes the graph and asks; `graph_approval` waits, reads the labels and acts: approved, back to `graph_plan`, which
// runs the graph it kept; returned, a new graph is planned (D16.2) or, the third time, the operator is asked (D17).
// While it waits nothing runs, no person is counted as having stepped in, and the worker is free for other work.

import type { CriteriaBook } from "../../criteria.ts";
import { Blocked, branchOf, NetworkWait, type StepResult, tail } from "../../engine/flow.ts";
import { recordHeartbeat } from "../../engine/heartbeat.ts";
import { writeIntent } from "../../engine/reconcile.ts";
import { buildGraph, type TaskGraph, type TaskNode, updateGraphNode } from "../../graph.ts";
import {
  APPROVAL_RECHECK_MS,
  approvalComment,
  approvalSubject,
  approvalTable,
  personSaid,
  writeApprovalRequest,
  writeLabels,
} from "../../graph-approval.ts";
import { checkPlannerReply, PLANNER_MAX_TURNS } from "../../graph-plan.ts";
import {
  graphPlannerFixBrief,
  graphPlannerReplanBrief,
  REPLAN_MIN_NODES,
} from "../../prompts/index.ts";
import { sessionAgent } from "../../roles.ts";
import type { GraphApprovalState } from "../../store.ts";
import type { GraphApprovalConfig, Issue } from "../../types.ts";
import type { DevRun, FlowHost, Save } from "./context.ts";

/** D17: the returns after which the operator is asked instead of the planner. */
export const MAX_RETURNS = 3;

const labelsOf = (h: FlowHost): GraphApprovalConfig => {
  const labels = h.d.config.graphApproval;
  if (labels === null) throw new Error("graph approval is off");
  return labels;
};

/** The run waits for the person (no deadline: never stuck) until its recheck time or a signal on its subject. */
export const waitForApproval = (h: FlowHost, run: DevRun): StepResult => {
  const { store, clock } = h.d;
  const at = new Date(clock.now().getTime() + APPROVAL_RECHECK_MS).toISOString();
  store.transaction((tx) => tx.wait(run.key, approvalSubject(run.key), at));
  recordHeartbeat(store, run.key, { phase: "graph_approval", waitingOn: "person", deadline: null });
  return { status: "waiting", key: run.key, on: "person" };
};

/**
 * Shows a version of the graph (or, with none, the one-node table: D16.3) and waits. The graph is kept, so the
 * approval runs exactly what was shown.
 */
export async function requestApproval(
  h: FlowHost,
  run: DevRun,
  issue: Issue,
  book: CriteriaBook | undefined,
  graph: TaskGraph | undefined,
  save: Save,
  returns: GraphApprovalState["returns"],
): Promise<StepResult> {
  const labels = labelsOf(h);
  const attempt = (run.dev.graphApproval?.attempt ?? 0) + 1;
  const table = approvalTable(graph, issue, book?.items ?? []);
  await save(
    {
      phase: "graph_approval",
      dev: {
        activeNodeId: null,
        graphApproval: {
          state: "awaiting_approval",
          attempt,
          returns,
          single: graph === undefined,
          byOperator: false,
        },
      },
    },
    (tx) => {
      if (graph !== undefined) tx.saveGraph(graph);
      writeApprovalRequest(tx, {
        key: run.key,
        issue,
        labels,
        attempt,
        body: approvalComment(labels, attempt, table),
        nodes: graph?.nodes.length ?? 1,
      });
    },
  );
  return waitForApproval(h, run);
}

/** `graph_approval`: what the person did with the graph, read from the work item's labels. */
export async function approvalStep(
  h: FlowHost,
  run: DevRun,
  issue: Issue,
  book: CriteriaBook,
  save: Save,
): Promise<StepResult | undefined> {
  const { store } = h.d;
  const labels = labelsOf(h);
  const state = run.dev.graphApproval ?? null;
  if (state === null || state.state === "approved") {
    await save({ phase: "graph_plan" });
    return undefined;
  }
  // D17.2 / D19: the operator decided the run cannot go on; the run's own Blocked carries it out.
  if (state.state === "to_block") throw new Blocked(state.toBlock ?? "运营 agent 未给出有效结论");
  // D17: the operator has the graph; until it answers there is nothing for the person to approve.
  if (state.state === "awaiting_operator") return waitForApproval(h, run);
  // A label the loop has not yet put on or taken off would be read wrong: look again once it is written.
  const writing = store.transaction((tx) =>
    tx.pendingIntents().some((i) => i.runKey === run.key && i.kind === "label"),
  );
  if (writing) return waitForApproval(h, run);
  if (issue.labelIds.includes(labels.returned.id))
    return returned(h, run, issue, book, save, state);
  if (!issue.labelIds.includes(labels.approved.id)) return waitForApproval(h, run);
  await save(
    { phase: "graph_plan", dev: { graphApproval: { ...state, state: "approved" } } },
    (tx) => {
      writeLabels(tx, run.key, issue, `${state.attempt}:approved`, [[labels.pending.id, false]]);
      tx.event(run.key, "graph_approved", { attempt: state.attempt });
    },
  );
  return undefined;
}

/** The person returned the graph (D16.2): plan again, hand it to the operator (D17), or stop (D18 N5, D17.3). */
async function returned(
  h: FlowHost,
  run: DevRun,
  issue: Issue,
  book: CriteriaBook,
  save: Save,
  state: GraphApprovalState,
): Promise<StepResult | undefined> {
  const { store, tracker } = h.d;
  const labels = labelsOf(h);
  const said = personSaid(await tracker.listComments(issue)) || "（未写原因）";
  const graph = await store.loadGraph(run.key);
  const fromDoc = graph?.source === "plan_doc" && !state.single;
  // A Plan document's graph is the person's own: it is not replanned and not counted (D18 N5).
  const returns = fromDoc
    ? state.returns
    : [...state.returns, { reason: said, table: approvalTable(graph, issue, book.items) }];
  const limit = !fromDoc && !state.byOperator && returns.length >= MAX_RETURNS;
  await save(
    {
      dev: {
        graphApproval: {
          ...state,
          returns,
          ...(limit ? { state: "awaiting_operator" as const } : {}),
        },
      },
    },
    (tx) => {
      writeLabels(tx, run.key, issue, `${state.attempt}:returned:${returns.length}`, [
        [labels.returned.id, false],
        ...(limit ? ([[labels.pending.id, false]] as const) : []),
      ]);
      tx.event(run.key, "graph_returned", { attempt: state.attempt, returns: returns.length });
      if (limit) {
        writeIntent(tx, {
          run: run.key,
          issue,
          kind: "comment",
          dedupe: `graph-return-limit:${run.key}:${state.attempt}`,
          payload: { body: `执行图已打回 ${MAX_RETURNS} 次，交给运营 agent 诊断。` },
        });
        tx.event(run.key, "graph_return_limit", { returns: returns.length });
      }
    },
  );
  if (fromDoc)
    throw new Blocked(`执行图来自 Plan 文档，被打回：${said}。请改 Plan 文档后把工单放回 Todo`);
  if (state.byOperator) throw new Blocked(`运营 agent 调整后的执行图仍被打回：${said}`);
  if (limit) return waitForApproval(h, run);
  const replanned = await replan(h, run, issue, graph, said, returns.at(-1)?.table ?? "");
  if ("graph" in replanned)
    return requestApproval(
      h,
      asReturned(run, returns),
      issue,
      book,
      replanned.graph,
      save,
      returns,
    );
  // No graph came of it: the version shown stays up, the person may return it again or approve it.
  await save({}, (tx) =>
    writeIntent(tx, {
      run: run.key,
      issue,
      kind: "comment",
      dedupe: `graph-replan-failed:${run.key}:${state.attempt}:${returns.length}`,
      payload: {
        body: `按打回意见重新规划执行图没有成功（${tail(replanned.failure, 300)}），仍展示第 ${state.attempt} 版。可以再次打回，或批准这一版。`,
      },
    }),
  );
  return waitForApproval(h, run);
}

const asReturned = (run: DevRun, returns: GraphApprovalState["returns"]): DevRun => ({
  ...run,
  dev: {
    ...run.dev,
    graphApproval: { ...(run.dev.graphApproval as GraphApprovalState), returns },
  },
});

/** A read-only planner session makes a new graph of 1–4 nodes from the work item, the graph and what the person said. */
async function replan(
  h: FlowHost,
  run: DevRun,
  issue: Issue,
  previous: TaskGraph | undefined,
  said: string,
  table: string,
): Promise<{ graph: TaskGraph } | { failure: string }> {
  const { config, store, clock } = h.d;
  const worktree = h.need(run.worktree ?? undefined);
  let failure = "";
  let turns = 0;
  try {
    const created = await h.d.sessions.create({
      role: "graph_planner",
      run: run.key,
      ...sessionAgent(config, "graph_planner"),
      title: `[${run.key}] Graph Planner`,
      cwd: config.repoRoot,
      worktree: { base: config.baseRef, name: branchOf(issue.number) },
    });
    let prompt = graphPlannerReplanBrief(
      config.roles.graph_planner.instructions,
      issue,
      table,
      said,
    );
    while (turns < PLANNER_MAX_TURNS) {
      turns++;
      const result = await h.turn(run.key, created.sessionId, prompt, {
        role: "graph_planner",
        worktree,
        timeoutMs: config.turnTimeoutMs,
      });
      await store.event(run.key, "graph_planner_turn", { turn: turns, stop: result.stopReason });
      if (result.timedOut || result.stopReason !== "end_turn") {
        failure = `planner turn ended abnormally (${result.timedOut ? "timeout" : result.stopReason})`;
        break;
      }
      const checked = await checkPlannerReply(
        result.text,
        worktree,
        config.verification,
        REPLAN_MIN_NODES,
      );
      if (checked.ok) {
        const nowIso = clock.now().toISOString();
        const built = buildGraph(run.key, "auto_planner", checked.specs, nowIso);
        const first = built.nodes[0] as TaskNode;
        // The first node goes on in the Dev session the claim made, as a first plan's does.
        const graph = updateGraphNode(
          { ...built, revision: (previous?.revision ?? 0) + 1 },
          first.id,
          { sessionId: run.devSessionId },
          nowIso,
          null,
        );
        await store.event(run.key, "graph_replanned", { nodes: graph.nodes.length, turns });
        return { graph };
      }
      failure = checked.reasons.join(" | ");
      prompt = graphPlannerFixBrief(
        checked.reasons,
        turns + 1,
        PLANNER_MAX_TURNS,
        REPLAN_MIN_NODES,
      );
    }
  } catch (error) {
    if (error instanceof NetworkWait) throw error;
    failure = `planner failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  await store.event(run.key, "graph_replan_failed", { reason: tail(failure, 400), turns });
  return { failure };
}
