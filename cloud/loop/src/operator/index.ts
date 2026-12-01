// The operator agent's loop (CYC-486): outside Intake, inside the Work loop's process, in one worker's place. It is
// woken, never resident: a supervisor `stuck` Notice, or `blockedThreshold` Blocked tickets, start one read-only
// session that reads the exported state and answers with a diagnosis, which is written as an `operator` Notice.
// Its `<action>` blocks are validated here (`actions.ts`); a rejected one is recorded as an event.

import type { LoopApiHandler, ProjectApi } from "../api.ts";
import { SqliteStore } from "../db/store.ts";
import type { StepResult } from "../engine/flow.ts";
import { ROUND_WARN_NOTICE_PREFIX } from "../flows/rounds.ts";
import {
  parseOperatorActions,
  parseOperatorReply,
  parseOperatorUnreadable,
} from "../parse/blocks.ts";
import { allowedCommands } from "../preflight.ts";
import { type OperatorWake, operatorBrief } from "../prompts/operator.ts";
import { sessionAgent } from "../roles.ts";
import { computeStats } from "../stats.ts";
import type { Config, Sessions } from "../types.ts";
import {
  GRAPH_VERBS,
  type GraphAction,
  type OperatorAction,
  validateOperatorAction,
} from "./actions.ts";
import { executeOperatorAction } from "./execute.ts";
import { exportDirOf, writeExport } from "./export.ts";
import { executeGraphAction, operatorGaveNoConclusion } from "./graph.ts";

/** How often the wake conditions are looked at: every worker asks, the store is read at most this often. */
const LOOK_EVERY_MS = 15_000;
/** Kept in the Notice: a diagnosis is a paragraph. */
const NOTICE_CHARS = 4000;

export type OperatorDeps = {
  config: Config;
  project: ProjectApi;
  handler: LoopApiHandler;
  sessions: Sessions;
  now: () => Date;
  log: (line: string) => void;
  /** Where the events are written: `operator_woken` is what `stats.operatorWakes` counts. */
  stopped?: () => boolean;
  /** The planning node (CYC-488): run when nothing else woke it and Todo has nothing to claim; null when it does not apply. */
  planning?: { step: () => Promise<StepResult | null> };
};

type Wake = { wake: OperatorWake; ref: string; runKeys: string[] };

const MINUTE_MS = 60_000;
/** An inspection that found nothing says so with an empty block; anything else without a diagnosis is a failure. */
const EMPTY_DIAGNOSIS = /<diagnosis>\s*<\/diagnosis>/;

export class Operator {
  readonly #d: OperatorDeps;
  #running = false;
  #lastLook = 0;
  /** `reason:ref` of every wake that happened, read from the events at the first look. */
  #handled: Set<string> | null = null;
  /** The Blocked keys of the last Blocked wake: a wake needs one that is not among them. */
  #lastBlocked = new Set<string>();
  /** When the operator was last woken, for any reason, from the events; null when it never was. */
  #lastWakeMs: number | null = null;
  /** When this loop started: the schedule's origin until a wake is on record. */
  readonly #startMs: number;

  constructor(deps: OperatorDeps) {
    this.#d = deps;
    this.#startMs = deps.now().getTime();
  }

  get #store(): SqliteStore | null {
    return this.#d.project.store instanceof SqliteStore ? this.#d.project.store : null;
  }

  /** A worker offers its turn: true when the operator used it (one session, one at a time), false to go on to work. */
  async tick(): Promise<boolean> {
    return (await this.tickStep()) !== null;
  }

  /**
   * Like `tick`, with what the turn was: `{ status: "operator" }` for a diagnosis, the planning step's own result
   * for planning (so `network_wait` is not lost), null when the operator did not use the turn.
   * The look throttle is for diagnosis only; planning is asked on every turn (a round that is open resumes at once).
   */
  async tickStep(): Promise<StepResult | { status: "operator" } | null> {
    const store = this.#store;
    if (store === null || this.#d.config.dryRun || this.#running) return null;
    if (this.#d.stopped?.() === true) return null;
    this.#running = true;
    try {
      const nowMs = this.#d.now().getTime();
      if (nowMs - this.#lastLook >= LOOK_EVERY_MS) {
        this.#lastLook = nowMs;
        try {
          const found = await this.#due(store);
          if (found !== null) {
            await this.#wake(store, found);
            return { status: "operator" };
          }
        } catch (error) {
          // A failed look must not stop the worker's pipeline step.
          this.#d.log(
            `operator tick failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return await this.#plan();
    } finally {
      this.#running = false;
    }
  }

  /**
   * Planning shares this slot with diagnosis (`#running`): one session at a time. It is not a diagnosis wake, so it
   * writes no `operator_woken` and does not move the inspection schedule; the planning node keeps its own record.
   */
  async #plan(): Promise<StepResult | null> {
    const planning = this.#d.planning;
    if (planning === undefined) return null;
    try {
      return await planning.step();
    } catch (error) {
      this.#d.log(
        `operator planning failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  async #handledSet(store: SqliteStore): Promise<Set<string>> {
    if (this.#handled !== null) return this.#handled;
    const handled = new Set<string>();
    for (const e of await store.events()) {
      if (e.kind === "operator_blocked_cleared") this.#lastBlocked = new Set();
      if (e.kind !== "operator_woken") continue;
      const at = Date.parse(e.ts);
      if (Number.isFinite(at)) this.#lastWakeMs = Math.max(this.#lastWakeMs ?? at, at);
      const { reason, ref, keys } = e as unknown as Record<string, unknown>;
      if (typeof reason === "string" && typeof ref === "string") handled.add(`${reason}:${ref}`);
      if (reason === "blocked" && typeof keys === "string")
        this.#lastBlocked = new Set(keys.split(",").filter((k) => k !== ""));
    }
    this.#handled = handled;
    return handled;
  }

  /** The first reason to wake that has not woken the operator yet, or null. */
  async #due(store: SqliteStore): Promise<Wake | null> {
    const handled = await this.#handledSet(store);
    const unfinished = await store.unfinished();
    const byKey = new Map(unfinished.map((r) => [r.key, r]));
    for (const n of store.notices()) {
      if (
        n.kind !== "stuck" ||
        n.dedupe.startsWith(ROUND_WARN_NOTICE_PREFIX) ||
        handled.has(`stuck:${n.dedupe}`)
      )
        continue;
      const run = byKey.get(n.runKey);
      // A run that is finished, Blocked (a person has it) or gone is no longer stuck.
      if (run === undefined || run.phase === "blocked" || run.phase === "done") continue;
      return {
        wake: { reason: "stuck", key: n.runKey, detail: n.text },
        ref: n.dedupe,
        runKeys: [n.runKey],
      };
    }
    // D17: a graph a person returned three times waits for the operator, before the Blocked pile is looked at.
    for (const run of unfinished) {
      if (run.kind !== "dev" || run.phase !== "graph_approval") continue;
      const state = run.dev.graphApproval;
      if (state?.state !== "awaiting_operator") continue;
      const ref = `${run.key}:graph:${state.attempt}`;
      if (handled.has(`graph_returned:${ref}`)) continue;
      const issue = await this.#d.project.tracker.get(run.issueNumber);
      return {
        wake: {
          reason: "graph_returned",
          key: run.key,
          title: issue.title,
          description: issue.description,
          returns: state.returns,
          allowed: allowedCommands(this.#d.config.verification),
        },
        ref,
        runKeys: [run.key],
      };
    }
    const blocked = unfinished
      .filter((r) => r.phase === "blocked")
      .map((r) => r.key)
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    if (blocked.length < this.#d.config.operator.blockedThreshold) {
      // Below the line again: the next pile-up is a new cause.
      if (this.#lastBlocked.size > 0) {
        this.#lastBlocked = new Set();
        await store.event("operator", "operator_blocked_cleared", {});
      }
      return await this.#inspection(store);
    }
    // The same pile does not wake it twice; a Blocked ticket that was not in the last one does.
    if (blocked.every((k) => this.#lastBlocked.has(k))) return await this.#inspection(store);
    return {
      wake: { reason: "blocked", keys: blocked },
      ref: blocked.join(","),
      runKeys: blocked,
    };
  }

  /** A scheduled inspection, when a whole interval has passed since the operator was last woken, for any reason. */
  async #inspection(store: SqliteStore): Promise<Wake | null> {
    const nowMs = this.#d.now().getTime();
    const minutes = this.#d.config.operator.inspectIntervalMinutes;
    if (nowMs - (this.#lastWakeMs ?? this.#startMs) < minutes * MINUTE_MS) return null;
    const since = nowMs - minutes * MINUTE_MS;
    const recent = (await store.events()).filter((e) => Date.parse(e.ts) >= since);
    return {
      wake: { reason: "inspect", sinceMinutes: minutes, stats: computeStats(recent) },
      ref: new Date(nowMs).toISOString(),
      runKeys: [],
    };
  }

  /** The reply's actions that pass `validateOperatorAction`; each one that does not is an `operator_action_rejected` event. */
  async #validate(
    store: SqliteStore,
    text: string,
    reason: string,
    graphRun?: string,
    refused: string[] = [],
  ): Promise<(OperatorAction | GraphAction)[]> {
    const accepted: (OperatorAction | GraphAction)[] = [];
    const runs = new Map((await store.all()).map((r) => [r.key, r]));
    const raws = parseOperatorActions(text);
    // D17.2: one conclusion on the graph; a reply that gives more than one gives none.
    const isGraph = (verb: string | undefined) =>
      verb !== undefined && (GRAPH_VERBS as readonly string[]).includes(verb);
    const twoConclusions = raws.filter((r) => isGraph(r.verb)).length > 1;
    for (const raw of raws) {
      const checked =
        twoConclusions && isGraph(raw.verb)
          ? ({
              ok: false,
              code: "bad_state",
              reason: "More than one conclusion on the graph: give one.",
            } as const)
          : validateOperatorAction(raw, {
              run: (key) => runs.get(key),
              maxCriteria: this.#d.config.maxCriteria,
              verification: this.#d.config.verification,
              graphRun,
            });
      if (checked.ok) accepted.push(checked.action);
      else {
        refused.push(checked.code);
        await store.event("operator", "operator_action_rejected", {
          reason,
          verb: raw.verb ?? "",
          run: raw.run ?? "",
          why: checked.code,
          detail: checked.reason.slice(0, 500),
        });
      }
    }
    return accepted;
  }

  /** Each validated action, one after another; an action that cannot be done is an event and a Notice, never a throw. */
  async #execute(
    store: SqliteStore,
    actions: (OperatorAction | GraphAction)[],
    reason: string,
    sessionId: string,
    diagnosis = "",
  ): Promise<void> {
    for (const action of actions) {
      let done: Awaited<ReturnType<typeof executeOperatorAction>>;
      try {
        done =
          action.verb === "propose_graph" || action.verb === "ticket_unclear"
            ? await executeGraphAction(this.#graphDeps(store), action, diagnosis)
            : await executeOperatorAction(
                { store, project: this.#d.project, handler: this.#d.handler },
                action,
                reason,
              );
      } catch (error) {
        this.#d.log(
          `operator action failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        done = { ok: false, why: "error" };
      }
      const text = done.ok
        ? action.verb === "restart_run" || action.verb === "cancel_turn"
          ? `运营 agent 取消了 ${action.run} 当前一轮；这个 run 会停下等人恢复。`
          : `运营 agent 执行了 ${action.verb}（${action.run}）。`
        : `运营 agent 想 ${action.verb} ${action.run}，没能执行：${done.why}。需要人来看。`;
      if (!done.ok)
        await store.event("operator", "operator_action_failed", {
          verb: action.verb,
          run: action.run,
          why: done.why,
        });
      store.notice(
        action.run,
        "operator",
        text,
        `operator:action:${done.ok ? done.actionId : `failed:${this.#d.now().getTime()}:${action.verb}:${action.run}`}`,
        { kind: "operator", id: sessionId },
      );
    }
  }

  #graphDeps(store: SqliteStore) {
    return { store, project: this.#d.project, config: this.#d.config, now: this.#d.now };
  }

  /** D17/D19: a graph wake is not over until the run has a conclusion; without one, it is Blocked with why. */
  async #wake(store: SqliteStore, found: Wake): Promise<void> {
    const outcome = { why: "no_diagnosis" };
    try {
      await this.#wakeOnce(store, found, outcome);
    } finally {
      if (found.wake.reason === "graph_returned")
        await operatorGaveNoConclusion(this.#graphDeps(store), found.wake.key, outcome.why).catch(
          (error) =>
            this.#d.log(
              `operator graph fallback failed: ${error instanceof Error ? error.message : String(error)}`,
            ),
        );
    }
  }

  async #wakeOnce(store: SqliteStore, found: Wake, outcome: { why: string }): Promise<void> {
    const { config, project, sessions, now, log } = this.#d;
    const at = now().toISOString();
    const reason = found.wake.reason;
    // Recorded before the session: a crash or a failed session must not wake it again for the same cause.
    (await this.#handledSet(store)).add(`${reason}:${found.ref}`);
    this.#lastWakeMs = now().getTime();
    if (found.wake.reason === "blocked") this.#lastBlocked = new Set(found.wake.keys);
    await store.event("operator", "operator_woken", {
      reason,
      ref: found.ref,
      ...(found.wake.reason === "blocked" ? { keys: found.wake.keys.join(",") } : {}),
      count: found.runKeys.length,
    });
    log(`operator woken: ${reason} ${found.ref}`);
    try {
      const exportDir = await writeExport({
        handler: this.#d.handler,
        project,
        stateDir: config.stateDir,
        runKeys: found.runKeys,
        events: await store.events(),
      });
      const readRoots = [exportDir, ...(config.research?.readRoots ?? [])];
      const created = await sessions.create({
        role: "operator",
        ...sessionAgent(config, "operator"),
        title: `[${project.projectKey}] Operator: ${reason}`,
        cwd: config.repoRoot,
        run: project.projectKey,
      });
      const result = await sessions.turn(
        created.sessionId,
        operatorBrief(config.roles.operator.instructions, found.wake, { exportDir, readRoots }),
        {
          run: project.projectKey,
          role: "operator",
          worktree: created.cwd,
          timeoutMs: config.turnTimeoutMs,
          readRoots,
        },
      );
      if (result.stopReason !== "end_turn") {
        outcome.why = `operator_failed：${result.timedOut ? "timeout" : result.stopReason}`;
        await store.event("operator", "operator_failed", {
          reason,
          stop: result.stopReason,
          timedOut: result.timedOut,
        });
        return;
      }
      const reply = parseOperatorReply(result.text);
      const unreadable = parseOperatorUnreadable(result.text);
      if (reply.diagnosis === null && unreadable !== null) {
        outcome.why = "operator_failed：unreadable";
        // Not a finding: an event, not a Notice, so an unreadable export does not fill the console every hour.
        await store.event("operator", "operator_failed", {
          reason,
          stop: "unreadable",
          detail: unreadable.slice(0, 500),
        });
        return;
      }
      // The diagnosis is written before any action is looked at: an action that throws must not take it with it.
      const diagnosed = reply.diagnosis !== null;
      if (reply.diagnosis !== null) {
        if (reason === "inspect")
          await store.event("operator", "operator_inspected", { found: true });
        store.notice(
          project.projectKey,
          "operator",
          reply.diagnosis.slice(0, NOTICE_CHARS),
          `operator:${reason}:${found.ref}:${at}`,
          { kind: "operator", id: created.sessionId },
        );
      }
      const graphRun = found.wake.reason === "graph_returned" ? found.wake.key : undefined;
      const refused: string[] = [];
      const accepted = await this.#validate(store, result.text, reason, graphRun, refused).catch(
        async (error) => {
          log(
            `operator validate failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          return [];
        },
      );
      if (graphRun !== undefined)
        outcome.why =
          refused.length > 0
            ? `动作被拒（${refused.join("、")}）`
            : "没有给出 propose_graph 或 ticket_unclear";
      await this.#execute(store, accepted, reason, created.sessionId, reply.diagnosis ?? "");
      if (diagnosed) return;
      if (reply.diagnosis === null && reason === "inspect" && EMPTY_DIAGNOSIS.test(result.text)) {
        // Nothing found: no Notice, only the event.
        await store.event("operator", "operator_inspected", { found: false });
        return;
      }
      await store.event("operator", "operator_failed", { reason, stop: "no_diagnosis" });
    } catch (error) {
      log(`operator failed: ${error instanceof Error ? error.message : String(error)}`);
      outcome.why = "operator_failed：error";
      await store.event("operator", "operator_failed", { reason, stop: "error" });
    }
  }
}

export { exportDirOf };
