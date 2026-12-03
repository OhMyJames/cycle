import type { Connector, ConnectorErrorReason } from "@cycle/protocol";
import { RESOURCE_NOT_FOUND, RpcError } from "../errors.ts";
import { requiredBy } from "./rules.ts";
import type { CatalogEntry, ConnectorCatalog, Credentials, CredentialVault } from "./store.ts";

type Runtime = { state: "needs_auth" } | { state: "error"; reason: ConnectorErrorReason };

export class ConnectorState {
  readonly catalog: ConnectorCatalog;
  readonly vault: CredentialVault;
  readonly #runtime = new Map<string, Runtime>();
  readonly #generations = new Map<string, number>();
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #serials = new Map<string, Promise<unknown>>();
  readonly #listeners = new Set<() => void>();

  constructor(catalog: ConnectorCatalog, vault: CredentialVault) {
    this.catalog = catalog;
    this.vault = vault;
  }

  onChanged(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  changed(): void {
    for (const listener of this.#listeners) listener();
  }

  generation(id: string): number {
    return this.#generations.get(id) ?? 0;
  }

  reset(id: string): void {
    this.#runtime.delete(id);
    this.#generations.set(id, this.generation(id) + 1);
  }

  setRuntime(id: string, generation: number, runtime: Runtime | undefined): void {
    if (generation !== this.generation(id)) return;
    const before = JSON.stringify(this.#runtime.get(id));
    if (runtime === undefined) this.#runtime.delete(id);
    else this.#runtime.set(id, runtime);
    if (JSON.stringify(runtime) !== before) this.changed();
  }

  async entry(id: string): Promise<CatalogEntry> {
    const entry = await this.catalog.get(id);
    if (entry === undefined) throw new RpcError(RESOURCE_NOT_FOUND, "No such connector", { id });
    return entry;
  }

  mutate(
    id: string,
    apply: (current: Credentials, entry: CatalogEntry) => Credentials | undefined,
  ): Promise<boolean> {
    const previous = this.#locks.get(id) ?? Promise.resolve();
    const run = previous.then(async () => {
      const entry = await this.catalog.get(id);
      if (entry === undefined) return false;
      const next = apply(await this.vault.get(id), entry);
      if (next === undefined) return false;
      await this.vault.put(id, next);
      return true;
    });
    const settled = run.catch(() => undefined);
    this.#locks.set(id, settled);
    void settled.then(() => {
      if (this.#locks.get(id) === settled) this.#locks.delete(id);
    });
    return run;
  }

  async settled(id: string): Promise<void> {
    await (this.#locks.get(id) ?? Promise.resolve());
  }

  serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#serials.get(id) ?? Promise.resolve();
    const run = previous.then(fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.#serials.set(id, settled);
    void settled.then(() => {
      if (this.#serials.get(id) === settled) this.#serials.delete(id);
    });
    return run;
  }

  async view(entry: CatalogEntry): Promise<Connector> {
    const credentials = await this.vault.get(entry.id);
    const authorized = credentials.oauth?.tokens !== undefined;
    const runtime = this.#runtime.get(entry.id);
    const requires = entry.origin !== undefined ? requiredBy(entry.origin.headers) : [];
    const unfilled = requires.some((name) => credentials.env[name] === undefined);
    const status: Connector["status"] = !entry.enabled
      ? { state: "disabled" }
      : (entry.auth.type === "oauth" && !authorized) || unfilled
        ? { state: "needs_auth" }
        : runtime === undefined
          ? { state: "ready" }
          : runtime.state === "needs_auth"
            ? { state: "needs_auth" }
            : { state: "error", reason: runtime.reason };
    return {
      id: entry.id,
      name: entry.name,
      enabled: entry.enabled,
      transport: entry.transport,
      auth: entry.auth,
      secrets: { headers: Object.keys(credentials.headers), env: Object.keys(credentials.env) },
      authorized,
      status,
      ...(entry.origin !== undefined
        ? {
            origin: {
              type: "plugin" as const,
              agentId: entry.origin.agentId,
              pluginId: entry.origin.pluginId,
              pluginName: entry.origin.pluginName ?? entry.origin.pluginId,
              server: entry.origin.server,
            },
          }
        : {}),
      ...(requires.length > 0 ? { requires } : {}),
    };
  }
}
