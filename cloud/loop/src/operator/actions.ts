// What the operator agent may propose besides a diagnosis (CYC-487). Five verbs and no others: there is no verb for
// push, merge, auto-merge, config, moving a column, the `auto` label or deleting a work item, so those cannot be asked
// for. D17 adds two conclusions, valid only when woken for an execution graph a person returned three times and only
// for that run: `propose_graph` (a new graph, which the person still approves) and `ticket_unclear`. Apart from
// `ticket_unclear` putting that one run in Blocked (through the run's own Blocked path), nothing moves a column.
// This file only reads and validates; executing a validated action is not done here.

import { parseCriteria } from "../criteria.ts";
import { type TaskNodeSpec, validateGraphSpecs } from "../graph.ts";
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

/**
 * D17.2: the two conclusions of a `graph_returned` wake, and only of it: one of them, not both, for the run it is
 * about. Apart from the five above, which keep their own counts.
 */
export const GRAPH_VERBS = ["propose_graph", "ticket_unclear"] as const;
export type OperatorVerb = (typeof OPERATOR_VERBS)[number];

/** `run` is the target run key; `text` is the note, the new criteria list, or the conflict hand-over note. */
export type OperatorAction =
  | { verb: "cancel_turn"; run: string }
  | { verb: "restart_run"; run: string }
  | { verb: "note_dev"; run: string; text: string }
  | { verb: "edit_criteria"; run: string; text: string }
  | { verb: "resolve_conflict"; run: string; text: string };

/** D17.2: the operator's conclusion on a graph a person returned three times. */
export type GraphAction =
  | { verb: "propose_graph"; run: string; specs: TaskNodeSpec[]; differences: string }
  | { verb: "ticket_unclear"; run: string; text: string };

export type RejectCode =
  | "unknown_verb"
  | "missing_run"
  | "unknown_run"
  | "bad_state"
  | "no_dev_session"
  | "missing_text"
  | "bad_criteria"
  | "bad_graph";

export type Validated =
  | { ok: true; action: OperatorAction | GraphAction }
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

const isVerb = (verb: string): verb is OperatorVerb | (typeof GRAPH_VERBS)[number] =>
  (OPERATOR_VERBS as readonly string[]).includes(verb) ||
  (GRAPH_VERBS as readonly string[]).includes(verb);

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
  /** D17: the run a `graph_returned` wake is about; absent for any other wake. */
  graphRun?: string | undefined;
};

/** The most text a `ticket_unclear` may hold. */
const UNCLEAR_CHARS = 4000;

/** D17.2: what a `graph_returned` wake may conclude for the run it is about, and nothing for any other. */
const validateGraphVerb = (
  verb: "propose_graph" | "ticket_unclear",
  raw: RawOperatorAction,
  run: RunRecord,
  deps: ValidateDeps,
): Validated => {
  if (deps.graphRun === undefined)
    return reject("bad_state", `${verb} is only for a graph returned three times.`);
  if (run.key !== deps.graphRun)
    return reject(
      "unknown_run",
      `${run.key} is not the run this wake is about (${deps.graphRun}).`,
    );
  const state = run.kind === "dev" ? (run.dev.graphApproval ?? null) : null;
  if (run.phase !== "graph_approval" || state?.state !== "awaiting_operator")
    return reject("bad_state", `${run.key} is not waiting for the operator's graph.`);
  if (verb === "ticket_unclear") {
    if (raw.body.trim() === "") return reject("missing_text", "ticket_unclear has no text.");
    if (raw.body.length > UNCLEAR_CHARS)
      return reject("missing_text", `ticket_unclear is over ${UNCLEAR_CHARS} characters.`);
    return { ok: true, action: { verb, run: run.key, text: raw.body.trim() } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.body);
  } catch {
    return reject("bad_graph", "propose_graph's body is not JSON.");
  }
  const { nodes, differences } = (parsed ?? {}) as { nodes?: unknown; differences?: unknown };
  if (typeof differences !== "string" || differences.trim() === "")
    return reject("bad_graph", "propose_graph must say how it differs (differences).");
  const checked = validateGraphSpecs(nodes, {
    maxNodes: MAX_OPERATOR_NODES,
    verification: deps.verification,
  });
  if (!checked.ok) return reject("bad_graph", checked.reasons.join(" "));
  return {
    ok: true,
    action: { verb, run: run.key, specs: checked.specs, differences: differences.trim() },
  };
};

/** D18 N5: a graph made again has 1 to 4 nodes. */
const MAX_OPERATOR_NODES = 4;

export const validateOperatorAction = (raw: RawOperatorAction, deps: ValidateDeps): Validated => {
  const verb = raw.verb;
  if (verb === undefined || !isVerb(verb))
    return reject("unknown_verb", `\`${verb ?? ""}\` is not a verb the operator may use.`);
  if (raw.run === undefined || raw.run === "")
    return reject("missing_run", `${verb} names no run (run="CYC-1").`);
  const run = deps.run(raw.run);
  if (run === undefined) return reject("unknown_run", `There is no run ${raw.run}.`);
  switch (verb) {
    case "propose_graph":
    case "ticket_unclear":
      return validateGraphVerb(verb, raw, run, deps);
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
