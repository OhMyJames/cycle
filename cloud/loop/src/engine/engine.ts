import { AsyncLocalStorage } from "node:async_hooks";
import { type Tuning, tuningToConfig } from "../config-file.ts";
import { CriteriaBook } from "../criteria.ts";
import type { PrFlow } from "../flows/pr/index.ts";
import { isNetworkError } from "../network.ts";
import type { PlanFlow } from "../operator/plan/index.ts";
import { projectPrompt } from "../preflight.ts";
import { applyPatch, type RunRecord } from "../store.ts";
import * as T from "../types.ts";
import * as F from "./flow.ts";
import { Reconciler, writeIntent } from "./reconcile.ts";
import * as W from "./waiting.ts";

export type Wiring = {
  flows: Record<F.RunKind, F.Flow>;
  todo: F.Intake;
  plan: PlanFlow;
  pr: PrFlow;
};

export class Engine {
  readonly #deps: F.Deps;
  readonly #flows: Record<F.RunKind, F.Flow>;
  readonly #todo: F.Intake;
  readonly #plan: PlanFlow;
  readonly #pr: PrFlow;
  #tuning: Tuning;
  #lastTuningProblem: string | null = null;
  readonly #stepConfig = new AsyncLocalStorage<T.Config>();
  readonly #active = new Set<string>();
  readonly #daemonHold = new W.DaemonUpdateHold();
  readonly #activeSessions = new Map<string, string>();
  #lock: Promise<void> = Promise.resolve();
  #exclusiveBusy = 0;
  #watching = false;
  readonly #reconcile = new Reconciler(() => this.#d);

  constructor(deps: F.Deps, wire: (host: F.FlowHost) => Wiring) {
    this.#deps = deps;
    this.#tuning = deps.tuning?.initial ?? {};
    const wiring = wire(this.#host());
    this.#flows = wiring.flows;
    this.#todo = wiring.todo;
    this.#plan = wiring.plan;
    this.#pr = wiring.pr;
  }

  #intakes = (config: T.Config): F.Intake[] => [
    this.#todo,
    ...(config.planning === null || this.#deps.planInIntake === false ? [] : [this.#plan.intake()]),
    ...(config.prReview === null ? [] : [this.#pr.intake()]),
  ];
  #flush = (issueId?: number) =>
    this.#reconcile.flush(issueId, { capMs: this.#d.mirrorCapMs ?? 10_000 });
  #cleanup = () =>
    W.runCleanup({
      deps: this.#d,
      flows: this.#flows,
      plan: this.#plan,
      active: this.#active,
      flush: (id) => this.#flush(id),
    });
  #flowOf = (run: RunRecord): F.Flow => this.#flows[run.kind];
  #fieldOf = (run: RunRecord): T.LoopPhase | null =>
    run.phase === "blocked" || run.phase === "done"
      ? null
      : (this.#flowOf(run).phases[run.phase]?.field ?? null);
  get #d(): F.Deps {
    return { ...this.#deps, config: this.#stepConfig.getStore() ?? this.#configNow() };
  }
  #configNow = (): T.Config => ({ ...this.#deps.config, ...tuningToConfig(this.#tuning) });
  configNow = (): T.Config => this.#configNow();
  flushIssue = (issueId: number, opts?: { capMs?: number }) => this.#reconcile.flush(issueId, opts);
  get intervalSeconds(): number | undefined {
    return this.#tuning.intervalSeconds;
  }

  #host(): F.FlowHost {
    const self = this;
    return {
      get d() {
        return self.#d;
      },
      need: (v) => {
        if (v === undefined) throw new Error("the run record is missing a value it should have");
        return v;
      },
      net: (key, cmd, fn, fail) => this.#net(key, cmd, fn, fail),
      netExec: (key, cmd, fn) =>
        this.#net(key, cmd, fn, (r) =>
          r.timedOut
            ? "Connection timed out (the command timed out)"
            : r.code !== 0
              ? r.output
              : undefined,
        ),
      turn: (key, sid, prompt, ctx) => this.#turn(key, sid, prompt, ctx),
      mustHaveEnded: F.mustHaveEnded,
      snapshot: (cwd) =>
        this.#d.workspace.snapshot({ cwd, timeoutMs: this.#d.config.commandTimeoutMs }),
      reconcile: this.#reconcile,
      clear: (run, issue) => {
        this.#flowOf(run).forget?.(run.key);
        return this.#clearKey(run.key, issue);
      },
      mirror: (key, issue, phase) => this.#mirror(key, issue, phase),
      clearPhase: (key, issue) => this.#clearKey(key, issue),
    };
  }

  async #reloadTuning(): Promise<void> {
    if (!this.#deps.tuning) return;
    try {
      this.#tuning = await this.#deps.tuning.reload();
      if (this.#lastTuningProblem !== null) this.#deps.log("tuning 恢复正常，按配置文件里的值");
      this.#lastTuningProblem = null;
    } catch (e) {
      const problem = e instanceof Error ? e.message : String(e);
      if (problem !== this.#lastTuningProblem)
        this.#deps.log(`tuning 读取失败，沿用上次的值：${problem}`);
      this.#lastTuningProblem = problem;
    }
  }

  async cancelRun(key: string): Promise<boolean> {
    const sid = this.#activeSessions.get(key);
    return sid !== undefined && this.#deps.sessions.cancel !== undefined
      ? this.#deps.sessions.cancel(sid)
      : false;
  }

  runIfInactive<V>(key: string, fn: () => V | Promise<V>, waitMs = 1500) {
    return W.runWhenIdle(
      () => (this.#exclusiveBusy > 0 ? this.#lock : undefined),
      () => this.#active.has(key),
      (r) => this.#exclusive(r),
      waitMs,
      fn,
    );
  }

  async step(): Promise<F.StepResult> {
    await this.#reloadTuning();
    return this.#stepConfig.run(this.#configNow(), () => this.#step());
  }

  async watch(): Promise<void> {
    if (this.#watching) return;
    this.#watching = true;
    try {
      await this.#stepConfig.run(this.#configNow(), async () => {
        for (const flow of Object.values(this.#flows))
          await flow
            .watch?.()
            .catch((e) =>
              this.#d.log(`watch failed: ${e instanceof Error ? e.message : String(e)}`),
            );
      });
    } finally {
      this.#watching = false;
    }
  }

  #heldSet(unfinished: RunRecord[]): Set<string> {
    const pk = this.#d.store.projectKey;
    const expand = (k: string) => {
      const p = pk ? T.resolveProjectIssueKey(pk, k) : null;
      return p ? [k, p.fullKey, p.shortKey] : [k];
    };
    return new Set([
      ...this.#active,
      ...unfinished.flatMap((r) => expand(r.key)),
      ...this.#d.store.pendingMoveKeys().flatMap(expand),
    ]);
  }

  async planStep(): Promise<F.StepResult | null> {
    await this.#reloadTuning();
    return this.#stepConfig.run(this.#configNow(), async () => {
      const { config } = this.#d;
      if (config.planning === null || this.#d.stopped?.() === true) return null;
      await this.#flush();
      const own = await this.#exclusive(async () => {
        await this.#cleanup();
        if (await this.#holdForDaemon(config)) return null;
        const held = this.#heldSet(await this.#d.store.unfinished());
        if (!("idle" in (await this.#todo.want(held)))) return null;
        const want = await this.#plan.intake().want(held);
        if (!("begin" in want)) return null;
        await W.openOwn(this.#active, want.begin);
        return want.begin;
      });
      return own === null
        ? null
        : W.goOwn(this.#d, own).finally(() => this.#active.delete(own.key));
    });
  }

  async #step(): Promise<F.StepResult> {
    await this.#flush();
    const chosen = await this.#exclusive(() => this.#choose());
    if ("result" in chosen) {
      W.recordHeartbeat(this.#d.store, W.WORKER_BEAT_KEY, {
        phase: "idle",
        waitingOn: "idle",
        deadline: null,
      });
      return chosen.result;
    }
    try {
      if ("own" in chosen) return await W.goOwn(this.#d, chosen.own);
      if (chosen.resume)
        return await this.#resume(
          chosen.resume.run,
          chosen.resume.issue,
          chosen.resume.byPerson,
          chosen.resume.woken,
        );
      return await this.#drive(chosen.run, chosen.issue, chosen.book, false);
    } finally {
      this.#active.delete(chosen.key);
    }
  }

  #exclusive<V>(fn: () => Promise<V>): Promise<V> {
    this.#exclusiveBusy++;
    const result = this.#lock.then(fn);
    const done = () => void this.#exclusiveBusy--;
    this.#lock = result.then(done, done);
    return result;
  }

  async #choose(): Promise<
    | { result: F.StepResult }
    | { key: string; resume: { run: RunRecord; issue: T.Issue; byPerson: boolean; woken: boolean } }
    | { key: string; resume?: undefined; run: RunRecord; issue: T.Issue; book: CriteriaBook }
    | { key: string; own: F.OwnRun }
  > {
    const { config, store } = this.#d;
    await this.#cleanup();
    const unfinished = await store.unfinished();
    for (const run of unfinished.sort((a, b) => a.startedAt.localeCompare(b.startedAt))) {
      if (this.#active.has(run.key)) continue;
      const flow = this.#flowOf(run);
      if (!flow.enabled(config)) continue;
      const waiting = W.waitStateOf(store, run.key);
      if (waiting === "waiting") continue;
      const wanted = await flow.stillWanted(run);
      if (!wanted || (wanted.byPerson && (await W.waitingForBlockers(this.#d, run, wanted.issue))))
        continue;
      if (waiting === "due") await W.wake(store, run.key, run.phase);
      this.#active.add(run.key);
      return {
        key: run.key,
        resume: { run, issue: wanted.issue, byPerson: wanted.byPerson, woken: waiting === "due" },
      };
    }
    if (this.#d.stopped?.() === true || (await this.#holdForDaemon(config)))
      return { result: { status: "idle" } };
    const held = this.#heldSet(unfinished);
    for (const intake of this.#intakes(config)) {
      const want = await intake.want(held);
      if ("idle" in want) continue;
      if ("begin" in want) {
        await W.openOwn(this.#active, want.begin);
        return { key: want.begin.key, own: want.begin };
      }
      if ("reject" in want) {
        await intake.reject(want.reject, want.reasons);
        return { result: { status: "rejected", key: want.reject.key, reasons: want.reasons } };
      }
      return this.#open(want.take, this.#flows[want.accepted.kind].open(want.accepted, want.take));
    }
    return { result: { status: "idle" } };
  }

  async #holdForDaemon(config: T.Config): Promise<boolean> {
    const pending = await this.#d.sessions.updatePending?.().catch(() => null);
    return this.#daemonHold.holds(pending, config, this.#d);
  }

  async #open(issue: T.Issue, opening: F.Opening) {
    const { store, clock } = this.#d;
    const [book, nowIso] = [CriteriaBook.fromSpecs(opening.specs), clock.now().toISOString()];
    const run: RunRecord = {
      key: issue.key,
      issueId: issue.id,
      issueNumber: issue.number,
      title: issue.title,
      phase: "claimed",
      round: 0,
      remoteBranch: F.branchOf(issue.number),
      ...opening.state,
      worktree: null,
      localBranch: null,
      devSessionId: null,
      qaSessionId: null,
      replacedSessions: [],
      blockedReason: null,
      resumeFrom: null,
      findings: null,
      cleanedAt: null,
      cleanupNote: null,
      startedAt: nowIso,
      updatedAt: nowIso,
    };
    this.#active.add(issue.key);
    try {
      store.transaction((tx) => {
        tx.saveCriteria(issue.key, book);
        if (opening.graph) tx.saveGraph(opening.graph);
        tx.save(run);
        writeIntent(tx, {
          run: issue.key,
          issue,
          kind: "move",
          dedupe: `move:${issue.key}:claimed:${tx.countEvents(issue.key, "claimed") + 1}`,
          payload: { to: "inProgress", from: "todo" },
        });
        tx.event(issue.key, "claimed", opening.claimed);
      });
      await this.#flush(issue.id);
    } catch (e) {
      this.#active.delete(issue.key);
      throw e;
    }
    return { key: issue.key, run, issue, book };
  }

  async #resume(
    run: RunRecord,
    issue: T.Issue,
    byPerson: boolean,
    woken: boolean,
  ): Promise<F.StepResult> {
    const { store } = this.#d;
    let [book, current] = [store.loadCriteria(run.key), run];
    if (byPerson) {
      const back = await W.putBackRun(this.#d, this.#flowOf(run), run, issue, book, () =>
        this.#flush(issue.id),
      );
      if ("rejected" in back) return { status: "rejected", key: run.key, reasons: back.rejected };
      ({ run: current, book } = back);
    } else if (woken) return this.#drive(current, issue, book, false);
    else store.event(run.key, "recovered", { phase: run.phase });
    const again = this.#flowOf(current).recheck(current, byPerson);
    if (again !== undefined) current = store.save({ ...current, phase: again });
    return this.#drive(current, issue, book, byPerson);
  }

  #mirror(key: string, issue: T.Issue, phase: T.LoopPhase | null): void {
    const { store, clock } = this.#d;
    store.transaction((tx) => {
      const last = tx.lastIntent(key, "phase");
      if (last && (last.payload as { phase: T.LoopPhase | null }).phase === phase) return;
      writeIntent(tx, {
        run: key,
        issue,
        kind: "phase",
        dedupe: `phase:${key}:${tx.countIntents(key, "phase") + 1}`,
        payload: { phase, at: clock.now().toISOString() },
      });
    });
    void this.#reconcile.flush(issue.id);
  }

  async #clearKey(key: string, issue: T.Issue): Promise<void> {
    this.#mirror(key, issue, null);
    await this.#flush(issue.id);
  }

  async #drive(
    start: RunRecord,
    issue: T.Issue,
    book: CriteriaBook,
    byPerson: boolean,
  ): Promise<F.StepResult> {
    let run = start;
    const save: F.Save = async (patch, also) => {
      run = await F.saveWith(this.#d.store, applyPatch(run, patch), also);
      if (also) await this.#flush(issue.id);
    };
    const flow = this.#flowOf(start);
    try {
      let [announce, rebase] = [byPerson, byPerson];
      for (;;) {
        if (await W.stopIfMoved(this.#d, flow, run, save)) {
          await this.#host().clear(run, issue);
          return { status: "idle" };
        }
        if (flow.beforePhase && run.phase !== "blocked" && run.phase !== "done") {
          const settled = await flow.beforePhase({ run, issue, book, announce, save, rebase });
          rebase = false;
          if (settled !== undefined) {
            await this.#host().clear(run, issue);
            return settled;
          }
        }
        this.#mirror(run.key, issue, this.#fieldOf(run));
        if (run.phase === "blocked" || run.phase === "done") return { status: "idle" };
        const wait = run.phase === "ci" ? "ci" : run.phase === "verify" ? "command" : "session";
        W.recordHeartbeat(this.#d.store, run.key, {
          phase: run.phase,
          waitingOn: wait,
          deadline: W.deadlineFor(wait, this.#d.clock.now(), this.#d.config),
        });
        const phase = flow.phases[run.phase];
        if (!phase) throw new Error(`a ${flow.kind} run has no phase ${run.phase}`);
        const result = await phase.step({ run, issue, book, announce, save });
        if (result) return result;
        if (phase.announces === true) announce = false;
        if (this.#d.stopped?.() === true) return { status: "idle" };
      }
    } catch (e) {
      if (e instanceof F.NetworkWait) {
        this.#d.store.event(run.key, "network_down", { command: e.command, phase: run.phase });
        return { status: "network_wait", key: run.key, command: e.command };
      }
      if (!(e instanceof F.Blocked)) throw e;
      await this.#host().clear(run, issue);
      return flow.block({
        run,
        issue,
        said: e.message,
        save,
        resumeFrom: e.resumeFrom,
        asked: e.asked,
      });
    }
  }

  async #turn(
    key: string,
    sessionId: string,
    prompt: string,
    context: { role: T.SessionRole; worktree: string; timeoutMs: number; readRoots?: string[] },
  ): Promise<T.TurnResult> {
    const { config, store } = this.#d;
    for (let resend = 0; ; resend++) {
      this.#activeSessions.set(key, sessionId);
      const onActivity = W.startTurnHeartbeat(
        store,
        key,
        {
          phase: context.role,
          waitingOn: "session",
          deadline: W.deadlineFor("session", this.#d.clock.now(), config),
        },
        this.#d.clock,
      );
      const result = await this.#d.sessions
        .turn(sessionId, projectPrompt(prompt, config.verification), {
          ...context,
          run: key,
          onActivity,
        })
        .finally(() => this.#activeSessions.delete(key));
      if (result.interrupted !== true || result.timedOut || this.#d.stopped?.() === true)
        return result;
      if (resend >= config.maxInterruptRetries)
        throw new F.Blocked(
          `${context.role} 会话的回合被 daemon 反复中断（已重发 ${resend} 次仍被中断）。`,
        );
      store.event(key, "turn_resent", { role: context.role, resend: resend + 1 });
    }
  }

  async #net<V>(
    key: string,
    command: string,
    fn: () => Promise<V>,
    failure: (result: V) => string | undefined,
  ): Promise<V> {
    const [{ config, store }, sleep] = [this.#d, this.#d.sleep ?? ((ms: number) => Bun.sleep(ms))];
    const down = (r: V) => {
      const f = failure(r);
      return f !== undefined && isNetworkError(f);
    };
    let result = await fn();
    if (!down(result)) return result;
    const delays = config.networkRetryDelaysMs;
    for (let attempt = 1; attempt <= config.maxNetworkRetries; attempt++) {
      await sleep(delays[Math.min(attempt - 1, delays.length - 1)] ?? 0);
      result = await fn();
      const ok = !down(result);
      store.event(key, "network_retry", { command, attempt, ok });
      if (ok) return result;
    }
    throw new F.NetworkWait(command);
  }
}
