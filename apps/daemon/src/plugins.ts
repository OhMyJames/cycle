import type {
  BuiltinBundle,
  PluginProvider,
  ProviderPlugin,
  ProviderServer,
  ProviderSnapshot,
  ProviderSource,
} from "@cycle/harness";
import {
  CycleErrorCode,
  PLUGINS_PAGE_DEFAULT,
  type Plugin,
  type PluginFailureReason,
  PluginFailureReasonSchema,
  type PluginSource,
  type SessionPluginLoad,
} from "@cycle/protocol";
import type { ConnectorService, PluginServerSpec } from "./connectors/service.ts";
import { INVALID_PARAMS, RESOURCE_NOT_FOUND, RpcError } from "./errors.ts";

export type {
  BuiltinBundle,
  PluginProvider,
  ProviderPlugin,
  ProviderServer,
  ProviderSnapshot,
  ProviderSource,
};

const SNAPSHOT_MS = 60_000;

type View = { sources: PluginSource[]; installed: Plugin[]; available: Plugin[] };

const failure = (error: unknown): RpcError => {
  if (error instanceof RpcError) return error;
  const given = (error as { reason?: unknown; detail?: unknown } | null) ?? {};
  const parsed = PluginFailureReasonSchema.safeParse(given.reason);
  const reason: PluginFailureReason = parsed.success ? parsed.data : "failed";
  const detail = typeof given.detail === "string" && given.detail !== "" ? given.detail : undefined;
  return new RpcError(CycleErrorCode.PluginFailed, "The agent's plugins could not do that", {
    reason,
    ...(detail !== undefined ? { detail } : {}),
  });
};

export class PluginService {
  readonly #providers: ReadonlyMap<string, PluginProvider>;
  readonly #connectors: ConnectorService;
  readonly #onChanged: (agentId: string) => void;
  readonly #now: () => number;
  readonly #builtin: BuiltinBundle | undefined;
  readonly #warn: ((agentId: string, error: unknown) => void) | undefined;
  readonly #builtins = new Map<string, Promise<void>>();
  readonly #session: BuiltinBundle | undefined;
  readonly #views = new Map<string, { at: number; view: Promise<View> }>();
  readonly #syncedAt = new Map<string, number>();
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(options: {
    providers: ReadonlyMap<string, PluginProvider>;
    connectors: ConnectorService;
    onChanged: (agentId: string) => void;
    now?: () => number;
    builtin?: BuiltinBundle;
    session?: BuiltinBundle;
    warn?: (agentId: string, error: unknown) => void;
  }) {
    this.#builtin = options.builtin;
    this.#session = options.session;
    this.#warn = options.warn;
    this.#providers = options.providers;
    this.#connectors = options.connectors;
    this.#onChanged = options.onChanged;
    this.#now = options.now ?? Date.now;
  }

  agents(): string[] {
    return [...this.#providers.keys()];
  }

  #provider(agentId: string): PluginProvider {
    const provider = this.#providers.get(agentId);
    if (provider === undefined) {
      throw new RpcError(RESOURCE_NOT_FOUND, "This agent has no plugins", { agentId });
    }
    return provider;
  }

  #sync(agentId: string, installed: readonly ProviderPlugin[]) {
    const specs: PluginServerSpec[] = [];
    for (const plugin of installed) {
      for (const server of plugin.servers ?? []) {
        if (server.http === undefined) continue;
        specs.push({
          pluginId: plugin.id,
          pluginName: plugin.name,
          enabled: plugin.enabled === true,
          server: server.name,
          agentName: server.agentName,
          url: server.http.url,
          headers: server.http.headers,
        });
      }
    }
    return this.#connectors.syncPlugins(agentId, specs);
  }

  ensureBuiltin(agentId: string): Promise<void> {
    const bundle = this.#builtin;
    const provider = this.#providers.get(agentId);
    if (bundle === undefined || provider?.ensureBuiltin === undefined) return Promise.resolve();
    const held = this.#builtins.get(agentId);
    if (held !== undefined) return held;
    const run = this.#change(agentId, (p) => p.ensureBuiltin?.(bundle) ?? Promise.resolve()).catch(
      (error) => {
        this.#builtins.delete(agentId);
        this.#warn?.(agentId, error);
      },
    );
    this.#builtins.set(agentId, run);
    return run;
  }

  ensureBuiltins(): Promise<void> {
    return Promise.all(this.agents().map((agentId) => this.ensureBuiltin(agentId))).then(
      () => undefined,
    );
  }

  async beforeAgentStarts(agentId: string, withinMs = 3_000): Promise<void> {
    const provider = this.#providers.get(agentId);
    if (provider === undefined) return;
    const built = this.ensureBuiltin(agentId);
    const held = this.#views.get(agentId);
    const fresh = Math.max(
      held?.at ?? Number.NEGATIVE_INFINITY,
      this.#syncedAt.get(agentId) ?? Number.NEGATIVE_INFINITY,
    );
    if (this.#now() - fresh < SNAPSHOT_MS) return;
    const run = (async () => {
      await built;
      if (provider.hasServers === false) {
        this.#syncedAt.set(agentId, this.#now());
        return;
      }
      const installed = await provider.installed();
      await this.#sync(agentId, installed);
      this.#syncedAt.set(agentId, this.#now());
    })().catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      run,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, withinMs);
      }),
    ]);
    clearTimeout(timer);
  }

  sessionPlugins(names: readonly string[]): SessionPluginLoad[] {
    const bundle = this.#session;
    return names.map((name) => {
      const plugin = bundle?.plugins.find((p) => p.name === name);
      if (bundle === undefined || plugin === undefined)
        throw new RpcError(INVALID_PARAMS, `This daemon has no session plugin named ${name}`, {
          reason: "unknown_plugin",
          name,
        });
      return { name, dir: plugin.dir, marketplace: bundle.marketplace };
    });
  }

  hasSessionPlugins(): boolean {
    return (this.#session?.plugins.length ?? 0) > 0;
  }

  prepareSession(agentId: string): Promise<void> {
    const bundle = this.#session;
    const provider = this.#providers.get(agentId);
    const ensure = provider?.ensureSession?.bind(provider);
    if (bundle === undefined || ensure === undefined) return Promise.resolve();
    const previous = this.#queues.get(agentId) ?? Promise.resolve();
    const run = previous
      .then(() => ensure(bundle))
      .catch((error: unknown) => {
        throw failure(error);
      });
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(agentId, settled);
    void settled.then(() => {
      if (this.#queues.get(agentId) === settled) this.#queues.delete(agentId);
    });
    return run;
  }

  #hidden(id: string): boolean {
    const marketplace = this.#session?.marketplace;
    return marketplace !== undefined && (id === marketplace || id.endsWith(`@${marketplace}`));
  }

  #refuseHidden(id: string | undefined): void {
    if (id !== undefined && this.#hidden(id))
      throw new RpcError(RESOURCE_NOT_FOUND, "No such plugin", { id });
  }

  #shipped(plugin: { id: string; name: string }): BuiltinBundle["plugins"][number] | undefined {
    const bundle = this.#builtin;
    return bundle?.plugins.find(
      (p) => plugin.id === p.name || plugin.id === `${p.name}@${bundle.marketplace}`,
    );
  }

  async #load(agentId: string): Promise<View> {
    let snapshot: ProviderSnapshot;
    try {
      snapshot = await this.#provider(agentId).snapshot();
    } catch (error) {
      throw failure(error);
    }
    const shown = (plugin: ProviderPlugin) =>
      !this.#hidden(plugin.id) && !this.#hidden(plugin.sourceId);
    snapshot = {
      sources: snapshot.sources.filter((source) => !this.#hidden(source.id)),
      installed: snapshot.installed.filter(shown),
      available: snapshot.available.filter(shown),
    };
    const made = await this.#sync(agentId, snapshot.installed);
    const view = (plugin: ProviderPlugin): Plugin => {
      const { servers, ...rest } = plugin;
      const shipped = this.#shipped(plugin);
      const builtin =
        shipped !== undefined
          ? {
              builtin: true as const,
              ...(shipped.icon !== undefined ? { icon: shipped.icon } : {}),
            }
          : {};
      if (servers === undefined) return { ...rest, ...builtin, agentId };
      return {
        ...rest,
        ...builtin,
        agentId,
        servers: servers.map((server) => {
          const connectorId = made.get(plugin.id)?.get(server.name);
          return connectorId !== undefined
            ? { name: server.name, by: "cycle" as const, connectorId }
            : { name: server.name, by: "agent" as const };
        }),
      };
    };
    const order = new Map(snapshot.sources.map((source, at) => [source.id, at]));
    const available = snapshot.available.map(view).sort((a, b) => {
      const bySource = (order.get(a.sourceId) ?? 0) - (order.get(b.sourceId) ?? 0);
      return bySource !== 0 ? bySource : a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
    });
    return {
      sources: snapshot.sources.map((source) => ({ ...source, agentId })),
      installed: snapshot.installed.map(view).sort((a, b) => a.name.localeCompare(b.name)),
      available,
    };
  }

  #view(agentId: string): Promise<View> {
    const held = this.#views.get(agentId);
    if (held !== undefined && this.#now() - held.at < SNAPSHOT_MS) return held.view;
    const view = this.#load(agentId);
    const entry = { at: this.#now(), view };
    this.#views.set(agentId, entry);
    view.catch(() => {
      if (this.#views.get(agentId) === entry) this.#views.delete(agentId);
    });
    return view;
  }

  #change<T>(agentId: string, run: (provider: PluginProvider) => Promise<T>): Promise<T> {
    const provider = this.#provider(agentId);
    const previous = this.#queues.get(agentId) ?? Promise.resolve();
    const result = previous.then(async () => {
      try {
        return await run(provider);
      } catch (error) {
        throw failure(error);
      } finally {
        this.#views.delete(agentId);
      }
    });
    const again =
      provider.hasServers === false
        ? () => undefined
        : () => this.#view(agentId).catch(() => undefined);
    const settled = result.then(again, again);
    this.#queues.set(agentId, settled);
    void settled.then(() => {
      if (this.#queues.get(agentId) === settled) this.#queues.delete(agentId);
    });
    void settled.then(() => this.#onChanged(agentId));
    return result;
  }

  async #installed(agentId: string, id: string): Promise<Plugin> {
    const plugin = (await this.#view(agentId)).installed.find((p) => p.id === id);
    if (plugin === undefined) throw new RpcError(RESOURCE_NOT_FOUND, "No such plugin", { id });
    return plugin;
  }

  async list(agentId: string): Promise<{ sources: PluginSource[]; plugins: Plugin[] }> {
    const view = await this.#view(agentId);
    return { sources: view.sources, plugins: view.installed };
  }

  async available(params: {
    agentId: string;
    sourceId?: string | undefined;
    query?: string | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  }): Promise<{ plugins: Plugin[]; nextCursor?: string; total: number }> {
    const view = await this.#view(params.agentId);
    const query = params.query?.trim().toLowerCase() ?? "";
    const found = view.available.filter(
      (plugin) =>
        (params.sourceId === undefined || plugin.sourceId === params.sourceId) &&
        (query === "" ||
          plugin.name.toLowerCase().includes(query) ||
          (plugin.description?.toLowerCase().includes(query) ?? false)),
    );
    const parsed = Number.parseInt(params.cursor ?? "0", 10);
    const from = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
    const to = from + (params.limit ?? PLUGINS_PAGE_DEFAULT);
    return {
      plugins: found.slice(from, to),
      ...(to < found.length ? { nextCursor: String(to) } : {}),
      total: found.length,
    };
  }

  async install(agentId: string, id: string): Promise<Plugin> {
    this.#refuseHidden(id);
    await this.#change(agentId, (provider) => provider.install(id));
    return this.#installed(agentId, id);
  }

  async uninstall(agentId: string, id: string): Promise<void> {
    this.#refuseHidden(id);
    const known = (await this.#view(agentId).catch(() => undefined))?.installed.find(
      (plugin) => plugin.id === id,
    );
    if (known?.builtin === true) {
      throw new RpcError(CycleErrorCode.PluginFailed, "The agent's plugins could not do that", {
        reason: "failed",
        detail: "A plugin that comes with Cycle can be turned off, not uninstalled",
      });
    }
    await this.#change(agentId, (provider) => provider.uninstall(id));
    await this.#view(agentId).catch(() => undefined);
  }

  async update(agentId: string, id: string): Promise<{ plugin: Plugin; updated: boolean }> {
    this.#refuseHidden(id);
    const { updated } = await this.#change(agentId, (provider) => provider.update(id));
    return { plugin: await this.#installed(agentId, id), updated };
  }

  async setEnabled(agentId: string, id: string, enabled: boolean): Promise<Plugin> {
    this.#refuseHidden(id);
    await this.#change(agentId, (provider) => provider.setEnabled(id, enabled));
    return this.#installed(agentId, id);
  }

  async addSource(agentId: string, location: string): Promise<PluginSource> {
    const id = await this.#change(agentId, (provider) => provider.addSource(location));
    const source = (await this.#view(agentId)).sources.find((s) => s.id === id);
    if (source === undefined) throw new RpcError(RESOURCE_NOT_FOUND, "No such source", { id });
    return source;
  }

  async removeSource(agentId: string, id: string): Promise<void> {
    this.#refuseHidden(id);
    await this.#change(agentId, (provider) => provider.removeSource(id));
    this.#builtins.delete(agentId);
  }

  async refreshSource(agentId: string, id?: string): Promise<void> {
    this.#refuseHidden(id);
    await this.#change(agentId, (provider) => provider.refreshSource(id));
  }
}
