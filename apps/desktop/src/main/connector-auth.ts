import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { allowedEndpoint } from "@cycle/oidc";

export type OpenBrowser = (url: string) => Promise<void>;

export type Callback = { code?: string; state?: string; error?: string };

export type AuthOutcome<T> =
  | { kind: "done"; value: T }
  | { kind: "cancelled" }
  | { kind: "refused" };

export const openableAuthorizationUrl = (url: string): boolean => allowedEndpoint(url);

const PAGE = `<!doctype html><meta charset="utf-8"><title>Cycle</title><p>You can close this tab and go back to Cycle.</p>`;

const DENIED = "access_denied";

export const authorizeInBrowser = async <T>(options: {
  start: (redirectUri: string) => Promise<{ flowId: string; authorizationUrl: string }>;
  finish: (params: { flowId: string } & Callback) => Promise<T>;
  open: OpenBrowser;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<AuthOutcome<T>> => {
  let deliver: (callback: Callback) => void = () => {};
  const arrived = new Promise<Callback>((resolve) => {
    deliver = resolve;
  });
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method !== "GET" || url.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }
    const field = (name: string) => url.searchParams.get(name) ?? undefined;
    const code = field("code");
    const state = field("state");
    const error = field("error");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
    deliver({
      ...(code !== undefined ? { code } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(error !== undefined ? { error } : {}),
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    if (options.signal.aborted) return { kind: "cancelled" };
    const stopped = new Promise<"stopped">((resolve) => {
      timer = setTimeout(() => resolve("stopped"), options.timeoutMs ?? 10 * 60_000);
      onAbort = () => resolve("stopped");
      options.signal.addEventListener("abort", onAbort, { once: true });
    });
    const { flowId, authorizationUrl } = await options.start(`http://127.0.0.1:${port}/callback`);
    if (options.signal.aborted) {
      await options.finish({ flowId, error: DENIED }).catch(() => undefined);
      return { kind: "cancelled" };
    }
    if (!openableAuthorizationUrl(authorizationUrl))
      throw new Error("The daemon gave a sign-in address that is not a web page");
    await options.open(authorizationUrl);
    const callback = await Promise.race([arrived, stopped]);
    if (callback === "stopped") return { kind: "cancelled" };
    if (callback.error !== undefined) {
      await options.finish({ flowId, error: callback.error }).catch(() => undefined);
      return callback.error === DENIED ? { kind: "cancelled" } : { kind: "refused" };
    }
    return { kind: "done", value: await options.finish({ flowId, ...callback }) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) options.signal.removeEventListener("abort", onAbort);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};
