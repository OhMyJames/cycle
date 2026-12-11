import type {
  LoopPendingPermission,
  LoopPermissionAnswerFailure,
  LoopPermissionAnswerResult,
  LoopPermissionDecision,
  LoopSessionAnswer,
  LoopSessionEntry,
  LoopSessionReadFailure,
  LoopSessionState,
} from "../api.ts";

export type LoopPermissionNonDuplicateFailure = Exclude<
  LoopPermissionAnswerFailure,
  "already_answered"
>;

export type LoopPermissionItemStatus =
  | { kind: "pending" }
  | { kind: "responding"; decision: LoopPermissionDecision }
  | { kind: "answered"; decision: LoopPermissionDecision }
  | { kind: "already_answered"; message?: string | undefined }
  | {
      kind: "failed";
      decision: LoopPermissionDecision;
      reason: LoopPermissionNonDuplicateFailure;
      message?: string | undefined;
    };

export type LoopGatewaySessionRefreshError = {
  reason: LoopSessionReadFailure;
  message?: string | undefined;
};

export type LoopGatewaySessionState =
  | { kind: "loading" }
  | {
      kind: "error";
      reason: LoopSessionReadFailure;
      message?: string | undefined;
    }
  | {
      kind: "ready";
      sessionId: string;
      state: LoopSessionState;
      entries: LoopSessionEntry[];
      truncated: boolean;
      pendingPermissions: LoopPendingPermission[];
      permissionStates: Record<string, LoopPermissionItemStatus>;
      refreshError?: LoopGatewaySessionRefreshError | undefined;
    };

export type LoopSessionPanelMode = "direct" | "gateway";

export const loopSessionMode = (input: {
  projectKey?: string | undefined;
  locationId?: string | undefined;
  connected: boolean;
  hasDirectSession: boolean;
  allowMissingSession: boolean;
}): LoopSessionPanelMode => {
  const canOpenDirect =
    input.locationId !== undefined &&
    input.connected &&
    (input.hasDirectSession || input.allowMissingSession);
  if (canOpenDirect) return "direct";
  return input.projectKey !== undefined ? "gateway" : "direct";
};

export const initialLoopSessionState = (): LoopGatewaySessionState => ({ kind: "loading" });

const TERMINAL_PERMISSION_FAILURES = new Set<LoopPermissionNonDuplicateFailure>([
  "session_ended",
  "not_found",
  "forbidden",
  "unsupported",
]);

export const permissionStatusOf = (
  state: LoopGatewaySessionState,
  requestId: string,
): LoopPermissionItemStatus => {
  if (state.kind !== "ready") return { kind: "pending" };
  return state.permissionStates[requestId] ?? { kind: "pending" };
};

export const permissionActionsFor = (
  status: LoopPermissionItemStatus,
): { canAnswer: boolean; showButtons: boolean } => {
  switch (status.kind) {
    case "pending":
      return { canAnswer: true, showButtons: true };
    case "responding":
      return { canAnswer: false, showButtons: true };
    case "answered":
    case "already_answered":
      return { canAnswer: false, showButtons: false };
    case "failed":
      return TERMINAL_PERMISSION_FAILURES.has(status.reason)
        ? { canAnswer: false, showButtons: false }
        : { canAnswer: true, showButtons: true };
  }
};

export const applyLoopSessionAnswer = (
  prev: LoopGatewaySessionState,
  answer: LoopSessionAnswer,
): LoopGatewaySessionState => {
  if (answer.kind === "failed") {
    const failure: LoopGatewaySessionRefreshError = {
      reason: answer.reason,
      ...(answer.message !== undefined ? { message: answer.message } : {}),
    };
    if (prev.kind === "ready") {
      return { ...prev, refreshError: failure };
    }
    return { kind: "error", ...failure };
  }
  const permissionStates: Record<string, LoopPermissionItemStatus> = {};
  for (const perm of answer.pendingPermissions) {
    const existing = prev.kind === "ready" ? prev.permissionStates[perm.requestId] : undefined;
    permissionStates[perm.requestId] =
      existing &&
      (existing.kind === "responding" ||
        existing.kind === "answered" ||
        existing.kind === "already_answered")
        ? existing
        : { kind: "pending" };
  }
  return {
    kind: "ready",
    sessionId: answer.sessionId,
    state: answer.state,
    entries: answer.entries,
    truncated: answer.truncated,
    pendingPermissions: answer.pendingPermissions,
    permissionStates,
  };
};

export const beginPermissionAnswer = (
  state: LoopGatewaySessionState,
  requestId: string,
  decision: LoopPermissionDecision,
): LoopGatewaySessionState => {
  if (state.kind !== "ready") return state;
  if (!state.pendingPermissions.some((p) => p.requestId === requestId)) return state;
  const current = permissionStatusOf(state, requestId);
  if (!permissionActionsFor(current).canAnswer) return state;
  return {
    ...state,
    permissionStates: {
      ...state.permissionStates,
      [requestId]: { kind: "responding", decision },
    },
  };
};

export const applyPermissionAnswerResult = (
  state: LoopGatewaySessionState,
  requestId: string,
  decision: LoopPermissionDecision,
  result: LoopPermissionAnswerResult,
): LoopGatewaySessionState => {
  if (state.kind !== "ready") return state;
  if (!state.pendingPermissions.some((p) => p.requestId === requestId)) return state;
  const nextStatus: LoopPermissionItemStatus =
    result.kind === "ok"
      ? { kind: "answered", decision: result.decision }
      : result.reason === "already_answered"
        ? { kind: "already_answered", message: result.message }
        : {
            kind: "failed",
            decision,
            reason: result.reason,
            message: result.message,
          };
  return {
    ...state,
    permissionStates: {
      ...state.permissionStates,
      [requestId]: nextStatus,
    },
  };
};
