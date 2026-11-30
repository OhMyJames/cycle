// The Loop's JSON-RPC 2.0 answers (docs/protocol.md §17). `cloud/gateway` serves them on `POST /loop/rpc`; there is
// no standalone server or unix socket any more (CYC-610).

import {
  LOOP_API_PROJECTS_LIST,
  LOOP_EVENTS_LIST,
  LOOP_PROJECTS_LIST,
  LOOP_RUNS_LIST,
  LoopEventsListParamsSchema,
} from "@cycle/protocol/loop";
import { ApiError, type LoopApi, LoopApiHandler, type ProjectScope } from "./api.ts";
import type { Config } from "./config.ts";
import { SqliteStore } from "./db/store.ts";
import { eventsList } from "./events.ts";
import { projectsList } from "./projects.ts";
import { runsList, type StateDirOf } from "./runs.ts";

/** The `loop.db` store the server already has open for a Project, if any. */
const storeOf =
  (loopApi: LoopApi | undefined) =>
  (projectKey: string): SqliteStore | undefined => {
    const store = loopApi?.projects.find((p) => p.projectKey === projectKey)?.store;
    return store instanceof SqliteStore ? store : undefined;
  };

export type LoopRpcMessage = {
  id?: unknown;
  method?: unknown;
  params?: unknown;
};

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
  api: LoopApiHandler | undefined,
  loopApi?: LoopApi,
  /** Narrows every method to the Projects the caller may see (CYC-610); one it may not see is answered as unknown. */
  scope?: ProjectScope,
): Promise<LoopRpcResponse | undefined> => {
  const id = message.id ?? null;
  const config =
    scope === undefined
      ? fullConfig
      : { ...fullConfig, projects: fullConfig.projects.filter((p) => scope(p.projectKey)) };
  // A notification has no id and gets no answer.
  if (message.id === undefined) return undefined;
  if (message.method === LOOP_PROJECTS_LIST || message.method === LOOP_API_PROJECTS_LIST)
    return { jsonrpc: "2.0", id, result: projectsList(config) };
  if (
    api !== undefined &&
    typeof message.method === "string" &&
    LoopApiHandler.handles(message.method)
  ) {
    try {
      return {
        jsonrpc: "2.0",
        id,
        result: await api.call(message.method, message.params, scope),
      };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        error:
          error instanceof ApiError
            ? {
                code: error.code,
                message: error.message,
                ...(error.reason ? { data: { reason: error.reason } } : {}),
              }
            : { code: -32603, message: "Internal error" },
      };
    }
  }
  if (message.method === LOOP_RUNS_LIST) {
    try {
      return {
        jsonrpc: "2.0",
        id,
        result: await runsList(config, stateDirOf, storeOf(loopApi)),
      };
    } catch {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: "Internal error" },
      };
    }
  }
  if (message.method === LOOP_EVENTS_LIST) {
    const params = LoopEventsListParamsSchema.safeParse(message.params);
    const fail = (code: number, text: string, reason?: string): LoopRpcResponse => ({
      jsonrpc: "2.0",
      id,
      error: { code, message: text, ...(reason ? { data: { reason } } : {}) },
    });
    if (!params.success || !config.projects.some((p) => p.projectKey === params.data.projectKey))
      return fail(-32602, "Invalid params");
    const { projectKey, afterSeq, limit } = params.data;
    try {
      const result = await eventsList(
        projectKey,
        stateDirOf(projectKey),
        afterSeq,
        limit,
        storeOf(loopApi)(projectKey),
      );
      return { jsonrpc: "2.0", id, result };
    } catch (error) {
      return (error as Error).message === "seq_ahead"
        ? fail(-32602, "Invalid params", "seq_ahead")
        : fail(-32603, "Internal error");
    }
  }
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: "Method not found" },
  };
};
