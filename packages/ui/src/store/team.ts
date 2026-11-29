// Each location's team (company) models (docs/protocol.md §10 "团队模型"): what the daemon says, never a key. The page
// reads it when shown; a `team` event (here or elsewhere) reads it again, and the menus of the agents with it.
import type { TeamStatus } from "../api.ts";
import { messageOf, type StoreKit } from "./core.ts";

export class TeamSlice {
  readonly #kit: StoreKit;

  constructor(kit: StoreKit) {
    this.#kit = kit;
  }

  /** A change there or elsewhere: read again if the page asked about it. */
  changed(locationId: string): void {
    if (this.#kit.state().team[locationId] !== undefined) void this.load(locationId);
  }

  #put(
    locationId: string,
    change: { status?: TeamStatus; error?: string; busy?: "refresh" | "reconnect" },
  ) {
    // What was read before stays on screen under an error: it is still the last that is known.
    this.#kit.set((s) => ({
      team: { ...s.team, [locationId]: { ...s.team[locationId], ...change } },
    }));
  }

  load = async (locationId: string): Promise<void> => {
    try {
      const status = await this.#kit.bridge.teamModelsStatus(locationId);
      this.#kit.set((s) => {
        const { busy } = s.team[locationId] ?? {};
        return { team: { ...s.team, [locationId]: { status, ...(busy ? { busy } : {}) } } };
      });
    } catch (error) {
      this.#put(locationId, { error: messageOf(error) });
    }
  };

  refresh = (locationId: string): Promise<void> =>
    this.#act(locationId, "refresh", () => this.#kit.bridge.refreshTeamModels(locationId));

  reconnect = (locationId: string): Promise<void> =>
    this.#act(locationId, "reconnect", () => this.#kit.bridge.reconnectTeamModels(locationId));

  async #act(
    locationId: string,
    busy: "refresh" | "reconnect",
    run: () => Promise<TeamStatus>,
  ): Promise<void> {
    if (this.#kit.state().team[locationId]?.busy !== undefined) return;
    this.#put(locationId, { busy });
    try {
      const status = await run();
      this.#kit.set((s) => ({ team: { ...s.team, [locationId]: { status } } }));
    } catch (error) {
      this.#kit.set((s) => {
        const { busy: _done, ...rest } = s.team[locationId] ?? {};
        return { team: { ...s.team, [locationId]: { ...rest, error: messageOf(error) } } };
      });
    }
  }
}
