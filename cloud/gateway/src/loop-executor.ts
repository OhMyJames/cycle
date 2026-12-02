import { ndJsonStream } from "@agentclientprotocol/sdk/experimental/v2";
import type { Channel } from "@cycle/client";
import { SharedDaemonClient } from "@cycle/loop";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { Authenticator } from "./auth.ts";
import { decodeUtf8, forbidden, json, safe, unauthorized } from "./http.ts";
import type { GatewayStore } from "./store/types.ts";
import { EXECUTOR_TOKEN_SCOPE } from "./tokens.ts";

export const DEFAULT_EXECUTOR_HEARTBEAT_MS = 15_000;
export const EXECUTOR_REVOKED_CLOSE_CODE = 4001;
export const EXECUTOR_MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
export const EXECUTOR_BACKPRESSURE_LIMIT_BYTES = 64 * 1024 * 1024;

export type ExecutorWsData = { tokenId: number; userId: string; connectedAt: string };
type Ws = ServerWebSocket<ExecutorWsData>;
type UpSrv = { upgrade(req: Request, opts: { data: ExecutorWsData }): boolean };
export type WebSocketUpgradeServer = UpSrv;
type Drain = { resolve: () => void; reject: (err: Error) => void };
type WsCore = { ws: Ws; data: ExecutorWsData; drains: Drain[] };
type WsBridge = WsCore & { enqueue(b: Uint8Array): void; closeReadable(): void };

const safeClose = (ws: Ws, code: number, reason: string) => safe(() => ws.close(code, reason));
const isEligible = (store: GatewayStore, tokenId: number, userId: string): boolean => {
  const t = store.getGatewayToken(tokenId);
  if (!t || t.revokedAt !== null || !t.scopes.includes(EXECUTOR_TOKEN_SCOPE)) return false;
  const u = store.getUserById(userId);
  return u?.status === "active" && u.role === "admin";
};

type Hub0 = { store: GatewayStore; auth: Authenticator };
export type ExecutorHub = ReturnType<typeof createExecutorHub>;

export function createExecutorHub(deps: Hub0 & { now?: () => number; heartbeatMs?: number }) {
  const { store, auth, now = Date.now, heartbeatMs = DEFAULT_EXECUTOR_HEARTBEAT_MS } = deps;
  const [enc, conns] = [new TextEncoder(), new Map<Ws, WsBridge>()];
  const pending: { ws: Ws; channel: Channel; closed: boolean }[] = [];
  let waiter: { resolve: (ch: Channel) => void; reject: (err: Error) => void } | undefined;
  let hbTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const stopHb = () => {
    clearInterval(hbTimer);
    hbTimer = undefined;
  };
  const revalidate = () => {
    for (const [ws, b] of [...conns])
      if (!isEligible(store, b.data.tokenId, b.data.userId))
        safeClose(ws, EXECUTOR_REVOKED_CLOSE_CODE, "revoked");
  };
  const dropPending = (ws: Ws) => {
    for (let i = pending.length - 1; i >= 0; i--)
      if (pending[i]?.ws === ws) {
        (pending[i] as { closed: boolean }).closed = true;
        pending.splice(i, 1);
      }
  };
  const sharedClient = new SharedDaemonClient(() => {
    if (closed) return Promise.reject(new Error("executor hub closed"));
    while (pending.length > 0) {
      const next = pending.shift();
      if (next && !next.closed && conns.has(next.ws)) return Promise.resolve(next.channel);
    }
    return new Promise<Channel>((resolve, reject) => {
      waiter?.reject(new Error("superseded by new channel wait"));
      waiter = { resolve, reject };
    });
  }, "cloud-loop");

  const onOpen = (ws: Ws) => {
    const [c, r] = closed ? [1001, "going away"] : [EXECUTOR_REVOKED_CLOSE_CODE, "revoked"];
    if (closed || !isEligible(store, ws.data.tokenId, ws.data.userId)) return safeClose(ws, c, r);
    let rClosed = false;
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const drains: Drain[] = [];
    const rejectDrains = () => {
      const err = new Error("executor WebSocket is closed");
      for (const w of drains.splice(0)) w.reject(err);
    };
    const closeReadable = () => {
      rejectDrains();
      if (!rClosed) {
        rClosed = true;
        safe(() => ctrl.close());
      }
    };
    const start = (rc: ReadableStreamDefaultController<Uint8Array>) => {
      ctrl = rc;
    };
    const cancel = () => {
      rClosed = true;
      rejectDrains();
      safeClose(ws, 1000, "stream cancelled");
    };
    const readable = new ReadableStream<Uint8Array>({ start, cancel });
    const write = async (chunk: Uint8Array) => {
      if (rClosed || !conns.has(ws)) throw new Error("executor WebSocket is closed");
      const sent = ws.send(decodeUtf8(chunk));
      if (sent === 0) throw new Error("executor WebSocket send dropped");
      if (sent === -1)
        await new Promise<void>((resolve, reject) => void drains.push({ resolve, reject }));
    };
    const closeWs = (why: string) => () => safeClose(ws, 1000, why);
    const wOpts = { write, close: closeWs("stream closed"), abort: closeWs("stream aborted") };
    const writable = new WritableStream<Uint8Array>(wOpts);
    const enqueue = (bytes: Uint8Array) => {
      if (!rClosed)
        try {
          ctrl.enqueue(bytes);
        } catch {
          closeReadable();
        }
    };
    conns.set(ws, { ws, data: ws.data, drains, enqueue, closeReadable });
    if (hbTimer === undefined && !closed) {
      hbTimer = setInterval(revalidate, heartbeatMs);
      hbTimer.unref?.();
    }
    const close = () => {
      dropPending(ws);
      closeReadable();
      safeClose(ws, 1000, "channel closed");
    };
    const channel: Channel = { stream: ndJsonStream(writable, readable), close };
    if (closed) channel.close();
    else if (waiter) {
      const w = waiter;
      waiter = undefined;
      w.resolve(channel);
    } else pending.push({ ws, channel, closed: false });
  };

  const websocket: WebSocketHandler<ExecutorWsData> = {
    maxPayloadLength: EXECUTOR_MAX_PAYLOAD_BYTES,
    backpressureLimit: EXECUTOR_BACKPRESSURE_LIMIT_BYTES,
    open: onOpen,
    drain(ws) {
      for (const w of conns.get(ws)?.drains.splice(0) ?? []) w.resolve();
    },
    message(ws, msg) {
      conns
        .get(ws)
        ?.enqueue(
          typeof msg === "string"
            ? enc.encode(msg.endsWith("\n") ? msg : `${msg}\n`)
            : new Uint8Array(msg),
        );
    },
    close(ws) {
      dropPending(ws);
      const b = conns.get(ws);
      conns.delete(ws);
      b?.closeReadable();
      if (!conns.size) stopHb();
    },
  };

  return {
    handleUpgrade(req: Request, path: string, server?: UpSrv): Response | "upgraded" | null {
      if (path !== "/loop/executor") return null;
      const a = auth.authenticateDetailed(req, { allowExecutorToken: true });
      if (!a.ok) return unauthorized();
      const { ctx } = a;
      const hasScope = Boolean(ctx.scopes?.includes(EXECUTOR_TOKEN_SCOPE));
      if (
        ctx.authKind !== "gateway_token" ||
        !hasScope ||
        ctx.tokenId === undefined ||
        ctx.user.role !== "admin"
      )
        return forbidden();
      if (!server) return json(426, { error: "upgrade_required" });
      const connectedAt = new Date(now()).toISOString();
      const data = { tokenId: ctx.tokenId, userId: ctx.user.id, connectedAt };
      return server.upgrade(req, { data }) ? "upgraded" : json(426, { error: "upgrade_required" });
    },
    websocket,
    sharedClient,
    listConnectedExecutors() {
      const qSet = new Set(pending.filter((p) => !p.closed).map((p) => p.ws));
      return [...conns.values()].map((c) => {
        const q = qSet.has(c.ws) ? { queued: true } : {};
        return { tokenId: c.data.tokenId, connectedAt: c.data.connectedAt, ...q };
      });
    },
    revalidate,
    async close() {
      if (closed) return;
      closed = true;
      stopHb();
      const w = waiter;
      waiter = undefined;
      w?.reject(new Error("executor hub closed"));
      for (const p of pending.splice(0)) {
        p.closed = true;
        p.channel.close();
      }
      for (const [ws, b] of [...conns]) {
        conns.delete(ws);
        b.closeReadable();
        safeClose(ws, 1001, "going away");
      }
      await sharedClient.close();
    },
  };
}
