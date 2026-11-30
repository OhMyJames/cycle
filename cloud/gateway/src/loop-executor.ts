// Reverse WebSocket hub for resident executor daemons (`WSS <basePath>/loop/executor`, CYC-595).
// Authenticates `loop:executor` tokens owned by active admins, re-validates on a 15s heartbeat
// (closing immediately with 4001 on revocation/disable/demote), and bridges NDJSON L1 traffic
// into a `SharedDaemonClient`.

import { ndJsonStream } from "@agentclientprotocol/sdk/experimental/v2";
import type { Channel } from "@cycle/client";
import { SharedDaemonClient } from "@cycle/loop";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { Authenticator } from "./auth.ts";
import type { GatewayStore } from "./store/types.ts";
import { EXECUTOR_TOKEN_SCOPE } from "./tokens.ts";

export const DEFAULT_EXECUTOR_HEARTBEAT_MS = 15_000;
export const EXECUTOR_REVOKED_CLOSE_CODE = 4001;

export type ExecutorWsData = {
  tokenId: number;
  userId: string;
  connectedAt: string;
};

export type WebSocketUpgradeServer = {
  upgrade(request: Request, options: { data: ExecutorWsData }): boolean;
};

type WsBridge = {
  ws: ServerWebSocket<ExecutorWsData>;
  data: ExecutorWsData;
  enqueue: (bytes: Uint8Array) => void;
  closeReadable: () => void;
};

const noStore = { "cache-control": "no-store" };
const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...noStore, ...extra },
  });

export type ExecutorHub = {
  /** Handles `/loop/executor` upgrade. Returns `null` for other paths, `"upgraded"` on WS upgrade, or an error Response. */
  handleUpgrade(
    request: Request,
    path: string,
    server?: WebSocketUpgradeServer,
  ): Response | "upgraded" | null;
  readonly websocket: WebSocketHandler<ExecutorWsData>;
  readonly sharedClient: SharedDaemonClient;
  /** Live connected executors for `admin-mcp` `list_executors`. */
  listConnectedExecutors(): readonly { tokenId: number; connectedAt: string }[];
  /** Re-validates all connected executors against the store, closing any revoked/disabled/demoted ones immediately. */
  revalidate(): void;
  close(): Promise<void>;
};

const isExecutorEligible = (store: GatewayStore, tokenId: number, userId: string): boolean => {
  const token = store.getGatewayToken(tokenId);
  if (token === null || token.revokedAt !== null || !token.scopes.includes(EXECUTOR_TOKEN_SCOPE)) {
    return false;
  }
  const user = store.getUserById(userId);
  return user !== null && user.status === "active" && user.role === "admin";
};

export function createExecutorHub(deps: {
  store: GatewayStore;
  auth: Authenticator;
  now?: () => number;
  heartbeatMs?: number;
}): ExecutorHub {
  const { store, auth } = deps;
  const now = deps.now ?? Date.now;
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_EXECUTOR_HEARTBEAT_MS;

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const connections = new Map<ServerWebSocket<ExecutorWsData>, WsBridge>();
  const pendingChannels: Channel[] = [];
  let channelWaiter: { resolve: (ch: Channel) => void; reject: (err: Error) => void } | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  const stopHeartbeat = () => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const revalidate = () => {
    for (const [ws, bridge] of [...connections]) {
      if (!isExecutorEligible(store, bridge.data.tokenId, bridge.data.userId)) {
        try {
          ws.close(EXECUTOR_REVOKED_CLOSE_CODE, "revoked");
        } catch {}
      }
    }
  };

  const ensureHeartbeat = () => {
    if (heartbeatTimer !== undefined || closed) return;
    heartbeatTimer = setInterval(revalidate, heartbeatMs);
    heartbeatTimer.unref?.();
  };

  const waitForChannel = (): Promise<Channel> => {
    if (closed) return Promise.reject(new Error("executor hub closed"));
    const next = pendingChannels.shift();
    if (next !== undefined) return Promise.resolve(next);
    return new Promise<Channel>((resolve, reject) => {
      if (channelWaiter !== undefined) {
        channelWaiter.reject(new Error("superseded by new channel wait"));
      }
      channelWaiter = { resolve, reject };
    });
  };

  const deliverChannel = (channel: Channel) => {
    if (closed) {
      channel.close();
      return;
    }
    if (channelWaiter !== undefined) {
      const waiter = channelWaiter;
      channelWaiter = undefined;
      waiter.resolve(channel);
      return;
    }
    pendingChannels.push(channel);
  };

  const sharedClient = new SharedDaemonClient(waitForChannel, "cloud-loop");

  const websocket: WebSocketHandler<ExecutorWsData> = {
    open(ws) {
      if (closed || !isExecutorEligible(store, ws.data.tokenId, ws.data.userId)) {
        try {
          ws.close(closed ? 1001 : EXECUTOR_REVOKED_CLOSE_CODE, closed ? "going away" : "revoked");
        } catch {}
        return;
      }

      let readableClosed = false;
      let controller!: ReadableStreamDefaultController<Uint8Array>;

      const closeReadable = () => {
        if (readableClosed) return;
        readableClosed = true;
        try {
          controller.close();
        } catch {}
      };

      const readable = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
        cancel() {
          readableClosed = true;
          try {
            ws.close(1000, "stream cancelled");
          } catch {}
        },
      });

      const writable = new WritableStream<Uint8Array>({
        write(chunk) {
          if (readableClosed || !connections.has(ws)) {
            throw new Error("executor WebSocket is closed");
          }
          ws.send(decoder.decode(chunk));
        },
        close() {
          try {
            ws.close(1000, "stream closed");
          } catch {}
        },
        abort() {
          try {
            ws.close(1000, "stream aborted");
          } catch {}
        },
      });

      const bridge: WsBridge = {
        ws,
        data: ws.data,
        enqueue(bytes) {
          if (readableClosed) return;
          try {
            controller.enqueue(bytes);
          } catch {
            closeReadable();
          }
        },
        closeReadable,
      };
      connections.set(ws, bridge);
      ensureHeartbeat();

      deliverChannel({
        stream: ndJsonStream(writable, readable),
        close: () => {
          closeReadable();
          try {
            ws.close(1000, "channel closed");
          } catch {}
        },
      });
    },

    message(ws, message) {
      const bridge = connections.get(ws);
      if (bridge === undefined) return;
      if (typeof message === "string") {
        bridge.enqueue(encoder.encode(message.endsWith("\n") ? message : `${message}\n`));
      } else {
        bridge.enqueue(new Uint8Array(message.buffer, message.byteOffset, message.byteLength));
      }
    },

    close(ws) {
      const bridge = connections.get(ws);
      if (bridge !== undefined) {
        connections.delete(ws);
        bridge.closeReadable();
      }
      if (connections.size === 0) stopHeartbeat();
    },
  };

  return {
    handleUpgrade(request, path, server) {
      if (path !== "/loop/executor") return null;
      const attempt = auth.authenticateDetailed(request);
      if (!attempt.ok) {
        return json(
          401,
          { error: "unauthorized" },
          { "www-authenticate": 'Bearer realm="cycle-gateway"' },
        );
      }
      const { ctx } = attempt;
      if (
        ctx.authKind !== "gateway_token" ||
        ctx.tokenId === undefined ||
        ctx.user.role !== "admin" ||
        !ctx.scopes?.includes(EXECUTOR_TOKEN_SCOPE)
      ) {
        return json(403, { error: "forbidden" });
      }
      if (server === undefined) {
        return json(426, { error: "upgrade_required" });
      }
      const upgraded = server.upgrade(request, {
        data: {
          tokenId: ctx.tokenId,
          userId: ctx.user.id,
          connectedAt: new Date(now()).toISOString(),
        },
      });
      return upgraded ? "upgraded" : json(426, { error: "upgrade_required" });
    },

    websocket,
    sharedClient,

    listConnectedExecutors() {
      return [...connections.values()].map((c) => ({
        tokenId: c.data.tokenId,
        connectedAt: c.data.connectedAt,
      }));
    },

    revalidate,

    async close() {
      if (closed) return;
      closed = true;
      stopHeartbeat();
      if (channelWaiter !== undefined) {
        const waiter = channelWaiter;
        channelWaiter = undefined;
        waiter.reject(new Error("executor hub closed"));
      }
      while (pendingChannels.length > 0) {
        pendingChannels.pop()?.close();
      }
      for (const [ws, bridge] of [...connections]) {
        connections.delete(ws);
        bridge.closeReadable();
        try {
          ws.close(1001, "going away");
        } catch {}
      }
      await sharedClient.close();
    },
  };
}
