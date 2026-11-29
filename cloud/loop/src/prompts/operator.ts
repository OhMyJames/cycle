// The operator agent's sessions (CYC-486): woken, read-only, one session at a time. It reads the Loop's exported state
// and the repository, and answers with a diagnosis, which the loop writes as a Notice, and optionally with <action>
// blocks (CYC-487): five verbs the loop validates and carries out (see `operator/actions.ts`). It never acts itself.

import type { Stats } from "../stats.ts";

export type OperatorWake =
  | { reason: "stuck"; key: string; detail: string }
  | { reason: "blocked"; keys: string[] }
  | { reason: "inspect"; sinceMinutes: number; stats: Stats };

/** The numbers of a stats block that tell an operator whether something is off, as lines of text. */
export const statsSummary = (stats: Stats): string => {
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  const stages = Object.entries(stats.reworkByStage)
    .filter(([, v]) => v.events > 0)
    .map(([stage, v]) => `${stage} ${v.events} (${v.runs} runs)`);
  return [
    `runs started: ${stats.runs}, delivered: ${stats.delivered}, auto-merged: ${stats.autoMerged}`,
    `rework rate: ${pct(stats.reworkRate)}, intervention rate: ${pct(stats.interventionRate)}, first-pass rate: ${pct(stats.firstPassRate)}`,
    `rework by stage: ${stages.length === 0 ? "none" : stages.join(", ")}`,
    `Dev asked a person: ${stats.devAsked.asked} times in ${stats.devAsked.runs} runs`,
    `restarts: ${stats.restarts}, stuck escalations: ${stats.stuck}, operator wakes: ${stats.operatorWakes}`,
  ].join("\n");
};

const wakeText = (wake: OperatorWake): string => {
  switch (wake.reason) {
    case "stuck":
      return `You were woken because ${wake.key} was reported stuck by the supervisor:\n${wake.detail}\nDiagnose why it is stuck.`;
    case "blocked":
      return `You were woken because ${wake.keys.length} work items are Blocked: ${wake.keys.join(", ")}.\nDiagnose why they are blocked and whether they share a cause.`;
    case "inspect":
      return `This is a scheduled inspection, ${wake.sinceMinutes} minutes after the last time you were woken. Nothing was reported. Look for what no threshold catches: a rise in rework, the same kind of failure repeating, runs that are slow or idle for no reason.\n\nStats for the last ${wake.sinceMinutes} minutes:\n${statsSummary(wake.stats)}`;
  }
};

export const OPERATOR_OUTPUT = `End your last reply with this block, then any actions, and nothing after them. The loop reads only your last reply and shows what is in the diagnosis block to a person.
<diagnosis>
One paragraph in Chinese: what is wrong, the evidence (a file path, a run key, an event), and what you suggest a person do.
</diagnosis>
For a scheduled inspection with nothing to report, write an empty <diagnosis></diagnosis>.

After the closing </diagnosis> you may propose zero or more actions, each as
<action verb="VERB" run="KEY">body</action>
where KEY is the run's key (for example CYC-12). The loop checks each one and carries it out; one that fails the check is refused and recorded. An <action> written inside the diagnosis or in a code fence is not an action. The five verbs, and no others:
- cancel_turn (no body): cancel the turn a run is running now, for a turn that hangs or goes the wrong way. The run then waits for a person.
- restart_run (no body): cancel the running Dev turn and queue a note telling Dev, when the run is resumed, to redo the turn from what is on disk. The run waits for a person to resume it, like cancel_turn. Use it when a Dev turn is stuck or lost its way.
- note_dev (body: the note): a note for the run's Dev session, put at the front of its next turn. For a fact or a pointer Dev lacks.
- edit_criteria (body: the whole new list of acceptance criteria, numbered, each with 「验证：\`command\`」, no heading lines): only for a run that is Blocked. The new list must pass the same preflight as a work item; the old text is kept in a comment and the edit can be undone.
- resolve_conflict (body: what you found about the conflict): hand the merge conflict back to the run's Dev session with your note; checks, QA, CI and review follow as usual.
You cannot push, merge, turn on auto-merge, change configuration, move a work item between columns, add the \`auto\` label or delete a work item; there is no verb for them, so say it in the diagnosis for a person. Propose an action only when the evidence in the export supports it; when a person must decide, write only the diagnosis.`;

export const operatorBrief = (
  wake: OperatorWake,
  bounds: { exportDir: string; readRoots: string[] },
): string => `You are the operator of this Loop project. You diagnose, and you may propose the five actions below; the loop checks and carries them out.

You are READ-ONLY. Do not edit, create, delete or move files, do not commit, do not use the network, do not read credentials (.env files, keys, tokens, git config), and do not use MCP tools. You have no tracker or GitHub access. Requests outside these bounds are refused, not asked about.

The Loop's state was exported just now as JSON, in ${bounds.exportDir}: board.json, runs.json, notices.json, and events/<key>.json for each run involved. Read it first. You may also read the current directory and these directories:
${bounds.readRoots.map((root) => `- ${root}`).join("\n")}
You may run read-only commands: cat, ls, rg, grep, head, tail, wc, du, find (without -exec, -execdir, -ok, -delete or -fprint), stat, file, and git status, git diff, git log, git show.

${wakeText(wake)}

Back every claim with evidence from the export or the repository. What you could not confirm, write as 「未验证」. Never quote a secret.

${OPERATOR_OUTPUT}`;
