import type { LoopEvent } from "./store.ts";
import { OPERATOR_VERBS, type OperatorVerb } from "./types.ts";

type ReworkStage = "verify" | "qa" | "ci" | "review" | "other";
type PermRow = {
  kind: string;
  command?: string;
  requested: number;
  allowed: number;
  denied: number;
};

const STAGE_OF: Record<string, ReworkStage> = {
  verify: "verify",
  qa_turn: "qa",
  ci_failed: "ci",
  review_decided: "review",
};
const FAILURES = new Set(["round_failed", "ci_failed"]);
const INTERVENTIONS = new Set(["permission_pending", "blocked", "resumed"]);
const OPERATOR_SET = new Set<string>(OPERATOR_VERBS);
const rate = (part: number, whole: number): number => (whole === 0 ? 0 : part / whole);
const percentile = (sorted: number[], p: number): number | null =>
  sorted.length === 0 ? null : (sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? null);

export const computeStats = (events: LoopEvent[]) => {
  const all = new Map<string, LoopEvent[]>();
  const byVerb = Object.fromEntries(OPERATOR_VERBS.map((v) => [v, 0])) as Record<
    OperatorVerb,
    number
  >;
  const permMap = new Map<string, PermRow>();
  const latestClaimed = new Map<string, string>();
  const offered: { key: string; ts: string }[] = [];
  let [undone, restarts, stuck, selfUpdates, operatorWakes] = [0, 0, 0, 0, 0];
  let [pRounds, triageStopped, can, ask, split, unfit] = [0, 0, 0, 0, 0, 0];
  let [priorityChanged, pAsked, shaped, shapedFixRounds, stopped, abandoned] = [0, 0, 0, 0, 0, 0];
  let [runs, researched, delivered, autonomous, autoMerged, intervened] = [0, 0, 0, 0, 0, 0];
  let [checked, reworked, firstPass, devAskedCount, devAskedRuns] = [0, 0, 0, 0, 0];

  for (const e of events) {
    let list = all.get(e.run);
    if (!list) {
      list = [];
      all.set(e.run, list);
    }
    list.push(e);
    if (e.kind.startsWith("operator_")) {
      const s = e.kind.slice(9);
      if (OPERATOR_SET.has(s)) byVerb[s as OperatorVerb]++;
      else if (s === "undo") undone++;
      else if (s === "woken") operatorWakes++;
    } else if (e.kind === "supervisor_restart") restarts++;
    else if (e.kind === "stuck_escalated") stuck++;
    else if (e.kind === "self_updated") selfUpdates++;
    else if (
      (e.kind === "permission_requested" || e.kind === "permission_answered") &&
      e.decision !== "allow"
    ) {
      const kind = String(e.tool ?? "other");
      const command = typeof e.command === "string" ? e.command : undefined;
      const key = `${kind}\0${command ?? ""}`;
      let row = permMap.get(key);
      if (!row) {
        row = {
          kind,
          ...(command !== undefined ? { command } : {}),
          requested: 0,
          allowed: 0,
          denied: 0,
        };
        permMap.set(key, row);
      }
      if (e.kind === "permission_requested") row.requested++;
      else if (e.answer === "allow") row.allowed++;
      else if (e.answer === "deny") row.denied++;
    } else if (e.kind === "claimed") {
      const prev = latestClaimed.get(e.run);
      if (prev === undefined || e.ts > prev) latestClaimed.set(e.run, e.ts);
    } else if (e.kind === "plan_started") pRounds++;
    else if (e.kind === "plan_finished" && e.outcome === "triage_stopped") triageStopped++;
    else if (e.kind === "plan_triaged") {
      can += Number(e.can ?? 0);
      ask += Number(e.ask ?? 0);
      split += Number(e.split ?? 0);
      unfit += Number(e.unfit ?? 0);
    } else if (e.kind === "plan_priority_changed") priorityChanged++;
    else if (e.kind === "plan_asked") pAsked++;
    else if (e.kind === "plan_shaped") {
      shaped++;
      shapedFixRounds += Number(e.rounds ?? 0);
      for (const k of String(e.keys ?? e.issue ?? "").split(","))
        if (k) offered.push({ key: k, ts: e.ts });
    } else if (e.kind === "plan_shape_stopped") stopped++;
    else if (e.kind === "plan_abandoned") abandoned++;
  }

  const reworkByStage: Record<ReworkStage, { events: number; runs: number }> = {
    verify: { events: 0, runs: 0 },
    qa: { events: 0, runs: 0 },
    ci: { events: 0, runs: 0 },
    review: { events: 0, runs: 0 },
    other: { events: 0, runs: 0 },
  };
  const durations: number[] = [];
  const delivery: { run: string; at: string; prUrl: string }[] = [];

  for (const [run, list] of all) {
    const rk = list.find((e) => e.kind === "claimed")?.runKind;
    if (rk === "research" || rk === "design") {
      if (list.some((e) => e.kind === "researched")) researched++;
      continue;
    }
    let [firstClaimed, done]: [LoopEvent | undefined, LoopEvent | undefined] = [
      undefined,
      undefined,
    ];
    let [helped, hasFailure, hasRoundFailed, hasVerify, runAsked] = [false, false, false, false, 0];
    const seen = new Set<ReworkStage>();
    for (let i = 0; i < list.length; i++) {
      const e = list[i] as LoopEvent;
      if (e.kind === "claimed" && !firstClaimed) firstClaimed = e;
      if (e.kind === "delivered" && !done) done = e;
      if (INTERVENTIONS.has(e.kind)) helped = true;
      if (FAILURES.has(e.kind)) hasFailure = true;
      if (e.kind === "verify") hasVerify = true;
      if (e.kind === "dev_asked") runAsked++;
      if (e.kind === "round_failed") {
        hasRoundFailed = true;
        const stage = STAGE_OF[list[i - 1]?.kind ?? ""] ?? "other";
        reworkByStage[stage].events++;
        seen.add(stage);
      }
    }
    if (runAsked > 0) {
      devAskedCount += runAsked;
      devAskedRuns++;
    }
    if (!firstClaimed) continue;
    runs++;
    if (helped) intervened++;
    for (const s of seen) reworkByStage[s].runs++;
    if (done) {
      const ms = Date.parse(done.ts) - Date.parse(firstClaimed.ts);
      if (Number.isFinite(ms)) durations.push(Math.max(0, ms));
      if (done.autoMerge === true && !helped && !hasFailure) firstPass++;
      delivered++;
      if (done.autoMerge === true) {
        autoMerged++;
        if (!helped) autonomous++;
      }
      delivery.push({ run, at: done.ts, prUrl: String(done.prUrl ?? "") });
    }
    if (hasVerify) {
      checked++;
      if (hasRoundFailed) reworked++;
    }
  }
  durations.sort((a, b) => a - b);
  const approved = offered.filter(({ key, ts }) => (latestClaimed.get(key) ?? "") >= ts).length;
  const permissions = [...permMap.values()]
    .sort(
      (a, b) =>
        b.allowed - a.allowed ||
        b.requested - a.requested ||
        a.kind.localeCompare(b.kind) ||
        (a.command ?? "").localeCompare(b.command ?? ""),
    )
    .slice(0, 10);

  return {
    runs,
    researched,
    delivered,
    autoMerged,
    autonomousCompletionRate: rate(autonomous, runs),
    interventionRate: rate(intervened, runs),
    reworkRate: rate(reworked, checked),
    firstPassRate: rate(firstPass, runs),
    reworkByStage,
    durationMs: { median: percentile(durations, 0.5), p90: percentile(durations, 0.9) },
    delivery,
    permissions,
    devAsked: { asked: devAskedCount, runs: devAskedRuns },
    restarts,
    stuck,
    selfUpdates,
    operatorWakes,
    operatorInterventions: {
      total: Object.values(byVerb).reduce((a, b) => a + b, 0),
      byVerb,
      undone,
    },
    planning: {
      rounds: pRounds,
      triageStopped,
      categories: { can, ask, split, unfit },
      priorityChanged,
      asked: pAsked,
      shaped,
      stopped,
      abandoned,
      meanFixRounds: shaped === 0 ? null : shapedFixRounds / shaped,
      approvalRate: rate(approved, offered.length),
    },
  };
};
export type Stats = ReturnType<typeof computeStats>;
