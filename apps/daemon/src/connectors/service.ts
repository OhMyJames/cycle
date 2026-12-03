import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { McpServer } from "@agentclientprotocol/sdk/experimental/v2";
import type { Connector, connectorsAdd, connectorsUpdate } from "@cycle/protocol";
import type { z } from "zod";
import { type CycleDb, resolveDb } from "../db.ts";
import type { Fetch } from "./http-proxy.ts";
import { OAuthBroker } from "./oauth.ts";
import { PluginConnectors, type PluginServerSpec } from "./plugin-connectors.ts";
import { applySecrets, checkTransport, invalid, serverOf } from "./rules.ts";
import { ConnectorSignIn } from "./sign-in.ts";
import { ConnectorState } from "./state.ts";
import { bunSpawn, type Spawn } from "./stdio-bridge.ts";
import {
  type CatalogEntry,
  type ConnectorCatalog,
  type Credentials,
  type CredentialVault,
  SqliteConnectorCatalog,
  SqliteCredentialVault,
} from "./store.ts";
import { ConnectorTraffic } from "./traffic.ts";
import type { WorktreeHost } from "./worktree-mcp.ts";

export type { PluginServerSpec } from "./plugin-connectors.ts";
export { STDIO_ENV_ALLOWLIST } from "./traffic.ts";

export const connectorsDir = (dataDir: string): string => join(dataDir, "connectors");

type AddParams = z.infer<typeof connectorsAdd.params>;
type UpdateParams = z.infer<typeof connectorsUpdate.params>;

export type ConnectorServiceOptions = {
  catalog: ConnectorCatalog;
  vault: CredentialVault;
  fetch?: Fetch;
  now?: () => number;
  spawn?: Spawn;
  env?: Record<string, string | undefined>;
};

export class ConnectorService {
  readonly #state: ConnectorState;
  readonly #signIn: ConnectorSignIn;
  readonly #plugins: PluginConnectors;
  readonly #traffic: ConnectorTraffic;

  constructor(options: ConnectorServiceOptions) {
    const fetcher: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#state = new ConnectorState(options.catalog, options.vault);
    this.#signIn = new ConnectorSignIn(
      this.#state,
      new OAuthBroker({
        fetch: fetcher,
        ...(options.now !== undefined ? { now: options.now } : {}),
      }),
    );
    this.#plugins = new PluginConnectors(this.#state, this.#signIn, fetcher, (entry) =>
      this.#dropLocal(entry),
    );
    this.#traffic = new ConnectorTraffic({
      state: this.#state,
      signIn: this.#signIn,
      plugins: this.#plugins,
      fetch: fetcher,
      spawn: options.spawn ?? bunSpawn,
      env: options.env ?? process.env,
    });
  }

  static async load(
    dbOrDataDir: CycleDb | string,
    options: Omit<ConnectorServiceOptions, "catalog" | "vault"> = {},
  ) {
    const { db } = resolveDb(dbOrDataDir);
    return new ConnectorService({
      ...options,
      catalog: new SqliteConnectorCatalog(db),
      vault: new SqliteCredentialVault(db),
    });
  }

  onChanged(listener: () => void): () => void {
    return this.#state.onChanged(listener);
  }

  async list(): Promise<Connector[]> {
    return Promise.all((await this.#state.catalog.list()).map((entry) => this.#state.view(entry)));
  }

  async #nameFree(name: string, except?: string): Promise<void> {
    const taken = (await this.#state.catalog.list()).some(
      (e) => e.name === name && e.id !== except,
    );
    if (taken) throw invalid("Another connector has that name", "name_taken", { name });
  }

  async add(params: AddParams): Promise<Connector> {
    checkTransport(params.transport, params.auth);
    await this.#nameFree(params.name);
    const entry: CatalogEntry = {
      id: randomUUID(),
      name: params.name,
      enabled: params.enabled ?? true,
      transport: params.transport,
      auth: params.auth,
      createdAt: new Date().toISOString(),
    };
    const credentials = applySecrets({ headers: {}, env: {} }, params.secrets);
    await this.#state.vault.put(entry.id, credentials);
    await this.#state.catalog.put(entry);
    this.#state.changed();
    return this.#state.view(entry);
  }

  async update(params: UpdateParams): Promise<Connector> {
    const { entry, revoked } = await this.#state.serial(params.id, async () => {
      const before = await this.#state.entry(params.id);
      if (
        before.origin !== undefined &&
        (params.name !== undefined ||
          params.enabled !== undefined ||
          params.transport !== undefined ||
          params.auth !== undefined ||
          params.secrets?.headers !== undefined)
      ) {
        throw invalid("This connector is a plugin's: only its values can be set", "managed");
      }
      const nextEntry: CatalogEntry = {
        ...before,
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
        ...(params.transport !== undefined ? { transport: params.transport } : {}),
        ...(params.auth !== undefined ? { auth: params.auth } : {}),
      };
      checkTransport(nextEntry.transport, nextEntry.auth);
      if (params.name !== undefined) await this.#nameFree(params.name, nextEntry.id);
      applySecrets({ headers: {}, env: {} }, params.secrets);
      const sameServer = serverOf(before) === serverOf(nextEntry);
      const stopStdio =
        (before.transport.type === "stdio" || nextEntry.transport.type === "stdio") &&
        (!sameServer || params.secrets?.env !== undefined || !nextEntry.enabled);
      const releaseBridges = stopStdio ? this.#traffic.holdBridges(nextEntry.id) : undefined;
      let releaseDetach: (() => void) | undefined;
      let detached: Credentials | undefined;
      try {
        if (!sameServer) {
          ({ revoked: detached, release: releaseDetach } = await this.#signIn.beginDetach(
            nextEntry.id,
            (current) => {
              const next = applySecrets(current, params.secrets);
              const { oauth: _gone, ...rest } = next;
              return rest;
            },
          ));
        } else if (params.secrets !== undefined) {
          await this.#state.mutate(nextEntry.id, (current) =>
            applySecrets(current, params.secrets),
          );
        }
        if (JSON.stringify(nextEntry) !== JSON.stringify(before)) {
          await this.#state.catalog.put(nextEntry);
        }
        const secretsChanged =
          nextEntry.transport.type === "stdio"
            ? params.secrets?.env !== undefined
            : params.secrets !== undefined;
        const fresh =
          !sameServer ||
          params.auth !== undefined ||
          secretsChanged ||
          (nextEntry.enabled && !before.enabled);
        if (fresh && nextEntry.origin !== undefined) this.#plugins.renewed(nextEntry);
        else if (fresh) this.#state.reset(nextEntry.id);
      } finally {
        releaseDetach?.();
        releaseBridges?.();
      }
      this.#state.changed();
      return { entry: nextEntry, revoked: detached };
    });
    await this.#signIn.revoke(revoked);
    return this.#state.view((await this.#state.catalog.get(entry.id)) ?? entry);
  }

  async remove(id: string): Promise<void> {
    const revoked = await this.#state.serial(id, async () => {
      const entry = await this.#state.entry(id);
      if (entry.origin !== undefined) {
        throw invalid("This connector is removed with its plugin", "managed");
      }
      return this.#dropLocked(entry);
    });
    this.#state.changed();
    await this.#signIn.revoke(revoked);
  }

  #dropLocal(entry: CatalogEntry): Promise<Credentials | undefined> {
    return this.#state.serial(entry.id, () => this.#dropLocked(entry));
  }

  async #dropLocked(entry: CatalogEntry): Promise<Credentials | undefined> {
    const id = entry.id;
    const releaseBridges = this.#traffic.holdBridges(id);
    let releaseDetach: (() => void) | undefined;
    try {
      const detached = await this.#signIn.beginDetach(id);
      releaseDetach = detached.release;
      await this.#state.catalog.remove(entry.id);
      await this.#state.settled(id);
      await this.#state.vault.remove(entry.id);
      this.#state.reset(id);
      return detached.revoked;
    } finally {
      releaseDetach?.();
      releaseBridges();
    }
  }

  syncPlugins(
    agentId: string,
    servers: readonly PluginServerSpec[],
  ): Promise<Map<string, Map<string, string>>> {
    return this.#plugins.sync(agentId, servers);
  }

  authStart(
    id: string,
    redirectUri: string,
  ): Promise<{ flowId: string; authorizationUrl: string }> {
    return this.#signIn.start(id, redirectUri);
  }

  authFinish(params: {
    flowId: string;
    code?: string | undefined;
    state?: string | undefined;
    error?: string | undefined;
  }): Promise<Connector> {
    return this.#signIn.finish(params);
  }

  authClear(id: string): Promise<Connector> {
    return this.#signIn.clear(id);
  }

  serversFor(
    sessionId: string,
    cwd: string,
    taken: ReadonlySet<string>,
    agentId?: string,
  ): Promise<McpServer[]> {
    return this.#traffic.serversFor(sessionId, cwd, taken, agentId);
  }

  useWorktrees(host: WorktreeHost, agents: Iterable<string>): void {
    this.#traffic.useWorktrees(host, agents);
  }

  release(sessionId: string): void {
    this.#traffic.release(sessionId);
  }

  close(): void {
    this.#traffic.close();
  }
}
