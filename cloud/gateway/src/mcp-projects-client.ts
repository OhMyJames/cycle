import { randomUUID } from "node:crypto";
import * as H from "./http.ts";
import { type SigningKey, signJwt } from "./keys.ts";
export function createMcpProjectsClient(deps: {
  baseUrl: string;
  key: SigningKey;
  now: () => number;
  request: (url: string, init?: RequestInit) => Promise<Response>;
}) {
  let inFlight = 0;
  return async (userId: string): Promise<string[]> => {
    if (inFlight >= 32) throw Error("projects unavailable");
    inFlight++;
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        void reader?.cancel().catch(() => {});
        reject(Error("projects unavailable"));
      }, 6000);
    });
    const work = (async () => {
      try {
        const iat = Math.floor(deps.now() / 1000);
        const token = signJwt(deps.key, {
          iss: deps.baseUrl,
          sub: userId,
          aud: "cycle-gateway",
          typ: "cycle_mcp_projects",
          iat,
          exp: iat + 30,
          jti: randomUUID(),
        });
        const res = await deps.request(`${deps.baseUrl}/cycle/mcp-projects`, {
          headers: { authorization: `Bearer ${token}`, accept: "application/json" },
          redirect: "error",
          cache: "no-store",
          credentials: "omit",
          signal: controller.signal,
        });
        if (
          controller.signal.aborted ||
          res.status !== 200 ||
          res.redirected ||
          !res.body ||
          Number(res.headers.get("content-length")) > 65536
        ) {
          void res.body?.cancel().catch(() => {});
          throw Error("projects unavailable");
        }
        reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const { value, done } = await reader.read();
          if (controller.signal.aborted) throw Error("projects unavailable");
          if (done) break;
          size += value.byteLength;
          if (size > 65536) {
            void reader.cancel().catch(() => {});
            throw Error("projects unavailable");
          }
          chunks.push(value);
        }
        const value: unknown = JSON.parse(H.decodeUtf8(Buffer.concat(chunks)));
        if (
          !H.isRecord(value) ||
          !Array.isArray(value.projects) ||
          value.projects.length > 256 ||
          !value.projects.every(
            (p) =>
              typeof p === "string" &&
              p.length > 0 &&
              p.length <= 64 &&
              p.trim() === p &&
              p !== "*" &&
              ![...p].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127),
          )
        )
          throw Error("projects unavailable");
        return [...new Set(value.projects as string[])];
      } finally {
        inFlight--;
      }
    })();
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}
