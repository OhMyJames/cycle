import type * as U from "@cycle/ui";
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
  readonly #rt: Runtime;
  readonly #w: SessionWatcher;
  readonly #p: PendingStore;
  readonly #auth: AgentAuthFlows;

  constructor(options: ManagerOptions) {
    const rt: Runtime = new Runtime(options, {
      sessionEvents: (locId, conn) => ({
        update: (sid, u, _seq, at) => watcher.update(locId, conn, sid, u, at),
        permission: (sid, req, reqId) => pending.ask(locId, conn, sid, req, reqId),
        elicitation: (sid, req, reqId) => pending.askForm(locId, conn, sid, req, reqId),
        resolved: (sid, reqId) => pending.resolved(locId, conn, sid, String(reqId)),
        gone: (sid) => watcher.gone(locId, conn, sid),
        unreadable: (sid) => watcher.unreadable(conn, sid),
        resumed: (sid, waiting) => pending.dropStale(locId, conn, sid, waiting),
      }),
      refresh: (locId, conn, afterOutage) => watcher.refresh(locId, conn, afterOutage),
      lost: (conn) => pending.markStale(conn),
      dropped: (conn, cancel) => pending.release(conn, { cancel }),
      authCompleted: (locId, c) => auth.completed(locId, c),
      authLost: (locId) => auth.lost(locId),
    });
    const [auth, pending] = [new AgentAuthFlows(rt), new PendingStore(rt)];
    const watcher = new SessionWatcher(rt, pending);
    super(
      rt,
      watcher,
      new Environments(options.environments ?? memoryEnvironments(), (n, p) =>
        options.track?.(n, p),
      ),
    );
    [this.#rt, this.#w, this.#p, this.#auth] = [rt, watcher, pending, auth];
  }

  init = () => this.#rt.init();
  async close(): Promise<void> {
    await this.cancelConnectorAuth();
    await this.#rt.close();
  }
  locations = async () => this.#rt.snapshot();
  connectedLocations = () => this.#rt.connectedLocations();
  teamHost = () => ({
    clientOf: (id: string) => this.#rt.connectedClient(id),
    kindOf: (id: string) => this.#rt.kindOf(id),
  });
  connectAll = () => this.#rt.connectAll();
  saveLocation = (loc: U.LocationConfig) => this.#rt.saveLocation(loc);
  removeLocation = (id: string) => this.#rt.removeLocation(id);
  connect = (id: string) => this.#rt.connect(id);
  disconnect = (id: string) => this.#rt.disconnect(id);
  upgradeDaemon = (id: string, when?: unknown) => this.#rt.upgradeDaemon(id, when);

  sessions = (id: string): Promise<U.SessionSummary[]> =>
    this.#w.refresh(id, this.#rt.connection(id));
  sessionOf = (id: string, sid: string): U.SessionSummary | undefined =>
    this.#rt.sessionOf(id, sid);
  openSession = (id: string, sid: string): Promise<U.SessionSnapshot> => this.#w.open(id, sid);
  answerPermission = (k: string, opt: string | "cancelled") => this.#p.answer(k, opt);
  answerForm = (k: string, ans: unknown) => this.#p.answerForm(k, ans);

  readAgentSetup = (
    id: string,
    a: string,
    o?: { refreshUsage?: boolean; forceRefresh?: boolean },
  ) => this.#auth.readAgentSetup(id, a, o);
  prewarmAgent = (id: string, a: string) => this.#auth.prewarmAgent(id, a);
  setAgentRuntimeSettings = (
    id: string,
    a: string,
    patch: Record<string, U.AgentRuntimePatchValue>,
    rev: number,
  ) => this.#auth.setAgentRuntimeSettings(id, a, patch, rev);
  revealDaemonConfig = (id: string) => this.#auth.revealDaemonConfig(id);
  startAgentAuth = (id: string, a: string) => this.#auth.startAgentAuth(id, a);
  openAgentAuthUrl = (id: string, f: string) => this.#auth.openAgentAuthUrl(id, f);
  submitAgentAuth = (id: string, f: string, code: string) =>
    this.#auth.submitAgentAuth(id, f, code);
  cancelAgentAuth = (id: string, f: string) => this.#auth.cancelAgentAuth(id, f);
  logoutAgent = (id: string, a: string) => this.#auth.logoutAgent(id, a);

  environments = () => this.environmentStore.list();
  saveEnvironment = (env: unknown) => this.environmentStore.save(env);
  removeEnvironment = (id: unknown) => this.environmentStore.remove(id);
  setEnvironmentDefault = (id: unknown, cwd: unknown, envId: unknown) =>
    this.environmentStore.setDefault(id, cwd, envId);
  chooseDirectory = (): Promise<string | undefined> =>
    this.#rt.options.chooseDirectory?.() ?? Promise.resolve(undefined);
}
