import { basename } from "node:path";
import { WORKTREE_CONTEXT_MAX_BYTES, WORKTREE_CONTEXT_MAX_FILES } from "@cycle/protocol";
import * as F from "../../engine/flow.ts";
import { isNetworkError } from "../../network.ts";
import { RANK } from "../../parse/blocks.ts";
import { planningTracker } from "../../plan-mcp.ts";
import * as Pl from "../../planning.ts";
import * as Pr from "../../prompts/index.ts";
import { sessionAgent } from "../../roles.ts";
import { findSecrets } from "../../secrets.ts";
import * as S from "../../store.ts";
import * as T from "../../types.ts";

export const NOTES_HEADING = "Loop 规划";
export const ORIGINAL_HEADING = "加工前的工单";
const WORKFLOW_SKILL = ".claude/skills/cycle-workflow/SKILL.md";
const DEFAULT_WORKFLOW_RULES =
  "## 标题\n写动作和对象，不加类型前缀或工单号。\n\n## 正文\n先写两三句开篇说明给人类阅读，再写各必填小节与可自动执行的「验收标准」。\n\n## 拆分一张工单\n单张工单对应一个完整 PR；只有超出单 PR 容量或各部分可独立交付时才拆分。";
export const planKey = (id: string): string => `plan-${id}`;
const isPlanKey = (key: string): boolean => key.startsWith("plan-");
const numberOf = (key: string): number => Number(key.slice(key.lastIndexOf("-") + 1));
const issueLine = (i: { key: string; title: string }) => `${i.key} ${i.title}`;

type SaveItem = (patch: Partial<S.ShapeItem>) => Promise<void>;
type AskMark = (step: "askComment" | "askLabel") => Promise<void>;
type Ctx = {
  round: S.PlanRound;
  key: string;
  save: (patch: Partial<S.PlanRound>) => Promise<void>;
  rules?: string;
  example?: { key: string; title: string; description: string };
  bodiesDir?: string;
  backlog?: T.Issue[] | undefined;
};
class Tampered extends F.Blocked {}
const errorKind = (e: unknown) =>
  e instanceof Error ? (e.message.startsWith("tracker ") ? "tracker" : e.name) : "unknown";
const isMissingFile = (e: unknown): boolean =>
  (e as { code?: unknown } | null)?.code === "ENOENT" ||
  (e as { data?: { reason?: unknown } } | null)?.data?.reason === "not_found" ||
  /ENOENT|not_found|no such file/i.test(e instanceof Error ? e.message : String(e));

function trimUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "\n…（正文过长已截断）\n";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  if (budget === 0) return "";
  let used = 0;
  let end = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > budget) break;
    used += b;
    end += ch.length;
  }
  return `${text.slice(0, end)}${suffix}`;
}
function buildBoundedPlanBodies(issues: readonly T.Issue[]): Record<string, string> {
  const entries = issues
    .slice(0, WORKTREE_CONTEXT_MAX_FILES)
    .map((i) => ({ name: `${i.key}.md`, content: `# ${i.key} ${i.title}\n\n${i.description}\n` }));
  if (
    entries.reduce((s, e) => s + Buffer.byteLength(e.content, "utf8"), 0) <=
    WORKTREE_CONTEXT_MAX_BYTES
  )
    return Object.fromEntries(entries.map((e) => [e.name, e.content]));
  const files: Record<string, string> = {};
  const perFile = Math.max(1, Math.floor(WORKTREE_CONTEXT_MAX_BYTES / Math.max(1, entries.length)));
  let rem = WORKTREE_CONTEXT_MAX_BYTES;
  entries.forEach((e, i) => {
    const trimmed = trimUtf8Bytes(
      e.content,
      Math.min(rem, Math.max(perFile, Math.floor(rem / (entries.length - i)))),
    );
    const bytes = Buffer.byteLength(trimmed, "utf8");
    if (bytes <= rem) {
      files[e.name] = trimmed;
      rem -= bytes;
    }
  });
  return files;
}

const ENDED: ReadonlySet<S.PlanRound["phase"]> = new Set(["finished", "abandoned"]);
const ITEM_DONE: ReadonlySet<S.ShapeItem["state"]> = new Set(["done", "abandoned"]);
function toShaped(o: Pl.ShapeOutput): S.Shaped {
  if (o.split === null)
    return {
      kind: "rewrite",
      title: o.title ?? "",
      description: o.description ?? "",
      notes: o.notes ?? "",
      parts: [],
      epic: null,
    };
  const parts = o.split.map((p) => ({
    type: p.type ?? "Feature",
    title: p.title,
    description: p.description,
  }));
  return { kind: "split", title: "", description: "", notes: o.notes ?? "", parts, epic: o.epic };
}
type TriagePick = { categories: Record<string, string>; priorities: Record<string, string> };
function askedThisRound(triage: TriagePick, candidates: readonly string[], limit: number) {
  const prio = (k: string) => RANK[triage.priorities[k] ?? ""] ?? 4;
  return new Set(
    candidates
      .map((key, idx) => ({ key, idx }))
      .filter(({ key }) => triage.categories[key] === "要问")
      .sort((a, b) => prio(a.key) - prio(b.key) || a.idx - b.idx)
      .slice(0, limit)
      .map((x) => x.key),
  );
}
function queueStats(queue: readonly S.ShapeItem[]) {
  const c = (s: S.ShapeItem["state"]) => queue.filter((q) => q.state === s).length;
  return { shaped: c("done"), asked: c("asked"), stopped: c("stopped"), abandoned: c("abandoned") };
}
type TurnOpts = {
  sessionId: string | null;
  title: string;
  prompt: string;
  fresh?: string;
  saveSession: (id: string) => Promise<void>;
  who: string;
  ticketNumber?: number;
};

export class PlanFlow {
  readonly kind = "plan";
  readonly #host: F.FlowHost;
  constructor(host: F.FlowHost) {
    this.#host = host;
  }
  get #d() {
    return this.#host.d;
  }
  #planning = (): T.PlanningConfig => this.#host.need(this.#d.config.planning ?? undefined);
  #tracker = (): T.PlanningTracker =>
    planningTracker(this.#d.tracker, { ...this.#d.config, planning: this.#planning() });
  #rules = (): Pl.CandidateRules => ({ ...this.#d.config, planning: this.#planning() });
  #createSession(
    key: string,
    role: T.SessionRole,
    title: string,
    wtName: string,
    ticketNumber?: number,
  ) {
    const { config: c, sessions, store } = this.#d;
    const ticketAgent = ticketNumber !== undefined ? store.ticketAgent(ticketNumber) : null;
    return sessions.create({
      role,
      run: key,
      ...sessionAgent(c, role, ticketAgent),
      title,
      cwd: c.repoRoot,
      worktree: { base: c.baseRef, name: wtName, detach: true },
    });
  }
  async #findCandidates(backlog: T.Issue[]): Promise<T.Issue[]> {
    const memory = this.#d.store.loadPlanMemory();
    const tr = this.#tracker();
    const known = backlog.filter((i) => i.key in memory);
    const times = await T.mapLimit(known, 6, async (i) =>
      Pl.latestCommentAt(await tr.listComments(i)),
    );
    return Pl.candidates(
      backlog,
      this.#rules(),
      memory,
      Object.fromEntries(known.map((i, idx) => [i.key, times[idx] ?? null])),
    );
  }
  intake(): F.Intake {
    return {
      want: async (held) => {
        const { config, store, clock } = this.#d;
        const planning = config.planning;
        if (!planning) return { idle: "planning is off" };
        if ([...held].some(isPlanKey)) return { idle: "a planning round is under way" };
        const index = store.loadPlanIndex();
        if (index.open !== null) {
          const open = store.loadPlan(index.open);
          if (open && !ENDED.has(open.phase))
            return {
              begin: this.#ownRun(open.id, async () =>
                store.event(planKey(open.id), "recovered", { phase: open.phase }),
              ),
            };
        }
        const now = clock.now();
        const every = (planning.checkMinutes ?? T.DEFAULT_CHECK_MINUTES) * 60_000;
        if (index.lastCheckedAt !== null && now.getTime() - Date.parse(index.lastCheckedAt) < every)
          return { idle: "planning: the Backlog was looked at a short while ago" };
        store.savePlanIndex({ ...index, lastCheckedAt: now.toISOString() });
        const tr = this.#tracker();
        const rows = await tr.listBacklogRows();
        const pending = rows.filter((r) => r.labelIds.includes(planning.labels.pending)).length;
        const lastEndedAt = index.lastEndedAt === null ? null : new Date(index.lastEndedAt);
        const waited =
          lastEndedAt === null ||
          now.getTime() - lastEndedAt.getTime() >= planning.intervalMinutes * 60_000;
        const changed =
          !waited && pending < planning.maxPending
            ? await Pl.backlogChanged(index.snapshot, rows, this.#rules(), (r) =>
                this.#latestComment(r),
              )
            : false;
        const st = {
          freeWorker: true as const,
          todoTakeable: false as const,
          pending,
          maxPending: planning.maxPending,
          roundRunning: false as const,
          lastEndedAt,
          intervalMinutes: planning.intervalMinutes,
          now,
          backlogChanged: changed,
        };
        if (!Pl.shouldPlan(st))
          return {
            idle: `planning: ${pending} of ${planning.maxPending} waiting for approval, ${waited ? "interval passed" : changed ? "Backlog changed" : "Backlog unchanged"}`,
          };
        const found = await this.#findCandidates(await tr.listBacklog());
        if (!found.length) {
          const snapshot = await this.#snapshot(rows);
          store.savePlanIndex({
            ...store.loadPlanIndex(),
            lastEndedAt: now.toISOString(),
            snapshot,
          });
          return { idle: "planning: no candidate in Backlog" };
        }
        const id = S.planRoundId(now);
        const keys = found.map((i) => i.key);
        return {
          begin: this.#ownRun(id, async () => {
            const startedAt = clock.now().toISOString();
            store.savePlan({ id, startedAt, updatedAt: startedAt, candidates: keys });
            store.savePlanIndex({ ...store.loadPlanIndex(), open: id });
            store.event(planKey(id), "plan_started", { candidates: keys.length });
          }),
        };
      },
      reject: async () => {
        throw new Error("the planning node takes no work item, so it rejects none");
      },
    };
  }
  #latestComment = async (row: Pick<T.BacklogRow, "id" | "key">) =>
    Pl.latestCommentAt(await this.#tracker().listComments(row));
  #snapshot = (
    rows: T.BacklogRow[],
    known?: ReadonlyMap<string, string | null>,
  ): Promise<Pl.BacklogSnapshot> =>
    Pl.takeSnapshot(rows, this.#rules(), (r) =>
      known?.has(r.key) ? Promise.resolve(known.get(r.key) ?? null) : this.#latestComment(r),
    );
  #ownRun = (id: string, open: () => Promise<void>): F.OwnRun => ({
    key: planKey(id),
    open,
    go: () => this.#run(id),
    fail: (e) => this.#fail(id, e),
  });
  async #releaseRoundWorktree(id: string, wt: string | null): Promise<string | null> {
    if (wt !== null)
      try {
        if (await this.#removeWorktree(wt, id)) wt = null;
      } catch {}
    if (wt === null) await this.#d.workspace.cleanContext?.(planKey(id)).catch(() => {});
    return wt;
  }
  #saveClosedIndex(
    id: string,
    endedAt: string,
    worktree: string | null,
    snapshot?: Pl.BacklogSnapshot,
  ) {
    const idx = this.#d.store.loadPlanIndex();
    const leftovers = worktree === null ? idx.leftovers : [...idx.leftovers, { id, worktree }];
    const open = snapshot !== undefined || idx.open === id ? null : idx.open;
    this.#d.store.savePlanIndex({
      ...idx,
      open,
      lastEndedAt: endedAt,
      ...(snapshot !== undefined ? { snapshot } : {}),
      leftovers,
    });
  }
  async #fail(id: string, error: unknown): Promise<F.StepResult> {
    const { store, clock } = this.#d;
    const key = planKey(id);
    store.event(key, "plan_failed", { error: errorKind(error) });
    const round = store.loadPlan(id);
    const endedAt = clock.now().toISOString();
    if (round && !ENDED.has(round.phase)) {
      for (const q of round.queue)
        if (!ITEM_DONE.has(q.state)) await this.#clearPhaseQuietly(q.key, q.number);
      const worktree = await this.#releaseRoundWorktree(id, round.worktree);
      store.savePlan({
        ...round,
        phase: "abandoned",
        stoppedReason: round.stoppedReason ?? "规划出错",
        endedAt,
        worktree,
      });
      this.#saveClosedIndex(id, endedAt, worktree);
    }
    return { status: "plan_stopped", key, reason: "规划出错，这一轮结束了" };
  }
  async cleanup(active: ReadonlySet<string>): Promise<void> {
    const { store } = this.#d;
    const index = store.loadPlanIndex();
    if (!index.leftovers.length) return;
    const left = [];
    for (const entry of index.leftovers)
      if (active.has(planKey(entry.id)) || !(await this.#removeWorktree(entry.worktree, entry.id)))
        left.push(entry);
      else {
        const round = store.loadPlan(entry.id);
        if (round) store.savePlan({ ...round, worktree: null });
      }
    if (left.length !== index.leftovers.length)
      store.savePlanIndex({ ...store.loadPlanIndex(), leftovers: left });
  }
  async #run(id: string): Promise<F.StepResult> {
    const { store } = this.#d;
    const loaded = this.#host.need(store.loadPlan(id));
    const ctx: Ctx = {
      round: loaded,
      key: planKey(id),
      ...(loaded.bodiesDir !== null ? { bodiesDir: loaded.bodiesDir } : {}),
      save: async (patch) => {
        ctx.round = store.savePlan({ ...ctx.round, ...patch });
      },
    };
    const guardBlocked = async (fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (e) {
        if (!(e instanceof F.Blocked)) throw e;
        await ctx.save({ stoppedReason: e.message });
      }
    };
    if (ctx.round.phase === "triage" && ctx.round.stoppedReason === null)
      await guardBlocked(() => this.#triage(ctx));
    if (
      ctx.round.phase === "shaping" &&
      ctx.round.stoppedReason === null &&
      ctx.bodiesDir === undefined &&
      ctx.round.candidates.length
    )
      await guardBlocked(async () => {
        const read = await Promise.all(ctx.round.candidates.map((k) => this.#read(numberOf(k))));
        await this.#stageBodies(
          ctx,
          read.filter((i): i is T.Issue => i !== undefined),
        );
      });
    if (ctx.round.stoppedReason !== null) {
      await this.#end(ctx);
      return { status: "plan_stopped", key: ctx.key, reason: ctx.round.stoppedReason };
    }
    if (ctx.round.phase === "shaping")
      for (let i = 0; i < ctx.round.queue.length; i++) await this.#shapeItem(ctx, i);
    await this.#end(ctx);
    const stats = queueStats(ctx.round.queue);
    const maxAsk = this.#planning().maxAsk ?? T.DEFAULT_MAX_ASK;
    const extraAsked = ctx.round.triage
      ? askedThisRound(ctx.round.triage, ctx.round.candidates, maxAsk).size
      : 0;
    return { status: "planned", key: ctx.key, ...stats, asked: stats.asked + extraAsked };
  }
  #readRoots(ctx: Ctx): string[] {
    const base = this.#d.config.research?.readRoots ?? [];
    const staged = ctx.bodiesDir ?? ctx.round.bodiesDir ?? undefined;
    return staged !== undefined ? [...base, staged] : [...base];
  }
  async #stageBodies(ctx: Ctx, issues: readonly T.Issue[]): Promise<string> {
    const stage = this.#d.workspace.stageContext ?? (async (scope: string) => `/staged/${scope}`);
    try {
      const bodiesDir = await stage(ctx.key, buildBoundedPlanBodies(issues));
      ctx.bodiesDir = bodiesDir;
      await ctx.save({ bodiesDir });
      return bodiesDir;
    } catch (e) {
      if ((e as { data?: { reason?: unknown } } | null)?.data?.reason === "too_large")
        throw new F.Blocked("候选工单正文超出 daemon 上下文限制，无法继续本轮规划");
      throw e;
    }
  }
  async #removeWorktree(path: string, id?: string): Promise<boolean> {
    const { config: c, workspace } = this.#d;
    const opts = { force: true, ...(id !== undefined ? { contextScope: planKey(id) } : {}) };
    return (
      (await workspace.remove(
        { cwd: c.repoRoot, timeoutMs: c.commandTimeoutMs },
        path,
        [],
        opts,
      )) === "removed"
    );
  }
  async #prepare(ctx: Ctx, wt: string): Promise<void> {
    if (ctx.rules !== undefined) return;
    try {
      ctx.rules = Pl.workflowRules(
        await this.#host.need(this.#d.workspace.readText)(wt, WORKFLOW_SKILL),
      );
    } catch (e) {
      if (e instanceof F.NetworkWait) throw e;
      if (isMissingFile(e)) ctx.rules = DEFAULT_WORKFLOW_RULES;
      else
        throw new F.Blocked(
          `读不到工单规范（${WORKFLOW_SKILL}）：${e instanceof Error ? e.message : String(e)}`,
        );
    }
    if (ctx.round.candidates.some((k) => /(^|\.)CYC-\d+$/.test(k)))
      try {
        const ex = await this.#tracker().get(443);
        ctx.example = {
          key: ex.key,
          title: ex.title,
          description: ex.description.replace(
            /`bun test (?!\.\/)([^`\s/][^`]*)`/g,
            "`bun test ./$1`",
          ),
        };
      } catch {}
  }
  async #triage(ctx: Ctx): Promise<void> {
    const { config, store } = this.#d;
    const planning = this.#planning();
    const tr = this.#tracker();
    let backlog = await tr.listBacklog();
    if (ctx.round.triage === null && !ctx.round.candidates.length) {
      const found = await this.#findCandidates(backlog);
      if (!found.length) {
        store.event(ctx.key, "plan_triaged", {
          candidates: 0,
          can: 0,
          ask: 0,
          split: 0,
          unfit: 0,
          queued: 0,
        });
        return ctx.save({ phase: "shaping" });
      }
      await ctx.save({ candidates: found.map((i) => i.key) });
    }
    if (ctx.round.worktree === null) {
      const fetched = await this.#host.netExec(ctx.key, "git fetch", () =>
        this.#d.workspace.fetchMain({ cwd: config.repoRoot, timeoutMs: config.commandTimeoutMs }),
      );
      if (fetched.code !== 0) throw new F.Blocked(`git fetch 失败：${F.tail(fetched.output)}`);
      const created = await this.#createSession(ctx.key, "triage", `[${ctx.key}] Triage`, ctx.key);
      if (ctx.round.triageSessionId && ctx.round.triageSessionId !== created.sessionId)
        await this.#d.sessions.delete?.(ctx.round.triageSessionId).catch(() => {});
      await ctx.save({ worktree: created.cwd, triageSessionId: created.sessionId });
    }
    const wt = this.#host.need(ctx.round.worktree ?? undefined);
    await this.#prepare(ctx, wt);
    if (ctx.round.triage === null) {
      const issues = (
        await Promise.all(ctx.round.candidates.map((k) => this.#read(numberOf(k))))
      ).filter((i): i is T.Issue => i !== undefined);
      if (issues.length !== ctx.round.candidates.length)
        await ctx.save({ candidates: issues.map((i) => i.key) });
      const bodiesDir = await this.#stageBodies(ctx, issues);
      const [candidates, board] = await Promise.all([
        this.#summaries(issues, backlog),
        this.#board(issues, backlog),
      ]);
      const brief = Pr.triageBrief(config.roles.triage.instructions, {
        candidates,
        board,
        bodiesDir,
        readRoots: this.#readRoots(ctx),
        maxCriteria: config.maxCriteria,
      });
      for (;;) {
        const f = ctx.round.triageFindings;
        const prompt = f === null ? brief : Pr.triageFixBrief(ctx.round.triageRound, f);
        const res = await this.#sessionTurn(ctx, "triage", wt, {
          sessionId: ctx.round.triageSessionId,
          title: `[${ctx.key}] Triage`,
          prompt,
          fresh: brief,
          saveSession: (id) => ctx.save({ triageSessionId: id }),
          who: "盘点",
        });
        const checked = Pl.checkTriage(Pl.parseTriage(res.text), ctx.round.candidates);
        if (checked.ok) {
          const { categories, priorities, order, reasons, questions } = checked.triage;
          await ctx.save({
            triage: { categories, priorities, order, reasons, questions },
            triageFindings: null,
          });
          break;
        }
        if (ctx.round.triageRound >= config.maxFixRounds)
          throw new F.Blocked(
            `盘点修复了 ${ctx.round.triageRound} 轮仍未通过：${F.head(checked.findings.join("；"), 600)}`,
          );
        await ctx.save({
          triageRound: ctx.round.triageRound + 1,
          triageFindings: checked.findings,
        });
      }
    }
    const triage = this.#host.need(ctx.round.triage ?? undefined);
    const asking = askedThisRound(
      triage,
      ctx.round.candidates,
      planning.maxAsk ?? T.DEFAULT_MAX_ASK,
    );
    for (const key of ctx.round.candidates) await this.#writeTriage(ctx, key, asking);
    backlog = await tr.listBacklog();
    ctx.backlog = backlog;
    const room = Math.max(
      0,
      planning.maxPending -
        backlog.filter((i) => i.labelIds.includes(planning.labels.pending)).length,
    );
    const queue: S.ShapeItem[] = [];
    for (const key of triage.order.slice(0, room)) {
      const issue = await this.#read(numberOf(key));
      if (issue)
        queue.push(S.ShapeItemSchema.parse({ key, issueId: issue.id, number: issue.number }));
    }
    const c = (cat: Pl.Category) =>
      Object.values(triage.categories).filter((x) => x === cat).length;
    store.event(ctx.key, "plan_triaged", {
      candidates: ctx.round.candidates.length,
      can: c("能做"),
      ask: c("要问"),
      split: c("要拆"),
      unfit: c("不适合"),
      queued: queue.length,
    });
    await ctx.save({ queue, phase: "shaping" });
  }
  async #read(num: number): Promise<T.Issue | undefined> {
    try {
      return await this.#tracker().get(num);
    } catch (e) {
      if (e instanceof Error && isNetworkError(e.message)) throw e;
      return undefined;
    }
  }
  #stillOurs(issue: T.Issue): "moved" | "skip" | undefined {
    const p = this.#planning();
    return issue.columnId !== p.backlogColumn
      ? "moved"
      : issue.labelIds.includes(p.labels.skip)
        ? "skip"
        : undefined;
  }
  async #writeTriage(ctx: Ctx, key: string, asking: ReadonlySet<string>): Promise<void> {
    const triage = this.#host.need(ctx.round.triage ?? undefined);
    if (triage.categories[key] === "不适合") return;
    const done = new Set(ctx.round.triageDone[key] ?? []);
    const mark = async (step: string) => {
      done.add(step);
      await ctx.save({ triageDone: { ...ctx.round.triageDone, [key]: [...done] } });
    };
    const issue = await this.#read(numberOf(key));
    if (!issue || this.#stillOurs(issue) !== undefined) return;
    const reason = triage.reasons[key] ?? "";
    const questions = triage.questions[key] ?? [];
    if (findSecrets([reason, ...questions].join("\n")).length) return;
    const to = triage.priorities[key] as T.Priority | undefined;
    if (to !== undefined && !done.has("priority")) {
      if (!done.has("priorityComment") && issue.priority !== to) {
        await this.#commentOnce(
          issue,
          `规划节点调整了优先级：${issue.priority ?? "无"} → ${to}。\n\n理由：${reason}`,
        );
        await mark("priorityComment");
      }
      if (done.has("priorityComment") && issue.priority !== to) {
        await this.#tracker().setPriority(issue, to);
        this.#d.store.event(ctx.key, "plan_priority_changed", {
          issue: key,
          from: issue.priority ?? "none",
          to,
        });
      }
      await mark("priority");
    }
    if (triage.categories[key] === "要问" && asking.has(key))
      await this.#ask(ctx, issue, questions, done.has("askComment"), done.has("askLabel"), mark);
  }
  async #ask(
    ctx: Ctx,
    issue: T.Issue,
    qs: string[],
    commented: boolean,
    labelled: boolean,
    mark: AskMark,
  ): Promise<void> {
    if (!commented) {
      await this.#commentOnce(
        issue,
        `规划节点需要先问清楚这几点，才能把这张工单整理成可以批准的样子：\n\n${qs.map((q, i) => `${i + 1}. ${q}`).join("\n")}\n\n回答后请摘掉「待回答」标签，这张工单会重新参加规划。`,
      );
      await mark("askComment");
    }
    if (!labelled) {
      await this.#tracker().markAwaitingAnswer(issue);
      this.#d.store.event(ctx.key, "plan_asked", { issue: issue.key, questions: qs.length });
      await mark("askLabel");
    }
  }
  async #commentOnce(issue: T.Issue, text: string): Promise<void> {
    const tr = this.#tracker();
    if (!(await tr.listComments(issue)).some((c) => c.body.trim() === text.trim()))
      await tr.comment(issue, text);
  }
  #typeOf = (issue: T.Issue): "Feature" | "Bug" =>
    issue.typeId === this.#d.config.bugTypeId ? "Bug" : "Feature";
  async #parent(issue: T.Issue, backlog: T.Issue[]): Promise<T.Issue | null> {
    if (issue.parentId === null) return null;
    return (
      backlog.find((i) => i.id === issue.parentId) ??
      (issue.parent
        ? await this.#tracker()
            .get(issue.parent.number)
            .catch(() => null)
        : null)
    );
  }
  #links = (issue: T.Issue): string[] =>
    (issue.links ?? []).map(
      (l) =>
        `${l.kind === "blocks" ? (l.direction === "inward" ? "blocked by" : "blocks") : l.kind} ${l.key} ${l.title}`,
    );
  async #summaries(issues: T.Issue[], backlog: T.Issue[]): Promise<Pr.CandidateSummary[]> {
    const out: Pr.CandidateSummary[] = [];
    for (const i of issues) {
      const p = (await this.#parent(i, backlog)) ?? i.parent;
      out.push({
        key: i.key,
        title: i.title,
        type: this.#typeOf(i),
        priority: i.priority,
        parent: p ? issueLine(p) : null,
        links: this.#links(i),
        opening: Pl.openingParagraph(i.description),
        length: [...i.description].length,
      });
    }
    return out;
  }
  async #board(issues: T.Issue[], backlog: T.Issue[]): Promise<Pr.BoardView> {
    const planning = this.#planning();
    const tr = this.#tracker();
    const epics = new Map<string, T.Issue>();
    for (const i of backlog) if (i.typeId === planning.epicTypeId) epics.set(i.key, i);
    for (const issue of issues) {
      const p = await this.#parent(issue, backlog);
      if (p?.typeId === planning.epicTypeId) epics.set(p.key, p);
    }
    const [todo, inProgress] = await Promise.all([tr.listTodo(), tr.listInProgress()]);
    const pending = backlog
      .filter((i) => i.labelIds.includes(planning.labels.pending))
      .map(issueLine);
    const epicViews = [...epics.values()].map((e) => ({
      key: e.key,
      title: e.title,
      opening: Pl.openingParagraph(e.description),
    }));
    return {
      todo: todo.map(issueLine),
      inProgress: inProgress.map(issueLine),
      pending,
      epics: epicViews,
    };
  }
  async #sessionTurn(
    ctx: Ctx,
    role: T.SessionRole,
    wt: string,
    s: TurnOpts,
  ): Promise<T.TurnResult> {
    const { config, store } = this.#d;
    const fresh = s.fresh ?? s.prompt;
    const create = async () => {
      const id = (await this.#createSession(ctx.key, role, s.title, basename(wt), s.ticketNumber))
        .sessionId;
      await s.saveSession(id);
      return id;
    };
    const opts = {
      role,
      worktree: wt,
      timeoutMs: config.turnTimeoutMs,
      readRoots: this.#readRoots(ctx),
    };
    const before = await this.#host.snapshot(wt);
    const [sid, prompt] = s.sessionId === null ? [await create(), fresh] : [s.sessionId, s.prompt];
    const res = await this.#host.turn(ctx.key, sid, prompt, opts).catch(async (e) => {
      if (!(e instanceof T.SessionLost)) throw e;
      return this.#host.turn(ctx.key, await create(), fresh, opts);
    });
    store.event(ctx.key, `${role}_turn`, { stop: res.stopReason });
    if ((await this.#host.snapshot(wt)) !== before)
      throw new Tampered(`${s.who}会话修改了工作区，自动化不信任这次的结果。`);
    this.#host.mustHaveEnded(s.who, res);
    return res;
  }
  async #shapeItem(ctx: Ctx, index: number): Promise<void> {
    const item = () => ctx.round.queue[index] as S.ShapeItem;
    const save: SaveItem = (patch) =>
      ctx.save({ queue: ctx.round.queue.map((q, j) => (j === index ? { ...q, ...patch } : q)) });
    for (;;) {
      const st = item().state;
      if (ITEM_DONE.has(st)) return;
      try {
        if (st === "waiting") await this.#begin(ctx, item(), save);
        else if (st === "shape") await this.#shape(ctx, item(), save);
        else if (st === "shape_qa") await this.#qa(ctx, item(), save);
        else if (st === "writing") await this.#write(ctx, item(), save);
        else if (st === "asked") return await this.#asked(ctx, item(), save);
        else if (st === "stopped") return await this.#stopped(item(), save);
      } catch (e) {
        if (!(e instanceof F.Blocked)) {
          if (isNetworkError(e instanceof Error ? e.message : String(e))) throw e;
          this.#d.store.event(ctx.key, "plan_item_failed", {
            issue: item().key,
            error: errorKind(e),
          });
          if (st === "stopped") return await save({ stopCommented: true });
          await save({ state: "stopped", stoppedReason: "规划时出错" });
          continue;
        }
        await save({ state: "stopped", stoppedReason: e.message });
        this.#d.store.event(ctx.key, "plan_shape_stopped", {
          issue: item().key,
          rounds: item().round,
        });
      }
    }
  }
  async #clearPhaseQuietly(key: string, num: number): Promise<void> {
    const issue = await this.#read(num).catch(() => undefined);
    if (issue) await this.#host.clearPhase(key, issue).catch(() => {});
  }
  async #abandon(
    ctx: Ctx,
    item: S.ShapeItem,
    i: T.Issue | undefined,
    why: string,
    save: SaveItem,
  ): Promise<void> {
    await save({ state: "abandoned" });
    this.#d.store.event(ctx.key, "plan_abandoned", { issue: item.key, why });
    if (i) await this.#host.clearPhase(item.key, i);
  }
  async #begin(ctx: Ctx, item: S.ShapeItem, save: SaveItem): Promise<void> {
    const issue = await this.#read(item.number);
    if (!issue) return this.#abandon(ctx, item, undefined, "gone", save);
    const why =
      this.#stillOurs(issue) ??
      (issue.labelIds.includes(this.#planning().labels.pending) ? "pending" : undefined);
    if (why !== undefined) return this.#abandon(ctx, item, issue, why, save);
    await save({ state: "shape", hash: Pl.bodyHash(issue.title, issue.description) });
  }
  async #nextRound(item: S.ShapeItem, findings: string, save: SaveItem): Promise<void> {
    if (item.round >= this.#d.config.maxFixRounds)
      throw new F.Blocked(
        `修复了 ${item.round} 轮仍未通过。最后一次的问题：\n${F.head(findings, 1500)}`,
      );
    await save({ state: "shape", round: item.round + 1, findings });
  }
  async #shape(ctx: Ctx, item: S.ShapeItem, save: SaveItem): Promise<void> {
    const { config } = this.#d;
    const planning = this.#planning();
    const tr = this.#tracker();
    const triage = this.#host.need(ctx.round.triage ?? undefined);
    const wt = this.#host.need(ctx.round.worktree ?? undefined);
    await this.#prepare(ctx, wt);
    const issue = await tr.get(item.number);
    this.#host.mirror(item.key, issue, "plan");
    if (!ctx.backlog) ctx.backlog = await tr.listBacklog();
    const backlog = ctx.backlog;
    const parent = await this.#parent(issue, backlog);
    const siblings =
      issue.parentId === null
        ? []
        : backlog
            .filter((i) => i.parentId === issue.parentId && i.id !== issue.id)
            .map((i) => `sibling ${issueLine(i)}`);
    const format: Pr.ShapeFormat = {
      key: issue.key,
      type: this.#typeOf(issue),
      standalone: issue.parentId === null,
      maxSplit: planning.maxSplit,
    };
    const parentInfo = parent
      ? { key: parent.key, title: parent.title, description: parent.description }
      : null;
    const triageInfo = {
      category: (triage.categories[item.key] ?? "能做") as Pl.Category,
      reason: triage.reasons[item.key] ?? "",
    };
    const template = format.type === "Bug" ? planning.templates.bug : planning.templates.feature;
    const brief = Pr.shapeBrief(config.roles.shape.instructions, issue, {
      format,
      comments: await tr.listComments(issue),
      parent: parentInfo,
      related: [...this.#links(issue), ...siblings],
      template,
      triage: triageInfo,
      rules: this.#host.need(ctx.rules),
      maxCriteria: config.maxCriteria,
      readRoots: this.#readRoots(ctx),
      ...(ctx.example ? { example: ctx.example } : {}),
    });
    const f = item.findings;
    const fresh =
      f === null
        ? brief
        : `${brief}\n\nAn earlier reply was sent back with these findings; do not repeat them:\n${f}`;
    const prompt = f === null ? brief : Pr.shapeFixBrief(item.round, f, format);
    const res = await this.#sessionTurn(ctx, "shape", wt, {
      sessionId: item.shapeSessionId,
      title: `[${item.key}] Shape`,
      prompt,
      fresh,
      saveSession: (id) => save({ shapeSessionId: id }),
      who: "加工",
      ticketNumber: item.number,
    });
    const output = Pl.parseShape(res.text);
    const paths = Pl.collectShapeTestPaths(output);
    const checked = paths.length
      ? await this.#host.need(this.#d.workspace.checkPaths)(wt, paths)
      : {};
    const found = Pl.checkShape(output, issue, {
      ...config,
      maxSplit: planning.maxSplit,
      exists: (p) => p === "." || checked[p] === true,
      suites: Pl.integrationSuites(),
    });
    if (found.length)
      return this.#nextRound(
        item,
        `The loop's checks found:\n${found.map((x) => `- ${x}`).join("\n")}`,
        save,
      );
    if (Pl.shapeKind(output) === "questions")
      await save({ state: "asked", questions: output.questions ?? [], findings: null });
    else await save({ state: "shape_qa", output: toShaped(output), findings: null });
  }
  async #qa(ctx: Ctx, item: S.ShapeItem, save: SaveItem): Promise<void> {
    const { config, store } = this.#d;
    const tr = this.#tracker();
    const wt = this.#host.need(ctx.round.worktree ?? undefined);
    await this.#prepare(ctx, wt);
    const issue = await tr.get(item.number);
    this.#host.mirror(item.key, issue, "planQa");
    const prompt = Pr.shapeQaBrief(config.roles.shape_qa.instructions, issue, {
      comments: await tr.listComments(issue),
      output: this.#host.need(item.output ?? undefined),
      rules: this.#host.need(ctx.rules),
      readRoots: this.#readRoots(ctx),
    });
    const attempts = Math.max(1, config.maxQaRetries + 1);
    let verdict: Pr.Verdict | undefined;
    let last = "";
    let sid = item.qaSessionId;
    const saveSession = async (id: string) => {
      sid = id;
      await save({ qaSessionId: id });
    };
    for (let attempt = 0; attempt < attempts && !verdict; attempt++) {
      if (attempt > 0) {
        store.event(ctx.key, "qa_retry", { issue: item.key, attempt });
        sid = null;
      }
      const res = await this.#sessionTurn(ctx, "shape_qa", wt, {
        sessionId: sid,
        title: `[${item.key}] Shape QA`,
        prompt,
        saveSession,
        who: "规划 QA",
        ticketNumber: item.number,
      }).catch((e) => {
        if (e instanceof F.Blocked && !(e instanceof Tampered)) {
          last = e.message;
          return undefined;
        }
        throw e;
      });
      if (!res) continue;
      const checked = Pr.checkQaVerdict(res.text);
      if (checked.ok) verdict = checked.verdict;
      else last = checked.reason;
    }
    if (!verdict)
      throw new F.Blocked(
        `规划 QA 系统故障（不是加工结果的问题）：共尝试 ${attempts} 次仍没有可用的审查结论。最后一次：${last}`,
      );
    if (!verdict.pass)
      return this.#nextRound(
        item,
        `Independent review found:\n${Pr.formatFindings(verdict)}`,
        save,
      );
    await save({ state: "writing" });
  }
  async #write(ctx: Ctx, start: S.ShapeItem, save: SaveItem): Promise<void> {
    const { store } = this.#d;
    const tr = this.#tracker();
    const triage = this.#host.need(ctx.round.triage ?? undefined);
    let item = start;
    const step = async (patch: Partial<S.ShapeItem>) => {
      item = { ...item, ...patch };
      await save(patch);
    };
    const out = this.#host.need(item.output ?? undefined);
    const reason = triage.reasons[item.key] ?? "";
    const guard = async (): Promise<T.Issue | undefined> => {
      const fresh = await tr.get(item.number);
      const wrote = out.kind === "rewrite" ? out : (out.epic ?? out.parts[0] ?? null);
      const hash = Pl.bodyHash(fresh.title, fresh.description);
      const same =
        hash === item.hash ||
        (wrote !== null &&
          (hash === Pl.bodyHash(wrote.title, wrote.description) ||
            (item.before !== null && hash === Pl.bodyHash(wrote.title, item.before.description))));
      const why = same ? this.#stillOurs(fresh) : "edited";
      if (why !== undefined) {
        await this.#abandon(ctx, item, fresh, why, save);
        return undefined;
      }
      return fresh;
    };
    if (!item.originalCommented) {
      const allText = [
        out.title,
        out.description,
        out.notes,
        reason,
        ...out.parts.flatMap((p) => [p.title, p.description]),
        ...(out.epic ? [out.epic.title, out.epic.description] : []),
      ].join("\n");
      const kinds = findSecrets(allText);
      if (kinds.length) {
        store.event(ctx.key, "secrets_found", { issue: item.key, kinds: kinds.join(",") });
        throw new F.Blocked(
          `加工结果里有疑似凭据（${kinds.join("、")}），没有写进工单，这里也不贴原文。`,
        );
      }
    }
    let original = await guard();
    if (!original) return;
    if (!item.originalCommented) {
      await this.#commentOnce(
        original,
        `${ORIGINAL_HEADING}\n\n标题：${original.title}\n\n${original.description}`,
      );
      await step({ originalCommented: true });
    }
    if (!item.rewritten) {
      if (item.before === null)
        await step({ before: { title: original.title, description: original.description } });
      const target = out.kind === "rewrite" ? out : (out.epic ?? this.#host.need(out.parts[0]));
      if (out.kind === "split" && out.epic !== null) await tr.makeEpic(original);
      await tr.setTitle(original, target.title);
      await tr.setDescription(original, target.description);
      await step({ rewritten: true });
      original = await tr.get(item.number);
    }
    let chain: T.Issue[] = [original];
    if (out.kind === "split") {
      const made = out.epic !== null ? out.parts : out.parts.slice(1);
      const parentId = out.epic !== null ? original.id : original.parentId;
      const priority = original.priority ?? triage.priorities[item.key] ?? "medium";
      for (let k = item.created.length; k < made.length; k++) {
        const part = this.#host.need(made[k]);
        let num =
          item.pendingCreate?.index === k
            ? (await tr.listBacklog()).find(
                (i) =>
                  i.parentId === parentId &&
                  i.title === part.title &&
                  i.number !== item.number &&
                  !item.created.includes(i.number),
              )?.number
            : undefined;
        if (num === undefined) {
          const fresh = await guard();
          if (!fresh) return;
          original = fresh;
          await step({ pendingCreate: { index: k, title: part.title } });
          num = (
            await tr.createIssue({
              kind: part.type,
              title: part.title,
              description: part.description,
              parentId,
              priority,
            })
          ).number;
        }
        await step({ created: [...item.created, num], pendingCreate: null });
      }
      ctx.backlog = undefined;
      const parts = await Promise.all(item.created.map((n) => tr.get(n)));
      chain = out.epic !== null ? parts : [original, ...parts];
      for (let j = item.linkedCount; j < chain.length - 1; j++) {
        if (!(await guard())) return;
        await tr.linkBlocks(chain[j] as T.Issue, (chain[j + 1] as T.Issue).id);
        await step({ linkedCount: j + 1 });
      }
      if (!item.linked) await step({ linked: true });
    }
    const runStep = async (done: boolean, patch: Partial<S.ShapeItem>, fn: () => Promise<void>) => {
      if (done) return true;
      if (!(await guard())) return false;
      await fn();
      await step(patch);
      return true;
    };
    const splitLines = [
      ...(out.epic !== null ? [`- ${original.key}（改成 Epic）`] : []),
      ...chain.map((i) => `- ${issueLine(i)}`),
    ];
    const list = out.kind === "split" ? `\n\n拆成了：\n${splitLines.join("\n")}` : "";
    if (
      !(await runStep(item.notesCommented, { notesCommented: true }, () =>
        this.#commentOnce(
          original as T.Issue,
          `${NOTES_HEADING}\n\n${out.notes}\n\n盘点的理由：${reason}${list}`,
        ),
      ))
    )
      return;
    if (
      !(await runStep(item.labelled, { labelled: true }, async () => {
        for (const i of chain) await tr.markPending(i);
      }))
    )
      return;
    await step({ state: "done" });
    await this.#host.clearPhase(item.key, original);
    store.event(ctx.key, "plan_shaped", {
      issue: item.key,
      form: out.kind,
      parts: out.kind === "split" ? out.parts.length : 1,
      rounds: item.round,
      keys: chain.map((i) => i.key).join(","),
    });
  }
  async #asked(ctx: Ctx, item: S.ShapeItem, save: SaveItem): Promise<void> {
    const issue = await this.#tracker().get(item.number);
    const questions = item.questions ?? [];
    let cur = item;
    const why = this.#stillOurs(issue);
    if (why === undefined && findSecrets(questions.join("\n")).length)
      throw new F.Blocked("加工会话提的问题里有疑似凭据，没有发出去。");
    if (why === undefined)
      await this.#ask(ctx, issue, questions, cur.askCommented, cur.askLabelled, async (s) => {
        const patch = s === "askComment" ? { askCommented: true } : { askLabelled: true };
        cur = { ...cur, ...patch };
        await save(patch);
      });
    await this.#host.clearPhase(item.key, issue);
  }
  async #stopped(item: S.ShapeItem, save: SaveItem): Promise<void> {
    const issue = await this.#read(item.number);
    if (!issue) return;
    if (!item.stopCommented) {
      const said = item.stoppedReason ?? "";
      const leaked = findSecrets(said);
      const detail = leaked.length
        ? `原因里有疑似凭据（${leaked.join("、")}），没有贴出原文。`
        : said;
      await this.#commentOnce(
        issue,
        `规划节点没能加工这张工单，这次什么都没有改：${detail}\n\n工单的标题、正文或评论有变化后，规划节点会再看它。`,
      );
      await save({ stopCommented: true });
    }
    await this.#host.clearPhase(item.key, issue);
  }
  async #end(ctx: Ctx): Promise<void> {
    const { store, clock } = this.#d;
    const tr = this.#tracker();
    const { triage } = ctx.round;
    const known = new Map<string, string | null>();
    if (triage !== null) {
      const memory = store.loadPlanMemory();
      await T.mapLimit(ctx.round.candidates, 6, async (key) => {
        const issue = await this.#read(numberOf(key));
        if (!issue) return;
        const lastCommentAt = Pl.latestCommentAt(await tr.listComments(issue));
        known.set(issue.key, lastCommentAt);
        known.set(key, lastCommentAt);
        memory[key] = {
          category: triage.categories[key] ?? null,
          bodyHash: Pl.bodyHash(issue.title, issue.description),
          lastCommentAt,
          stopped: ctx.round.queue.find((q) => q.key === key)?.state === "stopped",
        };
      });
      store.savePlanMemory(memory);
    }
    const snapshot = await this.#snapshot(await tr.listBacklogRows(), known);
    const worktree = await this.#releaseRoundWorktree(ctx.round.id, ctx.round.worktree);
    const endedAt = clock.now().toISOString();
    store.event(ctx.key, "plan_finished", {
      outcome: ctx.round.stoppedReason === null ? "finished" : "triage_stopped",
      ...queueStats(ctx.round.queue),
    });
    await ctx.save({
      phase: ctx.round.stoppedReason === null ? "finished" : "abandoned",
      endedAt,
      worktree,
    });
    this.#saveClosedIndex(ctx.round.id, endedAt, worktree, snapshot);
  }
}
