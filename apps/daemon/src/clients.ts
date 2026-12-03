import { errorText, type Logger } from "./logger.ts";
import type { ClientConn } from "./session.ts";

export class Clients {
  readonly #conns = new Set<ClientConn>();
  readonly #failed = new WeakSet<ClientConn>();
  readonly #log: Logger;

  constructor(log: Logger) {
    this.#log = log;
  }

  get size(): number {
    return this.#conns.size;
  }

  add(conn: ClientConn): void {
    this.#conns.add(conn);
  }

  delete(conn: ClientConn): void {
    this.#conns.delete(conn);
  }

  broadcast(method: string, params: unknown): void {
    for (const conn of this.#conns) {
      if (conn.executor === true) continue;
      this.tell(conn, method, params);
    }
  }

  broadcastUpdate(method: string, params: unknown): void {
    for (const conn of this.#conns) if (conn.updateNotify) this.tell(conn, method, params);
  }

  tellOne(connectionId: string, method: string, params: unknown): void {
    for (const conn of this.#conns) if (conn.id === connectionId) this.tell(conn, method, params);
  }

  tell(conn: ClientConn, method: string, params: unknown): void {
    conn.notify(method, params).catch((error: unknown) => {
      if (this.#failed.has(conn)) return;
      this.#failed.add(conn);
      this.#log.warn("notify_failed", { conn: conn.id, method, error: errorText(error) });
    });
  }
}
