// Each location's vault (docs/protocol.md §6 "环境"): the keys of its `secrets.env`. Only names are read; a value is on
// its way to the daemon when it is set and nothing here keeps one.
import type { VaultAnswer } from "../api.ts";
import { answered, readInto, type StoreKit } from "./core.ts";

const sorted = (keys: readonly string[]): string[] => [...keys].sort();

export class VaultSlice {
  readonly #kit: StoreKit;

  constructor(kit: StoreKit) {
    this.#kit = kit;
  }

  /** Reads the location's keys into the state; why it could not is kept there too. */
  load = (locationId: string): Promise<void> =>
    readInto(this.#kit, "vault", locationId, async () => ({
      keys: sorted(await this.#kit.bridge.listVault(locationId)),
    }));

  /** Adds the key or replaces its value. */
  set = async (locationId: string, key: string, value: string): Promise<VaultAnswer> => {
    const answer = await answered(this.#kit.bridge.setVaultItem(locationId, key, value));
    if ("done" in answer)
      this.#kit.set((s) => {
        const keys = s.vault[locationId]?.keys;
        if (keys === undefined || keys.includes(key)) return {};
        return { vault: { ...s.vault, [locationId]: { keys: sorted([...keys, key]) } } };
      });
    return answer;
  };

  /** Removes the key and its value. The page has asked the person first. */
  remove = async (locationId: string, key: string): Promise<VaultAnswer> => {
    const answer = await answered(this.#kit.bridge.removeVaultItem(locationId, key));
    if ("done" in answer)
      this.#kit.set((s) => {
        const keys = s.vault[locationId]?.keys;
        if (keys === undefined) return {};
        return { vault: { ...s.vault, [locationId]: { keys: keys.filter((k) => k !== key) } } };
      });
    return answer;
  };
}
