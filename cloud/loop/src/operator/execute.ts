// Executes an operator action that passed `validateOperatorAction` (CYC-487). Every action writes an `actions` row
// (`actorKind: "operator"`) and an event. cancel/restart go through `loop/run/cancel`, whose cancelled turn is sent
// again by the engine's interrupt retry; a note for Dev is queued and goes with its next turn; `edit_criteria` writes
// the original text into a comment (an intent, so the reconciler posts it once) and keeps it in the row's `undo`.
// `undoOperatorAction` is behind `loop/operator/actions/undo` (CYC-567).

import { LOOP_RUN_CANCEL } from "@cycle/protocol/loop";
import type { LoopApiHandler, ProjectApi } from "../api.ts";
import { CriteriaBook, criteriaSection, parseCriteria, withCriteriaSection } from "../criteria.ts";
import type { SqliteStore } from "../db/store.ts";
import { writeIntent } from "../engine/reconcile.ts";
import { criterionSpecs } from "../parse/blocks.ts";
import { allowedCommands } from "../preflight.ts";
import type { OperatorAction } from "./actions.ts";
import { NOTE_EVENTS, pendingNotes } from "./notes.ts";

export const OPERATOR_ACTOR = "operator";

export type ExecDeps = {
  store: SqliteStore;
  project: ProjectApi;
  handler: LoopApiHandler;
};

export type Executed =
  | { ok: true; actionId: number; undoable: boolean; detail: string }
  | { ok: false; why: string };

const fail = (why: string): Executed => ({ ok: false, why });

/** What an action row says about who did it: the stats count it as the operator's, not a person's. */
const who = { actor: OPERATOR_ACTOR, actorKind: "operator" } as const;

const NOTE_PREFIX: Record<"note_dev" | "resolve_conflict", string> = {
  note_dev: "A note from the operator agent, to take into account in this turn:\n",
  resolve_conflict:
    "The operator agent hands the merge conflict of this branch back to you. Resolve it as the loop's conflict brief says, with this note from it:\n",
};

const RESTART_NOTE =
  "The operator agent cancelled your last turn to restart it. The worktree is as that turn left it, part of the work may be undone: check `git status` and the diff, then do the turn again from there.\n";

export const executeOperatorAction = async (
  d: ExecDeps,
  action: OperatorAction,
  reason: string,
): Promise<Executed> => {
  const { store } = d;
  const run = await store.load(action.run);
  if (run === undefined) return fail("unknown_run");
  switch (action.verb) {
    case "cancel_turn":
    case "restart_run": {
      const result = (await d.handler.call(LOOP_RUN_CANCEL, {
        project: d.project.projectKey,
        key: run.key,
        ...who,
      })) as { cancelled: boolean };
      // `loop/run/cancel` wrote its own `run_cancel` row; this one says why and for which verb.
      if (!result.cancelled) return fail("no_active_turn");
      const actionId = store.action(run.key, `operator_${action.verb}`, { ...who, reason });
      // A restart is a cancel plus a note: the cancelled turn leaves the run blocked, and when a person resumes it, Dev's
      // next turn begins by saying the last one was cut off. Only a Dev turn gets it (the phase says whose turn ran).
      if (action.verb === "restart_run" && run.kind === "dev" && run.phase === "dev")
        await store.event(run.key, "operator_note_queued", { id: actionId, text: RESTART_NOTE });
      await store.event(run.key, `operator_${action.verb}`, { actionId, reason });
      return { ok: true, actionId, undoable: false, detail: `${action.verb} ${run.key}` };
    }
    case "note_dev":
    case "resolve_conflict": {
      if (run.kind !== "dev") return fail("not_a_dev_run");
      if (action.verb === "resolve_conflict" && run.dev.conflict?.state !== "dev")
        return fail("no_conflict");
      const text = NOTE_PREFIX[action.verb] + action.text;
      const actionId = store.action(run.key, `operator_${action.verb}`, {
        ...who,
        reason,
        text: action.text,
        undo: { note: true },
      });
      await store.event(run.key, "operator_note_queued", { id: actionId, text });
      await store.event(run.key, `operator_${action.verb}`, { actionId, reason });
      return {
        ok: true,
        actionId,
        undoable: action.verb === "note_dev",
        detail: `${action.verb} ${run.key}`,
      };
    }
    case "edit_criteria": {
      if (run.kind !== "dev") return fail("not_a_dev_run");
      // A worker steps any other run and would save over the edit.
      if (run.phase !== "blocked") return fail("not_blocked");
      // Verification there is judged by the documents, not the criteria book: editing the book would change nothing.
      if (run.dev.fullFlowDocs.length > 0) return fail("full_flow_docs");
      const tracker = d.project.tracker;
      if (tracker.setDescription === undefined) return fail("tracker_cannot_edit");
      const issue = await tracker.get(run.issueNumber);
      const section = criteriaSection(issue.description);
      const next = withCriteriaSection(issue.description, action.text);
      if (section === undefined || next === undefined) return fail("no_criteria_section");
      const { specs, reasons } = criterionSpecs(
        parseCriteria(next),
        (n) => `Criterion ${n}`,
        allowedCommands(d.project.verification),
        d.project.verification,
      );
      if (reasons.length > 0 || specs.length === 0) return fail("bad_criteria");
      const actionId = await writeCriteria(tracker, issue, next, () =>
        applyCriteria(store, run.key, issue, specs, {
          comment: `运营 agent 改了验收标准。原文：\n\n${section.body.trim()}`,
          kind: "operator_edit_criteria",
          data: { ...who, reason, undo: { original: section.body, edited: action.text } },
          hashOf: next,
        }),
      );
      await store.event(run.key, "operator_edit_criteria", { actionId, reason });
      return { ok: true, actionId, undoable: true, detail: `edit_criteria ${run.key}` };
    }
  }
};

/**
 * Writes the work item's new description, then the local state. When the local transaction fails, the description is put
 * back: an issue changed with no action row and no undo data is what must not be left behind.
 */
const writeCriteria = async (
  tracker: ProjectApi["tracker"],
  issue: Awaited<ReturnType<ProjectApi["tracker"]["get"]>>,
  description: string,
  local: () => number,
): Promise<number> => {
  await tracker.setDescription?.(issue, description);
  try {
    return local();
  } catch (error) {
    await tracker.setDescription?.(issue, issue.description).catch(() => {});
    throw error;
  }
};

const hashOf = (description: string): string =>
  new Bun.CryptoHasher("sha256").update(description).digest("hex").slice(0, 16);

/** Writes the new criteria, the run's body note, the comment intent and the action row in one transaction. */
const applyCriteria = (
  store: SqliteStore,
  key: string,
  issue: { id: number; number: number },
  specs: ReturnType<typeof criterionSpecs>["specs"],
  o: { comment: string; kind: string; data: Record<string, unknown>; hashOf: string },
): number =>
  store.transaction((tx) => {
    const run = tx.load(key);
    // Checked again here: a person may have resumed the run while the description was being written, and a worker
    // stepping it would save over this. Throwing makes `writeCriteria` put the description back.
    if (run === undefined || run.kind !== "dev" || run.phase !== "blocked")
      throw new Error("run is no longer blocked");
    // New criteria start from pending: a run that was to resume past the checks resumes at them, and Dev is told once.
    const from = run.resumeFrom;
    tx.save({
      ...run,
      resumeFrom:
        from === null || from === "claimed" || from === "dev" || from === "verify"
          ? from
          : "verify",
      dev: { ...run.dev, bodyHash: hashOf(o.hashOf), bodyChanged: true },
    });
    tx.saveCriteria(key, CriteriaBook.fromSpecs(specs));
    const id = tx.action(key, o.kind, o.data);
    writeIntent(tx, {
      run: key,
      issue,
      kind: "comment",
      dedupe: `operator:${o.kind}:${id}`,
      payload: { body: o.comment },
    });
    return id;
  });

const isUndo = (data: unknown): data is { undo: { original: string; edited: string } } => {
  const u = (data as { undo?: { original?: unknown; edited?: unknown } } | null)?.undo;
  return typeof u?.original === "string" && typeof u.edited === "string";
};

/** The checks an `edit_criteria` undo needs; the action list uses the same ones so `reversible` never promises more. */
export const criteriaUndoGuard = async (
  d: ExecDeps,
  runKey: string,
  edited: string,
): Promise<
  | { ok: true; issue: Awaited<ReturnType<ExecDeps["project"]["tracker"]["get"]>> }
  | { ok: false; why: string }
> => {
  const run = await d.store.load(runKey);
  const tracker = d.project.tracker;
  if (run === undefined || run.kind !== "dev") return { ok: false, why: "unknown_run" };
  if (tracker.setDescription === undefined) return { ok: false, why: "tracker_cannot_edit" };
  if (run.phase !== "blocked") return { ok: false, why: "not_blocked" };
  const issue = await tracker.get(run.issueNumber);
  // A person edited the criteria after the operator did: their text is not overwritten.
  const now = criteriaSection(issue.description);
  if (now === undefined || now.body.trim() !== edited.trim())
    return { ok: false, why: "changed_since" };
  return { ok: true, issue };
};

/** Whether the action row is an `edit_criteria` that can be taken back now (a tracker failure counts as no). */
export const criteriaUndoable = async (
  d: ExecDeps,
  row: { runKey: string; data: unknown },
): Promise<boolean> => {
  if (!isUndo(row.data)) return false;
  try {
    return (await criteriaUndoGuard(d, row.runKey, row.data.undo.edited)).ok;
  } catch {
    return false;
  }
};

/** Takes an action back: `edit_criteria` restores the original text, `note_dev` withdraws a note no turn took yet. */
export const undoOperatorAction = async (
  d: ExecDeps,
  actionId: number,
  by: { actor: string; actorKind: "desktop" | "operator" } = who,
): Promise<Executed> => {
  const { store } = d;
  const rows = store.actions();
  const row = rows.find((a) => a.id === actionId && a.kind.startsWith("operator_"));
  if (row === undefined) return fail("unknown_action");
  if (rows.some((a) => a.kind === "operator_undo" && (a.data as { of?: number }).of === actionId))
    return fail("already_undone");
  const data = row.data as Record<string, unknown>;
  if (row.kind === "operator_note_dev") {
    const pending = pendingNotes(await store.eventsOfKinds(NOTE_EVENTS, row.runKey), row.runKey);
    if (!pending.some((n) => n.id === actionId)) return fail("already_delivered");
    const id = store.action(row.runKey, "operator_undo", { ...by, of: actionId });
    await store.event(row.runKey, "operator_note_revoked", { id: actionId });
    await store.event(row.runKey, "operator_undo", { actionId: id, of: actionId });
    return { ok: true, actionId: id, undoable: false, detail: `undo note_dev ${row.runKey}` };
  }
  if (row.kind !== "operator_edit_criteria" || !isUndo(data)) return fail("not_undoable");
  const guard = await criteriaUndoGuard(d, row.runKey, data.undo.edited);
  if (!guard.ok) return fail(guard.why);
  const { issue } = guard;
  const restored = withCriteriaSection(issue.description, data.undo.original);
  if (restored === undefined) return fail("no_criteria_section");
  const { specs, reasons } = criterionSpecs(
    parseCriteria(restored),
    (n) => `Criterion ${n}`,
    allowedCommands(d.project.verification),
    d.project.verification,
  );
  // The original once passed the preflight; if it no longer does (the rules moved), it is not forced back.
  if (reasons.length > 0 || specs.length === 0) return fail("bad_criteria");
  const id = await writeCriteria(d.project.tracker, issue, restored, () =>
    applyCriteria(store, row.runKey, issue, specs, {
      comment: `运营 agent 的验收标准修改已撤销，恢复为原文：\n\n${data.undo.original.trim()}`,
      kind: "operator_undo",
      data: { ...by, of: actionId },
      hashOf: restored,
    }),
  );
  await store.event(row.runKey, "operator_undo", { actionId: id, of: actionId });
  return { ok: true, actionId: id, undoable: false, detail: `undo edit_criteria ${row.runKey}` };
};
