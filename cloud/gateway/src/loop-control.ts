// Embedded multi-project Loop control plane for `cloud/gateway` (CYC-595).
// Uses a single `/data/loop/loop.db` across all projects, isolates startup and runtime faults
// per project so `/health` and OIDC are never impacted, and enforces verified real-user actor
// identity on every `POST <basePath>/loop/rpc` write method.

import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
  loadConfigFiles,
  loadMaxConcurrent,
  openDb,
  type ProjectUnit,
  runLoops,
  type SetUpOptions,
  type SharedDaemonClient,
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
import type { User } from "./store/types.ts";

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
  /** Signals workers to stop taking new steps (graceful shutdown phase 1). */
  stop(): void;
  /** Stops workers, closes projects, and closes the shared `loop.db`. */
  close(): Promise<void>;
};

export type LoopControlPlaneOptions = {
  /** Gateway data directory; Loop lives in `<dataDir>/loop/`. */
  dataDir: string;
  sharedClient?: SharedDaemonClient;
  version?: string;
  now?: () => Date;
  log?: (line: string) => void;
  /** Set `false` in unit tests that only exercise RPCs without running background pipelines. */
  startWorkers?: boolean;
  /** Injectable project setup for tests. */
  setUpProject?: (file: ConfigFile, opts: SetUpOptions) => Promise<ProjectUnit>;
};

const readProjectNames = async (configPath: string): Promise<Map<string, string>> => {
  const names = new Map<string, string>();
  try {
    const raw = JSON.parse(await readFile(configPath, "utf8")) as unknown;
    const entries = Array.isArray((raw as { projects?: unknown } | null)?.projects)
      ? ((raw as { projects: unknown[] }).projects ?? [])
      : [raw];
    for (const entry of entries) {
      if (typeof entry !== "object" || entry === null) continue;
      const key = (entry as { projectKey?: unknown }).projectKey;
      const name = (entry as { name?: unknown }).name;
      if (typeof key === "string" && typeof name === "string" && name.trim() !== "") {
        names.set(key.trim(), name.trim());
      }
    }
  } catch {
    // Names are cosmetic; fall back to projectKey.
  }
  return names;
};

const toLoopConfig = (
  files: readonly ConfigFile[],
  names: ReadonlyMap<string, string>,
): LoopConfig => ({
  projects: files.map((file) => ({
    name: names.get(file.projectKey) ?? file.projectKey,
    projectKey: file.projectKey,
    repo: {
      url: file.repo?.url ?? "",
      forge: file.repo?.forge === "gitlab" ? "gitlab" : "github",
    },
    token: file.planKey,
  })),
});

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
    stop() {},
    async close() {},
  };
}

export async function createLoopControlPlane(
  options: LoopControlPlaneOptions,
): Promise<LoopControlPlane> {
  const loopDir = join(options.dataDir, "loop");
  const configPath = join(loopDir, "loop.json");
  const log = options.log ?? ((line: string) => console.log(`[loop] ${line}`));
  const now = options.now ?? (() => new Date());

  if (!existsSync(configPath)) {
    return createUnconfiguredLoopControlPlane();
  }

  let files: ConfigFile[];
  let maxConcurrent: number | undefined;
  let names: Map<string, string>;
  try {
    files = await loadConfigFiles(configPath);
    maxConcurrent = await loadMaxConcurrent(configPath);
    names = await readProjectNames(configPath);
  } catch (error) {
    log(
      `loop.json could not be loaded (staying unconfigured): ${error instanceof Error ? error.message : String(error)}`,
    );
    return createUnconfiguredLoopControlPlane();
  }

  let sharedDb: Database;
  try {
    sharedDb = openDb(loopDir);
  } catch (error) {
    log(
      `failed to open ${join(loopDir, "loop.db")} (staying unconfigured): ${error instanceof Error ? error.message : String(error)}`,
    );
    return createUnconfiguredLoopControlPlane();
  }

  const stopped = { value: false };
  const setUp = options.setUpProject ?? defaultSetUpProject;
  const units: ProjectUnit[] = [];
  const healthyFiles: ConfigFile[] = [];
  const degraded = new Map<string, DegradedProject>();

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

  for (const file of files) {
    try {
      const unit = await setUp(file, {
        dataDir: loopDir,
        loopDir,
        configPath,
        once: false,
        dryRun: false,
        workersFlag: undefined,
        stopped: () => stopped.value,
        log,
        sharedDb,
        ...(options.sharedClient !== undefined ? { sharedClient: options.sharedClient } : {}),
      });
      units.push(unit);
      healthyFiles.push(file);
    } catch (error) {
      markDegraded(file.projectKey, error);
    }
  }

  const loopConfig = toLoopConfig(healthyFiles, names);
  const loopApi: LoopApi = {
    version: options.version ?? "gateway",
    startedAt: now(),
    now,
    log,
    projects: units.flatMap((u) => (u.api === undefined ? [] : [u.api])),
  };
  const apiHandler = new LoopApiHandler(loopApi);
  const stateDirOf = (key: string) =>
    healthyFiles.find((f) => f.projectKey === key)?.stateDir ?? loopDir;

  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  const watchTimers: ReturnType<typeof setInterval>[] = [];
  let gate: ReturnType<typeof createGate> | undefined;
  let workersDone: Promise<void> = Promise.resolve();

  if (options.startWorkers !== false && units.length > 0) {
    options.sharedClient?.startInBackground();
    const pulse = () => {
      for (const unit of units) {
        try {
          unit.beat?.();
        } catch (error) {
          markDegraded(unit.name, error);
        }
      }
    };
    pulse();
    heartbeatTimer = setInterval(pulse, 60_000);
    heartbeatTimer.unref?.();

    for (const unit of units) {
      const timer = setInterval(() => {
        if (stopped.value) return;
        void unit.pipeline.watch().catch((error) => markDegraded(unit.name, error));
      }, WATCH_TICK_MS);
      timer.unref?.();
      watchTimers.push(timer);
    }

    gate = maxConcurrent === undefined ? undefined : createGate(maxConcurrent);
    workersDone = runLoops(
      units.flatMap((unit) =>
        workerSpecs(
          {
            step: async () => {
              if (stopped.value) return { status: "idle" };
              try {
                const run = () => unit.pipeline.step();
                const res =
                  gate === undefined ? await run() : await gateStep(run, gate, unit.name, log)();
                clearDegraded(unit.name);
                return res;
              } catch (error) {
                markDegraded(unit.name, error);
                return { status: "idle" };
              }
            },
            once: false,
            intervalMs: () => idleIntervalMs(undefined, unit.pipeline.intervalSeconds),
            log,
            stopped: () => stopped.value,
          },
          unit.name,
          unit.workers,
        ),
      ),
    ).finally(() => {
      gate?.close();
      if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
      for (const timer of watchTimers) clearInterval(timer);
    });
  }

  let closed = false;
  const stop = () => {
    stopped.value = true;
    gate?.close();
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    while (watchTimers.length > 0) {
      clearInterval(watchTimers.pop());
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
        loopConfig,
        { id: msg.id, method: msg.method, params },
        stateDirOf,
        apiHandler,
        loopApi,
      );
      if (reply === undefined) return new Response(null, { status: 202, headers: noStore });
      return json(200, reply);
    },

    degradedProjects: () => [...degraded.values()],

    stop,

    async close() {
      if (closed) return;
      closed = true;
      stop();
      await Promise.race([workersDone, new Promise((r) => setTimeout(r, 2_000))]);
      await Promise.allSettled(units.map((u) => u.close()));
      try {
        sharedDb.close();
      } catch {}
    },
  };
}
