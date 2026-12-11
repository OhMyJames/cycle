import {
  type ArtifactDoc,
  type ArtifactDocUpdatedEventData,
  diffUpdatedArtifactDocs,
  formatArtifactDocUpdatedEvent,
  loadTicketArtifactDocs,
} from "../artifact-docs.ts";
import type { StoreOps } from "../db/store.ts";
import * as F from "../engine/flow.ts";
import { writeIntent } from "../engine/reconcile.ts";
import { isNetworkError } from "../network.ts";
import {
  fullFlowPreflight,
  isFullFlow,
  preflightWithBodyGraph,
  sendBackComment,
} from "../preflight.ts";
import { applyPatch, type RunRecord } from "../store.ts";
import {
  type Config,
  type Issue,
  type Priority,
  resolveProjectIssueKey,
  type Stage,
} from "../types.ts";

const RANK: Record<Priority, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
const rankOf = (p: Priority | null) => (p === null ? 4 : RANK[p]);
export const ROUND_WARN_NOTICE_PREFIX = "round_warn:";
export const sha256 = (s: string, n = 16): string =>
  new Bun.CryptoHasher("sha256").update(s).digest("hex").slice(0, n);

type IssueRef = Pick<Issue, "id" | "number">;
type PickCfg = Pick<Config, "columns" | "autoLabelId" | "allowedTypeIds">;
export const commentIntent = (
  tx: StoreOps,
  run: string,
  issue: IssueRef,
  dedupe: string,
  body: string,
) => writeIntent(tx, { run, issue, kind: "comment", dedupe, payload: { body } });
export const moveIntent = (
  tx: StoreOps,
  run: string,
  i: IssueRef,
  d: string,
  to: Stage,
  from: Stage | Stage[],
) => writeIntent(tx, { run, issue: i, kind: "move", dedupe: d, payload: { to, from } });
const movesOf = (s: Pick<StoreOps, "pendingIntents">, key: string) =>
  s
    .pendingIntents()
    .filter((i) => i.kind === "move" && i.runKey === key)
    .map((i) => i.payload as { to?: Stage; from?: Stage | Stage[] });
const moveFromProgress = (tx: StoreOps, run: string, i: IssueRef, dedupe: string, to: Stage) => {
  const base: Stage[] = to === "done" ? ["inProgress", "inReview"] : ["inProgress"];
  const from = [...new Set([...base, ...movesOf(tx, run).flatMap((p) => p.from ?? [])])];
  return moveIntent(tx, run, i, dedupe, to, from);
};
async function txAndFlush(h: F.FlowHost, issueId: number, fn: (tx: StoreOps) => void) {
  h.d.store.transaction(fn);
  await h.reconcile.flush(issueId, { capMs: h.d.mirrorCapMs ?? 10_000 });
}

export function pickNext(
  issues: Issue[],
  { columns: c, autoLabelId, allowedTypeIds }: PickCfg,
): Issue | undefined {
  const ok = (i: Issue) =>
    i.columnId === c.todo &&
    i.labelIds.includes(autoLabelId) &&
    i.typeId !== null &&
    allowedTypeIds.includes(i.typeId) &&
    i.subtaskCount === 0 &&
    i.blockerColumnIds?.every((b) => b === c.done || b === c.canceled);
  const cmp = (a: Issue, b: Issue) =>
    rankOf(a.priority) - rankOf(b.priority) ||
    Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
    a.number - b.number;
  return issues.filter(ok).sort(cmp)[0];
}

function clipEntry(entry: string, max: number): string {
  const t = entry.trim();
  if (t.length <= max) return t;
  const nl = t.indexOf("\n");
  if (nl > 0 && nl <= max - 40) {
    const hdr = t.slice(0, nl).trimEnd();
    const body = t.slice(nl + 1).trim();
    const budget = max - hdr.length - 2;
    return `${hdr}\n${body.length <= budget + 1 ? body : F.tail(body, budget)}`;
  }
  return F.tail(t, Math.max(1, max - 1));
}
export const clipFailureEntries = (entries: readonly string[], max = 1500): string =>
  !entries.length
    ? ""
    : entries.length === 1
      ? clipEntry(entries[0] ?? "", max)
      : F.head(entries.map((e) => clipEntry(e, max)).join("\n\n"), max);
export const roundWarnCycle = (tx: StoreOps, k: string) =>
  `${tx.countEvents(k, "claimed")}-${tx.countEvents(k, "resumed")}`;

export type ParsedRoundWarn =
  | { scope: "run"; cycle: string; round: number }
  | { scope: "node"; cycle: string; nodeId: string; round: number };
export function parseRoundWarnDedupe(dedupe: string): ParsedRoundWarn | undefined {
  if (!dedupe.startsWith(ROUND_WARN_NOTICE_PREFIX)) return undefined;
  const p = dedupe.slice(ROUND_WARN_NOTICE_PREFIX.length).split(":");
  const cycle = p[1] ?? "";
  const round = Number(
    p.length === 3 ? p[2] : p.length === 5 && p[2] === "node" && p[3] ? p[4] : NaN,
  );
  if (!/^\d+-\d+$/.test(cycle) || !Number.isInteger(round) || round < 1) return undefined;
  return p.length === 3
    ? { scope: "run", cycle, round }
    : { scope: "node", cycle, nodeId: p[3] as string, round };
}

export type RoundWarnArgs = {
  run: Pick<RunRecord, "key">;
  issue: IssueRef;
  nextRound: number;
  maxFixRounds: number;
  findings: string | readonly string[];
  node?: { id: string; title: string };
  stage?: string;
  redact?: (text: string) => string;
  session?: { kind: string; id: string };
};
export function recordRoundWarn(tx: StoreOps, a: RoundWarnArgs): boolean {
  const key = a.run.key;
  const [r, m, redact] = [a.nextRound, a.maxFixRounds, a.redact ?? ((s: string) => s)];
  const dedupe = `${ROUND_WARN_NOTICE_PREFIX}${key}:${roundWarnCycle(tx, key)}${a.node ? `:node:${a.node.id}` : ""}:${r}`;
  const sum = (max: number) =>
    typeof a.findings === "string"
      ? F.head(redact(a.findings), max)
      : clipFailureEntries(a.findings.map(redact), max);
  const lead = a.node
    ? `提醒：节点 \`${a.node.id}\`（${a.node.title}）已连续失败 ${r} 次（第 ${m} 次失败将停止自动修复并交给人处理），Loop 会继续自动修复，无需立刻介入。`
    : `提醒：当前任务已进入第 ${r} 轮修复（上限 ${m} 轮，达到上限仍未通过将停止自动修复并交给人处理），Loop 会继续自动修复，无需立刻介入。`;
  const pfx = a.node
    ? `节点 ${a.node.id} 已连续失败 ${r}/${m} 次（仍在自动运行）`
    : `已进入第 ${r}/${m} 轮修复（仍在自动运行）`;
  const cOk = commentIntent(tx, key, a.issue, dedupe, `${lead}\n\n当前核心问题：\n${sum(1500)}`);
  const nOk = tx.notice(key, "stuck", `${pfx}：${sum(300)}`, dedupe, a.session);
  if (!cOk && !nOk) return false;
  tx.event(key, "round_warned", {
    round: r,
    maxFixRounds: m,
    ...(a.stage !== undefined ? { stage: a.stage } : {}),
    ...(a.node ? { nodeId: a.node.id } : {}),
  });
  return true;
}

const projectKeyFor = (host: F.FlowHost, issueKey: string): string => {
  const configured = host.d.config.projectKey || host.d.store.projectKey;
  if (configured) return configured;
  const dash = issueKey.lastIndexOf("-");
  return dash > 0 ? issueKey.slice(0, dash) : issueKey;
};

export const resolveTicketDocKeys = (
  host: F.FlowHost,
  issueKey: string,
): { projectKey: string; ticketKey: string } => {
  const projectKey = projectKeyFor(host, issueKey);
  const ticketKey = resolveProjectIssueKey(projectKey, issueKey)?.fullKey ?? issueKey;
  return { projectKey, ticketKey };
};

export async function checkArtifactDocUpdates(
  host: F.FlowHost,
  issueKey: string,
  stored: readonly ArtifactDoc[] | undefined,
): Promise<{ nextDocs: ArtifactDoc[]; eventData: ArtifactDocUpdatedEventData } | undefined> {
  const { ticketDocuments, log } = host.d;
  if (!ticketDocuments || !stored?.length) return undefined;
  const { projectKey, ticketKey } = resolveTicketDocKeys(host, issueKey);
  let pins: Awaited<ReturnType<typeof ticketDocuments.listTicketDocumentPins>>;
  try {
    pins = await ticketDocuments.listTicketDocumentPins(projectKey, ticketKey);
  } catch (err) {
    log(
      `artifact docs update check failed for ${issueKey}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
  const { nextDocs, newlyUpdated } = diffUpdatedArtifactDocs(stored, pins);
  if (newlyUpdated.length === 0) return undefined;
  return { nextDocs, eventData: formatArtifactDocUpdatedEvent(newlyUpdated) };
}

export const todoIntake = (host: F.FlowHost): F.Intake => ({
  async want(held) {
    const { config: cfg, tracker, ticketDocuments } = host.d;
    const todo = await tracker.listTodo();
    const issue = pickNext(
      todo.filter((i) => !held.has(i.key)),
      cfg,
    );
    if (!issue) {
      const labeled = todo.filter((i) => i.labelIds.includes(cfg.autoLabelId));
      const right = labeled.filter(
        (i) => i.typeId !== null && cfg.allowedTypeIds.includes(i.typeId),
      );
      return {
        idle: `dry run: ${todo.length} in Todo, ${labeled.length} with auto, ${right.length} allowed type, ${right.filter((i) => i.subtaskCount === 0).length} leaf`,
      };
    }
    if (isFullFlow(issue, cfg)) {
      const full = await fullFlowPreflight(issue, cfg, tracker);
      if (!full.ok) return { reject: issue, reasons: full.reasons };
      const { ok, specs, docs, graphSpecs } = full;
      return {
        take: issue,
        accepted: { ok, kind: "dev", specs, docs, ...(graphSpecs ? { graphSpecs } : {}) },
      };
    }
    const pre = preflightWithBodyGraph(issue, cfg);
    if (!pre.ok) return { reject: issue, reasons: pre.reasons };
    if (!ticketDocuments) return { take: issue, accepted: pre };
    const { projectKey, ticketKey } = resolveTicketDocKeys(host, issue.key);
    const loaded = await loadTicketArtifactDocs(ticketDocuments, projectKey, ticketKey);
    if (!loaded.ok) return { reject: issue, reasons: [loaded.reason] };
    if (loaded.docs.length === 0) return { take: issue, accepted: pre };
    const artifactDocUpdated =
      loaded.updatedAfterPin.length > 0
        ? formatArtifactDocUpdatedEvent(loaded.updatedAfterPin)
        : undefined;
    return {
      take: issue,
      accepted: {
        ...pre,
        artifactDocs: loaded.docs,
        ...(artifactDocUpdated ? { artifactDocUpdated } : {}),
      },
    };
  },
  reject: (issue, reasons) => sendBack(host, issue, reasons),
});

export async function sendBack(host: F.FlowHost, issue: Issue, reasons: string[]): Promise<void> {
  const body = sendBackComment(reasons);
  await txAndFlush(host, issue.id, (tx) => {
    const seq = tx.countEvents(issue.key, "preflight_rejected") + 1;
    commentIntent(tx, issue.key, issue, `rejected:${issue.key}:${sha256(body, 12)}`, body);
    if (!movesOf(tx, issue.key).length)
      moveIntent(tx, issue.key, issue, `move:${issue.key}:rejected:${seq}`, "blocked", "todo");
    tx.event(issue.key, "preflight_rejected", { reasons: reasons.length });
  });
}

export async function ticketStillWanted(host: F.FlowHost, run: RunRecord) {
  const { config: cfg, tracker } = host.d;
  const issue = await tracker.get(run.issueNumber);
  const putBack = issue.columnId === cfg.columns.todo && issue.labelIds.includes(cfg.autoLabelId);
  return run.phase === "blocked" && !putBack
    ? undefined
    : { issue, byPerson: run.phase === "blocked" };
}

function stateTypeOf(col: number, { columns: c, research, design }: Config): string {
  if (col === c.todo) return "unstarted";
  if (col === c.inProgress || col === c.inReview) return "started";
  if (col === c.done) return "completed";
  if (col === c.canceled) return "canceled";
  if (col === c.blocked) return "blocked";
  return col === research?.backlogColumn || col === design?.backlogColumn ? "backlog" : "other";
}

export async function ticketStillMine(
  host: F.FlowHost,
  run: RunRecord,
): Promise<true | { stateType: string }> {
  const { config: cfg, tracker, store } = host.d;
  const { columns: c } = cfg;
  const issue = await tracker.get(run.issueNumber).catch((err) => {
    if (err instanceof Error && isNetworkError(err.message)) throw new F.NetworkWait("tracker");
    throw err;
  });
  const unblocking =
    issue.columnId === c.blocked && movesOf(store, run.key).some((p) => p.to === "inProgress");
  const mine =
    (issue.columnId === c.todo || issue.columnId === c.inProgress || unblocking) &&
    issue.labelIds.includes(cfg.autoLabelId);
  return mine ? true : { stateType: stateTypeOf(issue.columnId, cfg) };
}

type BlockHow = { firstPhase: F.Phase; session: string; redact: (said: string) => string };
export async function blockTicket(
  host: F.FlowHost,
  { run, issue, said, resumeFrom, asked }: F.BlockArgs,
  how: BlockHow,
) {
  const reason = how.redact(said);
  const from = run.phase === "blocked" || run.phase === "done" ? how.firstPhase : run.phase;
  const body =
    asked?.comment ??
    `自动化在「${F.PHASE_NAMES[from]}」卡住了：${reason}\n\n现场已保留：${how.session}可在 Cycle 桌面端打开接管。处理后把工单放回 Todo，自动化会在原会话里继续。`;
  await txAndFlush(host, issue.id, (tx) => {
    const seq = tx.countEvents(run.key, "blocked") + 1;
    const dedupe = `blocked:${run.key}:${seq}`;
    tx.save(
      applyPatch(run, { phase: "blocked", blockedReason: reason, resumeFrom: resumeFrom ?? from }),
    );
    commentIntent(tx, run.key, issue, dedupe, body);
    moveFromProgress(tx, run.key, issue, `move:${run.key}:${seq}`, "blocked");
    tx.event(run.key, "blocked", { phase: from, round: run.round });
    if (asked) tx.notice(run.key, "blocked", asked.notice, dedupe, asked.session);
  });
  return { status: "blocked" as const, key: run.key, reason };
}

export function tellTicket(
  tx: StoreOps,
  run: Pick<RunRecord, "key">,
  i: Issue,
  what: string,
  say: { body?: string; to?: Stage },
) {
  if (say.body !== undefined) commentIntent(tx, run.key, i, what, say.body);
  if (say.to !== undefined) moveFromProgress(tx, run.key, i, `move:${what}`, say.to);
}
