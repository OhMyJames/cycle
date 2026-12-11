import type { Database } from "bun:sqlite";
import { LoopApiHandler, type ProjectApi, sessionOfId } from "./api.ts";
import * as Cfg from "./config-file.ts";
import { SqliteStore } from "./db/store.ts";
import { deadlineFor, recordHeartbeat, WORKER_BEAT_KEY } from "./engine/waiting.ts";
import { effectiveWorkers } from "./loop.ts";
import { Operator } from "./operator/index.ts";
import { fireWaiting, PermissionNotices } from "./permission-notice.ts";
import { Pipeline } from "./pipeline.ts";
import { DEFAULT_TIMEOUT_MS, PlanTracker } from "./plan-mcp.ts";
import { devShapes } from "./policy.ts";
import { daemonWorkspace } from "./ports/daemon-workspace.ts";
import type { TicketDocumentsPort } from "./ports/documents.ts";
import { errMsg } from "./ports/forge.ts";
import { type DeliveryRepo, initDeliveryRepo } from "./ports/git.ts";
import { githubForge } from "./ports/github.ts";
import { gitlabForge } from "./ports/gitlab.ts";
import { DaemonSessions, type SharedDaemonClient } from "./ports/sessions.ts";
import { docsBaseOf } from "./pr.ts";
import { type LoopFields, resolveLoopFields, resolveProject } from "./project.ts";
import { runCommand } from "./runner.ts";
import type { SecretKind } from "./secrets.ts";
import { repoDisplayName } from "./server.ts";
import { DEFAULT_CHECK_MINUTES, DEFAULT_MAX_ASK, defaultConfig } from "./types.ts";

type SetUpFlags = {
  dataDir: string;
  once?: boolean;
  dryRun?: boolean;
  workersFlag?: number | undefined;
};
type SetUpRuntime = { stopped: () => boolean; log: (line: string) => void; sharedDb?: Database };
export type SetUpOptions = SetUpFlags &
  SetUpRuntime & {
    loopDir?: string;
    sharedClient?: SharedDaemonClient;
    ticketDocuments?: TicketDocumentsPort;
    readTuning: () => Promise<Cfg.Tuning>;
  };
type PipeView = Pick<Pipeline, "watch" | "intervalSeconds"> & {
  step: () => Promise<{ status: string }>;
};
export type ProjectUnit = {
  name: string;
  pipeline: PipeView;
  release: () => Promise<void>;
  close: () => Promise<void>;
  workers: number;
  beat?: () => void;
  api?: ProjectApi;
};

const ghHostFromUrl = (url?: string): string | undefined => {
  if (!url?.startsWith("https://")) return undefined;
  try {
    const host = new URL(url).host;
    return host && host !== "github.com" && /^[A-Za-z0-9.:-]+$/.test(host) ? host : undefined;
  } catch {
    return undefined;
  }
};
const ROLE_OVERRIDES =
  "devAgent qaAgent reviewAgent devModel qaModel reviewModel devEffort qaEffort reviewEffort".split(
    " ",
  ) as readonly (keyof Cfg.ConfigFile)[];

export const setUpProject = async (file: Cfg.ConfigFile, o: SetUpOptions): Promise<ProjectUnit> => {
  const { dataDir, workersFlag, sharedDb } = o;
  const clock = { now: () => new Date() };
  const baseDir = o.loopDir ?? file.stateDir ?? dataDir;
  const stateDir = file.stateDir ?? baseDir;
  const name = file.projectKey;
  const plog = (line: string) => o.log(`[${name}] ${line}`);
  const timeoutSec = file.tuning?.trackerTimeoutSeconds;
  const tracker = new PlanTracker({
    url: file.planUrl,
    key: file.planKey,
    projectKey: name,
    ...(timeoutSec !== undefined ? { timeoutMs: timeoutSec * 1000 } : {}),
  });
  const research = file.research?.enabled === true ? file.research : null;
  const design = file.design?.enabled === true ? file.design : null;
  const planning = file.planning?.enabled === true ? file.planning : null;
  const docs = research || design ? await tracker.listDocuments() : undefined;
  const docInput = (d: { type: string; folder: string } | null) =>
    d ? { type: d.type, folder: d.folder, documents: docs ?? [] } : undefined;
  const docConfig = <F extends object>(
    spec: { readRoots: string[]; maxFollowups: number } | null,
    found: F | null,
  ) =>
    spec && found ? { ...found, readRoots: spec.readRoots, maxFollowups: spec.maxFollowups } : null;
  const {
    research: found,
    design: designFound,
    planning: planned,
    ...setup
  } = resolveProject(
    await tracker.getProject(),
    file,
    docInput(research),
    planning ?? undefined,
    docInput(design),
  );
  tracker.setColumns(setup.columns);
  if (planned) tracker.setBacklogColumn(planned.backlogColumn);
  let loopFields: LoopFields | null = null;
  try {
    const resolved = resolveLoopFields(await tracker.getCustomFields());
    if ("fields" in resolved) loopFields = resolved.fields;
    else plog(`warning: the phase fields are off: ${resolved.problem}`);
  } catch (err) {
    plog(`warning: the phase fields are off: list_custom_fields failed: ${errMsg(err)}`);
  }
  tracker.setLoopFields(loopFields);
  const roleOverrides: Record<string, unknown> = {};
  for (const k of ROLE_OVERRIDES) if (file[k] !== undefined) roleOverrides[k] = file[k];
  const planCfg =
    planning && planned
      ? {
          ...planned,
          maxPending: planning.maxPending,
          intervalMinutes: planning.intervalMinutes,
          maxSplit: planning.maxSplit,
          checkMinutes: planning.checkMinutes ?? DEFAULT_CHECK_MINUTES,
          maxAsk: planning.maxAsk ?? DEFAULT_MAX_ASK,
        }
      : null;
  const branchCfg = file.repo?.defaultBranch
    ? { baseBranch: file.repo.defaultBranch, baseRef: `origin/${file.repo.defaultBranch}` }
    : {};
  const config = {
    ...defaultConfig({ repoRoot: file.repoRoot, stateDir, ...setup }),
    workspaceMode: "daemon" as const,
    docsBase: docsBaseOf(file.planUrl, name),
    ...branchCfg,
    ...(file.repo?.ciChecks ? { ciChecks: [...file.repo.ciChecks] } : {}),
    daemonUpdateHoldMinutes: file.daemonUpdateHoldMinutes,
    ...roleOverrides,
    research: docConfig(research, found),
    design: docConfig(design, designFound),
    planning: planCfg,
    prReview:
      file.prReview?.enabled === true ? { maxReviewsPerPr: file.prReview.maxReviewsPerPr } : null,
    operator: {
      blockedThreshold: file.operator?.blockedThreshold ?? 3,
      inspectIntervalMinutes: file.operator?.inspectIntervalMinutes ?? 60,
    },
    verification: file.verification ?? null,
    autoMerge: file.repo?.autoMerge ?? true,
    moveToDoneOnMerge: file.delivery?.moveToDoneOnMerge ?? false,
    graphFromIssueBody: file.graphFromIssueBody ?? false,
  };
  if (file.repo?.forge === "gitlab" && file.repo.autoMerge === undefined)
    plog("warning: repo.autoMerge is not set for a GitLab Project; the loop merges as before");
  const noticeMs = (t: Cfg.Tuning) => (t.permissionNoticeMinutes ?? 0) * 60_000;
  let permissionNoticeMs = noticeMs(file.tuning ?? {});
  const tuning = {
    initial: file.tuning ?? {},
    reload: async () => {
      const next = await o.readTuning();
      permissionNoticeMs = noticeMs(next);
      const s = next.trackerTimeoutSeconds;
      tracker.setTimeoutMs(s !== undefined ? s * 1000 : DEFAULT_TIMEOUT_MS);
      return next;
    },
  };
  const store = sharedDb
    ? SqliteStore.forProject(sharedDb, baseDir, name, clock.now)
    : SqliteStore.open(stateDir, clock.now);
  const permissionNotice = (
    key: string,
    sid: string,
    title: string,
    session: NonNullable<ReturnType<typeof sessionOfId>> | { kind: "triage"; id: string },
  ) =>
    store.notice(
      key,
      "permission",
      title || `${session.kind} session is waiting for a person`,
      `permission:${sid}:${clock.now().toISOString()}`,
      session,
    );
  const waiting = async (sid: string, title: string): Promise<void> => {
    const run = (await store.unfinished()).find((r) => sessionOfId(r, sid) !== undefined);
    if (run) {
      recordHeartbeat(store, run.key, { phase: run.phase, waitingOn: "person", deadline: null });
      store.event(run.key, "permission_pending");
      const session = sessionOfId(run, sid);
      if (session) permissionNotice(run.key, sid, title, session);
      return;
    }
    const round = store.unfinishedPlans().find((r) => r.triageSessionId === sid);
    if (round) permissionNotice(`plan-${round.id}`, sid, title, { kind: "triage", id: sid });
  };
  const notices = new PermissionNotices({
    delayMs: () => permissionNoticeMs,
    now: clock.now,
    fire: async (sid, title, since) => {
      await fireWaiting(
        {
          store,
          reconcile: pipeline.reconciler,
          now: clock.now,
          stillWaiting: (s) => sessions.waitingIn(s) > 0,
          sessionKind: (r, s) => sessionOfId(r, s)?.kind,
        },
        sid,
        title,
        since,
      );
    },
  });
  const answered = async (sid: string): Promise<void> => {
    notices.answered(sid);
    const run = (await store.unfinished()).find((r) => sessionOfId(r, sid) !== undefined);
    if (run && run.phase !== "blocked" && run.phase !== "done")
      recordHeartbeat(store, run.key, {
        phase: run.phase,
        waitingOn: "session",
        deadline: deadlineFor("session", clock.now(), config),
      });
  };
  if (!o.sharedClient) {
    store.close();
    throw new Error("refusing to start: sharedClient is required");
  }
  const onWait = (sid: string, title: string) => {
    plog(`waiting for a person in session ${sid}: ${title}`);
    void waiting(sid, title);
    notices.waiting(sid, title);
  };
  const sessions = new DaemonSessions(
    o.sharedClient,
    onWait,
    (run, k, d) => store.event(run, k, d),
    (sid) => void answered(sid),
    name,
    (r) => config.roles[r].plugins,
    "daemon",
    devShapes(config.verification),
  );
  const onRedact = (kinds: SecretKind[], runKey = "outbound") =>
    store.event(runKey, "secrets_redacted", { kinds: kinds.join(",") });
  tracker.setOnRedact((kinds, issueKey) => onRedact(kinds, issueKey));
  const repoUrl = file.repo?.url;
  if (!repoUrl) throw new Error(`refusing to start: Project ${name} requires repo.url`);
  const onTamper = (reason: string) => {
    plog(`security notice: ${reason}`);
    store.notice(name, "supervisor", reason, `git-tamper:${name}:${clock.now().toISOString()}`);
  };
  let deliveryRepo: DeliveryRepo;
  try {
    const slug = Cfg.parseRepoSlug(repoUrl);
    const parent =
      (sharedDb || file.stateDir === undefined) && slug
        ? Cfg.deliveryRepoParentDir(baseDir, slug)
        : stateDir;
    deliveryRepo = await initDeliveryRepo(parent, repoUrl, runCommand, process.env);
    await sessions.start();
    if (o.sharedClient.state === "connected") {
      if (sessions.worktreeClient.capabilities.worktreeExec !== true)
        throw new Error("refusing to start: daemon does not advertise worktreeExec");
      if (!Cfg.isVirtualRepoRoot(file.repoRoot)) {
        const originRef = `refs/remotes/origin/${config.baseBranch}`;
        const probeArgs = {
          op: "has_commit" as const,
          repoRoot: file.repoRoot,
          sha: "0".repeat(40),
          ref: originRef,
          timeoutMs: 15_000,
        };
        const probed = await sessions.worktreeClient.worktreeGit(probeArgs).catch((e) => {
          throw new Error(`refusing to start: repo probe failed (${errMsg(e)})`);
        });
        if (probed.refSha === null)
          throw new Error(`refusing to start: ${originRef} is missing on daemon repository`);
      }
    }
  } catch (err) {
    await sessions.close().catch(() => {});
    store.close();
    throw err;
  }
  const repoSlug = repoDisplayName(repoUrl);
  if (config.prReview !== null && repoSlug === "repository")
    plog(
      "warning: prReview is enabled but the repository slug cannot be resolved; it will stay idle",
    );
  const ghHost = ghHostFromUrl(repoUrl);
  const ghEnvMap = file.repo?.token
    ? { ...process.env, GH_TOKEN: file.repo.token, ...(ghHost ? { GH_HOST: ghHost } : {}) }
    : process.env;
  const forge =
    file.repo?.forge === "gitlab"
      ? gitlabForge({
          url: repoUrl,
          token: file.repo.token ?? "",
          ...(file.repo.mergeMethod ? { mergeMethod: file.repo.mergeMethod } : {}),
          ...(file.repo.ciChecks ? { ciChecks: file.repo.ciChecks } : {}),
          onRedact: (kinds) => onRedact(kinds, "forge"),
        })
      : githubForge({
          exec: runCommand,
          env: ghEnvMap,
          ...(repoSlug !== "repository" ? { repo: repoSlug } : {}),
          stateDir,
          onRedact: (kinds) => onRedact(kinds, "forge"),
        });
  const onFloorHit = (hits: string[], branch: string, headSha: string) => {
    const reason = `推送分支 ${branch} 触及路径底线（将由合并门禁升级人工合并）：${hits.join("、")}`;
    plog(`security notice: ${reason}`);
    store.event(name, "push_floor_hit", { count: hits.length });
    store.notice(name, "supervisor", reason, `push-floor-hit:${name}:${branch}:${headSha}`);
  };
  const auth = file.repo?.token
    ? {
        forge: (file.repo.forge === "gitlab" ? "gitlab" : "github") as "gitlab" | "github",
        repoUrl,
        token: file.repo.token,
      }
    : undefined;
  const workspace = daemonWorkspace({
    client: sessions.worktreeClient,
    exec: runCommand,
    env: process.env,
    repoRoot: config.repoRoot,
    baseBranch: config.baseBranch,
    baseRef: config.baseRef,
    stateDir: config.stateDir,
    delivery: { repo: deliveryRepo, onTamper },
    ...(auth ? { auth } : {}),
    onFloorHit,
  });
  const pipeCfg = {
    ...config,
    projectKey: name,
    repoSlug: repoSlug !== "repository" ? repoSlug : null,
  };
  const pipeline = new Pipeline({
    config: pipeCfg,
    tracker,
    sessions,
    exec: runCommand,
    forge,
    workspace,
    store,
    clock,
    log: plog,
    env: process.env,
    stopped: o.stopped,
    tuning,
    planInIntake: o.once === true,
    ...(o.ticketDocuments ? { ticketDocuments: o.ticketDocuments } : {}),
  });
  const workers = effectiveWorkers({
    once: o.once === true,
    flag: workersFlag,
    file: file.workers,
  });
  if (workers > 4)
    plog(`warning: ${workers} workers; each one holds a session and a worktree, watch memory`);
  const labels = {
    auto: file.autoLabel,
    pending: file.planning?.pending ?? "待批准",
    skip: file.planning?.skip ?? "Loop 跳过",
    fullProcess: file.planning?.fullProcess ?? "完整流程",
  };
  const eligibility = {
    maxCriteria: config.maxCriteria,
    featureType: file.featureType,
    bugType: file.bugType,
    ...(research ? { researchType: research.type } : {}),
    ...(design ? { designType: design.type } : {}),
  };
  const api: ProjectApi = {
    projectKey: name,
    tracker,
    store,
    labels,
    eligibility,
    verification: config.verification,
    graphFromIssueBody: config.graphFromIssueBody,
    workers,
    cancelRun: (key) => pipeline.cancelRun(key),
    runIfInactive: (key, fn) => pipeline.runIfInactive(key, fn),
    readSession: (sessionId, opts) => sessions.readSession(sessionId, opts),
    answerPermission: (sessionId, requestId, decision, actor) =>
      sessions.answerPermission(sessionId, requestId, decision, actor),
    hasSession: (sessionId) => sessions.hasSession(sessionId),
  };
  const sharedClient = o.sharedClient;
  const handler = new LoopApiHandler({
    version: "operator",
    startedAt: clock.now(),
    now: clock.now,
    log: () => {},
    projects: [api],
    listAgents: () => sharedClient.client.agents().then((r) => r.agents),
  });
  const operator = new Operator({
    config,
    project: api,
    handler,
    sessions,
    workspace,
    now: clock.now,
    log: plog,
    stopped: o.stopped,
    planning: { step: () => pipeline.planStep() },
  });
  const pipeView: PipeView = {
    step: async () => (o.once !== true ? await operator.tickStep() : null) ?? pipeline.step(),
    watch: () => pipeline.watch(),
    get intervalSeconds() {
      return pipeline.intervalSeconds;
    },
  };
  const close = async () => {
    notices.close();
    await sessions.close();
    store.close();
  };
  const beat = () =>
    recordHeartbeat(store, WORKER_BEAT_KEY, { phase: "alive", waitingOn: "idle", deadline: null });
  return { name, pipeline: pipeView, release: async () => {}, close, workers, beat, api };
};
