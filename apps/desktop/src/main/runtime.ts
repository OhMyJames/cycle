import { type AgentWord, agentOf, type EventName, type EventProps } from "@cycle/analytics/events";
import { type Channel, type ClientEvents, CycleClient, ProtocolMismatchError } from "@cycle/client";
import type { DaemonUpdateState, GatewayAuthNeeded } from "@cycle/protocol";
import type { AppEvent, LocationConfig, LocationStatus, SessionSummary } from "@cycle/ui";
import {
  type DaemonStop,
  daemonTooOld,
  daemonUpgradeCommand,
  parseVersion,
} from "../shared/release.ts";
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

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const whenOf = (stop: DaemonStop): "idle" | "now" | "later" => (stop === "ask" ? "idle" : stop);

export class Runtime {
  readonly options: ManagerOptions;
  readonly #hooks: RuntimeHooks;
  #locations: LocationConfig[] = [LOCAL_LOCATION];
  readonly #upgrading = new Map<string, Upgrade>();
  readonly #connections = new Map<string, Connection>();
  readonly #lastSessions = new Map<string, SessionSummary[]>();
  readonly #lastError = new Map<string, string>();
  readonly #lastIncompatible = new Map<string, NonNullable<LocationStatus["incompatible"]>>();

  constructor(options: ManagerOptions, hooks: RuntimeHooks) {
    this.options = options;
    this.#hooks = hooks;
  }

  async init(): Promise<void> {
    this.#locations = await this.options.settings.load();
  }

  track: Tracker = (name, props) => this.options.track?.(name, props);

  emit(event: AppEvent): void {
    this.options.emit(event);
  }

  kindOf(locationId: string): "local" | "remote" {
    return this.#locations.find((e) => e.id === locationId)?.kind ?? "remote";
  }

  nameOf(locationId: string): string {
    return this.#locations.find((h) => h.id === locationId)?.name ?? locationId;
  }

  agentOf(locationId: string, sessionId: string): AgentWord {
    const connection = this.#connections.get(locationId);
    const row = connection?.sessions.find((s) => s.sessionId === sessionId);
    return agentOf(row?.agent ?? connection?.madeAgent.get(sessionId) ?? "");
  }

  #connectedOf(locationId: string, connection: Connection): ConnectedLocation {
    return {
      id: locationId,
      kind: this.kindOf(locationId),
      name: this.nameOf(locationId),
      client: connection.client,
    };
  }

  connectedLocations(): ConnectedLocation[] {
    return [...this.#connections]
      .filter(([, connection]) => connection.status.state === "connected")
      .map(([id, connection]) => this.#connectedOf(id, connection));
  }

  connection(locationId: string): Connection {
    const connection = this.#connections.get(locationId);
    if (connection === undefined) throw new Error("Not connected to that location");
    return connection;
  }

  connectedClient(locationId: string): CycleClient | undefined {
    const connection = this.#connections.get(locationId);
    return connection?.status.state === "connected" ? connection.client : undefined;
  }

  isCurrent(locationId: string, connection: Connection): boolean {
    return this.#connections.get(locationId) === connection;
  }

  hasListed(locationId: string): boolean {
    return this.#lastSessions.has(locationId);
  }

  keepSessions(locationId: string, sessions: SessionSummary[]): void {
    this.#lastSessions.set(locationId, sessions);
  }

  async close(): Promise<void> {
    for (const connection of this.#connections.values()) {
      this.#hooks.dropped(connection, false);
      await connection.client.close();
    }
    this.#connections.clear();
  }

  snapshot() {
    return {
      locations: this.#locations,
      status: this.#locations.map((location): LocationStatus => {
        const error = this.#lastError.get(location.id);
        const incompatible = this.#lastIncompatible.get(location.id);
        return (
          this.#connections.get(location.id)?.status ?? {
            locationId: location.id,
            state: "closed",
            ...(error !== undefined ? { error } : {}),
            ...(incompatible !== undefined ? { incompatible } : {}),
          }
        );
      }),
      sessions: Object.fromEntries(this.#lastSessions),
    };
  }

  async connectAll(): Promise<void> {
    await Promise.allSettled(this.#locations.map((location) => this.connect(location.id)));
  }

  #editing: Promise<unknown> = Promise.resolve();
  #edit(change: () => Promise<void>): Promise<void> {
    const run = this.#editing.then(() => change());
    this.#editing = run.catch(() => undefined);
    return run;
  }

  async saveLocation(location: LocationConfig): Promise<void> {
    if (location.id === LOCAL_LOCATION.id) throw new Error("The local daemon cannot be changed");
    const checked = locationOf(location);
    if (checked === undefined) throw new Error("That is not a location this app can connect to");
    await this.#edit(async () => {
      const next = [...this.#locations.filter((h) => h.id !== checked.id), checked];
      await this.options.settings.save(next);
      this.#locations = next;
      this.#lastIncompatible.delete(checked.id);
      this.emit({ type: "locations", locations: this.#locations });
    });
    this.track("location_saved", { transport: "ssh" });
  }

  async removeLocation(locationId: string): Promise<void> {
    if (locationId === LOCAL_LOCATION.id) throw new Error("The local daemon cannot be removed");
    let kind: "local" | "remote" = "remote";
    await this.#edit(async () => {
      kind = this.kindOf(locationId);
      await this.disconnect(locationId);
      this.#lastSessions.delete(locationId);
      this.#lastError.delete(locationId);
      this.#lastIncompatible.delete(locationId);
      const next = this.#locations.filter((h) => h.id !== locationId);
      await this.options.settings.save(next);
      this.#locations = next;
      this.emit({ type: "locations", locations: this.#locations });
    });
    this.track("location_removed", { kind });
  }

  async connect(locationId: string): Promise<void> {
    const existing = this.#connections.get(locationId);
    if (existing && existing.status.state !== "closed") return;
    if (existing !== undefined) this.#hooks.dropped(existing, false);
    const location = this.#locations.find((h) => h.id === locationId);
    if (location === undefined) throw new Error(`No such location: ${locationId}`);

    const connection: Connection = {
      client: undefined as unknown as CycleClient,
      status: { locationId, state: "connecting" },
      sessions: [],
      watched: new Map(),
      opening: new Map(),
      made: new Map(),
      madeAgent: new Map(),
      listed: false,
      asked: 0,
      applied: 0,
    };
    connection.client = new CycleClient({
      connect: this.options.channelFor(location),
      name: "cycle-desktop",
      ackReturns: true,
      ...(this.options.appVersion !== undefined &&
      parseVersion(this.options.appVersion)?.alpha === undefined
        ? { appVersion: this.options.appVersion }
        : {}),
      ...(this.options.protocolVersion !== undefined
        ? { protocolVersion: this.options.protocolVersion }
        : {}),
      ...(this.options.backoff !== undefined ? { backoff: this.options.backoff } : {}),
      events: {
        ...this.#hooks.sessionEvents(locationId, connection),
        listChanged: () => void this.#hooks.refresh(locationId, connection).catch(() => undefined),
        defaultsChanged: (agent) => this.emit({ type: "agent-defaults", locationId, agent }),
        agentSetupChanged: (agent, revision) =>
          this.emit({
            type: "agent-setup-changed",
            locationId,
            agent,
            ...(revision !== undefined ? { revision } : {}),
          }),
        agentAuthCompleted: (completed) => this.#hooks.authCompleted(locationId, completed),
        connectorsChanged: () => this.emit({ type: "connectors", locationId }),
        providersChanged: () => this.emit({ type: "providers", locationId }),
        teamChanged: () => this.emit({ type: "team", locationId }),
        gatewayAuthNeeded: (event) => this.options.gatewayAuthNeeded?.(locationId, event),
        daemonUpdate: (state) => this.emit(drainingEvent(locationId, state)),
        pluginsChanged: (agentId) => this.emit({ type: "plugins", locationId, agentId }),
        planUsage: (agent, usage) => this.emit({ type: "plan-usage", locationId, agent, usage }),
        docChanged: (changed) => this.emit({ type: "doc-changed", locationId, ...changed }),
        terminalsChanged: (sessionId, terminals) =>
          this.emit({ type: "terminals", locationId, sessionId, terminals }),
        terminalOutput: (output) => this.emit({ type: "terminal-output", locationId, ...output }),
        terminalReset: (reset) => this.emit({ type: "terminal-reset", locationId, ...reset }),
        connection: (state, error) => {
          const was = connection.status.state;
          if (state === was && error === undefined) return;
          const incompatible = this.#incompatibleOf(error, location);
          connection.status = {
            locationId,
            state,
            ...(error !== undefined ? { error: messageOf(error) } : {}),
            ...(incompatible !== undefined ? { incompatible } : {}),
            ...(state === "connected" ? this.#daemonOf(location, connection.client) : {}),
            ...(state === "connected"
              ? { capabilities: capabilitiesOf(connection.client) }
              : state === "reconnecting" && connection.status.capabilities !== undefined
                ? { capabilities: connection.status.capabilities }
                : {}),
          };
          this.emit({ type: "location-status", ...connection.status });
          if (state !== "connecting")
            this.track("location_connection", { kind: this.kindOf(locationId), state });
          if (state === "reconnecting") this.#hooks.lost(connection);
          if (state === "reconnecting" || state === "closed") this.#hooks.authLost(locationId);
          if (state === "connected") {
            void connection.client
              .readDaemonUpdate()
              .then((told) => this.emit(drainingEvent(locationId, told)))
              .catch(() => undefined);
          }
          if (state === "connected")
            this.options.connected?.(this.#connectedOf(locationId, connection));
          if (state === "connected" && was === "reconnecting") {
            void this.#hooks.refresh(locationId, connection, true).catch(() => undefined);
          }
        },
      },
    });
    this.#connections.set(locationId, connection);
    this.emit({ type: "location-status", ...connection.status });
    try {
      await connection.client.start();
    } catch (error) {
      if (!this.isCurrent(locationId, connection)) throw error;
      this.#connections.delete(locationId);
      this.#hooks.dropped(connection, false);
      this.#lastError.set(locationId, messageOf(error));
      const incompatible = this.#incompatibleOf(error, location);
      if (incompatible !== undefined) this.#lastIncompatible.set(locationId, incompatible);
      else this.#lastIncompatible.delete(locationId);
      this.emit({
        type: "location-status",
        locationId,
        state: "closed",
        error: messageOf(error),
        ...(incompatible !== undefined ? { incompatible } : {}),
      });
      throw error;
    }
    this.#lastError.delete(locationId);
    this.#lastIncompatible.delete(locationId);
    try {
      await this.#hooks.refresh(locationId, connection);
    } catch (error) {
      const current = this.isCurrent(locationId, connection);
      if (current) this.#connections.delete(locationId);
      this.#hooks.dropped(connection, false);
      await connection.client.close().catch(() => undefined);
      if (!current) throw error;
      this.#lastError.set(locationId, messageOf(error));
      this.emit({
        type: "location-status",
        locationId,
        state: "closed",
        error: messageOf(error),
      });
      throw error;
    }
  }

  #incompatibleOf(
    error: unknown,
    location: LocationConfig,
  ): LocationStatus["incompatible"] | undefined {
    if (!(error instanceof ProtocolMismatchError)) return undefined;
    const major = (version: string) => Number.parseInt(version.split(".")[0] ?? "", 10);
    const theirs = Math.max(...error.supported.map(major));
    const mine = major(error.requested);
    const side =
      Number.isNaN(theirs) || Number.isNaN(mine) || theirs === mine
        ? "unknown"
        : theirs < mine
          ? "daemon"
          : "app";
    const { appVersion } = this.options;
    const target = appVersion === undefined ? undefined : this.#daemonTarget(appVersion);
    return {
      with: side,
      supported: error.supported,
      requested: error.requested,
      ...(side === "daemon" && location.kind !== "local" && target !== undefined
        ? { command: daemonUpgradeCommand(target) }
        : {}),
    };
  }

  #daemonTarget(appVersion: string): string | undefined {
    return parseVersion(appVersion)?.alpha === undefined ? appVersion : undefined;
  }

  #daemonOf(location: LocationConfig, client: CycleClient): Pick<LocationStatus, "daemon"> {
    const version = client.serverVersion;
    if (location.kind === "local" || version === undefined) return {};
    const { appVersion } = this.options;
    const target = appVersion === undefined ? undefined : this.#daemonTarget(appVersion);
    const old = target !== undefined && daemonTooOld(version);
    if (!old) this.#upgrading.delete(location.id);
    const doing = this.#upgrading.get(location.id);
    return {
      daemon: {
        version,
        ...(old
          ? {
              upgrade: {
                to: target,
                command: daemonUpgradeCommand(target),
                ...(doing !== undefined ? doing : {}),
              },
            }
          : {}),
      },
    };
  }

  async upgradeDaemon(locationId: string, when?: unknown): Promise<void> {
    const stop: DaemonStop = when === "now" || when === "later" ? when : "ask";
    const connection = this.#connections.get(locationId);
    const location = this.#locations.find((e) => e.id === locationId);
    const { runOnHost } = this.options;
    const upgrade = connection?.status.daemon?.upgrade;
    if (connection === undefined || location === undefined || upgrade === undefined) return;
    const doing = this.#upgrading.get(locationId);
    if (runOnHost === undefined || (doing !== undefined && "running" in doing)) return;
    if (doing !== undefined && "waiting" in doing && stop !== "now") return;
    const say = (now: Upgrade | undefined) => {
      if (now === undefined) this.#upgrading.delete(locationId);
      else this.#upgrading.set(locationId, now);
      if (!this.isCurrent(locationId, connection)) return;
      connection.status = {
        ...connection.status,
        ...this.#daemonOf(location, connection.client),
      };
      this.emit({ type: "location-status", ...connection.status });
    };
    say({ running: true });
    try {
      await runOnHost(location, daemonUpgradeCommand(upgrade.to, stop));
    } catch (error) {
      this.track("daemon_upgraded", { ok: false, when: whenOf(stop) });
      say({ error: messageOf(error) });
      return;
    }
    this.track("daemon_upgraded", { ok: true, when: whenOf(stop) });
    if (stop === "later") {
      say({ waiting: true });
      return;
    }
    setTimeout(() => {
      if ("running" in (this.#upgrading.get(locationId) ?? {})) say(undefined);
    }, this.options.settle ?? 15_000).unref?.();
  }

  async disconnect(locationId: string): Promise<void> {
    const connection = this.#connections.get(locationId);
    if (connection === undefined) return;
    this.#connections.delete(locationId);
    this.#hooks.dropped(connection, true);
    await connection.client.close();
    this.emit({ type: "location-status", locationId, state: "closed" });
  }
}

const drainingEvent = (locationId: string, state: DaemonUpdateState | undefined): AppEvent => {
  const pending = state?.pending;
  return {
    type: "daemon-update",
    locationId,
    ...(pending?.state === "draining"
      ? {
          draining: {
            version: pending.version,
            ...(pending.forceAt !== undefined ? { forceAt: pending.forceAt } : {}),
          },
        }
      : {}),
  };
};

const capabilitiesOf = (client: CycleClient): NonNullable<LocationStatus["capabilities"]> => ({
  queue: client.capabilities.queue === true,
  steer: client.capabilities.steer === true,
  files: client.capabilities.files === true,
  folders: client.capabilities.folders === true,
  filesInFolder: client.capabilities.filesInFolder === true,
  trust: client.capabilities.trust === true,
  connectors: client.capabilities.connectors === true,
  plugins: client.pluginAgents,
  agentSetup: client.capabilities.agentSetup === true,
  storage: client.capabilities.storage === true,
  agentPrewarm: client.capabilities.agentPrewarm === true,
  sessionMentions: client.capabilities.sessionMentions === true,
  fs: client.capabilities.fs === true,
  docs: client.capabilities.docs === true,
  diff: client.capabilities.diff === true,
  terminal: client.capabilities.terminal === true,
  environments: client.capabilities.environments === true,
  worktrees: client.capabilities.worktrees === true,
  vault: client.capabilities.vault === true,
  stopSubagent: client.canStopSubagent,
});
