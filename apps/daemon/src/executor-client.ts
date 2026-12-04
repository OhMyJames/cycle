import { readFile } from "node:fs/promises";
import { ndJsonStream, type Stream } from "@agentclientprotocol/sdk/experimental/v2";
import { GatewayTokenSchema } from "@cycle/protocol";
import { type ExecutorConfig, secureConfigFile } from "./config.ts";
import type { Daemon } from "./daemon.ts";
import { executorTokenPath } from "./data-dir.ts";
import { errorText, type Logger, silentLogger } from "./logger.ts";

const DEFAULT_INIT_MS = 1_000;
const DEFAULT_MAX_MS = 30_000;
const DEFAULT_STABLE_MS = 10_000;
const REVOKED_CODE = 4001;

export const executorWsUrl = (gatewayUrl: string): string => {
  const b = gatewayUrl.replace(/\/+$/, "");
  const ws = b.startsWith("https://")
    ? `wss://${b.slice(8)}`
    : b.startsWith("http://")
      ? `ws://${b.slice(7)}`
      : b;
  return `${ws}/loop/executor`;
};

export const readExecutorToken = async (
  dataDir: string,
  config: ExecutorConfig,
  log?: Logger,
): Promise<string> => {
  if (config.token !== undefined) return config.token;
  const path = config.tokenFile ?? executorTokenPath(dataDir);
  try {
    const was = await secureConfigFile(path);
    if (was !== undefined)
      log?.warn("executor_token_mode_tightened", { path, was: was.toString(8) });
  } catch (e) {
    log?.warn("executor_token_mode_unsafe", { path, error: errorText(e) });
  }
  const parsed = GatewayTokenSchema.safeParse((await readFile(path, "utf8")).trim());
  if (!parsed.success) throw new Error(`Invalid executor token in ${path}`);
  return parsed.data;
};

export const webSocketStream = (ws: WebSocket): Stream => {
  const [enc, dec] = [new TextEncoder(), new TextDecoder()];
  let closed = false;
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const closeWs = (why: string) => {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
      ws.close(1000, why);
  };
  const closeReadable = () => {
    if (closed) return;
    closed = true;
    try {
      ctrl.close();
    } catch {}
  };
  const readable = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
      ws.addEventListener("message", (ev) => {
        if (closed) return;
        const d = ev.data;
        const bytes =
          typeof d === "string"
            ? enc.encode(d.endsWith("\n") ? d : `${d}\n`)
            : d instanceof ArrayBuffer
              ? new Uint8Array(d)
              : ArrayBuffer.isView(d)
                ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
                : undefined;
        if (!bytes) return;
        try {
          ctrl.enqueue(bytes);
        } catch {
          closeReadable();
        }
      });
      ws.addEventListener("close", closeReadable);
      ws.addEventListener("error", closeReadable);
      if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED)
        closeReadable();
    },
    cancel() {
      closed = true;
      closeWs("client closed");
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      if (closed || ws.readyState !== WebSocket.OPEN)
        throw new Error("The executor WebSocket is closed");
      ws.send(dec.decode(chunk));
    },
    close: () => closeWs("stream closed"),
    abort: () => closeWs("stream aborted"),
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
  stableResetMs?: number;
};

export class ExecutorClient {
  readonly #daemon: Daemon;
  readonly #dataDir: string;
  readonly #config: ExecutorConfig;
  readonly #log: Logger;
  readonly #initialMs: number;
  readonly #maxMs: number;
  readonly #stableMs: number;
  #started = false;
  #stopped = false;
  #draining = false;
  #backoffMs: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #ws: WebSocket | undefined;
  #accepted: { closed: Promise<void>; close: () => void } | undefined;
  #inFlight: Promise<void> | undefined;

  constructor(o: ExecutorClientOptions) {
    this.#daemon = o.daemon;
    this.#dataDir = o.dataDir;
    this.#config = o.config;
    this.#log = o.log ?? silentLogger;
    this.#initialMs = o.initialBackoffMs ?? DEFAULT_INIT_MS;
    this.#maxMs = o.maxBackoffMs ?? DEFAULT_MAX_MS;
    this.#stableMs = o.stableResetMs ?? DEFAULT_STABLE_MS;
    this.#backoffMs = this.#initialMs;
  }

  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#connectSoon(0);
  }

  setDraining(draining: boolean): void {
    this.#draining = draining;
    if (draining) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    } else if (this.#started && !this.#stopped && !this.#ws && !this.#timer) {
      this.#connectSoon(0);
    }
  }

  async close(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const [ws, accepted] = [this.#ws, this.#accepted];
    [this.#ws, this.#accepted] = [undefined, undefined];
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))
      ws.close(1000, "daemon stopping");
    accepted?.close();
    await this.#inFlight?.catch(() => undefined);
    await accepted?.closed.catch(() => undefined);
  }

  #connectSoon(delayMs: number): void {
    if (this.#stopped || this.#draining) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (!this.#stopped && !this.#draining)
        this.#inFlight = this.#connectOnce().finally(() => {
          this.#inFlight = undefined;
        });
    }, delayMs);
  }

  #scheduleReconnect(): void {
    if (this.#stopped || this.#draining) return;
    const delay = this.#backoffMs;
    this.#backoffMs = Math.min(this.#backoffMs * 2, this.#maxMs);
    this.#connectSoon(delay);
  }

  async #connectOnce(): Promise<void> {
    let token: string;
    try {
      token = await readExecutorToken(this.#dataDir, this.#config, this.#log);
    } catch (e) {
      this.#log.warn("executor_token_unreadable", { error: errorText(e) });
      return this.#scheduleReconnect();
    }
    if (this.#stopped || this.#draining) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(executorWsUrl(this.#config.gatewayUrl), {
        headers: { Authorization: `Bearer ${token}` },
      } as unknown as string[]);
    } catch (e) {
      this.#log.warn("executor_connect_failed", { error: errorText(e) });
      return this.#scheduleReconnect();
    }
    this.#ws = ws;
    const closeCode = await new Promise<number | undefined>((resolve) => {
      let [settled, healthy] = [false, false];
      let stableTimer: ReturnType<typeof setTimeout> | undefined;
      const done = (code?: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(stableTimer);
        if (this.#ws === ws) this.#ws = undefined;
        if (healthy && code !== REVOKED_CODE) this.#backoffMs = this.#initialMs;
        resolve(code);
      };
      ws.addEventListener("open", () => {
        if (this.#stopped) {
          ws.close(1000, "daemon stopping");
          return done(1000);
        }
        stableTimer = setTimeout(() => {
          stableTimer = undefined;
          healthy = true;
        }, this.#stableMs);
        stableTimer.unref?.();
        this.#log.info("executor_connected", { gatewayUrl: this.#config.gatewayUrl });
        const accepted = this.#daemon.acceptExecutor(webSocketStream(ws), this.#config.repos, {
          onInitialized: () => {
            healthy = true;
          },
          verifyPrograms: this.#config.verifyPrograms,
          env: this.#config.env,
        });
        this.#accepted = accepted;
        void accepted.closed.finally(() => {
          if (this.#accepted === accepted) this.#accepted = undefined;
        });
      });
      ws.addEventListener("close", (ev) => {
        this.#log.info("executor_disconnected", {
          code: ev.code,
          ...(ev.reason ? { reason: ev.reason } : {}),
        });
        done(ev.code);
      });
      ws.addEventListener("error", () => done());
    });
    if (closeCode === REVOKED_CODE && this.#backoffMs === this.#initialMs)
      this.#backoffMs = Math.min(this.#backoffMs * 2, this.#maxMs);
    this.#scheduleReconnect();
  }
}
