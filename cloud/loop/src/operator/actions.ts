// What the operator agent may propose besides a diagnosis (CYC-487). Five verbs and no others: there is no verb for
// push, merge, auto-merge, config, moving a column, the `auto` label or deleting a work item, so those cannot be asked
// for. This file only reads and validates; executing a validated action is not done here.

import { parseCriteria } from "../criteria.ts";
import { criterionSpecs, type RawOperatorAction } from "../parse/blocks.ts";
import { allowedCommands } from "../preflight.ts";
import type { RunRecord } from "../store.ts";
import type { Verification } from "../verify-rules.ts";

export const OPERATOR_VERBS = [
  "cancel_turn",
  "restart_run",
  "note_dev",
  "edit_criteria",
  "resolve_conflict",
] as const;
export type OperatorVerb = (typeof OPERATOR_VERBS)[number];

/** `run` is the target run key; `text` is the note, the new criteria list, or the conflict hand-over note. */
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

/** Phases in which a turn can be running or about to: the ones a cancel, a restart or a note can reach. */
const LIVE_PHASES: ReadonlySet<RunRecord["phase"]> = new Set([
  "claimed",
  "graph_plan",
  "dev",
  "verify",
  "qa",
  "delivering",
  "ci",
  "review",
  "research",
  "research_qa",
  "publishing",
]);

const isVerb = (verb: string): verb is OperatorVerb =>
  (OPERATOR_VERBS as readonly string[]).includes(verb);

const reject = (code: RejectCode, reason: string): Validated => ({ ok: false, code, reason });

/**
 * The criteria an `edit_criteria` body would leave: a list that is read the way the work item's description is, with
 * every criterion naming a command the loop may run, and no more than `maxCriteria` of them. The same rules as
 * preflight, from the same code.
 */
export const criteriaProblems = (
  body: string,
  maxCriteria: number,
  verification?: Verification | null | undefined,
): string[] => {
  // A heading would end the section: what follows it would be written into the description as a section of its own.
  if (/^[ \t]*#{1,6}(\s|$)/m.test(body)) return ["The criteria must not contain a heading line."];
  const parsed = parseCriteria(`## 验收标准\n${body}\n`);
  if (parsed.length === 0) return ["There is no list of acceptance criteria."];
  const problems: string[] = [];
  if (parsed.length > maxCriteria)
    problems.push(`It has ${parsed.length} criteria, at most ${maxCriteria} are allowed.`);
  problems.push(
    ...criterionSpecs(parsed, (n) => `Criterion ${n}`, allowedCommands(verification), verification)
      .reasons,
  );
  return problems;
};

export type ValidateDeps = {
  run: (key: string) => RunRecord | undefined;
  maxCriteria: number;
  /** The Project's verification (D5); absent: the bun rules. */
  verification?: Verification | null | undefined;
};

export const validateOperatorAction = (raw: RawOperatorAction, deps: ValidateDeps): Validated => {
  const verb = raw.verb;
  if (verb === undefined || !isVerb(verb))
    return reject("unknown_verb", `\`${verb ?? ""}\` is not a verb the operator may use.`);
  if (raw.run === undefined || raw.run === "")
    return reject("missing_run", `${verb} names no run (run="CYC-1").`);
  const run = deps.run(raw.run);
  if (run === undefined) return reject("unknown_run", `There is no run ${raw.run}.`);
  switch (verb) {
    case "cancel_turn":
      if (!LIVE_PHASES.has(run.phase))
        return reject("bad_state", `${run.key} is ${run.phase}: no turn to cancel.`);
      return { ok: true, action: { verb, run: run.key } };
    case "restart_run":
      // A Blocked run is a person's; a finished one is over.
      if (!LIVE_PHASES.has(run.phase))
        return reject("bad_state", `${run.key} is ${run.phase}: it cannot be restarted.`);
      return { ok: true, action: { verb, run: run.key } };
    case "note_dev":
    case "resolve_conflict":
    case "edit_criteria": {
      if (run.phase === "done")
        return reject("bad_state", `${run.key} is done: ${verb} has nothing to act on.`);
      if (raw.body === "") return reject("missing_text", `${verb} has no text.`);
      if (verb === "edit_criteria") {
        if (run.kind !== "dev")
          return reject(
            "bad_state",
            `${run.key} is a ${run.kind} run: it has no criteria to edit.`,
          );
        // A worker may be stepping a run that is not blocked and would save over the edit.
        if (run.phase !== "blocked")
          return reject(
            "bad_state",
            `${run.key} is ${run.phase}: the criteria can only be edited while it is blocked.`,
          );
        const problems = criteriaProblems(raw.body, deps.maxCriteria, deps.verification);
        if (problems.length > 0) return reject("bad_criteria", problems.join(" "));
      } else if (run.devSessionId === null)
        return reject("no_dev_session", `${run.key} has no Dev session to give it to.`);
      return { ok: true, action: { verb, run: run.key, text: raw.body } };
    }
  }
};
