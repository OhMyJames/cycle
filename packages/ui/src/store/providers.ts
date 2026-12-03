// Each location's model providers (docs/protocol.md §10 "自带模型"): the page shows what went wrong itself, next to what
// it was about. A key is only ever on its way to the daemon: nothing here keeps one.
import type {
  ProviderAnswer,
  ProviderDraft,
  ProviderInfo,
  ProviderModel,
  ProviderProblem,
} from "../api.ts";
import { answered, readInto, reloadIfRead, type StoreKit, upsertById } from "./core.ts";

type Problem = { problem: ProviderProblem; message?: string };

export class ProvidersSlice {
  readonly #kit: StoreKit;
  readonly #reloadAgents: (locationId: string) => Promise<void>;

  constructor(kit: StoreKit, reloadAgents: (locationId: string) => Promise<void>) {
    this.#kit = kit;
    this.#reloadAgents = reloadAgents;
  }

  changed(locationId: string): void {
    reloadIfRead(this.#kit, "providers", locationId, () => this.load(locationId));
    void this.#reloadAgents(locationId);
  }

  load = (locationId: string): Promise<void> =>
    readInto(this.#kit, "providers", locationId, async () => ({
      read: await this.#kit.bridge.listProviders(locationId),
    }));

  #updateProviders(locationId: string, fn: (list: ProviderInfo[]) => ProviderInfo[]): void {
    this.#kit.set((s) => {
      const read = s.providers[locationId]?.read;
      return read === undefined
        ? {}
        : {
            providers: {
              ...s.providers,
              [locationId]: { read: { ...read, providers: fn(read.providers) } },
            },
          };
    });
  }

  catalog = (locationId: string, kind: string): Promise<{ models: ProviderModel[] } | Problem> =>
    answered(this.#kit.bridge.providerCatalog(locationId, kind).then((models) => ({ models })));

  save = async (locationId: string, draft: ProviderDraft): Promise<ProviderAnswer> => {
    const answer = await answered(this.#kit.bridge.saveProvider(locationId, draft));
    if ("provider" in answer)
      this.#updateProviders(locationId, (list) => upsertById(list, answer.provider));
    return answer;
  };

  remove = async (locationId: string, id: string): Promise<{ removed: true } | Problem> => {
    const answer = await answered(this.#kit.bridge.removeProvider(locationId, id));
    if ("removed" in answer)
      this.#updateProviders(locationId, (list) => list.filter((p) => p.id !== id));
    return answer;
  };
}
