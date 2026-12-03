import type { TeamStatus } from "../api.ts";
import { messageOf, QueryCache, type StoreKit } from "./core.ts";

export class TeamSlice {
  readonly #kit: StoreKit;
  readonly #cache: QueryCache<"team">;
  constructor(kit: StoreKit) {
    this.#kit = kit;
    this.#cache = new QueryCache(kit, "team");
  }
  changed(loc: string): void {
    this.#cache.reloadIfRead(loc, () => this.load(loc));
  }
  load = (loc: string): Promise<void> =>
    this.#cache.read(loc, async (old) => ({
      status: await this.#kit.bridge.teamModelsStatus(loc),
      ...(old?.busy ? { busy: old.busy } : {}),
    }));
  refresh = (loc: string): Promise<void> =>
    this.#act(loc, "refresh", () => this.#kit.bridge.refreshTeamModels(loc));
  reconnect = (loc: string): Promise<void> =>
    this.#act(loc, "reconnect", () => this.#kit.bridge.reconnectTeamModels(loc));
  async #act(
    loc: string,
    busy: "refresh" | "reconnect",
    run: () => Promise<TeamStatus>,
  ): Promise<void> {
    if (this.#cache.get(loc)?.busy !== undefined) return;
    this.#cache.put(loc, (old) => ({ ...old, busy }));
    try {
      const status = await run();
      this.#cache.put(loc, () => ({ status }));
    } catch (error) {
      this.#cache.put(loc, (old) => {
        const { busy: _done, ...rest } = old ?? {};
        return { ...rest, error: messageOf(error) };
      });
    }
  }
}
