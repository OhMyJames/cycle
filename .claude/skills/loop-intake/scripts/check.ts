#!/usr/bin/env bun
// 写单检查：格式用 Loop 自己的 preflight / parsePlanGraph 判，
// 写虚检查在目标仓库最新 main 的临时 worktree 里跑每条验收命令和每个节点的 verify，通过与否用 Loop 的 verifyOutcome 判。
// 只读：不碰使用者的工作区，不调 itsaplan。
// 分两档：small = 正文是交给 Loop 规划加工的初稿，涉及面和验收标准可以不写；large = 正文（v5 人话）+ Intent/Spec/Design/Plan 四份文档（完整流程）。
// 两档的人话检查一样严：人要读的部分先让产品和运营看得懂。
//
// 草稿 json：{tier?: "small"|"large", docs?: {intent,spec,design,plan}, project, type, title, description, confirmedSha256}
// 用法：bun check.ts --draft <draft.json> [--projects <projects.json>，缺省读环境变量 INTAKE_PROJECTS，再缺省读 skill 目录下的 projects.json] [--no-run] [--out <report.json>]
// 退出码：0 ok；2 needs_human（有 unverified，没有 fake）；1 rejected；3 用法、配置错误或脚本自身出错。

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

type Verification = {
  install?: string[];
  gate: string[][];
  allow: { argv: string[]; rest: string; evidence?: string }[];
  guide?: string;
};
type ExecResult = { code: number; output: string; timedOut: boolean };
type LoopApi = {
  preflight: (
    issue: unknown,
    config: Record<string, unknown>,
  ) => { ok: boolean; reasons?: string[]; codes?: string[] };
  parsePlanGraph: (
    md: string,
    v?: Verification,
  ) =>
    | { found: false }
    | { found: true; ok: true; specs: Node[] }
    | { found: true; ok: false; reasons: string[] };
  parseCriteria: (md: string) => { text: string; commands: string[] }[];
  parseVerify: (cmd: string, v?: Verification) => string[] | undefined;
  fullFlowPreflight: (
    issue: unknown,
    config: Record<string, unknown>,
    tracker: {
      listIssueDocuments: (i: unknown) => Promise<unknown[]>;
      getDocumentContent: (id: number) => Promise<string>;
    },
  ) => Promise<{ ok: boolean; reasons?: string[] }>;
  verifyOutcome: (argv: string[], r: ExecResult, v?: Verification) => { failed: boolean; note: string };
  VerificationSchema: { parse: (x: unknown) => Verification };
  /** 和 Loop 一样的环境白名单：验收命令只拿到 HOME、PATH 等，不继承调用者的其他变量。 */
  verifyEnv: (source: Record<string, string | undefined>) => Record<string, string>;
  /** git 克隆和 fetch 用：在白名单上加 SSH_AUTH_SOCK、GH_TOKEN 等取代码所需的变量。 */
  deliverEnv: (source: Record<string, string | undefined>) => Record<string, string>;
};
type Node = { id: string; title: string; goal: string; dependsOn: string[]; role?: string; verify: string[] };
type Docs = { intent: string; spec: string; design: string; plan: string };
type Draft = {
  /** 缺省按 small。large 必须带 docs。 */
  tier?: "small" | "large";
  docs?: Docs;
  project: string;
  type: "feature" | "bug";
  title: string;
  priority?: string;
  description: string;
  confirmedSha256: string;
};
/** repoUrl 和 repoRoot 二选一：给 repoUrl 就克隆到临时目录（不依赖本机已有副本），给 repoRoot 就用本机副本。 */
type Project = {
  name: string;
  projectKey: string;
  repoUrl?: string;
  repoRoot?: string;
  /** settingsFile 和 settings 二选一：本机给文件路径；云端从 gateway 的 Project 取到后直接内嵌。 */
  settingsFile?: string;
  settings?: unknown;
  baseRef?: string;
  /** 验收命令额外需要的环境变量（如 UV_*），由本机使用者显式写在 projects.json 里；不继承调用者的环境。 */
  env?: Record<string, string>;
};
type Verdict = "red" | "fake" | "unverified";
type Unit = { n?: number; node?: string; commands: string[] };
type Result = Unit & { verdict: Verdict; rule: "R1" | "R2" | "R3" | "R4"; note: string };

/** 默认用本仓库的 Loop：skill 在 <repo>/.claude/skills/loop-intake，Loop 在 <repo>/cloud/loop/src。 */
const DEFAULT_LOOP_SRC = resolve(import.meta.dir, "../../../../cloud/loop/src");
export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** 确认的是整份草稿：small 就是正文；large 还包括四份文档。 */
export const draftSha256 = (d: { tier?: string; description: string; docs?: Docs }): string =>
  d.tier === "large" ? sha256(JSON.stringify({ description: d.description, docs: d.docs })) : sha256(d.description);
const words = (cmd: string): string[] => cmd.trim().split(/\s+/);
const sameWords = (a: string[], b: string[]): boolean => a.length === b.length && a.every((w, i) => w === b[i]);
const clip = (text: string, max = 200): string => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `…${one.slice(one.length - max + 1)}`;
};
const tailLines = (text: string, n = 20): string => text.split("\n").slice(-n).join("\n");

const arg = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
};
const flag = (name: string): boolean => process.argv.includes(name);

const readJson = (path: string, what: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return fail(`读不了${what}（${path}）：${error instanceof Error ? error.message : String(error)}`);
  }
};

/** 配置或用法错误：命令行入口以退出码 3 结束，作为库调用时抛给调用方。 */
export class ConfigError extends Error {}
const fail = (message: string): never => {
  throw new ConfigError(message);
};

const loadLoop = async (loopSrc: string): Promise<LoopApi> => {
  const at = (file: string) => import(join(loopSrc, file));
  const [pre, graph, criteria, rules, envMod] = await Promise.all([
    at("preflight.ts"),
    at("graph.ts"),
    at("criteria.ts"),
    at("verify-rules.ts"),
    at("env.ts"),
  ]);
  return {
    preflight: pre.preflight,
    parsePlanGraph: graph.parsePlanGraph,
    parseCriteria: criteria.parseCriteria,
    parseVerify: criteria.parseVerify,
    fullFlowPreflight: pre.fullFlowPreflight,
    verifyOutcome: criteria.verifyOutcome,
    VerificationSchema: rules.VerificationSchema,
    verifyEnv: envMod.verifyEnv,
    deliverEnv: envMod.deliverEnv,
  };
};

/** Run argv with no shell. ENOENT and the like come back as `spawnError`. */
const run = async (
  argv: string[],
  cwd: string,
  timeoutMs: number,
  env: Record<string, string>,
): Promise<ExecResult & { spawnError?: string }> => {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", env });
  } catch (error) {
    return { code: -1, output: "", timedOut: false, spawnError: error instanceof Error ? error.message : String(error) };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { code, output: `${out}${err}`, timedOut };
};

/** R4: the environment failed before any test was judged. */
const cannotRun = (argv: string[], r: ExecResult & { spawnError?: string }): string | undefined => {
  if (r.spawnError !== undefined) return `启动失败：${r.spawnError}`;
  if (r.timedOut) return "超时";
  if (r.code === 127) return "找不到可执行文件";
  const pytest = argv.some((w) => w === "pytest" || w.endsWith("/pytest"));
  if (pytest && (r.code === 2 || r.code === 3)) return `pytest 退出码 ${r.code}（中断或内部错误）`;
  if (r.output.includes("ImportError while loading conftest")) return "conftest 导入失败";
  return undefined;
};

// —— 人话检查：人读的部分不许有代码痕迹，每节条数、字数在上限内 ——
const TRACES: [string, RegExp][] = [
  ["反引号", /`/],
  ["路径", /(?=[^\s]*[A-Za-z])[\w.-]+\/[\w./-]+/],
  ["文件名", /\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|py|md|json|yml|yaml|toml|sql|css|vue|sh|go|rs)\b/],
  ["标识符", /\b[a-z]+[A-Z]\w*\b|\b[A-Za-z]+_\w+\b|\b\w+\(\)|\b[A-Z][a-z]+[A-Z][a-z]\w*\b/],
  ["提交号", /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/],
  ["编号", /\b[DNJRGA]\d+(?:\.\d+)?\b/],
  ["工单号", /\b[A-Z]{2,6}-\d+\b/],
];
/** allowIssueKeys：「依赖与待决」里写工单号是正当内容。 */
const traces = (text: string, allowIssueKeys = false): string[] =>
  TRACES.filter(([name, re]) => !(allowIssueKeys && name === "工单号") && re.test(text)).map(([name]) => name);
const PROVENANCE = /[（(](?:实测|线上|用户反馈|代码现状|账本决定)[）)]\s*$/;
const VERIFY_TAIL = /\s*验证：`[^`\n]+`(?:[；;，,、]\s*`[^`\n]+`)*\s*$/;
const FIRST_MAX = 80;
const ITEM_MAX = 120;
const CRITERION_MAX = 160;
const LIST_ITEM = /^\s*(?:[-*]|\d+[.、)])\s+(.*\S)\s*$/;

type Sec = { name: string; lines: string[] };
export const splitSections = (md: string): { intro: string; sections: Sec[] } => {
  const sections: Sec[] = [];
  const intro: string[] = [];
  let fence = false;
  for (const line of md.split("\n")) {
    if (/^\s*```/.test(line)) fence = !fence;
    const h = fence ? null : /^##\s+(.+?)\s*$/.exec(line);
    if (h) sections.push({ name: h[1] as string, lines: [] });
    else (sections.at(-1)?.lines ?? intro).push(line);
  }
  return { intro: intro.join("\n").trim(), sections };
};
const itemsOf = (s: Sec): string[] => s.lines.map((l) => LIST_ITEM.exec(l)?.[1]).filter((x): x is string => x !== undefined);
const countLines = (s: Sec): number => s.lines.filter((l) => l.trim() !== "").length;
const chars = (t: string): number => t.replace(/\s+/g, "").length;

type Rule = {
  name: string;
  /** 节名可以带后缀，如「合并后由人验收(不进 Loop)」。 */
  prefix?: boolean;
  min: number;
  max: number;
  optional?: boolean;
  /** 列表条目末尾要带出处。 */
  provenance?: boolean;
  /** 验收标准：每条末尾「验证：`命令`」，前半句查人话。 */
  criteria?: boolean;
  /** 给 agent 的节：只数行数，不查人话。 */
  plainLines?: boolean;
  /** 段落或列表都行，逐行查人话，不数条数。 */
  prose?: boolean;
  allowIssueKeys?: boolean;
  /** 不查人话，只要求提到这些词（大档的文档清单）。 */
  mentions?: string[];
  /** 至少命中一个（大档的档位判定）。 */
  anyOf?: RegExp;
};
// 小档：照 cycle-workflow 和 CYC「Feature」模板的节名与顺序。
const SMALL_RULES: Rule[] = [
  { name: "背景与证据", min: 2, max: 4, provenance: true },
  { name: "范围", min: 1, max: 5 },
  { name: "非目标", min: 1, max: 4 },
  { name: "涉及面", min: 1, max: 5, plainLines: true, optional: true },
  { name: "验收标准", min: 1, max: 99, criteria: true, optional: true },
  { name: "合并后由人验收", prefix: true, min: 1, max: 5, optional: true },
  { name: "依赖与待决", min: 0, max: 0, optional: true, prose: true, allowIssueKeys: true },
];
// 大档正文：照 CYC「Feature（完整流程）」模板，概述用人话。
const LARGE_RULES: Rule[] = [
  { name: "概述", min: 0, max: 0, prose: true },
  { name: "档位判定", min: 0, max: 0, prose: true, anyOf: /协议|模块|交互|流程规则|门禁/ },
  { name: "文档清单", min: 0, max: 0, mentions: ["Intent", "Spec", "Design", "Plan"] },
  { name: "依赖与待决", min: 0, max: 0, optional: true, prose: true, allowIssueKeys: true },
];
const NO_GRAPH = /^(?:执行图|Task Graph)$/i;
const HAS_CRITERIA = /^##\s*验收标准\s*$/m;
const matches = (r: Rule, name: string): boolean => (r.prefix ? name.startsWith(r.name) : name === r.name);
const textLines = (s: Sec): string[] =>
  s.lines.map((l) => (LIST_ITEM.exec(l)?.[1] ?? l).trim()).filter((l) => l !== "");

/** 人话文本：首段 + 各节条目（验收的验证命令、涉及面、文档清单不算）。 */
export const humanCheck = (md: string, tier: "small" | "large", bug: boolean, maxCriteria: number): string[] => {
  const out: string[] = [];
  const { intro, sections } = splitSections(md);
  if (sections.some((s) => NO_GRAPH.test(s.name)))
    out.push(tier === "small" ? "小档不写「## 执行图」：Loop 自己判断要不要拆" : "正文里不写「## 执行图」，执行图放在 Plan 文档");
  const noTrace = (where: string, text: string, allowIssueKeys = false) => {
    const t = traces(text, allowIssueKeys);
    if (t.length > 0) out.push(`${where}有代码痕迹（${t.join("、")}）：${clipText(text)}`);
  };
  if (bug) {
    for (const s of sections.filter((x) => ["现象", "预期与实际"].includes(x.name))) noTrace(`「${s.name}」`, s.lines.join("\n"));
    return out;
  }
  if (tier === "small") {
    if (intro === "") out.push("缺首段（一句话说谁、在哪、做完后能怎样）");
    else {
      if (chars(intro) > FIRST_MAX) out.push(`首段 ${chars(intro)} 字，最多 ${FIRST_MAX} 字`);
      if ((intro.match(/[。！？!?]/g)?.length ?? 0) > 2) out.push("首段最多 2 句");
      noTrace("首段", intro);
    }
  } else if (intro !== "") out.push("大档正文从「## 概述」开始，前面不写别的");
  const rules = tier === "small" ? SMALL_RULES : LARGE_RULES;
  for (const s of sections) if (!rules.some((r) => matches(r, s.name))) out.push(`多了「## ${s.name}」：骨架里没有这一节`);
  let last = -1;
  for (const r of rules) {
    const s = sections.find((x) => matches(r, x.name));
    if (s === undefined) {
      if (!r.optional) out.push(`缺「## ${r.name}」`);
      continue;
    }
    const at = sections.indexOf(s);
    if (at < last) out.push(`「## ${r.name}」顺序不对：要按 ${rules.map((x) => x.name).join("、")} 排`);
    last = Math.max(last, at);
    if (r.plainLines) {
      const n = countLines(s);
      if (n < r.min || n > r.max) out.push(`「${r.name}」${n} 行，要 ${r.min}–${r.max} 行（写不下说明这张单不是小档）`);
      continue;
    }
    if (r.mentions) {
      const body = s.lines.join("\n");
      const missing = r.mentions.filter((m) => !body.includes(m));
      if (missing.length > 0) out.push(`「${r.name}」没列出 ${missing.join("、")}`);
      continue;
    }
    if (r.prose) {
      const lines = textLines(s);
      if (!r.optional && lines.length === 0) out.push(`「${r.name}」是空的`);
      if (r.anyOf && lines.length > 0 && !r.anyOf.test(lines.join(""))) out.push(`「${r.name}」要写明命中了哪一条：涉及协议 / 跨两个以上模块 / UI 交互变化 / 改 Loop 流程规则或 CI 门禁`);
      lines.forEach((line, i) => {
        if (chars(line) > ITEM_MAX) out.push(`「${r.name}」第 ${i + 1} 行 ${chars(line)} 字，最多 ${ITEM_MAX} 字`);
        noTrace(`「${r.name}」第 ${i + 1} 行`, line, r.allowIssueKeys);
      });
      continue;
    }
    const items = itemsOf(s);
    const max = r.criteria ? maxCriteria : r.max;
    if (items.length < r.min || items.length > max) out.push(`「${r.name}」${items.length} 条，要 ${r.min}–${max} 条`);
    if (s.lines.some((l) => l.trim() !== "" && !LIST_ITEM.test(l) && !/^\s{2,}\S/.test(l)))
      out.push(`「${r.name}」里有不是列表条目的行`);
    items.forEach((raw, i) => {
      const where = `「${r.name}」第 ${i + 1} 条`;
      let text = raw;
      if (r.criteria) {
        if (!VERIFY_TAIL.test(raw)) out.push(`${where}末尾要写「验证：\`命令\`」`);
        text = raw.replace(VERIFY_TAIL, "");
      }
      if (r.provenance) {
        if (!PROVENANCE.test(raw)) out.push(`${where}末尾缺出处（实测 / 线上 / 用户反馈 / 代码现状 / 账本决定）`);
        text = raw.replace(PROVENANCE, "");
      }
      const limit = r.criteria ? CRITERION_MAX : ITEM_MAX;
      if (chars(text) > limit) out.push(`${where} ${chars(text)} 字，最多 ${limit} 字`);
      noTrace(where, text, r.allowIssueKeys);
    });
  }
  return out;
};
const clipText = (t: string): string => (t.length <= 40 ? t : `${t.slice(0, 40)}…`);

/** 大档文档：Intent 全文是人话；Spec 的验收文字是人话；Plan 节点标题是人话。 */
export const docsHumanCheck = (docs: Docs, nodes: Node[], criteriaTexts: string[]): string[] => {
  const out: string[] = [];
  const t = traces(docs.intent);
  if (t.length > 0) out.push(`Intent 有代码痕迹（${t.join("、")}）`);
  if (!/[一-鿿]/.test(docs.intent)) out.push("Intent 要用中文人话写");
  criteriaTexts.forEach((raw, i) => {
    const text = raw.replace(VERIFY_TAIL, "");
    const tt = traces(text);
    if (tt.length > 0) out.push(`Spec 验收第 ${i + 1} 条有代码痕迹（${tt.join("、")}）：${clipText(text)}`);
    if (!/[一-鿿]/.test(text)) out.push(`Spec 验收第 ${i + 1} 条要用中文人话写`);
  });
  for (const n of nodes) {
    const tt = traces(n.title);
    if (tt.length > 0) out.push(`Plan 节点 ${n.id} 的标题有代码痕迹（${tt.join("、")}）`);
    if (chars(n.title) > 40) out.push(`Plan 节点 ${n.id} 的标题 ${chars(n.title)} 字，最多 40 字`);
    if (!/[一-鿿]/.test(n.title)) out.push(`Plan 节点 ${n.id} 的标题要用中文人话写`);
    if (n.title.trim() === n.id) out.push(`Plan 节点 ${n.id} 的标题不能等于 id`);
  }
  return out;
};

export type Report = {
  project: string;
  tier: "small" | "large";
  mainSha: string | null;
  at: string;
  format: { ok: boolean; reasons: string[] };
  results: Result[];
  uncovered: number[];
  decision: "ok" | "needs_human" | "rejected";
  checkSection: string;
  finalDescription: string | null;
  finalSha256: string | null;
};

export const check = async (draft: Draft, projectsPath: string, runCommands: boolean): Promise<Report> => {
  const cfg = readJson(projectsPath, "项目配置") as { loopSrc?: string; projects: Project[] };
  if (!Array.isArray(cfg.projects)) return fail(`项目配置 ${projectsPath} 缺 projects 数组`);
  const project = cfg.projects.find((p) => p.name === draft.project);
  if (project === undefined) return fail(`映射表里没有项目 ${draft.project}`);
  if (project.projectKey.startsWith("<")) return fail(`项目 ${project.name} 的 projectKey 还没填`);
  const base = dirname(resolve(projectsPath));
  if (project.repoUrl === undefined && project.repoRoot === undefined)
    return fail(`项目 ${project.name} 要给 repoUrl 或 repoRoot`);
  const loopSrc = process.env.LOOP_SRC ?? (cfg.loopSrc === undefined ? DEFAULT_LOOP_SRC : resolve(base, cfg.loopSrc));
  const loop = await loadLoop(loopSrc);
  // 只读 settings 里这几项；planKey、token 不在 settings 里，也不读别的文件。
  if ((project.settingsFile === undefined) === (project.settings === undefined))
    return fail(`项目 ${project.name} 要给 settingsFile 或 settings，二选一`);
  const settings = (
    project.settings ?? readJson(resolve(base, project.settingsFile as string), `项目 ${project.name} 的 settings`)
  ) as {
    verification?: unknown;
    maxCriteria?: number;
    tuning?: { commandTimeoutMinutes?: number };
  };
  let v: Verification | undefined;
  try {
    v = settings.verification === undefined ? undefined : loop.VerificationSchema.parse(settings.verification);
  } catch (error) {
    return fail(`项目 ${project.name} 的 settings.verification 不合 Loop 现在的格式：${error instanceof Error ? error.message : String(error)}`);
  }
  const timeoutMs = (settings.tuning?.commandTimeoutMinutes ?? 20) * 60_000;
  const reasons: string[] = [];

  const tier = draft.tier ?? "small";
  const bug = draft.type === "bug";
  const maxCriteria = settings.maxCriteria ?? 12;

  // 确认关
  if (draftSha256({ ...draft, tier }) !== draft.confirmedSha256)
    reasons.push("草稿和负责人确认的那一版对不上（sha256 不等），要重新确认");
  if (/^#{1,6}\s*写单检查/m.test(draft.description)) reasons.push("「写单检查」节由 skill 追加，草稿里不能自带");

  // 档位：small 的规格在正文；large 的规格在 Spec 文档，执行图在 Plan 文档
  const typeId = bug ? 2 : 1;
  let specMd = draft.description;
  let planMd: string | undefined;
  if (tier === "large") {
    const d = draft.docs;
    if (d === undefined || [d.intent, d.spec, d.design, d.plan].some((x) => typeof x !== "string" || x.trim() === ""))
      reasons.push("大档要带齐 Intent、Spec、Design、Plan 四份文档，且都不为空");
    else {
      specMd = d.spec;
      planMd = d.plan;
      if (bug) reasons.push("大档 Bug 暂不支持，先和负责人确认写法");
      // Spec 过 Loop 的完整流程预检（文档按 [KEY] 名称 挂好、已锁定的样子造一个）
      const titled = (["Intent", "Spec", "Design", "Plan"] as const).map((name, i) => ({
        id: i + 1,
        title: `[CHK-0] ${name}`,
        version: 1,
        locked: true,
        archived: false,
        text: d[name.toLowerCase() as keyof Docs],
      }));
      const full = await loop.fullFlowPreflight(
        { id: 0, number: 0, key: "CHK-0", title: draft.title, typeId, description: draft.description, labelIds: [] },
        { maxCriteria, verification: v },
        {
          listIssueDocuments: async () => titled.map(({ text: _t, ...doc }) => doc),
          getDocumentContent: async (id: number) => titled.find((x) => x.id === id)?.text ?? "",
        },
      );
      if (!full.ok) reasons.push(...(full.reasons ?? []).map((r) => `完整流程预检：${r.replace(/^\[Blocked:需规格\]\s*/, "")}`));
    }
  } else if (HAS_CRITERIA.test(draft.description)) {
    // small 写了验收：照旧过 Loop 的预检，验收再在 main 上跑。没写验收的初稿交给 Loop 规划补，它会自己过预检。
    const p = loop.preflight(
      { id: 0, number: 0, title: draft.title, typeId, description: draft.description, labelIds: [] },
      { maxCriteria, featureTypeId: 1, bugTypeId: 2, verification: v },
    );
    if (!p.ok) reasons.push(...(p.reasons ?? []).map((r) => `预检：${r}`));
  }
  if (tier === "small" && /^#{1,6}\s*(?:执行图|Task Graph)/im.test(draft.description))
    reasons.push("小档不写「## 执行图」：Loop 自己判断要不要拆");

  // 执行图：只有大档有，在 Plan 里；用 Loop 的 parsePlanGraph 读
  let nodes: Node[] = [];
  if (planMd !== undefined) {
    const graph = loop.parsePlanGraph(planMd, v);
    if (!graph.found) reasons.push("Plan 里缺「## 执行图」一节");
    else if (!graph.ok) reasons.push(...graph.reasons.map((r) => `执行图：${r}`));
    else nodes = graph.specs;
  }

  // 人话检查
  const criteria = loop.parseCriteria(specMd);
  reasons.push(...humanCheck(draft.description, tier, bug, maxCriteria));
  if (tier === "large" && draft.docs !== undefined)
    reasons.push(...docsHumanCheck(draft.docs, nodes, criteria.map((c) => c.text)));

  // 单位：验收第 n 条、节点 <id>
  const units: Unit[] = [
    ...criteria.map((c, i) => ({ n: i + 1, commands: c.commands })),
    ...nodes.filter((s) => s.verify.length > 0).map((s) => ({ node: s.id, commands: s.verify })),
  ];
  // 只提示，不拦
  const nodeCommands = new Set(nodes.flatMap((s) => s.verify.map((c) => words(c).join(" "))));
  const uncovered = (tier === "small" ? [] : criteria)
    .map((c, i) => ({ n: i + 1, covered: c.commands.some((cmd) => nodeCommands.has(words(cmd).join(" "))) }))
    .filter((x) => !x.covered)
    .map((x) => x.n);

  const formatOk = reasons.length === 0;
  const results: Result[] = [];
  let mainSha: string | null = null;
  const gates = (v?.gate ?? [["bun", "run", "check"]]) as string[][];

  // R1 不用跑
  const pending: Unit[] = [];
  for (const u of units) {
    if (u.commands.some((c) => gates.some((g) => sameWords(words(c), g))))
      results.push({ ...u, verdict: "fake", rule: "R1", note: "用的是整体门禁命令，改前改后都会过" });
    else pending.push(u);
  }

  if (formatOk && runCommands && pending.length > 0) {
    const verifyEnv = { ...loop.verifyEnv(process.env), ...(project.env ?? {}) };
    const env = await prepare(project, v, timeoutMs, { git: loop.deliverEnv(process.env), verify: verifyEnv });
    mainSha = env.sha;
    try {
      const memo = new Map<string, { failed: boolean; note: string; cannot?: string }>();
      for (const u of pending) {
        const outcomes: { failed: boolean; note: string; cannot?: string }[] = [];
        for (const cmd of u.commands) {
          const key = words(cmd).join(" ");
          let o = memo.get(key);
          if (o === undefined) {
            if (env.error !== undefined) o = { failed: true, note: "", cannot: env.error };
            else {
              const argv = loop.parseVerify(cmd, v);
              if (argv === undefined) o = { failed: true, note: "", cannot: "命令不在白名单（预检应已拦下）" };
              else {
                const r = await run(argv, env.dir as string, timeoutMs, verifyEnv);
                const cannot = cannotRun(argv, r);
                const judged = cannot === undefined ? loop.verifyOutcome(argv, r, v) : { failed: true, note: "" };
                o = {
                  ...judged,
                  note: cannot ?? (judged.note.trim() || summary(r)),
                  ...(cannot === undefined ? {} : { cannot: `${cannot}；输出末尾：${clip(tailLines(r.output), 300)}` }),
                };
              }
            }
            memo.set(key, o);
          }
          outcomes.push(o);
        }
        const cannot = outcomes.find((o) => o.cannot !== undefined);
        if (cannot !== undefined)
          results.push({ ...u, verdict: "unverified", rule: "R4", note: (cannot.cannot as string).slice(0, 400) });
        else if (outcomes.every((o) => !o.failed))
          results.push({ ...u, verdict: "fake", rule: "R2", note: clip(`main 上已经通过：${outcomes.map((o) => o.note).join("; ")}`) });
        else results.push({ ...u, verdict: "red", rule: "R3", note: clip(outcomes.filter((o) => o.failed).map((o) => o.note).join("; ")) });
      }
    } finally {
      env.cleanup();
    }
  } else if (formatOk && !runCommands) {
    for (const u of pending) results.push({ ...u, verdict: "unverified", rule: "R4", note: "--no-run：没有跑" });
  }

  const order = (r: Result) => (r.n !== undefined ? r.n : 1000 + units.findIndex((u) => u.node === r.node));
  results.sort((a, b) => order(a) - order(b));
  const decision: Report["decision"] =
    !formatOk || results.some((r) => r.verdict === "fake")
      ? "rejected"
      : results.some((r) => r.verdict === "unverified")
        ? "needs_human"
        : "ok";
  const at = new Date().toISOString();
  const label = (r: Result) => (r.n !== undefined ? `第 ${r.n} 条` : `节点 ${r.node}`);
  const word: Record<Verdict, string> = { red: "红", fake: "写虚", unverified: "未验证" };
  const checkSection = [
    "## 写单检查",
    `- main @ ${mainSha ?? "（未跑）"}，${at}`,
    ...results.map((r) => `- ${label(r)}：${word[r.verdict]}（${clip(r.note, 120)}）`),
  ].join("\n");
  const finalDescription = decision === "rejected" ? null : `${draft.description.replace(/\s+$/, "")}\n\n${checkSection}\n`;
  return {
    project: project.name,
    tier,
    mainSha,
    at,
    format: { ok: formatOk, reasons },
    results,
    uncovered,
    decision,
    checkSection,
    finalDescription,
    finalSha256: finalDescription === null ? null : sha256(finalDescription),
  };
};

const summary = (r: ExecResult): string => {
  const lines = r.output.trim().split("\n").filter((l) => l.trim() !== "");
  return `退出码 ${r.code}；${lines.at(-1) ?? ""}`;
};

/** 关掉 git 钩子和 fsmonitor：目标仓库自己装的钩子不该在检查时跑。凭证相关的设置不动，克隆照常走使用者的凭证。 */
const GIT_NO_HOOKS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/** 临时 worktree，detached 在 origin/main。使用者的工作区、分支、stash 都不碰。有 repoUrl 时先克隆到临时目录。 */
const prepare = async (
  project: Project,
  v: Verification | undefined,
  timeoutMs: number,
  envs: { git: Record<string, string>; verify: Record<string, string> },
): Promise<{ dir?: string; sha: string | null; error?: string; cleanup: () => void }> => {
  const baseRef = project.baseRef ?? "origin/main";
  const slash = baseRef.indexOf("/");
  if (slash <= 0 || slash === baseRef.length - 1) return { sha: null, error: `baseRef 要写成 <remote>/<分支>：${baseRef}`, cleanup: () => {} };
  const [remote, branch] = [baseRef.slice(0, slash), baseRef.slice(slash + 1)];
  const tmp = mkdtempSync(join(tmpdir(), "loop-intake-"));
  const dir = join(tmp, "wt");
  let repo = project.repoRoot as string;
  const cloned = project.repoUrl !== undefined;
  const cleanup = () => {
    Bun.spawnSync(["git", ...GIT_NO_HOOKS, "-C", repo, "worktree", "remove", "--force", dir], { env: envs.git });
    Bun.spawnSync(["git", ...GIT_NO_HOOKS, "-C", repo, "worktree", "prune"], { env: envs.git });
    rmSync(tmp, { recursive: true, force: true });
  };
  if (cloned) {
    repo = join(tmp, "repo");
    const c = await run(["git", ...GIT_NO_HOOKS, "clone", "--quiet", "--no-checkout", project.repoUrl as string, repo], tmp, 600_000, envs.git);
    if (c.code !== 0) {
      rmSync(tmp, { recursive: true, force: true });
      return { sha: null, error: `git clone 失败：${clip(c.output)}`, cleanup: () => {} };
    }
  }
  const fetched = await run(["git", ...GIT_NO_HOOKS, "-C", repo, "fetch", "--quiet", remote, branch], repo, 120_000, envs.git);
  if (fetched.code !== 0) {
    cleanup();
    return { sha: null, error: `git fetch 失败：${clip(fetched.output)}`, cleanup: () => {} };
  }
  const shaRun = await run(["git", ...GIT_NO_HOOKS, "-C", repo, "rev-parse", "--short", baseRef], repo, 10_000, envs.git);
  const sha = shaRun.output.trim() || null;
  const added = await run(["git", ...GIT_NO_HOOKS, "-C", repo, "worktree", "add", "--quiet", "--detach", dir, baseRef], repo, 60_000, envs.git);
  if (added.code !== 0) {
    cleanup();
    return { sha, error: `建 worktree 失败：${clip(added.output)}`, cleanup: () => {} };
  }
  const install = v === undefined ? ["bun", "install"] : v.install;
  if (install !== undefined) {
    const r = await run(install, dir, timeoutMs, envs.verify);
    if (r.code !== 0 || r.timedOut || r.spawnError !== undefined)
      return { dir, sha, error: `装依赖失败（${install.join(" ")}）：${clip(r.spawnError ?? tailLines(r.output, 5))}`, cleanup };
  }
  return { dir, sha, cleanup };
};

const main = async (): Promise<number> => {
  const draftPath = arg("--draft") ?? fail("用法：bun check.ts --draft <draft.json> [--projects <projects.json>] [--no-run] [--out <report.json>]");
  const projectsPath = arg("--projects") ?? process.env.INTAKE_PROJECTS ?? join(dirname(import.meta.dir), "projects.json");
  const draft = readJson(draftPath, "草稿") as Draft;
  const report = await check(draft, projectsPath, !flag("--no-run"));
  const text = JSON.stringify(report, null, 2);
  const out = arg("--out");
  if (out !== undefined) writeFileSync(out, text);
  console.log(text);
  return report.decision === "ok" ? 0 : report.decision === "needs_human" ? 2 : 1;
};

if (import.meta.main) {
  let code: number;
  try {
    code = await main();
  } catch (error) {
    // 退出码 1 只表示「草稿被拒」；脚本自身出错不能混进去。
    console.error(error instanceof ConfigError ? error.message : `check.ts 自身出错：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    code = 3;
  }
  process.exit(code);
}
