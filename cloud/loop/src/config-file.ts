// A Project's Loop configuration (CYC-392): which repository, which itsaplan project, the agents and the tuning. It was a
// `loop.json` entry; since CYC-610 cloud stores it (`projectConfigFile`) and the same checks apply. Columns, labels and
// type ids are not here: they are resolved from the tracker at start (project.ts).

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { ConcurrencySchema, resolveConcurrency } from "./lease-config.ts";
import { parseGitlabUrl } from "./ports/gitlab.ts";
import { repoDisplayName } from "./projects.ts";
import type { Config } from "./types.ts";
import { VerificationSchema } from "./verify-rules.ts";

const text = z.string().trim().min(1);
const agent = z.string().trim().min(1);

const whole = (min: number, max: number) => z.number().int().min(min).max(max);

/**
 * Counts and durations the loop uses (CYC-441). Every field is optional; one that is not written keeps its default
 * (`defaultConfig`). The unit is in the name. A `tuning` with any bad field is not used at all.
 */
export const TuningSchema = z
  .object({
    intervalSeconds: whole(1, 3600),
    maxCriteria: whole(1, 20),
    maxFixRounds: whole(1, 10),
    /** Fix round to warn at without stopping; 0 disables, >= maxFixRounds triggers no separate warning (CYC-598). */
    warnFixRounds: whole(0, 10),
    maxCiRetries: whole(0, 10),
    maxReviewRetries: whole(0, 10),
    maxInterruptRetries: whole(0, 10),
    maxQaRetries: whole(0, 10),
    maxNetworkRetries: whole(0, 10),
    networkRetryDelaysSeconds: z.array(whole(1, 600)).min(1).max(10),
    ciPollIntervalSeconds: whole(5, 600),
    ciTimeoutMinutes: whole(1, 240),
    mergePollIntervalSeconds: whole(5, 600),
    mergeTimeoutMinutes: whole(1, 240),
    turnTimeoutMinutes: whole(1, 240),
    commandTimeoutMinutes: whole(1, 240),
    trackerTimeoutSeconds: whole(5, 120),
    releaseNodeModules: z.boolean(),
    blockedReminderDays: whole(0, 365),
    /** D27: minutes a session waits for a person before the work item gets a comment; 0 is off. */
    permissionNoticeMinutes: whole(0, 1440),
  })
  .partial()
  .strict();
export type Tuning = z.infer<typeof TuningSchema>;

/** The `Config` fields a `tuning` sets; only the ones that are written. */
export const tuningToConfig = (t: Tuning): Partial<Config> => {
  const out: Partial<Config> = {};
  for (const name of [
    "maxCriteria",
    "maxFixRounds",
    "warnFixRounds",
    "maxCiRetries",
    "maxReviewRetries",
    "maxInterruptRetries",
    "maxQaRetries",
    "maxNetworkRetries",
    "blockedReminderDays",
  ] as const) {
    if (t[name] !== undefined) out[name] = t[name];
  }
  if (t.releaseNodeModules !== undefined) out.releaseNodeModules = t.releaseNodeModules;
  if (t.networkRetryDelaysSeconds !== undefined)
    out.networkRetryDelaysMs = t.networkRetryDelaysSeconds.map((n) => n * 1000);
  if (t.ciPollIntervalSeconds !== undefined) out.ciPollIntervalMs = t.ciPollIntervalSeconds * 1000;
  if (t.ciTimeoutMinutes !== undefined) out.ciTimeoutMs = t.ciTimeoutMinutes * 60_000;
  if (t.mergePollIntervalSeconds !== undefined)
    out.mergePollIntervalMs = t.mergePollIntervalSeconds * 1000;
  if (t.mergeTimeoutMinutes !== undefined) out.mergeTimeoutMs = t.mergeTimeoutMinutes * 60_000;
  if (t.turnTimeoutMinutes !== undefined) out.turnTimeoutMs = t.turnTimeoutMinutes * 60_000;
  if (t.commandTimeoutMinutes !== undefined)
    out.commandTimeoutMs = t.commandTimeoutMinutes * 60_000;
  if (t.permissionNoticeMinutes !== undefined)
    out.permissionNoticeMs = t.permissionNoticeMinutes * 60_000;
  return out;
};

/**
 * Research work items for this Project (CYC-447). Left out, or `enabled: false`, means off. `type` and `folder` are
 * names looked up in the tracker; `readRoots` are directories a research session may read (default: `repoRoot`).
 */
export const ResearchSchema = z
  .object({
    enabled: z.boolean(),
    type: text.default("Research"),
    folder: text.default("调研"),
    readRoots: z.array(text).min(1).optional(),
    maxFollowups: whole(0, 20).default(5),
  })
  .strict();

/** Design work items for this Project (CYC-545): the same shape as research, with its own type and folder. */
export const DesignSchema = z
  .object({
    enabled: z.boolean(),
    type: text.default("Design"),
    folder: text.default("设计"),
    readRoots: z.array(text).min(1).optional(),
    maxFollowups: whole(0, 20).default(5),
  })
  .strict();

/**
 * The planning node for this Project (CYC-322): when the Todo column has nothing to take, it refills it from Backlog.
 * Left out, or `enabled: false` (the default), means off. The labels are names looked up in the tracker.
 */
export const PlanningSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** On a work item the planner has rewritten or split, waiting for a person to approve it. */
    pending: text.default("待批准"),
    /** On a work item the planner asked a question about, waiting for an answer. */
    awaitingAnswer: text.default("待回答"),
    /** Put on by a person: the planner leaves the work item alone. */
    skip: text.default("Loop 跳过"),
    /** Put on by a person: the work item goes through the full process (four documents), never the planner. */
    fullProcess: text.default("完整流程"),
    maxPending: whole(1, 50).default(5),
    intervalMinutes: whole(1, 1440).default(30),
    maxSplit: whole(2, 10).default(4),
    /** Minutes between two looks at the Backlog for a change, across the Project's workers. Left out means 5. */
    checkMinutes: whole(1, 60).optional(),
    /** Most work items one round asks a person about (questions in a comment, 待回答). Left out means 3. */
    maxAsk: whole(0, 20).optional(),
  })
  .strict();
export type PlanningFile = z.infer<typeof PlanningSchema>;

/**
 * Review of pull requests a person opened (CYC-540). Left out, or `enabled: false` (the default), means off: the loop
 * does not even read the pull requests.
 */
export const PrReviewSchema = z
  .object({
    enabled: z.boolean().default(false),
    maxReviewsPerPr: whole(1, 50).default(5),
  })
  .strict();

/** The operator agent (CYC-486): `blockedThreshold` Blocked tickets wake it; it also looks at the Project every `inspectIntervalMinutes`. */
export const OperatorSchema = z
  .object({
    blockedThreshold: whole(1, 50).default(3),
    inspectIntervalMinutes: whole(15, 1440).default(60),
  })
  .strict();

/** Execution mode for worktree and verification operations (CYC-594): `"local"` (default) or `"daemon"`. */
export const WorkspaceModeSchema = z.enum(["local", "daemon"]);

/** Virtual repository identifier prefix used in cloud `daemon` mode when no local `repoRoot` is configured (CYC-595). */
export const VIRTUAL_REPO_PREFIX = "@repo/";

const isSafeSlug = (slug: string): boolean => {
  if (slug === "repository" || !/^[\w.-]+(?:\/[\w.-]+)+$/.test(slug)) return false;
  return !slug.split("/").some((part) => part === "" || part === "." || part === "..");
};

/** Extracts a safe `<owner>/<repo>` slug from a repository URL, or `undefined` when it cannot be parsed safely. */
export const parseRepoSlug = (url: string): string | undefined => {
  const slug = repoDisplayName(url);
  return isSafeSlug(slug) ? slug : undefined;
};

/** Whether `path` is a valid virtual repository identifier (`@repo/<owner>/<repo>`). */
export const isVirtualRepoRoot = (path: string): boolean =>
  path.startsWith(VIRTUAL_REPO_PREFIX) && isSafeSlug(path.slice(VIRTUAL_REPO_PREFIX.length));

/** Parent directory for a repo-keyed bare delivery repository: `<baseDir>/repos/<owner>/<repo>`. */
export const deliveryRepoParentDir = (baseDir: string, slug: string): string => {
  if (!isSafeSlug(slug)) throw new Error(`invalid repository slug: ${slug}`);
  return join(baseDir, "repos", ...slug.split("/"));
};

/** A branch name the loop may pass to git: no leading dash, no `..`, nothing but name characters. */
const branch = z
  .string()
  .trim()
  .regex(/^(?!-)(?!.*\.\.)[\w./-]+$/, "not a branch name");

/** Repository metadata (used for delivery.git and `gh --repo`, CYC-478). */
const RepoSchema = z.object({
  url: text,
  /** Checked in `parseConfigFile`, so the error can name the Project. `github` or `gitlab` (CYC-397). */
  forge: z.string().optional(),
  /** GitLab access token (`api` scope, sent as PRIVATE-TOKEN). Only the forge holds it; never logged. */
  token: text.optional(),
  /** How GitLab merges; left out keeps the current behaviour (squash). */
  mergeMethod: z.enum(["squash", "ff"]).optional(),
  /** Required CI check names; a name also matches parallel shards such as `unit-host 1/2`. Left out means the defaults. */
  ciChecks: z.array(text).min(1).optional(),
  /** The branch work items start from and merge into; left out means `main` (CYC-610). */
  defaultBranch: branch.optional(),
  /**
   * D4.2: `false` leaves a merge request the review passes for a person to merge. Left out means `true` (the loop
   * merges, as before). A new GitLab Project must say which (`create_project`); an older one left out is let be.
   */
  autoMerge: z.boolean().optional(),
});

export const ConfigFileSchema = z.object({
  /** Absolute path of the repository, or `@repo/<owner>/<repo>` (may be omitted in `"daemon"` mode, CYC-595). */
  repoRoot: text.optional(),
  /** itsaplan project key, e.g. `CYC`, or `<team>.KEY` when the bare key is ambiguous. */
  projectKey: text,
  /** Where runs, events and the lock live. May be omitted in cloud `"daemon"` mode with shared `loop.db` (CYC-595). */
  stateDir: text.optional(),
  /** Where worktree git/verify/context operations execute (`"local"` default; `"daemon"` requires `repo.url`). */
  workspaceMode: WorkspaceModeSchema.default("local"),
  /** itsaplan key. Only the loop holds it. */
  planKey: text,
  planUrl: text.default("https://plan.ops.shrimpdot.ai/api/mcp"),
  /** Names looked up in `get_project`. */
  autoLabel: text.default("auto"),
  featureType: text.default("Feature"),
  bugType: text.default("Bug"),
  devAgent: agent.optional(),
  qaAgent: agent.optional(),
  reviewAgent: agent.optional(),
  /** Model and thinking effort per role; left out means the agent's own default. */
  devModel: text.optional(),
  qaModel: text.optional(),
  reviewModel: text.optional(),
  devEffort: text.optional(),
  qaEffort: text.optional(),
  reviewEffort: text.optional(),
  /** Workers for this Project (CYC-433); `--workers` overrides it. */
  workers: z.number().int().positive().optional(),
  repo: RepoSchema.optional(),
  /** Minutes the loop stops taking new work items while the daemon has a downloaded version waiting to switch (CYC-561). 0 means not at all. */
  daemonUpdateHoldMinutes: whole(0, 60).default(10),
  /** Counts, timeouts and the idle interval (CYC-441). Read again before every step while the loop runs. */
  tuning: TuningSchema.optional(),
  research: ResearchSchema.optional(),
  design: DesignSchema.optional(),
  planning: PlanningSchema.optional(),
  prReview: PrReviewSchema.optional(),
  operator: OperatorSchema.optional(),
  /** Role slots and lease timing for node scheduling (CYC-575). */
  concurrency: ConcurrencySchema.optional(),
  /** D8: what the loop does after it hands a work item over. */
  delivery: z
    .object({
      /** Move a work item from In Review to Done once its merge request is merged. Left out means off. */
      moveToDoneOnMerge: z.boolean().default(false),
    })
    .strict()
    .optional(),
  /**
   * D23 N2: read a small work item's execution graph from its own body, under 「## 执行图」 (as a Plan document's), and
   * run it as written instead of planning one. Left out: off.
   */
  graphFromIssueBody: z.boolean().optional(),
  /** The Project's own install, gate and acceptance commands (D5). Left out: the bun rules. */
  verification: VerificationSchema.optional(),
});
/** As parsed: `repoRoot` is always resolved (absolute path or `@repo/<owner>/<repo>`); `stateDir` may be omitted in cloud daemon mode. */
export type ConfigFile = Omit<
  z.infer<typeof ConfigFileSchema>,
  "repoRoot" | "research" | "design"
> & {
  repoRoot: string;
  research?: z.infer<typeof ResearchSchema> & { readRoots: string[] };
  design?: z.infer<typeof DesignSchema> & { readRoots: string[] };
};

/** `~` and `~/x` are the home directory; anything else is taken as written. */
const expandHome = (path: string): string =>
  path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;

/** `invalid tuning.maxFixRounds: ...` for every bad field, so a person sees all of them at once. */
const describeIssues = (error: z.ZodError): string =>
  error.issues
    .map(
      (i) =>
        `invalid ${["tuning", ...i.path.filter((p) => p !== "tuning")].join(".")}: ${i.message}`,
    )
    .join("; ");

const LOCAL_REQUIRED = ["repoRoot", "projectKey", "stateDir", "planKey"] as const;
const DAEMON_REQUIRED = ["projectKey", "planKey"] as const;

export const parseConfigFile = (raw: string, source = "config"): ConfigFile => {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`${source}: not valid JSON`);
  }
  const body = typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
  const required = body.workspaceMode === "daemon" ? DAEMON_REQUIRED : LOCAL_REQUIRED;
  const missing = required.filter((name) => {
    const v = body[name];
    return typeof v !== "string" || v.trim() === "";
  });
  if (missing.length > 0) throw new Error(`${source}: missing required ${missing.join(", ")}`);
  const parsed = ConfigFileSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue?.path[0] === "tuning") throw new Error(`${source}: ${describeIssues(parsed.error)}`);
    if (issue?.path[0] === "verification")
      throw new Error(
        `${source}: Project ${String(body.projectKey)}: invalid ${issue.path.join(".")}: ${issue.message}`,
      );
    throw new Error(`${source}: invalid ${issue?.path.join(".") ?? "value"}: ${issue?.message}`);
  }
  if (parsed.data.workspaceMode === "daemon" && parsed.data.repo?.url === undefined) {
    throw new Error(
      `${source}: Project ${parsed.data.projectKey}: repo.url is required when workspaceMode is "daemon"`,
    );
  }
  const forge = parsed.data.repo?.forge;
  if (forge !== undefined && forge !== "github" && forge !== "gitlab")
    throw new Error(
      `${source}: Project ${parsed.data.projectKey}: unsupported repo.forge "${forge}"; supported: "github", "gitlab"`,
    );
  if (forge === "gitlab") {
    const repo = parsed.data.repo;
    if (repo?.token === undefined)
      throw new Error(
        `${source}: Project ${parsed.data.projectKey}: repo.token is required for forge "gitlab"`,
      );
    if (parseGitlabUrl(repo.url) === null)
      throw new Error(
        `${source}: Project ${parsed.data.projectKey}: repo.url is not a GitLab project URL`,
      );
  }
  let repoRoot: string;
  if (parsed.data.repoRoot === undefined) {
    const slug =
      parsed.data.repo?.url !== undefined ? parseRepoSlug(parsed.data.repo.url) : undefined;
    if (slug === undefined) {
      throw new Error(
        `${source}: Project ${parsed.data.projectKey}: repo.url must include owner/repo when repoRoot is omitted`,
      );
    }
    repoRoot = `${VIRTUAL_REPO_PREFIX}${slug}`;
  } else if (parsed.data.workspaceMode === "daemon" && isVirtualRepoRoot(parsed.data.repoRoot)) {
    repoRoot = parsed.data.repoRoot;
  } else {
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
  resolveConcurrency(parsed.data.concurrency, source);
  const { research, design, stateDir: _rawStateDir, repoRoot: _rawRepoRoot, ...rest } = parsed.data;
  const rootsOf = (name: string, roots: string[] | undefined) =>
    (roots ?? [repoRoot]).map((root) => {
      if (isVirtualRepoRoot(root)) return root;
      const path = expandHome(root);
      if (!isAbsolute(path))
        throw new Error(`${source}: ${name}.readRoots must be absolute paths (got ${root})`);
      return resolve(path);
    });
  return {
    ...rest,
    repoRoot,
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(research !== undefined
      ? { research: { ...research, readRoots: rootsOf("research", research.readRoots) } }
      : {}),
    ...(design !== undefined
      ? { design: { ...design, readRoots: rootsOf("design", design.readRoots) } }
      : {}),
  };
};

/**
 * The file's top-level `maxConcurrent` (CYC-398): the most steps all Projects run at once. Left out means no limit
 * (undefined). Anything but a positive integer throws, naming the field. Works for the one-Project form too.
 */
export const parseMaxConcurrent = (raw: string, source = "config"): number | undefined => {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`${source}: not valid JSON`);
  }
  const value =
    typeof json === "object" && json !== null
      ? (json as Record<string, unknown>).maxConcurrent
      : undefined;
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
    throw new Error(`${source}: invalid maxConcurrent: must be a positive integer`);
  return value;
};

/**
 * A file lists Projects as `{ "projects": [ {...}, {...} ] }`; a file that is one Project's fields (CYC-392) still
 * works and means a list of one. Two Projects must not share a projectKey or an explicit stateDir.
 */
export const parseConfigFiles = (raw: string, source = "config"): ConfigFile[] => {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`${source}: not valid JSON`);
  }
  parseMaxConcurrent(raw, source);
  const list = (json as { projects?: unknown } | null)?.projects;
  if (list === undefined) return [parseConfigFile(raw, source)];
  if (!Array.isArray(list) || list.length === 0)
    throw new Error(`${source}: projects must be a non-empty list`);
  const projects = list.map((item, at) =>
    parseConfigFile(JSON.stringify(item), `${source}: projects[${at}]`),
  );
  const seenKeys = new Set<string>();
  const seenDirs = new Map<string, string>();
  for (const p of projects) {
    if (seenKeys.has(p.projectKey)) {
      throw new Error(`${source}: duplicate projectKey ${p.projectKey}`);
    }
    seenKeys.add(p.projectKey);
    if (p.stateDir !== undefined) {
      const other = seenDirs.get(p.stateDir);
      if (other !== undefined)
        throw new Error(
          `${source}: projects ${other} and ${p.projectKey} share stateDir ${p.stateDir}; each Project needs its own`,
        );
      seenDirs.set(p.stateDir, p.projectKey);
    }
  }
  return projects;
};

/**
 * What cloud keeps of a Project besides its identity (CYC-610): every loop setting, as written in a `loop.json` entry,
 * minus the fields cloud owns as columns (key, tracker key, repository address and token) and the ones that only
 * make sense on one machine (`repoRoot`, `stateDir`, `workspaceMode`). Strict, so a misspelt field is refused.
 */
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
export type ProjectSettings = z.input<typeof ProjectSettingsSchema>;

/** A Project as cloud stores it (CYC-610). */
export type CloudProject = {
  projectKey: string;
  planUrl: string;
  planKey: string;
  repo: { forge: "github" | "gitlab"; url: string; defaultBranch: string; token?: string | null };
  settings: unknown;
};

/**
 * The loop's configuration for a Project cloud stores: always `"daemon"` mode, checked exactly like a `loop.json`
 * entry. Throws with the same messages; the message never contains the tracker key or the repository token.
 */
export const projectConfigFile = (project: CloudProject, source = "project"): ConfigFile => {
  const settings = ProjectSettingsSchema.safeParse(project.settings ?? {});
  if (!settings.success) {
    const issue = settings.error.issues[0];
    throw new Error(
      `${source}: invalid settings.${issue?.path.join(".") ?? "value"}: ${issue?.message}`,
    );
  }
  const { repo, ...rest } = settings.data;
  return parseConfigFile(
    JSON.stringify({
      ...rest,
      projectKey: project.projectKey,
      planKey: project.planKey,
      planUrl: project.planUrl,
      workspaceMode: "daemon",
      repo: {
        ...repo,
        url: project.repo.url,
        forge: project.repo.forge,
        defaultBranch: project.repo.defaultBranch,
        ...(project.repo.token ? { token: project.repo.token } : {}),
      },
    }),
    source,
  );
};
