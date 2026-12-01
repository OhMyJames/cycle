// Level-2 Task Graph execution steps inside `devFlow` (CYC-508).
//
// Each Task Node runs in its own fresh Dev session on the Level-1 work item's shared worktree and branch, verifies
// its node-local commands, and commits a checkpoint on pass. Whole-item verify/QA/CI/review failures append a new
// `fix-<n>` node (origin: "fix") at the end of the graph while keeping completed nodes monotonic.

import type { CriteriaBook } from "../../criteria.ts";
import { parseVerify, verifyOutcome, withStrict } from "../../criteria.ts";
import type { StoreOps } from "../../db/store.ts";
import {
  Blocked,
  branchOf,
  head,
  judgeFixRound,
  NetworkWait,
  type StepResult,
  tail,
} from "../../engine/flow.ts";
import { writeIntent } from "../../engine/reconcile.ts";
import { summarizeFailure } from "../../failure.ts";
import {
  appendFixNode,
  buildGraph,
  collectUpstreamInputs,
  formatGraphTable,
  isGraphComplete,
  nextReadyNode,
  parsePlanGraph,
  type TaskGraph,
  type TaskNode,
  type TaskNodeSpec,
  updateGraphNode,
} from "../../graph.ts";
import { checkPlannerReply, PLANNER_MAX_TURNS, routeSmallItem } from "../../graph-plan.ts";
import { markDelivered, NOTE_EVENTS, notesPrompt, pendingNotes } from "../../operator/notes.ts";
import { WHOLE_VERIFY_MARKER } from "../../prompts/dev.ts";
import {
  bodyChangedNotice,
  continueBrief,
  graphPlannerBrief,
  graphPlannerFixBrief,
  nodeDevBrief,
  nodeFixBrief,
  nodeHandoffBrief,
  nodeResearchBrief,
  nodeResearchFixBrief,
  parseProgress,
  parseQuestion,
} from "../../prompts/index.ts";
import { sessionAgent } from "../../roles.ts";
import { findSecrets } from "../../secrets.ts";
import type { RunPatch } from "../../store.ts";
import { type Issue, SessionLost, type TurnResult } from "../../types.ts";
import { gateCommands } from "../../verify-rules.ts";
import { checkResearch, parseResearch } from "../research/output.ts";
import { clipFailureEntries, recordRoundWarn } from "../rounds.ts";
import { requestApproval } from "./approval.ts";
import { type DevRun, type FlowHost, type Save, where } from "./context.ts";
import { docTexts } from "./docs.ts";
import { restoreNodeModules } from "./node-modules.ts";
import { verificationPass } from "./verification.ts";
import { runWholeVerify } from "./whole-verify.ts";

/** Queues a one-way, idempotent summary comment on the Level-1 tracker issue when a multi-node graph begins. */
export const postGraphReadyComment = (
  tx: StoreOps,
  run: Pick<DevRun, "key">,
  issue: Issue,
  graph: TaskGraph,
): void => {
  if (graph.nodes.length <= 1) return;
  writeIntent(tx, {
    run: run.key,
    issue,
    kind: "comment",
    dedupe: `graph:${run.key}:plan:${graph.revision}`,
    payload: {
      body: `Loop 已按执行图（${graph.nodes.length} 个二级节点）开始执行：\n\n${formatGraphTable(graph)}`,
    },
  });
};

/** Ensures a Dev session exists for `node` on the shared worktree, creating a fresh one when entering a new node. */
const ensureNodeSession = async (
  h: FlowHost,
  run: DevRun,
  issue: Issue,
  graph: TaskGraph,
  node: TaskNode,
  save: Save,
): Promise<{ graph: TaskGraph; node: TaskNode; sessionId: string }> => {
  if (node.sessionId !== null) return { graph, node, sessionId: node.sessionId };
  const { config } = h.d;
  const role = node.role === "research" || node.role === "design" ? "research" : "dev";
  const created = await h.d.sessions.create({
    role,
    run: run.key,
    ...sessionAgent(config, role),
    title: `[${run.key} · ${node.id}] ${node.role === "research" ? "Research" : node.role === "design" ? "Design" : "Dev"}`,
    cwd: config.repoRoot,
    worktree: { base: config.baseRef, name: branchOf(issue.number) },
  });
  const nowIso = h.d.clock.now().toISOString();
  const nextGraph = updateGraphNode(
    graph,
    node.id,
    {
      status: "running",
      sessionId: created.sessionId,
      startedAt: node.startedAt ?? nowIso,
      inputs: collectUpstreamInputs(graph, node.dependsOn),
    },
    nowIso,
    node.id,
  );
  await save({ devSessionId: created.sessionId, dev: { activeNodeId: node.id } }, (tx) => {
    tx.saveGraph(nextGraph);
    tx.event(run.key, "graph_node_started", {
      nodeId: node.id,
      origin: node.origin,
      position: node.position,
    });
  });
  const nextNode = nextGraph.nodes.find((n) => n.id === node.id) as TaskNode;
  return { graph: nextGraph, node: nextNode, sessionId: created.sessionId };
};

/**
 * 小档 sizing (CYC-509): a simple Bug or a one-package Feature with few criteria goes straight to one node; anything
 * else gets a read-only planner session that must return 2–4 valid nodes. Returns the new graph (first node still
 * `pending`, reusing the claim's Dev session), or undefined for the single-node path. Never blocks the run.
 */
async function sizeSmallItem(
  h: FlowHost,
  run: DevRun,
  issue: Issue,
): Promise<TaskGraph | undefined> {
  const { config, store, clock } = h.d;
  const route = routeSmallItem(issue, config);
  if (route.route === "single") {
    await store.event(run.key, "graph_plan_single", { reason: route.reason });
    return undefined;
  }
  const worktree = h.need(run.worktree ?? undefined);
  let specs: TaskNodeSpec[] | undefined;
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
    let prompt = graphPlannerBrief(config.roles.graph_planner.instructions, issue);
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
      const checked = await checkPlannerReply(result.text, worktree, config.verification);
      if (checked.ok) {
        specs = checked.specs;
        break;
      }
      failure = checked.reasons.join(" | ");
      prompt = graphPlannerFixBrief(checked.reasons, turns + 1, PLANNER_MAX_TURNS);
    }
  } catch (error) {
    if (error instanceof NetworkWait) throw error;
    failure = `planner failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (specs === undefined) {
    await store.event(run.key, "graph_plan_fallback", {
      reason: tail(failure, 400),
      turns,
      criteria: route.criteria,
      packages: route.packages,
    });
    return undefined;
  }
  const nowIso = clock.now().toISOString();
  const built = buildGraph(run.key, "auto_planner", specs, nowIso);
  const first = built.nodes[0] as TaskNode;
  // The first node continues in the Dev session the claim already made on this worktree.
  const planned = updateGraphNode(built, first.id, { sessionId: run.devSessionId }, nowIso, null);
  await store.event(run.key, "graph_plan_auto", {
    nodes: planned.nodes.length,
    turns,
    criteria: route.criteria,
    packages: route.packages,
  });
  return planned;
}

/**
 * `graph_plan` phase: loads (or initializes from Plan docs) the run's Task Graph and advances to the first ready
 * node, or directly to whole-item `verify` if every node is already complete.
 */
export async function graphPlan(
  h: FlowHost,
  run: DevRun,
  issue: Issue,
  save: Save,
  book?: CriteriaBook,
): Promise<StepResult | undefined> {
  const { store, clock } = h.d;
  // D16: with approval on, a graph runs only once a person approved it; the one approved is the one kept.
  const approval = h.d.config.graphApproval !== null ? (run.dev.graphApproval ?? null) : null;
  const gated = h.d.config.graphApproval !== null && approval?.state !== "approved";
  if (approval?.state === "approved" && approval.single) {
    await save({ phase: "dev", dev: { activeNodeId: null } });
    return undefined;
  }
  let graph = await store.loadGraph(run.key);
  if (graph === undefined && run.dev.fullFlowDocs.length > 0) {
    const texts = await docTexts(h, run, issue, ["Plan"]);
    const parsed =
      texts !== undefined
        ? parsePlanGraph(texts.plan, h.d.config.verification)
        : { found: false as const };
    if (parsed.found && parsed.ok) {
      graph = buildGraph(run.key, "plan_doc", parsed.specs, clock.now().toISOString());
    }
  }
  if (graph === undefined && run.dev.fullFlowDocs.length === 0) {
    graph = await sizeSmallItem(h, run, issue);
  }
  // Entering `graph_plan` begins the count of returns again (D20).
  if (gated) return requestApproval(h, run, issue, book, graph, save, []);
  if (graph === undefined) {
    await save({ phase: "dev", dev: { activeNodeId: null } });
    return undefined;
  }
  if (isGraphComplete(graph)) {
    const doneGraph: TaskGraph = {
      ...graph,
      currentNodeId: null,
      updatedAt: clock.now().toISOString(),
    };
    await save({ phase: "verify", dev: { activeNodeId: null } }, (tx) => {
      tx.saveGraph(doneGraph);
    });
    return undefined;
  }
  const active =
    graph.currentNodeId !== null
      ? graph.nodes.find(
          (n) =>
            n.id === graph.currentNodeId &&
            (n.status === "running" || n.status === "blocked" || n.status === "pending"),
        )
      : undefined;
  const target = active ?? nextReadyNode(graph);
  if (target === undefined) {
    throw new Blocked("执行图没有可执行的就绪节点，请检查节点依赖或状态。");
  }
  const nowIso = clock.now().toISOString();
  const nextGraph = updateGraphNode(
    graph,
    target.id,
    { status: "running", startedAt: target.startedAt ?? nowIso },
    nowIso,
    target.id,
  );
  // A QA node (retried from the graph UI) is executed by the QA phase, never by a Dev session.
  await save(
    { phase: target.role === "qa" ? "qa" : "dev", dev: { activeNodeId: target.id } },
    (tx) => {
      tx.saveGraph(nextGraph);
      // The approval comment already showed it (D16, spec §7.4).
      if (approval === null) postGraphReadyComment(tx, run, issue, nextGraph);
    },
  );
  return undefined;
}

/**
 * Executes one Dev turn for the currently active Level-2 Task Node in its own fresh session on the shared worktree.
 */
export async function nodeDev(
  h: FlowHost,
  run: DevRun,
  issue: Issue,
  book: CriteriaBook,
  byPerson: boolean,
  save: Save,
): Promise<void> {
  const { config, store, clock } = h.d;
  const worktree = h.need(run.worktree ?? undefined);
  const nodeId = h.need(run.dev.activeNodeId ?? undefined);

  let graph = await store.loadGraph(run.key);
  if (graph === undefined) {
    throw new Blocked(`找不到执行图（节点 ${nodeId}），请检查运行状态。`);
  }
  let node = graph.nodes.find((n) => n.id === nodeId);
  if (node === undefined) {
    throw new Blocked(`执行图中不存在节点 ${nodeId}。`);
  }
  if (node.role === "research" || node.role === "design") {
    await readOnlyNode(h, run, issue, graph, node, save);
    return;
  }
  await restoreNodeModules(h, run, worktree, save);

  let sessionId: string;
  ({ graph, node, sessionId } = await ensureNodeSession(h, run, issue, graph, node, save));

  const gitLog = await h.d.workspace.log(where(h, worktree), config.baseRef);
  const fullDocs =
    run.dev.fullFlowDocs.length > 0 ? await docTexts(h, run, issue, ["Spec", "Design"]) : undefined;
  const notes = pendingNotes(await store.eventsOfKinds(NOTE_EVENTS, run.key), run.key);
  const notice =
    (run.dev.bodyChanged === true ? bodyChangedNotice(issue, book.items) : "") + notesPrompt(notes);
  const prompt =
    notice +
    (node.lastError !== null
      ? nodeFixBrief(node, node.rounds, node.lastError)
      : byPerson
        ? continueBrief(issue, true)
        : nodeDevBrief(config.roles.dev.instructions, issue, graph, node, gitLog, fullDocs));

  let result: TurnResult;
  try {
    result = await h.turn(run.key, sessionId, prompt, {
      role: "dev",
      worktree,
      timeoutMs: config.turnTimeoutMs,
    });
  } catch (error) {
    if (!(error instanceof SessionLost)) throw error;
    const created = await h.d.sessions.create({
      role: "dev",
      run: run.key,
      ...sessionAgent(config, "dev"),
      title: `[${run.key} · ${node.id}] Dev`,
      cwd: config.repoRoot,
      worktree: { base: config.baseRef, name: branchOf(issue.number) },
    });
    const nowIso = clock.now().toISOString();
    graph = updateGraphNode(graph, nodeId, { sessionId: created.sessionId }, nowIso, nodeId);
    node = graph.nodes.find((n) => n.id === nodeId) as TaskNode;
    const savedGraph = graph;
    await save(
      {
        devSessionId: created.sessionId,
        replacedSessions: [...run.replacedSessions, sessionId],
      },
      (tx) => {
        tx.saveGraph(savedGraph);
        tx.event(run.key, "dev_session", { replaced: true, nodeId });
      },
    );
    sessionId = created.sessionId;
    result = await h.turn(
      run.key,
      sessionId,
      notice +
        nodeHandoffBrief(config.roles.dev.instructions, issue, graph, node, gitLog, fullDocs),
      { role: "dev", worktree, timeoutMs: config.turnTimeoutMs },
    );
  }

  if (run.dev.bodyChanged === true) await save({ dev: { bodyChanged: false } });
  await store.event(run.key, "dev_turn", {
    round: run.round,
    nodeId: node.id,
    nodeRound: node.rounds,
    stop: result.stopReason,
  });
  h.mustHaveEnded(`Dev (${node.id})`, result);
  await markDelivered(store, run.key, notes);

  const progressText = parseProgress(result.text) ?? "(the turn ended with no progress block)";
  await store.appendProgress(run.key, run.round, `[${node.id}] ${progressText}`);

  const question = parseQuestion(result.text);
  if (question !== undefined) {
    await h.d.workspace.checkpoint(
      where(h, worktree),
      `${run.key} [${node.id}]: checkpoint (auto-loop)`,
    );
    const nowIso = clock.now().toISOString();
    const blockedGraph = updateGraphNode(
      graph,
      node.id,
      { status: "blocked", summary: progressText },
      nowIso,
      node.id,
    );
    await save({ findings: null }, (tx) => {
      tx.saveGraph(blockedGraph);
      tx.event(run.key, "dev_asked", { chars: question.length, nodeId: node.id });
    });
    throw new Blocked("等人决定", "dev", {
      comment: `Loop 在执行节点 \`${node.id}\`（${node.title}）时需要你决定：\n\n${question}\n\n回答写在评论里，然后把工单放回 Todo`,
      notice: `节点 ${node.id} 需要人决定：${question}`,
      session: { kind: "dev", id: sessionId },
    });
  }

  await h.d.workspace.checkpoint(where(h, worktree), `${run.key} [${node.id}]: ${node.title}`);
  const nowIso = clock.now().toISOString();
  const updatedGraph = updateGraphNode(
    graph,
    node.id,
    { summary: progressText, lastError: null },
    nowIso,
    node.id,
  );
  await save({ phase: "verify", findings: null }, (tx) => {
    tx.saveGraph(updatedGraph);
  });
}

/**
 * A read-only node (`research`; `design` for the single-node tickets): a read-only session on the shared worktree,
 * checked by a snapshot before and after, its `<summary>` and `<report>` kept on the node. No `verify`, no checkpoint.
 * A reply that fails the output rules is sent back in the same session; `rounds` counts them up to `maxFixRounds`.
 */
async function readOnlyNode(
  h: FlowHost,
  run: DevRun,
  issue: Issue,
  startGraph: TaskGraph,
  startNode: TaskNode,
  save: Save,
): Promise<void> {
  const { config, store, clock } = h.d;
  const worktree = h.need(run.worktree ?? undefined);
  const bounds = { readRoots: config.research?.readRoots ?? [] };
  const { graph, node, sessionId } = await ensureNodeSession(
    h,
    run,
    issue,
    startGraph,
    startNode,
    save,
  );

  const prompt =
    node.lastError !== null
      ? nodeResearchFixBrief(node, node.rounds, node.lastError)
      : nodeResearchBrief(issue, node, bounds);
  const turnOptions = {
    role: "research" as const,
    worktree,
    timeoutMs: config.turnTimeoutMs,
    readRoots: bounds.readRoots,
  };
  const before = await h.snapshot(worktree);
  const result = await h.turn(run.key, sessionId, prompt, turnOptions);
  await store.event(run.key, "research_turn", {
    round: run.round,
    nodeId: node.id,
    nodeRound: node.rounds,
    stop: result.stopReason,
  });
  const after = await h.snapshot(worktree);
  if (before !== after) {
    throw new Blocked(
      `调研节点 \`${node.id}\` 的会话修改了工作区（提交或文件状态变了），自动化不信任这次调研结果。`,
    );
  }
  h.mustHaveEnded(`调研 (${node.id})`, result);

  // The graph's research node has no ticket questions: its goal stands for them. Its follow-up drafts are ignored.
  const output = { ...parseResearch(result.text), followups: [] };
  const findings = checkResearch(output, [node.goal], {
    maxCriteria: config.maxCriteria,
    featureTypeId: config.featureTypeId,
    bugTypeId: config.bugTypeId,
    maxFollowups: 0,
  });
  const nowIso = clock.now().toISOString();
  if (findings.length > 0) {
    const errorText = `The loop's checks found:\n${findings.map((f) => `- ${f}`).join("\n")}`;
    const decision = judgeFixRound(node.rounds, config, "exclusive");
    const nextRounds = node.rounds + 1;
    await store.appendProgress(run.key, run.round, `[${node.id}] ${errorText}`);
    if (decision.action === "block") {
      await store.saveGraph(
        updateGraphNode(
          graph,
          node.id,
          { status: "blocked", rounds: nextRounds, lastError: errorText },
          nowIso,
          node.id,
        ),
      );
      await store.event(run.key, "graph_node_failed", {
        nodeId: node.id,
        rounds: nextRounds,
        blocked: true,
      });
      throw new Blocked(
        `调研节点 \`${node.id}\`（${node.title}）的产出检查失败 ${nextRounds} 次达到上限：\n${head(errorText, 1500)}`,
        "dev",
      );
    }
    const retryGraph = updateGraphNode(
      graph,
      node.id,
      { status: "running", rounds: decision.nextRound, lastError: errorText },
      nowIso,
      node.id,
    );
    await save({ phase: "dev" }, (tx) => {
      tx.saveGraph(retryGraph);
      tx.event(run.key, "graph_node_failed", {
        nodeId: node.id,
        rounds: decision.nextRound,
        blocked: false,
      });
      if (decision.warn) {
        recordRoundWarn(tx, {
          run,
          issue,
          nextRound: decision.nextRound,
          maxFixRounds: Math.max(1, config.maxFixRounds),
          findings: errorText,
          node: { id: node.id, title: node.title },
          stage: node.role,
          session: { kind: "research", id: sessionId },
          redact: (said) => {
            const leaked = findSecrets(said);
            return leaked.length > 0
              ? `问题摘要里有疑似凭据（${leaked.join("、")}），没有贴出原文；详情在对应会话里。`
              : said;
          },
        });
      }
    });
    return;
  }

  await store.appendProgress(
    run.key,
    run.round,
    `[${node.id}] The reply passed the checks.\n\n${output.summary ?? ""}`,
  );
  const passed = updateGraphNode(
    graph,
    node.id,
    {
      status: "passed",
      summary: output.summary ?? "",
      report: output.report ?? "",
      artifacts: [{ kind: "report", label: node.role === "design" ? "设计结论" : "调研报告" }],
      commitSha: null,
      lastError: null,
      finishedAt: nowIso,
    },
    nowIso,
    null,
  );
  await advanceAfterPass(h, run, node, passed, save);
}

/**
 * Runs node-local verification commands for the active Task Node. On pass, records the checkpoint commit SHA and
 * advances to the next ready node, or transitions to whole-item `verify` (`activeNodeId = null`) once complete.
 */
export async function nodeVerify(
  h: FlowHost,
  run: DevRun,
  issue: Issue,
  book: CriteriaBook,
  save: Save,
): Promise<void> {
  const { store, clock } = h.d;
  const worktree = h.need(run.worktree ?? undefined);
  const nodeId = h.need(run.dev.activeNodeId ?? undefined);
  await restoreNodeModules(h, run, worktree, save);

  const graph = await store.loadGraph(run.key);
  if (graph === undefined) {
    throw new Blocked(`找不到执行图（节点 ${nodeId}），请检查运行状态。`);
  }
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (node === undefined) {
    throw new Blocked(`执行图中不存在节点 ${nodeId}。`);
  }

  const { exec, options } = verificationPass(h, run, worktree, node.id);
  const failures: string[] = [];
  for (const rawCommand of node.verify) {
    const parsed = parseVerify(rawCommand, h.d.config.verification);
    if (parsed === undefined) {
      failures.push(`Disallowed node verify command: \`${rawCommand}\``);
      break;
    }
    const argv = withStrict(parsed, h.d.config.verification);
    const done = await exec(argv, options);
    const { failed, note } = verifyOutcome(argv, done, h.d.config.verification);
    if (failed) {
      const outcome = done.timedOut ? "timed out" : `exit ${done.code}`;
      failures.push(
        `\`${argv.join(" ")}\` ${outcome}:\n${note}${summarizeFailure(done.output).trim()}`,
      );
      break;
    }
  }

  const nowIso = clock.now().toISOString();
  if (failures.length > 0) {
    await failNode(h, run, issue, graph, node, failures, "node", save);
    return;
  }

  // The last open node closes the graph: whole-item acceptance is part of its done condition, so a failure is fixed
  // in this node's own session instead of a new `fix-<n>` node.
  const isLastNode = graph.nodes.every(
    (n) => n.id === node.id || n.status === "passed" || n.status === "skipped",
  );
  if (isLastNode) {
    const whole = await runWholeVerify(h, run, book, save);
    if (!whole.ok) {
      await failNode(h, run, issue, graph, node, whole.failures, "whole", save);
      return;
    }
  }

  await h.d.workspace.checkpoint(where(h, worktree), `${run.key} [${node.id}]: ${node.title}`);
  const head = await h.d.workspace.head(where(h, worktree));
  const commitSha = head.ok ? head.sha : null;

  const nextGraph = updateGraphNode(
    graph,
    node.id,
    {
      status: "passed",
      commitSha,
      ...(commitSha
        ? { artifacts: [{ kind: "commit" as const, label: commitSha.slice(0, 7), ref: commitSha }] }
        : {}),
      lastError: null,
      finishedAt: nowIso,
    },
    nowIso,
    null,
  );

  if (!isLastNode) {
    await advanceAfterPass(h, run, node, nextGraph, save);
    return;
  }
  await save(
    { phase: "qa", findings: null, dev: { activeNodeId: null, bodyChanged: false } },
    (tx) => {
      tx.saveGraph(nextGraph);
      tx.event(run.key, "graph_node_passed", {
        nodeId: node.id,
        origin: node.origin,
        rounds: node.rounds,
      });
      tx.event(run.key, "graph_completed", { nodes: nextGraph.nodes.length });
    },
  );
}

/**
 * A node's own check failed (`scope: "node"`) or the whole-item acceptance failed on the last node (`"whole"`): the
 * node stays `running` in its session with one more round, or blocks at the round limit.
 */
async function failNode(
  h: FlowHost,
  run: DevRun,
  issue: Issue,
  graph: TaskGraph,
  node: TaskNode,
  failures: readonly string[],
  scope: "node" | "whole",
  save: Save,
  patch: RunPatch = {},
): Promise<void> {
  const nowIso = h.d.clock.now().toISOString();
  const errorText =
    scope === "whole" ? `${WHOLE_VERIFY_MARKER}\n${failures.join("\n\n")}` : failures.join("\n\n");
  const decision = judgeFixRound(node.rounds, h.d.config, "exclusive");
  const nextRounds = node.rounds + 1;
  const limit = Math.max(1, h.d.config.maxFixRounds);
  const what = scope === "whole" ? "整单验收" : "局部验证";
  if (decision.action === "block") {
    const blockedGraph = updateGraphNode(
      graph,
      node.id,
      { status: "blocked", rounds: nextRounds, lastError: errorText },
      nowIso,
      node.id,
    );
    await save(patch, (tx) => {
      tx.saveGraph(blockedGraph);
      tx.event(run.key, "graph_node_failed", {
        nodeId: node.id,
        rounds: nextRounds,
        scope,
        blocked: true,
      });
    });
    throw new Blocked(
      `节点 \`${node.id}\`（${node.title}）${what}失败 ${nextRounds} 次达到上限：\n${clipFailureEntries(failures, 1500)}`,
      "dev",
    );
  }
  const retryGraph = updateGraphNode(
    graph,
    node.id,
    { status: "running", rounds: decision.nextRound, lastError: errorText, finishedAt: null },
    nowIso,
    node.id,
  );
  await save({ ...patch, phase: "dev" }, (tx) => {
    tx.saveGraph(retryGraph);
    tx.event(run.key, "graph_node_failed", {
      nodeId: node.id,
      rounds: decision.nextRound,
      scope,
      blocked: false,
    });
    if (decision.warn) {
      recordRoundWarn(tx, {
        run,
        issue,
        nextRound: decision.nextRound,
        maxFixRounds: limit,
        findings: failures,
        node: { id: node.id, title: node.title },
        stage: scope === "whole" ? "verify" : "node",
        ...(node.sessionId !== null ? { session: { kind: "dev", id: node.sessionId } } : {}),
      });
    }
  });
}

/**
 * Whole-item verify failed with no node open (resumed from qa/ci/review, a conflict merge, an edited criterion):
 * reopens the last Dev node in its own session instead of appending a `fix-<n>` node. Returns `false` when the run
 * has no graph or no usable Dev node, so the caller falls back to the single-session fix round.
 */
export async function reopenLastDevNode(
  h: FlowHost,
  run: DevRun,
  issue: Issue,
  failures: readonly string[],
  save: Save,
): Promise<boolean> {
  const graph = await h.d.store.loadGraph(run.key);
  if (graph === undefined) return false;
  const target = graph.nodes
    .filter((n) => n.role === "dev" && n.status !== "skipped")
    .sort((a, b) => b.position - a.position)[0];
  if (target === undefined) return false;
  const nowIso = h.d.clock.now().toISOString();
  // An open QA node is superseded by the fix: skip it so it is not left unfinished.
  const closed = graph.nodes
    .filter((n) => n.role === "qa" && n.status !== "passed" && n.status !== "skipped")
    .reduce(
      (g, n) => updateGraphNode(g, n.id, { status: "skipped", finishedAt: nowIso }, nowIso),
      graph,
    );
  const reopened = updateGraphNode(
    closed,
    target.id,
    { status: "running", rounds: target.rounds, lastError: null, finishedAt: null },
    nowIso,
    target.id,
  );
  await failNode(
    h,
    run,
    issue,
    reopened,
    { ...target, rounds: target.rounds },
    failures,
    "whole",
    save,
    {
      findings: null,
      devSessionId: target.sessionId,
      dev: { activeNodeId: target.id },
    },
  );
  return true;
}

/** After a node passed: starts the next ready node, or enters whole-item verify when the graph is complete. */
async function advanceAfterPass(
  h: FlowHost,
  run: DevRun,
  node: TaskNode,
  passedGraph: TaskGraph,
  save: Save,
): Promise<void> {
  const { store, clock } = h.d;
  const nowIso = clock.now().toISOString();
  let nextGraph = passedGraph;
  const next = nextReadyNode(nextGraph);
  if (next !== undefined) {
    nextGraph = updateGraphNode(
      nextGraph,
      next.id,
      { status: "running", startedAt: next.startedAt ?? nowIso },
      nowIso,
      next.id,
    );
    const phase = next.role === "qa" ? "qa" : "dev";
    await save({ phase, findings: null, dev: { activeNodeId: next.id } }, (tx) => {
      tx.saveGraph(nextGraph);
      tx.event(run.key, "graph_node_passed", {
        nodeId: node.id,
        origin: node.origin,
        rounds: node.rounds,
      });
    });
    return;
  }

  if (!isGraphComplete(nextGraph)) {
    await store.saveGraph(nextGraph);
    throw new Blocked("执行图存在未完成但无法就绪的节点，请检查节点状态。");
  }

  // All Task Nodes passed -> enter whole-item verify (activeNodeId = null).
  await save({ phase: "verify", findings: null, dev: { activeNodeId: null } }, (tx) => {
    tx.saveGraph(nextGraph);
    tx.event(run.key, "graph_node_passed", {
      nodeId: node.id,
      origin: node.origin,
      rounds: node.rounds,
    });
    tx.event(run.key, "graph_completed", { nodes: nextGraph.nodes.length });
  });
}

/**
 * Appends a `fix-<n>` node (`origin: "fix"`) at the tail of a Graph run when whole-item verify, QA, CI, or PR review
 * rejects the branch, then routes execution back to `dev` on that fix node. Returns `false` when the run has no graph
 * so callers can fall back to the legacy single-session fix round.
 */
export async function scheduleGraphFix(
  h: FlowHost,
  run: DevRun,
  input: {
    title: string;
    findings: string;
    verify?: string[];
    /** The graph to append to, when the caller holds a newer one than the store (not yet saved). */
    graph?: TaskGraph;
    save: Save;
    extraPatch?: RunPatch;
    also?: (tx: StoreOps) => void;
  },
): Promise<boolean> {
  const graph = input.graph ?? (await h.d.store.loadGraph(run.key));
  if (graph === undefined) return false;
  const nowIso = h.d.clock.now().toISOString();
  // An open QA node (a run resumed from `qa` that then failed whole-item verify) is superseded by the fix: skip it,
  // so it is neither left unfinished nor picked up as a Dev node later.
  const closed = graph.nodes
    .filter((n) => n.role === "qa" && n.status !== "passed" && n.status !== "skipped")
    .reduce(
      (g, n) => updateGraphNode(g, n.id, { status: "skipped", finishedAt: nowIso }, nowIso),
      graph,
    );
  const appended = appendFixNode(closed, {
    title: input.title,
    goal: input.findings,
    verify: input.verify ?? gateCommands(h.d.config.verification),
    nowIso,
    verification: h.d.config.verification,
  });
  if (!appended.ok) throw new Blocked(appended.reason);

  const activeGraph = updateGraphNode(
    appended.graph,
    appended.node.id,
    { status: "running", startedAt: nowIso },
    nowIso,
    appended.node.id,
  );
  await input.save(
    {
      ...input.extraPatch,
      phase: "dev",
      round: run.round + 1,
      findings: input.findings,
      dev: { ...input.extraPatch?.dev, activeNodeId: appended.node.id },
    },
    (tx) => {
      tx.saveGraph(activeGraph);
      tx.event(run.key, "graph_fix_added", {
        nodeId: appended.node.id,
        round: run.round + 1,
        totalNodes: activeGraph.nodes.length,
      });
      input.also?.(tx);
    },
  );
  return true;
}

/** On human put-back after Blocked, resets a blocked/failed active node so Dev resumes cleanly in its preserved session. */
export async function resetBlockedNodeOnResume(h: FlowHost, run: DevRun): Promise<void> {
  const nodeId = run.dev.activeNodeId;
  if (nodeId == null) return;
  const graph = await h.d.store.loadGraph(run.key);
  if (graph === undefined) return;
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (node === undefined) return;
  if (node.status === "blocked" || node.status === "failed") {
    const nowIso = h.d.clock.now().toISOString();
    const next = updateGraphNode(
      graph,
      node.id,
      { status: "running", rounds: 0, lastError: null },
      nowIso,
      node.id,
    );
    await h.d.store.saveGraph(next);
  }
}
