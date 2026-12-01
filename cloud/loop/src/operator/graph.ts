// D17 (spec §7.6): the operator's conclusion on an execution graph a person returned three times. `propose_graph`
// shows a new graph for the person to approve (D17.1: it still needs their approval); `ticket_unclear` stops the run
// for the person to fix the work item (D17.2). Neither moves a column itself: the run's own `graph_approval` step reads
// what was decided and carries it out (a Blocked goes through the run's Blocked path). D19: no valid conclusion, the
// run is Blocked too, with why.

import type { ProjectApi } from "../api.ts";
import type { SqliteStore } from "../db/store.ts";
import { writeIntent } from "../engine/reconcile.ts";
import { buildGraph, type TaskNode, updateGraphNode } from "../graph.ts";
import {
  approvalComment,
  approvalSubject,
  approvalTable,
  writeApprovalRequest,
} from "../graph-approval.ts";
import { applyPatch, type GraphApprovalState, type RunRecord } from "../store.ts";
import type { Config } from "../types.ts";
import type { GraphAction } from "./actions.ts";
import type { Executed } from "./execute.ts";

export type GraphExecDeps = {
  store: SqliteStore;
  project: ProjectApi;
  config: Pick<Config, "graphApproval" | "columns" | "autoLabelId">;
  now: () => Date;
};

const fail = (why: string): Executed => ({ ok: false, why });

/** The run, when it is still waiting for the operator's graph. */
const waiting = (run: RunRecord | undefined): (RunRecord & { kind: "dev" }) | undefined => {
  if (run?.kind !== "dev" || run.phase !== "graph_approval") return undefined;
  return run.dev.graphApproval?.state === "awaiting_operator" ? run : undefined;
};

/** Runs `fn` when no worker is stepping the run (the engine's lock), or at once where there is no engine to ask. */
const whenIdle = async <T>(d: GraphExecDeps, key: string, fn: () => T): Promise<T | string> => {
  if (d.project.runIfInactive === undefined) return fn();
  const outcome = await d.project.runIfInactive(key, fn);
  return outcome.status === "ok" ? outcome.value : outcome.status;
};

export const executeGraphAction = async (
  d: GraphExecDeps,
  action: GraphAction,
  diagnosis: string,
): Promise<Executed> => {
  const labels = d.config.graphApproval;
  if (labels === null) return fail("approval_off");
  const found = waiting(await d.store.load(action.run));
  if (found === undefined) return fail("bad_state");
  // Moved out of In Progress, or no longer `auto`, while the operator thought: not the loop's any more.
  const issue = await d.project.tracker.get(found.issueNumber);
  if (
    issue.columnId !== d.config.columns.inProgress ||
    !issue.labelIds.includes(d.config.autoLabelId)
  )
    return fail("moved");
  const done = await whenIdle(d, found.key, () =>
    d.store.transaction((tx) => {
      const run = waiting(tx.load(found.key));
      if (run === undefined) return "bad_state";
      const state = run.dev.graphApproval as GraphApprovalState;
      const subject = approvalSubject(run.key);
      if (action.verb === "ticket_unclear") {
        writeIntent(tx, {
          run: run.key,
          issue,
          kind: "comment",
          dedupe: `operator-unclear:${run.key}:${state.attempt}`,
          payload: {
            body: `运营 agent 判定工单本身不清，需要改工单：\n\n${action.text}${diagnosis === "" ? "" : `\n\n诊断：${diagnosis}`}`,
          },
        });
        tx.save(
          applyPatch(run, {
            dev: {
              graphApproval: {
                ...state,
                state: "to_block",
                toBlock: `运营 agent 判定工单本身不清：${action.text.slice(0, 500)}`,
              },
            },
          }),
        );
        tx.event(run.key, "operator_ticket_unclear", {});
      } else {
        const nowIso = d.now().toISOString();
        const previous = tx.loadGraph(run.key);
        const built = buildGraph(run.key, "auto_planner", action.specs, nowIso);
        const first = built.nodes[0] as TaskNode;
        const graph = updateGraphNode(
          { ...built, revision: (previous?.revision ?? 0) + 1 },
          first.id,
          { sessionId: run.devSessionId },
          nowIso,
          null,
        );
        const attempt = state.attempt + 1;
        tx.saveGraph(graph);
        tx.save(
          applyPatch(run, {
            dev: {
              activeNodeId: null,
              graphApproval: {
                ...state,
                state: "awaiting_approval",
                attempt,
                single: false,
                byOperator: true,
              },
            },
          }),
        );
        const intro = `与前 ${state.returns.length} 版的不同：${action.differences}${diagnosis === "" ? "" : `\n\n运营 agent 的诊断：${diagnosis}`}`;
        writeApprovalRequest(tx, {
          key: run.key,
          issue,
          labels,
          attempt,
          body: approvalComment(labels, attempt, approvalTable(graph, issue, []), {
            byOperator: true,
            intro,
          }),
          nodes: graph.nodes.length,
        });
        tx.event(run.key, "operator_graph_proposed", { revision: graph.revision });
      }
      // The run looks at once, not at its next recheck.
      tx.signal(`${subject}:operator:${state.attempt}`, subject, "operator");
      return "ok";
    }),
  );
  if (done !== "ok") return fail(done);
  const actionId = d.store.action(found.key, `operator_${action.verb}`, {
    actor: "operator",
    actorKind: "operator",
  });
  return { ok: true, actionId, undoable: false, detail: `${action.verb} ${found.key}` };
};

/**
 * D19: the operator gave no valid conclusion for the run (its session failed, its reply could not be read, or every
 * action was refused): the run is Blocked for a person, with why. Nothing is done when the run has moved on.
 */
export const operatorGaveNoConclusion = async (
  d: GraphExecDeps,
  key: string,
  why: string,
): Promise<void> => {
  if (waiting(await d.store.load(key)) === undefined) return;
  await whenIdle(d, key, () =>
    d.store.transaction((tx) => {
      const run = waiting(tx.load(key));
      if (run === undefined) return;
      const state = run.dev.graphApproval as GraphApprovalState;
      tx.save(
        applyPatch(run, {
          dev: {
            graphApproval: {
              ...state,
              state: "to_block",
              toBlock: `运营 agent 未给出有效结论：${why}`,
            },
          },
        }),
      );
      const subject = approvalSubject(key);
      tx.signal(`${subject}:operator-none:${state.attempt}`, subject, "operator");
    }),
  );
};
