// Fix-round warning recording, Notice dedupe parsing, and failure-entry clipping shared by Dev and Research flows
// (CYC-598). Kept in `flows/` so `engine/flow.ts` stays flow-agnostic.

import type { StoreOps } from "../db/store.ts";
import { head, tail } from "../engine/flow.ts";
import { writeIntent } from "../engine/reconcile.ts";
import type { RunRecord } from "../store.ts";
import type { Issue } from "../types.ts";

/** Keeps a command/criterion header line and the tail of its output when a single failure exceeds `max`. */
const clipCommandEntry = (entry: string, max: number): string => {
  const trimmed = entry.trim();
  if (trimmed.length <= max) return trimmed;
  const nl = trimmed.indexOf("\n");
  if (nl > 0 && nl <= max - 40) {
    const header = trimmed.slice(0, nl).trimEnd();
    const body = trimmed.slice(nl + 1).trim();
    const budget = max - header.length - 2;
    return body.length <= budget + 1 ? `${header}\n${body}` : `${header}\n${tail(body, budget)}`;
  }
  return tail(trimmed, Math.max(1, max - 1));
};

/**
 * Truncates verification failure entries for tracker comments and Notices: a single command output keeps its header
 * and trailing error, while multiple failure entries preserve leading entries in order after clipping any oversized
 * entry from its end.
 */
export const clipFailureEntries = (entries: readonly string[], max = 1500): string => {
  if (entries.length === 0) return "";
  if (entries.length === 1) return clipCommandEntry(entries[0] ?? "", max);
  return head(entries.map((e) => clipCommandEntry(e, max)).join("\n\n"), max);
};

/** Prefix of dedupe keys for fix-round warning comments and `stuck` Notices (CYC-598). */
export const ROUND_WARN_NOTICE_PREFIX = "round_warn:";

/** Identifies one claim + human-resume cycle so re-claiming a done ticket gets fresh warning dedupe keys. */
export const roundWarnCycle = (tx: StoreOps, runKey: string): string =>
  `${tx.countEvents(runKey, "claimed")}-${tx.countEvents(runKey, "resumed")}`;

type ParsedRoundWarn =
  | { scope: "run"; cycle: string; round: number }
  | { scope: "node"; cycle: string; nodeId: string; round: number };

const VALID_CYCLE = /^\d+-\d+$/;

/** Parses a `round_warn:` dedupe key so `loop/notices/list` knows which round/cycle keeps the Notice alive. */
export const parseRoundWarnDedupe = (dedupe: string): ParsedRoundWarn | undefined => {
  if (!dedupe.startsWith(ROUND_WARN_NOTICE_PREFIX)) return undefined;
  const parts = dedupe.slice(ROUND_WARN_NOTICE_PREFIX.length).split(":");
  if (parts.length === 3) {
    const cycle = parts[1] ?? "";
    const round = Number(parts[2]);
    if (VALID_CYCLE.test(cycle) && Number.isInteger(round) && round >= 1) {
      return { scope: "run", cycle, round };
    }
    return undefined;
  }
  if (parts.length === 5 && parts[2] === "node" && parts[3] !== "") {
    const cycle = parts[1] ?? "";
    const round = Number(parts[4]);
    if (VALID_CYCLE.test(cycle) && Number.isInteger(round) && round >= 1) {
      return { scope: "node", cycle, nodeId: parts[3] as string, round };
    }
    return undefined;
  }
  return undefined;
};

/** Formats the tracker warning comment posted when a run (or graph node) enters `warnFixRounds`. */
const formatRoundWarnComment = (args: {
  nextRound: number;
  maxFixRounds: number;
  summary: string;
  node?: { id: string; title: string };
}): string => {
  const lead =
    args.node !== undefined
      ? `提醒：节点 \`${args.node.id}\`（${args.node.title}）已连续失败 ${args.nextRound} 次（第 ${args.maxFixRounds} 次失败将停止自动修复并交给人处理），Loop 会继续自动修复，无需立刻介入。`
      : `提醒：当前任务已进入第 ${args.nextRound} 轮修复（上限 ${args.maxFixRounds} 轮，达到上限仍未通过将停止自动修复并交给人处理），Loop 会继续自动修复，无需立刻介入。`;
  return `${lead}\n\n当前核心问题：\n${args.summary}`;
};

type RoundWarnArgs = {
  run: Pick<RunRecord, "key">;
  issue: Pick<Issue, "id" | "number">;
  nextRound: number;
  maxFixRounds: number;
  /** Ordered findings text (head-truncated) or command/verify failure entries (each clipped from its tail). */
  findings: string | readonly string[];
  node?: { id: string; title: string };
  stage?: string;
  redact?: (text: string) => string;
  session?: { kind: string; id: string };
};

/**
 * Records a deduplicated fix-round warning in the current SQLite transaction: one tracker comment intent, one
 * active `stuck` Notice, and one `round_warned` event. Retrying the same round in the same claim/resume cycle is a no-op.
 */
export const recordRoundWarn = (tx: StoreOps, args: RoundWarnArgs): boolean => {
  const cycle = roundWarnCycle(tx, args.run.key);
  const dedupe =
    args.node !== undefined
      ? `${ROUND_WARN_NOTICE_PREFIX}${args.run.key}:${cycle}:node:${args.node.id}:${args.nextRound}`
      : `${ROUND_WARN_NOTICE_PREFIX}${args.run.key}:${cycle}:${args.nextRound}`;
  const redact = args.redact ?? ((text: string) => text);
  const summarize = (max: number): string =>
    typeof args.findings === "string"
      ? head(redact(args.findings), max)
      : clipFailureEntries(args.findings.map(redact), max);
  const body = formatRoundWarnComment({
    nextRound: args.nextRound,
    maxFixRounds: args.maxFixRounds,
    summary: summarize(1500),
    ...(args.node !== undefined ? { node: args.node } : {}),
  });
  const prefix =
    args.node !== undefined
      ? `节点 ${args.node.id} 已连续失败 ${args.nextRound}/${args.maxFixRounds} 次（仍在自动运行）`
      : `已进入第 ${args.nextRound}/${args.maxFixRounds} 轮修复（仍在自动运行）`;
  const noticeText = `${prefix}：${summarize(300)}`;

  const commentCreated = writeIntent(tx, {
    run: args.run.key,
    issue: args.issue,
    kind: "comment",
    dedupe,
    payload: { body },
  });
  const noticeCreated = tx.notice(args.run.key, "stuck", noticeText, dedupe, args.session);
  if (commentCreated || noticeCreated) {
    tx.event(args.run.key, "round_warned", {
      round: args.nextRound,
      maxFixRounds: args.maxFixRounds,
      ...(args.stage !== undefined ? { stage: args.stage } : {}),
      ...(args.node !== undefined ? { nodeId: args.node.id } : {}),
    });
    return true;
  }
  return false;
};
