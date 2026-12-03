import { randomBytes, timingSafeEqual } from "node:crypto";

export type Forward = (sid: string, cid: string, req: Request) => Promise<Response>;
type Grant = { sessionId: string; connectors: ReadonlySet<string> };

const plain = (status: number, text: string) =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
const decoded = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
};

export class McpGateway {
  readonly #server: ReturnType<typeof Bun.serve>;
  readonly #grants = new Map<string, Grant>();
  readonly #forward: Forward;

  private constructor(forward: Forward) {
    this.#forward = forward;
    const opts = { hostname: "127.0.0.1", port: 0, idleTimeout: 0 };
    this.#server = Bun.serve({ ...opts, fetch: (req) => this.#handle(req) });
  }

  static start = (forward: Forward): McpGateway => new McpGateway(forward);
  get port(): number {
    return this.#server.port ?? 0;
  }
  endpoint = (cid: string): string =>
    `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(cid)}`;

  grant(sessionId: string, connectorIds: readonly string[]): string {
    this.revoke(sessionId);
    const key = randomBytes(32).toString("base64url");
    this.#grants.set(key, { sessionId, connectors: new Set(connectorIds) });
    return key;
  }

  revoke(sessionId: string): void {
    for (const [k, g] of this.#grants) if (g.sessionId === sessionId) this.#grants.delete(k);
  }

  stop(): void {
    this.#grants.clear();
    void this.#server.stop(true);
  }

  #grantOf(header: string | null): Grant | undefined {
    const given = header?.match(/^Bearer (\S+)$/)?.[1];
    if (given === undefined) return undefined;
    const bytes = Buffer.from(given);
    for (const [key, grant] of this.#grants) {
      const exp = Buffer.from(key);
      if (exp.length === bytes.length && timingSafeEqual(exp, bytes)) return grant;
    }
    return undefined;
  }

  async #handle(req: Request): Promise<Response> {
    const host = req.headers.get("host");
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`)
      return plain(421, "Misdirected request");
    const grant = this.#grantOf(req.headers.get("authorization"));
    if (grant === undefined) return plain(401, "Unauthorized");
    const match = new URL(req.url).pathname.match(/^\/mcp\/([^/]+)$/);
    const cid = match?.[1] === undefined ? undefined : decoded(match[1]);
    if (cid === undefined || !grant.connectors.has(cid)) return plain(404, "Not found");
    try {
      return await this.#forward(grant.sessionId, cid, req);
    } catch {
      return plain(502, "The connector could not be reached");
    }
  }
}
