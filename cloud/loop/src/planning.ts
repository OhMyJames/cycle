import { createHash } from "node:crypto";
import { posix } from "node:path";
import { suites } from "../../../scripts/integration-suites.ts";
import { parseCriteria, parseVerify } from "./criteria.ts";
import { attribute, last, tagBlocks } from "./parse/blocks.ts";
import { findSection, type PreflightConfig, preflight } from "./preflight.ts";
import type { PlanMemory } from "./store.ts";
import * as T from "./types.ts";

export const CATEGORIES = ["能做", "要问", "要拆", "不适合"] as const;
export type Category = (typeof CATEGORIES)[number];
export const PRIORITIES = [
  "urgent",
  "high",
  "medium",
  "low",
] as const satisfies readonly T.Priority[];
const SHAPED: readonly Category[] = ["能做", "要拆"];
export const MAX_BODY = 20_000;
const sha256 = (t: string): string => createHash("sha256").update(t).digest("hex");
export const bodyHash = (title: string, description: string): string => {
  const clean = description
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""));
  return sha256(JSON.stringify([title.trim(), clean.filter(Boolean).join("\n")]));
};
export const latestCommentAt = (comments: T.IssueComment[]): string | null =>
  comments.reduce<string | null>((m, c) => (m === null || c.createdAt > m ? c.createdAt : m), null);
export const backlogFingerprint = (
  backlog: T.Issue[],
  latest: Record<string, string | null>,
): string => {
  const entries = backlog.map((i) => [
    i.key,
    bodyHash(i.title, i.description),
    [...i.labelIds].sort((a, b) => a - b),
    latest[i.key] ?? null,
  ]);
  return sha256(JSON.stringify(entries.sort((a, b) => String(a[0]).localeCompare(String(b[0])))));
};
export type BacklogSnapshot = {
  rows: Record<string, string>;
  comments: Record<string, string | null>;
};
const rowSig = (r: T.BacklogRow): string =>
  JSON.stringify([
    r.title,
    r.updatedAt,
    [...r.labelIds].sort((a, b) => a - b),
    r.typeId,
    r.columnId,
  ]);
export type CandidateRules = Pick<T.Config, "autoLabelId" | "featureTypeId" | "bugTypeId"> & {
  planning: Pick<T.PlanningConfig, "labels" | "backlogColumn">;
};
const excludedLabels = ({ autoLabelId, planning: { labels: l } }: CandidateRules): number[] =>
  [autoLabelId, l.pending, l.awaitingAnswer, l.skip, l.fullProcess].filter(
    (x): x is number => x !== null,
  );
const watchedRows = (rows: T.BacklogRow[], r: CandidateRules): T.BacklogRow[] => {
  const ex = excludedLabels(r);
  return rows.filter(
    (x) =>
      x.columnId === r.planning.backlogColumn &&
      (x.typeId === r.featureTypeId || x.typeId === r.bugTypeId) &&
      !x.labelIds.some((id) => ex.includes(id)),
  );
};
export const takeSnapshot = async (
  rows: T.BacklogRow[],
  rules: CandidateRules,
  latest: (row: T.BacklogRow) => Promise<string | null>,
): Promise<BacklogSnapshot> => {
  const watched = watchedRows(rows, rules);
  const times = await T.mapLimit(watched, 6, latest);
  const comments = Object.fromEntries(watched.map((r, i) => [r.key, times[i] ?? null]));
  return { rows: Object.fromEntries(rows.map((r) => [r.key, rowSig(r)])), comments };
};
export const backlogChanged = async (
  before: BacklogSnapshot | null,
  rows: T.BacklogRow[],
  rules: CandidateRules,
  latest: (row: T.BacklogRow) => Promise<string | null>,
): Promise<boolean> => {
  if (!before || rows.length !== Object.keys(before.rows).length) return true;
  if (rows.some((r) => before.rows[r.key] !== rowSig(r))) return true;
  const watched = watchedRows(rows, rules);
  if (watched.some((r) => !(r.key in before.comments))) return true;
  const times = await T.mapLimit(watched, 6, latest);
  return watched.some((r, i) => times[i] !== before.comments[r.key]);
};
export const candidates = (
  backlog: T.Issue[],
  rules: CandidateRules,
  memory: PlanMemory,
  latest: Record<string, string | null>,
): T.Issue[] => {
  const ex = excludedLabels(rules);
  return backlog.filter((i) => {
    const valid = i.typeId === rules.featureTypeId || i.typeId === rules.bugTypeId;
    if (
      i.columnId !== rules.planning.backlogColumn ||
      !valid ||
      i.subtaskCount !== 0 ||
      i.labelIds.some((id) => ex.includes(id))
    )
      return false;
    const seen = memory[i.key];
    if (!seen || (seen.category !== "不适合" && !seen.stopped)) return true;
    return !(
      seen.bodyHash === bodyHash(i.title, i.description) &&
      i.key in latest &&
      latest[i.key] === seen.lastCommentAt
    );
  });
};
export type PlanState = {
  freeWorker: boolean;
  todoTakeable: boolean;
  pending: number;
  maxPending: number;
  roundRunning: boolean;
  lastEndedAt: Date | null;
  intervalMinutes: number;
  now: Date;
  backlogChanged: boolean;
};
export const shouldPlan = (s: PlanState): boolean =>
  s.freeWorker &&
  !s.todoTakeable &&
  s.pending < s.maxPending &&
  !s.roundRunning &&
  (s.lastEndedAt === null ||
    s.backlogChanged ||
    s.now.getTime() - s.lastEndedAt.getTime() >= s.intervalMinutes * 60_000);
export const openingParagraph = (description: string): string => {
  const lines = description.replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((l) => l.trim() !== "");
  if (start === -1 || /^#{1,6}\s/.test((lines[start] as string).trim())) return "";
  const end = lines.findIndex((l, i) => i > start && (!l.trim() || /^#{1,6}\s/.test(l.trim())));
  return lines
    .slice(start, end === -1 ? undefined : end)
    .join("\n")
    .trim();
};

export type TriageReply = {
  lines: { text: string; value: Record<string, unknown> | null }[] | null;
  order: string[] | null;
};
export const parseTriage = (text: string): TriageReply => {
  const [block, order] = [last(text, "triage"), last(text, "order")];
  const parseLine = (line: string) => {
    try {
      const v: unknown = JSON.parse(line);
      const value =
        typeof v === "object" && v !== null && !Array.isArray(v)
          ? (v as Record<string, unknown>)
          : null;
      return { text: line, value };
    } catch {
      return { text: line, value: null };
    }
  };
  const lines =
    block === null
      ? null
      : block
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l !== "" && !l.startsWith("```"))
          .map(parseLine);
  return { lines, order: order === null ? null : T.workItemKeysIn(order) };
};
export type Triage = {
  categories: Record<string, Category>;
  priorities: Record<string, T.Priority>;
  reasons: Record<string, string>;
  questions: Record<string, string[]>;
  order: string[];
};
const listOf = (keys: string[]): string => keys.map((k) => `「${k}」`).join(", ");
export const checkTriage = (reply: TriageReply, candidateKeys: string[]) => {
  const findings: string[] = [];
  const add = (m: string) => findings.push(m);
  const triage: Triage = { categories: {}, priorities: {}, reasons: {}, questions: {}, order: [] };
  if (reply.lines === null) add("There is no <triage>...</triage> block.");
  const seen = new Set<string>();
  for (const [i, { text, value }] of (reply.lines ?? []).entries()) {
    const at = `Line ${i + 1} of <triage>`;
    if (!value) {
      add(`${at} is not one JSON object: ${text.length > 80 ? `${text.slice(0, 80)}…` : text}`);
      continue;
    }
    const key = value.key;
    if (typeof key !== "string" || !key.trim()) {
      add(`${at} has no "key".`);
      continue;
    }
    if (!candidateKeys.includes(key)) {
      add(`${at} is for ${key}, which is not a candidate.`);
      continue;
    }
    if (seen.has(key)) {
      add(`${key} has more than one line; give each candidate exactly one.`);
      continue;
    }
    seen.add(key);
    const { category, priority, reason, questions } = value;
    if (!CATEGORIES.includes(category as Category))
      add(
        `${key}: "category" is ${JSON.stringify(category ?? null)}; it must be one of ${CATEGORIES.join(", ")}.`,
      );
    else triage.categories[key] = category as Category;
    if (!PRIORITIES.includes(priority as T.Priority))
      add(
        `${key}: "priority" is ${JSON.stringify(priority ?? null)}; it must be one of ${PRIORITIES.join(", ")}.`,
      );
    else triage.priorities[key] = priority as T.Priority;
    if (typeof reason !== "string" || !reason.trim()) add(`${key} has no "reason".`);
    else if (reason.includes("\n")) add(`${key}: "reason" must be one sentence on one line.`);
    else triage.reasons[key] = reason.trim();
    if (category === "要问") {
      const asked = Array.isArray(questions)
        ? questions.filter((q): q is string => typeof q === "string" && q.trim() !== "")
        : [];
      if (asked.length === 0 || asked.length !== (questions as unknown[]).length)
        add(`${key} is 要问 but has no "questions": give a list of the questions, each non-empty.`);
      else if (asked.length > T.MAX_QUESTIONS)
        add(
          `${key} is 要问 with ${asked.length} questions; ask at most ${T.MAX_QUESTIONS}, the ones only a person can decide.`,
        );
      else triage.questions[key] = asked.map((q) => q.trim());
    }
  }
  const missing = candidateKeys.filter((k) => !seen.has(k));
  if (reply.lines !== null && missing.length > 0)
    add(`There is no line for ${listOf(missing)}; give every candidate exactly one.`);
  if (reply.order === null)
    add("There is no <order>...</order> block. Give it even when nothing is to be shaped, empty.");
  else {
    const ordered = new Set<string>();
    for (const key of reply.order)
      if (!candidateKeys.includes(key)) add(`<order> lists ${key}, which is not a candidate.`);
      else if (ordered.has(key)) add(`<order> lists ${key} more than once.`);
      else {
        const cat = triage.categories[key];
        if (cat && !SHAPED.includes(cat))
          add(`<order> lists ${key}, which is ${cat}; list only 能做 and 要拆.`);
        ordered.add(key);
      }
    const left = Object.entries(triage.categories).filter(
      ([k, c]) => SHAPED.includes(c) && !ordered.has(k),
    );
    if (left.length > 0)
      add(
        `<order> leaves out ${listOf(left.map(([k]) => k))}; list every 能做 and 要拆 candidate.`,
      );
    triage.order = [...ordered];
  }
  return findings.length > 0 ? { ok: false as const, findings } : { ok: true as const, triage };
};

export type PartType = "Feature" | "Bug";
type ShapePart = { type: PartType | null; title: string; description: string };
export type ShapeOutput = {
  title: string | null;
  description: string | null;
  notes: string | null;
  split: ShapePart[] | null;
  epic: { title: string; description: string } | null;
  questions: string[] | null;
};
export const parseShape = (text: string): ShapeOutput => {
  const [split, epic, qs] = [
    last(text, "split"),
    tagBlocks(text, "epic").at(-1),
    last(text, "questions"),
  ];
  const parsePart = ({ attributes, body }: { attributes: string; body: string }): ShapePart => {
    const t = attribute(attributes, "type");
    return {
      type: t === "Feature" || t === "Bug" ? t : null,
      title: (attribute(attributes, "title") ?? "").trim(),
      description: body,
    };
  };
  return {
    title: last(text, "title"),
    description: last(text, "description"),
    notes: last(text, "notes"),
    split: split === null ? null : tagBlocks(split, "part").map(parsePart),
    epic: epic
      ? { title: (attribute(epic.attributes, "title") ?? "").trim(), description: epic.body }
      : null,
    questions:
      qs === null
        ? null
        : qs
            .split("\n")
            .map((l) => l.replace(/^\s*(?:\d+[.)、]|[-*+])\s*/, "").trim())
            .filter(Boolean),
  };
};
export const shapeKind = (o: ShapeOutput): "rewrite" | "split" | "questions" | null => {
  const forms: ("rewrite" | "split" | "questions")[] = [];
  if (o.title !== null || o.description !== null) forms.push("rewrite");
  if (o.split !== null || o.epic !== null) forms.push("split");
  if (o.questions !== null) forms.push("questions");
  return forms.length === 1 ? (forms[0] ?? null) : null;
};
export type ShapeRules = Pick<T.Config, "maxCriteria" | "featureTypeId" | "bugTypeId"> & {
  maxSplit: number;
  exists: (path: string) => boolean;
  suites: string[];
};
export const integrationSuites = (): string[] => suites.map((s) => s.name);
const TYPE_PREFIX = [
  /^\s*(?:epic|feat|feature|fix|bug|bugfix|design|research|chore|docs|refactor|test|perf|task)\s*(?:\(|[:：])/i,
  /^\s*(?:epic|调研|设计|研究|功能|缺陷|需求|任务|step\s*[\d.]+)\s*[:：]/i,
  /^\s*[[【](?:epic|feat|feature|fix|bug|design|research|调研|设计|功能|缺陷)[\]】]/i,
];
const titleFindings = (title: string, label: string, issue: T.Issue): string[] => {
  if (!title) return [`${label} has no title.`];
  const out: string[] = [];
  if (TYPE_PREFIX.some((p) => p.test(title)))
    out.push(
      `${label}: the title starts with a type prefix; the type is a field, write the action and its object.`,
    );
  const project = issue.key.split("-")[0] ?? "";
  if (project && new RegExp(`\\b${project}[A-Z]*-\\d+\\b`, "i").test(title))
    out.push(`${label}: the title has a work item number; leave it out.`);
  return out;
};
const bodyFindings = (description: string, label: string): string[] => {
  if (!description.trim()) return [`${label} has no description.`];
  const out: string[] = [];
  if (!openingParagraph(description))
    out.push(
      `${label} has no opening paragraph: start with two or three sentences for a person (what, why, what done looks like), before the first heading.`,
    );
  const len = [...description].length;
  if (len > MAX_BODY)
    out.push(`${label} is ${len} characters long; it must be at most ${MAX_BODY}.`);
  return out;
};
const normTestPath = (p: string): string => {
  const n = posix.normalize(p);
  return n === "./" ? "." : n;
};
const criteriaArgvs = (desc: string): string[][] =>
  parseCriteria(desc).flatMap((c) =>
    c.commands.map((cmd) => parseVerify(cmd)).filter((a): a is string[] => a !== undefined),
  );
export const collectShapeTestPaths = (output: ShapeOutput): string[] => {
  const descs = [
    ...(output.description !== null ? [output.description] : []),
    ...(output.split?.map((p) => p.description) ?? []),
  ];
  const paths = new Set<string>();
  for (const desc of descs)
    for (const argv of criteriaArgvs(desc))
      if (argv[1] === "test")
        for (const p of argv.slice(2).filter((x) => x.startsWith("./"))) {
          const rel = normTestPath(p);
          paths.add(rel);
          const dir = posix.dirname(rel);
          if (dir !== ".") paths.add(dir);
        }
  return [...paths];
};
const commandFindings = (description: string, label: string, rules: ShapeRules): string[] => {
  const out: string[] = [];
  for (const [, verb, script, ...rest] of criteriaArgvs(description)) {
    if (verb === "test") {
      for (const p of [script, ...rest].filter((x): x is string => Boolean(x))) {
        if (!p.startsWith("./")) {
          out.push(
            `${label}: \`bun test ${p}\` must start the path with ./ (\`bun test ./${p}\`): without it, bun takes it as a name filter.`,
          );
          continue;
        }
        const rel = normTestPath(p);
        const dir = posix.dirname(rel);
        if (!rules.exists(rel) && (dir === "." || !rules.exists(dir)))
          out.push(
            `${label}: \`bun test ${p}\`: neither the path nor its directory is in the repository.`,
          );
      }
    } else if (script === "test:integration" && rest.length > 0) {
      const suite = rest[0] as string;
      if (suite.startsWith("-"))
        out.push(
          `${label}: \`bun run test:integration ${suite}\` takes a suite name, not an option; the loop adds --strict itself.`,
        );
      else if (!rules.suites.some((n) => n.includes(suite)))
        out.push(
          `${label}: \`bun run test:integration ${suite}\` matches no suite; the suites are ${rules.suites.join(", ")}.`,
        );
    }
  }
  return out;
};
type Piece = { title: string; description: string; typeId: number };
const workItemFindings = (p: Piece, label: string, issue: T.Issue, rules: ShapeRules): string[] => {
  const out = [...titleFindings(p.title, label, issue), ...bodyFindings(p.description, label)];
  if (!p.description.trim()) return out;
  const pre = preflight({ ...issue, ...p }, {
    ...rules,
    research: null,
    design: null,
  } satisfies PreflightConfig);
  if (!pre.ok) for (const r of pre.reasons) out.push(`${label}: ${r}`);
  return [...out, ...commandFindings(p.description, label, rules)];
};
export const checkShape = (output: ShapeOutput, issue: T.Issue, rules: ShapeRules): string[] => {
  const kind = shapeKind(output);
  if (kind === null) {
    const any = Boolean(
      output.title ?? output.description ?? output.split ?? output.epic ?? output.questions,
    );
    return [
      `${any ? "The reply mixes forms" : "There is no answer"}. Give exactly one: a rewrite (<title>, <description>, <notes>), a split (<split>, <notes>, and <epic> when asked for), or <questions>.`,
    ];
  }
  if (kind === "questions")
    return (output.questions ?? []).length === 0
      ? ["The <questions> block is empty: list the questions, one per line."]
      : [];
  const findings: string[] = [];
  if (!output.notes)
    findings.push(
      "There are no <notes>: say what you changed, on what grounds, and what is 「待确认」.",
    );
  const orig =
    issue.typeId === rules.featureTypeId
      ? "Feature"
      : issue.typeId === rules.bugTypeId
        ? "Bug"
        : null;
  if (kind === "rewrite") {
    if (output.title === null) findings.push("There is no <title>...</title> block.");
    if (output.description === null)
      return [...findings, "There is no <description>...</description> block."];
    const item = {
      title: output.title ?? "",
      description: output.description,
      typeId: issue.typeId ?? rules.featureTypeId,
    };
    return [...findings, ...workItemFindings(item, "The rewrite", issue, rules)];
  }
  const parts = output.split ?? [];
  if (output.split === null) findings.push("There is no <split>...</split> block.");
  else if (parts.length < 2 || parts.length > rules.maxSplit)
    findings.push(
      `The split has ${parts.length} part(s); it must have 2 to ${rules.maxSplit}. With one, give a rewrite instead.`,
    );
  const standalone = issue.parentId === null;
  if (standalone && output.epic === null)
    findings.push(
      `${issue.key} has no parent, so a split turns it into an Epic: give <epic title="...">, its body as an Epic.`,
    );
  if (!standalone && output.epic !== null)
    findings.push(
      `${issue.key} already has a parent: leave out <epic>; the first part replaces ${issue.key} and the others are its siblings.`,
    );
  if (standalone && output.epic !== null)
    findings.push(
      ...titleFindings(output.epic.title, "The epic", issue),
      ...bodyFindings(output.epic.description, "The epic"),
    );
  for (const [i, p] of parts.entries()) {
    const label = `Part ${i + 1}${p.title === "" ? "" : ` ("${p.title}")`}`;
    if (p.type === null) {
      findings.push(`${label} has no type="Feature" or type="Bug".`);
      continue;
    }
    if (i === 0 && !standalone && orig !== null && p.type !== orig)
      findings.push(
        `${label} is a ${p.type}, but it replaces ${issue.key}, which is a ${orig}; keep its type.`,
      );
    const typeId = p.type === "Feature" ? rules.featureTypeId : rules.bugTypeId;
    findings.push(
      ...workItemFindings(
        { title: p.title, description: p.description, typeId },
        label,
        issue,
        rules,
      ),
    );
  }
  return findings;
};
export const workflowRules = (skill: string): string => {
  const clean = skill.replace(/\r\n?/g, "\n");
  const lines = clean.split("\n");
  return ["标题", "正文", "拆分一张工单"]
    .map((name) => {
      const sec = findSection(clean, name);
      if (!sec) throw new Error(`the work item rules have no section 「${name}」`);
      return lines.slice(sec.heading, sec.end).join("\n").trim();
    })
    .join("\n\n");
};
