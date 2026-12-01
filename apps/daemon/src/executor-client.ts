// Outbound WebSocket executor client (docs/protocol.md §20, CYC-595): connects a resident daemon to
// `WSS <gatewayUrl>/loop/executor` using a `loop:executor` token, bridges NDJSON L1 traffic into
// `daemon.acceptExecutor`, reconnects with exponential backoff, and coordinates with self-update draining.
import { readFile } from "node:fs/promises";
import { ndJsonStream, type Stream } from "@agentclientprotocol/sdk/experimental/v2";
import { GatewayTokenSchema } from "@cycle/protocol";
import { type ExecutorConfig, secureConfigFile } from "./config.ts";
import type { Daemon } from "./daemon.ts";
import { executorTokenPath } from "./data-dir.ts";
import { errorText, type Logger, silentLogger } from "./logger.ts";

const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_STABLE_RESET_MS = 10_000;
const EXECUTOR_REVOKED_CLOSE_CODE = 4001;

/** Converts a validated gateway HTTP(S) base URL to its `ws(s)://.../loop/executor` endpoint. */
export const executorWsUrl = (gatewayUrl: string): string => {
  const base = gatewayUrl.replace(/\/+$/, "");
  const wsBase = base.startsWith("https://")
    ? `wss://${base.slice("https://".length)}`
    : base.startsWith("http://")
      ? `ws://${base.slice("http://".length)}`
      : base;
  return `${wsBase}/loop/executor`;
};

/**
 * Reads the executor token from `config.token` or `config.tokenFile` (default `<dataDir>/executor.token`).
 * Tightens file mode to `0600` before reading. Never logs or includes the token value in errors.
 */
export const readExecutorToken = async (
  dataDir: string,
  config: ExecutorConfig,
  log?: Logger,
): Promise<string> => {
  if (config.token !== undefined) return config.token;
  const path = config.tokenFile ?? executorTokenPath(dataDir);
  try {
    const was = await secureConfigFile(path);
    if (was !== undefined) {
      log?.warn("executor_token_mode_tightened", { path, was: was.toString(8) });
    }
  } catch (error) {
    log?.warn("executor_token_mode_unsafe", { path, error: errorText(error) });
  }
  const raw = (await readFile(path, "utf8")).trim();
  const parsed = GatewayTokenSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid executor token in ${path}`);
  }
  return parsed.data;
};

/** Bridges an open WebSocket to an ACP NDJSON `Stream`. */
export const webSocketStream = (ws: WebSocket): Stream => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let closed = false;
  let controller!: ReadableStreamDefaultController<Uint8Array>;

  const closeReadable = () => {
    if (closed) return;
    closed = true;
    try {
      controller.close();
    } catch {}
  };

  const readable = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      ws.addEventListener("message", (event) => {
        if (closed) return;
        const data = event.data;
        let bytes: Uint8Array;
        if (typeof data === "string") {
          bytes = encoder.encode(data.endsWith("\n") ? data : `${data}\n`);
        } else if (data instanceof ArrayBuffer) {
          bytes = new Uint8Array(data);
        } else if (ArrayBuffer.isView(data)) {
          bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        } else {
          return;
        }
        try {
          controller.enqueue(bytes);
        } catch {
          closeReadable();
        }
      });
      ws.addEventListener("close", closeReadable);
      ws.addEventListener("error", closeReadable);
      if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
        closeReadable();
      }
    },
    cancel() {
      closed = true;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, "client closed");
      }
    },
  });

  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      if (closed || ws.readyState !== WebSocket.OPEN) {
        throw new Error("The executor WebSocket is closed");
      }
      ws.send(decoder.decode(chunk));
    },
    close() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, "stream closed");
      }
    },
    abort() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, "stream aborted");
      }
    },
  });

  return ndJsonStream(writable, readable);
};

export type ExecutorClientOptions = {
  daemon: Daemon;
  dataDir: string;
  config: ExecutorConfig;
  log?: Logger;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  /** Minimum open duration (without `initialize`) before reconnect backoff resets. */
  stableResetMs?: number;
};

/**
 * Maintains the daemon's outbound WebSocket connection to `cloud/gateway`'s `/loop/executor` endpoint.
 * Reconnects with exponential backoff, re-reads `tokenFile` on each attempt, and pauses reconnects
 * while the daemon is draining for a self-update.
 */
export class ExecutorClient {
  readonly #daemon: Daemon;
  readonly #dataDir: string;
  readonly #config: ExecutorConfig;
  readonly #log: Logger;
  readonly #initialBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #stableResetMs: number;

  #started = false;
  #stopped = false;
  #draining = false;
  #backoffMs: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #ws: WebSocket | undefined;
  #accepted: { closed: Promise<void>; close: () => void } | undefined;
  #inFlight: Promise<void> | undefined;

  constructor(options: ExecutorClientOptions) {
    this.#daemon = options.daemon;
    this.#dataDir = options.dataDir;
    this.#config = options.config;
    this.#log = options.log ?? silentLogger;
    this.#initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    this.#maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.#stableResetMs = options.stableResetMs ?? DEFAULT_STABLE_RESET_MS;
    this.#backoffMs = this.#initialBackoffMs;
  }

  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#connectSoon(0);
  }

  /** Coordinates with `SelfUpdate`: pauses reconnects while draining; resumes when draining clears. */
  setDraining(draining: boolean): void {
    this.#draining = draining;
    if (draining) {
      if (this.#timer !== undefined) {
        clearTimeout(this.#timer);
        this.#timer = undefined;
      }
    } else if (
      this.#started &&
      !this.#stopped &&
      this.#ws === undefined &&
      this.#timer === undefined
    ) {
      this.#connectSoon(0);
    }
  }

  async close(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    const ws = this.#ws;
    this.#ws = undefined;
    const accepted = this.#accepted;
    this.#accepted = undefined;
    if (
      ws !== undefined &&
      (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
    ) {
      ws.close(1000, "daemon stopping");
    }
    accepted?.close();
    await this.#inFlight?.catch(() => undefined);
    await accepted?.closed.catch(() => undefined);
  }

  #connectSoon(delayMs: number): void {
    if (this.#stopped || this.#draining) return;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#stopped || this.#draining) return;
      this.#inFlight = this.#connectOnce().finally(() => {
        this.#inFlight = undefined;
      });
    }, delayMs);
  }

  #scheduleReconnect(): void {
    if (this.#stopped || this.#draining) return;
    const delay = this.#backoffMs;
    this.#backoffMs = Math.min(this.#backoffMs * 2, this.#maxBackoffMs);
    this.#connectSoon(delay);
  }

  async #connectOnce(): Promise<void> {
    let token: string;
    try {
      token = await readExecutorToken(this.#dataDir, this.#config, this.#log);
    } catch (error) {
      this.#log.warn("executor_token_unreadable", { error: errorText(error) });
      this.#scheduleReconnect();
      return;
    }
    if (this.#stopped || this.#draining) return;

    const url = executorWsUrl(this.#config.gatewayUrl);
    let ws: WebSocket;
    try {
      // Bun's WebSocket supports custom request headers as the second argument.
      ws = new WebSocket(url, {
        headers: { Authorization: `Bearer ${token}` },
      } as unknown as string[]);
    } catch (error) {
      this.#log.warn("executor_connect_failed", { error: errorText(error) });
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;

    const closeCode = await new Promise<number | undefined>((resolve) => {
      let settled = false;
      let healthy = false;
      let stableTimer: ReturnType<typeof setTimeout> | undefined;
      const clearStable = () => {
        if (stableTimer !== undefined) {
          clearTimeout(stableTimer);
          stableTimer = undefined;
        }
      };
      const done = (code?: number) => {
        if (settled) return;
        settled = true;
        clearStable();
        if (this.#ws === ws) this.#ws = undefined;
        // Reset backoff only after `initialize` succeeded or the connection stayed up past `stableResetMs`,
        // and never when the gateway closed with 4001 (revoked/ineligible).
        if (healthy && code !== EXECUTOR_REVOKED_CLOSE_CODE) {
          this.#backoffMs = this.#initialBackoffMs;
        }
        resolve(code);
      };

      ws.addEventListener("open", () => {
        if (this.#stopped) {
          ws.close(1000, "daemon stopping");
          done(1000);
          return;
        }
        stableTimer = setTimeout(() => {
          stableTimer = undefined;
          healthy = true;
        }, this.#stableResetMs);
        stableTimer.unref?.();
        this.#log.info("executor_connected", { gatewayUrl: this.#config.gatewayUrl });
        const accepted = this.#daemon.acceptExecutor(webSocketStream(ws), this.#config.repos, {
          onInitialized: () => {
            healthy = true;
          },
          verifyPrograms: this.#config.verifyPrograms,
        });
        this.#accepted = accepted;
        void accepted.closed.finally(() => {
          if (this.#accepted === accepted) this.#accepted = undefined;
        });
      });

      ws.addEventListener("close", (event) => {
        this.#log.info("executor_disconnected", {
          code: event.code,
          ...(event.reason !== "" ? { reason: event.reason } : {}),
        });
        done(event.code);
      });

      ws.addEventListener("error", () => {
        done();
      });
    });

    if (closeCode === EXECUTOR_REVOKED_CLOSE_CODE && this.#backoffMs === this.#initialBackoffMs) {
      // Back off immediately on revocation so a rejected token never loops at the minimum interval.
      this.#backoffMs = Math.min(this.#backoffMs * 2, this.#maxBackoffMs);
    }
    this.#scheduleReconnect();
  }
}
