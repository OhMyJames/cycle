import { realpath } from "node:fs/promises";
import { isAbsolute, join, posix, sep } from "node:path";
import { z } from "zod";
import { allowedCommands, headingBody, parseCriteria, parseVerify } from "./criteria.ts";
import { unquoteGitPath } from "./guard/floor.ts";
import { errMsg } from "./ports/forge.ts";
import type { Config, Issue } from "./types.ts";
import { gateCommands, type Verification } from "./verify-rules.ts";

type Ver = Verification | null | undefined;

export const MAX_PLANNED_NODES = 8;
export const MAX_TOTAL_NODES = 12;
export const PLANNER_MIN_NODES = 2;
export const PLANNER_MAX_NODES = 4;
export const PLANNER_MAX_TURNS = 3;
export const SIMPLE_MAX_CRITERIA = 3;
export const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const TaskGraphSourceSchema = z.enum([
  "single",
  "plan_doc",
  "auto_plan",
  "auto_planner",
  "edited",
  "issue_body",
]);
export type TaskGraphSource = z.infer<typeof TaskGraphSourceSchema>;
export const TaskNodeOriginSchema = z.enum(["planned", "fix"]);
export const TaskNodeRoleSchema = z.enum(["dev", "qa", "research", "design"]);
export type TaskNodeRole = z.infer<typeof TaskNodeRoleSchema>;
export const TaskNodeVerdictSchema = z.enum(["pass", "fail"]);
const ArtifactKind = z.enum(["commit", "report", "document", "pr"]);
const [str, nulStr, nonEmpty] = [
  z.string().min(1),
  z.string().nullable(),
  z.string().trim().min(1),
];
export const TaskArtifactSchema = z.object({ kind: ArtifactKind, label: str, ref: str.optional() });
export const TaskInputSchema = z.object({ fromNodeId: str, kind: ArtifactKind, label: str });
export type TaskInput = z.infer<typeof TaskInputSchema>;
export const TaskNodeStatusSchema = z.enum([
  "pending",
  "running",
  "passed",
  "failed",
  "blocked",
  "skipped",
]);
export type TaskNodeStatus = z.infer<typeof TaskNodeStatusSchema>;
export const TaskNodeSpecSchema = z.object({
  id: nonEmpty,
  title: nonEmpty,
  goal: nonEmpty,
  dependsOn: z.array(nonEmpty).default([]),
  filesHint: z.array(nonEmpty).default([]),
  role: TaskNodeRoleSchema.optional(),
  verify: z.array(nonEmpty).default([]),
});
export type TaskNodeSpec = z.infer<typeof TaskNodeSpecSchema>;
const NodeBase = z.object({
  id: str,
  position: z.number().int().min(0),
  origin: TaskNodeOriginSchema,
  role: TaskNodeRoleSchema.default("dev"),
  title: str,
  goal: str,
  dependsOn: z.array(str),
  filesHint: z.array(z.string()),
  verify: z.array(str),
  status: TaskNodeStatusSchema,
  sessionId: nulStr,
  commitSha: nulStr,
  rounds: z.number().int().min(0),
  lastError: nulStr,
  summary: nulStr,
  startedAt: nulStr,
  finishedAt: nulStr,
  verdict: TaskNodeVerdictSchema.nullable().default(null),
  report: nulStr.default(null),
  inputs: z.array(TaskInputSchema).default([]),
  artifacts: z.array(TaskArtifactSchema).default([]),
  verdictRef: str.nullable().default(null),
});
const needVerify = (n: z.infer<typeof NodeBase>) =>
  n.role === "research" || n.role === "design" || n.verify.length > 0;
export const TaskNodeSchema = NodeBase.refine(needVerify, {
  message: "verify needs at least one command",
  path: ["verify"],
});
export type TaskNode = z.infer<typeof TaskNodeSchema>;
export const TaskGraphSchema = z.object({
  runKey: str,
  source: TaskGraphSourceSchema,
  revision: z.number().int().min(1),
  currentNodeId: nulStr,
  nodes: z.array(TaskNodeSchema).min(1),
  createdAt: str,
  updatedAt: str,
});
export type TaskGraph = z.infer<typeof TaskGraphSchema>;
export type GraphValidation =
  | { ok: true; specs: TaskNodeSpec[] }
  | { ok: false; reasons: string[] };
export type PlanGraphParse = { found: false } | ({ found: true } & GraphValidation);
const invalid = (...reasons: string[]) => ({ ok: false as const, reasons });

export const lexicalHintProblem = (h: string): string | undefined => {
  if (isAbsolute(h) || h.startsWith("/") || h.startsWith("~") || /^[a-zA-Z]:[\\/]/.test(h))
    return `\`${h}\` is an absolute path; use a path relative to the worktree`;
  if (h.includes("\\")) return `\`${h}\` uses a backslash; use "/" separators`;
  if (h.split("/").includes(".."))
    return `\`${h}\` contains "..": it must stay inside the worktree`;
  const n = posix.normalize(h);
  return n === ".." || n.startsWith("../") ? `\`${h}\` escapes the worktree` : undefined;
};

export const validateGraphSpecs = (
  rawNodes: unknown,
  opts: { maxNodes?: number; allowFixIds?: boolean; verification?: Ver } = {},
): GraphValidation => {
  const [maxNodes, allowFixIds] = [opts.maxNodes ?? MAX_PLANNED_NODES, opts.allowFixIds ?? false];
  if (!Array.isArray(rawNodes))
    return invalid('The Task Graph JSON must be an array of nodes or `{ "nodes": [...] }`.');
  if (rawNodes.length === 0) return invalid("The Task Graph must contain at least one node.");
  if (rawNodes.length > maxNodes)
    return invalid(
      `The Task Graph has ${rawNodes.length} nodes, exceeding the limit of ${maxNodes}. Split oversized work into separate Level-1 items.`,
    );
  const reasons: string[] = [];
  const specs: TaskNodeSpec[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawNodes.length; i++) {
    const parsed = TaskNodeSpecSchema.safeParse(rawNodes[i]);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((x) => `${x.path.join(".") || "node"}: ${x.message}`)
        .join("; ");
      reasons.push(`Task Graph node #${i + 1} is invalid: ${detail}.`);
      continue;
    }
    const s = parsed.data;
    if (!NODE_ID_PATTERN.test(s.id))
      reasons.push(
        `Task Graph node "${s.id}" has an invalid id (use 1–32 lowercase letters, digits, '-' or '_').`,
      );
    if (!allowFixIds && /^fix-/i.test(s.id))
      reasons.push(
        `Task Graph node "${s.id}" cannot start with "fix-"; that prefix is reserved for automatic fix nodes.`,
      );
    if (!allowFixIds && /^qa-/i.test(s.id))
      reasons.push(
        `Task Graph node "${s.id}" cannot start with "qa-"; that prefix is reserved for automatic QA nodes.`,
      );
    if (s.role === "design" || s.role === "qa")
      reasons.push(
        s.role === "qa"
          ? `Task Graph node "${s.id}" 不能写 role "qa":QA 节点由 Loop 追加。`
          : `Task Graph node "${s.id}" 不能写 role "design":功能图里只允许调研节点(role "research")。`,
      );
    else if (s.role !== "research" && s.verify.length === 0)
      reasons.push(`Task Graph node "${s.id}" needs at least one verify command.`);
    if (seen.has(s.id)) reasons.push(`Duplicate Task Graph node id "${s.id}".`);
    else seen.add(s.id);
    for (const cmd of s.verify)
      if (!parseVerify(cmd, opts.verification))
        reasons.push(
          `Task Graph node "${s.id}" has disallowed verify command \`${cmd}\` (allowed: ${allowedCommands(opts.verification)}).`,
        );
    for (const h of s.filesHint) {
      const p = lexicalHintProblem(h);
      if (p) reasons.push(`Node "${s.id}" filesHint: ${p}.`);
    }
    specs.push(s);
  }
  if (reasons.length > 0) return { ok: false, reasons };
  const normalized = specs.map((s) => ({
    ...s,
    dependsOn: [...new Set(s.dependsOn)],
    filesHint: [...new Set(s.filesHint)],
  }));
  const byId = new Map(normalized.map((spec, index) => [spec.id, { spec, index }]));
  for (const s of normalized)
    for (const dep of s.dependsOn)
      if (dep === s.id) reasons.push(`Task Graph node "${s.id}" cannot depend on itself.`);
      else if (!byId.has(dep))
        reasons.push(`Task Graph node "${s.id}" depends on unknown node "${dep}".`);
  if (reasons.length > 0) return { ok: false, reasons };
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const s of normalized) {
    inDegree.set(s.id, s.dependsOn.length);
    for (const dep of s.dependsOn) dependents.set(dep, [...(dependents.get(dep) ?? []), s.id]);
  }
  const ready = normalized.filter((s) => (inDegree.get(s.id) ?? 0) === 0).map((s) => s.id);
  const ordered: TaskNodeSpec[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => (byId.get(a)?.index ?? 0) - (byId.get(b)?.index ?? 0));
    const id = ready.shift() as string;
    const entry = byId.get(id);
    if (entry) ordered.push(entry.spec);
    for (const next of dependents.get(id) ?? []) {
      const deg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, deg);
      if (deg === 0) ready.push(next);
    }
  }
  if (ordered.length !== normalized.length) {
    const cyc = normalized.filter((s) => (inDegree.get(s.id) ?? 0) > 0).map((s) => s.id);
    return invalid(`The Task Graph contains a dependency cycle involving: ${cyc.join(", ")}.`);
  }
  return { ok: true, specs: ordered };
};

export const parseGraphNodes = (code: string, pfx: string) => {
  try {
    const raw: unknown = JSON.parse(code);
    const nodes =
      typeof raw === "object" && raw !== null && !Array.isArray(raw) && "nodes" in raw
        ? (raw as { nodes: unknown }).nodes
        : raw;
    return { ok: true as const, nodes };
  } catch (e) {
    return invalid(`${pfx}: ${errMsg(e)}.`);
  }
};
export const parsePlanGraph = (planMarkdown: string, verification?: Ver): PlanGraphParse => {
  const body = headingBody(planMarkdown, "执行图") ?? headingBody(planMarkdown, "Task Graph");
  if (body === undefined) return { found: false };
  const match = /```json[ \t]*\r?\n([\s\S]*?)```/i.exec(body);
  if (!match)
    return {
      found: true,
      ...invalid(
        "The Plan has a 「执行图」/「Task Graph」 section but no fenced ```json ... ``` block.",
      ),
    };
  const parsed = parseGraphNodes(
    match[1] ?? "",
    "The Task Graph JSON block in Plan is not valid JSON",
  );
  return {
    found: true,
    ...(parsed.ok ? validateGraphSpecs(parsed.nodes, { verification }) : parsed),
  };
};

const isDoneStatus = (s: TaskNodeStatus): boolean => s === "passed" || s === "skipped";
export const collectUpstreamInputs = (graph: TaskGraph, dependsOn: string[]): TaskInput[] => {
  const out: TaskInput[] = [];
  for (const id of dependsOn) {
    const up = graph.nodes.find((n) => n.id === id);
    if (!up || !isDoneStatus(up.status)) continue;
    if (up.artifacts.length)
      for (const a of up.artifacts) out.push({ fromNodeId: up.id, kind: a.kind, label: a.label });
    else if (up.commitSha)
      out.push({ fromNodeId: up.id, kind: "commit", label: up.commitSha.slice(0, 7) });
  }
  return out;
};
const blankRuntime = (): Omit<
  TaskNode,
  "id" | "position" | "origin" | "role" | "title" | "goal" | "dependsOn" | "filesHint" | "verify"
> => ({
  status: "pending",
  sessionId: null,
  commitSha: null,
  rounds: 0,
  lastError: null,
  summary: null,
  startedAt: null,
  finishedAt: null,
  verdict: null,
  report: null,
  inputs: [],
  artifacts: [],
  verdictRef: null,
});
export const buildGraph = (
  runKey: string,
  source: TaskGraphSource,
  specs: TaskNodeSpec[],
  nowIso: string,
): TaskGraph =>
  TaskGraphSchema.parse({
    runKey,
    source,
    revision: 1,
    currentNodeId: null,
    nodes: specs.map((s, position) => ({
      ...s,
      position,
      origin: "planned",
      role: s.role ?? "dev",
      ...blankRuntime(),
    })),
    createdAt: nowIso,
    updatedAt: nowIso,
  });
export const nextReadyNode = (graph: TaskGraph): TaskNode | undefined => {
  const st = new Map(graph.nodes.map((n) => [n.id, n.status]));
  return [...graph.nodes]
    .sort((a, b) => a.position - b.position)
    .find(
      (n) =>
        n.status === "pending" && n.dependsOn.every((d) => isDoneStatus(st.get(d) ?? "pending")),
    );
};
export const isGraphComplete = (graph: TaskGraph): boolean =>
  graph.nodes.length > 0 && graph.nodes.every((n) => isDoneStatus(n.status));
type NodePatch = Partial<Omit<TaskNode, "id" | "position" | "origin">>;
export const updateGraphNode = (
  graph: TaskGraph,
  nodeId: string,
  patch: NodePatch,
  nowIso: string,
  currentNodeId?: string | null,
): TaskGraph => {
  let found = false;
  const nodes = graph.nodes.map((n) => {
    if (n.id !== nodeId) return n;
    found = true;
    return { ...n, ...patch };
  });
  if (!found) throw new Error(`no graph node ${nodeId} in ${graph.runKey}`);
  const cur = currentNodeId === undefined ? graph.currentNodeId : currentNodeId;
  return TaskGraphSchema.parse({ ...graph, currentNodeId: cur, nodes, updatedAt: nowIso });
};
const nextSeq = (graph: TaskGraph, prefix: string): number => {
  const re = new RegExp(`^${prefix}-(\\d+)$`);
  return graph.nodes.reduce((m, n) => {
    const hit = re.exec(n.id);
    return hit ? Math.max(m, Number.parseInt(hit[1] as string, 10) + 1) : m;
  }, 1);
};
const safeVerifyOf = (verify: string[], v: Ver, readOnly = false): string[] => {
  if (readOnly) return [];
  const valid = [...new Set(verify.filter((c) => parseVerify(c, v) !== undefined))];
  return valid.length > 0 ? valid : gateCommands(v);
};
const appendNode = (g: TaskGraph, node: TaskNode, updatedAt: string): TaskGraph =>
  TaskGraphSchema.parse({ ...g, revision: g.revision + 1, nodes: [...g.nodes, node], updatedAt });
type FixNodeInput = {
  title: string;
  goal: string;
  verify: string[];
  nowIso: string;
  maxTotalNodes?: number;
  role?: TaskNodeRole;
  verification?: Ver;
};
export const appendFixNode = (graph: TaskGraph, input: FixNodeInput) => {
  const cap = input.maxTotalNodes ?? MAX_TOTAL_NODES;
  if (graph.nodes.filter((n) => n.role !== "qa").length >= cap)
    return {
      ok: false as const,
      reason: `Task Graph 已达最大节点数上限（${cap} 个），不再自动追加修补节点。`,
    };
  const [role, num] = [input.role ?? "dev", nextSeq(graph, "fix")];
  const node: TaskNode = {
    id: `fix-${num}`,
    position: graph.nodes.length,
    origin: "fix",
    role,
    title: input.title.trim() || `修复整单问题 #${num}`,
    goal: input.goal.trim() || "Fix the reported verification/review findings.",
    dependsOn: graph.nodes.filter((n) => isDoneStatus(n.status)).map((n) => n.id),
    filesHint: [],
    verify: safeVerifyOf(
      input.verify,
      input.verification,
      role === "research" || role === "design",
    ),
    ...blankRuntime(),
  };
  return { ok: true as const, graph: appendNode(graph, node, input.nowIso), node };
};
export const appendQaNode = (
  graph: TaskGraph,
  input: { commitSha: string; verify: string[]; nowIso: string; verification?: Ver },
) => {
  const lastDev = [...graph.nodes]
    .filter((n) => n.role !== "qa")
    .sort((a, b) => a.position - b.position)
    .at(-1);
  if (!lastDev) throw new Error(`no non-QA node in ${graph.runKey} to follow with QA`);
  const num = nextSeq(graph, "qa");
  const node: TaskNode = {
    id: `qa-${num}`,
    position: graph.nodes.length,
    origin: lastDev.origin,
    role: "qa",
    title: `独立验收 #${num}`,
    goal: `独立验收提交 ${input.commitSha.slice(0, 12)}`,
    dependsOn: [lastDev.id],
    filesHint: [],
    verify: safeVerifyOf(input.verify, input.verification),
    ...blankRuntime(),
  };
  return { graph: appendNode(graph, node, input.nowIso), node };
};
const BADGE: Record<TaskNodeStatus, string> = {
  pending: "○ pending",
  running: "● running",
  passed: "✅ passed",
  failed: "❌ failed",
  blocked: "⏸ blocked",
  skipped: "↷ skipped",
};
export const formatGraphTable = (g: TaskGraph, opts: { includeCommits?: boolean } = {}): string => {
  const sorted = [...g.nodes].sort((a, b) => a.position - b.position);
  const esc = (s: string) => s.replace(/\|/g, "\\|");
  if (opts.includeCommits)
    return [
      "| Node | Origin | Title | Status | Commit | Verify |",
      "|---|---|---|---|---|---|",
      ...sorted.map(
        (n) =>
          `| \`${n.id}\` | ${n.origin} | ${esc(n.title)} | ${BADGE[n.status]} | ${n.commitSha ? `\`${n.commitSha.slice(0, 8)}\`` : "-"} | ${n.verify.map((v) => `\`${v}\``).join("<br>")} |`,
      ),
    ].join("\n");
  return [
    "| Node | Title | Depends on | Status | Summary |",
    "|---|---|---|---|---|",
    ...sorted.map((n) => {
      const deps = n.dependsOn.length ? n.dependsOn.map((d) => `\`${d}\``).join(", ") : "-";
      const sum =
        esc(n.summary ?? "")
          .replace(/\n/g, " ")
          .slice(0, 120) || "-";
      return `| \`${n.id}\` | ${esc(n.title)} | ${deps} | ${BADGE[n.status]} | ${sum} |`;
    }),
  ].join("\n");
};

const STRAY_RE = /(\.[a-z0-9]+-e|\.(orig|rej|bak|swp|swo)|~|(^|\/)(\.DS_Store|Thumbs\.db))$/i;
const normalizeRepoPath = (raw: string): string =>
  unquoteGitPath(raw)
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
export const findStrayArtifacts = (files: readonly string[]): string[] =>
  files
    .filter((raw) => {
      const f = normalizeRepoPath(raw);
      return f !== "" && STRAY_RE.test(f);
    })
    .map((raw) => unquoteGitPath(raw).trim());
export const collectGraphHints = (graph: TaskGraph | undefined): string[] => {
  if (!graph) return [];
  const out = new Set<string>();
  for (const n of graph.nodes)
    for (const raw of n.filesHint) {
      const h = normalizeRepoPath(raw);
      if (h) out.add(h);
    }
  return [...out];
};
const compileHint = (h: string): ((file: string) => boolean) => {
  if (h === ".") return () => true;
  if (h.includes("*")) {
    const glob = new Bun.Glob(h);
    return (f) => glob.match(f);
  }
  return (f) => f === h || f.startsWith(`${h}/`);
};
export const unexpectedChangedFiles = (changed: readonly string[], graph?: TaskGraph) => {
  const hints = collectGraphHints(graph);
  if (!hints.length) return { hints: [], unexpected: [] };
  const matchers = hints.map(compileHint);
  const files = [...new Set(changed.map(normalizeRepoPath).filter(Boolean))];
  return { hints, unexpected: files.filter((f) => !matchers.some((m) => m(f))) };
};
export const formatUnexpectedFilesNotice = (unexpected: readonly string[]): string =>
  unexpected.length === 0
    ? ""
    : `Files changed outside the Task Graph's declared filesHint (inspect each for scope creep, unrelated refactors, or unintended edits):\n${unexpected.map((f) => `- ${f}`).join("\n")}\n\n`;

const PKG_ROOTS = new Set(["apps", "packages", "cloud", "harness"]);
const pathOk = (t: string): boolean =>
  Boolean(t) && !t.includes("://") && !/^[/~-]|[\s]/.test(t) && /^[\w.@*/-]+$/.test(t);
export const packageOf = (path: string): string | undefined => {
  const [first, second] = path
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
    .split("/")
    .filter((p) => p !== "" && p !== ".");
  if (!first || first === "..") return undefined;
  return PKG_ROOTS.has(first) && second !== undefined ? `${first}/${second}` : first;
};
export const touchedPackages = (description: string): Set<string> => {
  const found = new Set<string>();
  const body = headingBody(description, "涉及面");
  if (body === undefined) return found;
  const bare = body.replace(/`[^`\n]*`/g, " ");
  const tokens = [
    ...Array.from(body.matchAll(/`([^`\n]+)`/g), (m) => (m[1] as string).trim()),
    ...Array.from(
      bare.matchAll(/(?<![\w./-])(?:apps|packages|cloud|harness)\/[\w.@*/-]+/g),
      (m) => m[0],
    ),
  ];
  for (const raw of tokens) {
    const clean = raw.replace(/^\.\//, "");
    if (!pathOk(clean) || (!clean.includes("/") && !PKG_ROOTS.has(clean))) continue;
    const pkg = packageOf(clean);
    if (pkg !== undefined) found.add(pkg);
  }
  return found;
};
export type SmallRoute =
  | { route: "single"; reason: "simple_bug" | "single_package" }
  | { route: "plan"; reason: "criteria" | "cross_package"; criteria: number; packages: number };
export const routeSmallItem = (
  issue: Pick<Issue, "typeId" | "description">,
  config: Pick<Config, "bugTypeId">,
): SmallRoute => {
  const [criteria, packages] = [
    parseCriteria(issue.description).length,
    touchedPackages(issue.description).size,
  ];
  if (criteria <= SIMPLE_MAX_CRITERIA) {
    if (issue.typeId === config.bugTypeId) return { route: "single", reason: "simple_bug" };
    if (packages <= 1) return { route: "single", reason: "single_package" };
  }
  return {
    route: "plan",
    reason: criteria > SIMPLE_MAX_CRITERIA ? "criteria" : "cross_package",
    criteria,
    packages,
  };
};

const hintProblem = async (worktree: string, hint: string, localFs = true) => {
  const lexical = lexicalHintProblem(hint);
  if (lexical !== undefined || !localFs) return lexical;
  const root = await realpath(worktree).catch(() => worktree);
  const parts = posix
    .normalize(hint)
    .split("/")
    .filter((p) => p !== "" && p !== ".");
  for (let n = parts.length; n >= 0; n--) {
    try {
      const real = await realpath(join(worktree, ...parts.slice(0, n)));
      const ok = real === root || real.startsWith(root.endsWith(sep) ? root : root + sep);
      return ok ? undefined : `\`${hint}\` resolves outside the worktree (${real})`;
    } catch {}
  }
  return undefined;
};
export const NODE_TITLE_MAX = 40;
export const nodeTitleFindings = (nodes: readonly { id: string; title: string }[]): string[] => {
  const out: string[] = [];
  for (const n of nodes) {
    const t = n.title.trim();
    const why: string[] = [];
    if ([...t].length > NODE_TITLE_MAX) why.push("too long");
    if (t === n.id) why.push("same as id");
    if (/`/.test(t)) why.push("backtick");
    if (/[\w.-]*\/[\w./-]+/.test(t)) why.push("path");
    if (/\b[\w-]+\.(?:[cm]?[jt]sx?|json|md|py|css|html|ya?ml|toml|sql|sh|rs|go)\b/i.test(t))
      why.push("file extension");
    if (/\b[a-z0-9]+(?:_[a-z0-9]+)+\b/.test(t)) why.push("snake_case");
    if (/\b[a-z]+[A-Z][A-Za-z0-9]*\b/.test(t)) why.push("camelCase");
    if (why.length) out.push(`${n.id}: ${why.join(", ")}`);
  }
  return out;
};
export type PlannerCheck = GraphValidation;
export const checkPlannerReply = async (
  text: string,
  worktree: string,
  opts?: { localFs?: boolean; verification?: Ver },
): Promise<PlannerCheck> => {
  const block = Array.from(text.matchAll(/```json[ \t]*\r?\n([\s\S]*?)```/gi)).at(-1);
  if (!block) return invalid("The reply has no fenced ```json ... ``` block with the Task Graph.");
  const parsed = parseGraphNodes(block[1] ?? "", "The json block is not valid JSON");
  if (!parsed.ok) return parsed;
  if (Array.isArray(parsed.nodes) && parsed.nodes.length < PLANNER_MIN_NODES)
    return invalid(
      `The graph has ${parsed.nodes.length} node(s); it must have ${PLANNER_MIN_NODES} to ${PLANNER_MAX_NODES}.`,
    );
  const checked = validateGraphSpecs(parsed.nodes, {
    maxNodes: PLANNER_MAX_NODES,
    verification: opts?.verification,
  });
  if (!checked.ok) return checked;
  const reasons: string[] = [];
  for (const s of checked.specs)
    for (const h of s.filesHint) {
      const p = await hintProblem(worktree, h, opts?.localFs ?? true);
      if (p !== undefined) reasons.push(`Node "${s.id}" filesHint: ${p}.`);
    }
  return reasons.length > 0 ? { ok: false, reasons } : checked;
};
