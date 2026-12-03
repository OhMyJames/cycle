import type { PluginFailure, PluginInfo } from "../api.ts";
import type { ConnectorsSlice } from "./connectors.ts";
import { answered, QueryCache, type StoreKit } from "./core.ts";
import { pluginsKey } from "./state.ts";

export class PluginsSlice {
  readonly #kit: StoreKit;
  readonly #cache: QueryCache<"plugins">;
  readonly #connectors: ConnectorsSlice;
  constructor(kit: StoreKit, connectors: ConnectorsSlice) {
    this.#kit = kit;
    this.#cache = new QueryCache(kit, "plugins");
    this.#connectors = connectors;
  }
  changed(loc: string, agentId: string): void {
    this.#cache.reloadIfRead(pluginsKey(loc, agentId), () => this.load(loc, agentId));
  }
  load = (loc: string, agentId: string): Promise<void> =>
    this.#cache.read(pluginsKey(loc, agentId), async () => {
      const { sources, plugins } = await this.#kit.bridge.listPlugins(loc, agentId);
      return { sources, list: plugins };
    });
  available = (
    loc: string,
    query: { agentId: string; sourceId?: string; query?: string; cursor?: string; limit?: number },
  ): Promise<{ plugins: PluginInfo[]; nextCursor?: string | undefined; total: number }> =>
    this.#kit.bridge.availablePlugins(loc, query);
  async #act<T extends object>(
    loc: string,
    agentId: string,
    req: Promise<T>,
  ): Promise<T | PluginFailure> {
    const res = await answered(req);
    if (!("problem" in res)) {
      await this.load(loc, agentId);
      if (this.#connectors.has(loc)) await this.#connectors.load(loc);
    }
    return res;
  }
  install = (loc: string, agentId: string, id: string) =>
    this.#act(loc, agentId, this.#kit.bridge.installPlugin(loc, agentId, id));
  uninstall = (loc: string, agentId: string, id: string) =>
    this.#act(loc, agentId, this.#kit.bridge.uninstallPlugin(loc, agentId, id));
  update = (loc: string, agentId: string, id: string) =>
    this.#act(loc, agentId, this.#kit.bridge.updatePlugin(loc, agentId, id));
  setEnabled = (loc: string, agentId: string, id: string, enabled: boolean) =>
    this.#act(loc, agentId, this.#kit.bridge.setPluginEnabled(loc, agentId, id, enabled));
  addSource = (loc: string, agentId: string, location: string) =>
    this.#act(loc, agentId, this.#kit.bridge.addPluginSource(loc, agentId, location));
  removeSource = (loc: string, agentId: string, id: string) =>
    this.#act(loc, agentId, this.#kit.bridge.removePluginSource(loc, agentId, id));
  refreshSources = (loc: string, agentId: string) =>
    this.#act(loc, agentId, this.#kit.bridge.refreshPluginSources(loc, agentId));
}
