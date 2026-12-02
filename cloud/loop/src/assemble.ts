// Everything one Project owns: tracker, store, lock, daemon connection, pipeline. Shared by the CLI and the server.

import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LoopApiHandler, type ProjectApi, sessionOfId } from "./api.ts";
import {
  type ConfigFile,
  deliveryRepoParentDir,
  parseRepoSlug,
  type Tuning,
} from "./config-file.ts";
import { type ImportResult, importLegacyState, needsImport } from "./db/import.ts";
import { openLoopStore, SqliteStore } from "./db/store.ts";
import { deadlineFor, recordHeartbeat, WORKER_BEAT_KEY } from "./engine/heartbeat.ts";
import { PermissionNotices, permissionComment, tellWaiting } from "./engine/permission-notice.ts";
import { deliveryEnvFor } from "./env.ts";
import { resolveConcurrency } from "./lease-config.ts";
import { effectiveWorkers } from "./loop.ts";
import { Operator } from "./operator/index.ts";
import { Pipeline } from "./pipeline.ts";
import { DEFAULT_TIMEOUT_MS, PlanTracker } from "./plan-mcp.ts";
import { devShapes } from "./policy.ts";
import { daemonWorkspace } from "./ports/daemon-workspace.ts";
import {
  type DeliveryConfig,
  type DeliveryRepo,
  gitWorkspace,
  initDeliveryRepo,
  inspectRepoGitConfig,
  originUrlFromGitConfig,
  repoGitConfigPath,
} from "./ports/git.ts";
import { githubForge } from "./ports/github.ts";
import { gitlabForge } from "./ports/gitlab.ts";
import { DaemonSessions, type SharedDaemonClient } from "./ports/sessions.ts";
import { docsBaseOf } from "./pr.ts";
import { type LoopFields, resolveLoopFields, resolveProject } from "./project.ts";
import { repoDisplayName } from "./projects.ts";
import { runCommand } from "./runner.ts";
import type { SecretKind } from "./secrets.ts";
import { acquireLock } from "./store.ts";
import { DEFAULT_CHECK_MINUTES, DEFAULT_MAX_ASK, defaultConfig } from "./types.ts";

export type SetUpOptions = {
  dataDir: string;
  once: boolean;
  dryRun: boolean;
  workersFlag: number | undefined;
  stopped: () => boolean;
  log: (line: string) => void;
  /** Shared single-DB handle for multi-project hosting (CYC-595). When set, `SqliteStore.forProject` is used. */
  sharedDb?: Database;
  /** Shared Loop base directory (`/data/loop`), used for `repos/`, `plans/`, and `tmp/` when `stateDir` is omitted or `sharedDb` is set. */
  loopDir?: string;
  /** Shared reverse-connected executor client in `cloud/gateway` mode (CYC-595). When set, skips local daemon.sock and blocking startup probe. */
  sharedClient?: SharedDaemonClient;
  /** Reads this Project's `tuning` now; asked before every step (CYC-610: cloud keeps it in its own store). */
  readTuning: () => Promise<Tuning>;
};

export type ProjectUnit = {
  name: string;
  pipeline: Pick<Pipeline, "watch" | "intervalSeconds"> & {
    step: () => Promise<{ status: string }>;
  };
  release: () => Promise<void>;
  close: () => Promise<void>;
  workers: number;
  /** Emits a liveness heartbeat so the supervisor knows the Work loop is responsive even during long turns (CYC-484). */
  beat?: () => void;
  /** What the `loop/` methods use of this Project (CYC-482). */
  api?: ProjectApi;
};

export const setUpProject = async (file: ConfigFile, o: SetUpOptions): Promise<ProjectUnit> => {
  const { dataDir, once, dryRun, workersFlag, sharedDb } = o;
  const clock = { now: () => new Date() };
  const baseDir = o.loopDir ?? file.stateDir ?? dataDir;
  const stateDir = file.stateDir ?? baseDir;
  const name = file.projectKey;
  const plog = (line: string) => o.log(`[${name}] ${line}`);
  const tracker = new PlanTracker({
    url: file.planUrl,
    key: file.planKey,
    projectKey: file.projectKey,
    ...(file.tuning?.trackerTimeoutSeconds !== undefined
      ? { timeoutMs: file.tuning.trackerTimeoutSeconds * 1000 }
      : {}),
  });
  // Research (CYC-447) is resolved only when it is on; the folder is a document, which `get_project` does not list.
  const research = file.research?.enabled === true ? file.research : null;
  const design = file.design?.enabled === true ? file.design : null;
  // The planning node (CYC-322), likewise only when it is on.
  const planning = file.planning?.enabled === true ? file.planning : null;
  const {
    research: found,
    design: designFound,
    planning: planned,
    ...setup
  } = resolveProject(
    await tracker.getProject(),
    file,
    research === null
      ? undefined
      : {
          type: research.type,
          folder: research.folder,
          documents: await tracker.listDocuments(),
        },
    planning ?? undefined,
    design === null
      ? undefined
      : {
          type: design.type,
          folder: design.folder,
          documents: await tracker.listDocuments(),
        },
  );
  tracker.setColumns(setup.columns);
  if (planned !== null) tracker.setBacklogColumn(planned.backlogColumn);
  // The phase fields only mirror the run: if they cannot be used, say why once and do not write them.
  let loopFields: LoopFields | null = null;
  try {
    const resolved = resolveLoopFields(await tracker.getCustomFields());
    if ("fields" in resolved) loopFields = resolved.fields;
    else plog(`warning: the phase fields are off: ${resolved.problem}`);
  } catch (error) {
    plog(
      `warning: the phase fields are off: list_custom_fields failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  tracker.setLoopFields(loopFields);
  const config = {
    ...defaultConfig({ repoRoot: file.repoRoot, stateDir, ...setup }),
    workspaceMode: file.workspaceMode,
    ...(file.repo?.defaultBranch !== undefined
      ? { baseBranch: file.repo.defaultBranch, baseRef: `origin/${file.repo.defaultBranch}` }
      : {}),
    docsBase: docsBaseOf(file.planUrl, file.projectKey),
    ...(file.repo?.ciChecks !== undefined ? { ciChecks: [...file.repo.ciChecks] } : {}),
    daemonUpdateHoldMinutes: file.daemonUpdateHoldMinutes,
    concurrency: resolveConcurrency(file.concurrency, file.projectKey),
    ...(file.devAgent !== undefined ? { devAgent: file.devAgent } : {}),
    ...(file.qaAgent !== undefined ? { qaAgent: file.qaAgent } : {}),
    ...(file.reviewAgent !== undefined ? { reviewAgent: file.reviewAgent } : {}),
    ...(file.devModel !== undefined ? { devModel: file.devModel } : {}),
    ...(file.qaModel !== undefined ? { qaModel: file.qaModel } : {}),
    ...(file.reviewModel !== undefined ? { reviewModel: file.reviewModel } : {}),
    ...(file.devEffort !== undefined ? { devEffort: file.devEffort } : {}),
    ...(file.qaEffort !== undefined ? { qaEffort: file.qaEffort } : {}),
    ...(file.reviewEffort !== undefined ? { reviewEffort: file.reviewEffort } : {}),
    research:
      research === null || found === null
        ? null
        : { ...found, readRoots: research.readRoots, maxFollowups: research.maxFollowups },
    design:
      design === null || designFound === null
        ? null
        : { ...designFound, readRoots: design.readRoots, maxFollowups: design.maxFollowups },
    planning:
      planning === null || planned === null
        ? null
        : {
            ...planned,
            maxPending: planning.maxPending,
            intervalMinutes: planning.intervalMinutes,
            maxSplit: planning.maxSplit,
            checkMinutes: planning.checkMinutes ?? DEFAULT_CHECK_MINUTES,
            maxAsk: planning.maxAsk ?? DEFAULT_MAX_ASK,
          },
    prReview:
      file.prReview?.enabled === true ? { maxReviewsPerPr: file.prReview.maxReviewsPerPr } : null,
    operator: {
      blockedThreshold: file.operator?.blockedThreshold ?? 3,
      inspectIntervalMinutes: file.operator?.inspectIntervalMinutes ?? 60,
    },
    dryRun,
    verification: file.verification ?? null,
    autoMerge: file.repo?.autoMerge ?? true,
    moveToDoneOnMerge: file.delivery?.moveToDoneOnMerge ?? false,
    graphFromIssueBody: file.graphFromIssueBody ?? false,
  };
  // D23 N3: a GitLab Project made before the switch did not say; it keeps merging as it did, and the log says so.
  if (file.repo?.forge === "gitlab" && file.repo.autoMerge === undefined)
    plog(
      "warning: repo.autoMerge is not set for a GitLab Project; the loop enables auto-merge as before",
    );
  const tuning = {
    initial: file.tuning ?? {},
    reload: async () => {
      const next = await o.readTuning();
      tracker.setTimeoutMs(
        next.trackerTimeoutSeconds !== undefined
          ? next.trackerTimeoutSeconds * 1000
          : DEFAULT_TIMEOUT_MS,
      );
      return next;
    },
  };
  // In shared single-DB mode (CYC-595), the host process owns the database and there is no per-project lock or legacy import.
  const release = dryRun || sharedDb !== undefined ? async () => {} : await acquireLock(stateDir);
  let imported: ImportResult | null = null;
  if (sharedDb === undefined) {
    try {
      if (!dryRun && needsImport(stateDir)) {
        imported = await importLegacyState(stateDir, clock.now);
        plog(
          `imported ${imported.runs} runs, ${imported.events} events and ${imported.plans} planning rounds into loop.db; stats are the same; the old files are kept as ${imported.kept.join(", ")}`,
        );
      }
    } catch (error) {
      await release();
      throw error;
    }
  }
  // The loop writes intents, which only loop.db holds: a real run creates it when there is nothing to import.
  const store =
    sharedDb !== undefined
      ? SqliteStore.forProject(sharedDb, baseDir, file.projectKey, clock.now, config.concurrency)
      : openLoopStore(stateDir, clock.now, dryRun, config.concurrency);
  if (imported !== null) {
    await store.event("storage", "storage_imported", {
      runs: imported.runs,
      events: imported.events,
      plans: imported.plans,
    });
  }
  // A session waits for a person: the run's event, a `person` heartbeat (never stuck), and a Notice naming the session.
  const waiting = async (sessionId: string, title: string): Promise<void> => {
    const runs = await store.unfinished();
    const run = runs.find((r) => sessionOfId(r, sessionId) !== undefined);
    if (run !== undefined) {
      recordHeartbeat(store, run.key, {
        phase: run.phase,
        waitingOn: "person",
        deadline: null,
      });
      await store.event(run.key, "permission_pending");
      const session = sessionOfId(run, sessionId);
      if (store instanceof SqliteStore && session !== undefined)
        store.notice(
          run.key,
          "permission",
          title === "" ? `${session.kind} session is waiting for a person` : title,
          `permission:${sessionId}:${clock.now().toISOString()}`,
          session,
        );
      return;
    }
    const round = (await store.unfinishedPlans()).find((r) => r.triageSessionId === sessionId);
    if (round !== undefined && store instanceof SqliteStore)
      store.notice(
        `plan-${round.id}`,
        "permission",
        title === "" ? "triage session is waiting for a person" : title,
        `permission:${sessionId}:${clock.now().toISOString()}`,
        { kind: "triage", id: sessionId },
      );
  };
  // D27: a run's session that waits for a person longer than `permissionNoticeMinutes` gets its work item told once.
  const notices = new PermissionNotices({
    delayMs: () =>
      dryRun || !(store instanceof SqliteStore) ? 0 : pipeline.configNow().permissionNoticeMs,
    now: () => clock.now(),
    fire: async (sessionId, title, since) => {
      if (sessions.waitingIn(sessionId) === 0) return;
      const run = (await store.unfinished()).find((r) => sessionOfId(r, sessionId) !== undefined);
      if (run === undefined || run.phase === "blocked" || run.phase === "done") return;
      const session = sessionOfId(run, sessionId);
      const minutes = Math.max(1, Math.round((clock.now().getTime() - since.getTime()) / 60_000));
      await tellWaiting({ store, reconcile: pipeline.reconcile }, run, {
        body: permissionComment({
          phase: run.phase,
          minutes,
          sessionKind: session?.kind ?? "dev",
          title,
        }),
        dedupe: `permission_wait:${sessionId}:${since.toISOString()}`,
        minutes,
      });
    },
  });
  const answered = async (sessionId: string): Promise<void> => {
    notices.answered(sessionId);
    const runs = await store.unfinished();
    const run = runs.find((r) => sessionOfId(r, sessionId) !== undefined);
    if (run !== undefined && run.phase !== "blocked" && run.phase !== "done") {
      recordHeartbeat(store, run.key, {
        phase: run.phase,
        waitingOn: "session",
        deadline: deadlineFor("session", clock.now(), config),
      });
    }
  };
  const sessions = new DaemonSessions(
    o.sharedClient ?? process.env.CYCLE_SOCKET ?? join(dataDir, "daemon.sock"),
    (sessionId, title) => {
      plog(`waiting for a person in session ${sessionId}: ${title}`);
      void waiting(sessionId, title);
      notices.waiting(sessionId, title);
    },
    (run, kind, data) => store.event(run, kind, data),
    (sessionId) => {
      void answered(sessionId);
    },
    file.projectKey,
    (role) => config.roles[role].plugins,
    file.workspaceMode,
    devShapes(config.verification),
  );
  // CYC-478: verify shared repo `.git/config` is clean at startup, initialize `<stateDir>/delivery.git`, and redact
  // any credential-shaped text leaving via GitHub or tracker comments.
  const onRedact = (kinds: SecretKind[], runKey = "outbound") => {
    void store.event(runKey, "secrets_redacted", { kinds: kinds.join(",") });
  };
  tracker.setOnRedact((kinds, issueKey) => onRedact(kinds, issueKey));

  let delivery: DeliveryConfig | undefined;
  let deliveryRepo: DeliveryRepo | undefined;
  let effectiveRepoUrl = file.repo?.url;
  const onTamper = (reason: string) => {
    plog(`security notice: ${reason}`);
    if (store instanceof SqliteStore) {
      store.notice(
        file.projectKey,
        "supervisor",
        reason,
        `git-tamper:${file.projectKey}:${clock.now().toISOString()}`,
      );
    }
  };
  try {
    if (!dryRun) {
      if (file.workspaceMode === "daemon") {
        // CYC-594/CYC-595: in daemon mode Loop never touches local repoRoot/.git/config; delivery.git uses repo.url directly,
        // and in shared-DB / pathless cloud mode is keyed by repository under `<baseDir>/repos/<owner>/<repo>/delivery.git`.
        if (effectiveRepoUrl === undefined) {
          throw new Error(
            `refusing to start: Project ${file.projectKey} requires repo.url when workspaceMode is "daemon"`,
          );
        }
        const slug = parseRepoSlug(effectiveRepoUrl);
        const deliveryParent =
          (sharedDb !== undefined || file.stateDir === undefined) && slug !== undefined
            ? deliveryRepoParentDir(baseDir, slug)
            : stateDir;
        deliveryRepo = await initDeliveryRepo(
          deliveryParent,
          effectiveRepoUrl,
          runCommand,
          process.env,
        );
      } else {
        const cfgPath = repoGitConfigPath(config.repoRoot);
        if (cfgPath !== undefined) {
          const cfgText = readFileSync(cfgPath, "utf8");
          const inspected = inspectRepoGitConfig(cfgText);
          if (!inspected.ok) {
            throw new Error(`refusing to start: ${config.repoRoot} ${inspected.reason}`);
          }
          effectiveRepoUrl ??= originUrlFromGitConfig(cfgText);
          if (effectiveRepoUrl !== undefined) {
            deliveryRepo = await initDeliveryRepo(
              stateDir,
              effectiveRepoUrl,
              runCommand,
              process.env,
            );
            delivery = {
              repo: deliveryRepo,
              repoConfigHash: inspected.hash,
              onTamper,
            };
          }
        }
      }
      await sessions.start();
      if (o.sharedClient === undefined) {
        if (
          file.workspaceMode === "daemon" &&
          sessions.worktreeClient.capabilities.worktreeExec !== true
        ) {
          throw new Error(
            'refusing to start: daemon does not support worktreeExec (required for workspaceMode "daemon")',
          );
        }
        if (file.workspaceMode === "daemon") {
          // Verify the configured repoRoot exists as a clean git repository on the daemon host and holds the base ref
          // required for incremental bundle sync.
          const baseOriginRef = `refs/remotes/origin/${config.baseBranch}`;
          try {
            const probe = await sessions.worktreeClient.worktreeGit({
              op: "has_commit",
              repoRoot: config.repoRoot,
              ref: baseOriginRef,
            });
            if (probe.refSha === null) {
              throw new Error(`missing base ref ${baseOriginRef}`);
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            throw new Error(
              `refusing to start: daemon repository probe failed for ${config.repoRoot}: ${msg}`,
            );
          }
        }
      }
    }
  } catch (error) {
    await sessions.close().catch(() => {});
    await release();
    throw error;
  }
  const repoSlug = effectiveRepoUrl !== undefined ? repoDisplayName(effectiveRepoUrl) : undefined;
  if (config.prReview !== null && (repoSlug === undefined || repoSlug === "repository"))
    plog(
      "warning: prReview is enabled but the repository slug cannot be resolved; it will stay idle",
    );
  const forge =
    file.repo?.forge === "gitlab"
      ? gitlabForge({
          url: effectiveRepoUrl ?? "",
          token: file.repo.token ?? "",
          ...(file.repo.mergeMethod !== undefined ? { mergeMethod: file.repo.mergeMethod } : {}),
          ...(file.repo.ciChecks !== undefined ? { ciChecks: file.repo.ciChecks } : {}),
          onRedact: (kinds) => onRedact(kinds, "forge"),
        })
      : githubForge({
          exec: runCommand,
          env: process.env,
          ...(repoSlug !== undefined && repoSlug !== "repository" ? { repo: repoSlug } : {}),
          ...(!dryRun ? { stateDir } : {}),
          onRedact: (kinds) => onRedact(kinds, "forge"),
        });
  const onFloorHit = (hits: string[], branch: string, headSha: string) => {
    const reason = `推送分支 ${branch} 触及路径底线（将由合并门禁升级人工合并）：${hits.join("、")}`;
    plog(`security notice: ${reason}`);
    void store.event(file.projectKey, "push_floor_hit", { count: hits.length });
    if (store instanceof SqliteStore) {
      store.notice(
        file.projectKey,
        "supervisor",
        reason,
        `push-floor-hit:${file.projectKey}:${branch}:${headSha}`,
      );
    }
  };
  // A GitLab Project fetches and pushes with its own repo.token; any other Project, as before, with GH_TOKEN.
  const deliveryEnv = deliveryEnvFor(process.env, file.repo);
  const workspace =
    file.workspaceMode === "daemon"
      ? daemonWorkspace({
          client: sessions.worktreeClient,
          exec: runCommand,
          env: deliveryEnv,
          repoRoot: config.repoRoot,
          baseBranch: config.baseBranch,
          baseRef: config.baseRef,
          stateDir: config.stateDir,
          ...(deliveryRepo !== undefined ? { delivery: { repo: deliveryRepo, onTamper } } : {}),
          onFloorHit,
        })
      : gitWorkspace({
          exec: runCommand,
          env: deliveryEnv,
          repoRoot: config.repoRoot,
          remote: config.remote,
          stateDir: config.stateDir,
          ...(delivery !== undefined ? { delivery } : {}),
        });
  const pipeline = new Pipeline({
    config: {
      ...config,
      repoSlug: repoSlug !== undefined && repoSlug !== "repository" ? repoSlug : null,
    },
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
    // The operator owns planning, except where it does not tick: `--once` and `--dry-run` keep the plan intake.
    planInIntake: once || dryRun,
  });
  // Node scheduling groundwork (CYC-575 Phase 1): rollback hands unfinished slots back when mode is "workitem";
  // when mode is "node", only recover expired/silent leases on startup. Background dispatch is withheld until
  // Phase 2 connects the execution engine so leases are never acquired without an executor.
  if (!dryRun && store instanceof SqliteStore && config.concurrency.mode !== "node") {
    const back = store.scheduler().handBackToLegacy();
    if (back > 0) plog(`node scheduling is off: ${back} node(s) handed back to the workitem path`);
  }
  if (!dryRun && store instanceof SqliteStore && config.concurrency.mode === "node") {
    const hub = store.hub();
    const recovered = hub.recoverOnStart();
    if (recovered > 0) plog(`node scheduling: ${recovered} node(s) recovered on start`);
    plog(
      'warning: concurrency.mode is "node" but node scheduling is not active yet (executor lands with CYC-583); only start-up recovery runs, work items still use the workitem path',
    );
  }
  const close = async () => {
    notices.close();
    await release();
    if (!dryRun) await sessions.close();
  };
  const workers = effectiveWorkers({ once, dryRun, flag: workersFlag, file: file.workers });
  if (workers > 4)
    plog(`warning: ${workers} workers; each one holds a session and a worktree, watch memory`);
  const api: ProjectApi = {
    projectKey: file.projectKey,
    tracker,
    store,
    labels: {
      auto: file.autoLabel,
      pending: file.planning?.pending ?? "待批准",
      skip: file.planning?.skip ?? "Loop 跳过",
      fullProcess: file.planning?.fullProcess ?? "完整流程",
    },
    eligibility: {
      maxCriteria: config.maxCriteria,
      featureType: file.featureType,
      bugType: file.bugType,
      ...(file.research?.enabled === true ? { researchType: file.research.type } : {}),
      ...(file.design?.enabled === true ? { designType: file.design.type } : {}),
    },
    workers,
    verification: config.verification,
    graphFromIssueBody: config.graphFromIssueBody,
    cancelRun: (key) => pipeline.cancelRun(key),
    runIfInactive: (key, fn) => pipeline.runIfInactive(key, fn),
  };
  const beat = () =>
    recordHeartbeat(store, WORKER_BEAT_KEY, {
      phase: "alive",
      waitingOn: "idle",
      deadline: null,
    });
  // The operator agent (CYC-486) takes the place of a worker's step when it is woken; one session at a time.
  const operator = new Operator({
    config,
    project: api,
    handler: new LoopApiHandler({
      version: "operator",
      startedAt: clock.now(),
      now: clock.now,
      log: () => {},
      projects: [api],
    }),
    sessions,
    workspace,
    now: clock.now,
    log: plog,
    stopped: o.stopped,
    planning: { step: () => pipeline.planStep() },
  });
  const stepped: ProjectUnit["pipeline"] = {
    step: async () => (!once ? await operator.tickStep() : null) ?? pipeline.step(),
    watch: () => pipeline.watch(),
    get intervalSeconds() {
      return pipeline.intervalSeconds;
    },
  };
  return { name, pipeline: stepped, release, close, workers, beat, api };
};
