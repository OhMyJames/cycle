import { agentOf } from "@cycle/analytics/events";
import type { ClientEvents, CycleClient } from "@cycle/client";
import { AgentAuthFailureReasonSchema, CycleErrorCode } from "@cycle/protocol";
import type * as UI from "@cycle/ui";
import { selectAgentSignInMode, validateAgentAuthUrl } from "./agent-auth-guard.ts";
import type { Runtime } from "./runtime.ts";

type AgentAuthCompleted = Parameters<NonNullable<ClientEvents["agentAuthCompleted"]>>[0];
const AUTH_PROBLEMS = new Set<string>([
  ...Object.values(AgentAuthFailureReasonSchema.enum),
  ..."unsupported_mode untrusted_url flow_not_found flow_forbidden flow_consumed flow_not_active disconnected failed".split(
    " ",
  ),
]);

export const authProblemReasonOf = (error: unknown): UI.AgentAuthProblemReason => {
  const r = (error as { data?: { reason?: unknown } } | null)?.data?.reason;
  return typeof r === "string" && AUTH_PROBLEMS.has(r)
    ? (r as UI.AgentAuthProblemReason)
    : "failed";
};

const clearPrefix = (col: Map<string, unknown> | Set<string>, prefix: string) => {
  for (const k of [...col.keys()]) if (k.startsWith(prefix)) col.delete(k);
};

export class AgentAuthFlows {
  readonly #rt: Runtime;
  readonly #localCfg = new Map<string, string>();
  readonly #modes = new Map<string, UI.AgentSignInMode[]>();
  readonly #active = new Map<
    string,
    { locationId: string; agent: string; flowId: string; url?: string; host?: string }
  >();
  readonly #rejected = new Set<string>();
  readonly #starting = new Map<string, number>();
  readonly #early = new Map<
    string,
    { agent: string; ok: boolean; reason?: UI.AgentAuthProblemReason | undefined }
  >();

  constructor(runtime: Runtime) {
    this.#rt = runtime;
  }

  completed(locationId: string, c: AgentAuthCompleted): void {
    const key = `${locationId}:${c.flowId}`;
    if (this.#rejected.delete(key)) return;
    if (!this.#active.delete(key)) {
      if ((this.#starting.get(locationId) ?? 0) > 0)
        this.#early.set(key, {
          agent: c.agent,
          ok: c.ok,
          ...(c.reason !== undefined ? { reason: c.reason } : {}),
        });
      return;
    }
    this.#emitDone(locationId, c.flowId, c.agent, c.ok, c.reason);
  }

  async readAgentSetup(
    locationId: string,
    agent: string,
    o?: { refreshUsage?: boolean; forceRefresh?: boolean },
  ): Promise<UI.AgentSetupSnapshot> {
    const snap = await this.#rt.connection(locationId).client.readAgentSetup(agent, o);
    this.#modes.set(`${locationId}:${agent}`, snap.auth.signInModes);
    if (this.#rt.kindOf(locationId) === "local")
      this.#localCfg.set(locationId, snap.environment.configFile.path);
    return snap;
  }

  async prewarmAgent(locationId: string, agent: string): Promise<void> {
    try {
      const { client } = this.#rt.connection(locationId);
      if (client.capabilities.agentPrewarm === true) await client.prewarmAgent(agent);
    } catch {}
  }

  async setAgentRuntimeSettings(
    loc: string,
    agent: string,
    patch: Record<string, UI.AgentRuntimePatchValue>,
    expectedRevision: number,
  ): Promise<UI.AgentRuntimeSaveAnswer> {
    try {
      const res = await this.#rt
        .connection(loc)
        .client.setAgentRuntimeSettings(agent, patch, expectedRevision);
      this.#rt.track("agent_runtime_settings_saved", {
        agent: agentOf(agent),
        location: this.#rt.kindOf(loc),
        skip_permissions: res.values.skipPermissions === true,
      });
      return { saved: true, ...res };
    } catch (e) {
      const rpc = e as {
        code?: number;
        message?: string;
        data?: { reason?: string; currentRevision?: number; field?: string };
      };
      const msg = typeof rpc.message === "string" ? { message: rpc.message } : {};
      if (rpc.code === -32602 && rpc.data?.reason === "revision_conflict") {
        const rev =
          typeof rpc.data.currentRevision === "number"
            ? { currentRevision: rpc.data.currentRevision }
            : {};
        return { saved: false, problem: "revision_conflict", ...rev };
      }
      if (rpc.code === CycleErrorCode.InvalidConfig) {
        if (rpc.data?.reason === "file_corrupt")
          return { saved: false, problem: "file_corrupt", ...msg };
        return {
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
    const p = this.#localCfg.get(locationId);
    if (this.#rt.kindOf(locationId) !== "local" || !this.#rt.options.revealPath || !p) return false;
    this.#rt.options.revealPath(p);
    return true;
  }

  async startAgentAuth(locationId: string, agent: string): Promise<UI.AgentAuthStartAnswer> {
    const envKind = this.#rt.kindOf(locationId);
    let modes = this.#modes.get(`${locationId}:${agent}`);
    if (!modes) {
      try {
        modes = (await this.readAgentSetup(locationId, agent)).auth.signInModes;
      } catch (e) {
        return { started: false, reason: authProblemReasonOf(e) };
      }
    }
    const mode = selectAgentSignInMode(envKind, modes);
    if (!mode) return { started: false, reason: "unsupported_mode" };
    let client: CycleClient;
    try {
      client = this.#rt.connection(locationId).client;
    } catch {
      return { started: false, reason: "disconnected" };
    }
    this.#starting.set(locationId, (this.#starting.get(locationId) ?? 0) + 1);
    let started: Awaited<ReturnType<typeof client.startAgentAuth>> | undefined;
    try {
      started = await client.startAgentAuth(agent, mode);
    } catch (e) {
      return { started: false, reason: authProblemReasonOf(e) };
    } finally {
      const rem = (this.#starting.get(locationId) ?? 1) - 1;
      if (rem <= 0) this.#starting.delete(locationId);
      else this.#starting.set(locationId, rem);
      if (!started) this.#forgetUnclaimed(locationId);
    }
    this.#rt.track("agent_auth_started", {
      agent: agentOf(agent),
      location: envKind,
      mode: started.mode,
    });
    const flowKey = `${locationId}:${started.flowId}`;
    const checkUrl = (raw?: string) => {
      if (raw === undefined) return { ok: true as const, val: undefined };
      const r = validateAgentAuthUrl(agent, raw);
      return r.ok
        ? { ok: true as const, val: { url: r.url, host: r.host } }
        : { ok: false as const };
    };
    const authUrl = checkUrl(started.authorizationUrl);
    const verifyUrl = authUrl.ok ? checkUrl(started.verificationUrl) : { ok: false as const };
    if (!authUrl.ok || !verifyUrl.ok) {
      this.#early.delete(flowKey);
      this.#rejected.add(flowKey);
      if (this.#rejected.size > 100) {
        const oldest = this.#rejected.values().next().value;
        if (oldest !== undefined) this.#rejected.delete(oldest);
      }
      void client.cancelAgentAuth(started.flowId).catch(() => undefined);
      this.#forgetUnclaimed(locationId);
      this.#rt.track("agent_auth_completed", {
        agent: agentOf(agent),
        location: envKind,
        result: "failed",
      });
      return { started: false, reason: "untrusted_url" };
    }
    const [primary, early] = [authUrl.val ?? verifyUrl.val, this.#early.get(flowKey)];
    if (early) {
      this.#early.delete(flowKey);
      this.#emitDone(locationId, started.flowId, early.agent, early.ok, early.reason);
    } else
      this.#active.set(flowKey, { locationId, agent, flowId: started.flowId, ...(primary ?? {}) });
    this.#forgetUnclaimed(locationId);
    return {
      started: true,
      flowId: started.flowId,
      mode: started.mode,
      expiresAt: started.expiresAt,
      ...(primary ? { host: primary.host } : {}),
      hasUrl: primary !== undefined,
      ...(started.userCode !== undefined ? { userCode: started.userCode } : {}),
    };
  }

  async openAgentAuthUrl(locationId: string, flowId: string): Promise<boolean> {
    const e = this.#active.get(`${locationId}:${flowId}`);
    if (!e?.url || !this.#rt.options.openBrowser) return false;
    const check = validateAgentAuthUrl(e.agent, e.url);
    if (!check.ok) return false;
    await this.#rt.options.openBrowser(check.url);
    return true;
  }

  async submitAgentAuth(
    locationId: string,
    flowId: string,
    code: string,
  ): Promise<UI.AgentAuthSubmitAnswer> {
    try {
      await this.#rt.connection(locationId).client.submitAgentAuth(flowId, code);
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: authProblemReasonOf(e) };
    }
  }

  async cancelAgentAuth(locationId: string, flowId: string): Promise<void> {
    try {
      await this.#rt.connection(locationId).client.cancelAgentAuth(flowId);
    } catch {
      this.#active.delete(`${locationId}:${flowId}`);
    }
  }

  async logoutAgent(locationId: string, agent: string): Promise<UI.AgentAuthLogoutAnswer> {
    const location = this.#rt.kindOf(locationId);
    try {
      await this.#rt.connection(locationId).client.logoutAgent(agent);
      this.#rt.track("agent_signed_out", { agent: agentOf(agent), location, ok: true });
      return { ok: true };
    } catch (e) {
      this.#rt.track("agent_signed_out", { agent: agentOf(agent), location, ok: false });
      return { ok: false, reason: authProblemReasonOf(e) };
    }
  }

  #emitDone(
    locationId: string,
    flowId: string,
    agent: string,
    ok: boolean,
    reason?: UI.AgentAuthProblemReason,
  ): void {
    const result = ok
      ? "ok"
      : reason === "cancelled" || reason === "disconnected"
        ? reason
        : "failed";
    this.#rt.track("agent_auth_completed", {
      agent: agentOf(agent),
      location: this.#rt.kindOf(locationId),
      result,
    });
    this.#rt.options.emit({
      type: "agent-auth-completed",
      locationId,
      flowId,
      agent,
      ok,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  #forgetUnclaimed(locationId: string): void {
    if ((this.#starting.get(locationId) ?? 0) === 0) clearPrefix(this.#early, `${locationId}:`);
  }

  lost(locationId: string): void {
    const pfx = `${locationId}:`;
    this.#localCfg.delete(locationId);
    for (const col of [this.#modes, this.#rejected, this.#early]) clearPrefix(col, pfx);
    for (const [k, e] of [...this.#active.entries()]) {
      if (e.locationId !== locationId) continue;
      this.#active.delete(k);
      this.#emitDone(locationId, e.flowId, e.agent, false, "disconnected");
    }
  }
}
