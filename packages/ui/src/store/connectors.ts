import type {
  ConnectorAnswer,
  ConnectorChange,
  ConnectorDraft,
  ConnectorInfo,
  ConnectorProblem,
} from "../api.ts";
import { answered, QueryCache, type StoreKit, upsertById } from "./core.ts";

type Problem = { problem: ConnectorProblem; message?: string };

export class ConnectorsSlice {
  readonly #kit: StoreKit;
  readonly #cache: QueryCache<"connectors">;
  constructor(kit: StoreKit) {
    this.#kit = kit;
    this.#cache = new QueryCache(kit, "connectors");
  }
  has = (loc: string): boolean => this.#cache.has(loc);
  changed(loc: string): void {
    this.#cache.reloadIfRead(loc, () => this.load(loc));
  }
  load = (loc: string): Promise<void> =>
    this.#cache.read(loc, async () => ({ list: await this.#kit.bridge.listConnectors(loc) }));
  async #answer<T extends object>(loc: string, answer: Promise<T>): Promise<T | Problem> {
    const res = await answered(answer);
    if ("connector" in res)
      this.#cache.put(loc, (old) =>
        old?.list ? { list: upsertById(old.list, res.connector as ConnectorInfo) } : undefined,
      );
    return res;
  }
  add = (loc: string, draft: ConnectorDraft): Promise<ConnectorAnswer> =>
    this.#answer(loc, this.#kit.bridge.addConnector(loc, draft));
  update = (loc: string, id: string, change: ConnectorChange): Promise<ConnectorAnswer> =>
    this.#answer(loc, this.#kit.bridge.updateConnector(loc, id, change));
  remove = async (loc: string, id: string): Promise<{ removed: true } | Problem> => {
    const res = await answered(this.#kit.bridge.removeConnector(loc, id));
    if ("removed" in res)
      this.#cache.put(loc, (old) =>
        old?.list ? { list: old.list.filter((c) => c.id !== id) } : undefined,
      );
    return res;
  };
  authorize = (loc: string, id: string): Promise<ConnectorAnswer | { cancelled: true }> =>
    this.#answer(loc, this.#kit.bridge.authorizeConnector(loc, id));
  cancelAuth = (): Promise<void> => this.#kit.bridge.cancelConnectorAuth().catch(() => undefined);
  signOut = (loc: string, id: string): Promise<ConnectorAnswer> =>
    this.#answer(loc, this.#kit.bridge.signOutConnector(loc, id));
}
