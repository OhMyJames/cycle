// 能不能交给 Loop (CYC-557): the board's answer to "will the loop take this card", built from the same rules the loop
// itself applies (`select.ts`, `preflight.ts`, `full-flow.ts`) and never a second copy of them. It judges the card's
// content only: the `auto` and `Loop 跳过` labels that `select.ts` also checks are not part of it, so `ok` means the
// content passes, not that the loop will take it now. Pure: the caller reads the tracker (the board row for the
// structure check, `tracker.get` for the deep one) and caches. A summary is a fixed short phrase per code (a type name
// is the one tracker word in it); no description, comment, document or error text is ever put in it.

import type { LoopCardEligibility, LoopEligibilityReasonCode } from "@cycle/protocol/loop";
import { preflightWithBodyGraph } from "./body-graph.ts";
import { fullFlowPreflight, isFullFlow } from "./full-flow.ts";
import type { Tracker } from "./ports/tracker.ts";
import { designPreflight, type PreflightCode, researchPreflight } from "./preflight.ts";
import type { Config, Issue } from "./types.ts";

const SUMMARY_CHARS = 140;
/** How many reasons a summary names before it says how many more there are. */
const NAMED = 2;

export const ELIGIBLE: LoopCardEligibility = { ok: true, codes: [], summary: null };

/** What the board shows when a card could not be checked this time (budget spent, tracker failed). Never cached. */
export const UNKNOWN_ELIGIBILITY: LoopCardEligibility = {
  ok: false,
  codes: ["unknown"],
  summary: "暂未能检查，稍后刷新重试",
};

const PHRASES: Record<LoopEligibilityReasonCode, string> = {
  unsupported_type: "类型不是 Loop 处理的类型",
  has_subtasks: "有子工单，Loop 只领取叶子工单",
  blocked_by_issue: "被未完成的工单阻塞",
  missing_description: "缺少正文",
  missing_sections: "缺少必填小节",
  missing_criteria: "缺少验收标准或编号问题列表",
  too_many_criteria: "验收标准条数超过上限",
  invalid_verify: "验收标准缺少允许的验证命令",
  conclusion_written: "「结论」小节已填写",
  full_flow_docs: "完整流程文档未就绪（缺少或未锁定 Intent/Spec/Design/Plan）",
  unknown: "暂未能检查，稍后刷新重试",
};

/** A failed result for these codes (deduplicated, in order), with a short Chinese summary. */
export const ineligible = (
  codes: LoopEligibilityReasonCode[],
  phrases?: Partial<Record<LoopEligibilityReasonCode, string>>,
): LoopCardEligibility => {
  const unique = [...new Set(codes)];
  const say = (c: LoopEligibilityReasonCode) => phrases?.[c] ?? PHRASES[c];
  const named = unique.slice(0, NAMED).map(say).join("；");
  const rest = unique.length - NAMED;
  const summary = (rest > 0 ? `${named}等 ${unique.length} 项` : named).slice(0, SUMMARY_CHARS);
  return { ok: false, codes: unique, summary };
};

/** What the structure check needs besides the row: which types the loop takes, and which issues have children. */
export type EligibilityRules = {
  /** Type ids the loop takes: Feature, Bug, and Research / Design when the project turns them on. */
  allowedTypeIds: readonly number[];
  /** Internal ids of every issue that is the parent of a row on the board. */
  parentIds: ReadonlySet<number>;
};

export type EligibilityRow = {
  id: number;
  typeId: number | null;
  subtaskCount: number | null;
  /** The type's name, to say which type it is; absent when unknown. */
  typeName?: string | null;
};

/**
 * L1, no tracker request: a card of a type the loop does not take (an Epic, say) or one with children is not for the
 * loop. Undefined when the row passes and the deep check should run.
 */
export const structuralEligibility = (
  row: EligibilityRow,
  rules: EligibilityRules,
): LoopCardEligibility | undefined => {
  if (row.typeId === null || !rules.allowedTypeIds.includes(row.typeId)) {
    const name = row.typeName?.trim().slice(0, 30);
    return ineligible(["unsupported_type"], {
      unsupported_type: name ? `类型 ${name} 不是 Loop 处理的类型` : "未设置类型",
    });
  }
  if (rules.parentIds.has(row.id) || (row.subtaskCount !== null && row.subtaskCount > 0)) {
    return ineligible(["has_subtasks"]);
  }
  return undefined;
};

export type DeepConfig = Pick<Config, "maxCriteria" | "featureTypeId" | "bugTypeId"> &
  Partial<
    Pick<Config, "research" | "design" | "fullFlowLabelId" | "verification" | "graphFromIssueBody">
  > & {
    /** The Done and Canceled column ids: a blocker anywhere else is unfinished. */
    closedColumnIds: readonly number[];
  };

/** Whether a deep check of this issue reads documents, so that its result expires (their changes do not move `updatedAt`). */
export const isFullFlowCard = (
  issue: Pick<Issue, "labelIds">,
  config: Pick<DeepConfig, "fullFlowLabelId">,
) => isFullFlow(issue, { fullFlowLabelId: config.fullFlowLabelId ?? null });

const DOC_PROBLEM = /is not linked|is not locked|; keep one/;

const PREFLIGHT_CODES: Record<PreflightCode, LoopEligibilityReasonCode> = {
  missing_description: "missing_description",
  missing_sections: "missing_sections",
  missing_criteria: "missing_criteria",
  too_many_criteria: "too_many_criteria",
  invalid_verify: "invalid_verify",
  conclusion_written: "conclusion_written",
};

/**
 * L2: the full issue (from `tracker.get`) against the rules the loop applies when it takes a card. A 大档 card reads its
 * documents through `tracker`; a tracker that cannot says `unknown`. A tracker error is thrown to the caller, which
 * shows `UNKNOWN_ELIGIBILITY` and does not cache it.
 */
export const deepEligibility = async (
  issue: Issue,
  config: DeepConfig,
  tracker: Partial<Pick<Tracker, "listIssueDocuments" | "getDocumentContent">>,
): Promise<LoopCardEligibility> => {
  if (issue.subtaskCount === null || issue.subtaskCount > 0) {
    return ineligible([issue.subtaskCount === null ? "unknown" : "has_subtasks"]);
  }
  const codes: LoopEligibilityReasonCode[] = [];
  if (issue.blockerColumnIds === null) return ineligible(["unknown"]);
  if (issue.blockerColumnIds.some((c) => !config.closedColumnIds.includes(c))) {
    codes.push("blocked_by_issue");
  }

  if (isFullFlowCard(issue, config)) {
    if (tracker.listIssueDocuments === undefined || tracker.getDocumentContent === undefined) {
      return ineligible(["unknown"]);
    }
    const result = await fullFlowPreflight(
      issue,
      config,
      tracker as Pick<Tracker, "listIssueDocuments" | "getDocumentContent">,
    );
    if (!result.ok) {
      codes.push("full_flow_docs");
      const docs = result.reasons.some((r) => DOC_PROBLEM.test(r));
      return ineligible(codes, {
        full_flow_docs: docs ? PHRASES.full_flow_docs : "Spec 验收标准或 Plan 执行图未通过预检",
      });
    }
    return codes.length > 0 ? ineligible(codes) : ELIGIBLE;
  }

  const small =
    config.research != null && issue.typeId === config.research.typeId
      ? researchPreflight(issue, config)
      : config.design != null && issue.typeId === config.design.typeId
        ? designPreflight(issue, config)
        : preflightWithBodyGraph(issue, config);
  if (!small.ok) {
    const mapped = (small.codes ?? []).map((c) => PREFLIGHT_CODES[c]);
    codes.push(...(mapped.length > 0 ? mapped : (["unknown"] as const)));
  }
  return codes.length > 0 ? ineligible(codes) : ELIGIBLE;
};
