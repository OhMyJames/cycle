import { randomBytes, timingSafeEqual } from "node:crypto";

export type Forward = (
  sessionId: string,
  connectorId: string,
  request: Request,
) => Promise<Response>;

type Grant = { sessionId: string; connectors: ReadonlySet<string> };

const plain = (status: number, text: string): Response =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

const decoded = (segment: string): string | undefined => {
  try {
    return decodeURIComponent(segment);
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
    this.#server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: (request) => this.#handle(request),
    });
  }

  static start(forward: Forward): McpGateway {
    return new McpGateway(forward);
  }

  get port(): number {
    return this.#server.port ?? 0;
  }

  endpoint(connectorId: string): string {
    return `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(connectorId)}`;
  }

  grant(sessionId: string, connectorIds: readonly string[]): string {
    this.revoke(sessionId);
    const key = randomBytes(32).toString("base64url");
    this.#grants.set(key, { sessionId, connectors: new Set(connectorIds) });
    return key;
  }

  revoke(sessionId: string): void {
    for (const [key, grant] of this.#grants) {
      if (grant.sessionId === sessionId) this.#grants.delete(key);
    }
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
      const expected = Buffer.from(key);
      if (expected.length === bytes.length && timingSafeEqual(expected, bytes)) return grant;
    }
    return undefined;
  }

  async #handle(request: Request): Promise<Response> {
    const host = request.headers.get("host");
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) {
      return plain(421, "Misdirected request");
    }
    const grant = this.#grantOf(request.headers.get("authorization"));
    if (grant === undefined) return plain(401, "Unauthorized");
    const match = new URL(request.url).pathname.match(/^\/mcp\/([^/]+)$/);
    const connectorId = match?.[1] === undefined ? undefined : decoded(match[1]);
    if (connectorId === undefined || !grant.connectors.has(connectorId)) {
      return plain(404, "Not found");
    }
    try {
      return await this.#forward(grant.sessionId, connectorId, request);
    } catch {
      return plain(502, "The connector could not be reached");
    }
  }
}
