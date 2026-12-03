import { agentOf } from "@cycle/analytics/events";
import type { ClientEvents, CycleClient } from "@cycle/client";
import { AgentAuthFailureReasonSchema, CycleErrorCode } from "@cycle/protocol";
import type {
  AgentAuthLogoutAnswer,
  AgentAuthProblemReason,
  AgentAuthStartAnswer,
  AgentAuthSubmitAnswer,
  AgentRuntimePatchValue,
  AgentRuntimeSaveAnswer,
  AgentSetupSnapshot,
  AgentSignInMode,
} from "@cycle/ui";
import { selectAgentSignInMode, validateAgentAuthUrl } from "./agent-auth-guard.ts";
import type { Runtime } from "./runtime.ts";

type AgentAuthCompleted = Parameters<NonNullable<ClientEvents["agentAuthCompleted"]>>[0];

const AUTH_PROBLEMS = new Set<string>([
  ...Object.values(AgentAuthFailureReasonSchema.enum),
  "unsupported_mode",
  "untrusted_url",
  "flow_not_found",
  "flow_forbidden",
  "flow_consumed",
  "flow_not_active",
  "disconnected",
  "failed",
]);

export const authProblemReasonOf = (error: unknown): AgentAuthProblemReason => {
  const reason = (error as { data?: { reason?: unknown } } | null)?.data?.reason;
  return typeof reason === "string" && AUTH_PROBLEMS.has(reason)
    ? (reason as AgentAuthProblemReason)
    : "failed";
};

const clearPrefix = (collection: Map<string, unknown> | Set<string>, prefix: string) => {
  for (const key of [...collection.keys()]) if (key.startsWith(prefix)) collection.delete(key);
};

export class AgentAuthFlows {
  readonly #runtime: Runtime;
  readonly #localConfigPath = new Map<string, string>();
  readonly #signInModes = new Map<string, AgentSignInMode[]>();
  readonly #activeAuthFlows = new Map<
    string,
    { locationId: string; agent: string; flowId: string; url?: string; host?: string }
  >();
  readonly #rejectedAuthFlows = new Set<string>();
  readonly #startingAuthCount = new Map<string, number>();
  readonly #earlyAuthCompleted = new Map<
    string,
    { agent: string; ok: boolean; reason?: AgentAuthProblemReason | undefined }
  >();

  constructor(runtime: Runtime) {
    this.#runtime = runtime;
  }

  completed(locationId: string, completed: AgentAuthCompleted): void {
    const flowKey = `${locationId}:${completed.flowId}`;
    if (this.#rejectedAuthFlows.delete(flowKey)) return;
    if (!this.#activeAuthFlows.delete(flowKey)) {
      if ((this.#startingAuthCount.get(locationId) ?? 0) > 0) {
        this.#earlyAuthCompleted.set(flowKey, {
          agent: completed.agent,
          ok: completed.ok,
          ...(completed.reason !== undefined ? { reason: completed.reason } : {}),
        });
      }
      return;
    }
    this.#emitAuthCompleted(
      locationId,
      completed.flowId,
      completed.agent,
      completed.ok,
      completed.reason,
    );
  }

  async readAgentSetup(
    locationId: string,
    agent: string,
    options?: { refreshUsage?: boolean; forceRefresh?: boolean },
  ): Promise<AgentSetupSnapshot> {
    const snapshot = await this.#runtime
      .connection(locationId)
      .client.readAgentSetup(agent, options);
    this.#signInModes.set(`${locationId}:${agent}`, snapshot.auth.signInModes);
    if (this.#runtime.kindOf(locationId) === "local")
      this.#localConfigPath.set(locationId, snapshot.environment.configFile.path);
    return snapshot;
  }

  async prewarmAgent(locationId: string, agent: string): Promise<void> {
    try {
      const { client } = this.#runtime.connection(locationId);
      if (client.capabilities.agentPrewarm === true) await client.prewarmAgent(agent);
    } catch {}
  }

  async setAgentRuntimeSettings(
    locationId: string,
    agent: string,
    patch: Record<string, AgentRuntimePatchValue>,
    expectedRevision: number,
  ): Promise<AgentRuntimeSaveAnswer> {
    try {
      const result = await this.#runtime
        .connection(locationId)
        .client.setAgentRuntimeSettings(agent, patch, expectedRevision);
      this.#runtime.track("agent_runtime_settings_saved", {
        agent: agentOf(agent),
        location: this.#runtime.kindOf(locationId),
        skip_permissions: result.values.skipPermissions === true,
      });
      return { saved: true, ...result };
    } catch (error) {
      const rpc = error as {
        code?: number;
        message?: string;
        data?: { reason?: string; currentRevision?: number; field?: string };
      };
      const msg = typeof rpc.message === "string" ? { message: rpc.message } : {};
      if (rpc.code === -32602 && rpc.data?.reason === "revision_conflict") {
        return {
          saved: false,
          problem: "revision_conflict",
          ...(typeof rpc.data.currentRevision === "number"
            ? { currentRevision: rpc.data.currentRevision }
            : {}),
        };
      }
      if (rpc.code === CycleErrorCode.InvalidConfig) {
        return rpc.data?.reason === "file_corrupt"
          ? { saved: false, problem: "file_corrupt", ...msg }
          : {
              saved: false,
              problem: "invalid_config",
              ...(typeof rpc.data?.field === "string" ? { field: rpc.data.field } : {}),
              ...msg,
            };
      }
      return { saved: false, problem: "failed", ...msg };
    }
  }

  async revealDaemonConfig(locationId: string): Promise<boolean> {
    const path = this.#localConfigPath.get(locationId);
    if (
      this.#runtime.kindOf(locationId) !== "local" ||
      this.#runtime.options.revealPath === undefined ||
      path === undefined
    )
      return false;
    this.#runtime.options.revealPath(path);
    return true;
  }

  async startAgentAuth(locationId: string, agent: string): Promise<AgentAuthStartAnswer> {
    const envKind = this.#runtime.kindOf(locationId);
    let signInModes = this.#signInModes.get(`${locationId}:${agent}`);
    if (signInModes === undefined) {
      try {
        signInModes = (await this.readAgentSetup(locationId, agent)).auth.signInModes;
      } catch (error) {
        return { started: false, reason: authProblemReasonOf(error) };
      }
    }
    const mode = selectAgentSignInMode(envKind, signInModes);
    if (mode === undefined) return { started: false, reason: "unsupported_mode" };
    let client: CycleClient;
    try {
      client = this.#runtime.connection(locationId).client;
    } catch {
      return { started: false, reason: "disconnected" };
    }
    this.#startingAuthCount.set(locationId, (this.#startingAuthCount.get(locationId) ?? 0) + 1);
    let started: Awaited<ReturnType<typeof client.startAgentAuth>> | undefined;
    try {
      started = await client.startAgentAuth(agent, mode);
    } catch (error) {
      return { started: false, reason: authProblemReasonOf(error) };
    } finally {
      const rem = (this.#startingAuthCount.get(locationId) ?? 1) - 1;
      if (rem <= 0) this.#startingAuthCount.delete(locationId);
      else this.#startingAuthCount.set(locationId, rem);
      if (started === undefined) this.#forgetUnclaimed(locationId);
    }
    this.#runtime.track("agent_auth_started", {
      agent: agentOf(agent),
      location: envKind,
      mode: started.mode,
    });
    const flowKey = `${locationId}:${started.flowId}`;
    const checkUrl = (raw: string | undefined) => {
      if (raw === undefined) return { ok: true as const, val: undefined };
      const res = validateAgentAuthUrl(agent, raw);
      return res.ok
        ? { ok: true as const, val: { url: res.url, host: res.host } }
        : { ok: false as const };
    };
    const authUrl = checkUrl(started.authorizationUrl);
    const verifyUrl = authUrl.ok ? checkUrl(started.verificationUrl) : { ok: false as const };
    if (!authUrl.ok || !verifyUrl.ok) {
      this.#earlyAuthCompleted.delete(flowKey);
      this.#rejectedAuthFlows.add(flowKey);
      if (this.#rejectedAuthFlows.size > 100) {
        const oldest = this.#rejectedAuthFlows.values().next().value;
        if (oldest !== undefined) this.#rejectedAuthFlows.delete(oldest);
      }
      void client.cancelAgentAuth(started.flowId).catch(() => undefined);
      this.#forgetUnclaimed(locationId);
      this.#runtime.track("agent_auth_completed", {
        agent: agentOf(agent),
        location: envKind,
        result: "failed",
      });
      return { started: false, reason: "untrusted_url" };
    }
    const primary = authUrl.val ?? verifyUrl.val;
    const early = this.#earlyAuthCompleted.get(flowKey);
    if (early !== undefined) {
      this.#earlyAuthCompleted.delete(flowKey);
      this.#emitAuthCompleted(locationId, started.flowId, early.agent, early.ok, early.reason);
    } else {
      this.#activeAuthFlows.set(flowKey, {
        locationId,
        agent,
        flowId: started.flowId,
        ...(primary ?? {}),
      });
    }
    this.#forgetUnclaimed(locationId);
    return {
      started: true,
      flowId: started.flowId,
      mode: started.mode,
      expiresAt: started.expiresAt,
      ...(primary !== undefined ? { host: primary.host } : {}),
      hasUrl: primary !== undefined,
      ...(started.userCode !== undefined ? { userCode: started.userCode } : {}),
    };
  }

  async openAgentAuthUrl(locationId: string, flowId: string): Promise<boolean> {
    const entry = this.#activeAuthFlows.get(`${locationId}:${flowId}`);
    if (entry?.url === undefined || this.#runtime.options.openBrowser === undefined) return false;
    const check = validateAgentAuthUrl(entry.agent, entry.url);
    if (!check.ok) return false;
    await this.#runtime.options.openBrowser(check.url);
    return true;
  }

  async submitAgentAuth(
    locationId: string,
    flowId: string,
    code: string,
  ): Promise<AgentAuthSubmitAnswer> {
    try {
      await this.#runtime.connection(locationId).client.submitAgentAuth(flowId, code);
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: authProblemReasonOf(error) };
    }
  }

  async cancelAgentAuth(locationId: string, flowId: string): Promise<void> {
    try {
      await this.#runtime.connection(locationId).client.cancelAgentAuth(flowId);
    } catch {
      this.#activeAuthFlows.delete(`${locationId}:${flowId}`);
    }
  }

  async logoutAgent(locationId: string, agent: string): Promise<AgentAuthLogoutAnswer> {
    const location = this.#runtime.kindOf(locationId);
    try {
      await this.#runtime.connection(locationId).client.logoutAgent(agent);
      this.#runtime.track("agent_signed_out", { agent: agentOf(agent), location, ok: true });
      return { ok: true };
    } catch (error) {
      this.#runtime.track("agent_signed_out", { agent: agentOf(agent), location, ok: false });
      return { ok: false, reason: authProblemReasonOf(error) };
    }
  }

  #emitAuthCompleted(
    locationId: string,
    flowId: string,
    agent: string,
    ok: boolean,
    reason?: AgentAuthProblemReason,
  ): void {
    this.#runtime.track("agent_auth_completed", {
      agent: agentOf(agent),
      location: this.#runtime.kindOf(locationId),
      result: ok ? "ok" : reason === "cancelled" || reason === "disconnected" ? reason : "failed",
    });
    this.#runtime.options.emit({
      type: "agent-auth-completed",
      locationId,
      flowId,
      agent,
      ok,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  #forgetUnclaimed(locationId: string): void {
    if ((this.#startingAuthCount.get(locationId) ?? 0) === 0)
      clearPrefix(this.#earlyAuthCompleted, `${locationId}:`);
  }

  lost(locationId: string): void {
    const location = this.#runtime.kindOf(locationId);
    const prefix = `${locationId}:`;
    this.#localConfigPath.delete(locationId);
    clearPrefix(this.#signInModes, prefix);
    clearPrefix(this.#rejectedAuthFlows, prefix);
    clearPrefix(this.#earlyAuthCompleted, prefix);
    for (const [key, entry] of [...this.#activeAuthFlows.entries()]) {
      if (entry.locationId !== locationId) continue;
      this.#activeAuthFlows.delete(key);
      this.#runtime.track("agent_auth_completed", {
        agent: agentOf(entry.agent),
        location,
        result: "disconnected",
      });
      this.#runtime.options.emit({
        type: "agent-auth-completed",
        locationId,
        flowId: entry.flowId,
        agent: entry.agent,
        ok: false,
        reason: "disconnected",
      });
    }
  }
}
