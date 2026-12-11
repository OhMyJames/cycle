import type { LoopCardEligibility, LoopEligibilityReasonCode } from "@cycle/protocol/loop";
import type { ArtifactDoc } from "./artifact-docs.ts";
import * as C from "./criteria.ts";
import { ALLOWED_COMMANDS, allowedCommands } from "./criteria.ts";
import { parsePlanGraph, type TaskNodeSpec } from "./graph.ts";
import { attribute, criterionSpecs, last, tagBlocks } from "./parse/blocks.ts";
import type { Tracker } from "./ports/tracker.ts";
import {
  type Config,
  type Issue,
  type IssueDocument,
  parseProjectIssueKey,
  shortProjectKey,
} from "./types.ts";
import { projectAllowedText, type Verification } from "./verify-rules.ts";

export { ALLOWED_COMMANDS };
export type DocVersion = { id: number; title: string; version: number };
export type PreflightCode =
  | "missing_description"
  | "missing_sections"
  | "missing_criteria"
  | "too_many_criteria"
  | "invalid_verify"
  | "conclusion_written";
export type ArtifactDocUpdatedNote = { note: string; count: number; docs: string };
type DevPreflight = {
  ok: true;
  kind: "dev";
  specs: C.CriterionSpec[];
  docs?: DocVersion[];
  artifactDocs?: ArtifactDoc[];
  artifactDocUpdated?: ArtifactDocUpdatedNote;
  graphSpecs?: TaskNodeSpec[];
  graphSource?: "issue_body";
};
export type Preflight =
  | DevPreflight
  | {
      ok: true;
      kind: "research" | "design";
      questions: string[];
      artifactDocs?: ArtifactDoc[];
      artifactDocUpdated?: ArtifactDocUpdatedNote;
    }
  | { ok: false; reasons: string[]; codes?: PreflightCode[] };
export type PreflightConfig = Pick<Config, "maxCriteria" | "featureTypeId" | "bugTypeId"> &
  Partial<Pick<Config, "research" | "design" | "verification" | "graphFromIssueBody">>;
export const UI_CRITERIA_GUIDE =
  "界面现象用现有的验证命令写，三种写法：\n1. 整页流程（打包后的应用、浏览器里的端到端）：`bun run test:integration web`，约 8 秒。Loop 运行时会补 `--strict`，所以没 build、没 Chromium 而整个跳过的会判失败；不要自己写 `--strict`。\n2. 组件：`bun run test:browser`，在无界面的 Chromium 里跑，约 78 秒。\n3. 其他测试文件：`bun test ./路径`，如 `bun test ./apps/desktop/test/integration/web.integration.ts`。路径必须以 `./` 开头（不带 `./` 时 bun 把它当成名字过滤，可能一个测试都找不到），不能以 `/` 开头、不能含 `..`、不能带 `--` 选项。Loop 会读汇总行：通过数为 0（全部跳过）或读不出汇总行，判未通过；有通过也有跳过算通过。\n不要写 `test:real` 系列：没有 token 时它整个跳过、退回码是 0，不能当验收。";
export const projectPrompt = (text: string, v?: Verification | null): string =>
  v
    ? text
        .replaceAll(ALLOWED_COMMANDS, projectAllowedText(v))
        .replaceAll(UI_CRITERIA_GUIDE, v.guide ?? "")
        .replaceAll("`bun run check`", v.gate.map((g) => `\`${g.join(" ")}\``).join(", then "))
    : text;
const FEATURE_SECTIONS = ["背景与证据", "范围", "非目标", "涉及面"];
const BUG_SECTIONS = ["现象", "复现步骤", "预期与实际", "环境与版本", "严重度"];
const RESEARCH_SECTIONS = ["方法与范围", "产出形式"];
const DESIGN_SECTIONS = ["背景与约束"];
const QUESTIONS = C.headingNamePattern("要回答的问题");
export const CONCLUSION = "结论";
const PLACEHOLDERS = new Set(["做完后回填", "待回填", "tbd"]);
const BRACKETED_NOTE = /^[（(][^（）()]*[）)]$/;
export const findSection = C.findHeadingSection;
export const conclusionIsEmpty = (description: string): boolean => {
  const body = C.headingBody(description, CONCLUSION);
  if (body === undefined) return true;
  const text = body.trim();
  if (BRACKETED_NOTE.test(text) && !/\n\s*\n/.test(text)) return true;
  const stripped = text.replace(/[\s()（）]/g, "").toLowerCase();
  return stripped === "" || PLACEHOLDERS.has(stripped);
};
const missingSectionsReason = (missing: string[]): string =>
  `Required sections are missing or empty: ${missing.map((n) => `「${n}」`).join(", ")}.`;
const emptyDescription = (): Preflight => ({
  ok: false,
  reasons: ["The work item has no description."],
  codes: ["missing_description"],
});
const questionPreflight = (
  kind: "research" | "design",
  issue: Issue,
  config: Pick<Config, "maxCriteria">,
  requiredSections: readonly string[],
  conclusionReason: string,
): Preflight => {
  if (issue.description.trim() === "") return emptyDescription();
  const reasons: string[] = [];
  const codes: PreflightCode[] = [];
  const items = C.listUnder(issue.description, QUESTIONS);
  if (items.length === 0) {
    reasons.push(
      "There is no list of questions (a numbered list under a 「要回答的问题」 heading).",
    );
    codes.push("missing_criteria");
  } else if (items.some((item) => !item.numbered)) {
    reasons.push("The questions under 「要回答的问题」 must be a numbered list (1. 2. 3.).");
    codes.push("missing_criteria");
  }
  if (items.length > config.maxCriteria) {
    codes.push("too_many_criteria");
    reasons.push(
      `It has ${items.length} questions, more than one session can answer (at most ${config.maxCriteria}). Please split it.`,
    );
  }
  const missing = requiredSections.filter((name) => !C.hasHeadingSection(issue.description, name));
  if (missing.length > 0) {
    reasons.push(missingSectionsReason(missing));
    codes.push("missing_sections");
  }
  if (!conclusionIsEmpty(issue.description)) {
    codes.push("conclusion_written");
    reasons.push(conclusionReason);
  }
  return reasons.length > 0
    ? { ok: false, reasons, codes }
    : { ok: true, kind, questions: items.map((item) => item.text) };
};
export const researchPreflight = (issue: Issue, config: Pick<Config, "maxCriteria">): Preflight =>
  questionPreflight(
    "research",
    issue,
    config,
    RESEARCH_SECTIONS,
    "The 「结论」 section is already written. Research is taken only while it is empty or holds 「（做完后回填）」.",
  );
export const designPreflight = (issue: Issue, config: Pick<Config, "maxCriteria">): Preflight =>
  questionPreflight(
    "design",
    issue,
    config,
    DESIGN_SECTIONS,
    "The 「结论」 section is already written. A design work item is taken only while it is empty or holds one bracketed note.",
  );
export const preflight = (issue: Issue, config: PreflightConfig): Preflight => {
  if (config.research != null && issue.typeId === config.research.typeId)
    return researchPreflight(issue, config);
  if (config.design != null && issue.typeId === config.design.typeId)
    return designPreflight(issue, config);
  if (issue.description.trim() === "") return emptyDescription();
  const reasons: string[] = [];
  const codes: PreflightCode[] = [];
  const required =
    issue.typeId === config.featureTypeId
      ? FEATURE_SECTIONS
      : issue.typeId === config.bugTypeId
        ? BUG_SECTIONS
        : [];
  const missing = required.filter((name) => !C.hasHeadingSection(issue.description, name));
  if (missing.length > 0) {
    reasons.push(missingSectionsReason(missing));
    codes.push("missing_sections");
  }
  const parsed = C.parseCriteria(issue.description);
  if (parsed.length === 0) {
    reasons.push("There is no list of acceptance criteria (a list under a 「验收标准」 heading).");
    codes.push("missing_criteria");
    return { ok: false, reasons, codes };
  }
  if (parsed.length > config.maxCriteria) {
    codes.push("too_many_criteria");
    reasons.push(
      `It has ${parsed.length} criteria, more than one session can finish (at most ${config.maxCriteria}). Please split it.`,
    );
  }
  const { specs, reasons: bad } = criterionSpecs(
    parsed,
    (n) => `Criterion ${n}`,
    allowedCommands(config.verification),
    config.verification,
  );
  if (bad.length > 0) {
    codes.push("invalid_verify");
    reasons.push(...bad);
  }
  return reasons.length > 0 ? { ok: false, reasons, codes } : { ok: true, kind: "dev", specs };
};
export const preflightWithBodyGraph = (issue: Issue, config: PreflightConfig): Preflight => {
  const pre = preflight(issue, config);
  if (!config.graphFromIssueBody || (pre.ok && pre.kind !== "dev")) return pre;
  if (config.research != null && issue.typeId === config.research.typeId) return pre;
  if (config.design != null && issue.typeId === config.design.typeId) return pre;
  const graph = parsePlanGraph(issue.description, config.verification);
  if (!graph.found) return pre;
  if (!graph.ok) {
    const reasons = graph.reasons.map((r) => `执行图：${r}`);
    return pre.ok
      ? { ok: false, reasons, codes: ["invalid_verify"] }
      : {
          ok: false,
          reasons: [...pre.reasons, ...reasons],
          codes: [...new Set([...(pre.codes ?? []), "invalid_verify" as const])],
        };
  }
  return pre.ok && pre.kind === "dev"
    ? { ...pre, graphSpecs: graph.specs, graphSource: "issue_body" }
    : pre;
};
export const sendBackComment = (reasons: string[]): string =>
  `自动化暂时不能领取这张工单：\n${reasons.map((reason) => `- ${reason}`).join("\n")}\n\n补充后把它放回 Todo，自动化会重新检查。`;
export const FULL_FLOW_DOCS = ["Intent", "Spec", "Design", "Plan"] as const;
export const NEEDS_SPEC = "[Blocked:需规格]";
export type FullFlowRead =
  | { ok: true; docs: DocVersion[]; byName: Record<(typeof FULL_FLOW_DOCS)[number], DocVersion> }
  | { ok: false; reasons: string[] };
export const isFullFlow = (
  issue: Pick<Issue, "labelIds">,
  config: Pick<Config, "fullFlowLabelId">,
) => config.fullFlowLabelId !== null && issue.labelIds.includes(config.fullFlowLabelId);
const acceptedTitlesFor = (rawKey: string, name: string, projectKey?: string) => {
  const canonical = `[${rawKey}] ${name}`;
  const titles = new Set<string>([canonical, `[${shortProjectKey(rawKey)}] ${name}`]);
  if (projectKey) {
    const parsed = parseProjectIssueKey(projectKey, rawKey);
    if (parsed) {
      titles.add(`[${parsed.fullKey}] ${name}`);
      titles.add(`[${parsed.shortKey}] ${name}`);
    }
  }
  return { canonical, titles };
};
export const readFullFlowDocs = (
  issue: Pick<Issue, "key">,
  linked: IssueDocument[],
  projectKey?: string,
): FullFlowRead => {
  const reasons: string[] = [];
  const byName = {} as Record<(typeof FULL_FLOW_DOCS)[number], DocVersion>;
  for (const name of FULL_FLOW_DOCS) {
    const { canonical, titles } = acceptedTitlesFor(issue.key, name, projectKey);
    const found = linked.filter((d) => !d.archived && titles.has(d.title.trim()));
    if (found.length === 0)
      reasons.push(`The document 「${canonical}」 is not linked to the work item.`);
    else if (found.length > 1)
      reasons.push(`${found.length} documents are titled 「${canonical}」; keep one.`);
    else if (found[0]?.locked !== true)
      reasons.push(
        `The document 「${found[0]?.title.trim() ?? canonical}」 is not locked (not yet adopted).`,
      );
    else
      byName[name] = { id: found[0].id, title: found[0].title.trim(), version: found[0].version };
  }
  return reasons.length > 0
    ? { ok: false, reasons }
    : { ok: true, byName, docs: FULL_FLOW_DOCS.map((n) => byName[n]) };
};
export type FullFlowPreflight =
  | { ok: true; specs: C.CriterionSpec[]; docs: DocVersion[]; graphSpecs?: TaskNodeSpec[] }
  | { ok: false; reasons: string[] };
const marked = (reasons: string[]): string[] =>
  reasons.map((r, i) => (i === 0 ? `${NEEDS_SPEC} ${r}` : r));
type DocTracker = Pick<Tracker, "listIssueDocuments" | "getDocumentContent">;
export const fullFlowPreflight = async (
  issue: Issue,
  config: Pick<Config, "maxCriteria"> & Partial<Pick<Config, "verification">>,
  tracker: DocTracker,
  projectKey?: string,
): Promise<FullFlowPreflight> => {
  const read = readFullFlowDocs(issue, await tracker.listIssueDocuments(issue), projectKey);
  if (!read.ok) return { ok: false, reasons: marked(read.reasons) };
  const spec = await tracker.getDocumentContent(read.byName.Spec.id);
  const reasons: string[] = [];
  const parsed = C.parseCriteria(spec);
  if (parsed.length === 0)
    reasons.push(
      "The Spec has no list of acceptance criteria (a list under a 「验收标准」 heading).",
    );
  if (parsed.length > config.maxCriteria)
    reasons.push(
      `The Spec has ${parsed.length} criteria, more than one session can finish (at most ${config.maxCriteria}).`,
    );
  const { specs, reasons: bad } = criterionSpecs(
    parsed,
    (n) => `Spec criterion ${n}`,
    allowedCommands(config.verification),
    config.verification,
  );
  reasons.push(...bad);
  const graph = parsePlanGraph(
    await tracker.getDocumentContent(read.byName.Plan.id),
    config.verification,
  );
  let graphSpecs: TaskNodeSpec[] | undefined;
  if (graph.found) {
    if (!graph.ok) reasons.push(...graph.reasons);
    else graphSpecs = graph.specs;
  }
  return reasons.length > 0
    ? { ok: false, reasons: marked(reasons) }
    : { ok: true, specs, docs: read.docs, ...(graphSpecs !== undefined ? { graphSpecs } : {}) };
};
export const docChanges = (recorded: DocVersion[], linked: IssueDocument[]): string | undefined => {
  const changes: string[] = [];
  for (const doc of recorded) {
    const now = linked.find((d) => d.id === doc.id && !d.archived);
    if (!now) changes.push(`「${doc.title}」 is no longer linked`);
    else if (now.version !== doc.version)
      changes.push(`「${doc.title}」 went from version ${doc.version} to ${now.version}`);
    else if (!now.locked) changes.push(`「${doc.title}」 was unlocked`);
  }
  return changes.length === 0 ? undefined : changes.join("; ");
};
export const changedReason = (changes: string): string =>
  `${NEEDS_SPEC} 文档在运行中变了：${changes}。请确认是计划变更还是误改；确认后把文档重新锁定，再把工单放回 Todo，自动化会按新版本继续。`;
export class DocsChanged extends Error {}
export const readFullFlowTexts = async <N extends (typeof FULL_FLOW_DOCS)[number]>(
  recorded: DocVersion[],
  tracker: Pick<Tracker, "getDocumentContent">,
  names: readonly N[],
  recheck?: () => Promise<string | undefined>,
): Promise<Record<Lowercase<N>, string> | undefined> => {
  if (recorded.length === 0) return undefined;
  const out = {} as Record<Lowercase<N>, string>;
  for (const name of names) {
    const doc = recorded.find(
      (d) => /^\[[^\]]+\]\s+/.test(d.title.trim()) && d.title.trim().endsWith(`] ${name}`),
    );
    if (!doc) throw new Error(`the run has no recorded ${name}`);
    out[name.toLowerCase() as Lowercase<N>] = await tracker.getDocumentContent(doc.id);
  }
  const changes = await recheck?.();
  if (changes !== undefined) throw new DocsChanged(changes);
  return out;
};
export const ELIGIBLE: LoopCardEligibility = { ok: true, codes: [], summary: null };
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
export const ineligible = (
  codes: LoopEligibilityReasonCode[],
  phrases?: Partial<Record<LoopEligibilityReasonCode, string>>,
): LoopCardEligibility => {
  const unique = [...new Set(codes)];
  const named = unique
    .slice(0, 2)
    .map((c) => phrases?.[c] ?? PHRASES[c])
    .join("；");
  const summary = (unique.length > 2 ? `${named}等 ${unique.length} 项` : named).slice(0, 140);
  return { ok: false, codes: unique, summary };
};
export type EligibilityRules = {
  allowedTypeIds: readonly number[];
  parentIds: ReadonlySet<number>;
};
type RowBase = { id: number; typeId: number | null; subtaskCount: number | null };
export type EligibilityRow = RowBase & { typeName?: string | null };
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
  if (rules.parentIds.has(row.id) || (row.subtaskCount !== null && row.subtaskCount > 0))
    return ineligible(["has_subtasks"]);
  return undefined;
};
export type DeepConfig = Pick<Config, "maxCriteria" | "featureTypeId" | "bugTypeId"> &
  Partial<
    Pick<Config, "research" | "design" | "fullFlowLabelId" | "verification" | "graphFromIssueBody">
  > & {
    closedColumnIds: readonly number[];
  };
export const isFullFlowCard = (
  issue: Pick<Issue, "labelIds">,
  config: Pick<DeepConfig, "fullFlowLabelId">,
) => isFullFlow(issue, { fullFlowLabelId: config.fullFlowLabelId ?? null });
const DOC_PROBLEM = /is not linked|is not locked|; keep one/;
export const deepEligibility = async (
  issue: Issue,
  config: DeepConfig,
  tracker: Partial<DocTracker>,
): Promise<LoopCardEligibility> => {
  if (issue.subtaskCount === null || issue.subtaskCount > 0)
    return ineligible([issue.subtaskCount === null ? "unknown" : "has_subtasks"]);
  if (issue.blockerColumnIds === null) return ineligible(["unknown"]);
  const codes: LoopEligibilityReasonCode[] = [];
  if (issue.blockerColumnIds.some((c) => !config.closedColumnIds.includes(c)))
    codes.push("blocked_by_issue");
  if (isFullFlowCard(issue, config)) {
    if (!tracker.listIssueDocuments || !tracker.getDocumentContent) return ineligible(["unknown"]);
    const result = await fullFlowPreflight(issue, config, {
      listIssueDocuments: tracker.listIssueDocuments.bind(tracker),
      getDocumentContent: tracker.getDocumentContent.bind(tracker),
    });
    if (!result.ok) {
      codes.push("full_flow_docs");
      const docs = result.reasons.some((r) => DOC_PROBLEM.test(r));
      return ineligible(codes, {
        full_flow_docs: docs ? PHRASES.full_flow_docs : "Spec 验收标准或 Plan 执行图未通过预检",
      });
    }
    return codes.length > 0 ? ineligible(codes) : ELIGIBLE;
  }
  const small = preflightWithBodyGraph(issue, config);
  if (!small.ok) codes.push(...(small.codes?.length ? small.codes : (["unknown"] as const)));
  return codes.length > 0 ? ineligible(codes) : ELIGIBLE;
};
export type FollowupType = "Feature" | "Bug";
export type Followup = { type: FollowupType | null; title: string; body: string };
export type ResearchOutput = {
  summary: string | null;
  report: string | null;
  followups: Followup[];
};
export const MAX_SUMMARY = 600;
export const MAX_REPORT = 200_000;
export const MAX_FOLLOWUP_BODY = 40_000;
export const parseResearch = (text: string): ResearchOutput => ({
  summary: last(text, "summary"),
  report: last(text, "report"),
  followups: tagBlocks(text, "followup").map(({ attributes, body }) => {
    const type = attribute(attributes, "type");
    return {
      type: type === "Feature" || type === "Bug" ? type : null,
      title: (attribute(attributes, "title") ?? "").trim(),
      body,
    };
  }),
});
export type ResearchRules = Pick<Config, "maxCriteria" | "featureTypeId" | "bugTypeId"> & {
  maxFollowups: number;
};
const draftIssue = (title: string, description: string, typeId: number): Issue => ({
  id: 0,
  number: 0,
  key: "",
  title,
  description,
  priority: null,
  createdAt: "",
  columnId: 0,
  labelIds: [],
  typeId,
  subtaskCount: 0,
  blockerColumnIds: [],
  parentId: null,
});
export const checkResearch = (
  output: ResearchOutput,
  questions: string[],
  rules: ResearchRules,
): string[] => {
  const findings: string[] = [];
  if (output.summary === null) findings.push("There is no <summary>...</summary> block.");
  else if (output.summary === "") findings.push("The <summary> block is empty.");
  else {
    const len = [...output.summary].length;
    if (len > MAX_SUMMARY)
      findings.push(`The summary is ${len} characters long; it must be at most ${MAX_SUMMARY}.`);
  }
  if (output.report === null) findings.push("There is no <report>...</report> block.");
  else {
    const report = output.report;
    if (report.length > MAX_REPORT)
      findings.push(
        `The report is ${report.length} characters long; it must be at most ${MAX_REPORT}.`,
      );
    const unanswered = questions
      .map((_, i) => i + 1)
      .filter((n) => !C.hasHeadingMatching(report, new RegExp(`^#{1,6}\\s*问题\\s*${n}(?!\\d)`)));
    if (unanswered.length > 0)
      findings.push(
        `The report has no section for ${unanswered.map((n) => `「问题 ${n}」`).join(", ")}. Give each question its own heading, 「## 问题 N」.`,
      );
  }
  if (output.followups.length > rules.maxFollowups)
    findings.push(
      `There are ${output.followups.length} follow-up drafts; at most ${rules.maxFollowups} are allowed. Keep the ones that matter most.`,
    );
  const config: PreflightConfig = { ...rules, research: null, design: null };
  output.followups.forEach((draft, index) => {
    const label = `Follow-up ${index + 1}${draft.title === "" ? "" : ` ("${draft.title}")`}`;
    if (draft.type === null) findings.push(`${label} has no type="Feature" or type="Bug".`);
    if (draft.title === "") findings.push(`${label} has no title="...".`);
    if (draft.body.length > MAX_FOLLOWUP_BODY)
      findings.push(
        `${label} is ${draft.body.length} characters long; it must be at most ${MAX_FOLLOWUP_BODY}.`,
      );
    if (draft.type === null) return;
    const typeId = draft.type === "Feature" ? rules.featureTypeId : rules.bugTypeId;
    const pre = preflight(draftIssue(draft.title, draft.body, typeId), config);
    if (!pre.ok) for (const reason of pre.reasons) findings.push(`${label}: ${reason}`);
  });
  return findings;
};
export const checkDesign = (output: ResearchOutput): string[] => {
  if (output.report === null) return [];
  const findings: string[] = [];
  if (!C.hasHeadingMatching(output.report, C.headingNamePattern("备选方案对比")))
    findings.push(
      "The report has no section 「## 备选方案对比」 that compares at least two alternatives (what each is, what it costs, what it risks).",
    );
  if (!C.hasHeadingMatching(output.report, C.headingNamePattern("推荐")))
    findings.push(
      "The report has no section 「## 推荐」 that says which alternative to take and why.",
    );
  return findings;
};
export const replaceConclusion = (description: string, text: string): string => {
  const section = findSection(description, CONCLUSION);
  if (section === undefined) {
    const sep = description === "" ? "" : description.endsWith("\n") ? "\n" : "\n\n";
    return `${description}${sep}## ${CONCLUSION}\n\n${text.trim()}\n`;
  }
  const lines = description.split("\n");
  const before = lines.slice(0, section.heading + 1).join("\n");
  const after = lines.slice(section.end).join("\n");
  return section.end < lines.length
    ? `${before}\n\n${text.trim()}\n\n${after}`
    : `${before}\n\n${text.trim()}\n`;
};
