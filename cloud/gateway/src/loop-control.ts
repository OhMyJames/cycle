import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { chmod, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as L from "@cycle/loop";
import * as LP from "@cycle/protocol/loop";
import { type Authenticator, requireAuth } from "./auth.ts";
import { encodeDocumentBytes } from "./documents.ts";
import { buildDocumentObjectKey, type ObjectStore } from "./documents-objects.ts";
import type { DocumentScope } from "./documents-scope.ts";
import * as H from "./http.ts";
import { scrub } from "./models/compat.ts";
import type { GatewayStore, ProjectInput, ProjectRecord, User } from "./store/types.ts";

export const MAX_LOOP_RPC_BODY_BYTES = 1024 * 1024;
export const DEFAULT_PLAN_URL = "https://plan.ops.shrimpdot.ai/api/mcp";
export const PROJECT_KEY_PATTERN = /^(?:[a-z0-9][a-z0-9-]*\.)?[A-Za-z][A-Za-z0-9]*$/;
const W0 = [
  LP.LOOP_TICKETS_ACT,
  LP.LOOP_TICKETS_CREATE,
  LP.LOOP_TICKETS_UPDATE,
  LP.LOOP_TICKET_AGENT_SET,
  LP.LOOP_INTENTS_RETRY,
  LP.LOOP_GRAPH_ACT,
];
const W1 = [
  LP.LOOP_RUN_CANCEL,
  LP.LOOP_RUN_DISMISS,
  LP.LOOP_NOTICES_DISMISS,
  LP.LOOP_OPERATOR_ACTIONS_UNDO,
  LP.LOOP_SESSION_PERMISSION_ANSWER,
];
const WRITES = new Set<string>([...W0, ...W1]);
const envSecrets = () => [process.env.GH_TOKEN, process.env.GITHUB_TOKEN];
export const formatLoopActor = (u: Pick<User, "name" | "email">): string => {
  const [name, email] = [u.name.trim(), u.email.trim()];
  return (name ? `${name} (${email})` : email).slice(0, 100);
};
export const injectVerifiedActor = (m: string, p: unknown, u: Pick<User, "name" | "email">) =>
  WRITES.has(m)
    ? { ...(H.isRecord(p) ? p : {}), actor: formatLoopActor(u), actorKind: "desktop" }
    : p;
export type DegradedProject = { projectKey: string; reason: string; at: string };
type RpcFn = (req: Request, path: string, auth: Authenticator) => Promise<Response | null>;
type OptCore = {
  dataDir: string;
  store: GatewayStore;
  sharedClient?: L.SharedDaemonClient;
  documentsObjectStore?: ObjectStore;
};
type OptHooks = { version?: string; now?: () => Date; log?: (l: string) => void; retryMs?: number };
export type LoopControlPlaneOptions = OptCore &
  OptHooks & { startWorkers?: boolean; setUpProject?: typeof L.setUpProject };
export const configFileOf = (p: ProjectInput): L.ConfigFile => {
  const { key: projectKey, planUrl, planKey, repo, settings } = p;
  return L.projectConfigFile({ projectKey, planUrl, planKey, repo, settings }, `project ${p.key}`);
};
const fingerprintOf = ({ tuning: _t, ...rest }: L.ConfigFile): string => JSON.stringify(rest);
const S_FIELDS = Object.keys(L.ProjectSettingsSchema.shape);
export const projectFromLoopJsonEntry = (entry: Record<string, unknown>): ProjectInput => {
  const [repo, s] = [H.isRecord(entry.repo) ? entry.repo : {}, H.trimStr];
  const key = s(entry.projectKey) ?? "";
  const [settings, rs]: [Record<string, unknown>, Record<string, unknown>] = [{}, {}];
  for (const f of S_FIELDS) if (f !== "repo" && entry[f] !== undefined) settings[f] = entry[f];
  for (const k of ["mergeMethod", "ciChecks"] as const) if (repo[k] !== undefined) rs[k] = repo[k];
  if (Object.keys(rs).length) settings.repo = rs;
  const forge: "github" | "gitlab" = repo.forge === "gitlab" ? "gitlab" : "github";
  const br = s(repo.defaultBranch) ?? "main";
  const r = { forge, url: s(repo.url) ?? "", defaultBranch: br, token: s(repo.token) ?? null };
  const p0 = { key, name: s(entry.name) ?? key, planUrl: s(entry.planUrl) ?? DEFAULT_PLAN_URL };
  return { ...p0, planKey: s(entry.planKey) ?? "", repo: r, settings };
};
const checkEntry = (e: unknown): ProjectInput | string => {
  if (!H.isRecord(e)) return "not an object";
  const f = H.isRecord(e.repo) ? e.repo.forge : undefined;
  if (f !== undefined && f !== "github" && f !== "gitlab") return "unsupported repo.forge";
  const p = projectFromLoopJsonEntry(e);
  if (!PROJECT_KEY_PATTERN.test(p.key)) return "projectKey is not an itsaplan project key";
  try {
    configFileOf(p);
    return p;
  } catch (err) {
    return scrub(H.errMsg(err), [p.planKey, p.repo.token, ...envSecrets()]);
  }
};
export async function importLoopJson(path: string, store: GatewayStore, log: (l: string) => void) {
  if (!existsSync(path)) return undefined;
  if (((await stat(path)).mode & 0o077) !== 0) {
    log("loop.json: permissions were too open (it holds keys); set to 0600");
    await chmod(path, 0o600);
  }
  let raw: Record<string, unknown>;
  try {
    const p: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!H.isRecord(p)) throw new Error("not a JSON object");
    raw = p;
  } catch (e) {
    return void log(`loop.json ignored: ${H.errMsg(e)}`);
  }
  const mx = raw.maxConcurrent;
  const maxC = typeof mx === "number" && Number.isInteger(mx) && mx >= 1 ? mx : undefined;
  if (mx !== undefined && maxC === undefined)
    log("loop.json: maxConcurrent ignored: must be a positive integer");
  const pr = raw.projects;
  const entries = Array.isArray(pr) ? (pr as unknown[]) : raw.projectKey !== undefined ? [raw] : [];
  if (!entries.length) return maxC;
  const left: unknown[] = [];
  for (const [at, entry] of entries.entries()) {
    const p = checkEntry(entry);
    if (typeof p === "string") {
      left.push(entry);
      log(`loop.json: projects[${at}] not imported: ${p}`);
    } else if (store.createProject(p) === "exists")
      log(`loop.json: ${p.key} is already in the store; the file's copy is not used`);
    else {
      log(`loop.json: imported ${p.key}`);
      const a = { actorUserId: null, action: "project.import", targetType: "project" };
      store.addAuditLog({ ...a, targetId: p.key });
    }
  }
  const mOpt = maxC === undefined ? {} : { maxConcurrent: maxC };
  const kept = { ...mOpt, ...(left.length ? { projects: left } : {}) };
  const stayMsg = `loop.json: ${left.length} project(s) not imported; they stay in the file to be fixed`;
  const movedMsg = "loop.json: projects moved to the store; the file keeps only maxConcurrent";
  log(left.length ? stayMsg : movedMsg);
  await writeFile(`${path}.tmp`, `${JSON.stringify(kept, null, 2)}\n`, { mode: 0o600 });
  await chmod(`${path}.tmp`, 0o600);
  await rename(`${path}.tmp`, path);
  return maxC;
}
const uncfgRpc: RpcFn = async (req, path, auth) => {
  if (path !== "/loop/rpc") return null;
  const ctx = requireAuth(req, auth);
  if (ctx instanceof Response) return ctx;
  return req.method !== "POST"
    ? H.methodNotAllowed("POST")
    : H.json(503, { error: "loop_unconfigured" });
};
const [noop, aNoop] = [() => {}, async () => {}];
export const createUnconfiguredLoopControlPlane = () => ({
  configured: false as boolean,
  handleRpc: uncfgRpc,
  degradedProjects: (): readonly DegradedProject[] => [],
  runningProjects: (): readonly string[] => [],
  projectsChanged(_k?: string) {},
  settled: aNoop,
  stop: noop,
  close: aNoop,
});
export type LoopControlPlane = ReturnType<typeof createUnconfiguredLoopControlPlane>;
type Run0 = { key: string; fingerprint: string; unit: L.ProjectUnit; stopped: { value: boolean } };
type Running = Run0 & { done: Promise<void>; watch?: ReturnType<typeof setInterval> };
type Cached = {
  record: ProjectRecord;
  loopProject: L.LoopConfig["projects"][number];
  tuning: L.Tuning | Error;
};
const sessionBelongsToProject = async (api: L.ProjectApi, sessionId: string): Promise<boolean> => {
  if (api.hasSession?.(sessionId)) return true;
  if ("knownSessionIds" in api.store && typeof api.store.knownSessionIds === "function") {
    return (api.store.knownSessionIds as () => string[])().includes(sessionId);
  }
  const runs = await api.store.all();
  return runs.some((r) => L.sessionOfId(r, sessionId) !== undefined);
};

export async function createLoopControlPlane(
  o: LoopControlPlaneOptions,
): Promise<LoopControlPlane> {
  const { store, startWorkers = true, setUpProject: setUp = L.setUpProject } = o;
  const [loopDir, now] = [join(o.dataDir, "loop"), o.now ?? (() => new Date())];
  const log = o.log ?? ((l: string) => console.log(`[loop] ${l}`));
  let sharedDb: Database;
  try {
    sharedDb = L.openDb(loopDir);
  } catch (e) {
    log(`failed to open ${join(loopDir, "loop.db")} (staying unconfigured): ${H.errMsg(e)}`);
    return createUnconfiguredLoopControlPlane();
  }
  const maxC = await importLoopJson(join(loopDir, "loop.json"), store, log).catch(
    (e: unknown) => void log(`loop.json: import failed: ${H.errMsg(e)}`),
  );
  const [stopped, running] = [{ value: false }, new Map<string, Running>()];
  const [degraded, chains] = [new Map<string, DegradedProject>(), new Map<string, Promise<void>>()];
  const cached = new Map<string, Cached>();
  let cachedConfig: L.LoopConfig = { projects: [] };
  const [gate, version] = [
    maxC === undefined ? undefined : L.createGate(maxC),
    o.version ?? "gateway",
  ];
  const sharedClient = o.sharedClient;
  const listAgents = sharedClient
    ? () => sharedClient.client.agents().then((r) => r.agents)
    : undefined;
  const loopDocScope: DocumentScope = {
    kind: "project",
    userId: "loop",
    admin: true,
    projectKeys: new Set(),
  };
  const ticketDocuments: L.TicketDocumentsPort = {
    async listTicketDocuments(projectKey, ticketKey) {
      const docs = store.listTicketDocuments(loopDocScope, projectKey, ticketKey);
      if (docs === null) throw new Error(`project ${projectKey} not found`);
      return docs;
    },
    async listTicketDocumentPins(projectKey, ticketKey) {
      const pins = store.listTicketDocumentPins(loopDocScope, projectKey, ticketKey);
      if (pins === null) throw new Error(`project ${projectKey} not found`);
      return pins;
    },
    async pinTicketDocuments(projectKey, ticketKey, pins, pinnedBy) {
      const res = store.pinTicketDocuments(loopDocScope, projectKey, ticketKey, pins, pinnedBy);
      if (!res.ok) {
        if (res.reason === "not_linked") {
          throw new Error(`document ${res.documentId} is not linked to ${ticketKey}`);
        }
        if (res.reason === "version_not_found") {
          throw new Error(`document ${res.documentId} version ${res.version} not found`);
        }
        throw new Error(`project ${projectKey} not found`);
      }
      return res.pins;
    },
    async releaseTicketDocumentPins(projectKey, ticketKey) {
      const res = store.releaseTicketDocumentPins(loopDocScope, projectKey, ticketKey);
      if (!res.ok) throw new Error(`project ${projectKey} not found`);
      return res.released;
    },
    async readTicketDocumentContent(projectKey, ticketKey, documentId, version) {
      if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
        throw new Error("version must be a positive integer");
      }
      if (!o.documentsObjectStore) {
        throw new Error("document object store is not configured");
      }
      const found = store.getTicketPinnedDocumentVersion(
        loopDocScope,
        projectKey,
        ticketKey,
        documentId,
        version,
      );
      if (!found.ok) {
        if (found.reason === "version_not_found") {
          throw new Error(
            `pinned version ${found.version} not found for document ${found.documentId}`,
          );
        }
        throw new Error(`pinned document ${documentId} not found for ${ticketKey}`);
      }
      const key = buildDocumentObjectKey(
        found.document.projectKey,
        found.document.id,
        found.version.version,
      );
      const bytes = await o.documentsObjectStore.get(key);
      if (bytes === null) {
        throw new Error("document content missing from object store");
      }
      const encoded = encodeDocumentBytes(bytes, found.version.contentType);
      return {
        pin: found.pin,
        document: found.document,
        version: found.version,
        encoding: encoded.encoding,
        content: encoded.content,
      };
    },
  };
  const loopApi: L.LoopApi = {
    version,
    startedAt: now(),
    now,
    log,
    projects: [],
    ...(listAgents ? { listAgents } : {}),
    ticketDocuments,
  };
  const apiHandler = new L.LoopApiHandler(loopApi);
  const toCached = (r: ProjectRecord): Cached => {
    const pt = L.TuningSchema.safeParse(r.settings.tuning ?? {});
    const repo = { url: r.repo.url, forge: r.repo.forge };
    const loopProject = { name: r.name, projectKey: r.key, repo, token: r.planKey };
    const tuning = pt.success ? pt.data : new Error(`project ${r.key}: invalid settings.tuning`);
    return { record: r, loopProject, tuning };
  };
  const publish = () => {
    const [projs, apis]: [L.LoopConfig["projects"], L.ProjectApi[]] = [[], []];
    for (const k of [...running.keys()].sort()) {
      const [c, a] = [cached.get(k), running.get(k)?.unit.api];
      if (c) projs.push(c.loopProject);
      if (a) apis.push(a);
    }
    cachedConfig = { projects: projs };
    loopApi.projects = apis;
  };
  const refreshCache = (key?: string): ProjectRecord | null => {
    const rec = key === undefined ? null : store.getProject(key);
    if (key === undefined) {
      cached.clear();
      for (const r of store.listProjects()) cached.set(r.key, toCached(r));
    } else if (rec) cached.set(key, toCached(rec));
    else cached.delete(key);
    publish();
    return rec;
  };
  const markDegraded = (projectKey: string, err: unknown, ex?: ProjectRecord | null) => {
    const c = cached.get(projectKey)?.record;
    const secs = [c?.planKey, c?.repo.token, ex?.planKey, ex?.repo.token, ...envSecrets()];
    const reason = scrub(H.errMsg(err), secs);
    degraded.set(projectKey, { projectKey, reason, at: now().toISOString() });
    log(`[${projectKey}] degraded: ${reason}`);
  };
  const clearDegraded = (k: string) => {
    if (degraded.delete(k)) log(`[${k}] recovered from degraded state`);
  };
  const beat = (k: string, u: L.ProjectUnit) => {
    try {
      u.beat?.();
    } catch (e) {
      markDegraded(k, e);
    }
  };
  const stopOne = async (r: Running, cancel = false) => {
    r.stopped.value = true;
    clearInterval(r.watch);
    if (cancel && r.unit.api?.cancelRun) {
      const runs = await r.unit.api.store.unfinished().catch(() => []);
      await Promise.allSettled(runs.map((run) => r.unit.api?.cancelRun?.(run.key)));
    }
    await r.done;
    await r.unit.close().catch((e: unknown) => markDegraded(r.key, e));
  };
  const startOne = async (key: string, file: L.ConfigFile, fingerprint: string) => {
    const mine = { value: false };
    const isStopped = () => stopped.value || mine.value;
    const readTuning = async () => {
      const t = cached.get(key)?.tuning ?? new Error(`project ${key} not found`);
      if (t instanceof Error) throw t;
      return t;
    };
    const b0 = { dataDir: loopDir, loopDir, once: false, dryRun: false, workersFlag: undefined };
    const sc = o.sharedClient ? { sharedClient: o.sharedClient } : {};
    let unit: L.ProjectUnit;
    try {
      unit = await setUp(file, {
        ...b0,
        stopped: isStopped,
        log,
        sharedDb,
        readTuning,
        ticketDocuments,
        ...sc,
      });
    } catch (e) {
      return markDegraded(key, e);
    }
    if (stopped.value) return void (await unit.close().catch(noop));
    clearDegraded(key);
    const r: Running = { key, fingerprint, unit, stopped: mine, done: Promise.resolve() };
    if (startWorkers) {
      o.sharedClient?.startInBackground();
      beat(key, unit);
      r.watch = setInterval(() => {
        if (!isStopped()) void unit.pipeline.watch().catch((e) => markDegraded(key, e));
      }, L.WATCH_TICK_MS);
      r.watch.unref?.();
      const step = async () => {
        if (isStopped()) return { status: "idle" };
        try {
          const run = async () => (isStopped() ? { status: "idle" } : await unit.pipeline.step());
          const res = gate ? await L.gateStep(run, gate, key, log)() : await run();
          clearDegraded(key);
          return res;
        } catch (e) {
          markDegraded(key, e);
          return { status: "idle" };
        }
      };
      const intervalMs = () => L.idleIntervalMs(undefined, unit.pipeline.intervalSeconds);
      const wCtx = { step, once: false, intervalMs, log, stopped: isStopped };
      r.done = L.runLoops(L.workerSpecs(wCtx, key, unit.workers)).catch((e: unknown) =>
        markDegraded(key, e),
      );
    }
    running.set(key, r);
    publish();
    log(`[${key}] running`);
  };
  const syncOne = async (key: string) => {
    if (stopped.value) return;
    const [prev, rec] = [cached.get(key)?.record, refreshCache(key)];
    let want: { file: L.ConfigFile; fp: string } | null = null;
    if (rec) {
      try {
        const file = configFileOf(rec);
        want = { file, fp: fingerprintOf(file) };
      } catch (e) {
        markDegraded(key, e, rec);
      }
    } else clearDegraded(key);
    const cur = running.get(key);
    if (cur && cur.fingerprint !== want?.fp) {
      const drop = () => {
        running.delete(key);
        publish();
      };
      if (!want) drop();
      await stopOne(cur, !want).catch((e) => markDegraded(key, e, prev));
      if (want) drop();
      log(want ? `[${key}] stopped for new settings` : `[${key}] stopped`);
    }
    if (want && !running.has(key) && !stopped.value) await startOne(key, want.file, want.fp);
  };
  const enqueue = (key: string) => {
    const p0 = chains.get(key) ?? Promise.resolve();
    const next = p0.then(() => syncOne(key)).catch((e) => markDegraded(key, e));
    chains.set(key, next);
    void next.finally(() => {
      if (chains.get(key) === next) chains.delete(key);
    });
  };
  const syncAll = () => {
    refreshCache();
    for (const k of new Set([...cached.keys(), ...running.keys()])) enqueue(k);
  };
  syncAll();
  const onHb = () => {
    for (const r of running.values()) beat(r.key, r.unit);
    for (const k of cached.keys()) if (!running.has(k) && !chains.has(k)) enqueue(k);
  };
  let hbTimer = startWorkers ? setInterval(onHb, o.retryMs ?? 60_000) : undefined;
  hbTimer?.unref?.();
  let closed = false;
  const stop = () => {
    stopped.value = true;
    gate?.close();
    clearInterval(hbTimer);
    hbTimer = undefined;
    for (const r of running.values()) clearInterval(r.watch);
  };
  const handleRpc: RpcFn = async (req, path, auth) => {
    if (path !== "/loop/rpc") return null;
    const ctx = requireAuth(req, auth);
    if (ctx instanceof Response) return ctx;
    if (req.method !== "POST") return H.methodNotAllowed("POST");
    const rpc = await H.parseJsonRpcRequest(req, MAX_LOOP_RPC_BODY_BYTES, false);
    if (rpc instanceof Response) return rpc;
    if (rpc.id === undefined) return H.empty(202);
    const { user } = ctx;
    const mem = user.role === "admin" ? undefined : new Set(store.listProjectKeysOfMember(user.id));
    const msg = {
      id: rpc.id,
      method: rpc.method,
      params: injectVerifiedActor(rpc.method, rpc.params, user),
    };
    const allow = mem ? (k: string) => mem.has(k) : undefined;
    const rpcOk = (result: unknown) => H.json(200, { jsonrpc: "2.0", id: rpc.id, result });
    const rpcInvalid = () =>
      H.json(200, {
        jsonrpc: "2.0",
        id: rpc.id,
        error: { code: -32602, message: "Invalid params" },
      });
    if (rpc.method === LP.LOOP_SESSION_GET) {
      const parsed = LP.LoopSessionGetParamsSchema.safeParse(rpc.params);
      if (!parsed.success) return rpcInvalid();
      const { project, sessionId, limit } = parsed.data;
      if (allow && !allow(project))
        return rpcOk({
          status: "failed",
          reason: "forbidden",
          message: "project is not visible to user",
        } satisfies LP.LoopSessionGetResult);
      const api = running.get(project)?.unit.api;
      if (!api || !(await sessionBelongsToProject(api, sessionId)))
        return rpcOk({
          status: "failed",
          reason: "session_not_found",
          message: "session not found",
        } satisfies LP.LoopSessionGetResult);
      if (!api.readSession)
        return rpcOk({
          status: "failed",
          reason: "executor_offline",
          message: "executor is offline",
        } satisfies LP.LoopSessionGetResult);
      try {
        const res = await api.readSession(sessionId, { limit });
        log(`loop api ${rpc.method} ${res.status}`);
        return rpcOk(res);
      } catch (err) {
        const message = H.errMsg(err).slice(0, 500);
        log(`loop api ${rpc.method} error: ${message}`);
        return rpcOk({
          status: "failed",
          reason: "executor_offline",
          message,
        } satisfies LP.LoopSessionGetResult);
      }
    }
    if (rpc.method === LP.LOOP_SESSION_PERMISSION_ANSWER) {
      const parsed = LP.LoopSessionPermissionAnswerParamsSchema.safeParse(msg.params);
      if (!parsed.success) return rpcInvalid();
      const { project, sessionId, requestId, decision, actor } = parsed.data;
      if (allow && !allow(project))
        return rpcOk({
          status: "failed",
          reason: "forbidden",
          message: "project is not visible to user",
        } satisfies LP.LoopSessionPermissionAnswerResult);
      const api = running.get(project)?.unit.api;
      if (!api || !(await sessionBelongsToProject(api, sessionId)))
        return rpcOk({
          status: "failed",
          reason: "not_found",
          message: "pending permission not found",
        } satisfies LP.LoopSessionPermissionAnswerResult);
      if (!api.answerPermission)
        return rpcOk({
          status: "failed",
          reason: "executor_offline",
          message: "executor is offline",
        } satisfies LP.LoopSessionPermissionAnswerResult);
      try {
        const res = await api.answerPermission(sessionId, requestId, decision, actor);
        log(`loop api ${rpc.method} ${res.status}`);
        return rpcOk(res);
      } catch (err) {
        const message = H.errMsg(err).slice(0, 500);
        log(`loop api ${rpc.method} error: ${message}`);
        return rpcOk({
          status: "failed",
          reason: "executor_offline",
          message,
        } satisfies LP.LoopSessionPermissionAnswerResult);
      }
    }
    const reply = await L.answerLoopMessage(
      cachedConfig,
      msg,
      () => loopDir,
      apiHandler,
      loopApi,
      allow,
    );
    return reply === undefined ? H.empty(202) : H.json(200, reply);
  };
  return {
    configured: true,
    handleRpc,
    degradedProjects: () => [...degraded.values()],
    runningProjects: () => [...running.keys()],
    projectsChanged(key) {
      if (stopped.value) return;
      if (key === undefined) return syncAll();
      refreshCache(key);
      enqueue(key);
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
      const waitDone = Promise.allSettled([...all.map((r) => r.done), ...chains.values()]);
      await Promise.race([waitDone, new Promise((r) => setTimeout(r, 2_000))]);
      await Promise.allSettled(all.map((r) => r.unit.close()));
      running.clear();
      H.safe(() => sharedDb.close());
    },
  };
}
