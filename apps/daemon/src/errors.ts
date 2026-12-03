import { RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import { CycleErrorCode } from "@cycle/protocol";

export class RpcError extends RequestError {}

export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;
export const RESOURCE_NOT_FOUND = -32002;
export const UNSUPPORTED_VERSION = -32022;

export const logUnavailable = (sessionId: string, detail: string): RpcError =>
  new RpcError(CycleErrorCode.LogUnavailable, "The session's history cannot be read or written", {
    sessionId,
    detail,
  });

export const sessionNotFound = (sessionId: string): RpcError =>
  new RpcError(RESOURCE_NOT_FOUND, "Session not found", { sessionId });

export const queueFull = (sessionId: string, limit: number): RpcError =>
  new RpcError(CycleErrorCode.SessionBusy, `${limit} messages are already waiting for the agent`, {
    sessionId,
    queued: limit,
  });

export const sessionBusy = (sessionId: string): RpcError =>
  new RpcError(CycleErrorCode.SessionBusy, "The session is working", { sessionId });
