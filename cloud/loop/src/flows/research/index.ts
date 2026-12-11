import { ARTIFACT_DOCS_UPDATED_EVENT } from "../../artifact-docs.ts";
import type { StoreOps } from "../../db/store.ts";
import * as F from "../../engine/flow.ts";
import type { TaskGraph, TaskNode } from "../../graph.ts";
import * as G from "../../graph.ts";
import * as PF from "../../preflight.ts";
import * as P from "../../prompts/index.ts";
import { findSecrets } from "../../secrets.ts";
import { type ResearchState, type RunRecord, researchOf } from "../../store.ts";
import type { Config, Issue } from "../../types.ts";
import * as D from "../dev/index.ts";
import * as TK from "../ticket.ts";

type Bounds = { readRoots: string[]; maxFollowups: number; maxCriteria: number };
const PROFILES = {
  research: {
    name: "调研",
    session: "Research",
    brief: (
      cfg: Config,
      i: Issue,
      qs: string[],
      b: Bounds,
      artifactDocs?: readonly P.PromptArtifactDoc[],
    ) => P.researchBrief(cfg.roles.research.instructions, i, qs, b, artifactDocs),
    extraChecks: () => [] as string[],
  },
  design: {
    name: "设计",
    session: "Design",
    brief: (
      _cfg: Config,
      i: Issue,
      qs: string[],
      b: Bounds,
      artifactDocs?: readonly P.PromptArtifactDoc[],
    ) => P.designBrief(i, qs, b, artifactDocs),
    extraChecks: PF.checkDesign,
  },
} as const;
const optionsOf = (kind: "research" | "design", cfg: Config) =>
  kind === "design" ? cfg.design : cfg.research;

export class ResearchFlow implements F.Flow {
  readonly kind: "research" | "design";
  readonly #p;
  readonly #host: F.FlowHost;
  readonly phases: Partial<Record<F.Phase, F.PhaseDef>>;
  readonly firstPhase = "research";
  readonly qa: F.Flow["qa"];

  constructor(host: F.FlowHost, kind: "research" | "design" = "research") {
    this.kind = kind;
    this.#p = PROFILES[kind];
    this.#host = host;
    this.phases = {
      claimed: { field: "research", step: ({ run, issue, save }) => this.#claim(run, issue, save) },
      research: {
        field: "research",
        step: ({ run, issue, announce, save }) => this.#research(run, issue, announce, save),
        announces: true,
      },
      research_qa: {
        field: "researchQa",
        step: ({ run, issue, save }) => this.#qa(run, issue, save),
      },
      publishing: {
        field: "researchQa",
        step: ({ run, issue, save }) => this.#publish(run, issue, save),
      },
    };
    this.qa = {
      role: "research_qa",
      title: (key) => `[${key}] ${this.#p.session} QA`,
      subject: `${this.#p.name}内容`,
      readRoots: (cfg) => host.need(optionsOf(kind, cfg) ?? undefined).readRoots,
    };
  }

  enabled = (cfg: Config) => optionsOf(this.kind, cfg) !== null;
  open(accepted: F.Accepted): F.Opening {
    if (accepted.kind !== this.kind)
      throw new Error(`a ${accepted.kind} work item is not a ${this.kind} run`);
    const research: ResearchState = {
      questions: accepted.questions,
      output: null,
      docId: null,
      docLinked: false,
      conclusionDone: false,
      followups: [],
      commented: false,
      ...(accepted.artifactDocs?.length ? { artifactDocs: accepted.artifactDocs } : {}),
    };
    const claimed = {
      runKind: this.kind,
      questions: accepted.questions.length,
      ...(accepted.artifactDocs?.length ? { artifactDocs: accepted.artifactDocs.length } : {}),
    };
    const events = accepted.artifactDocUpdated
      ? [{ kind: ARTIFACT_DOCS_UPDATED_EVENT, data: accepted.artifactDocUpdated }]
      : undefined;
    return {
      specs: [],
      state: { kind: this.kind, research },
      claimed,
      ...(events ? { events } : {}),
    };
  }
  stillWanted = (run: RunRecord) => TK.ticketStillWanted(this.#host, run);
  stillMine = (run: RunRecord) => TK.ticketStillMine(this.#host, run);
  putBack = async (run: RunRecord) => run;
  recheck = () => undefined;
  async beforePhase({
    run,
    issue,
    save,
  }: Parameters<NonNullable<F.Flow["beforePhase"]>>[0]): Promise<undefined> {
    const state = researchOf(run);
    if (!state.artifactDocs?.length) return undefined;
    const updated = await TK.checkArtifactDocUpdates(this.#host, issue.key, state.artifactDocs);
    if (updated) {
      await save({ research: { ...state, artifactDocs: updated.nextDocs } }, (tx) => {
        tx.event(run.key, ARTIFACT_DOCS_UPDATED_EVENT, updated.eventData);
      });
    }
    return undefined;
  }
  whenDone = async (): Promise<"remove"> => "remove";
  #redact = (said: string, label = "内容") =>
    D.redactSecrets(said, label, `${this.#p.name}会话和 QA 会话`);
  block = (a: F.BlockArgs) =>
    TK.blockTicket(this.#host, a, {
      firstPhase: "research",
      session: `${this.#p.name}会话「[${a.run.key}] ${this.#p.session}」`,
      redact: (said) => this.#redact(said, "卡住的原因"),
    });
  #newSession = (run: RunRecord, issue: Issue) =>
    D.createWtSession(
      this.#host,
      run.key,
      issue.number,
      "research",
      `[${run.key}] ${this.#p.session}`,
    );

  async #claim(run: RunRecord, issue: Issue, save: F.Save): Promise<void> {
    const { config, store, workspace } = this.#host.d;
    if (run.devSessionId === null) {
      const at = D.where(this.#host, config.repoRoot);
      D.mustExec(
        await this.#host.netExec(run.key, "git fetch", () => workspace.fetchMain(at)),
        "git fetch 失败",
      );
      const c = await this.#newSession(run, issue);
      await save({ devSessionId: c.sessionId, worktree: c.cwd, localBranch: c.branch });
      store.event(run.key, "research_session", { new: true });
    }
    await save({ phase: "research" });
    this.#ensureGraph({ ...run, phase: "research" });
  }

  #ensureGraph(run: RunRecord): TaskGraph {
    const { store, clock } = this.#host.d;
    const existing = store.loadGraph(run.key);
    if (existing) return existing;
    const nowIso = clock.now().toISOString();
    const state = researchOf(run);
    const goal = `回答工单里要回答的问题：\n${P.numbered(state.questions)}`;
    const spec = {
      id: this.kind,
      title: this.#p.name,
      goal,
      dependsOn: [],
      filesHint: [],
      verify: [],
      role: this.kind,
    };
    let graph = G.buildGraph(run.key, "single", [spec], nowIso);
    const beyond = run.phase === "research_qa" || run.phase === "publishing";
    const patch = beyond
      ? {
          status: "passed" as const,
          sessionId: run.devSessionId,
          summary: state.output?.summary ?? "",
          report: state.output?.report ?? "",
          startedAt: nowIso,
          finishedAt: nowIso,
        }
      : { status: "running" as const, sessionId: run.devSessionId, startedAt: nowIso };
    graph = G.updateGraphNode(graph, this.kind, patch, nowIso, beyond ? null : "research");
    if (run.phase === "publishing") {
      const qa = this.#addQaNode(graph, nowIso);
      const qaDone = {
        status: "passed" as const,
        verdict: "pass" as const,
        sessionId: run.qaSessionId,
        startedAt: nowIso,
        finishedAt: nowIso,
      };
      graph = G.updateGraphNode(qa.graph, qa.node.id, qaDone, nowIso, null);
    }
    store.saveGraph(graph);
    store.event(run.key, "graph_built", { phase: run.phase, nodes: graph.nodes.length });
    return graph;
  }

  #addQaNode(graph: TaskGraph, nowIso: string): { graph: TaskGraph; node: TaskNode } {
    const a = G.appendQaNode(graph, { commitSha: "", verify: [], nowIso });
    return {
      graph: G.updateGraphNode(a.graph, a.node.id, { goal: `独立验收${this.#p.name}产出` }, nowIso),
      node: a.node,
    };
  }

  async #research(run: RunRecord, issue: Issue, byPerson: boolean, save: F.Save): Promise<void> {
    const { config, store, clock } = this.#host.d;
    const bounds = this.#host.need(optionsOf(this.kind, config) ?? undefined);
    const state = researchOf(run);
    const worktree = this.#host.need(run.worktree ?? undefined);
    let graph = this.#ensureGraph(run);
    let node = graph.nodes.find(
      (n) =>
        n.role === this.kind &&
        (n.status === "running" || n.status === "blocked" || n.status === "pending"),
    );
    if (!node) {
      const nowIso = clock.now().toISOString();
      const fix = {
        title: `${this.#p.name}返工`,
        goal: run.findings ?? `Redo the ${this.kind}.`,
        verify: [],
        role: this.kind,
        nowIso,
      };
      const appended = G.appendFixNode(graph, fix);
      if (!appended.ok) throw new F.Blocked(appended.reason);
      const created = await this.#newSession(run, issue);
      const patch = { status: "running" as const, sessionId: created.sessionId, startedAt: nowIso };
      graph = G.updateGraphNode(appended.graph, appended.node.id, patch, nowIso, appended.node.id);
      await save({ devSessionId: created.sessionId }, (tx) => {
        tx.saveGraph(graph);
        tx.event(run.key, "graph_fix_added", { nodeId: appended.node.id, round: run.round });
        tx.event(run.key, "research_session", { new: true, nodeId: appended.node.id });
      });
      run = { ...run, devSessionId: created.sessionId };
      node = graph.nodes.find((n) => n.id === appended.node.id) as TaskNode;
    }
    const current = node;
    const rework = current.origin === "fix";
    const prev = graph.nodes.filter((n) => n.role === this.kind && n.report !== null).at(-1);
    const brief = () => {
      const first = this.#p.brief(
        config,
        issue,
        state.questions,
        {
          readRoots: bounds.readRoots,
          maxFollowups: bounds.maxFollowups,
          maxCriteria: config.maxCriteria,
        },
        state.artifactDocs,
      );
      if (rework)
        return `${first}\n\n${P.researchReworkNote(prev?.report ?? "", run.findings ?? current.goal)}`;
      return run.findings === null
        ? first
        : `${first}\n\nAn earlier reply to this work item was sent back with these findings; do not repeat them:\n${run.findings}`;
    };
    const isFirst = rework
      ? current.rounds === 0 && current.lastError === null
      : store.readProgress(run.key) === "";
    const prompt = isFirst
      ? brief()
      : run.findings !== null
        ? P.researchFixBrief(run.round, run.findings, bounds.maxFollowups)
        : P.researchContinueBrief(issue, byPerson, bounds.maxFollowups);
    const oldSid = this.#host.need(current.sessionId ?? run.devSessionId ?? undefined);
    const onLost = async () => {
      const c = await this.#newSession(run, issue);
      graph = D.patchNode(this.#host, graph, current.id, { sessionId: c.sessionId });
      await save(
        { devSessionId: c.sessionId, replacedSessions: [...run.replacedSessions, oldSid] },
        (tx) => tx.saveGraph(graph),
      );
      store.event(run.key, "research_session", { replaced: true });
      return { sessionId: c.sessionId, prompt: brief() };
    };
    const tamperedMsg = `${this.#p.name}会话修改了工作区（提交或文件状态变了），自动化不信任这次${this.#p.name}结果。`;
    const turnIn = {
      key: run.key,
      round: run.round,
      sessionId: oldSid,
      worktree,
      readRoots: bounds.readRoots,
      prompt,
      who: this.#p.name,
      tamperedMsg,
      onLost,
    };
    const turn = await D.runReadOnlyTurn(this.#host, turnIn);
    const output = PF.parseResearch(turn.text);
    const checkCfg = { ...config, maxFollowups: bounds.maxFollowups };
    const findings = [
      ...PF.checkResearch(output, state.questions, checkCfg),
      ...this.#p.extraChecks(output),
    ];
    const list = findings.map((f) => `- ${f}`).join("\n");
    store.appendProgress(
      run.key,
      run.round,
      findings.length === 0
        ? `The reply passed the checks.\n\n${output.summary ?? ""}`
        : `The reply did not pass the checks:\n${list}`,
    );
    if (findings.length > 0) {
      const text = `The loop's checks found:\n${list}`;
      const retry = D.patchNode(this.#host, graph, current.id, {
        status: "running",
        rounds: current.rounds + 1,
        lastError: text,
      });
      const saveRetry: F.Save = (p, also) =>
        save(p, (tx) => {
          tx.saveGraph(retry);
          also?.(tx);
        });
      const opts = {
        stage: this.kind,
        redact: (s: string) => this.#redact(s),
        session: { kind: "research", id: turn.sessionId },
      };
      return D.nextRound(this.#host, run, issue, text, saveRetry, "research", opts);
    }
    const followupsList = output.followups.flatMap((f) =>
      f.type === null ? [] : [{ type: f.type, title: f.title, body: f.body }],
    );
    const kept = {
      summary: output.summary ?? "",
      report: output.report ?? "",
      followups: followupsList,
    };
    const passed = D.passReportNode(
      this.#host,
      graph,
      current.id,
      this.kind,
      kept.summary,
      kept.report,
    );
    const followups = kept.followups.map((f) => ({
      title: f.title,
      issueId: null,
      number: null,
      linked: false,
    }));
    await save(
      { phase: "research_qa", findings: null, research: { ...state, output: kept, followups } },
      (tx) => {
        tx.saveGraph(passed);
        tx.event(run.key, "graph_node_passed", { nodeId: current.id, rounds: current.rounds });
      },
    );
  }

  async #qa(run: RunRecord, issue: Issue, save: F.Save): Promise<void> {
    const { config } = this.#host.d;
    const bounds = this.#host.need(optionsOf(this.kind, config) ?? undefined);
    const state = researchOf(run);
    const output = this.#host.need(state.output ?? undefined);
    const worktree = this.#host.need(run.worktree ?? undefined);
    const addQa = (g: TaskGraph, now: string) => this.#addQaNode(g, now);
    const s = await D.startQaGraphNode(
      this.#host,
      this.qa,
      run,
      issue,
      this.#ensureGraph(run),
      () => true,
      addQa,
      save,
    );
    const prompt = () =>
      P.researchQaBrief(
        config.roles.research_qa.instructions,
        issue,
        state.questions,
        output,
        bounds.readRoots,
        state.artifactDocs,
      );
    const done = {
      to: "research" as const,
      passPatch: { phase: "publishing" as const },
      failOpts: { stage: "research_qa", redact: (t: string) => this.#redact(t) },
    };
    await D.runGraphQa(
      this.#host,
      this.qa,
      s.run,
      issue,
      worktree,
      { graph: s.graph, node: s.node },
      prompt,
      save,
      done,
    );
  }

  async #publish(start: RunRecord, issue: Issue, save: F.Save): Promise<F.StepResult> {
    const { config, tracker, store } = this.#host.d;
    this.#ensureGraph(start);
    const bounds = this.#host.need(optionsOf(this.kind, config) ?? undefined);
    let state = researchOf(start);
    const output = this.#host.need(state.output ?? undefined);
    const progress = async (patch: Partial<ResearchState>, also?: (tx: StoreOps) => void) => {
      state = { ...state, ...patch };
      await save({ research: state }, also);
    };
    const title = `${start.key} ${issue.title}`;
    if (state.docId === null) {
      const raw = [
        output.summary,
        output.report,
        ...output.followups.flatMap((f) => [f.title, f.body]),
      ].join("\n");
      const kinds = findSecrets(raw);
      if (kinds.length > 0) {
        store.event(start.key, "secrets_found", { kinds: kinds.join(",") });
        await save({
          findings: `The reply holds text shaped like a credential (${kinds.join(", ")}). Nothing was published. Write the blocks again with no secret in them: name a variable or a key by its name alone.`,
        });
        throw new F.Blocked(
          `${this.#p.name}结果里有疑似凭据（${kinds.join("、")}），什么都没有发布。请先确认这些内容，再把工单放回 Todo：${this.#p.name}会话会去掉它们后重写。`,
          "research",
        );
      }
      let foundId: number | undefined;
      const docs = (await tracker.listDocuments()).filter(
        (d) => d.parentId === bounds.folderId && d.title === title,
      );
      for (const d of docs)
        if ((await tracker.getDocumentContent(d.id)).trim() === output.report.trim()) {
          foundId = d.id;
          break;
        }
      const docId =
        foundId ?? (await tracker.createDocument(bounds.folderId, title, output.report)).id;
      await progress({ docId });
      store.event(start.key, foundId !== undefined ? "report_reused" : "report_created", { docId });
    }
    const docId = this.#host.need(state.docId ?? undefined);
    if (!state.docLinked) await tracker.linkDocument(issue, docId);
    await progress({ docLinked: true });
    if (config.docsBase?.startsWith("https://")) {
      const graph = store.loadGraph(start.key);
      const node = graph?.nodes.filter((n) => n.role === this.kind && n.status === "passed").at(-1);
      const ref = `${config.docsBase}/${docId}`;
      if (graph && node && !node.artifacts.some((a) => a.kind === "document" && a.ref === ref)) {
        const artifacts = [...node.artifacts, { kind: "document" as const, label: title, ref }];
        store.saveGraph(D.patchNode(this.#host, graph, node.id, { artifacts }, undefined));
      }
    }
    const fresh = await tracker.get(issue.number);
    if (!state.conclusionDone) {
      const conclusion = `${output.summary}\n\n报告：「${title}」（已挂在本工单上）`;
      const replaced = PF.replaceConclusion(fresh.description, conclusion);
      if (replaced !== fresh.description) {
        if (PF.conclusionIsEmpty(fresh.description)) await tracker.setDescription(fresh, replaced);
        else {
          const msg = `${this.#p.name}摘要（「结论」一节已经有人写过，没有覆盖）：\n\n${conclusion}`;
          await progress({ conclusionDone: true }, (tx) =>
            TK.commentIntent(tx, start.key, fresh, `researched-summary:${start.key}`, msg),
          );
        }
      }
      if (!state.conclusionDone) await progress({ conclusionDone: true });
    }
    for (const [i, draft] of output.followups.entries()) {
      const saved = state.followups[i];
      if (!saved) continue;
      let issueId = saved.issueId;
      if (issueId === null) {
        const typeId = draft.type === "Feature" ? config.featureTypeId : config.bugTypeId;
        const newIn = {
          typeId,
          title: draft.title,
          description: draft.body,
          columnId: bounds.backlogColumn,
          parentId: fresh.parentId,
        };
        const created = await tracker.createIssue(newIn);
        issueId = created.id;
        const next = state.followups.map((e, j) =>
          j === i ? { ...saved, issueId, number: created.number } : e,
        );
        await progress({ followups: next });
        store.event(start.key, "followup_created", { number: created.number });
      }
      if (!saved.linked) {
        await tracker.linkIssues(issue, issueId, "relates");
        const next = state.followups.map((e, j) =>
          j === i ? { ...(state.followups[i] ?? saved), linked: true } : e,
        );
        await progress({ followups: next });
      }
    }
    const project = start.key.replace(/-\d+$/, "");
    const keys = state.followups.map((f) => `${project}-${f.number ?? "?"}`);
    await this.#host.clear(start, issue);
    const list = state.followups.map((f, i) => `- ${keys[i]} ${f.title}`).join("\n");
    const followups = state.followups.length
      ? `后续工单（在 Backlog，没有打 auto，等人批准）：\n${list}`
      : "没有后续工单。";
    const body = `${this.#p.name}完成。报告：「${title}」（已挂在本工单上）。\n\n${followups}`;
    await save({ phase: "done", research: { ...state, commented: true } }, (tx) => {
      TK.tellTicket(tx, start, issue, `researched:${start.key}`, { body, to: "done" });
      tx.event(start.key, "researched", { docId, followups: keys.length });
    });
    return { status: "researched", key: start.key, docId, followups: keys };
  }
}

export const designFlow = (host: F.FlowHost): F.Flow => new ResearchFlow(host, "design");
