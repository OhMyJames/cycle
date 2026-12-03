import type { VaultAnswer } from "../api.ts";
import { answered, QueryCache, type StoreKit } from "./core.ts";

const sorted = (keys: readonly string[]): string[] => [...keys].sort();

export class VaultSlice {
  readonly #kit: StoreKit;
  readonly #cache: QueryCache<"vault">;
  constructor(kit: StoreKit) {
    this.#kit = kit;
    this.#cache = new QueryCache(kit, "vault");
  }
  load = (loc: string): Promise<void> =>
    this.#cache.read(loc, async () => ({ keys: sorted(await this.#kit.bridge.listVault(loc)) }));
  set = async (loc: string, key: string, value: string): Promise<VaultAnswer> => {
    const res = await answered(this.#kit.bridge.setVaultItem(loc, key, value));
    if ("done" in res)
      this.#cache.put(loc, (old) =>
        old?.keys && !old.keys.includes(key) ? { keys: sorted([...old.keys, key]) } : undefined,
      );
    return res;
  };
  remove = async (loc: string, key: string): Promise<VaultAnswer> => {
    const res = await answered(this.#kit.bridge.removeVaultItem(loc, key));
    if ("done" in res)
      this.#cache.put(loc, (old) =>
        old?.keys ? { keys: old.keys.filter((k) => k !== key) } : undefined,
      );
    return res;
  };
}
