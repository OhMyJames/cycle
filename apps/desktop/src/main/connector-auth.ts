import { createServer } from "node:http";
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
const opt = <K extends string>(k: K, v: string | null) =>
  v !== null ? ({ [k]: v } as { [P in K]: string }) : ({} as Record<never, never>);

export const authorizeInBrowser = async <T>(o: {
  start: (redirectUri: string) => Promise<{ flowId: string; authorizationUrl: string }>;
  finish: (params: { flowId: string } & Callback) => Promise<T>;
  open: OpenBrowser;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<AuthOutcome<T>> => {
  let deliver: (cb: Callback) => void = () => {};
  const arrived = new Promise<Callback>((r) => {
    deliver = r;
  });
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || u.pathname !== "/callback") return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
    const q = u.searchParams;
    deliver({
      ...opt("code", q.get("code")),
      ...opt("state", q.get("state")),
      ...opt("error", q.get("error")),
    });
  });
  await new Promise<void>((r, j) => server.once("error", j).listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    if (o.signal.aborted) return { kind: "cancelled" };
    const stopped = new Promise<"stopped">((r) => {
      onAbort = () => r("stopped");
      timer = setTimeout(onAbort, o.timeoutMs ?? 600_000);
      o.signal.addEventListener("abort", onAbort, { once: true });
    });
    const { flowId, authorizationUrl } = await o.start(`http://127.0.0.1:${port}/callback`);
    if (o.signal.aborted) {
      await o.finish({ flowId, error: DENIED }).catch(() => undefined);
      return { kind: "cancelled" };
    }
    if (!openableAuthorizationUrl(authorizationUrl))
      throw new Error("The daemon gave a sign-in address that is not a web page");
    await o.open(authorizationUrl);
    const cb = await Promise.race([arrived, stopped]);
    if (cb === "stopped") return { kind: "cancelled" };
    if (cb.error !== undefined) {
      await o.finish({ flowId, error: cb.error }).catch(() => undefined);
      return cb.error === DENIED ? { kind: "cancelled" } : { kind: "refused" };
    }
    return { kind: "done", value: await o.finish({ flowId, ...cb }) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) o.signal.removeEventListener("abort", onAbort);
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
};
