import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Fetch } from "./http-proxy.ts";
import { secureUrl } from "./oauth.ts";
import { filled, requiredBy, serverOf } from "./rules.ts";
import type { ConnectorSignIn } from "./sign-in.ts";
import type { ConnectorState } from "./state.ts";
import type { CatalogEntry, Credentials } from "./store.ts";

const slugFor = (plugin: string, server: string, taken: ReadonlySet<string>): string => {
  const base =
    `${plugin}-${server}`
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28) || "plugin";
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
};

export type PluginServerSpec = {
  pluginId: string;
  pluginName: string;
  enabled: boolean;
  server: string;
  agentName: string;
  url: string;
  headers: Record<string, string>;
};

export class PluginConnectors {
  readonly #state: ConnectorState;
  readonly #signIn: ConnectorSignIn;
  readonly #fetch: Fetch;
  readonly #drop: (entry: CatalogEntry) => Promise<Credentials | undefined>;
  #syncing: Promise<unknown> = Promise.resolve();

  constructor(
    state: ConnectorState,
    signIn: ConnectorSignIn,
    fetch: Fetch,
    drop: (entry: CatalogEntry) => Promise<Credentials | undefined>,
  ) {
    this.#state = state;
    this.#signIn = signIn;
    this.#fetch = fetch;
    this.#drop = drop;
  }

  async sync(
    agentId: string,
    servers: readonly PluginServerSpec[],
  ): Promise<Map<string, Map<string, string>>> {
    const run = this.#syncing.then(() => this.#sync(agentId, servers));
    this.#syncing = run.catch(() => undefined);
    const { made, toRevoke } = await run;
    await Promise.all(toRevoke.map((credentials) => this.#signIn.revoke(credentials)));
    return made;
  }

  async #sync(
    agentId: string,
    servers: readonly PluginServerSpec[],
  ): Promise<{ made: Map<string, Map<string, string>>; toRevoke: Credentials[] }> {
    const all = await this.#state.catalog.list();
    const mine = new Map<string, CatalogEntry>();
    for (const entry of all) {
      if (entry.origin?.agentId === agentId) {
        mine.set(JSON.stringify([entry.origin.pluginId, entry.origin.server]), entry);
      }
    }
    const names = new Set(all.map((entry) => entry.name));
    const made = new Map<string, Map<string, string>>();
    const toRevoke: Credentials[] = [];
    let changed = false;
    const seen = new Set<string>();
    for (const spec of servers) {
      if (secureUrl(spec.url) === undefined) continue;
      const key = JSON.stringify([spec.pluginId, spec.server]);
      if (seen.has(key)) continue;
      seen.add(key);
      const before = mine.get(key);
      mine.delete(key);
      const origin: NonNullable<CatalogEntry["origin"]> = {
        type: "plugin",
        agentId,
        pluginId: spec.pluginId,
        pluginName: spec.pluginName,
        server: spec.server,
        agentName: spec.agentName,
        headers: spec.headers,
      };
      let entry: CatalogEntry;
      if (before === undefined) {
        const name = slugFor(spec.pluginName, spec.server, names);
        names.add(name);
        entry = {
          id: randomUUID(),
          name,
          enabled: spec.enabled,
          transport: { type: "http", url: spec.url },
          auth: { type: "none" },
          createdAt: new Date().toISOString(),
          origin,
        };
        await this.#state.vault.put(entry.id, { headers: {}, env: {} });
        await this.#state.catalog.put(entry);
        changed = true;
        if (spec.enabled) void this.#probe(entry.id);
      } else {
        entry = before;
        await this.#state.serial(before.id, async () => {
          const current = (await this.#state.catalog.get(before.id)) ?? before;
          const moved = current.transport.type !== "http" || current.transport.url !== spec.url;
          entry = {
            ...current,
            enabled: spec.enabled,
            transport: { type: "http", url: spec.url },
            ...(moved ? { auth: { type: "none" as const } } : {}),
            origin,
          };
          if (JSON.stringify(entry) !== JSON.stringify(current)) {
            let releaseDetach: (() => void) | undefined;
            try {
              if (moved) {
                const detached = await this.#signIn.beginDetach(entry.id, () => ({
                  headers: {},
                  env: {},
                }));
                releaseDetach = detached.release;
                if (detached.revoked !== undefined) toRevoke.push(detached.revoked);
              }
              const fresh =
                moved ||
                !isDeepStrictEqual(current.origin?.headers, origin.headers) ||
                (spec.enabled && !current.enabled);
              await this.#state.catalog.put(entry);
              if (fresh) this.renewed(entry);
              changed = true;
            } finally {
              releaseDetach?.();
            }
          }
        });
      }
      let ofPlugin = made.get(spec.pluginId);
      if (ofPlugin === undefined) {
        ofPlugin = new Map();
        made.set(spec.pluginId, ofPlugin);
      }
      ofPlugin.set(spec.server, entry.id);
    }
    for (const gone of mine.values()) {
      const revoked = await this.#drop(gone);
      if (revoked !== undefined) toRevoke.push(revoked);
      changed = true;
    }
    if (changed) this.#state.changed();
    return { made, toRevoke };
  }

  renewed(entry: CatalogEntry): void {
    this.#state.reset(entry.id);
    if (entry.enabled && entry.origin !== undefined) void this.#probe(entry.id);
  }

  needsSignIn(id: string, generation: number, server: string): Promise<void> {
    if (generation !== this.#state.generation(id)) return Promise.resolve();
    const run = this.#syncing.then(() =>
      this.#state.serial(id, async () => {
        if (generation !== this.#state.generation(id)) return;
        const entry = await this.#state.catalog.get(id);
        if (entry?.origin === undefined || entry.auth.type !== "none") return;
        if (serverOf(entry) !== server) return;
        const own =
          requiredBy(entry.origin.headers).length > 0 ||
          Object.keys(entry.origin.headers).some((name) => name.toLowerCase() === "authorization");
        if (own) return;
        await this.#state.catalog.put({ ...entry, auth: { type: "oauth" } });
        this.#state.reset(id);
        this.#state.changed();
      }),
    );
    this.#syncing = run.catch(() => undefined);
    return run;
  }

  async #probe(id: string): Promise<void> {
    const generation = this.#state.generation(id);
    try {
      const entry = await this.#state.catalog.get(id);
      if (entry?.origin === undefined || entry.transport.type !== "http") return;
      const server = serverOf(entry);
      const headers = filled(entry.origin.headers, (await this.#state.vault.get(id)).env);
      if (headers === undefined) return;
      const response = await this.#fetch(entry.transport.url, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "cycle", version: "1" },
          },
        }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401) await this.needsSignIn(id, generation, server);
    } catch {}
  }
}
