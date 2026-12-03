// Each location's connectors: the page shows what went wrong itself, next to what it was about.
import type {
  ConnectorAnswer,
  ConnectorChange,
  ConnectorDraft,
  ConnectorInfo,
  ConnectorProblem,
} from "../api.ts";
import { answered, readInto, reloadIfRead, type StoreKit, upsertById } from "./core.ts";

type Problem = { problem: ConnectorProblem; message?: string };

export class ConnectorsSlice {
  readonly #kit: StoreKit;

  constructor(kit: StoreKit) {
    this.#kit = kit;
  }

  changed(locationId: string): void {
    reloadIfRead(this.#kit, "connectors", locationId, () => this.load(locationId));
  }

  load = (locationId: string): Promise<void> =>
    readInto(this.#kit, "connectors", locationId, async () => ({
      list: await this.#kit.bridge.listConnectors(locationId),
    }));

  #updateList(locationId: string, fn: (list: ConnectorInfo[]) => ConnectorInfo[]): void {
    this.#kit.set((s) => {
      const list = s.connectors[locationId]?.list;
      return list === undefined
        ? {}
        : { connectors: { ...s.connectors, [locationId]: { list: fn(list) } } };
    });
  }

  async #answer<T extends object>(locationId: string, answer: Promise<T>): Promise<T | Problem> {
    const result = await answered(answer);
    if ("connector" in result)
      this.#updateList(locationId, (list) => upsertById(list, result.connector as ConnectorInfo));
    return result;
  }

  add = (locationId: string, draft: ConnectorDraft): Promise<ConnectorAnswer> =>
    this.#answer(locationId, this.#kit.bridge.addConnector(locationId, draft));

  update = (locationId: string, id: string, change: ConnectorChange): Promise<ConnectorAnswer> =>
    this.#answer(locationId, this.#kit.bridge.updateConnector(locationId, id, change));

  remove = async (locationId: string, id: string): Promise<{ removed: true } | Problem> => {
    const answer = await answered(this.#kit.bridge.removeConnector(locationId, id));
    if ("removed" in answer)
      this.#updateList(locationId, (list) => list.filter((c) => c.id !== id));
    return answer;
  };

  authorize = (locationId: string, id: string): Promise<ConnectorAnswer | { cancelled: true }> =>
    this.#answer(locationId, this.#kit.bridge.authorizeConnector(locationId, id));

  cancelAuth = (): Promise<void> => this.#kit.bridge.cancelConnectorAuth().catch(() => undefined);

  signOut = (locationId: string, id: string): Promise<ConnectorAnswer> =>
    this.#answer(locationId, this.#kit.bridge.signOutConnector(locationId, id));
}
