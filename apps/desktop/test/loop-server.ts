// A stand-in for the gateway's `POST /loop/rpc` endpoint: answers JSON-RPC requests over HTTP and remembers what it
// was asked, including the Authorization header (CYC-595).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { LoopGateway } from "../src/main/loop.ts";

export type Asked = {
  method: string;
  params: Record<string, unknown> | undefined;
};
export type RestAsked = {
  method: string;
  path: string;
  body: unknown;
};
export type RestAnswer = {
  status: number;
  body?: unknown;
  rawBody?: string;
};
export type Answer =
  | { result: unknown }
  | { error: { code: number; data?: { reason?: string } } }
  | { httpStatus: number; body?: unknown };

export type FakeLoopServer = {
  /** Base gateway URL (issuer), e.g. `http://127.0.0.1:<port>/gateway`. */
  url: string;
  /** Ready-to-use `LoopGateway` pointing at this stand-in server. */
  gateway: LoopGateway;
  asked: Asked[];
  restAsked: RestAsked[];
  authHeaders: (string | undefined)[];
  close: () => Promise<void>;
};

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

export const fakeLoop = async (
  answer: (asked: Asked, authHeader: string | undefined) => Answer | Promise<Answer>,
  options: {
    token?: string;
    basePath?: string;
    rest?: (asked: RestAsked, authHeader: string | undefined) => RestAnswer | Promise<RestAnswer>;
  } = {},
): Promise<FakeLoopServer> => {
  const asked: Asked[] = [];
  const restAsked: RestAsked[] = [];
  const authHeaders: (string | undefined)[] = [];
  const basePath = options.basePath ?? "/gateway";
  const expectedPath = `${basePath}/loop/rpc`;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const authHeader =
        typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
      if (options.rest && req.url?.startsWith(`${basePath}/v1/`)) {
        const raw = await readBody(req);
        let parsedBody: unknown;
        if (raw.length > 0) {
          try {
            parsedBody = JSON.parse(raw);
          } catch {
            parsedBody = raw;
          }
        }
        const restOne: RestAsked = {
          method: req.method ?? "GET",
          path: req.url.slice(basePath.length),
          body: parsedBody,
        };
        restAsked.push(restOne);
        authHeaders.push(authHeader);
        const reply = await options.rest(restOne, authHeader);
        res.writeHead(reply.status, { "content-type": "application/json" });
        if (reply.rawBody !== undefined) res.end(reply.rawBody);
        else res.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
        return;
      }
      if (req.method !== "POST" || req.url !== expectedPath) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      const raw = await readBody(req);
      const request = JSON.parse(raw) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
      };
      const one: Asked = { method: request.method, params: request.params };
      asked.push(one);
      authHeaders.push(authHeader);
      const reply = await answer(one, authHeader);
      if ("httpStatus" in reply) {
        res.writeHead(reply.httpStatus, { "content-type": "application/json" });
        res.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const url = `http://127.0.0.1:${port}${basePath}`;
  const token = options.token ?? "test-access-token";
  const gateway: LoopGateway = {
    status: () => ({ open: true, state: "signed-in" }),
    client: () => ({ issuer: url }),
    tokenFor: async (expectedIssuer) => {
      if (expectedIssuer.replace(/\/+$/, "") !== url) throw new Error("issuer mismatch");
      return token;
    },
    renewNow: async () => ({}),
  };
  return {
    url,
    gateway,
    asked,
    restAsked,
    authHeaders,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
};
