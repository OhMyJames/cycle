// Embedded multi-project Loop control plane for `cloud/gateway` (CYC-595).
// Uses a single `/data/loop/loop.db` across all projects, isolates startup and runtime faults
// per project so `/health` and OIDC are never impacted, and enforces verified real-user actor
// identity on every `POST <basePath>/loop/rpc` write method.
// Projects come from the gateway store (CYC-610): one Loop runs them all, and a change an admin makes is applied
// while it runs. A member sees only the Projects that list them; an admin sees all.

import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { chmod, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  answerLoopMessage,
  type ConfigFile,
  createGate,
  setUpProject as defaultSetUpProject,
  gateStep,
  idleIntervalMs,
  type LoopApi,
  LoopApiHandler,
  type LoopConfig,
  openDb,
  type ProjectScope,
  ProjectSettingsSchema,
  type ProjectUnit,
  projectConfigFile,
  runLoops,
  type SetUpOptions,
  type SharedDaemonClient,
  TuningSchema,
  WATCH_TICK_MS,
  workerSpecs,
} from "@cycle/loop";
import {
  LOOP_GRAPH_ACT,
  LOOP_INTENTS_RETRY,
  LOOP_OPERATOR_ACTIONS_UNDO,
  LOOP_RUN_CANCEL,
  LOOP_RUN_DISMISS,
  LOOP_TICKETS_ACT,
} from "@cycle/protocol/loop";
import type { Authenticator } from "./auth.ts";
import type { GatewayStore, ProjectInput, ProjectRecord, User } from "./store/types.ts";

const noStore = { "cache-control": "no-store" };
export const MAX_LOOP_RPC_BODY_BYTES = 1024 * 1024;
const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...noStore, ...extra },
  });

const authRpc = (request: Request, auth: Authenticator) => {
  const attempt = auth.authenticateDetailed(request);
  if (!attempt.ok) {
    return {
      ok: false as const,
      response:
        attempt.reason === "forbidden_scope"
          ? json(403, { error: "forbidden" })
          : json(
              401,
              { error: "unauthorized" },
              { "www-authenticate": 'Bearer realm="cycle-gateway"' },
            ),
    };
  }
  return { ok: true as const, ctx: attempt.ctx };
};

const readBoundedJson = async (
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> => {
  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, response: json(413, { error: "payload_too_large" }) };
    }
  }
  if (request.body === null) {
    return {
      ok: false,
      response: json(400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      }),
    };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, response: json(413, { error: "payload_too_large" }) };
        }
        chunks.push(value);
      }
    }
  } catch {
    return {
      ok: false,
      response: json(400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      }),
    };
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
  } catch {
    return {
      ok: false,
      response: json(400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      }),
    };
  }
};

/** Every Loop RPC write method that accepts an `actor` (and `actorKind`). */
const ACTOR_WRITE_METHODS = new Set<string>([
  LOOP_TICKETS_ACT,
  LOOP_INTENTS_RETRY,
  LOOP_GRAPH_ACT,
  LOOP_RUN_CANCEL,
  LOOP_RUN_DISMISS,
  LOOP_OPERATOR_ACTIONS_UNDO,
]);

/** Formats the verified caller identity for Loop audit logs and tracker comments (`<name> (<email>)`, or `<email>`). */
export function formatLoopActor(user: Pick<User, "name" | "email">): string {
  const name = user.name.trim();
  const email = user.email.trim();
  const raw = name ? `${name} (${email})` : email;
  return raw.slice(0, 100);
}

/** Overwrites `actor` and `actorKind: "desktop"` on write methods, ignoring any client-supplied values. */
export function injectVerifiedActor(
  method: string,
  params: unknown,
  user: Pick<User, "name" | "email">,
): unknown {
  if (!ACTOR_WRITE_METHODS.has(method)) return params;
  const base =
    typeof params === "object" && params !== null && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : {};
  return {
    ...base,
    actor: formatLoopActor(user),
    actorKind: "desktop",
  };
}

export type DegradedProject = {
  projectKey: string;
  reason: string;
  at: string;
};

export type LoopControlPlane = {
  readonly configured: boolean;
  /** Handles `POST /loop/rpc` (`path` has basePath stripped). Returns `null` for other paths. */
  handleRpc(request: Request, path: string, auth: Authenticator): Promise<Response | null>;
  degradedProjects(): readonly DegradedProject[];
  /** Keys of the Projects the Loop is running now. */
  runningProjects(): readonly string[];
  /**
   * Brings the running Projects in line with the store: one Project, or all of them. Returns at once; a Project in
   * the middle of a step is stopped or rebuilt when that step ends (CYC-610).
   */
  projectsChanged(key?: string): void;
  /** Resolves once every change asked for so far has been applied (tests). */
  settled(): Promise<void>;
  /** Signals workers to stop taking new steps (graceful shutdown phase 1). */
  stop(): void;
  /** Stops workers, closes projects, and closes the shared `loop.db`. */
  close(): Promise<void>;
};

export type LoopControlPlaneOptions = {
  /** Gateway data directory; Loop lives in `<dataDir>/loop/`. */
  dataDir: string;
  /** Where the Projects and their members are (CYC-610). */
  store: GatewayStore;
  sharedClient?: SharedDaemonClient;
  version?: string;
  now?: () => Date;
  log?: (line: string) => void;
  /** Set `false` in unit tests that only exercise RPCs without running background pipelines. */
  startWorkers?: boolean;
  /** Injectable project setup for tests. */
  setUpProject?: (file: ConfigFile, opts: SetUpOptions) => Promise<ProjectUnit>;
  /** How often Projects that failed to start are tried again (default 60 s). */
  retryMs?: number;
};

export const DEFAULT_PLAN_URL = "https://plan.ops.shrimpdot.ai/api/mcp";

/** An itsaplan project key: `CYC`, or `<team>.KEY` when the bare key is ambiguous. */
export const PROJECT_KEY_PATTERN = /^(?:[a-z0-9][a-z0-9-]*\.)?[A-Za-z][A-Za-z0-9]*$/;

/** The loop's view of a stored Project; throws (without secrets in the message) when its settings are not valid. */
export const configFileOf = (project: ProjectInput): ConfigFile =>
  projectConfigFile(
    {
      projectKey: project.key,
      planUrl: project.planUrl,
      planKey: project.planKey,
      repo: project.repo,
      settings: project.settings,
    },
    `project ${project.key}`,
  );

/** What a restart is needed for: everything but `tuning`, which the loop reads again before every step. */
const fingerprintOf = (file: ConfigFile): string => {
  const { tuning: _tuning, ...rest } = file;
  return JSON.stringify(rest);
};

const SETTINGS_FIELDS = Object.keys(ProjectSettingsSchema.shape);

/** A `loop.json` entry as a stored Project: the fields cloud keeps as columns, the rest as settings. */
export const projectFromLoopJsonEntry = (entry: Record<string, unknown>): ProjectInput => {
  const repo = (typeof entry.repo === "object" && entry.repo !== null ? entry.repo : {}) as Record<
    string,
    unknown
  >;
  const str = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
  const key = str(entry.projectKey) ?? "";
  const settings: Record<string, unknown> = {};
  for (const field of SETTINGS_FIELDS) {
    if (field !== "repo" && entry[field] !== undefined) settings[field] = entry[field];
  }
  const repoSettings: Record<string, unknown> = {};
  if (repo.mergeMethod !== undefined) repoSettings.mergeMethod = repo.mergeMethod;
  if (repo.ciChecks !== undefined) repoSettings.ciChecks = repo.ciChecks;
  if (Object.keys(repoSettings).length > 0) settings.repo = repoSettings;
  return {
    key,
    name: str(entry.name) ?? key,
    planUrl: str(entry.planUrl) ?? DEFAULT_PLAN_URL,
    planKey: str(entry.planKey) ?? "",
    repo: {
      forge: repo.forge === "gitlab" ? "gitlab" : "github",
      url: str(repo.url) ?? "",
      defaultBranch: str(repo.defaultBranch) ?? "main",
      token: str(repo.token) ?? null,
    },
    settings,
  };
};

/**
 * Moves the Projects of an old gateway `loop.json` into the store, once (CYC-610). Each one is checked like a new
 * Project; one already in the store is left as it is. When every entry is in the store, the file is rewritten with
 * only `maxConcurrent`, so a Project deleted later does not come back at the next start. Returns `maxConcurrent`.
 */
export const importLoopJson = async (
  path: string,
  store: GatewayStore,
  log: (line: string) => void,
): Promise<number | undefined> => {
  if (!existsSync(path)) return undefined;
  // It held tracker keys: one others could read is still imported, then tightened and reported.
  if (((await stat(path)).mode & 0o077) !== 0) {
    log("loop.json: permissions were too open (it holds keys); set to 0600");
    await chmod(path, 0o600);
  }
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error("not a JSON object");
    raw = parsed as Record<string, unknown>;
  } catch (error) {
    log(`loop.json ignored: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  const max = raw.maxConcurrent;
  const maxConcurrent =
    typeof max === "number" && Number.isInteger(max) && max >= 1 ? max : undefined;
  if (max !== undefined && maxConcurrent === undefined)
    log("loop.json: maxConcurrent ignored: must be a positive integer");
  const entries = Array.isArray(raw.projects)
    ? (raw.projects as unknown[])
    : raw.projectKey !== undefined
      ? [raw]
      : [];
  if (entries.length === 0) return maxConcurrent;
  const left: unknown[] = [];
  for (const [at, entry] of entries.entries()) {
    if (typeof entry !== "object" || entry === null) {
      left.push(entry);
      log(`loop.json: projects[${at}] not imported: not an object`);
      continue;
    }
    const forge = (entry as { repo?: { forge?: unknown } }).repo?.forge;
    if (forge !== undefined && forge !== "github" && forge !== "gitlab") {
      left.push(entry);
      log(`loop.json: projects[${at}] not imported: unsupported repo.forge`);
      continue;
    }
    const project = projectFromLoopJsonEntry(entry as Record<string, unknown>);
    if (!PROJECT_KEY_PATTERN.test(project.key)) {
      left.push(entry);
      log(`loop.json: projects[${at}] not imported: projectKey is not an itsaplan project key`);
      continue;
    }
    try {
      configFileOf(project);
    } catch (error) {
      left.push(entry);
      log(
        `loop.json: projects[${at}] not imported: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    const created = store.createProject(project);
    if (created === "exists") {
      log(`loop.json: ${project.key} is already in the store; the file's copy is not used`);
    } else {
      log(`loop.json: imported ${project.key}`);
      store.addAuditLog({
        actorUserId: null,
        action: "project.import",
        targetType: "project",
        targetId: project.key,
      });
    }
  }
  // Imported entries leave the file, so a Project deleted later does not come back; ones that failed stay to be fixed.
  const kept = {
    ...(maxConcurrent === undefined ? {} : { maxConcurrent }),
    ...(left.length > 0 ? { projects: left } : {}),
  };
  if (left.length > 0)
    log(`loop.json: ${left.length} project(s) not imported; they stay in the file to be fixed`);
  const next = `${JSON.stringify(kept, null, 2)}\n`;
  await writeFile(`${path}.tmp`, next, { mode: 0o600 });
  await chmod(`${path}.tmp`, 0o600);
  await rename(`${path}.tmp`, path);
  if (left.length === 0)
    log("loop.json: projects moved to the store; the file keeps only maxConcurrent");
  return maxConcurrent;
};

export function createUnconfiguredLoopControlPlane(): LoopControlPlane {
  return {
    configured: false,
    async handleRpc(request, path, auth) {
      if (path !== "/loop/rpc") return null;
      const checked = authRpc(request, auth);
      if (!checked.ok) return checked.response;
      if (request.method !== "POST") {
        return new Response(null, { status: 405, headers: { allow: "POST", ...noStore } });
      }
      return json(503, { error: "loop_unconfigured" });
    },
    degradedProjects: () => [],
    runningProjects: () => [],
    projectsChanged() {},
    settled: async () => {},
    stop() {},
    async close() {},
  };
}

type Running = {
  key: string;
  fingerprint: string;
  unit: ProjectUnit;
  stopped: { value: boolean };
  done: Promise<void>;
  watch: ReturnType<typeof setInterval> | undefined;
};

export async function createLoopControlPlane(
  options: LoopControlPlaneOptions,
): Promise<LoopControlPlane> {
  const { store } = options;
  const loopDir = join(options.dataDir, "loop");
  const log = options.log ?? ((line: string) => console.log(`[loop] ${line}`));
  const now = options.now ?? (() => new Date());

  let sharedDb: Database;
  try {
    sharedDb = openDb(loopDir);
  } catch (error) {
    log(
      `failed to open ${join(loopDir, "loop.db")} (staying unconfigured): ${error instanceof Error ? error.message : String(error)}`,
    );
    return createUnconfiguredLoopControlPlane();
  }
  // A broken or unwritable loop.json must not keep the gateway (login, models) from starting.
  const maxConcurrent = await importLoopJson(join(loopDir, "loop.json"), store, log).catch(
    (error: unknown) => {
      log(`loop.json: import failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    },
  );

  const stopped = { value: false };
  const startWorkers = options.startWorkers !== false;
  const setUp = options.setUpProject ?? defaultSetUpProject;
  const running = new Map<string, Running>();
  const degraded = new Map<string, DegradedProject>();
  const chains = new Map<string, Promise<void>>();
  const gate = maxConcurrent === undefined ? undefined : createGate(maxConcurrent);

  const markDegraded = (projectKey: string, error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    degraded.set(projectKey, { projectKey, reason, at: now().toISOString() });
    log(`[${projectKey}] degraded: ${reason}`);
  };
  const clearDegraded = (projectKey: string) => {
    if (degraded.delete(projectKey)) {
      log(`[${projectKey}] recovered from degraded state`);
    }
  };

  const loopApi: LoopApi = {
    version: options.version ?? "gateway",
    startedAt: now(),
    now,
    log,
    projects: [],
  };
  const apiHandler = new LoopApiHandler(loopApi);
  const publish = () => {
    loopApi.projects = [...running.values()].flatMap((r) =>
      r.unit.api === undefined ? [] : [r.unit.api],
    );
  };

  /** The tuning stored now; the loop asks before every step. */
  const tuningOf = (key: string) => async () => {
    const record = store.getProject(key);
    // Gone mid-step: keep the tuning in use rather than fall back to the defaults.
    if (record === null) throw new Error(`project ${key} not found`);
    const tuning = record.settings.tuning;
    const parsed = TuningSchema.safeParse(tuning ?? {});
    if (!parsed.success) throw new Error(`project ${key}: invalid settings.tuning`);
    return parsed.data;
  };

  /** Stops one Project after its current step. `cancel` also interrupts the turns in flight (the Project is gone). */
  const stopOne = async (r: Running, cancel = false) => {
    r.stopped.value = true;
    if (r.watch !== undefined) clearInterval(r.watch);
    const api = r.unit.api;
    if (cancel && api?.cancelRun !== undefined) {
      const runs = await api.store.unfinished().catch(() => []);
      await Promise.allSettled(runs.map((run) => api.cancelRun?.(run.key)));
    }
    await r.done;
    await r.unit.close().catch((error: unknown) => markDegraded(r.key, error));
  };

  const startOne = async (key: string, file: ConfigFile, fingerprint: string) => {
    const mine = { value: false };
    const isStopped = () => stopped.value || mine.value;
    let unit: ProjectUnit;
    try {
      unit = await setUp(file, {
        dataDir: loopDir,
        loopDir,
        once: false,
        dryRun: false,
        workersFlag: undefined,
        stopped: isStopped,
        log,
        sharedDb,
        readTuning: tuningOf(key),
        ...(options.sharedClient !== undefined ? { sharedClient: options.sharedClient } : {}),
      });
    } catch (error) {
      markDegraded(key, error);
      return;
    }
    if (stopped.value) {
      await unit.close().catch(() => {});
      return;
    }
    clearDegraded(key);
    const r: Running = {
      key,
      fingerprint,
      unit,
      stopped: mine,
      done: Promise.resolve(),
      watch: undefined,
    };
    if (startWorkers) {
      options.sharedClient?.startInBackground();
      try {
        unit.beat?.();
      } catch (error) {
        markDegraded(key, error);
      }
      r.watch = setInterval(() => {
        if (isStopped()) return;
        void unit.pipeline.watch().catch((error) => markDegraded(key, error));
      }, WATCH_TICK_MS);
      r.watch.unref?.();
      r.done = runLoops(
        workerSpecs(
          {
            step: async () => {
              if (isStopped()) return { status: "idle" };
              try {
                // A Project stopped while this worker waited for a gate permit must not start a step.
                const run = async () =>
                  isStopped() ? { status: "idle" } : await unit.pipeline.step();
                const res =
                  gate === undefined ? await run() : await gateStep(run, gate, key, log)();
                clearDegraded(key);
                return res;
              } catch (error) {
                markDegraded(key, error);
                return { status: "idle" };
              }
            },
            once: false,
            intervalMs: () => idleIntervalMs(undefined, unit.pipeline.intervalSeconds),
            log,
            stopped: isStopped,
          },
          key,
          unit.workers,
        ),
      ).catch((error: unknown) => markDegraded(key, error));
    }
    running.set(key, r);
    publish();
    log(`[${key}] running`);
  };

  /** Makes one Project match the store. Idempotent; calls for one key run one after another. */
  const syncOne = async (key: string) => {
    if (stopped.value) return;
    const record = store.getProject(key);
    let want: { file: ConfigFile; fingerprint: string } | null = null;
    if (record !== null) {
      try {
        const file = configFileOf(record);
        want = { file, fingerprint: fingerprintOf(file) };
      } catch (error) {
        markDegraded(key, error);
      }
    } else {
      clearDegraded(key);
    }
    const current = running.get(key);
    if (current !== undefined && current.fingerprint !== want?.fingerprint) {
      if (want === null) {
        // Gone (or unusable): hidden at once, stopped when its step ends.
        running.delete(key);
        publish();
        await stopOne(current, true);
        log(`[${key}] stopped`);
      } else {
        // Changed: the old one keeps answering until its step ends, then the new one takes over.
        await stopOne(current);
        running.delete(key);
        publish();
        log(`[${key}] stopped for new settings`);
      }
    }
    if (want !== null && !running.has(key) && !stopped.value) {
      await startOne(key, want.file, want.fingerprint);
    }
  };

  const enqueue = (key: string) => {
    const next = (chains.get(key) ?? Promise.resolve())
      .then(() => syncOne(key))
      .catch((error: unknown) => markDegraded(key, error));
    chains.set(key, next);
    void next.finally(() => {
      if (chains.get(key) === next) chains.delete(key);
    });
  };

  const syncAll = () => {
    const keys = new Set([...store.listProjects().map((p) => p.key), ...running.keys()]);
    for (const key of keys) enqueue(key);
  };

  syncAll();

  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  if (startWorkers) {
    heartbeatTimer = setInterval(() => {
      for (const r of running.values()) {
        try {
          r.unit.beat?.();
        } catch (error) {
          markDegraded(r.key, error);
        }
      }
      // A Project that could not start (tracker down, bad settings) is tried again.
      for (const p of store.listProjects()) {
        if (!running.has(p.key) && !chains.has(p.key)) enqueue(p.key);
      }
    }, options.retryMs ?? 60_000);
    heartbeatTimer.unref?.();
  }

  /** What `projects/list` shows: the running Projects, named as stored. */
  const loopConfig = (): LoopConfig => {
    const records = new Map(store.listProjects().map((p) => [p.key, p] as const));
    return {
      projects: [...running.keys()].flatMap((key) => {
        const record = records.get(key);
        return record === undefined ? [] : [toLoopProject(record)];
      }),
    };
  };

  /** Admins see every Project; a member, those that list them. Read on every call. */
  const scopeOf = (user: Pick<User, "id" | "role">): ProjectScope | undefined => {
    if (user.role === "admin") return undefined;
    const keys = new Set(store.listProjectKeysOfMember(user.id));
    return (key) => keys.has(key);
  };

  let closed = false;
  const stop = () => {
    stopped.value = true;
    gate?.close();
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    for (const r of running.values()) {
      if (r.watch !== undefined) clearInterval(r.watch);
      r.watch = undefined;
    }
  };

  return {
    configured: true,

    async handleRpc(request, path, auth) {
      if (path !== "/loop/rpc") return null;
      const checked = authRpc(request, auth);
      if (!checked.ok) return checked.response;
      const { ctx } = checked;
      if (request.method !== "POST") {
        return new Response(null, { status: 405, headers: { allow: "POST", ...noStore } });
      }

      const body = await readBoundedJson(request, MAX_LOOP_RPC_BODY_BYTES);
      if (!body.ok) return body.response;
      const raw = body.value;
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return json(400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        });
      }
      const msg = raw as { id?: unknown; method?: unknown; params?: unknown };
      if (typeof msg.method !== "string") {
        return json(400, {
          jsonrpc: "2.0",
          id: msg.id ?? null,
          error: { code: -32600, message: "Invalid Request" },
        });
      }
      if (msg.id === undefined) {
        return new Response(null, { status: 202, headers: noStore });
      }

      const params = injectVerifiedActor(msg.method, msg.params, ctx.user);
      const reply = await answerLoopMessage(
        loopConfig(),
        { id: msg.id, method: msg.method, params },
        () => loopDir,
        apiHandler,
        loopApi,
        scopeOf(ctx.user),
      );
      if (reply === undefined) return new Response(null, { status: 202, headers: noStore });
      return json(200, reply);
    },

    degradedProjects: () => [...degraded.values()],

    runningProjects: () => [...running.keys()],

    projectsChanged(key) {
      if (stopped.value) return;
      if (key === undefined) syncAll();
      else enqueue(key);
    },

    async settled() {
      while (chains.size > 0) await Promise.allSettled([...chains.values()]);
    },

    stop,

    async close() {
      if (closed) return;
      closed = true;
      stop();
      const all = [...running.values()];
      for (const r of all) r.stopped.value = true;
      await Promise.race([
        Promise.allSettled([...all.map((r) => r.done), ...chains.values()]),
        new Promise((r) => setTimeout(r, 2_000)),
      ]);
      await Promise.allSettled(all.map((r) => r.unit.close()));
      running.clear();
      try {
        sharedDb.close();
      } catch {}
    },
  };
}

const toLoopProject = (record: ProjectRecord): LoopConfig["projects"][number] => ({
  name: record.name,
  projectKey: record.key,
  repo: { url: record.repo.url, forge: record.repo.forge },
  token: record.planKey,
});
