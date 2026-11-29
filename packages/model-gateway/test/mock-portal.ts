import { readFileSync } from "node:fs";

/** The recorded `/v1/models` answer (2026-10-19, tokens and upstream key ids redacted). */
export const MODELS_FIXTURE: unknown = JSON.parse(
  readFileSync(new URL("./fixtures/models.2026-10-19.json", import.meta.url), "utf8"),
);

interface Minted {
  id: number;
  token: string;
  label: string;
  revoked: boolean;
}

export interface MockPortal {
  readonly url: string;
  /** Every token the mock has minted, the secret included (tests only). */
  readonly tokens: Minted[];
  /** The requests it got: `METHOD /path`. */
  readonly calls: string[];
  /** Seed a token that belongs to somebody else's label, as another environment would hold. */
  seed(label: string): Minted;
  stop(): void;
}

/** A local stand-in for llm-portal: the five endpoints, one SSO token, tokens in memory. */
export function mockPortal(options: { sso?: string; models?: unknown } = {}): MockPortal {
  const sso = options.sso ?? "sso-token";
  const models = options.models ?? MODELS_FIXTURE;
  const tokens: Minted[] = [];
  const calls: string[] = [];
  let next = 1;
  const mint = (label: string): Minted => {
    const one = { id: next++, token: `vk-${crypto.randomUUID()}`, label, revoked: false };
    tokens.push(one);
    return one;
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url);
      calls.push(`${request.method} ${pathname}`);
      if (pathname === "/health") return new Response("ok");
      const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      const err = (status: number, message: string) =>
        Response.json({ error: { message, type: "mock" } }, { status });
      if (request.method === "POST" && pathname === "/v1/tokens") {
        if (bearer !== sso) return err(401, "bad sso token");
        const body: unknown = await request.json();
        const label = typeof body === "object" && body !== null ? Reflect.get(body, "label") : "";
        const one = mint(typeof label === "string" ? label : "");
        return Response.json({ id: one.id, token: one.token, label: one.label });
      }
      const holder = tokens.find((t) => t.token === bearer && !t.revoked);
      if (!holder) return err(401, "bad virtual key");
      if (request.method === "GET" && pathname === "/v1/tokens") {
        return Response.json({
          tokens: tokens.map((t) => ({
            id: t.id,
            label: t.label,
            created_at: "2026-11-28T00:00:00Z",
            ...(t.revoked ? { revoked_at: "2026-11-28T01:00:00Z" } : {}),
          })),
        });
      }
      const match = /^\/v1\/tokens\/(\d+)$/.exec(pathname);
      if (request.method === "DELETE" && match) {
        const target = tokens.find((t) => t.id === Number(match[1]));
        if (!target) return err(404, "no such token");
        target.revoked = true;
        return Response.json({});
      }
      if (request.method === "GET" && pathname === "/v1/models") return Response.json(models);
      return err(404, "not found");
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    tokens,
    calls,
    seed: mint,
    stop: () => void server.stop(true),
  };
}
