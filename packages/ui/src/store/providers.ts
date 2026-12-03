import type { ProviderAnswer, ProviderDraft, ProviderModel, ProviderProblem } from "../api.ts";
import { answered, QueryCache, type StoreKit, upsertById } from "./core.ts";

type Problem = { problem: ProviderProblem; message?: string };

export class ProvidersSlice {
  readonly #kit: StoreKit;
  readonly #cache: QueryCache<"providers">;
  readonly #reloadAgents: (locationId: string) => Promise<void>;
  constructor(kit: StoreKit, reloadAgents: (locationId: string) => Promise<void>) {
    this.#kit = kit;
    this.#cache = new QueryCache(kit, "providers");
    this.#reloadAgents = reloadAgents;
  }
  changed(loc: string): void {
    this.#cache.reloadIfRead(loc, () => this.load(loc));
    void this.#reloadAgents(loc);
  }
  load = (loc: string): Promise<void> =>
    this.#cache.read(loc, async () => ({ read: await this.#kit.bridge.listProviders(loc) }));
  catalog = (loc: string, kind: string): Promise<{ models: ProviderModel[] } | Problem> =>
    answered(this.#kit.bridge.providerCatalog(loc, kind).then((models) => ({ models })));
  save = async (loc: string, draft: ProviderDraft): Promise<ProviderAnswer> => {
    const res = await answered(this.#kit.bridge.saveProvider(loc, draft));
    if ("provider" in res)
      this.#cache.put(loc, (old) =>
        old?.read
          ? { read: { ...old.read, providers: upsertById(old.read.providers, res.provider) } }
          : undefined,
      );
    return res;
  };
  remove = async (loc: string, id: string): Promise<{ removed: true } | Problem> => {
    const res = await answered(this.#kit.bridge.removeProvider(loc, id));
    if ("removed" in res)
      this.#cache.put(loc, (old) =>
        old?.read
          ? { read: { ...old.read, providers: old.read.providers.filter((p) => p.id !== id) } }
          : undefined,
      );
    return res;
  };
}
