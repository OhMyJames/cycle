import type {
  AgentRuntimePatchValue,
  LocationConfig,
  SessionSnapshot,
  SessionSummary,
} from "@cycle/ui";
import { LocationActions } from "./actions.ts";
import { AgentAuthFlows } from "./agent-auth-flows.ts";
import type { ManagerApi } from "./dispatch.ts";
import { Environments, memoryEnvironments } from "./environments.ts";
import { PendingStore } from "./pending.ts";
import { type ManagerOptions, Runtime } from "./runtime.ts";
import { SessionWatcher } from "./watcher.ts";

export { connectorProblemOf, pluginProblemOf, terminalProblemOf } from "./actions.ts";
export { formAnswerOf } from "./pending.ts";
export type { ConnectedLocation, ManagerOptions, Tracker } from "./runtime.ts";
export type { AttentionNotice, AttentionRound, AttentionSink } from "./watcher.ts";

export class ConnectionManager extends LocationActions implements ManagerApi {
  readonly #runtime: Runtime;
  readonly #watcher: SessionWatcher;
  readonly #pending: PendingStore;
  readonly #auth: AgentAuthFlows;

  constructor(options: ManagerOptions) {
    const runtime: Runtime = new Runtime(options, {
      sessionEvents: (locationId, connection) => ({
        update: (sessionId, update, _seq, at) =>
          watcher.update(locationId, connection, sessionId, update, at),
        permission: (sessionId, request, requestId) =>
          pending.ask(locationId, connection, sessionId, request, requestId),
        elicitation: (sessionId, request, requestId) =>
          pending.askForm(locationId, connection, sessionId, request, requestId),
        resolved: (sessionId, requestId) =>
          pending.resolved(locationId, connection, sessionId, String(requestId)),
        gone: (sessionId) => watcher.gone(locationId, connection, sessionId),
        unreadable: (sessionId) => watcher.unreadable(connection, sessionId),
        resumed: (sessionId, waiting) =>
          pending.dropStale(locationId, connection, sessionId, waiting),
      }),
      refresh: (locationId, connection, afterOutage) =>
        watcher.refresh(locationId, connection, afterOutage),
      lost: (connection) => pending.markStale(connection),
      dropped: (connection, cancel) => pending.release(connection, { cancel }),
      authCompleted: (locationId, completed) => auth.completed(locationId, completed),
      authLost: (locationId) => auth.lost(locationId),
    });
    const auth = new AgentAuthFlows(runtime);
    const pending = new PendingStore(runtime);
    const watcher = new SessionWatcher(runtime, pending);
    super(
      runtime,
      watcher,
      new Environments(options.environments ?? memoryEnvironments(), (name, props) =>
        options.track?.(name, props),
      ),
    );
    this.#runtime = runtime;
    this.#watcher = watcher;
    this.#pending = pending;
    this.#auth = auth;
  }

  init = (): Promise<void> => this.#runtime.init();
  async close(): Promise<void> {
    await this.cancelConnectorAuth();
    await this.#runtime.close();
  }

  locations = async () => this.#runtime.snapshot();
  connectedLocations = () => this.#runtime.connectedLocations();
  teamHost = () => ({
    clientOf: (id: string) => this.#runtime.connectedClient(id),
    kindOf: (id: string) => this.#runtime.kindOf(id),
  });
  connectAll = (): Promise<void> => this.#runtime.connectAll();
  saveLocation = (loc: LocationConfig): Promise<void> => this.#runtime.saveLocation(loc);
  removeLocation = (id: string): Promise<void> => this.#runtime.removeLocation(id);
  connect = (id: string): Promise<void> => this.#runtime.connect(id);
  disconnect = (id: string): Promise<void> => this.#runtime.disconnect(id);
  upgradeDaemon = (id: string, when?: unknown): Promise<void> =>
    this.#runtime.upgradeDaemon(id, when);

  sessions = (id: string): Promise<SessionSummary[]> =>
    this.#watcher.refresh(id, this.#runtime.connection(id));
  openSession = (id: string, sid: string): Promise<SessionSnapshot> => this.#watcher.open(id, sid);

  answerPermission = (key: string, optionId: string | "cancelled"): Promise<void> =>
    this.#pending.answer(key, optionId);
  answerForm = (key: string, answer: unknown): Promise<void> =>
    this.#pending.answerForm(key, answer);

  readAgentSetup = (
    id: string,
    agent: string,
    opts?: { refreshUsage?: boolean; forceRefresh?: boolean },
  ) => this.#auth.readAgentSetup(id, agent, opts);
  prewarmAgent = (id: string, agent: string) => this.#auth.prewarmAgent(id, agent);
  setAgentRuntimeSettings = (
    id: string,
    agent: string,
    patch: Record<string, AgentRuntimePatchValue>,
    rev: number,
  ) => this.#auth.setAgentRuntimeSettings(id, agent, patch, rev);
  revealDaemonConfig = (id: string) => this.#auth.revealDaemonConfig(id);
  startAgentAuth = (id: string, agent: string) => this.#auth.startAgentAuth(id, agent);
  openAgentAuthUrl = (id: string, flowId: string) => this.#auth.openAgentAuthUrl(id, flowId);
  submitAgentAuth = (id: string, flowId: string, code: string) =>
    this.#auth.submitAgentAuth(id, flowId, code);
  cancelAgentAuth = (id: string, flowId: string) => this.#auth.cancelAgentAuth(id, flowId);
  logoutAgent = (id: string, agent: string) => this.#auth.logoutAgent(id, agent);

  environments = () => this.environmentStore.list();
  saveEnvironment = (env: unknown) => this.environmentStore.save(env);
  removeEnvironment = (id: unknown) => this.environmentStore.remove(id);
  setEnvironmentDefault = (id: unknown, cwd: unknown, envId: unknown) =>
    this.environmentStore.setDefault(id, cwd, envId);
  chooseDirectory = (): Promise<string | undefined> =>
    this.#runtime.options.chooseDirectory?.() ?? Promise.resolve(undefined);
}
