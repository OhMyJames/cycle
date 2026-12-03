import { existsSync } from "node:fs";
import { join } from "node:path";
import * as P from "@cycle/protocol/loop";
import { z } from "zod";
import {
  ApiError,
  compareRunKeys,
  type LoopApi,
  LoopApiHandler,
  type ProjectScope,
} from "./api.ts";
import { DB_FILE, SqliteStore } from "./db/store.ts";

export const ConfigSchema = z.object({
  projects: z
    .array(
      z.object({
        name: z.string().min(1),
        projectKey: z.string().min(1),
        repo: z.object({ url: z.string().min(1), forge: P.LoopForgeSchema }),
        token: z.string().min(1),
      }),
    )
    .refine(
      (projects) => new Set(projects.map((p) => p.projectKey)).size === projects.length,
      "projectKey must be unique",
    ),
});
export type Config = z.infer<typeof ConfigSchema>;

export const repoDisplayName = (url: string): string => {
  const path = url
    .replace(/^[a-z+]+:\/\/(?:[^/@]*@)?[^/]+\//i, "")
    .replace(/^[^@/]*@[^:]+:/, "")
    .replace(/\.git$/, "")
    .replace(/^\/+|\/+$/g, "");
  return /^[\w.-]+(?:\/[\w.-]+)+$/.test(path) ? path : "repository";
};

export const projectsList = (config: Config): { projects: P.LoopProject[] } => ({
  projects: config.projects.map((p) => ({
    name: p.name,
    projectKey: p.projectKey,
    repo: { displayName: repoDisplayName(p.repo.url), forge: p.repo.forge },
  })),
});

const dbPage = (
  projectKey: string,
  store: SqliteStore,
  afterSeq: number,
  limit: number,
): P.LoopEventsListResult => {
  const { events: rows, maxSeq } = store.eventsPage(afterSeq, limit);
  if (afterSeq > maxSeq) throw new Error("seq_ahead");
  const events: P.LoopEvent[] = [];
  for (const r of rows)
    try {
      events.push(P.LoopEventSchema.parse({ seq: r.seq, ts: r.ts, run: r.run, kind: r.kind }));
    } catch {}
  const lastSeq = rows.length > 0 ? (rows.at(-1) as { seq: number }).seq : afterSeq;
  return { projectKey, events, lastSeq, hasMore: lastSeq < maxSeq };
};

export const eventsList = async (
  projectKey: string,
  stateDir: string | undefined,
  afterSeq: number,
  limit: number,
  openStore?: SqliteStore,
): Promise<P.LoopEventsListResult> => {
  if (openStore !== undefined) return dbPage(projectKey, openStore, afterSeq, limit);
  if (stateDir === undefined) throw new Error("state_dir_unknown");
  if (!existsSync(join(stateDir, DB_FILE))) {
    if (afterSeq > 0) throw new Error("seq_ahead");
    return { projectKey, events: [], lastSeq: 0, hasMore: false };
  }
  let opened: SqliteStore | undefined;
  try {
    opened = SqliteStore.open(stateDir, () => new Date());
    return dbPage(projectKey, opened, afterSeq, limit);
  } catch (error) {
    if ((error as Error).message === "seq_ahead") throw error;
    throw new Error("events_unreadable");
  } finally {
    opened?.close();
  }
};

export type StateDirOf = (projectKey: string) => string | undefined;
const dbRuns = (projectKey: string, store: SqliteStore): P.LoopProjectRuns => {
  const runs: P.LoopRun[] = [];
  for (const r of store.runSummaries())
    try {
      runs.push(
        P.LoopRunSchema.parse({
          key: r.key,
          kind: r.kind === "design" ? "research" : r.kind,
          state: r.phase === "done" ? "done" : r.phase === "blocked" ? "blocked" : "active",
          startedAt: r.startedAt,
          updatedAt: r.updatedAt,
        }),
      );
    } catch {}
  runs.sort((a, b) => compareRunKeys(a.key, b.key));
  return { projectKey, runs };
};

const projectRuns = async (
  projectKey: string,
  stateDir: string | undefined,
  openStore?: SqliteStore,
): Promise<P.LoopProjectRuns> => {
  if (openStore !== undefined) return dbRuns(projectKey, openStore);
  if (stateDir === undefined) throw new Error("state_dir_unknown");
  if (!existsSync(stateDir)) throw new Error("state_dir_missing");
  if (!existsSync(join(stateDir, DB_FILE))) return { projectKey, runs: [] };
  let opened: SqliteStore | undefined;
  try {
    opened = SqliteStore.open(stateDir, () => new Date());
    return dbRuns(projectKey, opened);
  } catch {
    throw new Error("runs_unreadable");
  } finally {
    opened?.close();
  }
};

export const runsList = async (
  config: Config,
  stateDirOf: StateDirOf,
  storeOf: (projectKey: string) => SqliteStore | undefined = () => undefined,
): Promise<{ projects: P.LoopProjectRuns[] }> => ({
  projects: await Promise.all(
    config.projects.map((p) =>
      projectRuns(p.projectKey, stateDirOf(p.projectKey), storeOf(p.projectKey)),
    ),
  ),
});

const storeOf =
  (loopApi?: LoopApi) =>
  (projectKey: string): SqliteStore | undefined => {
    const store = loopApi?.projects.find((p) => p.projectKey === projectKey)?.store;
    return store instanceof SqliteStore ? store : undefined;
  };

export type LoopRpcMessage = { id?: unknown; method?: unknown; params?: unknown };
export type LoopRpcResponse =
  | { jsonrpc: "2.0"; id: unknown; result: unknown }
  | {
      jsonrpc: "2.0";
      id: unknown;
      error: { code: number; message: string; data?: { reason: string } };
    };

export const answerLoopMessage = async (
  fullConfig: Config,
  message: LoopRpcMessage,
  stateDirOf: StateDirOf,
  api?: LoopApiHandler,
  loopApi?: LoopApi,
  scope?: ProjectScope,
): Promise<LoopRpcResponse | undefined> => {
  if (message.id === undefined) return undefined;
  const id = message.id ?? null;
  const fail = (code: number, text: string, reason?: string): LoopRpcResponse => ({
    jsonrpc: "2.0",
    id,
    error: { code, message: text, ...(reason ? { data: { reason } } : {}) },
  });
  const config = scope
    ? { ...fullConfig, projects: fullConfig.projects.filter((p) => scope(p.projectKey)) }
    : fullConfig;
  if (message.method === P.LOOP_PROJECTS_LIST || message.method === P.LOOP_API_PROJECTS_LIST)
    return { jsonrpc: "2.0", id, result: projectsList(config) };
  if (api && typeof message.method === "string" && LoopApiHandler.handles(message.method))
    try {
      return { jsonrpc: "2.0", id, result: await api.call(message.method, message.params, scope) };
    } catch (error) {
      return error instanceof ApiError
        ? fail(error.code, error.message, error.reason)
        : fail(-32603, "Internal error");
    }
  if (message.method === P.LOOP_RUNS_LIST)
    try {
      return { jsonrpc: "2.0", id, result: await runsList(config, stateDirOf, storeOf(loopApi)) };
    } catch {
      return fail(-32603, "Internal error");
    }
  if (message.method === P.LOOP_EVENTS_LIST) {
    const params = P.LoopEventsListParamsSchema.safeParse(message.params);
    if (!params.success || !config.projects.some((p) => p.projectKey === params.data.projectKey))
      return fail(-32602, "Invalid params");
    const { projectKey, afterSeq, limit } = params.data;
    try {
      return {
        jsonrpc: "2.0",
        id,
        result: await eventsList(
          projectKey,
          stateDirOf(projectKey),
          afterSeq,
          limit,
          storeOf(loopApi)(projectKey),
        ),
      };
    } catch (error) {
      return (error as Error).message === "seq_ahead"
        ? fail(-32602, "Invalid params", "seq_ahead")
        : fail(-32603, "Internal error");
    }
  }
  return fail(-32601, "Method not found");
};
