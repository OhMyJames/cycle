import { WORKTREE_CONTEXT_MAX_BYTES, WORKTREE_CONTEXT_MAX_FILES } from "@cycle/protocol";
import * as LP from "@cycle/protocol/loop";
import type { LoopApiHandler, ProjectApi } from "../api.ts";
import {
  allowedCommands,
  CriteriaBook,
  criteriaSection,
  parseCriteria,
  withCriteriaSection,
} from "../criteria.ts";
import { SqliteStore } from "../db/store.ts";
import type { StepResult } from "../engine/flow.ts";
import { commentIntent, ROUND_WARN_NOTICE_PREFIX, sha256 } from "../flows/ticket.ts";
import * as B from "../parse/blocks.ts";
import type { Workspace } from "../ports/workspace.ts";
import { type OperatorWake, operatorBrief } from "../prompts/index.ts";
import { sessionAgent } from "../roles.ts";
import { computeStats } from "../stats.ts";
import type { RunRecord } from "../store.ts";
import {
  type Config,
  OPERATOR_VERBS,
  type OperatorVerb,
  resolveProjectIssueKey,
  type Sessions,
} from "../types.ts";
import type { Verification } from "../verify-rules.ts";

export { OPERATOR_VERBS, type OperatorVerb };

export const NOTE_EVENTS =
  "operator_note_queued operator_note_delivered operator_note_revoked".split(" ");
export function pendingNotes(
  events: { run: string; kind: string }[],
  run: string,
): { id: number; text: string }[] {
  const queued = new Map<number, string>();
  for (const e of events) {
    if (e.run !== run) continue;
    const { id, text } = e as unknown as { id?: unknown; text?: unknown };
    if (typeof id !== "number") continue;
    if (e.kind === "operator_note_queued" && typeof text === "string") queued.set(id, text);
    else if (e.kind === "operator_note_delivered" || e.kind === "operator_note_revoked")
      queued.delete(id);
  }
  return [...queued].map(([id, text]) => ({ id, text }));
}
export const notesPrompt = (notes: { text: string }[]): string =>
  notes.map((n) => `${n.text}\n\n`).join("");
type NoteStore = { event: (run: string, kind: string, data?: Record<string, number>) => unknown };
export async function markDelivered(
  s: NoteStore,
  run: string,
  notes: { id: number }[],
): Promise<void> {
  for (const n of notes) await s.event(run, "operator_note_delivered", { id: n.id });
}

export type OperatorAction =
  | { verb: "cancel_turn"; run: string }
  | { verb: "restart_run"; run: string }
  | { verb: "note_dev"; run: string; text: string }
  | { verb: "edit_criteria"; run: string; text: string }
  | { verb: "resolve_conflict"; run: string; text: string };
export type RejectCode =
  | "unknown_verb"
  | "missing_run"
  | "unknown_run"
  | "bad_state"
  | "no_dev_session"
  | "missing_text"
  | "bad_criteria";
export type Validated =
  | { ok: true; action: OperatorAction }
  | { ok: false; code: RejectCode; reason: string };
const isVerb = (v: string): v is OperatorVerb => (OPERATOR_VERBS as readonly string[]).includes(v);
const reject = (code: RejectCode, reason: string): Validated => ({ ok: false, code, reason });

export function criteriaProblems(
  body: string,
  maxCriteria: number,
  v?: Verification | null,
): string[] {
  if (/^[ \t]*#{1,6}(\s|$)/m.test(body)) return ["The criteria must not contain a heading line."];
  const parsed = parseCriteria(`## 验收标准\n${body}\n`);
  if (!parsed.length) return ["There is no list of acceptance criteria."];
  const over =
    parsed.length > maxCriteria
      ? [`It has ${parsed.length} criteria, at most ${maxCriteria} are allowed.`]
      : [];
  return [
    ...over,
    ...B.criterionSpecs(parsed, (n) => `Criterion ${n}`, allowedCommands(v), v).reasons,
  ];
}

export type ValidateDeps = {
  run: (key: string) => RunRecord | undefined;
  maxCriteria: number;
  verification?: Verification | null;
};
export function validateOperatorAction(raw: B.RawOperatorAction, deps: ValidateDeps): Validated {
  const { verb } = raw;
  if (!verb || !isVerb(verb))
    return reject("unknown_verb", `\`${verb ?? ""}\` is not a verb the operator may use.`);
  if (!raw.run) return reject("missing_run", `${verb} names no run (run="CYC-1").`);
  const run = deps.run(raw.run);
  if (!run) return reject("unknown_run", `There is no run ${raw.run}.`);
  if (verb === "cancel_turn" || verb === "restart_run")
    return run.phase !== "blocked" && run.phase !== "done"
      ? { ok: true, action: { verb, run: run.key } }
      : reject(
          "bad_state",
          `${run.key} is ${run.phase}: ${verb === "cancel_turn" ? "no turn to cancel" : "it cannot be restarted"}.`,
        );
  if (run.phase === "done")
    return reject("bad_state", `${run.key} is done: ${verb} has nothing to act on.`);
  if (!raw.body) return reject("missing_text", `${verb} has no text.`);
  if (verb === "edit_criteria") {
    if (run.kind !== "dev")
      return reject("bad_state", `${run.key} is a ${run.kind} run: it has no criteria to edit.`);
    if (run.phase !== "blocked")
      return reject(
        "bad_state",
        `${run.key} is ${run.phase}: the criteria can only be edited while it is blocked.`,
      );
    const problems = criteriaProblems(raw.body, deps.maxCriteria, deps.verification);
    if (problems.length) return reject("bad_criteria", problems.join(" "));
  } else if (run.devSessionId === null)
    return reject("no_dev_session", `${run.key} has no Dev session to give it to.`);
  return { ok: true, action: { verb, run: run.key, text: raw.body } };
}

export const OPERATOR_ACTOR = "operator";
export type ExecDeps = { store: SqliteStore; project: ProjectApi; handler: LoopApiHandler };
export type Executed =
  | { ok: true; actionId: number; undoable: boolean; detail: string }
  | { ok: false; why: string };
const fail = (why: string): Executed => ({ ok: false, why });
const who = { actor: OPERATOR_ACTOR, actorKind: "operator" } as const;
const NOTE_PREFIX = {
  note_dev: "A note from the operator agent, to take into account in this turn:\n",
  resolve_conflict:
    "The operator agent hands the merge conflict of this branch back to you. Resolve it as the loop's conflict brief says, with this note from it:\n",
} as const;
const RESTART_NOTE =
  "The operator agent cancelled your last turn to restart it. The worktree is as that turn left it, part of the work may be undone: check `git status` and the diff, then do the turn again from there.\n";

const checkCriteriaText = (text: string, v?: Verification | null) =>
  B.criterionSpecs(parseCriteria(text), (n) => `Criterion ${n}`, allowedCommands(v), v);
type TrackerIssue = Awaited<ReturnType<ProjectApi["tracker"]["get"]>>;
type RawObj = Record<string, unknown>;
type CritEdit = {
  kind: string;
  data: RawObj;
  comment: string;
  evt: RawObj;
  undoable: boolean;
  detail: string;
};

async function saveCriteriaChange(
  d: ExecDeps,
  key: string,
  issue: TrackerIssue,
  nextBody: string,
  o: CritEdit,
): Promise<Executed> {
  const tr = d.project.tracker;
  if (!tr.setDescription) return fail("tracker_cannot_edit");
  const nextDesc = withCriteriaSection(issue.description, nextBody);
  if (!nextDesc) return fail("no_criteria_section");
  const { specs, reasons } = checkCriteriaText(nextDesc, d.project.verification);
  if (reasons.length || !specs.length) return fail("bad_criteria");
  await tr.setDescription(issue, nextDesc);
  let actionId: number;
  try {
    actionId = d.store.transaction((tx) => {
      const run = tx.load(key);
      if (run?.kind !== "dev" || run.phase !== "blocked")
        throw new Error("run is no longer blocked");
      const f = run.resumeFrom;
      const resumeFrom =
        f === null || f === "claimed" || f === "dev" || f === "verify" ? f : "verify";
      tx.save({
        ...run,
        resumeFrom,
        dev: { ...run.dev, bodyHash: sha256(nextDesc, 16), bodyChanged: true },
      });
      tx.saveCriteria(key, CriteriaBook.fromSpecs(specs));
      const id = tx.action(key, o.kind, o.data);
      commentIntent(tx, key, issue, `operator:${o.kind}:${id}`, o.comment);
      return id;
    });
  } catch (e) {
    await tr.setDescription(issue, issue.description).catch(() => {});
    throw e;
  }
  d.store.event(key, o.kind, { actionId, ...o.evt });
  return { ok: true, actionId, undoable: o.undoable, detail: o.detail };
}

export async function executeOperatorAction(
  d: ExecDeps,
  a: OperatorAction,
  reason: string,
): Promise<Executed> {
  const { store } = d;
  const run = store.findRun(d.project.projectKey, a.run);
  if (!run) return fail("unknown_run");
  const record = (extra: RawObj, noteText: string | undefined, undoable: boolean): Executed => {
    const kind = `operator_${a.verb}`;
    const actionId = store.action(run.key, kind, { ...who, reason, ...extra });
    if (noteText !== undefined)
      store.event(run.key, "operator_note_queued", { id: actionId, text: noteText });
    store.event(run.key, kind, { actionId, reason });
    return { ok: true, actionId, undoable, detail: `${a.verb} ${run.key}` };
  };
  if (a.verb === "cancel_turn" || a.verb === "restart_run") {
    const res = (await d.handler.call(LP.LOOP_RUN_CANCEL, {
      project: d.project.projectKey,
      key: run.key,
      ...who,
    })) as { cancelled: boolean };
    if (!res.cancelled) return fail("no_active_turn");
    return record(
      {},
      a.verb === "restart_run" && run.kind === "dev" && run.phase === "dev"
        ? RESTART_NOTE
        : undefined,
      false,
    );
  }
  if (run.kind !== "dev") return fail("not_a_dev_run");
  if (a.verb === "note_dev" || a.verb === "resolve_conflict") {
    if (a.verb === "resolve_conflict" && run.dev.conflict?.state !== "dev")
      return fail("no_conflict");
    return record(
      { text: a.text, undo: { note: true } },
      NOTE_PREFIX[a.verb] + a.text,
      a.verb === "note_dev",
    );
  }
  if (run.phase !== "blocked") return fail("not_blocked");
  if (run.dev.fullFlowDocs.length) return fail("full_flow_docs");
  if (!d.project.tracker.setDescription) return fail("tracker_cannot_edit");
  const issue = await d.project.tracker.get(run.issueNumber);
  const section = criteriaSection(issue.description);
  if (!section) return fail("no_criteria_section");
  const data = { ...who, reason, undo: { original: section.body, edited: a.text } };
  const comment = `运营 agent 改了验收标准。原文：\n\n${section.body.trim()}`;
  return saveCriteriaChange(d, run.key, issue, a.text, {
    kind: "operator_edit_criteria",
    data,
    comment,
    evt: { reason },
    undoable: true,
    detail: `edit_criteria ${run.key}`,
  });
}

function isUndo(data: unknown): data is { undo: { original: string; edited: string } } {
  const u = (data as { undo?: { original?: unknown; edited?: unknown } } | null)?.undo;
  return typeof u?.original === "string" && typeof u.edited === "string";
}
export async function criteriaUndoGuard(d: ExecDeps, runKey: string, edited: string) {
  const run = d.store.findRun(d.project.projectKey, runKey);
  const tr = d.project.tracker;
  if (run?.kind !== "dev") return { ok: false as const, why: "unknown_run" };
  if (!tr.setDescription) return { ok: false as const, why: "tracker_cannot_edit" };
  if (run.phase !== "blocked") return { ok: false as const, why: "not_blocked" };
  const issue = await tr.get(run.issueNumber);
  const now = criteriaSection(issue.description);
  return !now || now.body.trim() !== edited.trim()
    ? { ok: false as const, why: "changed_since" }
    : { ok: true as const, issue };
}
export async function criteriaUndoable(
  d: ExecDeps,
  row: { runKey: string; data: unknown },
): Promise<boolean> {
  return (
    isUndo(row.data) &&
    criteriaUndoGuard(d, row.runKey, row.data.undo.edited).then(
      (r) => r.ok,
      () => false,
    )
  );
}

type UndoActor = { actor: string; actorKind: "desktop" | "operator" };
export async function undoOperatorAction(
  d: ExecDeps,
  actionId: number,
  by: UndoActor = who,
): Promise<Executed> {
  const { store } = d;
  const rows = store.actions();
  const row = rows.find((a) => a.id === actionId && a.kind.startsWith("operator_"));
  if (!row) return fail("unknown_action");
  if (rows.some((a) => a.kind === "operator_undo" && (a.data as { of?: number }).of === actionId))
    return fail("already_undone");
  if (row.kind === "operator_note_dev") {
    if (
      !pendingNotes(store.eventsOfKinds(NOTE_EVENTS, row.runKey), row.runKey).some(
        (n) => n.id === actionId,
      )
    )
      return fail("already_delivered");
    const id = store.action(row.runKey, "operator_undo", { ...by, of: actionId });
    store.event(row.runKey, "operator_note_revoked", { id: actionId });
    store.event(row.runKey, "operator_undo", { actionId: id, of: actionId });
    return { ok: true, actionId: id, undoable: false, detail: `undo note_dev ${row.runKey}` };
  }
  if (row.kind !== "operator_edit_criteria" || !isUndo(row.data)) return fail("not_undoable");
  const { original, edited } = row.data.undo;
  const guard = await criteriaUndoGuard(d, row.runKey, edited);
  if (!guard.ok) return fail(guard.why);
  const actualKey = store.findRun(d.project.projectKey, row.runKey)?.key ?? row.runKey;
  const comment = `运营 agent 的验收标准修改已撤销，恢复为原文：\n\n${original.trim()}`;
  return saveCriteriaChange(d, actualKey, guard.issue, original, {
    kind: "operator_undo",
    data: { ...by, of: actionId },
    comment,
    evt: { of: actionId },
    undoable: false,
    detail: `undo edit_criteria ${actualKey}`,
  });
}

const LOOK_EVERY_MS = 15_000;
const NOTICE_CHARS = 4000;
const MINUTE_MS = 60_000;
const EMPTY_DIAGNOSIS = /<diagnosis>\s*<\/diagnosis>/;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export type OperatorDeps = {
  config: Config;
  project: ProjectApi;
  handler: LoopApiHandler;
  sessions: Sessions;
  workspace?: Pick<Workspace, "stageContext" | "cleanContext">;
  now: () => Date;
  log: (line: string) => void;
  stopped?: () => boolean;
  planning?: { step: () => Promise<StepResult | null> };
};
export type InspectScope = { sinceIso: string; strictAfter: boolean };
type Wake = { wake: OperatorWake; ref: string; runKeys: string[]; inspect?: InspectScope };

export class Operator {
  readonly #d: OperatorDeps;
  #running = false;
  #lastLook = 0;
  #handled: Set<string> | null = null;
  #lastBlocked = new Set<string>();
  #lastWakeMs: number | null = null;
  #lastInspectMs: number | null = null;
  readonly #startMs: number;
  constructor(deps: OperatorDeps) {
    this.#d = deps;
    this.#startMs = deps.now().getTime();
  }
  tick = async () => (await this.tickStep()) !== null;
  async tickStep(): Promise<StepResult | { status: "operator" } | null> {
    const store = this.#d.project.store;
    if (!(store instanceof SqliteStore) || this.#running || this.#d.stopped?.() === true)
      return null;
    this.#running = true;
    try {
      const nowMs = this.#d.now().getTime();
      if (nowMs - this.#lastLook >= LOOK_EVERY_MS) {
        this.#lastLook = nowMs;
        try {
          const found = await this.#due(store);
          if (found) {
            await this.#wake(store, found);
            return { status: "operator" };
          }
        } catch (err) {
          this.#d.log(`operator tick failed: ${errText(err)}`);
        }
      }
      return this.#d.planning
        ? await this.#d.planning.step().catch((err) => {
            this.#d.log(`operator planning failed: ${errText(err)}`);
            return null;
          })
        : null;
    } finally {
      this.#running = false;
    }
  }
  #handledSet(store: SqliteStore): Set<string> {
    if (this.#handled) return this.#handled;
    const handled = new Set<string>();
    for (const e of store.eventsOfKinds([
      "operator_blocked_cleared",
      "operator_woken",
      "operator_inspect_skipped",
    ])) {
      if (e.kind === "operator_blocked_cleared") {
        this.#lastBlocked = new Set();
        continue;
      }
      const at = Date.parse(e.ts);
      if (e.kind === "operator_inspect_skipped") {
        if (Number.isFinite(at)) this.#lastInspectMs = Math.max(this.#lastInspectMs ?? at, at);
        continue;
      }
      if (Number.isFinite(at)) {
        this.#lastWakeMs = Math.max(this.#lastWakeMs ?? at, at);
        this.#lastInspectMs = Math.max(this.#lastInspectMs ?? at, at);
      }
      const { reason, ref, keys } = e as unknown as RawObj;
      if (typeof reason === "string" && typeof ref === "string") handled.add(`${reason}:${ref}`);
      if (reason === "blocked" && typeof keys === "string")
        this.#lastBlocked = new Set(keys.split(",").filter(Boolean));
    }
    this.#handled = handled;
    return handled;
  }
  async #due(store: SqliteStore): Promise<Wake | null> {
    const handled = this.#handledSet(store);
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
      if (run && run.phase !== "blocked" && run.phase !== "done")
        return {
          wake: { reason: "stuck", key: n.runKey, detail: n.text },
          ref: n.dedupe,
          runKeys: [n.runKey],
        };
    }
    const blocked = unfinished
      .filter((r) => r.phase === "blocked")
      .map((r) => r.key)
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    if (blocked.length < this.#d.config.operator.blockedThreshold) {
      if (this.#lastBlocked.size > 0) {
        this.#lastBlocked = new Set();
        store.event("operator", "operator_blocked_cleared", {});
      }
      return this.#inspection(store);
    }
    return blocked.every((k) => this.#lastBlocked.has(k))
      ? this.#inspection(store)
      : { wake: { reason: "blocked", keys: blocked }, ref: blocked.join(","), runKeys: blocked };
  }
  #inspection(store: SqliteStore): Wake | null {
    const nowMs = this.#d.now().getTime();
    const minutes = this.#d.config.operator.inspectIntervalMinutes;
    const scheduleBaseMs = this.#lastInspectMs ?? this.#startMs;
    if (nowMs - scheduleBaseMs < minutes * MINUTE_MS) return null;
    const hadWake = this.#lastWakeMs !== null;
    const sinceMs = this.#lastWakeMs ?? this.#startMs;
    const sinceIso = new Date(sinceMs).toISOString();
    const recentEvents = eventsAfterWake(store.eventsSince(sinceIso), sinceIso, hadWake);
    if (recentEvents.length === 0) {
      this.#lastInspectMs = nowMs;
      store.event("operator", "operator_inspect_skipped", {
        reason: "no_events",
        since: sinceIso,
      });
      return null;
    }
    const runKeys = recentEventRunKeys(recentEvents);
    const stats = computeStats(
      store.eventsSince(new Date(nowMs - minutes * MINUTE_MS).toISOString()),
    );
    return {
      wake: { reason: "inspect", sinceMinutes: minutes, stats },
      ref: new Date(nowMs).toISOString(),
      runKeys,
      inspect: { sinceIso, strictAfter: hadWake },
    };
  }
  #validate(store: SqliteStore, text: string, reason: string): OperatorAction[] {
    const accepted: OperatorAction[] = [];
    const pk = this.#d.project.projectKey;
    const deps = {
      run: (key: string) => store.findRun(pk, key),
      maxCriteria: this.#d.config.maxCriteria,
      verification: this.#d.config.verification,
    };
    for (const raw of B.parseOperatorActions(text)) {
      const checked = validateOperatorAction(raw, deps);
      if (checked.ok) accepted.push(checked.action);
      else
        store.event("operator", "operator_action_rejected", {
          reason,
          verb: raw.verb ?? "",
          run: raw.run ?? "",
          why: checked.code,
          detail: checked.reason.slice(0, 500),
        });
    }
    return accepted;
  }
  async #execute(
    store: SqliteStore,
    actions: OperatorAction[],
    reason: string,
    sessionId: string,
  ): Promise<void> {
    for (const a of actions) {
      const done = await executeOperatorAction(
        { store, project: this.#d.project, handler: this.#d.handler },
        a,
        reason,
      ).catch((err) => {
        this.#d.log(`operator action failed: ${errText(err)}`);
        return { ok: false as const, why: "error" };
      });
      const text = done.ok
        ? a.verb === "restart_run" || a.verb === "cancel_turn"
          ? `运营 agent 取消了 ${a.run} 当前一轮；这个 run 会停下等人恢复。`
          : `运营 agent 执行了 ${a.verb}（${a.run}）。`
        : `运营 agent 想 ${a.verb} ${a.run}，没能执行：${done.why}。需要人来看。`;
      if (!done.ok)
        store.event("operator", "operator_action_failed", {
          reason,
          verb: a.verb,
          run: a.run,
          why: done.why,
        });
      const dedupe = `operator:action:${done.ok ? done.actionId : `failed:${this.#d.now().getTime()}:${a.verb}:${a.run}`}`;
      store.notice(a.run, "operator", text, dedupe, { kind: "operator", id: sessionId });
    }
  }
  async #wake(store: SqliteStore, found: Wake): Promise<void> {
    const { config, project, sessions, now, log } = this.#d;
    const pk = project.projectKey;
    const at = now().toISOString();
    const { reason } = found.wake;
    const opEvt = (kind: string, data: Parameters<typeof store.event>[2] = {}) =>
      store.event("operator", kind, data);
    this.#handledSet(store).add(`${reason}:${found.ref}`);
    const wakeMs = now().getTime();
    this.#lastWakeMs = wakeMs;
    this.#lastInspectMs = wakeMs;
    if (found.wake.reason === "blocked") this.#lastBlocked = new Set(found.wake.keys);
    const keys = found.wake.reason === "blocked" ? { keys: found.wake.keys.join(",") } : {};
    opEvt("operator_woken", { reason, ref: found.ref, ...keys, count: found.runKeys.length });
    log(`operator woken: ${reason} ${found.ref}`);
    const stageContext = this.#d.workspace?.stageContext ?? (async (s: string) => `/staged/${s}`);
    const scope = `operator-${pk.replace(/[^A-Za-z0-9._-]/g, "_")}`.slice(0, 64);
    let staged = false;
    try {
      const eventKeys = [
        ...new Set(
          found.runKeys.flatMap((k) => {
            const p = resolveProjectIssueKey(pk, k);
            return p ? [k, p.fullKey, p.shortKey] : [k];
          }),
        ),
      ];
      const events = store.eventsForRuns(eventKeys);
      const built = await buildBoundedExportFiles({
        handler: this.#d.handler,
        project,
        runKeys: found.runKeys,
        events,
        maxBytes: WORKTREE_CONTEXT_MAX_BYTES,
        maxFiles: WORKTREE_CONTEXT_MAX_FILES,
        ...(found.inspect ? { inspect: found.inspect } : {}),
      });
      if (built.trimmed) {
        log(
          `operator export trimmed to fit daemon context limit (${built.beforeBytes} -> ${built.afterBytes} bytes, omitted runs=${built.omittedRuns}, events=${built.omittedEvents}, eventFiles=${built.omittedEventFiles}, notices=${built.omittedNotices})`,
        );
        const { files: _, trimmed: __, ...counts } = built;
        opEvt("operator_export_trimmed", counts);
      }
      const exportDir = await stageContext(scope, built.files);
      staged = true;
      const readRoots = [exportDir, ...(config.research?.readRoots ?? [])];
      const created = await sessions.create({
        role: "operator",
        ...sessionAgent(config, "operator"),
        title: `[${pk}] Operator: ${reason}`,
        cwd: config.repoRoot,
        run: pk,
      });
      const prompt = operatorBrief(config.roles.operator.instructions, found.wake, {
        exportDir,
        readRoots,
      });
      const res = await sessions.turn(created.sessionId, prompt, {
        run: pk,
        role: "operator",
        worktree: created.cwd,
        timeoutMs: config.turnTimeoutMs,
        readRoots,
      });
      if (res.stopReason !== "end_turn")
        return opEvt("operator_failed", { reason, stop: res.stopReason, timedOut: res.timedOut });
      const reply = B.parseOperatorReply(res.text);
      const unreadable = B.parseOperatorUnreadable(res.text);
      if (reply.diagnosis === null && unreadable !== null)
        return opEvt("operator_failed", {
          reason,
          stop: "unreadable",
          detail: unreadable.slice(0, 500),
        });
      if (reply.diagnosis !== null) {
        if (reason === "inspect") opEvt("operator_inspected", { found: true });
        store.notice(
          pk,
          "operator",
          reply.diagnosis.slice(0, NOTICE_CHARS),
          `operator:${reason}:${found.ref}:${at}`,
          { kind: "operator", id: created.sessionId },
        );
      }
      let accepted: OperatorAction[] = [];
      try {
        accepted = this.#validate(store, res.text, reason);
      } catch (err) {
        log(`operator validate failed: ${errText(err)}`);
      }
      await this.#execute(store, accepted, reason, created.sessionId);
      if (reply.diagnosis !== null) return;
      if (reason === "inspect" && EMPTY_DIAGNOSIS.test(res.text))
        opEvt("operator_inspected", { found: false });
      else opEvt("operator_failed", { reason, stop: "no_diagnosis" });
    } catch (err) {
      log(`operator failed: ${errText(err)}`);
      opEvt("operator_failed", { reason, stop: "error" });
    } finally {
      if (staged) await this.#d.workspace?.cleanContext?.(scope).catch(() => {});
    }
  }
}

const isSafeKey = (k: string) => /^[A-Za-z0-9._-]+$/.test(k) && k !== "." && !k.includes("..");
const isOperatorEvent = (e: { run: string; kind: string }) =>
  e.run === "operator" || e.kind.startsWith("operator_");

function eventsAfterWake<E extends { ts: string; run: string; kind: string }>(
  events: E[],
  sinceIso: string,
  hadWake: boolean,
): E[] {
  if (!hadWake) return events.filter((e) => !isOperatorEvent(e));
  let lastWoken = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.run === "operator" && e.kind === "operator_woken") {
      lastWoken = i;
      break;
    }
  }
  const after =
    lastWoken >= 0 ? events.slice(lastWoken + 1) : events.filter((e) => e.ts > sinceIso);
  return after.filter((e) => !isOperatorEvent(e));
}

function recentEventRunKeys(events: { run: string }[]): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const run = events[i]?.run;
    if (!run || !isSafeKey(run) || seen.has(run)) continue;
    seen.add(run);
    keys.push(run);
  }
  return keys;
}

const SUMMARY_MAX_CHARS = 160;
function summarizeDiagnosis(text: string): string {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^#{1,6}\s+/, ""))
      .find((l) => l.length > 0) ?? "";
  if (!firstLine) return "";
  const match = firstLine.match(/^.+?(?:[。！？]|[.!?](?=\s|$))/);
  const head = (match ? match[0] : firstLine).trim();
  return head.length > SUMMARY_MAX_CHARS ? `${head.slice(0, SUMMARY_MAX_CHARS - 1)}…` : head;
}

type NoticeItem = {
  id?: string;
  kind?: string;
  key?: string | null;
  text?: string;
  at?: string;
  [k: string]: unknown;
};
type RunSummaryItem = { key?: string; phase?: string };
type AlreadyReportedItem = { id: string; at: string; summary: string; keys: string[] };

const keyMentionRegex = (key: string) => {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_-])${escaped}(?=$|[^A-Za-z0-9_-])`);
};

function filterInspectNotices(
  noticesPayload: unknown,
  runsPayload: unknown,
  projectKey: string,
  scope: InspectScope,
): unknown {
  const raw = noticesPayload as { notices?: unknown } | null;
  if (!raw || !Array.isArray(raw.notices)) return noticesPayload;
  const runsList = Array.isArray((runsPayload as { runs?: unknown } | null)?.runs)
    ? (runsPayload as { runs: RunSummaryItem[] }).runs
    : [];
  const runMatchers = runsList
    .filter(
      (r): r is { key: string; phase: string } =>
        typeof r.key === "string" && typeof r.phase === "string",
    )
    .map((r) => {
      const resolved = resolveProjectIssueKey(projectKey, r.key);
      const forms = resolved ? [...new Set([r.key, resolved.fullKey, resolved.shortKey])] : [r.key];
      return {
        stateKey: `${r.key}:${r.phase}`,
        runKey: r.key,
        regexes: forms.map(keyMentionRegex),
      };
    });
  const isNew = (at: unknown) =>
    typeof at === "string" && (scope.strictAfter ? at > scope.sinceIso : at >= scope.sinceIso);

  const alreadyReported: AlreadyReportedItem[] = [];
  const reportedAtByState = new Map<string, string>();
  const items = raw.notices as NoticeItem[];
  for (const n of items) {
    if (n.kind !== "operator") continue;
    const text = typeof n.text === "string" ? n.text : "";
    const at = typeof n.at === "string" ? n.at : "";
    const keys = new Set<string>();
    for (const m of runMatchers) {
      if (n.key === m.runKey || m.regexes.some((re) => re.test(text))) keys.add(m.stateKey);
    }
    const keyList = [...keys];
    for (const sk of keyList) {
      const prev = reportedAtByState.get(sk);
      if (!prev || at > prev) reportedAtByState.set(sk, at);
    }
    alreadyReported.push({
      id: typeof n.id === "string" ? n.id : "",
      at,
      summary: summarizeDiagnosis(text),
      keys: keyList,
    });
  }

  const seenBlocked = new Set<string>();
  const filtered: NoticeItem[] = [];
  for (const n of items) {
    if (n.kind === "operator") continue;
    if (n.kind === "blocked") {
      const dedupeKey = typeof n.key === "string" ? n.key : (n.id ?? "");
      if (seenBlocked.has(dedupeKey)) continue;
      seenBlocked.add(dedupeKey);
      const reportedAt =
        typeof n.key === "string" ? reportedAtByState.get(`${n.key}:blocked`) : undefined;
      const unchanged = reportedAt !== undefined && typeof n.at === "string" && reportedAt >= n.at;
      filtered.push(unchanged ? { ...n, alreadyReported: true } : n);
      continue;
    }
    if (isNew(n.at)) filtered.push(n);
  }

  return {
    ...(raw as RawObj),
    since: scope.sinceIso,
    notices: filtered,
    alreadyReported,
  };
}

const prettyJson = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
const compactJson = (v: unknown) => `${JSON.stringify(v)}\n`;
const totalByteSize = (files: Record<string, string>) =>
  Object.values(files).reduce((t, c) => t + Buffer.byteLength(c, "utf8"), 0);
type ExportInput = {
  handler: LoopApiHandler;
  project: ProjectApi;
  runKeys: string[];
  events: { run: string }[];
  maxBytes: number;
  maxFiles: number;
  inspect?: InspectScope;
};
type ExportParts = {
  board: unknown;
  runs: unknown;
  notices: unknown;
  eventsByKey: [string, { run: string }[]][];
};
const renderFiles = (p: ExportParts, ser: (v: unknown) => string): Record<string, string> =>
  Object.fromEntries([
    ["board.json", ser(p.board)],
    ["runs.json", ser(p.runs)],
    ["notices.json", ser(p.notices)],
    ...p.eventsByKey.map(([k, l]) => [`events/${k}.json`, ser(l)]),
  ]);

export type BoundedExportResult = {
  files: Record<string, string>;
  trimmed: boolean;
  beforeBytes: number;
  afterBytes: number;
  omittedEventFiles: number;
  omittedEvents: number;
  omittedRuns: number;
  omittedNotices: number;
};
function halveCounts(start: number): number[] {
  const steps: number[] = [];
  for (let n = Math.floor(start / 2); n > 0; n = Math.floor(n / 2)) steps.push(n);
  return steps;
}

export async function buildBoundedExportFiles(o: ExportInput): Promise<BoundedExportResult> {
  const part = (m: string) =>
    o.handler.call(m, { project: o.project.projectKey }).catch((e) => ({
      error: e instanceof Error ? ((e as { reason?: string }).reason ?? e.message) : "failed",
    }));
  const [board, runs] = await Promise.all([part(LP.LOOP_BOARD_GET), part(LP.LOOP_API_RUNS_LIST)]);
  const rawNotices = {
    notices: await o.handler.notices(o.project, { includeDismissed: true }),
  };
  const notices = o.inspect
    ? filterInspectNotices(rawNotices, runs, o.project.projectKey, o.inspect)
    : rawNotices;
  const allEventsByKey: [string, { run: string }[]][] = [...new Set(o.runKeys)]
    .filter(isSafeKey)
    .map((k) => [k, o.events.filter((e) => e.run === k)]);
  const raw: ExportParts = { board, runs, notices, eventsByKey: allEventsByKey };
  const full = renderFiles(raw, prettyJson);
  const beforeBytes = totalByteSize(full);
  const zeros = { omittedEventFiles: 0, omittedEvents: 0, omittedRuns: 0, omittedNotices: 0 };
  if (Object.keys(full).length <= o.maxFiles && beforeBytes <= o.maxBytes)
    return { files: full, trimmed: false, beforeBytes, afterBytes: beforeBytes, ...zeros };
  const maxEventFiles = Math.max(0, o.maxFiles - 3);
  const omittedEventFiles = Math.max(0, allEventsByKey.length - maxEventFiles);
  let state: ExportParts = { ...raw, eventsByKey: allEventsByKey.slice(0, maxEventFiles) };
  let files = renderFiles(state, compactJson);
  let afterBytes = totalByteSize(files);
  const tryFit = <V>(
    steps: V[],
    build: (step: V) => { next: ExportParts; omitted: number },
  ): number => {
    let omitted = 0;
    steps.forEach((step, idx) => {
      if (afterBytes <= o.maxBytes) return;
      const built = build(step);
      const cand = renderFiles(built.next, compactJson);
      const bytes = totalByteSize(cand);
      if (bytes <= o.maxBytes || idx === steps.length - 1)
        [state, files, afterBytes, omitted] = [built.next, cand, bytes, built.omitted];
    });
    return omitted;
  };
  const sliceProp = <T>(
    prop: "runs" | "notices",
    capLabel: string,
    items: T[],
    steps: number[],
    total = items.length,
  ) =>
    tryFit(steps, (keep) => {
      const kept = items.slice(0, keep);
      const next = {
        ...(state[prop] as RawObj),
        [prop]: kept,
        trimmed: true,
        [`total${capLabel}`]: total,
        [`kept${capLabel}`]: kept.length,
      };
      return { next: { ...state, [prop]: next }, omitted: total - kept.length };
    });
  const omittedEvents =
    afterBytes > o.maxBytes && state.eventsByKey.length > 0
      ? tryFit(halveCounts(Math.max(...state.eventsByKey.map(([, l]) => l.length))), (cap) => {
          let dropped = 0;
          const eventsByKey: [string, { run: string }[]][] = state.eventsByKey.map(([k, l]) => {
            if (l.length <= cap) return [k, l];
            dropped += l.length - cap;
            return [k, l.slice(l.length - cap)];
          });
          return { next: { ...state, eventsByKey }, omitted: dropped };
        })
      : 0;
  const runsList = (
    state.runs as { runs?: { key?: string; state?: string; updatedAt?: string }[] } | null
  )?.runs;
  let omittedRuns = 0;
  if (afterBytes > o.maxBytes && Array.isArray(runsList)) {
    const targets = new Set(o.runKeys);
    const byRecent = (a: { updatedAt?: string }, b: { updatedAt?: string }) =>
      (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
    const prio = runsList
      .filter((r) => r.state !== "done" || (r.key !== undefined && targets.has(r.key)))
      .sort(byRecent);
    const hist = runsList
      .filter((r) => r.state === "done" && (r.key === undefined || !targets.has(r.key)))
      .sort(byRecent);
    const steps = [
      ...halveCounts(hist.length).map((k) => prio.length + k),
      ...halveCounts(prio.length),
    ];
    omittedRuns = sliceProp("runs", "Runs", [...prio, ...hist], steps, runsList.length);
  }
  const noticeList = (state.notices as { notices?: unknown[] } | null)?.notices;
  let omittedNotices =
    afterBytes > o.maxBytes && Array.isArray(noticeList)
      ? sliceProp("notices", "Notices", noticeList, halveCounts(noticeList.length))
      : 0;
  const reportedList = (state.notices as { alreadyReported?: unknown[] } | null)?.alreadyReported;
  if (afterBytes > o.maxBytes && Array.isArray(reportedList) && reportedList.length > 0) {
    omittedNotices += tryFit([...halveCounts(reportedList.length), 0], (keep) => {
      const kept = reportedList.slice(0, keep);
      return {
        next: {
          ...state,
          notices: {
            ...(state.notices as RawObj),
            alreadyReported: kept,
            trimmed: true,
            totalAlreadyReported: reportedList.length,
            keptAlreadyReported: kept.length,
          },
        },
        omitted: reportedList.length - kept.length,
      };
    });
  }
  const cols = (state.board as { columns?: { stateType?: string; cards?: unknown[] }[] } | null)
    ?.columns;
  if (afterBytes > o.maxBytes && Array.isArray(cols)) {
    const maxCards = Math.max(0, ...cols.map((c) => (Array.isArray(c.cards) ? c.cards.length : 0)));
    tryFit([maxCards, ...halveCounts(maxCards)], (cap) => ({
      next: {
        ...state,
        board: {
          ...(state.board as RawObj),
          trimmed: true,
          columns: cols.map((c) => ({
            ...c,
            cards:
              c.stateType === "completed" || c.stateType === "canceled"
                ? []
                : (Array.isArray(c.cards) ? c.cards : []).slice(0, cap),
          })),
        },
      },
      omitted: 0,
    }));
  }
  const fileCount = Object.keys(files).length;
  if (afterBytes > o.maxBytes || fileCount > o.maxFiles)
    throw new Error(
      `operator export overflow: ${afterBytes} bytes (${fileCount} files) exceeds daemon context limit (${o.maxBytes} bytes, ${o.maxFiles} files)`,
    );
  return {
    files,
    trimmed: true,
    beforeBytes,
    afterBytes,
    omittedEventFiles,
    omittedEvents,
    omittedRuns,
    omittedNotices,
  };
}
