import { readFileSync } from "node:fs";

/** The recorded `/v1/models` answer (2026-10-19, tokens and upstream key ids redacted). */
export const MODELS_FIXTURE: unknown = JSON.parse(
  readFileSync(new URL("./fixtures/models.2026-10-19.json", import.meta.url), "utf8"),
);

export interface MockPortal {
  readonly url: string;
  /** The accepted bearer token (`cyc_gw_...`). */
  readonly token: string;
  /** The requests it got: `METHOD /path`. */
  readonly calls: string[];
  stop(): void;
}

/** A minimal local stand-in for `cloud/gateway`'s `GET /v1/models` endpoint. */
export function mockPortal(options: { token?: string; models?: unknown } = {}): MockPortal {
  const token = options.token ?? `cyc_gw_${crypto.randomUUID()}`;
  const models = options.models ?? MODELS_FIXTURE;
  const calls: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
      calls.push(`${request.method} ${pathname}`);
      const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      const err = (status: number, message: string) =>
        Response.json({ error: { message, type: "mock" } }, { status });
      if (bearer !== token) return err(401, "bad gateway token");
      if (request.method === "GET" && pathname === "/v1/models") return Response.json(models);
      return err(404, "not found");
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    token,
    calls,
    stop: () => void server.stop(true),
  };
}
