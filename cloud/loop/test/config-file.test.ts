import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseConfigFile,
  parseConfigFiles,
  parseMaxConcurrent,
  projectConfigFile,
  tuningToConfig,
} from "../src/config-file.ts";
import { resolveProject } from "../src/project.ts";
import { acquireLock } from "../src/store.ts";
import { config } from "./helpers.ts";

const full = { repoRoot: "/r", projectKey: "CYC", stateDir: "/s", planKey: "k" };

test("a missing required field is named", () => {
  for (const name of ["repoRoot", "projectKey", "stateDir", "planKey"] as const) {
    const { [name]: _, ...rest } = full;
    expect(() => parseConfigFile(JSON.stringify(rest))).toThrow(`missing required ${name}`);
  }
});

test("relative paths are refused", () => {
  expect(() => parseConfigFile(JSON.stringify({ ...full, repoRoot: "rel" }))).toThrow("absolute");
});

test("the lock follows the configured stateDir", async () => {
  const a = await mkdtemp(join(tmpdir(), "al-a-"));
  const b = await mkdtemp(join(tmpdir(), "al-b-"));
  const releaseA = await acquireLock(a, () => true, 1);
  const releaseB = await acquireLock(b, () => true, 2);
  await expect(acquireLock(a, () => true, 3)).rejects.toThrow("another loop");
  await releaseA();
  await releaseB();
});

const project = (cols: [number, string, string, number][], labels = [{ id: 7, name: "auto" }]) => ({
  data: {
    columns: cols.map(([id, name, stateType, position]) => ({ id, name, stateType, position })),
    issueTypes: [
      { id: 1, name: "Feature" },
      { id: 2, name: "Bug" },
    ],
    labels,
  },
});
const names = { projectKey: "X", autoLabel: "auto", featureType: "Feature", bugType: "Bug" };

test("columns are chosen by stateType in board order, not by name", () => {
  const setup = resolveProject(
    project([
      [9, "Fertig", "completed", 3],
      [3, "Hold", "started", 6],
      [1, "Neu", "unstarted", 1],
      [2, "Läuft", "started", 2],
      [4, "Prüfung", "started", 5],
      [8, "Zu", "canceled", 4],
      [5, "Später", "unstarted", 7],
    ]),
    names,
  );
  expect(setup.columns).toEqual({
    todo: 1,
    inProgress: 2,
    inReview: 4,
    blocked: 3,
    done: 9,
    canceled: 8,
  });
  expect(setup.autoLabelId).toBe(7);
  expect(setup.allowedTypeIds).toEqual([1, 2]);
});

test("a project missing a column or label fails with what is missing", () => {
  expect(() => resolveProject(project([[1, "a", "unstarted", 1]]), names)).toThrow("in-progress");
  const cols: [number, string, string, number][] = [
    [1, "a", "unstarted", 1],
    [2, "b", "started", 2],
    [3, "c", "started", 3],
    [4, "d", "started", 4],
    [5, "e", "completed", 5],
    [6, "f", "canceled", 6],
  ];
  expect(() => resolveProject(project(cols, []), names)).toThrow('label named "auto"');
});

const allColumns: [number, string, string, number][] = [
  [30, "Backlog", "backlog", 0],
  [31, "Icebox", "backlog", 8],
  [1, "a", "unstarted", 1],
  [2, "b", "started", 2],
  [3, "c", "started", 3],
  [4, "d", "started", 4],
  [5, "e", "completed", 5],
  [6, "f", "canceled", 6],
];
const withResearch = () => {
  const p = project(allColumns);
  p.data.issueTypes.push({ id: 23, name: "Research" });
  return p;
};
const documents = [
  { id: 13, title: "调研：agy 怎么接入 Cycle（CYC-157）", parentId: null },
  { id: 10, title: "调研", parentId: null },
  { id: 11, title: "CYC-121 调研", parentId: 10 },
];
const research = { type: "Research", folder: "调研", documents };

test("research off: the Research type is not taken, even when the project has it", () => {
  const setup = resolveProject(withResearch(), names);
  expect(setup.allowedTypeIds).toEqual([1, 2]);
  expect(setup.research).toBeNull();
});

test("research on: the type is taken, and the first backlog column and the folder are resolved", () => {
  const setup = resolveProject(withResearch(), names, research);
  expect(setup.allowedTypeIds).toEqual([1, 2, 23]);
  expect(setup.research).toEqual({ typeId: 23, backlogColumn: 30, folderId: 10 });
});

test("research on: a missing type, backlog column or folder names the Project and what is missing", () => {
  expect(() => resolveProject(project(allColumns), names, research)).toThrow(
    'project X: no issue type named "Research"',
  );
  const noBacklog = withResearch();
  noBacklog.data.columns = noBacklog.data.columns.filter((c) => c.stateType !== "backlog");
  expect(() => resolveProject(noBacklog, names, research)).toThrow("project X: no backlog column");
  expect(() =>
    resolveProject(withResearch(), names, { ...research, documents: documents.slice(0, 1) }),
  ).toThrow('project X: no document named "调研"');
  expect(() =>
    resolveProject(withResearch(), names, {
      ...research,
      documents: [...documents, { id: 50, title: "调研", parentId: null }],
    }),
  ).toThrow('project X: 2 documents named "调研" (2 at the top level)');
});

test("research folder: a title used twice is resolved to the one at the top of the tree", () => {
  const setup = resolveProject(withResearch(), names, {
    ...research,
    documents: [...documents, { id: 51, title: "调研", parentId: 18 }],
  });
  expect(setup.research?.folderId).toBe(10);
});

// The planning node (CYC-322).
const planningNames = {
  pending: "待批准",
  awaitingAnswer: "待回答",
  skip: "Loop 跳过",
  fullProcess: "完整流程",
};
const withPlanning = () => {
  const p = project(allColumns, [
    { id: 7, name: "auto" },
    { id: 40, name: "待批准" },
    { id: 41, name: "待回答" },
    { id: 42, name: "Loop 跳过" },
    { id: 12, name: "完整流程" },
  ]) as ReturnType<typeof project> & { data: { issueTemplates: Record<string, unknown>[] } };
  p.data.issueTypes.push({ id: 17, name: "Epic" });
  p.data.issueTemplates = [
    { id: 1, name: "Feature", typeId: 1, descriptionTemplate: "## 验收标准\n" },
    { id: 3, name: "Feature（完整流程）", typeId: 1, descriptionTemplate: "## 文档清单\n" },
    { id: 2, name: "Bug", typeId: 2, descriptionTemplate: "## 现象\n" },
    { id: 4, name: "Epic", typeId: 17, descriptionTemplate: "## 目标\n" },
  ];
  return p;
};

test("planning off: nothing is resolved or required, even when the project has none of it", () => {
  const setup = resolveProject(project(allColumns), names);
  expect(setup.planning).toBeNull();
  expect(resolveProject(withPlanning(), names).planning).toBeNull();
  expect(config().planning).toBeNull();
});

test("planning on: labels, the first backlog column, Epic and the Feature and Bug templates are resolved", () => {
  const setup = resolveProject(withPlanning(), names, undefined, planningNames);
  expect(setup.planning).toEqual({
    labels: { pending: 40, awaitingAnswer: 41, skip: 42, fullProcess: 12 },
    backlogColumn: 30,
    epicTypeId: 17,
    templates: { feature: "## 验收标准\n", bug: "## 现象\n" },
  });
  // Planning adds no type the loop may take.
  expect(setup.allowedTypeIds).toEqual([1, 2]);
});

test("planning on: each missing piece names the Project and what is missing", () => {
  const on = (p: ReturnType<typeof withPlanning>) =>
    resolveProject(p, names, undefined, planningNames);
  for (const [label, name] of [
    [40, "待批准"],
    [41, "待回答"],
    [42, "Loop 跳过"],
  ] as const) {
    const p = withPlanning();
    p.data.labels = p.data.labels.filter((l) => l.id !== label);
    expect(() => on(p)).toThrow(`project X: no label named "${name}"`);
  }
  // The full-process label is only kept away from: without it, no work item carries it.
  const noFullProcess = withPlanning();
  noFullProcess.data.labels = noFullProcess.data.labels.filter((l) => l.id !== 12);
  expect(on(noFullProcess).planning?.labels.fullProcess).toBeNull();
  const noBacklog = withPlanning();
  noBacklog.data.columns = noBacklog.data.columns.filter((c) => c.stateType !== "backlog");
  expect(() => on(noBacklog)).toThrow("project X: no backlog column");
  const noEpic = withPlanning();
  noEpic.data.issueTypes = noEpic.data.issueTypes.filter((t) => t.name !== "Epic");
  expect(() => on(noEpic)).toThrow('project X: no issue type named "Epic"');
  const noBug = withPlanning();
  noBug.data.issueTemplates = noBug.data.issueTemplates.filter((t) => t.typeId !== 2);
  expect(() => on(noBug)).toThrow('project X: no issue template for type "Bug"');
  const noFeature = withPlanning();
  noFeature.data.issueTemplates = noFeature.data.issueTemplates.filter((t) => t.typeId !== 1);
  expect(() => on(noFeature)).toThrow('project X: no issue template for type "Feature"');
  // Two Feature templates and neither named "Feature": not a guess.
  const ambiguous = withPlanning();
  ambiguous.data.issueTemplates = ambiguous.data.issueTemplates.filter((t) => t.id !== 1);
  ambiguous.data.issueTemplates.push({ id: 9, name: "小档", typeId: 1, descriptionTemplate: "x" });
  expect(() => on(ambiguous)).toThrow('project X: 2 issue templates for type "Feature"');
  const empty = withPlanning();
  empty.data.issueTemplates[2] = { id: 2, name: "Bug", typeId: 2, descriptionTemplate: "" };
  expect(() => on(empty)).toThrow('project X: issue template "Bug" has no description');
});

test("planning config: checkMinutes is a whole number of 1 to 60, left out when not given (5 is applied at start)", () => {
  const parse = (checkMinutes: unknown) =>
    parseConfigFile(JSON.stringify({ ...full, planning: { enabled: true, checkMinutes } })).planning
      ?.checkMinutes;
  expect(parseConfigFile(JSON.stringify({ ...full, planning: {} })).planning).not.toHaveProperty(
    "checkMinutes",
  );
  expect(parse(10)).toBe(10);
  for (const bad of [0, 61, 2.5]) expect(() => parse(bad)).toThrow("planning");
});

test("planning config: absent or not enabled means off; defaults fill the rest; bad fields are named", () => {
  expect(parseConfigFile(JSON.stringify(full)).planning).toBeUndefined();
  const defaults = {
    enabled: false,
    pending: "待批准",
    awaitingAnswer: "待回答",
    skip: "Loop 跳过",
    fullProcess: "完整流程",
    maxPending: 5,
    intervalMinutes: 30,
    maxSplit: 4,
  };
  expect(parseConfigFile(JSON.stringify({ ...full, planning: {} })).planning).toEqual(defaults);
  expect(
    parseConfigFile(
      JSON.stringify({ ...full, planning: { enabled: true, pending: "approve", maxSplit: 3 } }),
    ).planning,
  ).toEqual({ ...defaults, enabled: true, pending: "approve", maxSplit: 3 });
  for (const [field, bad] of [
    ["maxPending", 0],
    ["intervalMinutes", 1.5],
    ["maxSplit", 1],
    ["pending", " "],
    ["typo", 1],
  ] as const)
    expect(() =>
      parseConfigFile(JSON.stringify({ ...full, planning: { enabled: true, [field]: bad } })),
    ).toThrow("planning");
});

test("research config: absent or not enabled means off; defaults fill the rest", () => {
  expect(parseConfigFile(JSON.stringify(full)).research).toBeUndefined();
  expect(
    parseConfigFile(JSON.stringify({ ...full, research: { enabled: false } })).research?.enabled,
  ).toBe(false);
  expect(
    parseConfigFile(JSON.stringify({ ...full, research: { enabled: true } })).research,
  ).toEqual({
    enabled: true,
    type: "Research",
    folder: "调研",
    readRoots: ["/r"],
    maxFollowups: 5,
  });
});

test("research config: readRoots expand ~ and must be absolute; bad fields are named", () => {
  const roots = (readRoots: string[]) =>
    parseConfigFile(JSON.stringify({ ...full, research: { enabled: true, readRoots } })).research
      ?.readRoots;
  expect(roots(["~/x/../y", "/a/b/"])).toEqual([join(homedir(), "y"), "/a/b"]);
  expect(roots(["~"])).toEqual([homedir()]);
  expect(() => roots(["rel/dir"])).toThrow("research.readRoots must be absolute");
  expect(() => roots(["~other/x"])).toThrow("research.readRoots must be absolute");
  expect(() => roots([])).toThrow("research.readRoots");
  expect(() =>
    parseConfigFile(JSON.stringify({ ...full, research: { enabled: true, maxFollowups: -1 } })),
  ).toThrow("research.maxFollowups");
  expect(() =>
    parseConfigFile(JSON.stringify({ ...full, research: { enabled: true, typo: 1 } })),
  ).toThrow("research");
  expect(() => parseConfigFile(JSON.stringify({ ...full, research: {} }))).toThrow(
    "research.enabled",
  );
});

test("workers must be a positive integer, and the error names the Project's position", () => {
  const base = { repoRoot: "/r", projectKey: "A", stateDir: "/s", planKey: "k" };
  expect(parseConfigFiles(JSON.stringify({ ...base, workers: 2 }))[0]?.workers).toBe(2);
  expect(parseConfigFiles(JSON.stringify(base))[0]?.workers).toBeUndefined();
  for (const bad of [0, -1, 1.5, "2"])
    expect(() =>
      parseConfigFiles(
        JSON.stringify({ projects: [base, { ...base, stateDir: "/t", workers: bad }] }),
      ),
    ).toThrow("projects[1]: invalid workers");
});

const base = { repoRoot: "/r", projectKey: "A", stateDir: "/s", planKey: "k" };

test("tuning: written fields are used, the others stay unset so the defaults apply", () => {
  const [file] = parseConfigFiles(
    JSON.stringify({
      ...base,
      tuning: { maxFixRounds: 5, ciTimeoutMinutes: 45, intervalSeconds: 10 },
    }),
  );
  expect(file?.tuning).toEqual({ maxFixRounds: 5, ciTimeoutMinutes: 45, intervalSeconds: 10 });
  expect(tuningToConfig(file?.tuning ?? {})).toEqual({ maxFixRounds: 5, ciTimeoutMs: 45 * 60_000 });
  expect(parseConfigFiles(JSON.stringify(base))[0]?.tuning).toBeUndefined();
});

test("defaultConfig sets maxFixRounds to 5 and warnFixRounds to 3", () => {
  const defaults = config();
  expect(defaults.maxFixRounds).toBe(5);
  expect(defaults.warnFixRounds).toBe(3);
});

test("tuning: warnFixRounds is accepted within 0–10 (including 0 and >= maxFixRounds) and mapped to Config", () => {
  for (const n of [0, 3, 10]) {
    const [file] = parseConfigFiles(JSON.stringify({ ...base, tuning: { warnFixRounds: n } }));
    expect(file?.tuning).toEqual({ warnFixRounds: n });
    expect(tuningToConfig(file?.tuning ?? {})).toEqual({ warnFixRounds: n });
  }
  const [same] = parseConfigFiles(
    JSON.stringify({ ...base, tuning: { maxFixRounds: 3, warnFixRounds: 5 } }),
  );
  expect(same?.tuning).toEqual({ maxFixRounds: 3, warnFixRounds: 5 });
  expect(tuningToConfig(same?.tuning ?? {})).toEqual({ maxFixRounds: 3, warnFixRounds: 5 });
});

test("tuning: trackerTimeoutSeconds is accepted within 5–120", () => {
  for (const n of [5, 30, 120])
    expect(
      parseConfigFiles(JSON.stringify({ ...base, tuning: { trackerTimeoutSeconds: n } }))[0]
        ?.tuning,
    ).toEqual({ trackerTimeoutSeconds: n });
});

test("tuning: out of range, wrong type or unknown fields are errors that name the field", () => {
  const bad: [Record<string, unknown>, string][] = [
    [{ maxFixRounds: 0 }, "tuning.maxFixRounds"],
    [{ maxFixRounds: 11 }, "tuning.maxFixRounds"],
    [{ warnFixRounds: -1 }, "tuning.warnFixRounds"],
    [{ warnFixRounds: 11 }, "tuning.warnFixRounds"],
    [{ warnFixRounds: 2.5 }, "tuning.warnFixRounds"],
    [{ warnFixRounds: "3" }, "tuning.warnFixRounds"],
    [{ turnTimeoutMinutes: 0 }, "tuning.turnTimeoutMinutes"],
    [{ ciPollIntervalSeconds: "30" }, "tuning.ciPollIntervalSeconds"],
    [{ maxQaRetries: 1.5 }, "tuning.maxQaRetries"],
    [{ intervalSeconds: -1 }, "tuning.intervalSeconds"],
    [{ trackerTimeoutSeconds: 4 }, "tuning.trackerTimeoutSeconds"],
    [{ trackerTimeoutSeconds: 121 }, "tuning.trackerTimeoutSeconds"],
    [{ ciChecks: ["x"] }, "tuning"],
  ];
  for (const [tuning, name] of bad)
    expect(() => parseConfigFiles(JSON.stringify({ ...base, tuning }))).toThrow(name);
  expect(() => parseConfigFiles(JSON.stringify({ ...base, tuning: 3 }))).toThrow("tuning");
});

test("the network retry values are tunable and become milliseconds", () => {
  const t = parseConfigFiles(
    JSON.stringify({
      ...base,
      tuning: { maxNetworkRetries: 2, networkRetryDelaysSeconds: [5, 20] },
    }),
  );
  expect(JSON.stringify(t)).toContain("networkRetryDelaysSeconds");
  expect(tuningToConfig({ maxNetworkRetries: 2, networkRetryDelaysSeconds: [5, 20] })).toEqual({
    maxNetworkRetries: 2,
    networkRetryDelaysMs: [5000, 20000],
  });
  expect(() =>
    parseConfigFiles(JSON.stringify({ ...base, tuning: { networkRetryDelaysSeconds: [] } })),
  ).toThrow("networkRetryDelaysSeconds");
});

test("model and effort per role are optional, and a blank one is refused", () => {
  const plain = parseConfigFile(JSON.stringify(full));
  expect(plain.devModel).toBeUndefined();
  expect(plain.reviewEffort).toBeUndefined();
  const set = parseConfigFile(
    JSON.stringify({ ...full, devModel: "opus", qaEffort: "high", reviewModel: "sonnet" }),
  );
  expect([set.devModel, set.qaEffort, set.reviewModel]).toEqual(["opus", "high", "sonnet"]);
  for (const name of [
    "devModel",
    "qaModel",
    "reviewModel",
    "devEffort",
    "qaEffort",
    "reviewEffort",
  ])
    for (const value of ["", "  "])
      expect(() => parseConfigFile(JSON.stringify({ ...full, [name]: value }))).toThrow(
        `invalid ${name}`,
      );
});

test("prReview is off when left out, and a bad value names the field", () => {
  expect(parseConfigFile(JSON.stringify(full)).prReview).toBeUndefined();
  expect(parseConfigFile(JSON.stringify({ ...full, prReview: {} })).prReview).toEqual({
    enabled: false,
    maxReviewsPerPr: 5,
  });
  expect(
    parseConfigFile(JSON.stringify({ ...full, prReview: { enabled: true } })).prReview,
  ).toEqual({ enabled: true, maxReviewsPerPr: 5 });
  expect(() =>
    parseConfigFile(JSON.stringify({ ...full, prReview: { enabled: true, maxReviewsPerPr: 0 } })),
  ).toThrow("prReview.maxReviewsPerPr");
  expect(() => parseConfigFile(JSON.stringify({ ...full, prReview: { enabled: "yes" } }))).toThrow(
    "prReview.enabled",
  );
});

test("design config: off by default, defaults to the Design type and the 设计 folder", () => {
  expect(parseConfigFile(JSON.stringify(full)).design).toBeUndefined();
  expect(
    parseConfigFile(JSON.stringify({ ...full, design: { enabled: false } })).design?.enabled,
  ).toBe(false);
  const on = parseConfigFile(JSON.stringify({ ...full, design: { enabled: true } })).design;
  expect(on).toMatchObject({ enabled: true, type: "Design", folder: "设计", maxFollowups: 5 });
  expect(on?.readRoots).toHaveLength(1);
});

test("design config: bad values are named", () => {
  const roots = (readRoots: string[]) =>
    parseConfigFile(JSON.stringify({ ...full, design: { enabled: true, readRoots } }));
  expect(() => roots(["rel/dir"])).toThrow("design.readRoots must be absolute");
  expect(() => roots([])).toThrow("design.readRoots");
  expect(() =>
    parseConfigFile(JSON.stringify({ ...full, design: { enabled: true, maxFollowups: -1 } })),
  ).toThrow("design.maxFollowups");
  expect(() =>
    parseConfigFile(JSON.stringify({ ...full, design: { enabled: true, typo: 1 } })),
  ).toThrow("design");
  expect(() => parseConfigFile(JSON.stringify({ ...full, design: {} }))).toThrow("design.enabled");
});

test("design on: the Design type is taken and its folder resolved; off, it is not", () => {
  const p = project(allColumns);
  p.data.issueTypes.push({ id: 24, name: "Design" });
  const designDocs = [...documents, { id: 12, title: "设计", parentId: null }];
  const names2 = { type: "Design", folder: "设计", documents: designDocs };
  const off = resolveProject(p, names);
  expect(off.allowedTypeIds).toEqual([1, 2]);
  expect(off.design).toBeNull();
  const on = resolveProject(p, names, undefined, undefined, names2);
  expect(on.allowedTypeIds).toEqual([1, 2, 24]);
  expect(on.design).toEqual({ typeId: 24, backlogColumn: 30, folderId: 12 });
  expect(() => resolveProject(p, names, undefined, undefined, { ...names2, documents })).toThrow(
    'project X: no document named "设计"',
  );
  expect(() => resolveProject(project(allColumns), names, undefined, undefined, names2)).toThrow(
    'no issue type named "Design"',
  );
});

test("daemonUpdateHoldMinutes: defaults to 10, accepts 0–60, rejects the rest naming the field", () => {
  expect(parseConfigFiles(JSON.stringify(base))[0]?.daemonUpdateHoldMinutes).toBe(10);
  for (const n of [0, 60])
    expect(
      parseConfigFiles(JSON.stringify({ ...base, daemonUpdateHoldMinutes: n }))[0]
        ?.daemonUpdateHoldMinutes,
    ).toBe(n);
  for (const bad of [-1, 61, 1.5, "10"])
    expect(() =>
      parseConfigFiles(JSON.stringify({ ...base, daemonUpdateHoldMinutes: bad })),
    ).toThrow("daemonUpdateHoldMinutes");
});

test("repo.forge: github and gitlab are supported; an unknown forge is refused naming the Project, the field and the value", () => {
  const repo = (forge?: string, extra: object = {}) =>
    JSON.stringify({ ...full, repo: { url: "https://gl.example/g/p.git", forge, ...extra } });
  expect(() => parseConfigFile(repo("bitbucket"))).toThrow(
    `Project ${full.projectKey}: unsupported repo.forge "bitbucket"; supported: "github", "gitlab"`,
  );
  expect(() => parseConfigFiles(`{"projects":[${repo("bitbucket")}]}`)).toThrow("repo.forge");
  expect(parseConfigFile(repo("github")).repo?.forge).toBe("github");
  expect(parseConfigFile(repo("gitlab", { token: "t" })).repo?.forge).toBe("gitlab");
  expect(() => parseConfigFile(repo("gitlab"))).toThrow("repo.token");
  expect(() =>
    parseConfigFile(
      JSON.stringify({ ...full, repo: { url: "nope", forge: "gitlab", token: "t" } }),
    ),
  ).toThrow("repo.url");
  expect(parseConfigFile(repo()).repo?.forge).toBeUndefined();
});

test("repo gitlab options: token, mergeMethod and ciChecks are optional and validated", () => {
  const repo = (extra: object) =>
    JSON.stringify({
      ...full,
      repo: { url: "https://gl.example/g/p.git", forge: "gitlab", token: "t", ...extra },
    });
  const plain = parseConfigFile(repo({})).repo;
  expect(plain?.mergeMethod).toBeUndefined();
  expect(plain?.ciChecks).toBeUndefined();
  const set = parseConfigFile(
    repo({ token: "glpat-x", mergeMethod: "ff", ciChecks: ["check", "unit-host"] }),
  ).repo;
  expect(set).toMatchObject({
    token: "glpat-x",
    mergeMethod: "ff",
    ciChecks: ["check", "unit-host"],
  });
  expect(parseConfigFile(repo({ mergeMethod: "squash" })).repo?.mergeMethod).toBe("squash");
  expect(() => parseConfigFile(repo({ mergeMethod: "rebase" }))).toThrow("repo.mergeMethod");
  expect(() => parseConfigFile(repo({ ciChecks: [] }))).toThrow("repo.ciChecks");
  expect(() => parseConfigFile(repo({ token: " " }))).toThrow("repo.token");
});

test("operator: defaults, configured values, and a value out of range is refused (CYC-486)", () => {
  expect(parseConfigFile(JSON.stringify(full)).operator).toBeUndefined();
  expect(parseConfigFile(JSON.stringify({ ...full, operator: {} })).operator).toEqual({
    blockedThreshold: 3,
    inspectIntervalMinutes: 60,
  });
  expect(
    parseConfigFile(
      JSON.stringify({ ...full, operator: { blockedThreshold: 5, inspectIntervalMinutes: 15 } }),
    ).operator,
  ).toEqual({ blockedThreshold: 5, inspectIntervalMinutes: 15 });
  for (const minutes of [14, 1441, 30.5, "60"])
    expect(() =>
      parseConfigFile(JSON.stringify({ ...full, operator: { inspectIntervalMinutes: minutes } })),
    ).toThrow("operator.inspectIntervalMinutes");
  expect(
    parseConfigFile(JSON.stringify({ ...full, operator: { inspectIntervalMinutes: 1440 } }))
      .operator?.inspectIntervalMinutes,
  ).toBe(1440);
  expect(() =>
    parseConfigFile(JSON.stringify({ ...full, operator: { blockedThreshold: 0 } })),
  ).toThrow("operator.blockedThreshold");
});

test("maxConcurrent: left out is undefined, a positive integer is read", () => {
  expect(parseMaxConcurrent(JSON.stringify(full))).toBeUndefined();
  expect(parseMaxConcurrent(JSON.stringify({ ...full, maxConcurrent: 3 }))).toBe(3);
  expect(parseMaxConcurrent(JSON.stringify({ projects: [full], maxConcurrent: 2 }))).toBe(2);
  expect(parseConfigFiles(JSON.stringify({ projects: [full], maxConcurrent: 2 }))).toHaveLength(1);
});

test("maxConcurrent: 0, negative, fractional and non-numbers are refused by name", () => {
  for (const bad of [0, -1, 1.5, "2", null, true, []]) {
    const raw = JSON.stringify({ projects: [full], maxConcurrent: bad });
    expect(() => parseMaxConcurrent(raw)).toThrow("maxConcurrent");
    expect(() => parseConfigFiles(raw)).toThrow("maxConcurrent");
  }
  expect(() => parseConfigFiles(JSON.stringify({ ...full, maxConcurrent: 0 }))).toThrow(
    "maxConcurrent",
  );
});

test("workspaceMode defaults to local, accepts daemon with repo.url, and rejects bad values or missing repo.url", () => {
  expect(parseConfigFile(JSON.stringify(full)).workspaceMode).toBe("local");
  expect(parseConfigFile(JSON.stringify({ ...full, workspaceMode: "local" })).workspaceMode).toBe(
    "local",
  );
  const daemonCfg = parseConfigFile(
    JSON.stringify({
      ...full,
      workspaceMode: "daemon",
      repo: { url: "https://github.com/org/repo.git" },
    }),
  );
  expect(daemonCfg.workspaceMode).toBe("daemon");
  for (const bad of ["remote", "", 123, true]) {
    expect(() => parseConfigFile(JSON.stringify({ ...full, workspaceMode: bad }))).toThrow(
      "workspaceMode",
    );
  }
  expect(() => parseConfigFile(JSON.stringify({ ...full, workspaceMode: "daemon" }))).toThrow(
    /repo\.url/,
  );
});

test("workspaceMode daemon stages operator export via context hook while local writes to stateDir", async () => {
  const { existsSync } = await import("node:fs");
  const { LoopApiHandler } = await import("../src/api.ts");
  const { openLoopStore } = await import("../src/db/store.ts");
  const { Operator } = await import("../src/operator/index.ts");
  const { RunRecordSchema } = await import("../src/store.ts");
  const { done, FakeSessions } = await import("./helpers.ts");

  const makeApiProject = (stateDir: string, clock: Date) => {
    const store = openLoopStore(stateDir, () => clock, false);
    const project = {
      projectKey: "CYC",
      tracker: {
        getProject: async () => ({
          data: { columns: [{ id: 23, name: "Doing", stateType: "started", position: 0 }] },
        }),
        listRows: async () => [],
        get: async () => {
          throw new Error("unused");
        },
        listComments: async () => [],
        moveToColumn: async () => {},
        setLabelIds: async () => {},
        comment: async () => {},
      },
      store,
      labels: { auto: "auto", pending: "p", skip: "s" },
      workers: 1,
    };
    return { store, project };
  };

  const clock = new Date("2026-11-30T11:00:00.000Z");
  // Daemon mode stages export via workspace.stageContext and does not touch local stateDir/operator-export.
  const daemonState = await mkdtemp(join(tmpdir(), "al-cfg-daemon-op-"));
  const { store: dStore, project: dProject } = makeApiProject(daemonState, clock);
  await dStore.save(
    RunRecordSchema.parse({
      key: "CYC-1",
      kind: "dev",
      issueId: 1,
      issueNumber: 1,
      title: "Stuck",
      phase: "dev",
      round: 1,
      worktree: "/nonexistent/wt",
      localBranch: null,
      remoteBranch: "auto/cyc-1",
      devSessionId: null,
      qaSessionId: null,
      replacedSessions: [],
      blockedReason: null,
      resumeFrom: null,
      findings: null,
      startedAt: clock.toISOString(),
      updatedAt: clock.toISOString(),
      dev: {},
    }),
  );
  (dStore as import("../src/db/store.ts").SqliteStore).notice(
    "CYC-1",
    "stuck",
    "stuck",
    "stuck:CYC-1:1",
  );
  const staged: string[] = [];
  const dSessions = new FakeSessions({
    dev: [],
    qa: [],
    operator: [done("<diagnosis>ok</diagnosis>")],
  });
  const dOp = new Operator({
    config: config({
      repoRoot: "/nonexistent/repo",
      stateDir: daemonState,
      workspaceMode: "daemon",
    }),
    project: dProject,
    handler: new LoopApiHandler({
      version: "t",
      startedAt: clock,
      now: () => clock,
      log: () => {},
      projects: [dProject],
    }),
    sessions: dSessions,
    workspace: {
      stageContext: async (scope) => {
        staged.push(scope);
        return `/daemon/context/${scope}`;
      },
      cleanContext: async () => {},
    },
    now: () => clock,
    log: () => {},
  });
  expect(await dOp.tick()).toBe(true);
  expect(staged).toEqual(["operator-CYC"]);
  expect(existsSync(join(daemonState, "operator-export"))).toBe(false);

  // Local mode continues writing to local stateDir/operator-export.
  const localState = await mkdtemp(join(tmpdir(), "al-cfg-local-op-"));
  const { store: lStore, project: lProject } = makeApiProject(localState, clock);
  await lStore.save(
    RunRecordSchema.parse({
      key: "CYC-2",
      kind: "dev",
      issueId: 2,
      issueNumber: 2,
      title: "Stuck local",
      phase: "dev",
      round: 1,
      worktree: "/wt",
      localBranch: null,
      remoteBranch: "auto/cyc-2",
      devSessionId: null,
      qaSessionId: null,
      replacedSessions: [],
      blockedReason: null,
      resumeFrom: null,
      findings: null,
      startedAt: clock.toISOString(),
      updatedAt: clock.toISOString(),
      dev: {},
    }),
  );
  (lStore as import("../src/db/store.ts").SqliteStore).notice(
    "CYC-2",
    "stuck",
    "stuck",
    "stuck:CYC-2:1",
  );
  const lSessions = new FakeSessions({
    dev: [],
    qa: [],
    operator: [done("<diagnosis>ok</diagnosis>")],
  });
  const lOp = new Operator({
    config: config({ repoRoot: "/repo", stateDir: localState, workspaceMode: "local" }),
    project: lProject,
    handler: new LoopApiHandler({
      version: "t",
      startedAt: clock,
      now: () => clock,
      log: () => {},
      projects: [lProject],
    }),
    sessions: lSessions,
    now: () => clock,
    log: () => {},
  });
  expect(await lOp.tick()).toBe(true);
  expect(existsSync(join(localState, "operator-export", "runs.json"))).toBe(true);
});

test("workspaceMode daemon stages PlanFlow candidate bodies via context RPC without writing local stateDir/plans", async () => {
  const { existsSync } = await import("node:fs");
  const { openLoopStore } = await import("../src/db/store.ts");
  const { Pipeline } = await import("../src/pipeline.ts");
  const { done, FakeSessions, FakeTracker, issue, PASS, readyDescription } = await import(
    "./helpers.ts"
  );

  const stateDir = await mkdtemp(join(tmpdir(), "al-cfg-daemon-plan-"));
  const clock = new Date("2026-11-30T11:30:00.000Z");
  const store = openLoopStore(stateDir, () => clock, false);
  const tracker = new FakeTracker([
    issue({
      id: 701,
      number: 701,
      key: "CYC-701",
      title: "Rough backlog idea",
      description: "Make something clear",
      columnId: 21,
      labelIds: [],
      typeId: 20,
    }),
  ]);
  const staged: string[] = [];
  const daemonWt = "/nonexistent/daemon-repo/.agents/worktree/plan-2026-11-30T11-30-00-000Z";
  const sessions = new FakeSessions(
    {
      dev: [],
      qa: [],
      triage: [
        done(
          '<triage>\n{"key":"CYC-701","category":"能做","priority":"medium","reason":"ready"}\n</triage>\n<order>CYC-701</order>',
        ),
      ],
      shape: [
        done(
          `<title>Clear shaped title</title>\n<description>Opening sentence explaining what and why.\n\n${readyDescription.replace("cloud/loop/test/a.test.ts", "./cloud/loop/test/a.test.ts")}</description>\n<notes>Shaped clearly.</notes>`,
        ),
      ],
      shape_qa: [done(PASS)],
    },
    daemonWt,
  );
  const pipeline = new Pipeline({
    config: config({
      repoRoot: "/nonexistent/daemon-repo",
      stateDir,
      workspaceMode: "daemon",
      planning: {
        labels: { pending: 40, awaitingAnswer: 41, skip: 42, fullProcess: null },
        backlogColumn: 21,
        epicTypeId: 17,
        templates: { feature: "## 验收标准\n", bug: "## 现象\n" },
        maxPending: 5,
        intervalMinutes: 30,
        maxSplit: 4,
      },
    }),
    tracker,
    sessions,
    exec: async () => {
      throw new Error("unexpected local exec in daemon mode");
    },
    workspace: {
      fetchMain: async () => ({ code: 0, output: "", timedOut: false }),
      push: async () => ({ code: 0, output: "", timedOut: false }),
      fetchPrBranch: async () => ({ code: 0, output: "", timedOut: false }),
      head: async () => ({ ok: true, sha: "a".repeat(40) }),
      diff: async () => "",
      changedFiles: async () => [],
      log: async () => "",
      commitSubjects: async () => "",
      snapshot: async () => "clean",
      status: async () => ({ ok: true, porcelain: "" }),
      checkpoint: async () => {},
      mergeInProgress: async () => false,
      mergeMain: async () => ({ ok: true }),
      abortMerge: async () => ({ ok: true }),
      resetHard: async () => ({ ok: true }),
      isAncestor: async () => true,
      unmergedFiles: async () => [],
      theirCommits: async () => [],
      conflictMarkers: async () => ({ kind: "clean" }),
      stage: async () => {},
      commitMerge: async () => ({ ok: true }),
      conflictProbe: async () => [],
      install: async () => ({ ok: true }),
      nodeModulesDirs: async () => ({ ok: true, dirs: [] }),
      releaseNodeModules: async () => ({ ok: true }),
      freeKb: async () => 1000,
      remove: async () => "removed",
      configClean: async () => ({ ok: true }),
      stageContext: async (scope) => {
        staged.push(scope);
        return `/daemon/context/${scope}`;
      },
      cleanContext: async () => {},
      readText: async () => "## 标题\n规则\n\n## 正文\n规则\n\n## 拆分一张工单\n规则\n",
      checkPaths: async (_cwd, paths) => Object.fromEntries(paths.map((p) => [p, true])),
    },
    store,
    clock: { now: () => clock },
    log: () => {},
    env: {},
    planInIntake: true,
  });

  const step = await pipeline.step();
  expect(step.status).toBe("planned");
  expect(staged).toEqual(["plan-2026-11-30T11-30-00-000Z"]);
  expect(
    existsSync(join(stateDir, "plans", "2026-11-30T11-30-00-000Z", "bodies", "CYC-701.md")),
  ).toBe(false);
});

test("cloud daemon config allows omitting stateDir and repoRoot and derives virtual @repo/<owner>/<repo>", () => {
  const cloud = {
    projectKey: "infra.CYC",
    planKey: "k",
    workspaceMode: "daemon",
    repo: { url: "https://github.com/clawdot/cycle-v1.git" },
  };
  const parsed = parseConfigFile(JSON.stringify(cloud));
  expect(parsed.workspaceMode).toBe("daemon");
  expect(parsed.repoRoot).toBe("@repo/clawdot/cycle-v1");
  expect(parsed.stateDir).toBeUndefined();

  // Research / design default readRoots to the virtual repoRoot when omitted.
  const withResearch = parseConfigFile(
    JSON.stringify({ ...cloud, research: { enabled: true }, design: { enabled: true } }),
  );
  expect(withResearch.research?.readRoots).toEqual(["@repo/clawdot/cycle-v1"]);
  expect(withResearch.design?.readRoots).toEqual(["@repo/clawdot/cycle-v1"]);

  // Multi-project cloud config allows omitting stateDir on all projects, while rejecting duplicate projectKey.
  const multi = parseConfigFiles(
    JSON.stringify({
      projects: [
        cloud,
        {
          projectKey: "infra.OPS",
          planKey: "k2",
          workspaceMode: "daemon",
          repo: { url: "git@github.com:clawdot/ops-repo.git" },
        },
      ],
    }),
  );
  expect(multi.map((p) => [p.projectKey, p.repoRoot, p.stateDir])).toEqual([
    ["infra.CYC", "@repo/clawdot/cycle-v1", undefined],
    ["infra.OPS", "@repo/clawdot/ops-repo", undefined],
  ]);

  expect(() => parseConfigFiles(JSON.stringify({ projects: [cloud, { ...cloud }] }))).toThrow(
    "duplicate projectKey",
  );

  // Unparseable repo.url is refused when repoRoot is omitted.
  expect(() =>
    parseConfigFile(
      JSON.stringify({
        projectKey: "CYC",
        planKey: "k",
        workspaceMode: "daemon",
        repo: { url: "not-a-repo" },
      }),
    ),
  ).toThrow(/repo\.url/);
});

test("deliveryRepoParentDir maps owner/repo under <baseDir>/repos/<owner>/<repo> and refuses traversal", async () => {
  const { deliveryRepoParentDir } = await import("../src/config-file.ts");
  expect(deliveryRepoParentDir("/data/loop", "clawdot/cycle-v1")).toBe(
    "/data/loop/repos/clawdot/cycle-v1",
  );
  expect(() => deliveryRepoParentDir("/data/loop", "../escape")).toThrow();
  expect(() => deliveryRepoParentDir("/data/loop", "a/../b")).toThrow();
  expect(() => deliveryRepoParentDir("/data/loop", "repository")).toThrow();
});

describe("projectConfigFile (CYC-610)", () => {
  const base = {
    projectKey: "CYC",
    planUrl: "https://plan.test/api/mcp",
    planKey: "secret-plan-key",
    repo: {
      forge: "github" as const,
      url: "https://github.com/acme/cycle",
      defaultBranch: "trunk",
      token: null,
    },
    settings: { devAgent: "codex", repo: { ciChecks: ["check"] }, tuning: { maxFixRounds: 4 } },
  };

  test("a stored Project is a daemon-mode config with its settings, repository and default branch", () => {
    expect(projectConfigFile(base)).toMatchObject({
      projectKey: "CYC",
      planKey: "secret-plan-key",
      workspaceMode: "daemon",
      repoRoot: "@repo/acme/cycle",
      devAgent: "codex",
      tuning: { maxFixRounds: 4 },
      repo: {
        url: "https://github.com/acme/cycle",
        forge: "github",
        defaultBranch: "trunk",
        ciChecks: ["check"],
      },
    });
  });

  test("settings may not carry what cloud keeps as columns or what only fits one machine, nor a misspelt field", () => {
    for (const settings of [
      { planKey: "x" },
      { repoRoot: "/srv/cycle" },
      { stateDir: "/srv/state" },
      { repo: { url: "https://github.com/other/repo" } },
      { devAgnet: "codex" },
    ]) {
      expect(() => projectConfigFile({ ...base, settings })).toThrow(/invalid settings/);
    }
  });

  test("checked like a loop.json entry, and the message never holds a key", () => {
    const gitlab = {
      ...base,
      repo: {
        ...base.repo,
        forge: "gitlab" as const,
        url: "https://gitlab.example.com/acme/cycle",
      },
    };
    expect(() => projectConfigFile(gitlab)).toThrow(/repo.token is required/);
    expect(() =>
      projectConfigFile({ ...base, repo: { ...base.repo, defaultBranch: "--upload-pack=x" } }),
    ).toThrow(/defaultBranch/);
    try {
      projectConfigFile(gitlab);
    } catch (error) {
      expect(String(error)).not.toContain("secret-plan-key");
    }
  });
});
