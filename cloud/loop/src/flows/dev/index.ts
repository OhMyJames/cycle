import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ARTIFACT_DOCS_UPDATED_EVENT } from "../../artifact-docs.ts";
import * as C from "../../criteria.ts";
import type { StoreOps } from "../../db/store.ts";
import * as F from "../../engine/flow.ts";
import * as RC from "../../engine/reconcile.ts";
import { deadlineFor, recordHeartbeat } from "../../engine/waiting.ts";
import { verifyEnv } from "../../env.ts";
import type { TaskGraph, TaskNode, TaskNodeSpec } from "../../graph.ts";
import * as G from "../../graph.ts";
import { mayMerge } from "../../guard/floor.ts";
import { isNetworkError } from "../../network.ts";
import * as N from "../../operator/index.ts";
import type { At, PrState } from "../../ports/forge.ts";
import { isCleanStatusError } from "../../ports/github.ts";
import type { Done } from "../../ports/workspace.ts";
import * as PR from "../../pr.ts";
import * as FF from "../../preflight.ts";
import * as P from "../../prompts/index.ts";
import * as RD from "../../result-doc.ts";
import { sessionAgent } from "../../roles.ts";
import { findSecrets } from "../../secrets.ts";
import * as S from "../../store.ts";
import * as T from "../../types.ts";
import * as V from "../../verify-rules.ts";
import { commentOnce, type ReviewInput, reviewTask } from "../review/index.ts";
import * as TK from "../ticket.ts";

export type DevRun = S.RunCommon & { kind: "dev"; dev: S.DevState };
type Dev = {
  h: F.FlowHost;
  kept: Set<string>;
  greenSeen: Map<string, { sha: string; checks: string[] }>;
};
const asDev = (run: { kind: string; key: string }): DevRun => {
  if (run.kind !== "dev") throw new Error(`${run.key} is a ${run.kind} run, not a dev run`);
  return run as DevRun;
};
export const where = (h: F.FlowHost, cwd: string): At => ({
  cwd,
  timeoutMs: h.d.config.commandTimeoutMs,
});
const nowOf = (h: F.FlowHost) => h.d.clock.now().toISOString();
function mustOk<R extends { ok: boolean }>(res: R, msg: string): Extract<R, { ok: true }> {
  if (!res.ok)
    throw new F.Blocked(`${msg}：${F.tail(String((res as { error?: unknown }).error ?? ""))}`);
  return res as Extract<R, { ok: true }>;
}
export function mustExec(res: T.ExecResult, msg: string) {
  if (res.code !== 0) throw new F.Blocked(`${msg}：${F.tail(res.output)}`);
  return res;
}
const netForge = <R extends { ok: boolean }>(
  h: F.FlowHost,
  key: string,
  cmd: string,
  fn: () => Promise<R>,
) =>
  h.net(key, cmd, fn, (r) => (r.ok ? undefined : String((r as { error?: unknown }).error ?? "")));
const bodyHashOf = (i: T.Issue) => TK.sha256(i.description, 16);
const rereadBodyGraph = (
  host: F.FlowHost,
  run: DevRun,
  pre: { graphSpecs?: TaskNodeSpec[]; graphSource?: "issue_body" },
): boolean => {
  if (!host.d.config.graphFromIssueBody || pre.graphSource !== "issue_body" || !pre.graphSpecs)
    return false;
  const stored = host.d.store.loadGraph(run.key);
  if (stored && stored.source !== "issue_body") return false;
  const asWritten = (specs: readonly TaskNodeSpec[]) =>
    JSON.stringify(
      specs.map((s) => [s.id, s.title, s.goal, s.dependsOn, s.verify, s.role ?? "dev"]),
    );
  const planned = stored?.nodes.filter((n) => n.origin === "planned" && n.role !== "qa") ?? [];
  if (stored && asWritten(planned as TaskNodeSpec[]) === asWritten(pre.graphSpecs)) return false;
  const built = G.buildGraph(run.key, "issue_body", pre.graphSpecs, nowOf(host));
  host.d.store.saveGraph({ ...built, revision: (stored?.revision ?? 0) + 1 });
  host.d.store.event(run.key, "graph_reread", { nodes: built.nodes.length });
  return true;
};
type NodePatch = Parameters<typeof G.updateGraphNode>[2];
export const patchNode = (
  h: F.FlowHost,
  g: TaskGraph,
  id: string,
  p: NodePatch,
  cur: string | null | undefined = id,
) => G.updateGraphNode(g, id, p, nowOf(h), cur);
const unexpectedIn = async (h: F.FlowHost, at: At, graph?: TaskGraph) =>
  G.collectGraphHints(graph).length
    ? G.unexpectedChangedFiles(await h.d.workspace.changedFiles(at, h.d.config.baseRef), graph)
        .unexpected
    : [];
export function redactSecrets(said: string, what: string, whereText: string): string {
  const leaked = findSecrets(said);
  return leaked.length
    ? `${what}里有疑似凭据（${leaked.join("、")}），没有贴出原文；详情在${whereText}里。`
    : said;
}
export const passReportNode = (
  h: F.FlowHost,
  g: TaskGraph,
  id: string,
  role: string,
  summary: string,
  report: string,
  extra?: Partial<TaskNode>,
) => {
  const artifacts: TaskNode["artifacts"] = [
    { kind: "report", label: role === "design" ? "设计结论" : "调研报告" },
  ];
  const patch = {
    status: "passed" as const,
    summary,
    report,
    artifacts,
    lastError: null,
    finishedAt: nowOf(h),
    ...extra,
  };
  return patchNode(h, g, id, patch, null);
};
const DEV_QA: F.Flow["qa"] = {
  role: "qa",
  title: (k) => `[${k}] QA`,
  subject: "代码",
  readRoots: () => undefined,
};
export type NextRoundOpts = {
  fixTitle?: string;
  fixVerify?: string[];
  graph?: TaskGraph;
  stage?: string;
  failureEntries?: readonly string[];
  redact?: (text: string) => string;
  session?: { kind: string; id: string };
  extraPatch?: S.RunPatch;
  skipRoundEvent?: boolean;
  allowOverRoundLimit?: boolean;
};

const makeCtx = (
  h: F.FlowHost,
  run: DevRun,
  issue: T.Issue,
  book: C.CriteriaBook,
  save: F.Save,
) => ({
  h,
  d: h.d,
  run,
  issue,
  book,
  save,
  now: () => nowOf(h),
  wt: () => h.need(run.worktree ?? undefined),
  at: (cwd?: string) => where(h, cwd ?? h.need(run.worktree ?? undefined)),
  event: (kind: string, data?: Parameters<typeof h.d.store.event>[2]) =>
    h.d.store.event(run.key, kind, data),
  net: <R extends { ok: boolean }>(cmd: string, fn: () => Promise<R>) =>
    netForge(h, run.key, cmd, fn),
  patch: (g: TaskGraph, id: string, p: NodePatch, cur: string | null | undefined = id) =>
    G.updateGraphNode(g, id, p, nowOf(h), cur),
});
type Ctx = ReturnType<typeof makeCtx>;

const artifactDocsOf = (run: DevRun) =>
  run.dev.fullFlowDocs.length ? undefined : run.dev.artifactDocs;

async function docTexts<K extends "Spec" | "Design" | "Plan">(c: Ctx, ns: readonly K[]) {
  try {
    const docs = c.run.dev.fullFlowDocs;
    return await FF.readFullFlowTexts(docs, c.d.tracker, ns, async () =>
      FF.docChanges(docs, await c.d.tracker.listIssueDocuments(c.issue)),
    );
  } catch (e) {
    if (e instanceof FF.DocsChanged) throw new F.Blocked(FF.changedReason(e.message));
    throw e;
  }
}

async function checkDocs(c: Ctx, rebase: boolean) {
  const linked = await c.d.tracker.listIssueDocuments(c.issue);
  const changes = FF.docChanges(c.run.dev.fullFlowDocs, linked);
  if (!rebase) {
    if (changes !== undefined) throw new F.Blocked(FF.changedReason(changes));
    return;
  }
  const read = FF.readFullFlowDocs(c.issue, linked);
  if (!read.ok) throw new F.Blocked(`${FF.NEEDS_SPEC} ${read.reasons.join(" ")}`);
  if (changes !== undefined) {
    await c.save({ dev: { fullFlowDocs: read.docs } });
    c.event("docs_rebaselined", { changes });
  }
}

const install = async (h: F.FlowHost, wt: string, runKey?: string) => {
  const v = h.d.config.verification;
  if (v && !v.install) return;
  const argv = v?.install ?? ["bun", "install"];
  const done = await h.d.workspace.install(where(h, wt), runKey, argv);
  mustOk(done, `${argv.join(" ")} 失败`);
};

async function restoreNodeModules(c: Ctx, wt = c.wt()) {
  if (!c.run.dev.nodeModulesReleased) return;
  await install(c.h, wt, c.run.key);
  await c.save({ dev: { nodeModulesReleased: false } });
  c.event("node_modules_restored");
}

async function releaseNodeModules(x: Dev, run: DevRun, wt: string, save: F.Save) {
  const { config, store, workspace } = x.h.d;
  if (!config.releaseNodeModules || run.dev.nodeModulesReleased) return;
  const at = where(x.h, wt);
  const found = await workspace.nodeModulesDirs(at);
  if (!found.ok) {
    const id = `${run.key}:${run.dev.ciRound}:${found.reason}`;
    if (!x.kept.has(id)) {
      x.kept.add(id);
      store.event(run.key, "node_modules_kept", { reason: found.reason, ciRound: run.dev.ciRound });
    }
    return;
  }
  if (!found.dirs.length) return;
  await save({ dev: { nodeModulesReleased: true } });
  const rm = await workspace.releaseNodeModules(at, found.dirs);
  const evt = rm.ok ? "node_modules_released" : "node_modules_release_failed";
  store.event(run.key, evt, rm.ok ? { dirs: found.dirs.length } : { reason: "rm_failed" });
}

export function createWtSession(
  h: F.FlowHost,
  run: string,
  num: number,
  role: T.SessionRole,
  title: string,
) {
  const { config: cfg, sessions, store } = h.d;
  const worktree = { base: cfg.baseRef, name: F.branchOf(num) };
  return sessions.create({
    role,
    run,
    ...sessionAgent(cfg, role, store.ticketAgent(num)),
    title,
    cwd: cfg.repoRoot,
    worktree,
  });
}
const newQaSession = async (h: F.FlowHost, qaSpec: F.Flow["qa"], run: S.RunRecord, i: T.Issue) =>
  (await createWtSession(h, run.key, i.number, qaSpec.role, qaSpec.title(run.key))).sessionId;

export async function deliver(
  h: F.FlowHost,
  run: DevRun,
  issue: T.Issue,
  book: C.CriteriaBook,
  save: F.Save,
) {
  const c = makeCtx(h, run, issue, book, save);
  const { config, forge, store, workspace } = c.d;
  const at = c.at();
  const clean = await workspace.configClean(at);
  if (!clean.ok) throw new F.Blocked(clean.error);
  mustExec(
    await h.netExec(run.key, "git push", () => workspace.push(at, run.remoteBranch)),
    "git push 失败",
  );
  const summary = (await workspace.commitSubjects(at, config.baseRef))
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.includes("checkpoint (auto-loop)"))
    .map((l) => `- ${l}`)
    .join("\n");
  const title = PR.renderPrTitle(issue);
  const graph = store.loadGraph(run.key);
  const sessions = { dev: run.devSessionId, qa: run.qaSessionId };
  const checks = store.loadCi(run.key).checks;
  const prArgs = { issue, criteria: book.items, checks, rounds: run.round, summary, sessions };
  const body = PR.renderPr({
    ...prArgs,
    documents: run.dev.fullFlowDocs,
    docsBase: config.docsBase,
    ...(graph ? { graph } : {}),
  });
  const prCheck = PR.validatePr(issue.key, title, body);
  if (!prCheck.ok) throw new F.Blocked(prCheck.reason);
  const dir = join(config.stateDir, "runs", run.key);
  const bodyPath = join(dir, "pr-body.md");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(bodyPath, body, { mode: 0o600 });
  let prUrl = run.dev.prUrl ?? undefined;
  const editAt = async (ref: string) =>
    mustOk(
      await c.net("gh pr edit", () => forge.editPr(at, ref, { title, bodyPath })),
      "gh pr edit 失败",
    );
  if (prUrl !== undefined) await editAt(prUrl);
  else {
    const createIn = { base: config.baseBranch, head: run.remoteBranch, title, bodyPath };
    const created = await c.net("gh pr create", () => forge.createPr(at, createIn));
    if (created.ok) prUrl = created.url;
    else {
      const ex = await c.net("gh pr view", () => forge.prFor(at, run.remoteBranch));
      if (!ex.ok) throw new F.Blocked(`gh pr create 失败：${F.tail(created.error)}`);
      prUrl = ex.url;
      await editAt(run.remoteBranch);
    }
  }
  await save({ phase: "ci", dev: { prUrl } });
}

function postGraphReady(tx: StoreOps, key: string, issue: T.Issue, graph: TaskGraph) {
  if (graph.nodes.length <= 1) return;
  const body = `Loop 已按执行图（${graph.nodes.length} 个二级节点）开始执行：\n\n${G.formatGraphTable(graph)}`;
  TK.commentIntent(tx, key, issue, `graph:${key}:plan:${graph.revision}`, body);
}
const closeQaNodes = (graph: TaskGraph, now: string): TaskGraph =>
  graph.nodes
    .filter((n) => n.role === "qa" && n.status !== "passed" && n.status !== "skipped")
    .reduce(
      (g, n) => G.updateGraphNode(g, n.id, { status: "skipped", finishedAt: now }, now),
      graph,
    );

function loadActiveNode(c: Ctx) {
  const nodeId = c.h.need(c.run.dev.activeNodeId ?? undefined);
  const graph = c.d.store.loadGraph(c.run.key);
  if (!graph) throw new F.Blocked(`找不到执行图（节点 ${nodeId}），请检查运行状态。`);
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node) throw new F.Blocked(`执行图中不存在节点 ${nodeId}。`);
  return { nodeId, graph, node };
}
const startedEvt = (n: TaskNode) => ({ nodeId: n.id, origin: n.origin, position: n.position });
const passedEvt = (n: TaskNode) => ({ nodeId: n.id, origin: n.origin, rounds: n.rounds });
const startNode = (c: Ctx, g: TaskGraph, n: TaskNode, extra?: NodePatch) =>
  c.patch(g, n.id, { status: "running", startedAt: n.startedAt ?? c.now(), ...extra });

async function ensureNodeSession(c: Ctx, graph: TaskGraph, node: TaskNode) {
  if (node.sessionId !== null) return { graph, node, sessionId: node.sessionId };
  const role = node.role === "research" || node.role === "design" ? "research" : "dev";
  const label = node.role === "research" ? "Research" : node.role === "design" ? "Design" : "Dev";
  const created = await createWtSession(
    c.h,
    c.run.key,
    c.issue.number,
    role,
    `[${c.run.key} · ${node.id}] ${label}`,
  );
  const inputs = G.collectUpstreamInputs(graph, node.dependsOn);
  const next = startNode(c, graph, node, { sessionId: created.sessionId, inputs });
  await c.save({ devSessionId: created.sessionId, dev: { activeNodeId: node.id } }, (tx) => {
    tx.saveGraph(next);
    tx.event(c.run.key, "graph_node_started", startedEvt(node));
  });
  return {
    graph: next,
    node: next.nodes.find((n) => n.id === node.id) as TaskNode,
    sessionId: created.sessionId,
  };
}

async function claim(c: Ctx) {
  const { config, store, workspace } = c.d;
  let wt = c.run.worktree ?? "";
  const graph = store.loadGraph(c.run.key);
  const first = graph ? G.nextReadyNode(graph) : undefined;
  const fresh = c.run.devSessionId === null;
  let newSid: string | null = null;
  if (fresh) {
    const fetched = await c.h.netExec(c.run.key, "git fetch", () =>
      workspace.fetchMain(c.at(config.repoRoot)),
    );
    mustExec(fetched, "git fetch 失败");
    const title = first ? `[${c.run.key} · ${first.id}] Dev` : `[${c.run.key}] Dev`;
    const created = await createWtSession(c.h, c.run.key, c.issue.number, "dev", title);
    newSid = created.sessionId;
    wt = created.cwd;
    await c.save({ devSessionId: newSid, worktree: wt, localBranch: created.branch });
    c.event("dev_session", { new: true });
  }
  wt = c.h.need(wt || undefined);
  const before = fresh ? await workspace.freeKb(c.at(wt)) : undefined;
  await install(c.h, wt, c.run.key);
  if (fresh)
    try {
      const after = before === undefined ? undefined : await workspace.freeKb(c.at(wt));
      const ok = before !== undefined && after !== undefined && before >= after;
      const data = ok
        ? { measured: true, freeKbBefore: before, freeKbAfter: after, usedKb: before - after }
        : { measured: false };
      c.event("install_measured", data);
    } catch {}
  if (graph && first) {
    const active = startNode(c, graph, first, { sessionId: newSid ?? first.sessionId });
    return c.save(
      { phase: "dev", dev: { nodeModulesReleased: false, activeNodeId: first.id } },
      (tx) => {
        tx.saveGraph(active);
        tx.event(c.run.key, "graph_node_started", startedEvt(first));
        postGraphReady(tx, c.run.key, c.issue, active);
      },
    );
  }
  const phase = !graph && !c.run.dev.fullFlowDocs.length ? "graph_plan" : "dev";
  await c.save({ phase, dev: { nodeModulesReleased: false } });
}

async function sizeSmallItem(c: Ctx): Promise<TaskGraph | undefined> {
  const { config } = c.d;
  const route = G.routeSmallItem(c.issue, config);
  if (route.route === "single") {
    c.event("graph_plan_single", { reason: route.reason });
    return undefined;
  }
  const wt = c.wt();
  let specs: TaskNodeSpec[] | undefined;
  let failure = "";
  let turns = 0;
  try {
    const created = await createWtSession(
      c.h,
      c.run.key,
      c.issue.number,
      "graph_planner",
      `[${c.run.key}] Graph Planner`,
    );
    let prompt = P.graphPlannerBrief(config.roles.graph_planner.instructions, c.issue);
    const turnOpts = {
      role: "graph_planner" as const,
      worktree: wt,
      timeoutMs: config.turnTimeoutMs,
    };
    while (turns < G.PLANNER_MAX_TURNS) {
      turns++;
      const res = await c.h.turn(c.run.key, created.sessionId, prompt, turnOpts);
      c.event("graph_planner_turn", { turn: turns, stop: res.stopReason });
      if (res.timedOut || res.stopReason !== "end_turn") {
        failure = `planner turn ended abnormally (${res.timedOut ? "timeout" : res.stopReason})`;
        break;
      }
      const checked = await G.checkPlannerReply(res.text, wt, {
        localFs: false,
        verification: c.d.config.verification,
      });
      if (checked.ok) {
        specs = checked.specs;
        const titleFindings = G.nodeTitleFindings(checked.specs);
        if (titleFindings.length > 0)
          c.event("graph_title_lint", { findings: titleFindings.length });
        break;
      }
      failure = checked.reasons.join(" | ");
      prompt = P.graphPlannerFixBrief(checked.reasons, turns + 1, G.PLANNER_MAX_TURNS);
    }
  } catch (err) {
    if (err instanceof F.NetworkWait) throw err;
    failure = `planner failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  const meta = { turns, criteria: route.criteria, packages: route.packages };
  if (!specs) {
    c.event("graph_plan_fallback", { reason: F.tail(failure, 400), ...meta });
    return undefined;
  }
  const built = G.buildGraph(c.run.key, "auto_planner", specs, c.now());
  const planned = c.patch(
    built,
    (built.nodes[0] as TaskNode).id,
    { sessionId: c.run.devSessionId },
    null,
  );
  c.event("graph_plan_auto", { nodes: planned.nodes.length, ...meta });
  return planned;
}

const isOpenStatus = (s: string) => s === "running" || s === "blocked" || s === "pending";

async function graphPlan(c: Ctx) {
  let graph = c.d.store.loadGraph(c.run.key);
  if (!graph && c.run.dev.fullFlowDocs.length) {
    const texts = await docTexts(c, ["Plan"]);
    const parsed = texts
      ? G.parsePlanGraph(texts.plan, c.d.config.verification)
      : { found: false as const };
    if (parsed.found && parsed.ok)
      graph = G.buildGraph(c.run.key, "plan_doc", parsed.specs, c.now());
  }
  if (!graph && !c.run.dev.fullFlowDocs.length) graph = await sizeSmallItem(c);
  if (!graph) return c.save({ phase: "dev", dev: { activeNodeId: null } });
  if (G.isGraphComplete(graph))
    return c.save({ phase: "verify", dev: { activeNodeId: null } }, (tx) =>
      tx.saveGraph({ ...graph, currentNodeId: null, updatedAt: c.now() }),
    );
  const open = graph.currentNodeId
    ? graph.nodes.find((n) => n.id === graph.currentNodeId && isOpenStatus(n.status))
    : undefined;
  const target = open ?? G.nextReadyNode(graph);
  if (!target) throw new F.Blocked("执行图没有可执行的就绪节点，请检查节点依赖或状态。");
  const nextG = startNode(c, graph, target);
  await c.save(
    { phase: target.role === "qa" ? "qa" : "dev", dev: { activeNodeId: target.id } },
    (tx) => {
      tx.saveGraph(nextG);
      postGraphReady(tx, c.run.key, c.issue, nextG);
    },
  );
}

type DevTurnSpec = {
  wt: string;
  sid: string;
  title: string;
  prompt: string;
  who: string;
  meta?: Record<string, string | number>;
  onLost: (newSid: string) => Promise<string>;
};
async function executeDevTurn(c: Ctx, s: DevTurnSpec) {
  const { config, store } = c.d;
  const notes = N.pendingNotes(store.eventsOfKinds(N.NOTE_EVENTS, c.run.key), c.run.key);
  const notice =
    (c.run.dev.bodyChanged === true ? P.bodyChangedNotice(c.issue, c.book.items) : "") +
    N.notesPrompt(notes);
  const opts = { role: "dev" as const, worktree: s.wt, timeoutMs: config.turnTimeoutMs };
  let sid = s.sid;
  let res: T.TurnResult;
  try {
    res = await c.h.turn(c.run.key, sid, notice + s.prompt, opts);
  } catch (err) {
    if (!(err instanceof T.SessionLost)) throw err;
    sid = (await createWtSession(c.h, c.run.key, c.issue.number, "dev", s.title)).sessionId;
    res = await c.h.turn(c.run.key, sid, notice + (await s.onLost(sid)), opts);
  }
  if (c.run.dev.bodyChanged === true) await c.save({ dev: { bodyChanged: false } });
  c.event("dev_turn", { round: c.run.round, ...s.meta, stop: res.stopReason });
  c.h.mustHaveEnded(s.who, res);
  await N.markDelivered(store, c.run.key, notes);
  const progressText = P.parseProgress(res.text) ?? "(the turn ended with no progress block)";
  return { sessionId: sid, progressText, question: P.parseQuestion(res.text) };
}

async function dev(c: Ctx, byPerson: boolean) {
  const { config, store, workspace } = c.d;
  const { run, issue, book, save } = c;
  const wt = c.wt();
  const at = c.at();
  const instructions = config.roles.dev.instructions;
  const artifactDocs = artifactDocsOf(run);
  if (run.dev.conflict?.state !== "dev" && run.dev.activeNodeId != null) {
    let { nodeId, graph, node } = loadActiveNode(c);
    if (node.role === "research" || node.role === "design") return readOnlyNode(c, graph, node);
    await restoreNodeModules(c, wt);
    let startSid: string;
    ({ graph, node, sessionId: startSid } = await ensureNodeSession(c, graph, node));
    const gitLog = await workspace.log(at, config.baseRef);
    const fullDocs = run.dev.fullFlowDocs.length
      ? await docTexts(c, ["Spec", "Design"])
      : undefined;
    const prompt =
      node.lastError !== null
        ? P.nodeFixBrief(node, node.rounds, node.lastError)
        : byPerson
          ? P.continueBrief(issue, true)
          : P.nodeDevBrief(instructions, issue, graph, node, gitLog, fullDocs, artifactDocs);
    const onLost = async (newSid: string) => {
      graph = c.patch(graph, nodeId, { sessionId: newSid });
      node = graph.nodes.find((n) => n.id === nodeId) as TaskNode;
      await save(
        { devSessionId: newSid, replacedSessions: [...run.replacedSessions, startSid] },
        (tx) => {
          tx.saveGraph(graph);
          tx.event(run.key, "dev_session", { replaced: true, nodeId });
        },
      );
      return P.nodeHandoffBrief(instructions, issue, graph, node, gitLog, fullDocs, artifactDocs);
    };
    const meta = { nodeId: node.id, nodeRound: node.rounds };
    const turn = await executeDevTurn(c, {
      wt,
      sid: startSid,
      title: `[${run.key} · ${node.id}] Dev`,
      prompt,
      who: `Dev (${node.id})`,
      meta,
      onLost,
    });
    store.appendProgress(run.key, run.round, `[${node.id}] ${turn.progressText}`);
    if (turn.question !== undefined) {
      await workspace.checkpoint(at, `${run.key} [${node.id}]: checkpoint (auto-loop)`);
      const bGraph = c.patch(graph, node.id, { status: "blocked", summary: turn.progressText });
      await save({ findings: null }, (tx) => {
        tx.saveGraph(bGraph);
        tx.event(run.key, "dev_asked", { chars: turn.question?.length ?? 0, nodeId: node.id });
      });
      const comment = `Loop 在执行节点 \`${node.id}\`（${node.title}）时需要你决定：\n\n${turn.question}\n\n回答写在评论里，然后把工单放回 Todo`;
      const asked = {
        comment,
        notice: `节点 ${node.id} 需要人决定：${turn.question}`,
        session: { kind: "dev", id: turn.sessionId },
      };
      throw new F.Blocked("等人决定", "dev", asked);
    }
    await workspace.checkpoint(at, `${run.key} [${node.id}]: ${node.title}`);
    const upd = c.patch(graph, node.id, { summary: turn.progressText, lastError: null });
    return save({ phase: "verify", findings: null }, (tx) => tx.saveGraph(upd));
  }
  let conflict: { files: string[]; preMergeSha: string } | undefined;
  if (run.dev.conflict?.state === "dev") {
    conflict = await conflictScene(c, wt);
    if (!conflict) return;
  } else await restoreNodeModules(c, wt);
  const progress = store.readProgress(run.key);
  let cPrompt: string | undefined;
  if (conflict) {
    const theirs = await workspace.theirCommits(
      at,
      conflict.preMergeSha,
      config.baseRef,
      conflict.files,
    );
    const nmNote = run.dev.nodeModulesReleased
      ? "\n\nDependencies are not installed in this worktree (node_modules was removed while waiting for CI). Resolve package.json and bun.lock first if they are conflicted, then run `bun install` before `bun run check`.\n"
      : "";
    cPrompt = P.conflictBrief(issue, config.baseRef, conflict.files, theirs) + nmNote;
  }
  const devDocs =
    cPrompt || run.findings !== null || progress !== "" || byPerson
      ? undefined
      : await docTexts(c, ["Design", "Plan"]);
  const prompt =
    cPrompt ??
    (run.findings !== null
      ? P.fixBrief(run.round, run.findings)
      : progress !== "" || byPerson
        ? P.continueBrief(issue, byPerson)
        : P.devBrief(instructions, issue, book.items, devDocs, artifactDocs));
  const oldSid = c.h.need(run.devSessionId ?? undefined);
  const onLost = async (newSid: string) => {
    const gitLog = await workspace.log(at, config.baseRef);
    await save({ devSessionId: newSid, replacedSessions: [...run.replacedSessions, oldSid] });
    c.event("dev_session", { replaced: true });
    if (cPrompt) return `${instructions}\n\n${cPrompt}`;
    return P.handoffBrief(
      instructions,
      issue,
      book.items,
      progress,
      gitLog,
      run.findings,
      await docTexts(c, ["Design", "Plan"]),
      artifactDocs,
    );
  };
  const turn = await executeDevTurn(c, {
    wt,
    sid: oldSid,
    title: `[${run.key}] Dev`,
    prompt,
    who: "Dev",
    onLost,
  });
  store.appendProgress(run.key, run.round, turn.progressText);
  if (turn.question !== undefined) {
    if (!conflict) await workspace.checkpoint(at, `${run.key}: checkpoint (auto-loop)`);
    c.event("dev_asked", { chars: turn.question.length });
    await save({ findings: null });
    let asks = 0;
    for (const e of store.eventsOfKinds(["dev_asked", "verify"], run.key))
      if (e.kind === "dev_asked") asks++;
      else if (e.passed === e.criteria) asks = 0;
    const comment = `Loop 的 Dev 会话需要你决定：\n\n${turn.question}\n\n${asks >= 3 ? "已多次提问，建议重写工单。\n\n" : ""}回答写在评论里，然后把工单放回 Todo`;
    const asked = {
      comment,
      notice: `Dev 会话需要人决定：${turn.question}`,
      session: { kind: "dev", id: turn.sessionId },
    };
    throw new F.Blocked("等人决定", undefined, asked);
  }
  if (conflict) await judgeConflict(c, conflict, wt);
  await workspace.checkpoint(at, `${run.key}: checkpoint (auto-loop)`);
  await save({ phase: "verify", findings: null });
}

export type ReadOnlyTurnOpts = {
  key: string;
  round: number;
  sessionId: string;
  worktree: string;
  readRoots: readonly string[];
  prompt: string;
  who: string;
  tamperedMsg: string;
  meta?: Record<string, string | number>;
  onLost?: () => Promise<{ sessionId: string; prompt: string }>;
};
export async function runReadOnlyTurn(h: F.FlowHost, o: ReadOnlyTurnOpts) {
  const opts = {
    role: "research" as const,
    worktree: o.worktree,
    timeoutMs: h.d.config.turnTimeoutMs,
    readRoots: [...o.readRoots],
  };
  const before = await h.snapshot(o.worktree);
  let sessionId = o.sessionId;
  let res: T.TurnResult;
  try {
    res = await h.turn(o.key, sessionId, o.prompt, opts);
  } catch (err) {
    if (!(err instanceof T.SessionLost) || !o.onLost) throw err;
    const next = await o.onLost();
    sessionId = next.sessionId;
    res = await h.turn(o.key, sessionId, next.prompt, opts);
  }
  h.d.store.event(o.key, "research_turn", { round: o.round, ...o.meta, stop: res.stopReason });
  if (before !== (await h.snapshot(o.worktree))) throw new F.Blocked(o.tamperedMsg);
  h.mustHaveEnded(o.who, res);
  return { sessionId, text: res.text };
}

async function readOnlyNode(c: Ctx, startGraph: TaskGraph, startNode: TaskNode) {
  const { config, store } = c.d;
  const wt = c.wt();
  const readRoots = config.research?.readRoots ?? [];
  const { graph, node, sessionId } = await ensureNodeSession(c, startGraph, startNode);
  const prompt =
    node.lastError !== null
      ? P.nodeResearchFixBrief(node, node.rounds, node.lastError)
      : P.nodeResearchBrief(c.issue, node, { readRoots }, artifactDocsOf(c.run));
  const tamperedMsg = `调研节点 \`${node.id}\` 的会话修改了工作区（提交或文件状态变了），自动化不信任这次调研结果。`;
  const meta = { nodeId: node.id, nodeRound: node.rounds };
  const res = await runReadOnlyTurn(c.h, {
    key: c.run.key,
    round: c.run.round,
    sessionId,
    worktree: wt,
    readRoots,
    prompt,
    who: `调研 (${node.id})`,
    tamperedMsg,
    meta,
  });
  const output = { ...FF.parseResearch(res.text), followups: [] };
  const checkCfg = {
    maxCriteria: config.maxCriteria,
    featureTypeId: config.featureTypeId,
    bugTypeId: config.bugTypeId,
    maxFollowups: 0,
  };
  const findings = FF.checkResearch(output, [node.goal], checkCfg);
  if (findings.length) {
    const errorText = `The loop's checks found:\n${findings.map((f) => `- ${f}`).join("\n")}`;
    store.appendProgress(c.run.key, c.run.round, `[${node.id}] ${errorText}`);
    return failNode(c, graph, node, {
      errorText,
      findings: errorText,
      stage: node.role,
      session: { kind: "research", id: sessionId },
      redact: (s) => redactSecrets(s, "问题摘要", "对应会话"),
      blockMsg: (n) =>
        `调研节点 \`${node.id}\`（${node.title}）的产出检查失败 ${n} 次达到上限：\n${F.head(errorText, 1500)}`,
    });
  }
  store.appendProgress(
    c.run.key,
    c.run.round,
    `[${node.id}] The reply passed the checks.\n\n${output.summary ?? ""}`,
  );
  const passed = passReportNode(
    c.h,
    graph,
    node.id,
    node.role,
    output.summary ?? "",
    output.report ?? "",
    { commitSha: null },
  );
  await advanceAfterPass(c, node, passed);
}

function verificationPass(c: Ctx, cwd: string, nodeId?: string) {
  const { config, workspace } = c.d;
  const sleep = c.d.sleep ?? ((ms: number) => Bun.sleep(ms));
  const results = new Map<string, T.ExecResult>();
  const nPart = nodeId === undefined ? {} : { nodeId };
  const runOnce: T.Exec = (argv, o) =>
    !workspace.verify
      ? c.d.exec(argv, o)
      : !argv.length
        ? Promise.resolve({ code: 1, output: "empty verify command", timedOut: false })
        : workspace.verify(
            { cwd: o.cwd, timeoutMs: o.timeoutMs },
            c.run.key,
            argv as [string, ...string[]],
          );
  const runReconnect: T.Exec = async (argv, o) => {
    let done = await runOnce(argv, o);
    for (
      let attempt = 1;
      done.disconnected === true && attempt <= config.maxInterruptRetries;
      attempt++
    ) {
      c.event("verify_interrupted", {
        round: c.run.round,
        ...nPart,
        command: argv.join(" "),
        attempt,
      });
      await sleep(250);
      done = await runOnce(argv, o);
    }
    if (done.disconnected === true) throw new F.NetworkWait(argv.join(" "));
    if (done.notAllowed !== undefined) throw new F.Blocked(V.notAllowedText(done.notAllowed));
    return done;
  };
  const exec: T.Exec = async (argv, o) => {
    const key = JSON.stringify(argv);
    const hit = results.get(key);
    if (hit !== undefined) return hit;
    let done = await runReconnect(argv, o);
    for (
      let attempt = 1;
      attempt <= config.maxVerifyRetries && done.code !== 0 && !done.timedOut;
      attempt++
    ) {
      done = await runReconnect(argv, o);
      c.event("verify_retried", {
        round: c.run.round,
        ...nPart,
        command: argv.join(" "),
        attempt,
        passed: done.code === 0 && !done.timedOut,
      });
    }
    results.set(key, done);
    return done;
  };
  return {
    exec,
    options: {
      cwd,
      env: workspace.verify ? {} : verifyEnv(c.d.env),
      timeoutMs: config.commandTimeoutMs,
    },
  };
}

async function runWholeVerify(c: Ctx): Promise<{ ok: true } | { ok: false; failures: string[] }> {
  const { config, store, clock, workspace } = c.d;
  const wt = c.wt();
  const at = c.at();
  await restoreNodeModules(c, wt);
  const files = await workspace.changedFiles(at, config.baseRef);
  const failures: string[] = [];
  if (!files.length) failures.push("There is no change on the branch.");
  if (G.findStrayArtifacts(files).length) {
    const stray = G.findStrayArtifacts(await workspace.changedFiles(at, config.baseRef, "ACMR"));
    if (stray.length)
      failures.push(
        `Stray backup or editor artifact(s) committed on the branch: ${stray.join(", ")}. Remove them, check \`git status\` for other unintended files, and commit.`,
      );
  }
  const { exec, options } = verificationPass(c, wt);
  const checks: { command: string; passed: boolean }[] = [];
  if (files.length && !failures.length)
    for (const argv of C.testLayers(files, config.verification)) {
      const done = await exec(argv, options);
      const { failed, note } = C.verifyOutcome(argv, done, config.verification);
      const passed = config.verification ? !failed : done.code === 0 && !done.timedOut;
      checks.push({ command: argv.join(" "), passed });
      if (!passed) {
        const why =
          done.code === 0 && !done.timedOut
            ? `did not pass: ${note.trim()}`
            : done.timedOut
              ? "timed out"
              : `failed (exit ${done.code})`;
        failures.push(`\`${argv.join(" ")}\` ${why}:\n${C.summarizeFailure(done.output).trim()}`);
        break;
      }
    }
  c.book.reset();
  if (!failures.length)
    for (const item of c.book.items) {
      const done = await c.book.verify(item.id, {
        exec,
        ...options,
        now: () => clock.now(),
        verification: config.verification,
      });
      if (done.status !== "passed")
        failures.push(
          `Criterion ${done.id} (${done.text}) did not pass:\n${C.summarizeFailure(done.evidence ?? "").trim()}`,
        );
    }
  store.saveCriteria(c.run.key, c.book);
  store.saveCi(c.run.key, { checks });
  const passed = c.book.items.filter((i) => i.status === "passed").length;
  c.event("verify", {
    round: c.run.round,
    checks: checks.length,
    criteria: c.book.items.length,
    passed,
  });
  return failures.length ? { ok: false, failures } : { ok: true };
}

type FailSpec = {
  errorText: string;
  findings: string | readonly string[];
  scope?: "node" | "whole";
  stage: string;
  session?: { kind: string; id: string };
  redact?: (s: string) => string;
  patch?: S.RunPatch;
  blockMsg: (n: number) => string;
};
async function failNode(c: Ctx, graph: TaskGraph, node: TaskNode, s: FailSpec) {
  const decision = F.judgeFixRound(node.rounds, c.d.config, "exclusive");
  const rounds = node.rounds + 1;
  const sc = s.scope ? { scope: s.scope } : {};
  if (decision.action === "block") {
    const bGraph = c.patch(graph, node.id, { status: "blocked", rounds, lastError: s.errorText });
    const evt = { nodeId: node.id, rounds, ...sc, blocked: true };
    if (s.patch)
      await c.save(s.patch, (tx) => {
        tx.saveGraph(bGraph);
        tx.event(c.run.key, "graph_node_failed", evt);
      });
    else {
      c.d.store.saveGraph(bGraph);
      c.event("graph_node_failed", evt);
    }
    throw new F.Blocked(s.blockMsg(rounds), "dev");
  }
  const rGraph = c.patch(graph, node.id, {
    status: "running",
    rounds: decision.nextRound,
    lastError: s.errorText,
    finishedAt: null,
  });
  const maxFixRounds = Math.max(1, c.d.config.maxFixRounds);
  await c.save({ ...s.patch, phase: "dev" }, (tx) => {
    tx.saveGraph(rGraph);
    tx.event(c.run.key, "graph_node_failed", {
      nodeId: node.id,
      rounds: decision.nextRound,
      ...sc,
      blocked: false,
    });
    if (decision.warn)
      TK.recordRoundWarn(tx, {
        run: c.run,
        issue: c.issue,
        nextRound: decision.nextRound,
        maxFixRounds,
        findings: s.findings,
        node: { id: node.id, title: node.title },
        stage: s.stage,
        ...(s.session ? { session: s.session } : {}),
        ...(s.redact ? { redact: s.redact } : {}),
      });
  });
}

const failDevNode = (
  c: Ctx,
  graph: TaskGraph,
  node: TaskNode,
  fs: readonly string[],
  scope: "node" | "whole",
  patch?: S.RunPatch,
) =>
  failNode(c, graph, node, {
    errorText: scope === "whole" ? `${P.WHOLE_VERIFY_MARKER}\n${fs.join("\n\n")}` : fs.join("\n\n"),
    findings: fs,
    scope,
    stage: scope === "whole" ? "verify" : "node",
    ...(node.sessionId !== null ? { session: { kind: "dev", id: node.sessionId } } : {}),
    ...(patch ? { patch } : {}),
    blockMsg: (n) =>
      `节点 \`${node.id}\`（${node.title}）${scope === "whole" ? "整单验收" : "局部验证"}失败 ${n} 次达到上限：\n${TK.clipFailureEntries(fs, 1500)}`,
  });

function finishGraph(tx: StoreOps, key: string, graph: TaskGraph, node: TaskNode) {
  tx.saveGraph(graph);
  tx.event(key, "graph_node_passed", passedEvt(node));
  tx.event(key, "graph_completed", { nodes: graph.nodes.length });
}

async function reopenLastDevNode(c: Ctx, failures: readonly string[]): Promise<boolean> {
  const graph = c.d.store.loadGraph(c.run.key);
  const target = graph?.nodes
    .filter((n) => n.role === "dev" && n.status !== "skipped")
    .sort((a, b) => b.position - a.position)[0];
  if (!graph || !target) return false;
  const reopened = c.patch(closeQaNodes(graph, c.now()), target.id, {
    status: "running",
    rounds: target.rounds,
    lastError: null,
    finishedAt: null,
  });
  await failDevNode(c, reopened, target, failures, "whole", {
    findings: null,
    devSessionId: target.sessionId,
    dev: { activeNodeId: target.id },
  });
  return true;
}

async function advanceAfterPass(c: Ctx, node: TaskNode, passedGraph: TaskGraph) {
  const next = G.nextReadyNode(passedGraph);
  if (next) {
    const nextG = startNode(c, passedGraph, next);
    const patch = {
      phase: (next.role === "qa" ? "qa" : "dev") as F.Phase,
      findings: null,
      dev: { activeNodeId: next.id },
    };
    return c.save(patch, (tx) => {
      tx.saveGraph(nextG);
      tx.event(c.run.key, "graph_node_passed", passedEvt(node));
    });
  }
  if (!G.isGraphComplete(passedGraph)) {
    c.d.store.saveGraph(passedGraph);
    throw new F.Blocked("执行图存在未完成但无法就绪的节点，请检查节点状态。");
  }
  await c.save({ phase: "verify", findings: null, dev: { activeNodeId: null } }, (tx) =>
    finishGraph(tx, c.run.key, passedGraph, node),
  );
}

async function verify(c: Ctx) {
  if (c.run.dev.activeNodeId != null) {
    const active = c.d.store
      .loadGraph(c.run.key)
      ?.nodes.find((n) => n.id === c.run.dev.activeNodeId);
    if (active === undefined || active.role === "dev") return nodeVerify(c);
  }
  const whole = await runWholeVerify(c);
  if (!whole.ok) {
    if (await reopenLastDevNode(c, whole.failures)) return;
    const failedCmds = c.book.items
      .filter((i) => i.status === "failed")
      .flatMap((i) => i.verify.map((a) => a.join(" ")));
    const fixVerify = failedCmds.length ? failedCmds : V.gateCommands(c.d.config.verification);
    return nextRound(c.h, c.run, c.issue, whole.failures.join("\n\n"), c.save, "dev", {
      fixTitle: "修复整单验收失败",
      fixVerify,
      stage: "verify",
      failureEntries: whole.failures,
    });
  }
  await c.save({ phase: "qa", dev: { bodyChanged: false } });
}

async function nodeVerify(c: Ctx) {
  const wt = c.wt();
  const at = c.at();
  c.h.need(c.run.dev.activeNodeId ?? undefined);
  await restoreNodeModules(c, wt);
  const { graph, node } = loadActiveNode(c);
  const { exec, options } = verificationPass(c, wt, node.id);
  const failures: string[] = [];
  for (const raw of node.verify) {
    const parsed = C.parseVerify(raw, c.d.config.verification);
    if (!parsed) {
      failures.push(`Disallowed node verify command: \`${raw}\``);
      break;
    }
    const argv = C.withStrict(parsed, c.d.config.verification);
    const done = await exec(argv, options);
    const { failed, note } = C.verifyOutcome(argv, done, c.d.config.verification);
    if (failed) {
      failures.push(
        `\`${argv.join(" ")}\` ${done.timedOut ? "timed out" : `exit ${done.code}`}:\n${note}${C.summarizeFailure(done.output).trim()}`,
      );
      break;
    }
  }
  if (failures.length) return failDevNode(c, graph, node, failures, "node");
  const isLast = graph.nodes.every(
    (n) => n.id === node.id || n.status === "passed" || n.status === "skipped",
  );
  if (isLast) {
    const whole = await runWholeVerify(c);
    if (!whole.ok) return failDevNode(c, graph, node, whole.failures, "whole");
  }
  await c.d.workspace.checkpoint(at, `${c.run.key} [${node.id}]: ${node.title}`);
  const gitHead = await c.d.workspace.head(at);
  const sha = gitHead.ok ? gitHead.sha : null;
  const artifacts: TaskNode["artifacts"] | undefined = sha
    ? [{ kind: "commit", label: sha.slice(0, 7), ref: sha }]
    : undefined;
  const donePatch = {
    status: "passed" as const,
    commitSha: sha,
    ...(artifacts ? { artifacts } : {}),
    lastError: null,
    finishedAt: c.now(),
  };
  const nextG = c.patch(graph, node.id, donePatch, null);
  if (!isLast) return advanceAfterPass(c, node, nextG);
  const patch = {
    phase: "qa" as const,
    findings: null,
    dev: { activeNodeId: null, bodyChanged: false },
  };
  await c.save(patch, (tx) => finishGraph(tx, c.run.key, nextG, node));
}

function resetBlockedNodeOnResume(h: F.FlowHost, run: DevRun) {
  const nodeId = run.dev.activeNodeId;
  if (nodeId == null) return;
  const graph = h.d.store.loadGraph(run.key);
  const node = graph?.nodes.find((n) => n.id === nodeId);
  if (graph && node && (node.status === "blocked" || node.status === "failed"))
    h.d.store.saveGraph(
      patchNode(h, graph, node.id, { status: "running", rounds: 0, lastError: null }),
    );
}

async function judge(
  h: F.FlowHost,
  qaSpec: F.Flow["qa"],
  start: S.RunRecord,
  issue: T.Issue,
  wt: string,
  before: string,
  prompt: string,
  save: F.Save,
): Promise<P.Verdict> {
  const { config, store } = h.d;
  let run = start;
  let last = "";
  const maxAttempts = Math.max(1, config.maxQaRetries + 1);
  const readRoots = qaSpec.readRoots(config);
  const turnOpts = {
    role: qaSpec.role,
    worktree: wt,
    timeoutMs: config.turnTimeoutMs,
    ...(readRoots ? { readRoots } : {}),
  };
  const swapSession = async () => {
    const created = await newQaSession(h, qaSpec, run, issue);
    await save({ qaSessionId: created });
    run = { ...run, qaSessionId: created };
    return created;
  };
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) {
      store.event(run.key, "qa_retry", { round: run.round, attempt, reason: last });
      await swapSession();
    }
    const res = await h
      .turn(run.key, h.need(run.qaSessionId ?? undefined), prompt, turnOpts)
      .catch(async (err) => {
        if (!(err instanceof T.SessionLost)) throw err;
        return h.turn(run.key, await swapSession(), prompt, turnOpts);
      });
    store.event(run.key, "qa_turn", { round: run.round, attempt, stop: res.stopReason });
    if (before !== (await h.snapshot(wt)))
      throw new F.Blocked("QA 会话修改了工作区，自动化不信任这次审查结果。");
    if (res.timedOut || res.stopReason !== "end_turn") {
      last = res.timedOut
        ? "QA 会话单回合超时被取消。"
        : `QA 会话回合异常结束（${res.stopReason}）。`;
      continue;
    }
    const checked = P.checkQaVerdict(res.text);
    if (checked.ok) return checked.verdict;
    last = checked.reason;
  }
  throw new F.Blocked(
    `QA 系统故障（不是${qaSpec.subject}问题）：共尝试 ${maxAttempts} 次仍没有可用的审查结论。最后一次：${last}`,
  );
}

type QaDoneOpts = {
  to: "dev" | "research";
  passPatch: S.RunPatch;
  failOpts?: Omit<NextRoundOpts, "graph">;
  withHeadSha?: boolean;
};
export async function runGraphQa(
  h: F.FlowHost,
  qaSpec: F.Flow["qa"],
  run: S.RunRecord,
  issue: T.Issue,
  wt: string,
  nodeCtx: { graph: TaskGraph; node: TaskNode } | undefined,
  buildPrompt: (graph: TaskGraph | undefined) => Promise<string> | string,
  save: F.Save,
  done: QaDoneOpts,
) {
  const { config, store, workspace } = h.d;
  let graph = nodeCtx?.graph;
  const node = nodeCtx?.node;
  const recordSession: F.Save = async (patch, also) => {
    if (!node || !graph || patch.qaSessionId == null) return save(patch, also);
    const next = patchNode(h, graph, node.id, { sessionId: patch.qaSessionId });
    graph = next;
    return save(patch, (tx) => {
      also?.(tx);
      tx.saveGraph(next);
    });
  };
  const before = await h.snapshot(wt);
  const prompt = await buildPrompt(graph);
  const verdict = await judge(h, qaSpec, run, issue, wt, before, prompt, recordSession).catch(
    (err) => {
      if (err instanceof F.Blocked && node && graph)
        store.saveGraph(
          patchNode(h, graph, node.id, { status: "blocked", lastError: err.message }),
        );
      throw err;
    },
  );
  const vTag: "pass" | "fail" = verdict.pass ? "pass" : "fail";
  let finished: TaskGraph | undefined;
  if (node && graph) {
    const gitHead = done.withHeadSha ? await workspace.head(where(h, wt)) : null;
    const sha = gitHead?.ok ? gitHead.sha : null;
    const quiet = verdict.pass && !verdict.findings.length;
    const headFields = done.withHeadSha ? { commitSha: sha, verdictRef: sha || null } : {};
    const artifacts: TaskNode["artifacts"] = quiet ? [] : [{ kind: "report", label: "QA 报告" }];
    const p = {
      status: "passed" as const,
      verdict: vTag,
      ...headFields,
      report: quiet ? null : P.formatFindings(verdict),
      artifacts,
      lastError: null,
      finishedAt: nowOf(h),
    };
    finished = patchNode(h, graph, node.id, p, null);
  }
  const commit: F.Save = (patch, also) =>
    save(patch, (tx) => {
      if (finished && node) {
        tx.saveGraph(finished);
        tx.event(run.key, "graph_qa_done", { nodeId: node.id, verdict: vTag });
      }
      also?.(tx);
    });
  if (!verdict.pass) {
    if (finished && F.judgeFixRound(run.round, config).action === "block") {
      store.saveGraph(finished);
      store.event(run.key, "graph_qa_done", { nodeId: node?.id ?? "", verdict: "fail" });
    }
    const findings = `Independent review found:\n${P.formatFindings(verdict)}`;
    return nextRound(h, run, issue, findings, commit, done.to, {
      ...done.failOpts,
      ...(finished ? { graph: finished } : {}),
    });
  }
  await commit(done.passPatch);
}

type AddQaFn = (
  g: TaskGraph,
  nowIso: string,
) => Promise<{ graph: TaskGraph; node: TaskNode }> | { graph: TaskGraph; node: TaskNode };
export async function startQaGraphNode<R extends S.RunRecord>(
  h: F.FlowHost,
  qaSpec: F.Flow["qa"],
  start: R,
  issue: T.Issue,
  graph0: TaskGraph,
  matchOpen: (n: TaskNode) => boolean,
  addQa: AddQaFn,
  save: F.Save,
  opts?: { alwaysNewSession?: boolean; withActiveNode?: boolean },
): Promise<{ graph: TaskGraph; node: TaskNode; run: R }> {
  const now = nowOf(h);
  const open = graph0.nodes.find((n) => n.role === "qa" && isOpenStatus(n.status) && matchOpen(n));
  const added = open ? { graph: graph0, node: open } : await addQa(graph0, now);
  const id = added.node.id;
  const target = added.graph.nodes.find((n) => n.id === id) as TaskNode;
  const inputs = G.collectUpstreamInputs(added.graph, target.dependsOn);
  let graph = G.updateGraphNode(
    added.graph,
    id,
    { status: "running", startedAt: open?.startedAt ?? now, inputs },
    now,
    id,
  );
  let run = start;
  if (opts?.withActiveNode) {
    await save({ dev: { activeNodeId: id } }, (tx) => {
      tx.saveGraph(graph);
      if (!open) tx.event(run.key, "graph_qa_added", { nodeId: id });
    });
    run = { ...run, dev: { ...(run as unknown as DevRun).dev, activeNodeId: id } };
  }
  if (opts?.alwaysNewSession || open?.sessionId == null || run.qaSessionId === null) {
    const sid = await newQaSession(h, qaSpec, run, issue);
    const replaced = opts?.alwaysNewSession ? open?.sessionId : undefined;
    graph = G.updateGraphNode(graph, id, { sessionId: sid }, now, id);
    const patch = {
      qaSessionId: sid,
      ...(replaced != null ? { replacedSessions: [...run.replacedSessions, replaced] } : {}),
    };
    await save(patch, (tx) => {
      tx.saveGraph(graph);
      if (!opts?.withActiveNode && !open) tx.event(run.key, "graph_qa_added", { nodeId: id });
    });
    run = { ...run, qaSessionId: sid };
  } else if (!opts?.withActiveNode) await save({}, (tx) => tx.saveGraph(graph));
  return { graph, node: graph.nodes.find((n) => n.id === id) as TaskNode, run };
}

async function qa(c: Ctx) {
  let { run } = c;
  const { config, store, workspace } = c.d;
  const wt = c.wt();
  const at = c.at();
  const graph0 = store.loadGraph(run.key);
  let nodeCtx: { graph: TaskGraph; node: TaskNode } | undefined;
  if (graph0) {
    const addQa: AddQaFn = async (g, nowIso) => {
      const gitHead = await workspace.head(at);
      const verify = store.loadCi(run.key).checks.map((ck) => ck.command);
      return G.appendQaNode(g, {
        commitSha: gitHead.ok ? gitHead.sha : "",
        verify,
        nowIso,
        verification: config.verification,
      });
    };
    const qaOpts = { alwaysNewSession: true, withActiveNode: true };
    const started = await startQaGraphNode(
      c.h,
      DEV_QA,
      run,
      c.issue,
      graph0,
      (n) => n.id === run.dev.activeNodeId,
      addQa,
      c.save,
      qaOpts,
    );
    nodeCtx = { graph: started.graph, node: started.node };
    run = started.run;
  } else {
    const first = await newQaSession(c.h, DEV_QA, run, c.issue);
    await c.save({ qaSessionId: first });
    run = { ...run, qaSessionId: first };
  }
  const buildPrompt = async (graph: TaskGraph | undefined) => {
    const [diff, unexpected] = [
      await workspace.diff(at, config.baseRef),
      await unexpectedIn(c.h, at, graph),
    ];
    const checks = store
      .loadCi(run.key)
      .checks.map((ck) => `- ${ck.command}: ${ck.passed ? "passed" : "failed"}`)
      .join("\n");
    const earlier = graph?.nodes
      .filter((n) => n.role === "qa" && n.id !== nodeCtx?.node.id && n.report !== null)
      .at(-1)?.report;
    const docs = await docTexts({ ...c, run }, ["Spec", "Design", "Plan"]);
    return P.qaBrief(
      config.roles.qa.instructions,
      c.issue,
      c.book.items,
      diff,
      checks || "(none)",
      run.dev.resolvedFiles,
      docs,
      graph,
      earlier ?? undefined,
      unexpected,
      artifactDocsOf(run),
    );
  };
  const failOpts = {
    fixTitle: "修复独立 QA 审查问题",
    fixVerify: V.gateCommands(config.verification),
    stage: "qa",
  };
  const gitHead = await workspace.head(at);
  const headSha = gitHead.ok ? gitHead.sha : null;
  const prevDoc = run.dev.resultDoc ?? null;
  const nextResultDoc: S.ResultDocState | null =
    prevDoc === null
      ? null
      : headSha !== null && prevDoc.headSha === headSha && prevDoc.stale !== true
        ? prevDoc
        : { ...prevDoc, stale: true };
  await runGraphQa(c.h, DEV_QA, run, c.issue, wt, nodeCtx, buildPrompt, c.save, {
    to: "dev",
    passPatch: { phase: "result_doc", dev: { activeNodeId: null, resultDoc: nextResultDoc } },
    failOpts,
    withHeadSha: true,
  });
}

const resultDocTitle = (key: string, issueTitle: string, version: number): string =>
  version <= 1 ? `${key} 结果文档：${issueTitle}` : `${key} 结果文档（v${version}）：${issueTitle}`;

async function generateResultDoc(c: Ctx): Promise<string> {
  const { config, store, workspace } = c.d;
  const wt = c.wt();
  const at = c.at();
  const checks = store.loadCi(c.run.key).checks;
  const diff = await workspace.diff(at, config.baseRef);
  const maxAttempts = Math.max(1, config.maxQaRetries + 1);
  const turnOpts = {
    role: "result_doc" as const,
    worktree: wt,
    timeoutMs: config.turnTimeoutMs,
  };
  let sid: string | undefined;
  let currentSid: string | null = c.run.dev.resultDocSessionId ?? null;
  let replacedSessions = [...c.run.replacedSessions];
  let retryNote: string | undefined;
  let last = "未产出有效结果文档。";
  const openSession = async () => {
    const created = await createWtSession(
      c.h,
      c.run.key,
      c.issue.number,
      "result_doc",
      `[${c.run.key}] Result Doc`,
    );
    if (currentSid !== null && !replacedSessions.includes(currentSid)) {
      replacedSessions = [...replacedSessions, currentSid];
    }
    currentSid = created.sessionId;
    await c.save({
      replacedSessions,
      dev: { resultDocSessionId: created.sessionId },
    });
    return created.sessionId;
  };
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) c.event("result_doc_retry", { round: c.run.round, attempt, reason: last });
    let res: T.TurnResult;
    const before = await c.h.snapshot(wt);
    try {
      if (sid === undefined) sid = await openSession();
      const prompt = RD.resultDocBrief({
        instructions: config.roles.result_doc.instructions,
        issue: c.issue,
        criteria: c.book.items,
        checks,
        diff,
        ...(retryNote ? { retryNote } : {}),
      });
      res = await c.h.turn(c.run.key, sid, prompt, turnOpts).catch(async (err) => {
        if (!(err instanceof T.SessionLost)) throw err;
        sid = await openSession();
        return c.h.turn(c.run.key, sid, prompt, turnOpts);
      });
    } catch (err) {
      if (err instanceof F.NetworkWait || err instanceof F.Blocked) throw err;
      last = F.tail(err instanceof Error ? err.message : String(err));
      retryNote = undefined;
      sid = undefined;
      continue;
    }
    c.event("result_doc_turn", { round: c.run.round, attempt, stop: res.stopReason });
    if (before !== (await c.h.snapshot(wt)))
      throw new F.Blocked("结果文档会话修改了工作区，自动化不信任这次结果文档。");
    if (res.timedOut || res.stopReason !== "end_turn") {
      last = res.timedOut
        ? "结果文档会话单回合超时被取消。"
        : `结果文档会话回合异常结束（${res.stopReason}）。`;
      retryNote = undefined;
      sid = undefined;
      continue;
    }
    const parsed = RD.parseResultDoc(res.text);
    if (!parsed) {
      last = "回复缺少 `result-doc` 代码块。";
      retryNote = last;
      continue;
    }
    const checked = RD.validateResultDoc(parsed, {
      issueDescription: c.issue.description,
      criteria: c.book.items,
      checks,
    });
    if (!checked.ok) {
      last = checked.reasons.join("；");
      retryNote = checked.reasons.map((r) => `- ${r}`).join("\n");
      continue;
    }
    const secrets = findSecrets(parsed);
    if (secrets.length > 0) {
      c.event("secrets_found", { kinds: secrets.join(","), phase: "result_doc" });
      throw new F.Blocked(`结果文档包含疑似凭据（${secrets.join("、")}），未发布。请检查后重试。`);
    }
    return parsed;
  }
  throw new F.Blocked(`结果文档生成失败（已尝试 ${maxAttempts} 次）：${last}`);
}

async function resultDoc(c: Ctx): Promise<void> {
  const { config, tracker, store, workspace } = c.d;
  const gitHead = await workspace.head(c.at());
  const headSha = gitHead.ok ? gitHead.sha : null;
  let doc: S.ResultDocState | null = c.run.dev.resultDoc ?? null;
  const saveDoc = async (next: S.ResultDocState) => {
    doc = next;
    await c.save({ dev: { resultDoc: next } });
  };
  const needsGenerate =
    doc === null ||
    doc.stale === true ||
    (headSha !== null && doc.headSha != null && doc.headSha !== headSha);
  if (needsGenerate) {
    const content = await generateResultDoc(c);
    if (doc !== null && doc.docId !== null && content.trim() === doc.content.trim()) {
      await saveDoc({ ...doc, headSha, stale: false });
    } else if (doc !== null && doc.docId !== null && tracker.updateDocument) {
      await saveDoc({
        ...doc,
        content,
        version: (doc.version ?? 1) + 1,
        headSha,
        stale: false,
        pendingUpdate: true,
        previousDocId: null,
      });
    } else {
      const version = doc?.docId != null ? (doc.version ?? 1) + 1 : (doc?.version ?? 1);
      const title = resultDocTitle(c.run.key, c.issue.title, version);
      await saveDoc({
        title,
        content,
        docId: null,
        docLinked: false,
        version,
        headSha,
        stale: false,
        pendingUpdate: false,
        previousDocId: doc?.docId ?? null,
      });
    }
  }
  const current = c.h.need(doc ?? undefined);
  if (current.docId !== null && current.pendingUpdate === true) {
    if (!tracker.updateDocument) {
      const version = (current.version ?? 1) + 1;
      await saveDoc({
        ...current,
        title: resultDocTitle(c.run.key, c.issue.title, version),
        docId: null,
        docLinked: false,
        version,
        pendingUpdate: false,
        previousDocId: current.docId,
      });
    } else {
      try {
        await tracker.updateDocument(current.docId, current.title, current.content);
        await saveDoc({ ...current, pendingUpdate: false });
        c.event("result_doc_updated", { docId: current.docId, version: current.version });
      } catch (err) {
        if (err instanceof F.NetworkWait || err instanceof F.Blocked) throw err;
        throw new F.Blocked(
          `发布结果文档失败（更新文档出错）：${F.tail(err instanceof Error ? err.message : String(err))}`,
        );
      }
    }
  }
  const afterUpdate = c.h.need(doc ?? undefined);
  if (afterUpdate.docId === null) {
    try {
      const docs = await tracker.listDocuments();
      const folder = docs.find((d) => d.parentId === null && d.title === "结果文档");
      const parentId = folder?.id ?? null;
      let foundId: number | undefined;
      let version = afterUpdate.version ?? 1;
      let title = afterUpdate.title;
      const candidates = docs.filter((d) => d.parentId === parentId && d.title === title);
      for (const d of candidates) {
        if ((await tracker.getDocumentContent(d.id)).trim() === afterUpdate.content.trim()) {
          foundId = d.id;
          break;
        }
      }
      if (foundId === undefined && candidates.length > 0) {
        const usedTitles = new Set(docs.filter((d) => d.parentId === parentId).map((d) => d.title));
        while (usedTitles.has(title)) {
          version += 1;
          title = resultDocTitle(c.run.key, c.issue.title, version);
        }
      }
      const docId =
        foundId ?? (await tracker.createDocument(parentId, title, afterUpdate.content)).id;
      await saveDoc({ ...afterUpdate, title, version, docId });
      c.event(foundId !== undefined ? "result_doc_reused" : "result_doc_created", { docId });
    } catch (err) {
      if (err instanceof F.NetworkWait || err instanceof F.Blocked) throw err;
      throw new F.Blocked(
        `发布结果文档失败（创建文档出错）：${F.tail(err instanceof Error ? err.message : String(err))}`,
      );
    }
  }
  const saved = c.h.need(doc ?? undefined);
  const docId = c.h.need(saved.docId ?? undefined);
  if (!saved.docLinked) {
    try {
      await tracker.linkDocument(c.issue, docId);
      await saveDoc({ ...saved, docLinked: true });
      c.event("result_doc_linked", { docId });
    } catch (err) {
      if (err instanceof F.NetworkWait || err instanceof F.Blocked) throw err;
      throw new F.Blocked(
        `发布结果文档失败（关联文档到工单出错）：${F.tail(err instanceof Error ? err.message : String(err))}`,
      );
    }
  }
  const linked = c.h.need(doc ?? undefined);
  if (linked.previousDocId != null && linked.previousDocId !== docId) {
    if (tracker.unlinkDocument) {
      try {
        await tracker.unlinkDocument(c.issue, linked.previousDocId);
        c.event("result_doc_unlinked", { docId: linked.previousDocId });
      } catch (err) {
        if (err instanceof F.NetworkWait || err instanceof F.Blocked) throw err;
        throw new F.Blocked(
          `发布结果文档失败（取消关联旧文档出错）：${F.tail(err instanceof Error ? err.message : String(err))}`,
        );
      }
    }
    await saveDoc({ ...linked, previousDocId: null });
  }
  const finalDoc = c.h.need(doc ?? undefined);
  if (config.docsBase?.startsWith("https://")) {
    const graph = store.loadGraph(c.run.key);
    const node =
      graph?.nodes.filter((n) => n.role === "qa" && n.status === "passed").at(-1) ??
      graph?.nodes.filter((n) => n.status === "passed").at(-1);
    const ref = `${config.docsBase}/${docId}`;
    if (graph && node && !node.artifacts.some((a) => a.kind === "document" && a.ref === ref)) {
      const artifacts = [
        ...node.artifacts,
        { kind: "document" as const, label: finalDoc.title, ref },
      ];
      store.saveGraph(patchNode(c.h, graph, node.id, { artifacts }, undefined));
    }
  }
  await c.save({ phase: "delivering" });
}

export async function nextRound(
  h: F.FlowHost,
  run: S.RunRecord,
  issue: Pick<T.Issue, "id" | "number">,
  findings: string,
  save: F.Save,
  to: "dev" | "research" = "dev",
  opts?: NextRoundOpts,
) {
  if (!opts?.skipRoundEvent) h.d.store.event(run.key, "round_failed", { round: run.round });
  const decision = F.judgeFixRound(run.round, h.d.config);
  if (decision.action === "block" && !opts?.allowOverRoundLimit) {
    const detail = opts?.failureEntries
      ? TK.clipFailureEntries(opts.failureEntries, 1500)
      : F.head(findings, 1500);
    if (to === "research") await save({ findings });
    throw new F.Blocked(
      `修复了 ${run.round} 轮仍未通过。最后一次的问题：\n${detail}`,
      to === "research" ? "research" : undefined,
    );
  }
  const roundTo = run.round + 1;
  const warnFor = (session?: { kind: string; id: string }) =>
    decision.action === "continue" && decision.warn
      ? (tx: StoreOps) =>
          TK.recordRoundWarn(tx, {
            run,
            issue,
            nextRound: roundTo,
            maxFixRounds: h.d.config.maxFixRounds,
            findings: opts?.failureEntries ?? findings,
            stage: opts?.stage ?? (to === "research" ? "research" : "qa"),
            ...(opts?.redact ? { redact: opts.redact } : {}),
            ...(session ? { session } : {}),
          })
      : undefined;
  if (to === "dev" && run.kind === "dev") {
    const graph = opts?.graph ?? h.d.store.loadGraph(run.key);
    if (graph) {
      const now = nowOf(h);
      const title = opts?.fixTitle ?? `修复整单问题 #${roundTo}`;
      const appended = G.appendFixNode(closeQaNodes(graph, now), {
        title,
        goal: findings,
        verify: opts?.fixVerify ?? V.gateCommands(h.d.config.verification),
        nowIso: now,
        verification: h.d.config.verification,
      });
      if (!appended.ok) throw new F.Blocked(appended.reason);
      const activeG = patchNode(h, appended.graph, appended.node.id, {
        status: "running",
        startedAt: now,
      });
      const also = warnFor(undefined);
      const patch: S.RunPatch = {
        ...opts?.extraPatch,
        phase: "dev",
        round: roundTo,
        findings,
        dev: { ...opts?.extraPatch?.dev, activeNodeId: appended.node.id },
      };
      return save(patch, (tx) => {
        tx.saveGraph(activeG);
        tx.event(run.key, "graph_fix_added", {
          nodeId: appended.node.id,
          round: roundTo,
          totalNodes: activeG.nodes.length,
        });
        also?.(tx);
      });
    }
  }
  const fallback =
    opts?.session ??
    (to === "dev" && run.devSessionId !== null ? { kind: "dev", id: run.devSessionId } : undefined);
  await save({ ...opts?.extraPatch, phase: to, round: roundTo, findings }, warnFor(fallback));
}

export const devFlow = (host: F.FlowHost): F.Flow => {
  const x: Dev = { h: host, kept: new Set(), greenSeen: new Map() };
  const mk = (p: { run: S.RunRecord; issue: T.Issue; book: C.CriteriaBook; save: F.Save }) =>
    makeCtx(host, asDev(p.run), p.issue, p.book, p.save);
  const emptyBook = C.CriteriaBook.fromSpecs([]);
  let lastWatch = 0;
  let lastMergeWatch = 0;
  return {
    kind: "dev",
    phases: {
      claimed: { field: "dev", step: (p) => claim(mk(p)) },
      graph_plan: { field: "dev", step: (p) => graphPlan(mk(p)) },
      dev: { field: "dev", step: (p) => dev(mk(p), p.announce), announces: true },
      verify: { field: "verify", step: (p) => verify(mk(p)) },
      qa: { field: "qa", step: (p) => qa(mk(p)) },
      result_doc: { field: "qa", step: (p) => resultDoc(mk(p)) },
      delivering: {
        field: "ci",
        step: (p) => deliver(host, asDev(p.run), p.issue, p.book, p.save),
      },
      ci: { field: "ci", step: (p) => ci(x, mk(p)) },
      review: {
        field: "review",
        step: async (p): Promise<F.StepResult | undefined> => {
          const done = await review(x, mk(p));
          if (!done) return undefined;
          await host.clear(p.run, p.issue);
          return {
            status: "delivered",
            key: p.run.key,
            prUrl: done.prUrl,
            autoMerge: done.autoMerge,
          };
        },
      },
    },
    firstPhase: "dev",
    qa: DEV_QA,
    enabled: () => true,
    open(accepted, issue) {
      if (accepted.kind !== "dev") throw new Error(`a ${accepted.kind} work item is not a dev run`);
      const graph = accepted.graphSpecs
        ? G.buildGraph(
            issue.key,
            accepted.graphSource ?? "plan_doc",
            accepted.graphSpecs,
            nowOf(host),
          )
        : undefined;
      const dev = S.DevStateSchema.parse({
        fullFlowDocs: accepted.docs ?? [],
        ...(accepted.artifactDocs?.length ? { artifactDocs: accepted.artifactDocs } : {}),
        bodyHash: bodyHashOf(issue),
      });
      const claimed = {
        criteria: accepted.specs.length,
        ...(accepted.docs ? { fullFlow: true } : {}),
        ...(accepted.artifactDocs?.length ? { artifactDocs: accepted.artifactDocs.length } : {}),
        ...(graph ? { graphNodes: graph.nodes.length } : {}),
      };
      const events = accepted.artifactDocUpdated
        ? [{ kind: ARTIFACT_DOCS_UPDATED_EVENT, data: accepted.artifactDocUpdated }]
        : undefined;
      return {
        specs: accepted.specs,
        state: { kind: "dev", dev },
        claimed,
        ...(events ? { events } : {}),
        ...(graph ? { graph } : {}),
      };
    },
    async watch() {
      const { config, store, clock, log, forge } = host.d;
      const now = clock.now().getTime();
      if (
        config.moveToDoneOnMerge &&
        (lastMergeWatch === 0 || now - lastMergeWatch >= config.mergePollIntervalMs)
      ) {
        lastMergeWatch = now;
        for (const run of store.uncleanedTerminal())
          await followMerge(host.d, run).catch((err) =>
            log(`merge watch: ${run.key}: ${err instanceof Error ? err.message : String(err)}`),
          );
      }
      if (lastWatch !== 0 && now - lastWatch < config.ciPollIntervalMs) return;
      lastWatch = now;
      const rows = store.transaction((tx) => ({ waits: tx.waits(), due: tx.dueWaits() }));
      for (const run of await store.unfinished()) {
        if (run.kind !== "dev" || run.phase !== "ci") continue;
        const { ciWait, prUrl } = asDev(run).dev;
        if (!ciWait || !prUrl) continue;
        const subject = ciSubject(config.repoSlug, prUrl, ciWait.sha);
        const row = rows.waits.find((w) => w.owner === run.key && w.subject === subject);
        if (!row || rows.due.some((w) => w.owner === run.key)) continue;
        try {
          const res = await PR.readCiOnce({
            staleFailedUrls: new Set(ciWait.staleFailedUrls),
            prRef: prUrl,
            requiredChecks: config.ciChecks,
            expectedHeadSha: ciWait.sha,
            sinceMs: new Date(ciWait.since).getTime(),
            forge,
            cwd: run.worktree ?? config.repoRoot,
            commandTimeoutMs: config.commandTimeoutMs,
            withLogs: false,
          });
          if (res.outcome === "error")
            log(`ci watch: cannot read the CI of ${run.key}: ${F.tail(res.error)}`);
          else if (res.outcome !== "pending")
            store.transaction((tx) =>
              tx.signal(`${subject}:settled:${row.createdAt}`, subject, "poll"),
            );
        } catch (err) {
          log(
            `ci watch: cannot read the CI of ${run.key}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    },
    stillWanted: (run) => TK.ticketStillWanted(host, run),
    stillMine: (run) => TK.ticketStillMine(host, run),
    recheck: (run, byPerson) =>
      run.phase === "qa" ||
      run.phase === "result_doc" ||
      run.phase === "delivering" ||
      (byPerson && (run.phase === "ci" || run.phase === "review"))
        ? "verify"
        : undefined,
    async beforePhase({ run, issue, save, rebase }) {
      const c = makeCtx(host, asDev(run), issue, emptyBook, save);
      if (c.run.dev.fullFlowDocs.length) await checkDocs(c, rebase);
      else if (c.run.dev.artifactDocs?.length) {
        const updated = await TK.checkArtifactDocUpdates(host, c.issue.key, c.run.dev.artifactDocs);
        if (updated) {
          await c.save({ dev: { artifactDocs: updated.nextDocs } }, (tx) => {
            tx.event(c.run.key, ARTIFACT_DOCS_UPDATED_EVENT, updated.eventData);
          });
        }
      }
      return c.run.dev.prUrl !== null ? guardPr(c) : undefined;
    },
    async putBack(run) {
      const cur = asDev(run);
      const saved = cur.dev.conflict;
      if (saved?.state === "dev" && saved.preMergeSha !== undefined && cur.worktree !== null) {
        const failed = await rollbackMerge(host, cur.worktree, saved.preMergeSha);
        if (failed !== "") throw new Error(`conflict rollback on resume failed: ${failed}`);
      }
      resetBlockedNodeOnResume(host, cur);
      return {
        ...cur,
        dev: {
          ...cur.dev,
          ciRound: 0,
          ciWait: null,
          conflictRound: 0,
          conflict: null,
          resolvedFiles: [],
        },
      };
    },
    async reread(run, issue) {
      const cur = asDev(run);
      if (cur.dev.fullFlowDocs.length) return undefined;
      const hash = bodyHashOf(issue);
      if (cur.dev.bodyHash === hash) return undefined;
      const pre = FF.preflightWithBodyGraph(issue, host.d.config);
      if (!pre.ok || pre.kind !== "dev") {
        const reasons = pre.ok ? ["工单不再是开发工单"] : pre.reasons;
        await TK.sendBack(host, issue, reasons);
        return { rejected: reasons };
      }
      const prevSpecs = host.d.store
        .loadCriteria(run.key)
        .items.map(({ text, verify: v }) => ({ text, verify: v }));
      const same = JSON.stringify(pre.specs) === JSON.stringify(prevSpecs);
      if (rereadBodyGraph(host, cur, pre))
        return {
          run: {
            ...cur,
            resumeFrom: "graph_plan",
            dev: {
              ...cur.dev,
              bodyHash: hash,
              bodyChanged: true,
              activeNodeId: null,
              resultDoc: cur.dev.resultDoc ? { ...cur.dev.resultDoc, stale: true } : null,
            },
          },
          ...(same ? {} : { book: C.CriteriaBook.fromSpecs(pre.specs) }),
        };
      if (cur.dev.bodyHash == null && same)
        return { run: { ...cur, dev: { ...cur.dev, bodyHash: hash } } };
      const noted = {
        ...cur.dev,
        bodyHash: hash,
        bodyChanged: true,
        resultDoc: cur.dev.resultDoc ? { ...cur.dev.resultDoc, stale: true } : null,
      };
      if (same) return { run: { ...cur, dev: noted } };
      const f = cur.resumeFrom;
      const resumeFrom = f === null || f === "claimed" || f === "dev" ? f : "verify";
      return { run: { ...cur, resumeFrom, dev: noted }, book: C.CriteriaBook.fromSpecs(pre.specs) };
    },
    afterRemoved: () => ({
      dev: { reviewSessionId: null, resultDocSessionId: null, prUrl: null, activeNodeId: null },
    }),
    forget(key) {
      x.greenSeen.delete(key);
      for (const id of x.kept) if (id.startsWith(`${key}:`)) x.kept.delete(id);
    },
    block: (a) =>
      TK.blockTicket(host, a, {
        firstPhase: "dev",
        session: `Dev 会话「[${a.run.key}] Dev」`,
        redact: (s) => s,
      }),
    async whenDone(run) {
      const { config, forge, tracker } = host.d;
      const prUrl = asDev(run).dev.prUrl;
      if (!prUrl) return "keep";
      const read = await forge.prState(where(host, config.repoRoot), prUrl);
      if (!read.ok) return "keep";
      if (read.state === "CLOSED") return { note: "cleanup_skipped_unmerged" };
      if (read.state !== "MERGED") return "keep";
      const waitsForDone =
        config.moveToDoneOnMerge &&
        (await tracker.get(run.issueNumber)).columnId === config.columns.inReview;
      return waitsForDone ? "keep" : "remove";
    },
  };
};

async function followMerge(deps: F.Deps, run: S.RunRecord): Promise<void> {
  const { config, store, forge, tracker } = deps;
  if (run.kind !== "dev" || run.phase !== "done") return;
  const prUrl = run.dev.prUrl;
  if (prUrl === null) return;
  const issue = await tracker.get(run.issueNumber);
  if (issue.columnId !== config.columns.inReview) return;
  const read = await forge
    .prState({ cwd: config.repoRoot, timeoutMs: config.commandTimeoutMs }, prUrl)
    .catch(() => undefined);
  if (!read?.ok) return;
  if (read.state === "CLOSED") {
    if (!store.latestEvent(run.key, "pr_closed_unmerged"))
      store.event(run.key, "pr_closed_unmerged", { prUrl });
    return;
  }
  if (read.state !== "MERGED") return;
  const dedupe = `merged-done:${run.key}:${prUrl}`;
  store.transaction((tx) => {
    const fresh = RC.writeIntent(tx, {
      run: run.key,
      issue,
      kind: "move",
      dedupe,
      payload: { to: "done", from: "inReview" },
    });
    RC.writeIntent(tx, {
      run: run.key,
      issue,
      kind: "comment",
      dedupe: `${dedupe}:comment`,
      payload: { body: `MR 已合并：${prUrl}` },
    });
    if (fresh) tx.event(run.key, "merged_to_done", { prUrl });
  });
}

const CI_RECHECK_MS = 10 * 60_000;
const ciSubject = (repoSlug: string | null, prUrl: string, sha: string) =>
  `ci:${repoSlug ?? prUrl}@${sha}`;
function parsePrRef(
  prUrl: string,
  repoSlug: string | null,
  prNumber?: number | null,
): { repo: string; pr: number } | null {
  const s = prUrl.trim();
  const m = /^https?:\/\/[^/]+\/(.+?)\/(?:-\/merge_requests|pull)\/(\d+)(?:[/?#]|$)/i.exec(s);
  if (m) return { repo: (m[1] as string) || repoSlug || "", pr: Number(m[2]) };
  const n = /^[#!]?(\d+)$/.exec(s);
  if (n && repoSlug) return { repo: repoSlug, pr: Number(n[1]) };
  return prNumber != null && prNumber > 0 && repoSlug ? { repo: repoSlug, pr: prNumber } : null;
}

async function prState(c: Ctx): Promise<{ prUrl: string; state: PrState }> {
  const prUrl = c.h.need(c.run.dev.prUrl ?? undefined);
  const at = c.at(c.run.worktree ?? c.d.config.repoRoot);
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = await c.net("gh pr view", () => c.d.forge.prState(at, prUrl));
    if (read.ok) return { prUrl, state: read.state };
    last = read.error;
  }
  throw new F.Blocked(`读取 PR 状态失败：${F.tail(last)}`);
}

async function closedBlock(c: Ctx, prUrl: string): Promise<never> {
  c.event("pr_closed", { phase: c.run.phase });
  await c.d.forge
    .cancelPipeline(c.at(c.run.worktree ?? c.d.config.repoRoot), prUrl)
    .catch(() => undefined);
  throw new F.Blocked(
    `PR 已被关闭（未合并），需人接手：${prUrl}。自动化不会再往该分支推送，也不会重开 PR。要继续，请先重新打开该 PR，再把工单放回 Todo。`,
  );
}

async function guardPr(c: Ctx): Promise<F.StepResult | undefined> {
  const { prUrl, state } = await prState(c);
  if (state === "OPEN") return undefined;
  if (state === "CLOSED") return closedBlock(c, prUrl);
  await c.save({ phase: "done", dev: { reviewCommented: undefined } }, (tx) => {
    const body = `PR 已在自动化之外合并：${prUrl}。按已交付处理，不再重复开 PR。`;
    TK.tellTicket(tx, c.run, c.issue, `merged-outside:${c.run.key}:${prUrl}`, {
      body,
      to: "done",
    });
    tx.event(c.run.key, "delivered", { prUrl, rounds: c.run.round, autoMerge: false });
  });
  return { status: "delivered", key: c.run.key, prUrl, autoMerge: false };
}

async function confirmMerged(c: Ctx, prUrl: string, wt: string): Promise<"merged" | "conflict"> {
  const { config } = c.d;
  const sleep = c.d.sleep ?? ((ms: number) => Bun.sleep(ms));
  const polls = Math.max(
    1,
    Math.ceil(config.mergeTimeoutMs / Math.max(1, config.mergePollIntervalMs)),
  );
  const at = c.at(wt);
  let last = "仍在等待 GitHub 自动合并";
  for (let poll = 0; poll < polls; poll++) {
    if (poll > 0) await sleep(config.mergePollIntervalMs);
    const read = await c.net("gh pr view", () => c.d.forge.prMergeStatus(at, prUrl));
    if (!read.ok) {
      last = `读取 PR 合并状态失败：${F.tail(read.error)}`;
      continue;
    }
    if (read.status === "merged") return "merged";
    if (read.status === "closed") await closedBlock(c, prUrl);
    if (read.status === "conflicting") return "conflict";
    last = read.status === "mergeable" ? "PR 可合并但尚未合并" : "GitHub 尚未给出合并状态";
  }
  c.event("merge_timeout", { prUrl });
  throw new F.Blocked(
    `已开启自动合并，但 PR 在 ${Math.round(config.mergeTimeoutMs / 60_000)} 分钟内没有合并（${last}）：${prUrl}。`,
  );
}

async function ci(x: Dev, c: Ctx): Promise<F.StepResult | undefined> {
  const { config, store, clock, forge, workspace } = c.d;
  const { run, issue, save } = c;
  const wt = c.wt();
  const at = c.at();
  const prUrl = c.h.need(run.dev.prUrl ?? undefined);
  const headSha = mustOk(await workspace.head(at), "读取 HEAD 提交失败").sha;
  let wait = run.dev.ciWait;
  const fresh = !wait || wait.sha !== headSha;
  if (fresh) {
    let staleFailedUrls: string[] = [];
    if (run.dev.ciRound > 0 && run.dev.ciFailedSha === headSha) {
      const read = mustOk(
        await c.net("gh pr view", () => forge.ciStatus(at, prUrl, headSha, config.ciChecks)),
        "读取 CI 状态失败",
      );
      if (read.status.state === "failed") {
        const rerun = await forge.rerunFailed(at, read.status.failed, {
          ciRound: run.dev.ciRound,
          maxCiRetries: config.maxCiRetries,
        });
        if (!rerun.ok && isNetworkError(rerun.error)) throw new F.NetworkWait("gh run rerun");
        const rerunOk = mustOk(rerun, "重新运行 CI 失败");
        c.event("ci_rerun", { ciRound: run.dev.ciRound, runs: rerunOk.runIds.length });
        staleFailedUrls = read.status.failed.flatMap((ck) =>
          ck.detailsUrl ? [ck.detailsUrl] : [],
        );
      }
    }
    await releaseNodeModules(x, run, wt, save);
    wait = { sha: headSha, since: c.now(), staleFailedUrls };
    await save({ dev: { ciWait: wait } });
  }
  const waiting = c.h.need(wait ?? undefined);
  const rawSinceMs = new Date(waiting.since).getTime();
  const sinceMs = Number.isFinite(rawSinceMs) ? rawSinceMs : clock.now().getTime();
  const res = await PR.readCiOnce({
    staleFailedUrls: new Set(waiting.staleFailedUrls),
    prRef: prUrl,
    requiredChecks: config.ciChecks,
    expectedHeadSha: headSha,
    sinceMs,
    forge,
    cwd: wt,
    commandTimeoutMs: config.commandTimeoutMs,
    guardRead: (read) => c.net("gh pr view", read),
  });
  const settled = await guardPr(c);
  if (settled) {
    await c.h.clear(run, issue);
    return settled;
  }
  if (res.outcome === "error") {
    await save({ dev: { ciWait: null } });
    throw new F.Blocked(`读取 CI 状态失败：${F.tail(res.error)}`);
  }
  if (res.outcome === "pending") {
    const now = clock.now().getTime();
    if (now - sinceMs >= config.ciTimeoutMs) {
      const pNames =
        res.status.pending.map((ck) => ck.name).join("、") ||
        PR.countedCiChecks(res.status, config.ciChecks).join("、");
      const fNames = res.status.failed.map((ck) => ck.name).join("、");
      await save({ dev: { ciWait: null } });
      c.event("ci_timeout", { ciRound: run.dev.ciRound });
      throw new F.Blocked(
        `等待 CI 结果超时（${fNames ? `未完成项：${pNames}；已失败项：${fNames}` : `未完成项：${pNames}`}）。`,
      );
    }
    const wakeAt = new Date(
      Math.min(sinceMs + config.ciTimeoutMs, now + CI_RECHECK_MS),
    ).toISOString();
    store.transaction((tx) => tx.wait(run.key, ciSubject(config.repoSlug, prUrl, headSha), wakeAt));
    recordHeartbeat(store, run.key, {
      phase: "ci",
      waitingOn: "ci",
      deadline: deadlineFor("ci", new Date(sinceMs), config),
    });
    if (fresh) c.event("ci_waiting", { sha: headSha });
    return { status: "waiting", key: run.key, on: "ci" };
  }
  if (res.outcome === "conflict") {
    await save({ dev: { ciWait: null } });
    await handleConflict(c, prUrl, wt);
    return undefined;
  }
  if (res.outcome === "failed") {
    const failedList = res.status.failed.map((ck) => ck.name);
    c.event("ci_failed", { ciRound: run.dev.ciRound, failed: failedList.length });
    c.event("round_failed", { round: run.round });
    if (run.dev.ciRound >= config.maxCiRetries)
      throw new F.Blocked(
        `CI 连续失败（已重试 ${run.dev.ciRound} 次达到上限），失败项：${failedList.join("、")}。\n${F.tail(res.logs, 1500)}`,
      );
    const prompt = `CI checks failed on PR ${prUrl} (failed: ${failedList.join(", ")}). Fix the failures below, run \`bun run check\`, and commit; the loop will verify, run QA, and push to the same branch.\n\n${res.logs}`;
    const extraPatch = {
      dev: { ciRound: run.dev.ciRound + 1, ciFailedSha: headSha, ciWait: null },
    };
    await nextRound(c.h, run, issue, prompt, save, "dev", {
      fixTitle: `修复 CI 失败（${failedList.join("、")}）`,
      fixVerify: V.gateCommands(config.verification),
      stage: "ci",
      failureEntries: [`CI 检查失败（${failedList.join("、")}）：\n${res.logs}`],
      extraPatch,
      skipRoundEvent: true,
      allowOverRoundLimit: true,
    });
    return undefined;
  }
  x.greenSeen.set(run.key, {
    sha: headSha,
    checks: PR.countedCiChecks(res.status, config.ciChecks),
  });
  store.saveCi(run.key, { greenSha: headSha });
  c.event("ci_passed", { ciRound: run.dev.ciRound });
  await save({ phase: "review", dev: { prUrl, ciWait: null } });
  return undefined;
}

type CommentExtra = Omit<
  Parameters<typeof PR.renderReviewComment>[0],
  "issueKey" | "ciChecks" | "ciGreen" | "sessionId"
>;

async function review(x: Dev, c: Ctx): Promise<{ prUrl: string; autoMerge: boolean } | undefined> {
  const { config, store, forge, workspace } = c.d;
  const { run, issue, book, save } = c;
  const wt = c.wt();
  const at = c.at();
  const prUrl = c.h.need(run.dev.prUrl ?? undefined);
  const gitHead = await workspace.head(at);
  const headSha = gitHead.ok ? gitHead.sha : "";
  const parsedPr = parsePrRef(prUrl, config.repoSlug);
  const unexpectedFiles = await unexpectedIn(c.h, at, store.loadGraph(run.key));
  const seenGreen = headSha !== "" ? x.greenSeen.get(run.key) : undefined;
  const ciKnownGreen = seenGreen?.sha === headSha;
  const renderComment = (
    ciChecks: readonly string[],
    sessionId: string | null,
    extra: CommentExtra,
  ) =>
    PR.renderReviewComment({
      issueKey: run.key,
      ciChecks,
      ciGreen: true,
      sessionId,
      ...(config.autoMerge ? {} : { held: true }),
      ...extra,
    });
  const spec = run.dev.fullFlowDocs.length ? (await docTexts(c, ["Spec"]))?.spec : undefined;
  const artifactDocs = artifactDocsOf(run);
  const resultDoc = run.dev.resultDoc?.stale ? undefined : run.dev.resultDoc?.content;
  const context = {
    kind: "ticket" as const,
    issue,
    criteria: book.items,
    resolvedFiles: run.dev.resolvedFiles ?? [],
    ...(unexpectedFiles.length ? { unexpectedFiles } : {}),
    ...(config.autoMerge ? {} : { held: true }),
    ...(spec ? { spec } : {}),
    ...(artifactDocs?.length ? { artifactDocs } : {}),
    ...(resultDoc ? { resultDoc } : {}),
  };
  const reviewInput: ReviewInput = {
    repo: parsedPr?.repo ?? "",
    pr: parsedPr?.pr ?? 0,
    headSha,
    prRef: prUrl,
    key: run.key,
    origin: `dev:${run.key}`,
    worktree: wt,
    comment: false,
    ciKnownGreen,
    ...(ciKnownGreen && seenGreen ? { ciChecks: seenGreen.checks } : {}),
    context,
    render: (r) =>
      renderComment(r.ciChecks, r.sessionId, {
        ...(r.verdict ? { verdict: r.verdict } : {}),
        ...(r.systemError ? { systemError: r.systemError } : {}),
      }),
  };
  const deliverWith = async (
    conclusion: string,
    body: string,
    decision: string,
    autoMerge: boolean,
    to: "inReview" | "done",
    noticeText?: string,
  ) => {
    await save({ phase: "done", dev: { prUrl } }, (tx) => {
      TK.tellTicket(tx, run, issue, `review:${run.key}:${headSha}:${conclusion}`, { body, to });
      if (to === "inReview")
        tx.notice(
          run.key,
          "review",
          noticeText ?? body,
          `review:${run.key}:${headSha}:${conclusion}:${tx.countEvents(run.key, "review_done") + 1}`,
        );
      tx.event(run.key, "review_done", {
        decision,
        autoMerge,
        ...(conclusion === "merge_held" ? { held: true } : {}),
      });
      tx.event(run.key, "delivered", { prUrl, rounds: run.round, autoMerge });
    });
    return { prUrl, autoMerge };
  };
  const escalate = (conclusion: string, detail: string, decision: string, noticeText?: string) =>
    deliverWith(
      conclusion,
      `已开 PR：${prUrl}\n${detail}`,
      decision,
      false,
      "inReview",
      noticeText,
    );

  const res = !parsedPr
    ? ({ kind: "unavailable", reason: `无法从 PR 地址读出仓库和编号：${F.tail(prUrl)}` } as const)
    : headSha === ""
      ? ({
          kind: "unavailable",
          reason: `读取 HEAD 提交失败：${F.tail(gitHead.ok ? "" : gitHead.error)}`,
        } as const)
      : await reviewTask(c.h, reviewInput);
  if (await guardPr(c)) return { prUrl, autoMerge: false };
  if (res.kind !== "concluded") {
    x.greenSeen.delete(run.key);
    const why = res.kind === "busy" ? "这个提交的评审正被另一处执行。" : res.reason;
    return escalate(
      "merge_blocked",
      `未能得到针对这个提交的评审结论，未开启自动合并，需要人工处理：\n${why}`,
      "system_error",
    );
  }
  let ciAtHead: "passed" | "failed" | "pending" | "unreadable" = "passed";
  let countedChecks = ciKnownGreen && seenGreen ? seenGreen.checks : res.ciChecks;
  if (!ciKnownGreen && !res.ciReadGreen) {
    const ciRes = await c.net("gh pr view", () =>
      forge.ciStatus(at, prUrl, headSha, config.ciChecks),
    );
    ciAtHead = ciRes.ok ? ciRes.status.state : "unreadable";
    if (ciRes.ok) countedChecks = PR.countedCiChecks(ciRes.status, config.ciChecks);
  }
  if (ciAtHead !== "passed") {
    x.greenSeen.delete(run.key);
    return escalate(
      "merge_blocked",
      `评审结论已有，但这个提交的 CI 当前不是全绿（${ciAtHead}），未开启自动合并，需要人工处理。`,
      "system_error",
    );
  }
  x.greenSeen.set(run.key, { sha: headSha, checks: countedChecks });
  store.saveCi(run.key, { greenSha: headSha });
  const { conclusion } = res;
  const reviewSessionId = conclusion.sessions.at(-1) ?? run.dev.reviewSessionId;
  if (reviewSessionId !== run.dev.reviewSessionId) await save({ dev: { reviewSessionId } });
  const verdict = conclusion.verdict ?? undefined;
  const postComment = async (decision: string, extra: CommentExtra) => {
    const posted = await commentOnce(
      c.h,
      reviewInput,
      wt,
      decision,
      renderComment(countedChecks, reviewSessionId, extra),
    );
    if (posted.ok && headSha !== "")
      await save({ dev: { reviewCommented: `${headSha}:${decision}` } });
    return posted;
  };
  const errLine = (r: { ok: true } | { ok: false; error: string }) =>
    r.ok ? "" : `\n写入 PR 评审评论失败：${F.tail(r.error)}`;
  if (!verdict) {
    const reason = conclusion.reason ?? "评审会话未给出有效结论。";
    const { attempts } = conclusion;
    const commented = await postComment("system_error", { systemError: { reason, attempts } });
    const detail = `独立评审经 ${attempts} 次尝试仍未得到有效结论，已升级给人处理。注意：这是评审系统故障，不是代码问题。\n原因：${reason}${errLine(commented)}`;
    return escalate(
      "system_error",
      detail,
      "system_error",
      `独立评审经 ${attempts} 次尝试仍未得到有效结论（评审系统故障，不是代码问题）：${reason}`,
    );
  }
  if (verdict.decision === "reject") {
    const limitReached = F.judgeFixRound(run.round, config).action === "block";
    const commented = await postComment("reject", { verdict, rejectLimitReached: limitReached });
    const formatted = P.formatReviewFindings(verdict);
    if (limitReached) {
      c.event("round_failed", { round: run.round });
      const detail = `独立评审拒绝（reject），且已达修复轮数上限（${run.round} 轮），未开启自动合并，升级给人处理：\n${F.head(formatted, 1500)}${errLine(commented)}`;
      return escalate(
        "reject_limit",
        detail,
        "reject_limit",
        `独立评审拒绝，且已达修复轮数上限（${run.round} 轮）：\n${F.head(formatted, 800)}`,
      );
    }
    x.greenSeen.delete(run.key);
    store.saveCi(run.key, { greenSha: null });
    c.event("review_done", { decision: "reject", autoMerge: false });
    const prompt = `PR review rejected ${prUrl} (decision: reject). Fix the blocker/major issues below, run \`bun run check\`, and commit; the loop will verify, run QA, push to the same branch, wait for CI, and re-review.\n\n${formatted}`;
    await nextRound(c.h, run, issue, prompt, save, "dev", {
      fixTitle: "修复 PR 独立评审问题",
      fixVerify: V.gateCommands(config.verification),
      stage: "review",
      failureEntries: [formatted],
    });
    return undefined;
  }
  if (verdict.decision === "merge") {
    const changed = await c.net("gh pr diff", () => forge.changedPaths(at, prUrl));
    const gate = mayMerge({
      verdict: conclusion.decision,
      reviewedSha: res.headSha,
      headNow: headSha,
      ciAtHead,
      changedPaths: changed.ok ? changed.paths : null,
    });
    if (!gate.ok) {
      const hits = gate.floorHits;
      const floorReason = changed.ok
        ? hits.length
          ? `改动涉及需要人合并的路径：${hits.join("、")}`
          : `不满足合并门禁：${gate.reasons.join("；")}`
        : `无法读取 PR 改动路径列表，按路径底线升级给人合并：${F.tail(changed.error)}`;
      const commented = await postComment("floor_hit", {
        verdict: { ...verdict, decision: "escalate", reasons: [...verdict.reasons, floorReason] },
      });
      c.event("floor_hit", changed.ok ? { paths: hits.join(",") } : { unreadable: true });
      c.event("review_decided", { decision: "escalate" });
      return escalate(
        "floor_hit",
        `${floorReason}，未开启自动合并，已升级给人合并。${errLine(commented)}`,
        "escalate",
        `${floorReason}，未开启自动合并，等待人工合并。`,
      );
    }
    const commented = await postComment("merge", { verdict });
    if (!commented.ok) {
      const line = `写入 PR 评审评论失败：${F.tail(commented.error)}`;
      return escalate(
        "merge_blocked",
        `独立评审结论为合并，但未满足自动合并前置条件，未开启自动合并，需要人工处理：\n${line}`,
        "system_error",
        `独立评审通过，但未满足自动合并前置条件：\n${line}`,
      );
    }
    if (!config.autoMerge) {
      const held = `独立评审通过（merge：${verdict.summary}），按配置不自动合并，等人合并：${prUrl}`;
      return deliverWith(
        "merge_held",
        `已开 PR：${prUrl}\nCI（${countedChecks.join(" / ")}）全部通过，${held}`,
        "merge",
        false,
        "inReview",
        held,
      );
    }
    let direct = false;
    let merged = await c.net("gh pr merge", () => forge.autoMerge(at, prUrl, true));
    if (!merged.ok && isCleanStatusError(merged.error)) {
      direct = true;
      merged = await c.net("gh pr merge", () => forge.mergeAt(at, prUrl, res.headSha));
    }
    if (!merged.ok) {
      const detail = `CI（${countedChecks.join(" / ")}）全部通过且独立评审通过，但${direct ? "直接合并" : "开启 GitHub 自动合并"}失败（这是系统/GitHub 操作故障，不是代码问题），需要人工处理：\n${F.tail(merged.error)}`;
      return escalate(
        "merge_failed",
        detail,
        "merge",
        `独立评审通过，但${direct ? "直接合并" : "开启自动合并"}失败：\n${F.tail(merged.error, 600)}`,
      );
    }
    c.h.mirror(run.key, issue, "merge");
    recordHeartbeat(store, run.key, {
      phase: "review",
      waitingOn: "merge",
      deadline: deadlineFor("merge", c.d.clock.now(), config),
    });
    if ((await confirmMerged(c, prUrl, wt)) === "conflict") {
      await handleConflict(c, prUrl, wt);
      x.greenSeen.delete(run.key);
      store.saveCi(run.key, { greenSha: null });
      return undefined;
    }
    const how = direct
      ? "PR 已可直接合并，GitHub 不允许开启自动合并，已改为钉住评审过的提交直接合并（squash）。"
      : "已开启 GitHub 自动合并（squash）。";
    return deliverWith(
      "merge",
      `已开 PR：${prUrl}\nCI（${countedChecks.join(" / ")}）全部通过，独立评审结论为合并（merge：${verdict.summary}），${how}`,
      "merge",
      true,
      "done",
    );
  }
  const commented = await postComment("escalate", { verdict });
  const lines = [
    verdict.summary,
    ...verdict.reasons.map((r) => `- ${r}`),
    ...verdict.findings.map((f) => `- [${f.severity}] ${f.where}: ${f.problem}`),
    ...(!commented.ok ? [`写入 PR 评审评论失败：${F.tail(commented.error)}`] : []),
  ].join("\n");
  return escalate(
    "escalate",
    `CI（${countedChecks.join(" / ")}）已跑完，独立评审结论为升级给人（escalate），未开启自动合并：\n${lines}`,
    "escalate",
    lines,
  );
}

async function handleConflict(c: Ctx, prUrl: string, wt: string): Promise<void> {
  const { config, forge, workspace } = c.d;
  const at = c.at(wt);
  const auto = mustOk(await forge.autoMergeOn(at, prUrl), "处理冲突前读取自动合并状态失败，不推送");
  if (auto.enabled) {
    mustOk(await forge.autoMerge(at, prUrl, false), "处理冲突前关闭自动合并失败，不推送");
    c.event("auto_merge_disabled", { prUrl });
  }
  if (c.run.dev.conflict === null && c.run.dev.conflictRound >= config.maxConflictRounds) {
    const files = await workspace.conflictProbe(at, config.baseRef);
    c.event("merge_conflict", { prUrl, files: files.length });
    const list = files.length ? `冲突文件：${files.join("、")}。` : "";
    throw new F.Blocked(
      `发现 PR 与 ${config.baseBranch} 冲突，已自动处理过 ${c.run.dev.conflictRound} 次，不再自动合并：${prUrl}。${list}需要人把 ${config.baseBranch} 合并进该分支并解决冲突。`,
    );
  }
  await startMerge(c, wt);
}

async function startMerge(
  c: Ctx,
  wt: string,
): Promise<{ files: string[]; preMergeSha: string } | undefined> {
  const { config, workspace } = c.d;
  const at = c.at(wt);
  const open = await workspace.mergeInProgress(at);
  if (!open) {
    const status = mustOk(await workspace.status(at), "读取工作区状态失败");
    if (status.porcelain.trim() !== "")
      throw new F.Blocked(
        `PR 与 ${config.baseBranch} 冲突，但工作区有未提交的改动，不自动合并：\n${F.tail(status.porcelain)}`,
      );
    mustExec(
      await c.h.netExec(c.run.key, "git fetch", () => workspace.fetchMain(at)),
      "合并前 git fetch 失败",
    );
  }
  const preMergeSha =
    c.run.dev.conflict?.preMergeSha ?? mustOk(await workspace.head(at), "读取 HEAD 提交失败").sha;
  const attempt =
    c.run.dev.conflict === null ? c.run.dev.conflictRound + 1 : c.run.dev.conflictRound;
  if (c.run.dev.conflict === null)
    await c.save({ dev: { conflictRound: attempt, conflict: { state: "merging", preMergeSha } } });
  let merged: Done | undefined;
  if (!open) {
    merged = await workspace.mergeMain(at, config.baseRef);
    if (merged.ok) {
      c.event("conflict_merge", { result: "clean", conflictRound: attempt });
      await c.save({ phase: "verify", dev: { conflict: null } });
      return undefined;
    }
  }
  const mergeErr = F.tail(merged && !merged.ok ? merged.error : "");
  if (!(await workspace.mergeInProgress(at))) {
    c.event("conflict_merge", { result: "failed", conflictRound: attempt });
    await c.save({ dev: { conflict: null } });
    throw new F.Blocked(`Loop 合并 ${config.baseRef} 失败，没有开始合并：${mergeErr}`);
  }
  const files = await workspace.unmergedFiles(at);
  c.event("conflict_merge", { result: "conflict", conflictRound: attempt, files: files.length });
  if (!files.length) {
    const aborted = await workspace.abortMerge(at);
    await c.save({ dev: { conflict: null } });
    mustOk(aborted, "合并冲突后撤回合并失败，工作区留在合并中");
    throw new F.Blocked(
      `Loop 合并 ${config.baseRef} 停在合并中，但没有读到冲突文件，已撤回合并：${mergeErr}`,
    );
  }
  await c.save({ phase: "dev", dev: { conflict: { state: "dev", preMergeSha, files } } });
  return { files, preMergeSha };
}

async function judgeConflict(
  c: Ctx,
  conflict: { files: string[]; preMergeSha: string },
  wt: string,
): Promise<void> {
  const { config, workspace } = c.d;
  const at = c.at(wt);
  const problems: string[] = [];
  const markers = await workspace.conflictMarkers(at, conflict.files);
  if (markers.kind === "found") problems.push(`仍有冲突标记：${markers.files.join("、")}`);
  else if (markers.kind === "error") problems.push(`检查冲突标记失败：${F.tail(markers.output)}`);
  if (!problems.length && (await workspace.mergeInProgress(at))) {
    await workspace.stage(at, conflict.files);
    const unmerged = await workspace.unmergedFiles(at);
    if (unmerged.length) problems.push(`仍有未解决的文件：${unmerged.join("、")}`);
  }
  if (!problems.length && (await workspace.mergeInProgress(at))) {
    const committed = await workspace.commitMerge(at);
    if (!committed.ok) problems.push(`完成合并提交失败：${F.tail(committed.error)}`);
  }
  if (!problems.length) {
    if (!(await workspace.isAncestor(at, config.baseRef)))
      problems.push(`${config.baseRef} 不在当前分支的历史里（合并被撤回或没有完成）`);
    if (!(await workspace.isAncestor(at, conflict.preMergeSha)))
      problems.push("分支原来的提交不在当前历史里（被 rebase 或重置过）");
  }
  if (!problems.length) {
    c.event("conflict_resolved", { files: conflict.files.length });
    return c.save({
      dev: {
        conflict: null,
        resolvedFiles: [...new Set([...c.run.dev.resolvedFiles, ...conflict.files])],
      },
    });
  }
  const rollback = await rollbackMerge(c.h, wt, conflict.preMergeSha);
  c.event("conflict_unresolved", { files: conflict.files.length });
  await c.save({ dev: { conflict: null } });
  throw new F.Blocked(
    `PR 与 ${config.baseBranch} 冲突，Dev 没有解决：${problems.join("；")}。冲突文件：${conflict.files.join("、")}。${rollback || "已撤回合并，工作区回到合并前。"}`,
  );
}

async function rollbackMerge(h: F.FlowHost, wt: string, preMergeSha: string): Promise<string> {
  const { workspace } = h.d;
  const at = where(h, wt);
  if (await workspace.mergeInProgress(at)) {
    const aborted = await workspace.abortMerge(at);
    if (!aborted.ok) return `撤回合并失败，工作区留在合并中：${F.tail(aborted.error)}`;
  }
  const reset = await workspace.resetHard(at, preMergeSha);
  return reset.ok ? "" : `退回合并前的提交失败：${F.tail(reset.error)}`;
}

async function conflictScene(
  c: Ctx,
  wt: string,
): Promise<{ files: string[]; preMergeSha: string } | undefined> {
  const { config, workspace } = c.d;
  const saved = c.h.need(c.run.dev.conflict ?? undefined);
  const at = c.at(wt);
  const ok =
    saved.preMergeSha !== undefined &&
    saved.files !== undefined &&
    ((await workspace.mergeInProgress(at)) || (await workspace.isAncestor(at, config.baseRef)));
  return ok
    ? { files: saved.files as string[], preMergeSha: saved.preMergeSha as string }
    : startMerge(c, wt);
}
