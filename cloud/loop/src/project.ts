import type { DocumentEntry, LoopPhase } from "./types.ts";

type DocSpec = { type: string; folder: string; documents: DocumentEntry[] };
type PlanSpec = { pending: string; awaitingAnswer: string; skip: string; fullProcess: string };
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(rec) : []);
const STARTED_ROLES = ["progress", "review", "blocked"] as const;

export const startedColumnRole = (
  columns: readonly { id: number; stateType: string; position: number }[],
  columnId: number,
): "progress" | "review" | "blocked" | null => {
  const nth = columns
    .filter((c) => c.stateType === "started")
    .sort((a, b) => a.position - b.position)
    .findIndex((c) => c.id === columnId);
  return STARTED_ROLES[nth] ?? null;
};

export const resolveProject = (
  reply: unknown,
  names: { projectKey: string; autoLabel: string; featureType: string; bugType: string },
  research?: DocSpec,
  planning?: PlanSpec,
  design?: DocSpec,
) => {
  const raw = rec(reply);
  const data = rec(raw.data ?? raw);
  const columns = list(data.columns).sort((a, b) => Number(a.position) - Number(b.position));
  const colsForRole = columns.map((c) => ({
    id: Number(c.id),
    stateType: String(c.stateType),
    position: Number(c.position),
  }));
  const pick = (stateType: string, nth: number, role: string): number => {
    const id =
      stateType === "started"
        ? columns
            .map((c) => Number(c.id))
            .find((cid) => startedColumnRole(colsForRole, cid) === STARTED_ROLES[nth])
        : columns.filter((c) => c.stateType === stateType).map((c) => Number(c.id))[nth];
    if (id === undefined || !Number.isInteger(id))
      throw new Error(
        `project ${names.projectKey}: no ${role} column (needs the ${nth + 1}th column with stateType ${stateType})`,
      );
    return id;
  };
  const optByName = (rows: unknown, name: string): number | null => {
    const id = Number(
      list(rows).find((r) => String(r.name).toLowerCase() === name.toLowerCase())?.id,
    );
    return Number.isInteger(id) ? id : null;
  };
  const byName = (rows: unknown, name: string, what: string): number => {
    const id = optByName(rows, name);
    if (id === null) throw new Error(`project ${names.projectKey}: no ${what} named "${name}"`);
    return id;
  };
  const docSetup = (spec?: DocSpec) =>
    !spec
      ? null
      : {
          typeId: byName(data.issueTypes, spec.type, "issue type"),
          backlogColumn: pick("backlog", 0, "backlog"),
          folderId: folder(spec, names.projectKey),
        };
  const featureTypeId = byName(data.issueTypes, names.featureType, "issue type");
  const bugTypeId = byName(data.issueTypes, names.bugType, "issue type");
  const [researchSetup, designSetup] = [docSetup(research), docSetup(design)];
  const planningSetup = !planning
    ? null
    : {
        labels: {
          pending: byName(data.labels, planning.pending, "label"),
          awaitingAnswer: byName(data.labels, planning.awaitingAnswer, "label"),
          skip: byName(data.labels, planning.skip, "label"),
          fullProcess: optByName(data.labels, planning.fullProcess),
        },
        backlogColumn: pick("backlog", 0, "backlog"),
        epicTypeId: byName(data.issueTypes, "Epic", "issue type"),
        templates: {
          feature: template(
            data.issueTemplates,
            featureTypeId,
            names.featureType,
            names.projectKey,
          ),
          bug: template(data.issueTemplates, bugTypeId, names.bugType, names.projectKey),
        },
      };
  return {
    columns: {
      todo: pick("unstarted", 0, "todo"),
      inProgress: pick("started", 0, "in-progress"),
      inReview: pick("started", 1, "in-review"),
      blocked: pick("started", 2, "blocked"),
      done: pick("completed", 0, "done"),
      canceled: pick("canceled", 0, "canceled"),
    },
    autoLabelId: byName(data.labels, names.autoLabel, "label"),
    fullFlowLabelId: optByName(data.labels, "完整流程"),
    allowedTypeIds: [
      ...new Set([
        featureTypeId,
        bugTypeId,
        ...(researchSetup ? [researchSetup.typeId] : []),
        ...(designSetup ? [designSetup.typeId] : []),
      ]),
    ],
    featureTypeId,
    bugTypeId,
    research: researchSetup,
    design: designSetup,
    planning: planningSetup,
  };
};

const template = (rows: unknown, typeId: number, typeName: string, projectKey: string): string => {
  const ofType = list(rows).filter((t) => Number(t.typeId) === typeId);
  const named = ofType.filter((t) => String(t.name).toLowerCase() === typeName.toLowerCase());
  const chosen = named.length > 0 ? named : ofType;
  const [only] = chosen;
  if (!only) throw new Error(`project ${projectKey}: no issue template for type "${typeName}"`);
  if (chosen.length > 1)
    throw new Error(
      `project ${projectKey}: ${chosen.length} issue templates for type "${typeName}" (${named.length} named "${typeName}"); name one "${typeName}"`,
    );
  if (typeof only.descriptionTemplate !== "string" || !only.descriptionTemplate.trim())
    throw new Error(`project ${projectKey}: issue template "${only.name}" has no description`);
  return only.descriptionTemplate;
};

const folder = (spec: DocSpec, projectKey: string): number => {
  const named = spec.documents.filter((d) => d.title === spec.folder);
  const top = named.filter((d) => d.parentId === null);
  if (named.length === 0)
    throw new Error(`project ${projectKey}: no document named "${spec.folder}"`);
  const chosen = named.length === 1 ? named : top;
  if (!chosen[0] || chosen.length > 1)
    throw new Error(
      `project ${projectKey}: ${named.length} documents named "${spec.folder}" (${top.length} at the top level); rename all but one`,
    );
  return chosen[0].id;
};

type OptionalPhase = "research" | "researchQa" | "plan" | "planQa";
type RequiredPhase = Exclude<LoopPhase, OptionalPhase>;
const LOOP_PHASES: Record<RequiredPhase, string> = {
  dev: "开发",
  verify: "验证",
  qa: "QA",
  ci: "等 CI",
  review: "评审",
  merge: "等合并",
};
const OPTIONAL_PHASES: Record<OptionalPhase, string> = {
  research: "调研",
  researchQa: "调研 QA",
  plan: "规划",
  planQa: "规划 QA",
};
export type LoopFields = {
  phaseFieldId: number;
  startedFieldId: number;
  optionIds: Record<RequiredPhase, number> & Partial<Record<OptionalPhase, number>>;
};

export const resolveLoopFields = (reply: unknown): { fields: LoopFields } | { problem: string } => {
  const body = rec(reply);
  const rows = Array.isArray(reply) ? list(reply) : list(body.data ?? body.fields);
  const id = (v: unknown) =>
    typeof v === "number" || (typeof v === "string" && v.trim() !== "") ? Number(v) : Number.NaN;
  const only = (name: string, fieldType: string): Record<string, unknown> | string => {
    const named = rows.filter((f) => f.name === name);
    if (!named.length) return `no field named 「${name}」`;
    const global = named.filter((f) => (f.issueTypeId ?? null) === null);
    if (global.length !== 1)
      return `「${name}」 must be one field for every issue type (found ${named.length}, ${global.length} unscoped)`;
    const field = global[0] as Record<string, unknown>;
    if (field.fieldType !== fieldType) return `「${name}」 must be a ${fieldType} field`;
    return Number.isInteger(id(field.id)) ? field : `「${name}」 has no usable id`;
  };
  const phase = only("Loop 阶段", "select");
  if (typeof phase === "string") return { problem: phase };
  const started = only("Loop 阶段开始于", "datetime");
  if (typeof started === "string") return { problem: started };
  const options = list(phase.options);
  const optionOf = (name: string) => id(options.find((o) => o.value === name)?.id);
  const optionIds = {} as LoopFields["optionIds"];
  for (const [key, name] of Object.entries(LOOP_PHASES)) {
    const optionId = optionOf(name);
    if (!Number.isInteger(optionId)) return { problem: `「Loop 阶段」 has no option 「${name}」` };
    optionIds[key as RequiredPhase] = optionId;
  }
  for (const [key, name] of Object.entries(OPTIONAL_PHASES)) {
    const optionId = optionOf(name);
    if (Number.isInteger(optionId)) optionIds[key as OptionalPhase] = optionId;
  }
  return { fields: { phaseFieldId: id(phase.id), startedFieldId: id(started.id), optionIds } };
};
