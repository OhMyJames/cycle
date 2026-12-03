import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { parseGitlabUrl } from "./ports/gitlab.ts";
import { repoDisplayName } from "./server.ts";
import type { Config } from "./types.ts";
import { VerificationSchema } from "./verify-rules.ts";

const text = z.string().trim().min(1);
const whole = (min: number, max: number) => z.number().int().min(min).max(max);
const optTexts = <K extends string>(ks: readonly K[]) =>
  Object.fromEntries(ks.map((k) => [k, text.optional()])) as Record<
    K,
    ReturnType<typeof text.optional>
  >;
const wholes = <K extends string>(min: number, max: number, ks: readonly K[]) =>
  Object.fromEntries(ks.map((k) => [k, whole(min, max)])) as Record<K, ReturnType<typeof whole>>;

const RETRY_KEYS = [
  "warnFixRounds",
  "maxCiRetries",
  "maxReviewRetries",
  "maxInterruptRetries",
  "maxQaRetries",
  "maxNetworkRetries",
] as const;
const MIN_KEYS = [
  "ciTimeoutMinutes",
  "mergeTimeoutMinutes",
  "turnTimeoutMinutes",
  "commandTimeoutMinutes",
] as const;
export const TuningSchema = z
  .object({
    intervalSeconds: whole(1, 3600),
    maxCriteria: whole(1, 20),
    maxFixRounds: whole(1, 10),
    ...wholes(0, 10, RETRY_KEYS),
    networkRetryDelaysSeconds: z.array(whole(1, 600)).min(1).max(10),
    ...wholes(5, 600, ["ciPollIntervalSeconds", "mergePollIntervalSeconds"] as const),
    ...wholes(1, 240, MIN_KEYS),
    trackerTimeoutSeconds: whole(5, 120),
    releaseNodeModules: z.boolean(),
    blockedReminderDays: whole(0, 365),
    permissionNoticeMinutes: whole(0, 1440),
  })
  .partial()
  .strict();
export type Tuning = z.infer<typeof TuningSchema>;

const DIRECT_TUNING =
  "maxCriteria maxFixRounds warnFixRounds maxCiRetries maxReviewRetries maxInterruptRetries maxQaRetries maxNetworkRetries blockedReminderDays".split(
    " ",
  ) as readonly (keyof Tuning & keyof Config)[];
const SCALED_TUNING: readonly [keyof Tuning, keyof Config, number][] = [
  ["ciPollIntervalSeconds", "ciPollIntervalMs", 1000],
  ["ciTimeoutMinutes", "ciTimeoutMs", 60_000],
  ["mergePollIntervalSeconds", "mergePollIntervalMs", 1000],
  ["mergeTimeoutMinutes", "mergeTimeoutMs", 60_000],
  ["turnTimeoutMinutes", "turnTimeoutMs", 60_000],
  ["commandTimeoutMinutes", "commandTimeoutMs", 60_000],
];

export const tuningToConfig = (t: Tuning): Partial<Config> => {
  const out: Record<string, unknown> = {};
  for (const k of DIRECT_TUNING) if (t[k] !== undefined) out[k] = t[k];
  if (t.releaseNodeModules !== undefined) out.releaseNodeModules = t.releaseNodeModules;
  if (t.permissionNoticeMinutes !== undefined)
    out.permissionNoticeMs = t.permissionNoticeMinutes * 60_000;
  if (t.networkRetryDelaysSeconds !== undefined)
    out.networkRetryDelaysMs = t.networkRetryDelaysSeconds.map((n) => n * 1000);
  for (const [src, dst, mul] of SCALED_TUNING)
    if (t[src] !== undefined) out[dst] = (t[src] as number) * mul;
  return out as Partial<Config>;
};

const docFlowSchema = (defType: string, defFolder: string) =>
  z
    .object({
      enabled: z.boolean(),
      type: text.default(defType),
      folder: text.default(defFolder),
      readRoots: z.array(text).min(1).optional(),
      maxFollowups: whole(0, 20).default(5),
    })
    .strict();
export const ResearchSchema = docFlowSchema("Research", "调研");
export const DesignSchema = docFlowSchema("Design", "设计");

export const PlanningSchema = z
  .object({
    enabled: z.boolean().default(false),
    pending: text.default("待批准"),
    awaitingAnswer: text.default("待回答"),
    skip: text.default("Loop 跳过"),
    fullProcess: text.default("完整流程"),
    maxPending: whole(1, 50).default(5),
    intervalMinutes: whole(1, 1440).default(30),
    maxSplit: whole(2, 10).default(4),
    checkMinutes: whole(1, 60).optional(),
    maxAsk: whole(0, 20).optional(),
  })
  .strict();
export const PrReviewSchema = z
  .object({ enabled: z.boolean().default(false), maxReviewsPerPr: whole(1, 50).default(5) })
  .strict();
export const OperatorSchema = z
  .object({
    blockedThreshold: whole(1, 50).default(3),
    inspectIntervalMinutes: whole(15, 1440).default(60),
  })
  .strict();

export const VIRTUAL_REPO_PREFIX = "@repo/";
const isSafeSlug = (slug: string): boolean =>
  slug !== "repository" &&
  /^[\w.-]+(?:\/[\w.-]+)+$/.test(slug) &&
  !slug.split("/").some((p) => p === "" || p === "." || p === "..");
export const parseRepoSlug = (url: string): string | undefined => {
  const slug = repoDisplayName(url);
  return isSafeSlug(slug) ? slug : undefined;
};
export const isVirtualRepoRoot = (path: string): boolean =>
  path.startsWith(VIRTUAL_REPO_PREFIX) && isSafeSlug(path.slice(VIRTUAL_REPO_PREFIX.length));
export const deliveryRepoParentDir = (baseDir: string, slug: string): string => {
  if (!isSafeSlug(slug)) throw new Error(`invalid repository slug: ${slug}`);
  return join(baseDir, "repos", ...slug.split("/"));
};

const BRANCH_RE = /^(?!-)(?!.*\.\.)[\w./-]+$/;
const RepoSchema = z.object({
  url: text,
  forge: z.string().optional(),
  token: text.optional(),
  mergeMethod: z.enum(["squash", "ff"]).optional(),
  ciChecks: z.array(text).min(1).optional(),
  defaultBranch: z.string().trim().regex(BRANCH_RE, "not a branch name").optional(),
  autoMerge: z.boolean().optional(),
});

const OPT_FILE_TEXTS = [
  "repoRoot",
  "stateDir",
  "devAgent",
  "qaAgent",
  "reviewAgent",
  "devModel",
  "qaModel",
  "reviewModel",
  "devEffort",
  "qaEffort",
  "reviewEffort",
] as const;
export const ConfigFileSchema = z.object({
  projectKey: text,
  workspaceMode: z.literal("daemon").default("daemon"),
  planKey: text,
  planUrl: text.default("https://plan.ops.shrimpdot.ai/api/mcp"),
  autoLabel: text.default("auto"),
  featureType: text.default("Feature"),
  bugType: text.default("Bug"),
  ...optTexts(OPT_FILE_TEXTS),
  workers: z.number().int().positive().optional(),
  repo: RepoSchema.optional(),
  daemonUpdateHoldMinutes: whole(0, 60).default(10),
  tuning: TuningSchema.optional(),
  research: ResearchSchema.optional(),
  design: DesignSchema.optional(),
  planning: PlanningSchema.optional(),
  prReview: PrReviewSchema.optional(),
  operator: OperatorSchema.optional(),
  concurrency: z.unknown().optional(),
  verification: VerificationSchema.optional(),
  delivery: z
    .object({ moveToDoneOnMerge: z.boolean().default(false) })
    .strict()
    .optional(),
  graphFromIssueBody: z.boolean().optional(),
});
export type ConfigFile = Omit<
  z.infer<typeof ConfigFileSchema>,
  "repoRoot" | "research" | "design"
> & {
  repoRoot: string;
  research?: z.infer<typeof ResearchSchema> & { readRoots: string[] };
  design?: z.infer<typeof DesignSchema> & { readRoots: string[] };
};

const expandHome = (p: string): string =>
  p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;

export const parseConfigFile = (raw: string, source = "config"): ConfigFile => {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`${source}: not valid JSON`);
  }
  const body = typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
  const missing = (["projectKey", "planKey"] as const).filter(
    (k) => typeof body[k] !== "string" || (body[k] as string).trim() === "",
  );
  if (missing.length > 0) throw new Error(`${source}: missing required ${missing.join(", ")}`);
  const parsed = ConfigFileSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue?.path[0] === "verification")
      throw new Error(
        `${source}: Project ${String(body.projectKey)}: invalid ${issue.path.join(".")}: ${issue.message}`,
      );
    if (issue?.path[0] === "tuning")
      throw new Error(
        `${source}: ${parsed.error.issues.map((i) => `invalid ${["tuning", ...i.path.filter((p) => p !== "tuning")].join(".")}: ${i.message}`).join("; ")}`,
      );
    throw new Error(`${source}: invalid ${issue?.path.join(".") ?? "value"}: ${issue?.message}`);
  }
  const pk = parsed.data.projectKey;
  if (!parsed.data.repo?.url) throw new Error(`${source}: Project ${pk}: repo.url is required`);
  const forge = parsed.data.repo.forge;
  if (forge !== undefined && forge !== "github" && forge !== "gitlab")
    throw new Error(
      `${source}: Project ${pk}: unsupported repo.forge "${forge}"; supported: "github", "gitlab"`,
    );
  if (forge === "gitlab") {
    if (!parsed.data.repo.token)
      throw new Error(`${source}: Project ${pk}: repo.token is required for forge "gitlab"`);
    if (!parseGitlabUrl(parsed.data.repo.url))
      throw new Error(`${source}: Project ${pk}: repo.url is not a GitLab project URL`);
  }
  let repoRoot: string;
  if (parsed.data.repoRoot === undefined) {
    const slug = parseRepoSlug(parsed.data.repo.url);
    if (!slug)
      throw new Error(
        `${source}: Project ${pk}: repo.url must include owner/repo when repoRoot is omitted`,
      );
    repoRoot = `${VIRTUAL_REPO_PREFIX}${slug}`;
  } else if (isVirtualRepoRoot(parsed.data.repoRoot)) repoRoot = parsed.data.repoRoot;
  else {
    if (!isAbsolute(parsed.data.repoRoot))
      throw new Error(`${source}: repoRoot must be an absolute path`);
    repoRoot = resolve(parsed.data.repoRoot);
  }
  let stateDir: string | undefined;
  if (parsed.data.stateDir !== undefined) {
    if (!isAbsolute(parsed.data.stateDir))
      throw new Error(`${source}: stateDir must be an absolute path`);
    stateDir = resolve(parsed.data.stateDir);
  }
  const { research, design, stateDir: _s, repoRoot: _r, ...rest } = parsed.data;
  const rootsOf = (name: string, roots?: string[]) =>
    (roots ?? [repoRoot]).map((root) => {
      if (isVirtualRepoRoot(root)) return root;
      const p = expandHome(root);
      if (!isAbsolute(p))
        throw new Error(`${source}: ${name}.readRoots must be absolute paths (got ${root})`);
      return resolve(p);
    });
  return {
    ...rest,
    repoRoot,
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(research
      ? { research: { ...research, readRoots: rootsOf("research", research.readRoots) } }
      : {}),
    ...(design ? { design: { ...design, readRoots: rootsOf("design", design.readRoots) } } : {}),
  };
};

export const ProjectSettingsSchema = ConfigFileSchema.omit({
  repoRoot: true,
  projectKey: true,
  stateDir: true,
  workspaceMode: true,
  planKey: true,
  planUrl: true,
  repo: true,
})
  .extend({
    repo: RepoSchema.pick({ mergeMethod: true, ciChecks: true, autoMerge: true })
      .strict()
      .optional(),
  })
  .strict();

export type CloudProject = {
  projectKey: string;
  planUrl: string;
  planKey: string;
  repo: { forge: "github" | "gitlab"; url: string; defaultBranch: string; token?: string | null };
  settings: unknown;
};

export const projectConfigFile = (p: CloudProject, source = "project"): ConfigFile => {
  const settings = ProjectSettingsSchema.safeParse(p.settings ?? {});
  if (!settings.success) {
    const issue = settings.error.issues[0];
    throw new Error(
      `${source}: invalid settings.${issue?.path.join(".") ?? "value"}: ${issue?.message}`,
    );
  }
  const { repo, ...rest } = settings.data;
  const mergedRepo = {
    ...repo,
    url: p.repo.url,
    forge: p.repo.forge,
    defaultBranch: p.repo.defaultBranch,
    ...(p.repo.token ? { token: p.repo.token } : {}),
  };
  const payload = {
    ...rest,
    projectKey: p.projectKey,
    planKey: p.planKey,
    planUrl: p.planUrl,
    workspaceMode: "daemon",
    repo: mergedRepo,
  };
  return parseConfigFile(JSON.stringify(payload), source);
};
