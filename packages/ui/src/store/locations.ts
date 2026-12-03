import type {
  AgentAuthLogoutAnswer,
  AgentAuthStartAnswer,
  AgentAuthSubmitAnswer,
  AgentInfo,
  AgentRuntimePatchValue,
  AppEvent,
  LocationConfig,
  LocationStatus,
  PlanUsage,
} from "../api.ts";
import { messageOf, omitKey, RequestGate, type StoreKit } from "./core.ts";

const newerPlanUsage = (
  known: Record<string, PlanUsage> | undefined,
  told: Record<string, PlanUsage>,
): Record<string, PlanUsage> => {
  const next = { ...known };
  for (const [agent, usage] of Object.entries(told))
    if ((next[agent]?.at ?? -Infinity) <= usage.at) next[agent] = usage;
  return next;
};

const hasNewModelCatalog = (
  agents: readonly AgentInfo[] | undefined,
  agentId: string | undefined,
  update: unknown,
): boolean => {
  const u = update as {
    sessionUpdate?: string;
    configOptions?: {
      configId?: string;
      options?: { value?: unknown; _meta?: Record<string, unknown> }[];
    }[];
  };
  if (u.sessionUpdate !== "config_option_update" || !Array.isArray(u.configOptions)) return false;
  const opts = u.configOptions.find((o) => o.configId === "model")?.options;
  if (!Array.isArray(opts)) return false;
  const incoming = opts
    .filter(
      (c): c is { value: string } =>
        typeof c?.value === "string" && c.value !== "" && c._meta?.["cycle/custom"] !== true,
    )
    .map((c) => c.value);
  if (incoming.length === 0) return false;
  const schema = (agentId ? agents?.find((a) => a.id === agentId) : undefined)?.configSchema as
    | { properties?: Record<string, { oneOf?: { const?: unknown }[] }> }
    | undefined;
  const existing = (schema?.properties?.model?.oneOf ?? [])
    .map((c) => c.const)
    .filter((v): v is string => typeof v === "string");
  return existing.length !== incoming.length || incoming.some((v, i) => existing[i] !== v);
};

const toStatus = (e: AppEvent & { type: "location-status" }): LocationStatus => ({
  locationId: e.locationId,
  state: e.state,
  ...(e.error !== undefined ? { error: e.error } : {}),
  ...(e.daemon !== undefined ? { daemon: e.daemon } : {}),
  ...(e.incompatible !== undefined ? { incompatible: e.incompatible } : {}),
  ...(e.capabilities !== undefined ? { capabilities: e.capabilities } : {}),
});

export class LocationsSlice {
  readonly #kit: StoreKit;
  readonly #agentsRead: (locationId: string) => void;
  readonly #gate = new RequestGate();

  constructor(kit: StoreKit, agentsRead: (locationId: string) => void) {
    this.#kit = kit;
    this.#agentsRead = agentsRead;
  }

  async load(): Promise<void> {
    const { bridge, set, attempt, state } = this.#kit;
    await attempt(async () => {
      const { locations, status, sessions } = await bridge.locations();
      set({
        locations,
        status: Object.fromEntries(status.map((s) => [s.locationId, s])),
        sessions,
        selectedLocation: state().selectedLocation ?? locations[0]?.id,
      });
      await Promise.all(
        status.filter((s) => s.state === "connected").map((s) => this.loadAgents(s.locationId)),
      );
    });
  }

  statusTold(event: AppEvent & { type: "location-status" }): boolean {
    const was = this.#kit.state().status[event.locationId]?.state;
    this.#kit.set((s) => ({ status: { ...s.status, [event.locationId]: toStatus(event) } }));
    const connected = event.state === "connected" && was !== "connected";
    if (connected) void this.loadAgents(event.locationId);
    return connected;
  }

  defaultsChanged(loc: string): void {
    this.#kit.set((s) => ({
      defaultsRevision: { ...s.defaultsRevision, [loc]: (s.defaultsRevision[loc] ?? 0) + 1 },
    }));
  }

  setupChanged(loc: string, agent: string): void {
    const key = `${loc}:${agent}`;
    this.#kit.set((s) => ({
      agentSetupRevision: { ...s.agentSetupRevision, [key]: (s.agentSetupRevision[key] ?? 0) + 1 },
    }));
  }

  authCompleted(e: AppEvent & { type: "agent-auth-completed" }): void {
    this.#kit.set((s) => {
      const flowKey = `${e.locationId}:${e.flowId}`;
      const setupKey = `${e.locationId}:${e.agent}`;
      const completions = {
        ...s.agentAuthCompletions,
        [flowKey]: { ok: e.ok, ...(e.reason !== undefined ? { reason: e.reason } : {}) },
      };
      for (const old of Object.keys(completions).slice(
        0,
        Math.max(0, Object.keys(completions).length - 50),
      ))
        delete completions[old];
      return {
        agentAuthCompletions: completions,
        agentSetupRevision: {
          ...s.agentSetupRevision,
          [setupKey]: (s.agentSetupRevision[setupKey] ?? 0) + 1,
        },
      };
    });
  }

  planUsageTold(e: AppEvent & { type: "plan-usage" }): void {
    this.#gate.bump(e.locationId);
    this.#kit.set((s) => ({
      planUsage: {
        ...s.planUsage,
        [e.locationId]: newerPlanUsage(s.planUsage[e.locationId], { [e.agent]: e.usage }),
      },
    }));
  }

  sessionUpdated(e: AppEvent & { type: "update" }): void {
    if ((e.update as { sessionUpdate?: string }).sessionUpdate !== "config_option_update") return;
    const s = this.#kit.state();
    if (s.status[e.locationId]?.state !== "connected") return;
    const agent = s.sessions[e.locationId]?.find((x) => x.sessionId === e.sessionId)?.agent;
    if (hasNewModelCatalog(s.agents[e.locationId], agent, e.update))
      void this.loadAgents(e.locationId);
  }

  connect = async (loc: string): Promise<void> => {
    try {
      await this.#kit.bridge.connect(loc);
    } catch {}
  };

  loadAgents = (loc: string): Promise<void> =>
    this.#gate.once(loc, async () => {
      const { bridge, set, attempt } = this.#kit;
      await attempt(async () => {
        const agents = await bridge.agents(loc);
        set((s) => ({ agents: { ...s.agents, [loc]: agents } }));
      });
      const before = this.#gate.seq(loc);
      void bridge
        .planUsage(loc)
        .then((told) =>
          set((s) => ({
            planUsage: {
              ...s.planUsage,
              [loc]: newerPlanUsage(
                this.#gate.current(loc, before) ? undefined : s.planUsage[loc],
                told,
              ),
            },
          })),
        )
        .catch(() => undefined);
      this.#agentsRead(loc);
    });

  save = async (location: LocationConfig): Promise<string | undefined> => {
    try {
      await this.#kit.bridge.saveLocation(location);
    } catch (error) {
      return messageOf(error);
    }
    await this.connect(location.id);
    return undefined;
  };

  remove = async (loc: string): Promise<string | undefined> => {
    const { bridge, set, drafts, sidePanels } = this.#kit;
    try {
      await bridge.removeLocation(loc);
    } catch (error) {
      return messageOf(error);
    }
    drafts.forgetLocation(loc);
    sidePanels.forgetLocation(loc);
    set((s) => ({
      terminals: Object.fromEntries(
        Object.entries(s.terminals).filter(([k]) => !k.startsWith(`${loc}:`)),
      ),
      ...(s.blank?.locationId === loc ? { blank: undefined } : {}),
      sessions: omitKey(s.sessions, loc),
      agents: omitKey(s.agents, loc),
      status: omitKey(s.status, loc),
      planUsage: omitKey(s.planUsage, loc),
      views: Object.fromEntries(Object.entries(s.views).filter(([, v]) => v.locationId !== loc)),
      ...(s.selectedLocation === loc
        ? {
            selectedLocation: s.locations.find((h) => h.id !== loc)?.id,
            selectedSession: undefined,
          }
        : {}),
    }));
    return undefined;
  };

  readAgentDefaults = (loc: string, agent: string): Promise<Record<string, string> | undefined> =>
    this.#kit.bridge.agentDefaults(loc, agent).catch((error: unknown) => {
      this.#kit.set({ error: messageOf(error) });
      throw error;
    });

  setAgentDefaults = async (
    loc: string,
    agent: string,
    config: Record<string, string>,
  ): Promise<boolean> =>
    (await this.#kit.attempt(async () => {
      await this.#kit.bridge.setAgentDefaults(loc, agent, config);
      return true;
    })) === true;

  readAgentSetup = (
    loc: string,
    agent: string,
    opts?: { refreshUsage?: boolean; forceRefresh?: boolean },
  ) => this.#kit.bridge.readAgentSetup(loc, agent, opts);
  readStorage = (loc: string) => this.#kit.bridge.readStorage(loc);
  cleanStorage = (loc: string, agent: string) => this.#kit.bridge.cleanStorage(loc, agent);
  setAgentRuntimeSettings = (
    loc: string,
    agent: string,
    patch: Record<string, AgentRuntimePatchValue>,
    expectedRevision: number,
  ) => this.#kit.bridge.setAgentRuntimeSettings(loc, agent, patch, expectedRevision);
  revealDaemonConfig = (loc: string): Promise<boolean> =>
    this.#kit.bridge.revealDaemonConfig(loc).catch(() => false);
  startAgentAuth = (loc: string, agent: string): Promise<AgentAuthStartAnswer> =>
    this.#kit.bridge
      .startAgentAuth(loc, agent)
      .catch((): AgentAuthStartAnswer => ({ started: false, reason: "failed" }));
  openAgentAuthUrl = (loc: string, flowId: string): Promise<boolean> =>
    this.#kit.bridge.openAgentAuthUrl(loc, flowId).catch(() => false);
  submitAgentAuth = (loc: string, flowId: string, code: string): Promise<AgentAuthSubmitAnswer> =>
    this.#kit.bridge
      .submitAgentAuth(loc, flowId, code)
      .catch((): AgentAuthSubmitAnswer => ({ ok: false, reason: "failed" }));
  cancelAgentAuth = (loc: string, flowId: string): Promise<void> =>
    this.#kit.bridge.cancelAgentAuth(loc, flowId).catch(() => undefined);
  logoutAgent = (loc: string, agent: string): Promise<AgentAuthLogoutAnswer> =>
    this.#kit.bridge
      .logoutAgent(loc, agent)
      .catch((): AgentAuthLogoutAnswer => ({ ok: false, reason: "failed" }));
}
