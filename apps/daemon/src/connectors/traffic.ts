import type { McpServer } from "@agentclientprotocol/sdk/experimental/v2";
import { repositoryOf } from "../git.ts";
import { McpGateway } from "./gateway.ts";
import { type Fetch, hold, send } from "./http-proxy.ts";
import type { PluginConnectors } from "./plugin-connectors.ts";
import { filled, serverOf } from "./rules.ts";
import type { ConnectorSignIn } from "./sign-in.ts";
import type { ConnectorState } from "./state.ts";
import { type Spawn, StdioBridge } from "./stdio-bridge.ts";
import type { CatalogEntry, Credentials } from "./store.ts";
import {
  handleWorktreeMcp,
  WORKTREE_CONNECTOR_ID,
  WORKTREE_SERVER_NAME,
  type WorktreeHost,
} from "./worktree-mcp.ts";

export const STDIO_ENV_ALLOWLIST = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR"] as const;

type StdioTransport = Extract<CatalogEntry["transport"], { type: "stdio" }>;

type StdioStartResult =
  | { ok: true; bridge: StdioBridge }
  | { ok: false; status: number; message: string };

type SessionSlot = {
  cwd: string;
  bridges: Map<string, StdioBridge>;
  starting: Map<string, Promise<StdioStartResult>>;
  active: boolean;
};

export class ConnectorTraffic {
  readonly #state: ConnectorState;
  readonly #signIn: ConnectorSignIn;
  readonly #plugins: PluginConnectors;
  readonly #fetch: Fetch;
  readonly #spawn: Spawn;
  readonly #env: Record<string, string | undefined>;
  readonly #sessions = new Map<string, SessionSlot>();
  readonly #bridgeEpochs = new Map<string, number>();
  readonly #stopping = new Map<string, number>();
  #gateway: McpGateway | undefined;
  #worktrees: { host: WorktreeHost; agents: ReadonlySet<string> } | undefined;

  useWorktrees(host: WorktreeHost, agents: Iterable<string>): void {
    this.#worktrees = { host, agents: new Set(agents) };
  }

  constructor(options: {
    state: ConnectorState;
    signIn: ConnectorSignIn;
    plugins: PluginConnectors;
    fetch: Fetch;
    spawn: Spawn;
    env: Record<string, string | undefined>;
  }) {
    this.#state = options.state;
    this.#signIn = options.signIn;
    this.#plugins = options.plugins;
    this.#fetch = options.fetch;
    this.#spawn = options.spawn;
    this.#env = options.env;
  }

  async serversFor(
    sessionId: string,
    cwd: string,
    taken: ReadonlySet<string>,
    agentId?: string,
  ): Promise<McpServer[]> {
    const nameOf = (e: CatalogEntry): string => e.origin?.agentName ?? e.name;
    const entries = (await this.#state.catalog.list()).filter(
      (e) =>
        e.enabled &&
        !taken.has(nameOf(e)) &&
        (e.origin === undefined || e.origin.agentId === agentId),
    );
    this.release(sessionId);
    const worktrees =
      this.#worktrees !== undefined &&
      agentId !== undefined &&
      this.#worktrees.agents.has(agentId) &&
      !taken.has(WORKTREE_SERVER_NAME) &&
      (await repositoryOf(cwd)) !== undefined;
    if (entries.length === 0 && !worktrees) return [];
    this.#gateway ??= McpGateway.start((session, connector, request) =>
      this.#forward(session, connector, request),
    );
    this.#sessions.set(sessionId, {
      cwd,
      bridges: new Map(),
      starting: new Map(),
      active: true,
    });
    const key = this.#gateway.grant(sessionId, [
      ...entries.map((e) => e.id),
      ...(worktrees ? [WORKTREE_CONNECTOR_ID] : []),
    ]);
    const gateway = this.#gateway;
    const headers = [{ name: "Authorization", value: `Bearer ${key}` }];
    return [
      ...(worktrees
        ? [
            {
              type: "http",
              name: WORKTREE_SERVER_NAME,
              url: gateway.endpoint(WORKTREE_CONNECTOR_ID),
              headers,
            } as McpServer,
          ]
        : []),
      ...entries.map(
        (e) =>
          ({
            type: "http",
            name: nameOf(e),
            url: gateway.endpoint(e.id),
            headers,
          }) as McpServer,
      ),
    ];
  }

  release(sessionId: string): void {
    this.#gateway?.revoke(sessionId);
    const slot = this.#sessions.get(sessionId);
    if (slot === undefined) return;
    slot.active = false;
    this.#sessions.delete(sessionId);
    slot.starting.clear();
    for (const bridge of slot.bridges.values()) bridge.stop();
    slot.bridges.clear();
  }

  close(): void {
    for (const sessionId of [...this.#sessions.keys()]) this.release(sessionId);
    this.#gateway?.stop();
    this.#gateway = undefined;
  }

  #bridgeEpoch(connectorId: string): number {
    return this.#bridgeEpochs.get(connectorId) ?? 0;
  }

  stopBridges(connectorId: string): void {
    this.#bridgeEpochs.set(connectorId, this.#bridgeEpoch(connectorId) + 1);
    for (const slot of this.#sessions.values()) {
      slot.starting.delete(connectorId);
      slot.bridges.get(connectorId)?.stop();
      slot.bridges.delete(connectorId);
    }
  }

  holdBridges(connectorId: string): () => void {
    this.#stopping.set(connectorId, (this.#stopping.get(connectorId) ?? 0) + 1);
    this.stopBridges(connectorId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.#stopping.get(connectorId) ?? 1) - 1;
      if (left <= 0) this.#stopping.delete(connectorId);
      else this.#stopping.set(connectorId, left);
      this.stopBridges(connectorId);
    };
  }

  async #forward(sessionId: string, connectorId: string, request: Request): Promise<Response> {
    if (connectorId === WORKTREE_CONNECTOR_ID && this.#worktrees !== undefined)
      return handleWorktreeMcp(this.#worktrees.host, sessionId, request);
    const generation = this.#state.generation(connectorId);
    const entry = await this.#state.catalog.get(connectorId);
    if (entry === undefined || !entry.enabled) return new Response("Not found", { status: 404 });
    if (entry.transport.type === "stdio")
      return this.#stdio(sessionId, entry, entry.transport, generation, request);
    const url = entry.transport.url;
    const held = await hold(request);
    const origin = entry.origin;
    const credentialsOf = (c: Credentials): Record<string, string> => ({
      ...(origin !== undefined ? filled(origin.headers, c.env) : {}),
      ...c.headers,
      ...(c.oauth?.tokens !== undefined
        ? { Authorization: `Bearer ${c.oauth.tokens.accessToken}` }
        : {}),
    });
    let credentials = await this.#state.vault.get(entry.id);
    if (this.#state.generation(entry.id) !== generation) {
      return new Response("The connector changed", { status: 502 });
    }
    if (origin !== undefined && filled(origin.headers, credentials.env) === undefined) {
      return new Response("Set this connector's values in Cycle", { status: 401 });
    }
    let response: Response;
    try {
      response = await send(this.#fetch, url, held, credentialsOf(credentials));
      if (response.status === 401 && entry.auth.type === "oauth") {
        await response.body?.cancel().catch(() => undefined);
        if (
          (await this.#signIn.refresh(entry.id, credentials)) &&
          this.#state.generation(entry.id) === generation
        ) {
          credentials = await this.#state.vault.get(entry.id);
          if (this.#state.generation(entry.id) === generation) {
            response = await send(this.#fetch, url, held, credentialsOf(credentials));
          } else {
            response = new Response("Sign in to this connector in Cycle", { status: 401 });
          }
        } else {
          response = new Response("Sign in to this connector in Cycle", { status: 401 });
        }
      }
    } catch {
      if (!held.signal.aborted)
        this.#state.setRuntime(entry.id, generation, { state: "error", reason: "unreachable" });
      return new Response("The connector could not be reached", { status: 502 });
    }
    if (response.status === 401 && origin !== undefined && entry.auth.type === "none") {
      await this.#plugins.needsSignIn(entry.id, generation, serverOf(entry));
    }
    if (response.status === 401 || response.status === 403) {
      this.#state.setRuntime(
        entry.id,
        generation,
        entry.auth.type === "oauth"
          ? { state: "needs_auth" }
          : { state: "error", reason: "auth_failed" },
      );
    } else if (response.status < 500) {
      this.#state.setRuntime(entry.id, generation, undefined);
    }
    return response;
  }

  #startStdio(
    slot: SessionSlot,
    connectorId: string,
    transport: StdioTransport,
    generation: number,
  ): Promise<StdioStartResult> {
    const existing = slot.starting.get(connectorId);
    if (existing !== undefined) return existing;
    if ((this.#stopping.get(connectorId) ?? 0) > 0) {
      return Promise.resolve({
        ok: false,
        status: 502,
        message: "The connector changed while starting",
      });
    }
    const bridgeEpoch = this.#bridgeEpoch(connectorId);
    const pending = (async (): Promise<StdioStartResult> => {
      const credentials = await this.#state.vault.get(connectorId);
      const current = await this.#state.catalog.get(connectorId);
      if (!slot.active) return { ok: false, status: 401, message: "Unauthorized" };
      if (current === undefined || !current.enabled || current.transport.type !== "stdio") {
        return { ok: false, status: 404, message: "Not found" };
      }
      if (
        (this.#stopping.get(connectorId) ?? 0) > 0 ||
        this.#state.generation(connectorId) !== generation ||
        this.#bridgeEpoch(connectorId) !== bridgeEpoch
      ) {
        return { ok: false, status: 502, message: "The connector changed while starting" };
      }
      const env: Record<string, string> = {};
      for (const name of STDIO_ENV_ALLOWLIST) {
        const value = this.#env[name];
        if (value !== undefined) env[name] = value;
      }
      Object.assign(env, credentials.env);
      const cwd = transport.cwd ?? slot.cwd;
      let spawned: ReturnType<Spawn>;
      try {
        spawned = this.#spawn([transport.command, ...transport.args], { cwd, env });
      } catch {
        this.#state.setRuntime(connectorId, generation, { state: "error", reason: "spawn_failed" });
        return { ok: false, status: 502, message: "The connector could not be started" };
      }
      const started = new StdioBridge(spawned, (failed) => {
        if (slot.bridges.get(connectorId) === started) slot.bridges.delete(connectorId);
        if (failed) {
          this.#state.setRuntime(connectorId, generation, {
            state: "error",
            reason: "spawn_failed",
          });
        }
      });
      slot.bridges.set(connectorId, started);
      return { ok: true, bridge: started };
    })().finally(() => {
      if (slot.starting.get(connectorId) === pending) slot.starting.delete(connectorId);
    });
    slot.starting.set(connectorId, pending);
    return pending;
  }

  async #stdio(
    sessionId: string,
    entry: CatalogEntry,
    transport: StdioTransport,
    generation: number,
    request: Request,
  ): Promise<Response> {
    const slot = this.#sessions.get(sessionId);
    if (slot === undefined || !slot.active) return new Response("Unauthorized", { status: 401 });
    let bridge = slot.bridges.get(entry.id);
    if (bridge === undefined) {
      const started = await this.#startStdio(slot, entry.id, transport, generation);
      if (!started.ok) return new Response(started.message, { status: started.status });
      bridge = started.bridge;
    }
    const response = await bridge.handle(request);
    if (response.ok) this.#state.setRuntime(entry.id, generation, undefined);
    return response;
  }
}
