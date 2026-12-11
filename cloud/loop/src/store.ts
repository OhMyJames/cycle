import { z } from "zod";
import type { SqliteStore } from "./db/store.ts";

const str = z.string();
const strNull = () => str.nullable().default(null);
const flag = () => z.boolean().default(false);
const nat = () => z.number().int().min(0).default(0);
const flags = <K extends string>(...ks: K[]) =>
  Object.fromEntries(ks.map((k) => [k, flag()])) as Record<K, ReturnType<typeof flag>>;
const strNulls = <K extends string>(...ks: K[]) =>
  Object.fromEntries(ks.map((k) => [k, strNull()])) as Record<K, ReturnType<typeof strNull>>;

export const PHASES = [
  "claimed",
  "graph_plan",
  "dev",
  "verify",
  "qa",
  "result_doc",
  "delivering",
  "ci",
  "review",
  "research",
  "research_qa",
  "publishing",
  "blocked",
  "done",
] as const;

const PartSchema = z.object({ type: z.enum(["Feature", "Bug"]), title: str, body: str });
const FollowupItemSchema = z.object({
  title: str,
  issueId: z.number().int().nullable(),
  number: z.number().int().nullable(),
  linked: z.boolean(),
});
const ResearchOutputSchema = z
  .object({ summary: str, report: str, followups: z.array(PartSchema) })
  .nullable()
  .default(null);
const ArtifactDocSchema = z.object({
  documentId: str,
  title: str,
  version: z.number().int(),
  content: str,
  updatedAfterPin: z.boolean().optional(),
  latestVersion: z.number().int().optional(),
});
const ResearchStateSchema = z.object({
  questions: z.array(str),
  output: ResearchOutputSchema,
  docId: z.number().int().nullable().default(null),
  followups: z.array(FollowupItemSchema).default([]),
  artifactDocs: z.array(ArtifactDocSchema).optional(),
  ...flags("docLinked", "conclusionDone", "commented"),
});
export type ResearchState = z.infer<typeof ResearchStateSchema>;

const CiWaitSchema = z
  .object({ sha: str, since: str, staleFailedUrls: z.array(str).default([]) })
  .nullable()
  .default(null);
const ConflictSchema = z
  .object({
    state: z.enum(["merging", "dev"]),
    preMergeSha: str.optional(),
    files: z.array(str).optional(),
  })
  .nullable()
  .default(null);
const DocVerSchema = z.object({ id: z.number().int(), title: str, version: z.number().int() });
const ResultDocStateSchema = z
  .object({
    title: str,
    content: str,
    docId: z.number().int().nullable().default(null),
    docLinked: z.boolean().default(false),
    version: z.number().int().min(1).default(1),
    headSha: str.nullable().optional(),
    stale: z.boolean().optional(),
    pendingUpdate: z.boolean().optional(),
    previousDocId: z.number().int().nullable().optional(),
  })
  .nullable();
export type ResultDocState = NonNullable<z.infer<typeof ResultDocStateSchema>>;
export const DevStateSchema = z.object({
  ciRound: nat(),
  ciWait: CiWaitSchema,
  nodeModulesReleased: flag(),
  conflictRound: nat(),
  conflict: ConflictSchema,
  resolvedFiles: z.array(str).default([]),
  reviewCommented: str.optional(),
  fullFlowDocs: z.array(DocVerSchema).default([]),
  artifactDocs: z.array(ArtifactDocSchema).optional(),
  resultDoc: ResultDocStateSchema.optional(),
  resultDocSessionId: str.nullable().optional(),
  activeNodeId: str.nullable().optional(),
  bodyHash: str.nullable().optional(),
  bodyChanged: z.boolean().optional(),
  ...strNulls("ciFailedSha", "reviewSessionId", "prUrl"),
});
export type DevState = z.infer<typeof DevStateSchema>;

const RunCommonSchema = z.object({
  key: str,
  issueId: z.number().int(),
  issueNumber: z.number().int(),
  title: str,
  phase: z.enum(PHASES).default("claimed"),
  round: nat(),
  remoteBranch: str,
  replacedSessions: z.array(str).default([]),
  resumeFrom: z.enum(PHASES).nullable().default(null),
  startedAt: str,
  updatedAt: str,
  ...strNulls(
    "worktree",
    "localBranch",
    "devSessionId",
    "qaSessionId",
    "blockedReason",
    "findings",
    "cleanedAt",
    "cleanupNote",
  ),
});
export type RunCommon = z.infer<typeof RunCommonSchema>;

const DEV_FLAT =
  "ciRound ciFailedSha nodeModulesReleased conflictRound conflict resolvedFiles reviewSessionId prUrl fullFlowDocs".split(
    " ",
  );
const nestDevState = (input: unknown): unknown => {
  if (typeof input !== "object" || input === null) return input;
  const row = input as Record<string, unknown>;
  const kind = row.kind ?? "dev";
  const rest: Record<string, unknown> = { ...row, ...(row.kind === undefined ? { kind } : {}) };
  if (kind !== "dev") {
    for (const name of DEV_FLAT) delete rest[name];
    return rest;
  }
  const dev: Record<string, unknown> =
    typeof row.dev === "object" && row.dev !== null ? { ...row.dev } : {};
  for (const name of DEV_FLAT) {
    if (name in rest && !(name in dev)) dev[name] = rest[name];
    delete rest[name];
  }
  delete rest.research;
  return { ...rest, dev };
};

export const RunRecordSchema = z.preprocess(
  nestDevState,
  z.discriminatedUnion("kind", [
    RunCommonSchema.extend({ kind: z.literal("dev"), dev: DevStateSchema }),
    RunCommonSchema.extend({ kind: z.literal("research"), research: ResearchStateSchema }),
    RunCommonSchema.extend({ kind: z.literal("design"), research: ResearchStateSchema }),
  ]),
) as unknown as z.ZodType<RunRecord>;
export type RunRecord =
  | (RunCommon & { kind: "dev"; dev: DevState })
  | (RunCommon & { kind: "research" | "design"; research: ResearchState });
export type RunPatch = Partial<RunCommon> & { dev?: Partial<DevState>; research?: ResearchState };

export const applyPatch = (run: RunRecord, patch: RunPatch): RunRecord => {
  const { dev, research, ...common } = patch;
  return run.kind === "dev"
    ? { ...run, ...common, dev: { ...run.dev, ...dev } }
    : { ...run, ...common, research: research ?? run.research };
};
export const devOf = (run: RunRecord): DevState => {
  if (run.kind !== "dev") throw new Error(`${run.key} is a ${run.kind} run, not a dev run`);
  return run.dev;
};
export const researchOf = (run: RunRecord): ResearchState => {
  if (run.kind !== "research" && run.kind !== "design")
    throw new Error(`${run.key} is a ${run.kind} run, not a research run`);
  return run.research;
};
export const prUrlOf = (run: RunRecord): string | null =>
  run.kind === "dev" ? run.dev.prUrl : null;
export const planRoundId = (startedAt: Date): string =>
  startedAt.toISOString().replace(/[:.]/g, "-");
export const PLAN_ROUND_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
export const PLAN_PHASES = ["triage", "shaping", "finished", "abandoned"] as const;

const TitleDescSchema = z.object({ title: str, description: str });
const ShapedPartSchema = z.object({
  type: z.enum(["Feature", "Bug"]),
  title: str,
  description: str,
});
const ShapedSchema = z.object({
  kind: z.enum(["rewrite", "split"]),
  title: str,
  description: str,
  notes: str,
  parts: z.array(ShapedPartSchema),
  epic: TitleDescSchema.nullable(),
});
export type Shaped = z.infer<typeof ShapedSchema>;

const ITEM_STATES = [
  "waiting",
  "shape",
  "shape_qa",
  "writing",
  "done",
  "stopped",
  "asked",
  "abandoned",
] as const;
export const ShapeItemSchema = z.object({
  key: str,
  issueId: z.number().int(),
  number: z.number().int(),
  hash: str.default(""),
  state: z.enum(ITEM_STATES).default("waiting"),
  round: nat(),
  before: TitleDescSchema.nullable().default(null),
  created: z.array(z.number().int()).default([]),
  pendingCreate: z
    .object({ index: z.number().int().min(0), title: str })
    .nullable()
    .default(null),
  output: ShapedSchema.nullable().default(null),
  linkedCount: nat(),
  questions: z.array(str).nullable().default(null),
  ...strNulls("shapeSessionId", "qaSessionId", "stoppedReason", "findings"),
  ...flags(
    "originalCommented",
    "rewritten",
    "linked",
    "notesCommented",
    "labelled",
    "askCommented",
    "askLabelled",
    "stopCommented",
  ),
});
export type ShapeItem = z.infer<typeof ShapeItemSchema>;

const TriageSchema = z
  .object({
    categories: z.record(str, str),
    priorities: z.record(str, z.enum(["urgent", "high", "medium", "low"])),
    order: z.array(str),
    reasons: z.record(str, str).default({}),
    questions: z.record(str, z.array(str)).default({}),
  })
  .nullable()
  .default(null);
export const PlanRoundSchema = z.object({
  id: str.regex(PLAN_ROUND_ID),
  startedAt: str,
  updatedAt: str,
  phase: z.enum(PLAN_PHASES).default("triage"),
  candidates: z.array(str).default([]),
  triage: TriageSchema,
  queue: z.array(ShapeItemSchema).default([]),
  triageRound: nat(),
  triageFindings: z.array(str).nullable().default(null),
  triageDone: z.record(str, z.array(str)).default({}),
  ...strNulls("worktree", "bodiesDir", "triageSessionId", "stoppedReason", "endedAt"),
});
export type PlanRound = z.infer<typeof PlanRoundSchema>;
export type PlanRoundInput = z.input<typeof PlanRoundSchema>;

export const PlanMemorySchema = z.record(
  str,
  z.object({
    category: str.nullable(),
    bodyHash: str,
    lastCommentAt: str.nullable(),
    stopped: z.boolean(),
  }),
);
export type PlanMemory = z.infer<typeof PlanMemorySchema>;

const SnapshotSchema = z
  .object({ rows: z.record(str, str), comments: z.record(str, str.nullable()) })
  .nullable()
  .default(null);
export const PlanIndexSchema = z.object({
  snapshot: SnapshotSchema,
  leftovers: z.array(z.object({ id: str, worktree: str })).default([]),
  ...strNulls("open", "lastCheckedAt", "lastEndedAt"),
});
export type PlanIndex = z.infer<typeof PlanIndexSchema>;
export type LoopEvent = { ts: string; run: string; kind: string } & Record<
  string,
  string | number | boolean
>;
export type CiState = { greenSha: string | null; checks: { command: string; passed: boolean }[] };
export const NO_CI: CiState = { greenSha: null, checks: [] };
export type LoopStore = SqliteStore;
