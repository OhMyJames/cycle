import type {
  BuiltinBundle,
  PluginProvider,
  ProviderPlugin,
  ProviderServer,
  ProviderSnapshot,
  ProviderSource,
} from "@cycle/harness";
import * as P from "@cycle/protocol";
import { HOST_EXTENSIONS_MARKETPLACE, type HostExtensionBundle } from "./builtin-plugins.ts";
import type { ConnectorService, PluginServerSpec } from "./connectors/service.ts";
import type { CycleDb } from "./db.ts";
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
const SNAPSHOT_NS = "plugin_snapshots";

type View = { sources: P.PluginSource[]; installed: P.Plugin[]; available: P.Plugin[] };
type CachedSnapshot = { at: number; snapshot: ProviderSnapshot };

const failure = (error: unknown): RpcError => {
  if (error instanceof RpcError) return error;
  const given = (error as { reason?: unknown; detail?: unknown } | null) ?? {};
  const parsed = P.PluginFailureReasonSchema.safeParse(given.reason);
  const reason: P.PluginFailureReason = parsed.success ? parsed.data : "failed";
  const detail = typeof given.detail === "string" && given.detail ? { detail: given.detail } : {};
  return new RpcError(P.CycleErrorCode.PluginFailed, "The agent's plugins could not do that", {
    reason,
    ...detail,
  });
};

export class PluginService {
  readonly #db: CycleDb | undefined;
  readonly #providers: ReadonlyMap<string, PluginProvider>;
  readonly #connectors: ConnectorService;
  readonly #onChanged: (agentId: string) => void;
  readonly #now: () => number;
  readonly #builtin: BuiltinBundle | undefined;
  readonly #extensions: HostExtensionBundle | undefined;
  readonly #warn: ((agentId: string, error: unknown) => void) | undefined;
  readonly #builtins = new Map<string, Promise<void>>();
  readonly #session: BuiltinBundle | undefined;
  readonly #snapshots = new Map<string, CachedSnapshot>();
  readonly #views = new Map<string, { at: number; view: Promise<View> }>();
  readonly #refreshing = new Set<string>();
  readonly #syncedAt = new Map<string, number>();
  readonly #queues = new Map<string, Promise<unknown>>();
  #sharedConnectorIds = new Map<string, Map<string, string>>();

  constructor(opts: {
    db?: CycleDb;
    providers: ReadonlyMap<string, PluginProvider>;
    connectors: ConnectorService;
    onChanged: (agentId: string) => void;
    now?: () => number;
    builtin?: BuiltinBundle;
    session?: BuiltinBundle;
    extensions?: HostExtensionBundle;
    warn?: (agentId: string, error: unknown) => void;
  }) {
    this.#db = opts.db;
    this.#builtin = opts.builtin;
    this.#session = opts.session;
    this.#extensions = opts.extensions;
    this.#warn = opts.warn;
    this.#providers = opts.providers;
    this.#connectors = opts.connectors;
    this.#onChanged = opts.onChanged;
    this.#now = opts.now ?? Date.now;
    for (const r of this.#db?.hostList(SNAPSHOT_NS) ?? []) {
      if (!this.#providers.has(r.key)) continue;
      try {
        const p = JSON.parse(r.valueJson) as CachedSnapshot;
        const s = p?.snapshot;
        if (
          typeof p?.at === "number" &&
          Array.isArray(s?.sources) &&
          Array.isArray(s?.installed) &&
          Array.isArray(s?.available)
        )
          this.#snapshots.set(r.key, p);
      } catch {}
    }
  }

  agents = (): string[] => [...this.#providers.keys()];
  hasSessionPlugins = (): boolean =>
    (this.#session?.plugins.length ?? 0) > 0 || (this.#extensions?.plugins.length ?? 0) > 0;

  async syncExtensions(): Promise<void> {
    if (!this.#extensions?.servers.length) return;
    this.#sharedConnectorIds = await this.#connectors.syncPlugins(
      "cycle",
      this.#extensions.servers,
    );
  }

  #provider(agentId: string): PluginProvider {
    const p = this.#providers.get(agentId);
    if (!p) throw new RpcError(RESOURCE_NOT_FOUND, "This agent has no plugins", { agentId });
    return p;
  }

  #saveSnapshot(agentId: string, snapshot: ProviderSnapshot, at = this.#now()): void {
    const entry: CachedSnapshot = { at, snapshot };
    this.#snapshots.set(agentId, entry);
    this.#db?.hostSet(SNAPSHOT_NS, agentId, JSON.stringify(entry));
  }

  #invalidate(agentId: string): void {
    this.#views.delete(agentId);
    this.#snapshots.delete(agentId);
    this.#db?.hostDelete(SNAPSHOT_NS, agentId);
  }

  async #sync(agentId: string, installed: readonly ProviderPlugin[]) {
    const specs: PluginServerSpec[] = [];
    for (const pl of installed) {
      if (this.#extensions && pl.sourceId === HOST_EXTENSIONS_MARKETPLACE) continue;
      for (const sv of pl.servers ?? []) {
        if (!sv.http) continue;
        specs.push({
          pluginId: pl.id,
          pluginName: pl.name,
          enabled: pl.enabled === true,
          server: sv.name,
          agentName: sv.agentName,
          url: sv.http.url,
          headers: sv.http.headers,
        });
      }
    }
    const made = await this.#connectors.syncPlugins(agentId, specs);
    for (const [id, map] of this.#sharedConnectorIds) if (!made.has(id)) made.set(id, map);
    return made;
  }

  ensureBuiltin(agentId: string): Promise<void> {
    const bundles = [this.#builtin, this.#extensions].filter(
      (b): b is BuiltinBundle => b !== undefined,
    );
    const provider = this.#providers.get(agentId);
    if (!bundles.length || !provider?.ensureBuiltin) return Promise.resolve();
    const held = this.#builtins.get(agentId);
    if (held) return held;
    const run = this.#change(agentId, async (p) => {
      for (const b of bundles) await p.ensureBuiltin?.(b);
    }).catch((e) => {
      this.#builtins.delete(agentId);
      this.#warn?.(agentId, e);
    });
    this.#builtins.set(agentId, run);
    return run;
  }

  ensureBuiltins = (): Promise<void> =>
    Promise.all(this.agents().map((id) => this.ensureBuiltin(id))).then(() => undefined);

  async beforeAgentStarts(agentId: string, withinMs = 3_000): Promise<void> {
    const provider = this.#providers.get(agentId);
    if (!provider) return;
    const built = this.ensureBuiltin(agentId);
    const held = this.#views.get(agentId) ?? this.#snapshots.get(agentId);
    const fresh = Math.max(
      held?.at ?? Number.NEGATIVE_INFINITY,
      this.#syncedAt.get(agentId) ?? Number.NEGATIVE_INFINITY,
    );
    if (this.#now() - fresh < SNAPSHOT_MS) return;
    const run = (async () => {
      await built;
      if (provider.hasServers !== false) await this.#sync(agentId, await provider.installed());
      this.#syncedAt.set(agentId, this.#now());
    })().catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      run,
      new Promise<void>((r) => {
        timer = setTimeout(r, withinMs);
      }),
    ]);
    clearTimeout(timer);
  }

  sessionPlugins(names: readonly string[]): P.SessionPluginLoad[] {
    return names.map((name) => {
      for (const b of [this.#session, this.#extensions]) {
        const pl = b?.plugins.find((p) => p.name === name);
        if (b && pl) return { name, dir: pl.dir, marketplace: b.marketplace };
      }
      throw new RpcError(INVALID_PARAMS, `This daemon has no session plugin named ${name}`, {
        reason: "unknown_plugin",
        name,
      });
    });
  }

  sessionLoadsFor(names?: readonly string[]): P.SessionPluginLoad[] {
    const explicit = names ? this.sessionPlugins(names) : [];
    if (!this.#extensions) return explicit;
    const seen = new Set(explicit.map((p) => p.name));
    const mp = this.#extensions.marketplace;
    const shared = this.#extensions.plugins
      .filter((p) => !seen.has(p.name))
      .map((p) => ({ name: p.name, dir: p.dir, marketplace: mp }));
    return [...explicit, ...shared];
  }

  async prepareSession(agentId: string): Promise<void> {
    if (this.#extensions) await this.ensureBuiltin(agentId);
    const [bundle, provider] = [this.#session, this.#providers.get(agentId)];
    const ensure = provider?.ensureSession?.bind(provider);
    if (!bundle || !ensure) return;
    const run = (this.#queues.get(agentId) ?? Promise.resolve())
      .then(() => ensure(bundle))
      .catch((e: unknown) => {
        throw failure(e);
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

  #hidden = (id: string): boolean => {
    const m = this.#session?.marketplace;
    return m !== undefined && (id === m || id.endsWith(`@${m}`));
  };

  #refuseHidden(id: string | undefined): void {
    if (id !== undefined && this.#hidden(id))
      throw new RpcError(RESOURCE_NOT_FOUND, "No such plugin", { id });
  }

  #shipped(pl: { id: string; name: string }): BuiltinBundle["plugins"][number] | undefined {
    for (const b of [this.#builtin, this.#extensions]) {
      const hit = b?.plugins.find(
        (p) => pl.id === p.name || pl.id === `${p.name}@${b.marketplace}`,
      );
      if (hit) return hit;
    }
    return undefined;
  }

  async #toView(agentId: string, raw: ProviderSnapshot): Promise<View> {
    const shown = (p: ProviderPlugin) => !this.#hidden(p.id) && !this.#hidden(p.sourceId);
    const snap: ProviderSnapshot = {
      sources: raw.sources.filter((s) => !this.#hidden(s.id)),
      installed: raw.installed.filter(shown),
      available: raw.available.filter(shown),
    };
    const made = await this.#sync(agentId, snap.installed);
    this.#syncedAt.set(agentId, this.#now());
    const view = (pl: ProviderPlugin): P.Plugin => {
      const { servers, ...rest } = pl;
      const sh = this.#shipped(pl);
      const builtin = sh ? { builtin: true as const, ...(sh.icon ? { icon: sh.icon } : {}) } : {};
      if (!servers) return { ...rest, ...builtin, agentId };
      const mapped = servers.map((sv) => {
        const cid = made.get(pl.id)?.get(sv.name);
        return cid
          ? { name: sv.name, by: "cycle" as const, connectorId: cid }
          : { name: sv.name, by: "agent" as const };
      });
      return { ...rest, ...builtin, agentId, servers: mapped };
    };
    const order = new Map(snap.sources.map((s, at) => [s.id, at]));
    return {
      sources: snap.sources.map((s) => ({ ...s, agentId })),
      installed: snap.installed.map(view).sort((a, b) => a.name.localeCompare(b.name)),
      available: snap.available.map(view).sort((a, b) => {
        const d = (order.get(a.sourceId) ?? 0) - (order.get(b.sourceId) ?? 0);
        return d !== 0 ? d : a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
      }),
    };
  }

  async #fetchView(agentId: string): Promise<View> {
    let raw: ProviderSnapshot;
    try {
      raw = await this.#provider(agentId).snapshot();
    } catch (e) {
      throw failure(e);
    }
    this.#saveSnapshot(agentId, raw);
    return this.#toView(agentId, raw);
  }

  #refreshBg(agentId: string): void {
    const p = this.#providers.get(agentId);
    if (this.#refreshing.has(agentId) || this.#queues.has(agentId) || !p || p.hasServers === false)
      return;
    this.#refreshing.add(agentId);
    const prevJson = JSON.stringify(this.#snapshots.get(agentId)?.snapshot);
    void p
      .snapshot()
      .then(async (next) => {
        if (this.#queues.has(agentId)) return;
        const at = this.#now();
        this.#saveSnapshot(agentId, next, at);
        const view = this.#toView(agentId, next);
        this.#views.set(agentId, { at, view });
        await view;
        if (JSON.stringify(next) !== prevJson) this.#onChanged(agentId);
      })
      .catch(() => undefined)
      .finally(() => this.#refreshing.delete(agentId));
  }

  #view(agentId: string): Promise<View> {
    this.#provider(agentId);
    const held = this.#views.get(agentId);
    if (held && this.#now() - held.at < SNAPSHOT_MS) return held.view;
    const persisted = this.#snapshots.get(agentId);
    if (persisted) {
      const view = this.#toView(agentId, persisted.snapshot);
      this.#views.set(agentId, { at: persisted.at, view });
      if (this.#now() - persisted.at >= SNAPSHOT_MS) this.#refreshBg(agentId);
      return view;
    }
    const view = this.#fetchView(agentId);
    const entry = { at: this.#now(), view };
    this.#views.set(agentId, entry);
    view.catch(() => {
      if (this.#views.get(agentId) === entry) this.#views.delete(agentId);
    });
    return view;
  }

  #change<T>(
    agentId: string,
    run: (p: PluginProvider) => Promise<T>,
    patchSnap?: (s: ProviderSnapshot) => ProviderSnapshot | undefined,
  ): Promise<T> {
    const provider = this.#provider(agentId);
    const prev = this.#queues.get(agentId) ?? Promise.resolve();
    let patched = false;
    const res = prev.then(async () => {
      try {
        const out = await run(provider);
        const nextSnap = patchSnap
          ? patchSnap(this.#snapshots.get(agentId)?.snapshot as ProviderSnapshot)
          : undefined;
        if (this.#snapshots.has(agentId) && nextSnap) {
          patched = true;
          const at = this.#now();
          this.#saveSnapshot(agentId, nextSnap, at);
          const view = this.#toView(agentId, nextSnap);
          this.#views.set(agentId, { at, view });
          await view;
        } else {
          this.#invalidate(agentId);
        }
        return out;
      } catch (e) {
        this.#invalidate(agentId);
        throw failure(e);
      }
    });
    const again = () =>
      patched || provider.hasServers === false
        ? undefined
        : this.#view(agentId).catch(() => undefined);
    const settled = res.then(again, again);
    this.#queues.set(agentId, settled);
    void settled.then(() => {
      if (this.#queues.get(agentId) === settled) this.#queues.delete(agentId);
      this.#onChanged(agentId);
    });
    return res;
  }

  async #installed(agentId: string, id: string): Promise<P.Plugin> {
    const pl = (await this.#view(agentId)).installed.find((p) => p.id === id);
    if (!pl) throw new RpcError(RESOURCE_NOT_FOUND, "No such plugin", { id });
    return pl;
  }

  list = async (agentId: string): Promise<{ sources: P.PluginSource[]; plugins: P.Plugin[] }> => {
    const v = await this.#view(agentId);
    return { sources: v.sources, plugins: v.installed };
  };

  async available(p: {
    agentId: string;
    sourceId?: string | undefined;
    query?: string | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  }) {
    const view = await this.#view(p.agentId);
    const q = p.query?.trim().toLowerCase() ?? "";
    const found = view.available.filter(
      (x) =>
        (p.sourceId === undefined || x.sourceId === p.sourceId) &&
        (!q ||
          x.name.toLowerCase().includes(q) ||
          (x.description?.toLowerCase().includes(q) ?? false)),
    );
    const parsed = Number.parseInt(p.cursor ?? "0", 10);
    const from = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
    const to = from + (p.limit ?? P.PLUGINS_PAGE_DEFAULT);
    return {
      plugins: found.slice(from, to),
      ...(to < found.length ? { nextCursor: String(to) } : {}),
      total: found.length,
    };
  }

  async install(agentId: string, id: string): Promise<P.Plugin> {
    this.#refuseHidden(id);
    await this.#change(agentId, (p) => p.install(id));
    return this.#installed(agentId, id);
  }

  async uninstall(agentId: string, id: string): Promise<void> {
    this.#refuseHidden(id);
    if (
      (await this.#view(agentId).catch(() => undefined))?.installed.find((p) => p.id === id)
        ?.builtin
    ) {
      const detail = "A plugin that comes with Cycle can be turned off, not uninstalled";
      throw new RpcError(P.CycleErrorCode.PluginFailed, "The agent's plugins could not do that", {
        reason: "failed",
        detail,
      });
    }
    await this.#change(
      agentId,
      (p) => p.uninstall(id),
      (s) => ({
        sources: s.sources,
        installed: s.installed.filter((p) => p.id !== id),
        available: s.available.map((p) =>
          p.id === id ? { ...p, installed: false, enabled: undefined } : p,
        ),
      }),
    );
  }

  async update(agentId: string, id: string): Promise<{ plugin: P.Plugin; updated: boolean }> {
    this.#refuseHidden(id);
    const { updated } = await this.#change(agentId, (p) => p.update(id));
    return { plugin: await this.#installed(agentId, id), updated };
  }

  async setEnabled(agentId: string, id: string, enabled: boolean): Promise<P.Plugin> {
    this.#refuseHidden(id);
    await this.#change(
      agentId,
      (p) => p.setEnabled(id, enabled),
      (s) => {
        if (!s.installed.some((p) => p.id === id)) return undefined;
        const flip = (p: ProviderPlugin): ProviderPlugin => (p.id === id ? { ...p, enabled } : p);
        return {
          sources: s.sources,
          installed: s.installed.map(flip),
          available: s.available.map(flip),
        };
      },
    );
    return this.#installed(agentId, id);
  }

  async addSource(agentId: string, location: string): Promise<P.PluginSource> {
    const id = await this.#change(agentId, (p) => p.addSource(location));
    const src = (await this.#view(agentId)).sources.find((s) => s.id === id);
    if (!src) throw new RpcError(RESOURCE_NOT_FOUND, "No such source", { id });
    return src;
  }

  async removeSource(agentId: string, id: string): Promise<void> {
    this.#refuseHidden(id);
    await this.#change(agentId, (p) => p.removeSource(id));
    this.#builtins.delete(agentId);
  }

  async refreshSource(agentId: string, id?: string): Promise<void> {
    this.#refuseHidden(id);
    await this.#change(agentId, (p) => p.refreshSource(id));
  }
}
