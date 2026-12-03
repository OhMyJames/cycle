import { randomUUID } from "node:crypto";
import * as H from "@cycle/harness";
import type * as P from "@cycle/protocol";
import { CycleErrorCode } from "@cycle/protocol";
import { INVALID_PARAMS, RpcError } from "./errors.ts";
import { type Logger, silentLogger } from "./logger.ts";

export const AUTH_FLOW_TTL_MS = 10 * 60_000;
const FINISHED_CAP = 200;
const CLOSE_WAIT_MS = 5_000;

type FlowState = "pending" | "submitting" | "cancelled" | "expired" | "completed";
type FinKind = "consumed" | "inactive";
type ActiveFlow = {
  kind: "flow";
  flowId: string;
  agent: string;
  connectionId: string;
  mode: P.AgentAuthMode;
  state: FlowState;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  handle: H.AgentAuthFlowHandle;
  invalidateCache?: (() => void) | undefined;
};
type StartingEntry = {
  kind: "starting";
  connectionId: string;
  aborted: boolean;
  abort: AbortController;
};
type ActiveEntry = StartingEntry | { kind: "logout" } | ActiveFlow;

export type AgentAuthManagerOptions = {
  ttlMs?: number | undefined;
  now?: (() => number) | undefined;
  log?: Logger | undefined;
  onCompleted: (cid: string, payload: P.AgentAuthCompleted) => void;
  onChanged: (agent: string) => void;
  onSignedIn?: ((agent: string) => void) | undefined;
};

const authErr = (reason: P.AgentAuthFailureReason, msg: string) =>
  new RpcError(CycleErrorCode.AgentAuthFailed, msg, { reason });
const paramErr = (reason: string, msg: string) => new RpcError(INVALID_PARAMS, msg, { reason });
const failReason = (e: unknown): P.AgentAuthFailureReason =>
  e instanceof H.AgentAuthDriverError ? e.reason : "process_failed";

export class AgentAuthManager {
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #log: Logger;
  readonly #onCompleted: (cid: string, payload: P.AgentAuthCompleted) => void;
  readonly #onChanged: (agent: string) => void;
  readonly #onSignedIn: (agent: string) => void;
  readonly #active = new Map<string, ActiveEntry>();
  readonly #flows = new Map<string, ActiveFlow>();
  readonly #finished = new Map<string, { connectionId: string; outcome: FinKind }>();
  readonly #inFlight = new Set<Promise<unknown>>();
  #closed = false;

  constructor(opts: AgentAuthManagerOptions) {
    this.#ttlMs = opts.ttlMs ?? AUTH_FLOW_TTL_MS;
    this.#now = opts.now ?? Date.now;
    this.#log = opts.log ?? silentLogger;
    this.#onCompleted = opts.onCompleted;
    this.#onChanged = opts.onChanged;
    this.#onSignedIn = opts.onSignedIn ?? (() => {});
  }

  stateFor = (agent: string): "signing_in" | "signing_out" | undefined => {
    const e = this.#active.get(agent);
    return e === undefined ? undefined : e.kind === "logout" ? "signing_out" : "signing_in";
  };

  async start(
    cid: string,
    agent: string,
    reqMode: P.AgentAuthMode | undefined,
    provider: H.AgentSetupProvider,
  ): Promise<P.AgentAuthStartResult> {
    if (this.#closed) throw authErr("cancelled", "Daemon is shutting down");
    const bin = await provider.probeBinary();
    if (this.#closed) throw authErr("cancelled", "Daemon is shutting down");
    if (bin.problem !== undefined)
      throw authErr("binary_unavailable", "Agent binary is unavailable");
    const allowed = provider.signInModes();
    const mode = reqMode ?? allowed[0]?.mode;
    if (mode === undefined || !allowed.some((m) => m.mode === mode))
      throw paramErr("unsupported_mode", "Requested sign-in mode is not supported");
    const driver = provider.authDriver;
    if (!driver) throw paramErr("unsupported_mode", "In-app sign-in is not enabled for this agent");
    if (this.#active.has(agent))
      throw authErr("auth_in_progress", "An authentication operation is already in progress");

    const ph: StartingEntry = {
      kind: "starting",
      connectionId: cid,
      aborted: false,
      abort: new AbortController(),
    };
    this.#active.set(agent, ph);
    let handle: H.AgentAuthFlowHandle | undefined;
    try {
      handle = await this.#track(
        (async () => {
          let h: H.AgentAuthFlowHandle;
          try {
            h = await driver.start(mode, ph.abort.signal);
          } catch (e) {
            if (this.#active.get(agent) === ph) this.#active.delete(agent);
            throw e;
          }
          if (this.#closed || ph.aborted || this.#active.get(agent) !== ph) {
            try {
              await Promise.resolve(h.cancel()).catch(() => {});
            } finally {
              if (this.#active.get(agent) === ph) this.#active.delete(agent);
            }
            return undefined;
          }
          return h;
        })(),
      );
    } catch (e) {
      const reason = failReason(e);
      this.#log.warn("agent_auth_start_failed", { agent, mode, reason });
      throw authErr(reason, "Failed to start agent sign-in");
    }
    if (!handle) {
      this.#log.info("agent_auth_aborted_starting", { agent, mode });
      throw authErr("cancelled", "Sign-in was cancelled before it started");
    }
    const [flowId, expiresAt] = [randomUUID(), this.#now() + this.#ttlMs];
    const timer = setTimeout(() => void this.#expire(flowId), this.#ttlMs);
    const flow: ActiveFlow = {
      kind: "flow",
      flowId,
      agent,
      connectionId: cid,
      mode,
      state: "pending",
      expiresAt,
      timer,
      handle,
      invalidateCache: driver.invalidateCache,
    };
    this.#active.set(agent, flow);
    this.#flows.set(flowId, flow);
    this.#log.info("agent_auth_started", { agent, mode, flowId });
    this.#onChanged(agent);
    void handle.completed.then(
      (o) => this.#onFlowSettled(flow, o),
      (e) => this.#onFlowSettled(flow, { ok: false, reason: failReason(e) }),
    );
    const authUrl =
      handle.authorizationUrl !== undefined ? { authorizationUrl: handle.authorizationUrl } : {};
    const verUrl =
      handle.verificationUrl !== undefined ? { verificationUrl: handle.verificationUrl } : {};
    const codePart = handle.userCode !== undefined ? { userCode: handle.userCode } : {};
    return { flowId, mode, expiresAt, ...authUrl, ...verUrl, ...codePart };
  }

  #requireFlow(cid: string, flowId: string, forSubmit: boolean): ActiveFlow {
    const flow = this.#flows.get(flowId);
    if (!flow) {
      const fin = this.#finished.get(flowId);
      if (!fin) throw paramErr("flow_not_found", "Unknown auth flow");
      if (fin.connectionId !== cid)
        throw paramErr("flow_forbidden", "Auth flow belongs to another connection");
      throw paramErr(
        forSubmit && fin.outcome === "consumed" ? "flow_consumed" : "flow_not_active",
        "Auth flow is no longer active",
      );
    }
    if (flow.connectionId !== cid)
      throw paramErr("flow_forbidden", "Auth flow belongs to another connection");
    return flow;
  }

  async submit(cid: string, flowId: string, code: string): Promise<{ ok: true }> {
    const flow = this.#requireFlow(cid, flowId, true);
    if (flow.mode !== "code" || !flow.handle.submit)
      throw paramErr("flow_not_active", "Auth flow does not accept code submission");
    if (flow.state === "submitting" || flow.state === "completed")
      throw paramErr("flow_consumed", "Authorization code was already submitted");
    if (flow.state !== "pending")
      throw paramErr("flow_not_active", "Auth flow is no longer active");
    flow.state = "submitting";
    this.#log.info("agent_auth_submitting", { agent: flow.agent, flowId });
    const out = await flow.handle
      .submit(code)
      .catch((e) => ({ ok: false as const, reason: failReason(e) }));
    const ended = flow.state as FlowState;
    if (out.ok && (ended === "cancelled" || ended === "expired")) {
      this.#signedIn(flow.agent);
      this.#onChanged(flow.agent);
      throw authErr(ended, "Auth flow ended before the code was accepted");
    }
    if (!out.ok) {
      if (flow.state === "submitting" && this.#flows.get(flow.flowId) === flow)
        this.#finishFlow(flow, "completed", "consumed", {
          flowId: flow.flowId,
          agent: flow.agent,
          ok: false,
          reason: out.reason,
        });
      await Promise.resolve(flow.handle.cancel()).catch(() => {});
      throw authErr(out.reason, "Authorization code submission failed");
    }
    return { ok: true };
  }

  async cancel(cid: string, flowId: string): Promise<void> {
    const flow = this.#requireFlow(cid, flowId, false);
    if (flow.state !== "pending")
      throw paramErr("flow_not_active", "Auth flow can no longer be cancelled");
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
    provider: H.AgentSetupProvider,
    onSignedOut: () => Promise<void> | void,
  ): Promise<void> {
    if (this.#closed) throw authErr("cancelled", "Daemon is shutting down");
    const driver = provider.authDriver;
    if (!provider.canSignOut() || !driver?.logout)
      throw paramErr("unsupported_mode", "Sign-out is not supported for this agent");
    if (this.#active.has(agent))
      throw authErr("auth_in_progress", "An authentication operation is already in progress");
    const entry: ActiveEntry = { kind: "logout" };
    this.#active.set(agent, entry);
    this.#onChanged(agent);
    try {
      await this.#track(driver.logout.call(driver));
      driver.invalidateCache?.();
      await onSignedOut();
      this.#log.info("agent_signed_out", { agent });
    } catch (e) {
      const reason = failReason(e);
      this.#log.warn("agent_sign_out_failed", { agent, reason });
      throw authErr(reason, "Failed to sign out");
    } finally {
      if (this.#active.get(agent) === entry) this.#active.delete(agent);
      this.#onChanged(agent);
    }
  }

  onConnectionClosed(cid: string): void {
    for (const e of this.#active.values())
      if (e.kind === "starting" && e.connectionId === cid) {
        e.aborted = true;
        e.abort.abort();
      }
    for (const f of [...this.#flows.values()]) {
      if (f.connectionId !== cid) continue;
      this.#detachFlow(f, "cancelled", "inactive");
      this.#log.info("agent_auth_aborted_disconnect", { agent: f.agent, flowId: f.flowId });
      void Promise.resolve(f.handle.cancel()).catch(() => {});
      this.#onChanged(f.agent);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const e of this.#active.values())
      if (e.kind === "starting") {
        e.aborted = true;
        e.abort.abort();
      }
    const flows = [...this.#flows.values()];
    this.#flows.clear();
    for (const f of flows) if (this.#active.get(f.agent) === f) this.#active.delete(f.agent);
    const cancelled = Promise.all(
      flows.map(async (f) => {
        clearTimeout(f.timer);
        if (f.state === "pending" || f.state === "submitting") {
          f.state = "cancelled";
          this.#recordFin(f.flowId, f.connectionId, "inactive");
        }
        await Promise.resolve(f.handle.cancel()).catch(() => {});
      }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((r) => {
      timer = setTimeout(() => r("timeout"), CLOSE_WAIT_MS);
    });
    const res = await Promise.race([
      Promise.all([cancelled, Promise.allSettled([...this.#inFlight])]),
      timeout,
    ]);
    clearTimeout(timer);
    if (res === "timeout")
      this.#log.warn("agent_auth_close_timeout", { pending: this.#inFlight.size });
  }

  #signedIn(agent: string): void {
    try {
      this.#onSignedIn(agent);
    } catch (e) {
      this.#log.warn("agent_auth_signed_in_hook_failed", {
        agent,
        error: e instanceof Error ? e.name : "unknown",
      });
    }
  }

  #track<T>(p: Promise<T>): Promise<T> {
    this.#inFlight.add(p);
    const rm = () => this.#inFlight.delete(p);
    p.then(rm, rm);
    return p;
  }

  async #expire(flowId: string): Promise<void> {
    const f = this.#flows.get(flowId);
    if (!f || (f.state !== "pending" && f.state !== "submitting")) return;
    this.#finishFlow(f, "expired", "inactive", {
      flowId: f.flowId,
      agent: f.agent,
      ok: false,
      reason: "expired",
    });
    this.#log.info("agent_auth_expired", { agent: f.agent, flowId });
    await Promise.resolve(f.handle.cancel()).catch(() => {});
  }

  #onFlowSettled(
    f: ActiveFlow,
    out: { ok: true } | { ok: false; reason: P.AgentAuthFailureReason },
  ): void {
    if (f.state !== "pending" && f.state !== "submitting") return;
    const fin: FinKind = f.state === "submitting" || out.ok ? "consumed" : "inactive";
    f.invalidateCache?.();
    if (out.ok) this.#signedIn(f.agent);
    const reasonPart = out.ok ? {} : { reason: out.reason };
    this.#finishFlow(f, "completed", fin, {
      flowId: f.flowId,
      agent: f.agent,
      ok: out.ok,
      ...reasonPart,
    });
    this.#log.info("agent_auth_completed", {
      agent: f.agent,
      flowId: f.flowId,
      ok: out.ok,
      ...reasonPart,
    });
  }

  #finishFlow(
    f: ActiveFlow,
    next: "cancelled" | "expired" | "completed",
    fin: FinKind,
    payload: P.AgentAuthCompleted,
  ): void {
    this.#detachFlow(f, next, fin);
    this.#onCompleted(f.connectionId, payload);
    this.#onChanged(f.agent);
  }

  #detachFlow(f: ActiveFlow, next: "cancelled" | "expired" | "completed", fin: FinKind): void {
    clearTimeout(f.timer);
    f.state = next;
    this.#flows.delete(f.flowId);
    if (this.#active.get(f.agent) === f) this.#active.delete(f.agent);
    this.#recordFin(f.flowId, f.connectionId, fin);
  }

  #recordFin(flowId: string, connectionId: string, outcome: FinKind): void {
    this.#finished.set(flowId, { connectionId, outcome });
    if (this.#finished.size > FINISHED_CAP) {
      const oldest = this.#finished.keys().next().value;
      if (oldest !== undefined) this.#finished.delete(oldest);
    }
  }
}
