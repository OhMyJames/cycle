import { type AgentWord, agentOf, type EventName, type EventProps } from "@cycle/analytics/events";
import { type Channel, type ClientEvents, CycleClient, ProtocolMismatchError } from "@cycle/client";
import type { DaemonUpdateState, GatewayAuthNeeded, TicketChanged } from "@cycle/protocol";
import type { AppEvent, LocationConfig, LocationStatus, SessionSummary } from "@cycle/ui";
import * as R from "../shared/release.ts";
import type { OpenBrowser } from "./connector-auth.ts";
import type { EnvironmentStore } from "./environments.ts";
import { LOCAL_LOCATION, locationOf, type Settings } from "./settings.ts";
import type { AttentionSink, Watched } from "./watcher.ts";

export type ManagerOptions = {
  settings: Settings;
  environments?: EnvironmentStore;
  channelFor: (location: LocationConfig) => () => Promise<Channel>;
  emit: (event: AppEvent) => void;
  chooseDirectory?: () => Promise<string | undefined>;
  revealPath?: (path: string) => void;
  backoff?: { first: number; max: number };
  appVersion?: string;
  protocolVersion?: string;
  runOnHost?: (location: LocationConfig, command: string) => Promise<void>;
  settle?: number;
  attention?: AttentionSink;
  track?: Tracker;
  openBrowser?: OpenBrowser;
  authTimeoutMs?: number;
  promptSuggestions?: () => boolean;
  connected?: (location: ConnectedLocation) => void;
  gatewayAuthNeeded?: (locationId: string, event: GatewayAuthNeeded) => void;
  enrichSessions?: (
    locationId: string,
    sessions: SessionSummary[],
  ) => Promise<SessionSummary[]> | SessionSummary[];
  onTicketChanged?: (locationId: string, change: TicketChanged) => void | Promise<void>;
};

export type ConnectedLocation = {
  id: string;
  kind: "local" | "remote";
  name: string;
  client: CycleClient;
};
export type Tracker = <N extends EventName>(name: N, props: EventProps<N>) => void;

export type Connection = {
  client: CycleClient;
  status: LocationStatus;
  sessions: SessionSummary[];
  rawSessions: SessionSummary[];
  watched: Map<string, Watched>;
  opening: Map<string, Promise<void>>;
  made: Map<string, string>;
  madeAgent: Map<string, string>;
  listed: boolean;
  asked: number;
  applied: number;
};

export type SessionEvents = Pick<
  ClientEvents,
  "update" | "permission" | "elicitation" | "resolved" | "gone" | "unreadable" | "resumed"
>;

export type RuntimeHooks = {
  sessionEvents: (locationId: string, connection: Connection) => SessionEvents;
  refresh: (
    locationId: string,
    connection: Connection,
    afterOutage?: boolean,
  ) => Promise<SessionSummary[]>;
  lost: (connection: Connection) => void;
  dropped: (connection: Connection, cancel: boolean) => void;
  authCompleted: (
    locationId: string,
    completed: Parameters<NonNullable<ClientEvents["agentAuthCompleted"]>>[0],
  ) => void;
  authLost: (locationId: string) => void;
};

type Upgrade = { running: true } | { error: string } | { waiting: true };
export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const opt = <K extends string, V>(k: K, v: V | undefined) =>
  v !== undefined ? ({ [k]: v } as { [P in K]: V }) : ({} as Record<never, never>);

export class Runtime {
  readonly options: ManagerOptions;
  readonly #hooks: RuntimeHooks;
  #locations: LocationConfig[] = [LOCAL_LOCATION];
  readonly #upgrading = new Map<string, Upgrade>();
  readonly #conns = new Map<string, Connection>();
  readonly #lastSessions = new Map<string, SessionSummary[]>();
  readonly #lastRawSessions = new Map<string, SessionSummary[]>();
  readonly #lastError = new Map<string, string>();
  readonly #lastIncompat = new Map<string, NonNullable<LocationStatus["incompatible"]>>();
  readonly #ticketChains = new Map<string, Promise<void>>();
  #editing: Promise<unknown> = Promise.resolve();

  constructor(options: ManagerOptions, hooks: RuntimeHooks) {
    this.options = options;
    this.#hooks = hooks;
  }

  async init(): Promise<void> {
    this.#locations = await this.options.settings.load();
  }
  track: Tracker = (n, p) => this.options.track?.(n, p);
  emit = (ev: AppEvent): void => this.options.emit(ev);
  kindOf = (id: string): "local" | "remote" =>
    this.#locations.find((e) => e.id === id)?.kind ?? "remote";
  nameOf = (id: string): string => this.#locations.find((h) => h.id === id)?.name ?? id;
  isCurrent = (id: string, c: Connection): boolean => this.#conns.get(id) === c;
  hasListed = (id: string): boolean => this.#lastSessions.has(id);
  keepSessions = (id: string, s: SessionSummary[], raw?: SessionSummary[]): void => {
    this.#lastSessions.set(id, s);
    if (raw !== undefined) this.#lastRawSessions.set(id, raw);
  };
  sessionOf(id: string, sid: string): SessionSummary | undefined {
    return (
      this.#conns.get(id)?.rawSessions.find((s) => s.sessionId === sid) ??
      this.#lastRawSessions.get(id)?.find((s) => s.sessionId === sid)
    );
  }
  async reapplySessionLinks(locationId: string): Promise<void> {
    const enrich = this.options.enrichSessions;
    const conn = this.#conns.get(locationId);
    if (!enrich || !conn?.listed) return;
    const raw = conn.rawSessions;
    const next = await Promise.resolve(enrich(locationId, raw)).catch(() => undefined);
    if (!next || !this.isCurrent(locationId, conn) || conn.rawSessions !== raw) return;
    conn.sessions = next;
    this.keepSessions(locationId, next);
    this.emit({ type: "sessions", locationId, sessions: next });
  }

  agentOf(id: string, sid: string): AgentWord {
    const c = this.#conns.get(id);
    return agentOf(
      c?.sessions.find((s) => s.sessionId === sid)?.agent ?? c?.madeAgent.get(sid) ?? "",
    );
  }
  #connectedOf = (id: string, c: Connection): ConnectedLocation => ({
    id,
    kind: this.kindOf(id),
    name: this.nameOf(id),
    client: c.client,
  });
  connectedLocations(): ConnectedLocation[] {
    return [...this.#conns]
      .filter(([, c]) => c.status.state === "connected")
      .map(([id, c]) => this.#connectedOf(id, c));
  }
  connection(id: string): Connection {
    const c = this.#conns.get(id);
    if (!c) throw new Error("Not connected to that location");
    return c;
  }
  connectedClient(id: string): CycleClient | undefined {
    const c = this.#conns.get(id);
    return c?.status.state === "connected" ? c.client : undefined;
  }

  async close(): Promise<void> {
    for (const c of this.#conns.values()) {
      this.#hooks.dropped(c, false);
      await c.client.close();
    }
    this.#conns.clear();
  }

  snapshot() {
    return {
      locations: this.#locations,
      status: this.#locations.map(
        (loc): LocationStatus =>
          this.#conns.get(loc.id)?.status ?? {
            locationId: loc.id,
            state: "closed",
            ...opt("error", this.#lastError.get(loc.id)),
            ...opt("incompatible", this.#lastIncompat.get(loc.id)),
          },
      ),
      sessions: Object.fromEntries(this.#lastSessions),
    };
  }

  async connectAll(): Promise<void> {
    await Promise.allSettled(this.#locations.map((l) => this.connect(l.id)));
  }

  #edit(fn: () => Promise<void>): Promise<void> {
    const run = this.#editing.then(() => fn());
    this.#editing = run.catch(() => undefined);
    return run;
  }

  async saveLocation(loc: LocationConfig): Promise<void> {
    if (loc.id === LOCAL_LOCATION.id) throw new Error("The local daemon cannot be changed");
    const checked = locationOf(loc);
    if (!checked) throw new Error("That is not a location this app can connect to");
    await this.#edit(async () => {
      const next = [...this.#locations.filter((h) => h.id !== checked.id), checked];
      await this.options.settings.save(next);
      this.#locations = next;
      this.#lastIncompat.delete(checked.id);
      this.emit({ type: "locations", locations: next });
    });
    this.track("location_saved", { transport: "ssh" });
  }

  async removeLocation(id: string): Promise<void> {
    if (id === LOCAL_LOCATION.id) throw new Error("The local daemon cannot be removed");
    let kind: "local" | "remote" = "remote";
    await this.#edit(async () => {
      kind = this.kindOf(id);
      await this.disconnect(id);
      this.#lastSessions.delete(id);
      this.#lastRawSessions.delete(id);
      this.#lastError.delete(id);
      this.#lastIncompat.delete(id);
      this.#ticketChains.delete(id);
      const next = this.#locations.filter((h) => h.id !== id);
      await this.options.settings.save(next);
      this.#locations = next;
      this.emit({ type: "locations", locations: next });
    });
    this.track("location_removed", { kind });
  }

  async connect(locationId: string): Promise<void> {
    const existing = this.#conns.get(locationId);
    if (existing && existing.status.state !== "closed") return;
    if (existing) this.#hooks.dropped(existing, false);
    const location = this.#locations.find((h) => h.id === locationId);
    if (!location) throw new Error(`No such location: ${locationId}`);

    const conn: Connection = {
      client: undefined as unknown as CycleClient,
      status: { locationId, state: "connecting" },
      sessions: [],
      rawSessions: [],
      watched: new Map(),
      opening: new Map(),
      made: new Map(),
      madeAgent: new Map(),
      listed: false,
      asked: 0,
      applied: 0,
    };
    conn.client = new CycleClient({
      connect: this.options.channelFor(location),
      name: "cycle-desktop",
      ackReturns: true,
      ...opt("appVersion", this.#daemonTarget()),
      ...opt("protocolVersion", this.options.protocolVersion),
      ...opt("backoff", this.options.backoff),
      events: {
        ...this.#hooks.sessionEvents(locationId, conn),
        listChanged: () => void this.#hooks.refresh(locationId, conn).catch(() => undefined),
        defaultsChanged: (agent) => this.emit({ type: "agent-defaults", locationId, agent }),
        agentSetupChanged: (agent, rev) =>
          this.emit({ type: "agent-setup-changed", locationId, agent, ...opt("revision", rev) }),
        agentAuthCompleted: (c) => this.#hooks.authCompleted(locationId, c),
        connectorsChanged: () => this.emit({ type: "connectors", locationId }),
        providersChanged: () => this.emit({ type: "providers", locationId }),
        teamChanged: () => this.emit({ type: "team", locationId }),
        gatewayAuthNeeded: (ev) => this.options.gatewayAuthNeeded?.(locationId, ev),
        daemonUpdate: (st) => this.emit(drainingEvent(locationId, st)),
        pluginsChanged: (agentId) => this.emit({ type: "plugins", locationId, agentId }),
        planUsage: (agent, usage) => this.emit({ type: "plan-usage", locationId, agent, usage }),
        docChanged: (d) => this.emit({ type: "doc-changed", locationId, ...d }),
        ticketChanged: (change) => {
          this.options.track?.("loop_agent_ticket_written", {
            action: change.kind === "created" ? "create" : "update",
            result: "ok",
            count: 1,
          });
          this.emit({ type: "loop-ticket-changed", locationId, change });
          if (this.options.onTicketChanged) {
            const prev = this.#ticketChains.get(locationId) ?? Promise.resolve();
            const next = prev
              .then(() => this.options.onTicketChanged?.(locationId, change))
              .then(() => this.reapplySessionLinks(locationId))
              .catch(() => undefined);
            this.#ticketChains.set(locationId, next);
          }
        },
        ticketWriteFailed: (failed) => {
          this.options.track?.("loop_agent_ticket_written", {
            action: failed.action,
            result: "failed",
            count: 1,
          });
        },
        terminalsChanged: (sessionId, terminals) =>
          this.emit({ type: "terminals", locationId, sessionId, terminals }),
        terminalOutput: (o) => this.emit({ type: "terminal-output", locationId, ...o }),
        terminalReset: (r) => this.emit({ type: "terminal-reset", locationId, ...r }),
        connection: (state, error) => {
          const was = conn.status.state;
          if (state === was && error === undefined) return;
          const caps =
            state === "connected"
              ? capabilitiesOf(conn.client)
              : state === "reconnecting"
                ? conn.status.capabilities
                : undefined;
          conn.status = {
            locationId,
            state,
            ...(error !== undefined ? { error: messageOf(error) } : {}),
            ...opt("incompatible", this.#incompatibleOf(error, location)),
            ...(state === "connected" ? this.#daemonOf(location, conn.client) : {}),
            ...opt("capabilities", caps),
          };
          this.emit({ type: "location-status", ...conn.status });
          if (state !== "connecting")
            this.track("location_connection", { kind: this.kindOf(locationId), state });
          if (state === "reconnecting") this.#hooks.lost(conn);
          if (state === "reconnecting" || state === "closed") this.#hooks.authLost(locationId);
          if (state === "connected") {
            void conn.client
              .readDaemonUpdate()
              .then((t) => this.emit(drainingEvent(locationId, t)))
              .catch(() => undefined);
            this.options.connected?.(this.#connectedOf(locationId, conn));
            if (was === "reconnecting")
              void this.#hooks.refresh(locationId, conn, true).catch(() => undefined);
          }
        },
      },
    });
    this.#conns.set(locationId, conn);
    this.emit({ type: "location-status", ...conn.status });
    try {
      await conn.client.start();
    } catch (e) {
      if (!this.isCurrent(locationId, conn)) throw e;
      this.#conns.delete(locationId);
      this.#hooks.dropped(conn, false);
      const [err, inc] = [messageOf(e), this.#incompatibleOf(e, location)];
      this.#lastError.set(locationId, err);
      if (inc) this.#lastIncompat.set(locationId, inc);
      else this.#lastIncompat.delete(locationId);
      this.emit({
        type: "location-status",
        locationId,
        state: "closed",
        error: err,
        ...opt("incompatible", inc),
      });
      throw e;
    }
    this.#lastError.delete(locationId);
    this.#lastIncompat.delete(locationId);
    try {
      await this.#hooks.refresh(locationId, conn);
    } catch (e) {
      const cur = this.isCurrent(locationId, conn);
      if (cur) this.#conns.delete(locationId);
      this.#hooks.dropped(conn, false);
      await conn.client.close().catch(() => undefined);
      if (!cur) throw e;
      const err = messageOf(e);
      this.#lastError.set(locationId, err);
      this.emit({ type: "location-status", locationId, state: "closed", error: err });
      throw e;
    }
  }

  #daemonTarget(): string | undefined {
    const v = this.options.appVersion;
    return v !== undefined && R.parseVersion(v)?.alpha === undefined ? v : undefined;
  }

  #incompatibleOf(e: unknown, loc: LocationConfig): LocationStatus["incompatible"] | undefined {
    if (!(e instanceof ProtocolMismatchError)) return undefined;
    const maj = (v: string) => Number.parseInt(v.split(".")[0] ?? "", 10);
    const [theirs, mine] = [Math.max(...e.supported.map(maj)), maj(e.requested)];
    const side =
      Number.isNaN(theirs) || Number.isNaN(mine) || theirs === mine
        ? "unknown"
        : theirs < mine
          ? "daemon"
          : "app";
    const target = this.#daemonTarget();
    const cmd =
      side === "daemon" && loc.kind !== "local" && target
        ? R.daemonUpgradeCommand(target)
        : undefined;
    return { with: side, supported: e.supported, requested: e.requested, ...opt("command", cmd) };
  }

  #daemonOf(loc: LocationConfig, client: CycleClient): Pick<LocationStatus, "daemon"> {
    const version = client.serverVersion;
    if (loc.kind === "local" || !version) return {};
    const target = this.#daemonTarget();
    const old = target !== undefined && R.daemonTooOld(version);
    if (!old) this.#upgrading.delete(loc.id);
    return {
      daemon: {
        version,
        ...(old
          ? {
              upgrade: {
                to: target,
                command: R.daemonUpgradeCommand(target),
                ...(this.#upgrading.get(loc.id) ?? {}),
              },
            }
          : {}),
      },
    };
  }

  async upgradeDaemon(locationId: string, when?: unknown): Promise<void> {
    const stop: R.DaemonStop = when === "now" || when === "later" ? when : "ask";
    const [conn, loc, { runOnHost }] = [
      this.#conns.get(locationId),
      this.#locations.find((e) => e.id === locationId),
      this.options,
    ];
    const [up, doing] = [conn?.status.daemon?.upgrade, this.#upgrading.get(locationId)];
    if (
      !conn ||
      !loc ||
      !up ||
      !runOnHost ||
      (doing && "running" in doing) ||
      (doing && "waiting" in doing && stop !== "now")
    )
      return;
    const say = (now: Upgrade | undefined) => {
      if (now === undefined) this.#upgrading.delete(locationId);
      else this.#upgrading.set(locationId, now);
      if (!this.isCurrent(locationId, conn)) return;
      conn.status = { ...conn.status, ...this.#daemonOf(loc, conn.client) };
      this.emit({ type: "location-status", ...conn.status });
    };
    const whenWord = stop === "ask" ? "idle" : stop;
    say({ running: true });
    try {
      await runOnHost(loc, R.daemonUpgradeCommand(up.to, stop));
    } catch (e) {
      this.track("daemon_upgraded", { ok: false, when: whenWord });
      return say({ error: messageOf(e) });
    }
    this.track("daemon_upgraded", { ok: true, when: whenWord });
    if (stop === "later") return say({ waiting: true });
    setTimeout(() => {
      if ("running" in (this.#upgrading.get(locationId) ?? {})) say(undefined);
    }, this.options.settle ?? 15_000).unref?.();
  }

  async disconnect(locationId: string): Promise<void> {
    const conn = this.#conns.get(locationId);
    if (!conn) return;
    this.#conns.delete(locationId);
    this.#hooks.dropped(conn, true);
    await conn.client.close();
    this.emit({ type: "location-status", locationId, state: "closed" });
  }
}

const drainingEvent = (locationId: string, st: DaemonUpdateState | undefined): AppEvent => ({
  type: "daemon-update",
  locationId,
  ...(st?.pending?.state === "draining"
    ? {
        draining: {
          version: st.pending.version,
          ...opt("forceAt", st.pending.forceAt || undefined),
        },
      }
    : {}),
});

const BOOL_CAPS =
  "queue steer files folders filesInFolder trust connectors agentSetup storage agentPrewarm sessionMentions fs docs documentsRead diff terminal environments worktrees vault".split(
    " ",
  );

const capabilitiesOf = (client: CycleClient): NonNullable<LocationStatus["capabilities"]> => ({
  ...(Object.fromEntries(BOOL_CAPS.map((k) => [k, client.capabilities[k] === true])) as Omit<
    NonNullable<LocationStatus["capabilities"]>,
    "plugins" | "stopSubagent"
  >),
  plugins: client.pluginAgents,
  stopSubagent: client.canStopSubagent,
});
