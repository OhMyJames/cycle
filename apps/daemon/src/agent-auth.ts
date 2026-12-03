import { randomUUID } from "node:crypto";
import {
  AgentAuthDriverError,
  type AgentAuthFlowHandle,
  type AgentSetupProvider,
} from "@cycle/harness";
import {
  type AgentAuthCompleted,
  type AgentAuthFailureReason,
  type AgentAuthMode,
  type AgentAuthStartResult,
  CycleErrorCode,
} from "@cycle/protocol";
import { INVALID_PARAMS, RpcError } from "./errors.ts";
import { type Logger, silentLogger } from "./logger.ts";

export const AUTH_FLOW_TTL_MS = 10 * 60_000;
const FINISHED_FLOW_CAP = 200;
const CLOSE_WAIT_MS = 5_000;

type FlowState = "pending" | "submitting" | "cancelled" | "expired" | "completed";

type ActiveFlow = {
  kind: "flow";
  flowId: string;
  agent: string;
  connectionId: string;
  mode: AgentAuthMode;
  state: FlowState;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  handle: AgentAuthFlowHandle;
  invalidateCache?: (() => void) | undefined;
};

type StartingEntry = {
  kind: "starting";
  connectionId: string;
  aborted: boolean;
  abort: AbortController;
};

type ActiveEntry = StartingEntry | { kind: "logout" } | ActiveFlow;

type FinishedFlowRecord = {
  connectionId: string;
  outcome: "consumed" | "inactive";
};

export type AgentAuthManagerOptions = {
  ttlMs?: number | undefined;
  now?: (() => number) | undefined;
  log?: Logger | undefined;
  onCompleted: (connectionId: string, payload: AgentAuthCompleted) => void;
  onChanged: (agent: string) => void;
  onSignedIn?: ((agent: string) => void) | undefined;
};

const authError = (reason: AgentAuthFailureReason, message: string): RpcError =>
  new RpcError(CycleErrorCode.AgentAuthFailed, message, { reason });

const paramError = (reason: string, message: string): RpcError =>
  new RpcError(INVALID_PARAMS, message, { reason });

const toFailureReason = (error: unknown): AgentAuthFailureReason =>
  error instanceof AgentAuthDriverError ? error.reason : "process_failed";

export class AgentAuthManager {
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #log: Logger;
  readonly #onCompleted: (connectionId: string, payload: AgentAuthCompleted) => void;
  readonly #onChanged: (agent: string) => void;
  readonly #onSignedIn: (agent: string) => void;

  readonly #activeByAgent = new Map<string, ActiveEntry>();
  readonly #flowsById = new Map<string, ActiveFlow>();
  readonly #finishedFlows = new Map<string, FinishedFlowRecord>();
  readonly #inFlight = new Set<Promise<unknown>>();
  #closed = false;

  constructor(options: AgentAuthManagerOptions) {
    this.#ttlMs = options.ttlMs ?? AUTH_FLOW_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
    this.#log = options.log ?? silentLogger;
    this.#onCompleted = options.onCompleted;
    this.#onChanged = options.onChanged;
    this.#onSignedIn = options.onSignedIn ?? (() => {});
  }

  stateFor(agent: string): "signing_in" | "signing_out" | undefined {
    const entry = this.#activeByAgent.get(agent);
    if (entry === undefined) return undefined;
    return entry.kind === "logout" ? "signing_out" : "signing_in";
  }

  async start(
    connectionId: string,
    agent: string,
    requestedMode: AgentAuthMode | undefined,
    provider: AgentSetupProvider,
  ): Promise<AgentAuthStartResult> {
    if (this.#closed) throw authError("cancelled", "Daemon is shutting down");

    const binary = await provider.probeBinary();
    if (this.#closed) throw authError("cancelled", "Daemon is shutting down");
    if (binary.problem !== undefined) {
      throw authError("binary_unavailable", "Agent binary is unavailable");
    }

    const allowedModes = provider.signInModes();
    const mode = requestedMode ?? allowedModes[0]?.mode;
    if (mode === undefined || !allowedModes.some((m) => m.mode === mode)) {
      throw paramError("unsupported_mode", "Requested sign-in mode is not supported");
    }
    const driver = provider.authDriver;
    if (driver === undefined) {
      throw paramError("unsupported_mode", "In-app sign-in is not enabled for this agent");
    }

    if (this.#activeByAgent.has(agent)) {
      throw authError("auth_in_progress", "An authentication operation is already in progress");
    }
    const placeholder: StartingEntry = {
      kind: "starting",
      connectionId,
      aborted: false,
      abort: new AbortController(),
    };
    this.#activeByAgent.set(agent, placeholder);

    const starting = this.#track(
      (async (): Promise<AgentAuthFlowHandle | undefined> => {
        let handle: AgentAuthFlowHandle;
        try {
          handle = await driver.start(mode, placeholder.abort.signal);
        } catch (error) {
          if (this.#activeByAgent.get(agent) === placeholder) this.#activeByAgent.delete(agent);
          throw error;
        }
        if (this.#closed || placeholder.aborted || this.#activeByAgent.get(agent) !== placeholder) {
          try {
            await Promise.resolve(handle.cancel()).catch(() => {});
          } finally {
            if (this.#activeByAgent.get(agent) === placeholder) this.#activeByAgent.delete(agent);
          }
          return undefined;
        }
        return handle;
      })(),
    );

    let handle: AgentAuthFlowHandle | undefined;
    try {
      handle = await starting;
    } catch (error) {
      const reason = toFailureReason(error);
      this.#log.warn("agent_auth_start_failed", { agent, mode, reason });
      throw authError(reason, "Failed to start agent sign-in");
    }
    if (handle === undefined) {
      this.#log.info("agent_auth_aborted_starting", { agent, mode });
      throw authError("cancelled", "Sign-in was cancelled before it started");
    }

    const flowId = randomUUID();
    const expiresAt = this.#now() + this.#ttlMs;
    const timer = setTimeout(() => {
      void this.#expire(flowId);
    }, this.#ttlMs);

    const flow: ActiveFlow = {
      kind: "flow",
      flowId,
      agent,
      connectionId,
      mode,
      state: "pending",
      expiresAt,
      timer,
      handle,
      invalidateCache: driver.invalidateCache,
    };
    this.#activeByAgent.set(agent, flow);
    this.#flowsById.set(flowId, flow);
    this.#log.info("agent_auth_started", { agent, mode, flowId });
    this.#onChanged(agent);

    void handle.completed.then(
      (outcome) => this.#onFlowSettled(flow, outcome),
      (error) => this.#onFlowSettled(flow, { ok: false, reason: toFailureReason(error) }),
    );

    return {
      flowId,
      mode,
      expiresAt,
      ...(handle.authorizationUrl !== undefined
        ? { authorizationUrl: handle.authorizationUrl }
        : {}),
      ...(handle.verificationUrl !== undefined ? { verificationUrl: handle.verificationUrl } : {}),
      ...(handle.userCode !== undefined ? { userCode: handle.userCode } : {}),
    };
  }

  async submit(connectionId: string, flowId: string, code: string): Promise<{ ok: true }> {
    const flow = this.#flowsById.get(flowId);
    if (flow === undefined) {
      const finished = this.#finishedFlows.get(flowId);
      if (finished !== undefined) {
        if (finished.connectionId !== connectionId) {
          throw paramError("flow_forbidden", "Auth flow belongs to another connection");
        }
        throw paramError(
          finished.outcome === "consumed" ? "flow_consumed" : "flow_not_active",
          "Auth flow is no longer accepting submissions",
        );
      }
      throw paramError("flow_not_found", "Unknown auth flow");
    }
    if (flow.connectionId !== connectionId) {
      throw paramError("flow_forbidden", "Auth flow belongs to another connection");
    }
    if (flow.mode !== "code" || flow.handle.submit === undefined) {
      throw paramError("flow_not_active", "Auth flow does not accept code submission");
    }
    if (flow.state === "submitting" || flow.state === "completed") {
      throw paramError("flow_consumed", "Authorization code was already submitted");
    }
    if (flow.state !== "pending") {
      throw paramError("flow_not_active", "Auth flow is no longer active");
    }

    flow.state = "submitting";
    this.#log.info("agent_auth_submitting", { agent: flow.agent, flowId });

    let outcome: { ok: true } | { ok: false; reason: AgentAuthFailureReason };
    try {
      outcome = await flow.handle.submit(code);
    } catch (error) {
      outcome = { ok: false, reason: toFailureReason(error) };
    }

    const ended = flow.state as FlowState;
    if (outcome.ok && (ended === "cancelled" || ended === "expired")) {
      this.#signedIn(flow.agent);
      this.#onChanged(flow.agent);
      throw authError(ended, "Auth flow ended before the code was accepted");
    }

    if (!outcome.ok) {
      if (flow.state === "submitting" && this.#flowsById.get(flow.flowId) === flow) {
        this.#finishFlow(flow, "completed", "consumed", {
          flowId: flow.flowId,
          agent: flow.agent,
          ok: false,
          reason: outcome.reason,
        });
      }
      await Promise.resolve(flow.handle.cancel()).catch(() => {});
      throw authError(outcome.reason, "Authorization code submission failed");
    }

    return { ok: true };
  }

  async cancel(connectionId: string, flowId: string): Promise<void> {
    const flow = this.#flowsById.get(flowId);
    if (flow === undefined) {
      const finished = this.#finishedFlows.get(flowId);
      if (finished !== undefined) {
        if (finished.connectionId !== connectionId) {
          throw paramError("flow_forbidden", "Auth flow belongs to another connection");
        }
        throw paramError("flow_not_active", "Auth flow is no longer active");
      }
      throw paramError("flow_not_found", "Unknown auth flow");
    }
    if (flow.connectionId !== connectionId) {
      throw paramError("flow_forbidden", "Auth flow belongs to another connection");
    }
    if (flow.state !== "pending") {
      throw paramError("flow_not_active", "Auth flow can no longer be cancelled");
    }

    this.#finishFlow(flow, "cancelled", "inactive", {
      flowId: flow.flowId,
      agent: flow.agent,
      ok: false,
      reason: "cancelled",
    });
    this.#log.info("agent_auth_cancelled", { agent: flow.agent, flowId });
    await Promise.resolve(flow.handle.cancel()).catch(() => {});
  }

  async logout(
    agent: string,
    provider: AgentSetupProvider,
    onSignedOut: () => Promise<void> | void,
  ): Promise<void> {
    if (this.#closed) throw authError("cancelled", "Daemon is shutting down");
    const driver = provider.authDriver;
    const logoutDriver = driver?.logout;
    if (!provider.canSignOut() || driver === undefined || logoutDriver === undefined) {
      throw paramError("unsupported_mode", "Sign-out is not supported for this agent");
    }
    if (this.#activeByAgent.has(agent)) {
      throw authError("auth_in_progress", "An authentication operation is already in progress");
    }

    const entry: ActiveEntry = { kind: "logout" };
    this.#activeByAgent.set(agent, entry);
    this.#onChanged(agent);

    try {
      await this.#track(logoutDriver.call(driver));
      driver.invalidateCache?.();
      await onSignedOut();
      this.#log.info("agent_signed_out", { agent });
    } catch (error) {
      const reason = toFailureReason(error);
      this.#log.warn("agent_sign_out_failed", { agent, reason });
      throw authError(reason, "Failed to sign out");
    } finally {
      if (this.#activeByAgent.get(agent) === entry) this.#activeByAgent.delete(agent);
      this.#onChanged(agent);
    }
  }

  onConnectionClosed(connectionId: string): void {
    for (const entry of this.#activeByAgent.values()) {
      if (entry.kind === "starting" && entry.connectionId === connectionId) {
        entry.aborted = true;
        entry.abort.abort();
      }
    }
    const owned = [...this.#flowsById.values()].filter((f) => f.connectionId === connectionId);
    for (const flow of owned) {
      this.#detachFlow(flow, "cancelled", "inactive");
      this.#log.info("agent_auth_aborted_disconnect", { agent: flow.agent, flowId: flow.flowId });
      void Promise.resolve(flow.handle.cancel()).catch(() => {});
      this.#onChanged(flow.agent);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const entry of this.#activeByAgent.values()) {
      if (entry.kind === "starting") {
        entry.aborted = true;
        entry.abort.abort();
      }
    }
    const flows = [...this.#flowsById.values()];
    this.#flowsById.clear();
    for (const flow of flows) {
      if (this.#activeByAgent.get(flow.agent) === flow) this.#activeByAgent.delete(flow.agent);
    }
    const cancelled = Promise.all(
      flows.map(async (flow) => {
        clearTimeout(flow.timer);
        if (flow.state === "pending" || flow.state === "submitting") {
          flow.state = "cancelled";
          this.#recordFinished(flow.flowId, flow.connectionId, "inactive");
        }
        await Promise.resolve(flow.handle.cancel()).catch(() => {});
      }),
    );
    const pending = Promise.allSettled([...this.#inFlight]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), CLOSE_WAIT_MS);
    });
    const result = await Promise.race([Promise.all([cancelled, pending]), bounded]);
    clearTimeout(timer);
    if (result === "timeout") {
      this.#log.warn("agent_auth_close_timeout", { pending: this.#inFlight.size });
    }
  }

  #signedIn(agent: string): void {
    try {
      this.#onSignedIn(agent);
    } catch (error) {
      this.#log.warn("agent_auth_signed_in_hook_failed", {
        agent,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  #track<T>(promise: Promise<T>): Promise<T> {
    this.#inFlight.add(promise);
    const remove = () => {
      this.#inFlight.delete(promise);
    };
    promise.then(remove, remove);
    return promise;
  }

  async #expire(flowId: string): Promise<void> {
    const flow = this.#flowsById.get(flowId);
    if (flow === undefined) return;
    if (flow.state !== "pending" && flow.state !== "submitting") return;
    this.#finishFlow(flow, "expired", "inactive", {
      flowId: flow.flowId,
      agent: flow.agent,
      ok: false,
      reason: "expired",
    });
    this.#log.info("agent_auth_expired", { agent: flow.agent, flowId });
    await Promise.resolve(flow.handle.cancel()).catch(() => {});
  }

  #onFlowSettled(
    flow: ActiveFlow,
    outcome: { ok: true } | { ok: false; reason: AgentAuthFailureReason },
  ): void {
    if (flow.state !== "pending" && flow.state !== "submitting") return;
    const finishedOutcome = flow.state === "submitting" || outcome.ok ? "consumed" : "inactive";
    flow.invalidateCache?.();
    if (outcome.ok) this.#signedIn(flow.agent);
    this.#finishFlow(flow, "completed", finishedOutcome, {
      flowId: flow.flowId,
      agent: flow.agent,
      ok: outcome.ok,
      ...(outcome.ok ? {} : { reason: outcome.reason }),
    });
    this.#log.info("agent_auth_completed", {
      agent: flow.agent,
      flowId: flow.flowId,
      ok: outcome.ok,
      ...(outcome.ok ? {} : { reason: outcome.reason }),
    });
  }

  #finishFlow(
    flow: ActiveFlow,
    nextState: "cancelled" | "expired" | "completed",
    finishedOutcome: "consumed" | "inactive",
    payload: AgentAuthCompleted,
  ): void {
    this.#detachFlow(flow, nextState, finishedOutcome);
    this.#onCompleted(flow.connectionId, payload);
    this.#onChanged(flow.agent);
  }

  #detachFlow(
    flow: ActiveFlow,
    nextState: "cancelled" | "expired" | "completed",
    finishedOutcome: "consumed" | "inactive",
  ): void {
    clearTimeout(flow.timer);
    flow.state = nextState;
    this.#flowsById.delete(flow.flowId);
    if (this.#activeByAgent.get(flow.agent) === flow) {
      this.#activeByAgent.delete(flow.agent);
    }
    this.#recordFinished(flow.flowId, flow.connectionId, finishedOutcome);
  }

  #recordFinished(flowId: string, connectionId: string, outcome: "consumed" | "inactive"): void {
    this.#finishedFlows.set(flowId, { connectionId, outcome });
    if (this.#finishedFlows.size > FINISHED_FLOW_CAP) {
      const oldest = this.#finishedFlows.keys().next().value;
      if (oldest !== undefined) this.#finishedFlows.delete(oldest);
    }
  }
}
