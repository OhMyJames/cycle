import { spawn } from "node:child_process";

export class LineSplitter {
  readonly #onLine: (line: string) => void;
  #parts: Buffer[] = [];

  constructor(onLine: (line: string) => void) {
    this.#onLine = onLine;
  }

  push(chunk: Buffer): void {
    let begin = 0;
    for (let nl = chunk.indexOf(10, begin); nl >= 0; nl = chunk.indexOf(10, begin)) {
      this.#parts.push(chunk.subarray(begin, nl));
      const bytes =
        this.#parts.length === 1 ? (this.#parts[0] as Buffer) : Buffer.concat(this.#parts);
      this.#parts = [];
      begin = nl + 1;
      const text = bytes.toString("utf8");
      this.#onLine(text.endsWith("\r") ? text.slice(0, -1) : text);
    }
    if (begin < chunk.length) this.#parts.push(chunk.subarray(begin));
  }

  end(): string | undefined {
    if (this.#parts.length === 0) return undefined;
    const text = Buffer.concat(this.#parts).toString("utf8");
    this.#parts = [];
    return text;
  }
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export const codeOf = (error: unknown): number =>
  isObject(error) &&
  !(error instanceof DOMException) &&
  typeof error.code === "number" &&
  Number.isInteger(error.code)
    ? error.code
    : -32603;

export type LineRpcHandlers = {
  onNotification: (method: string, params: unknown) => void;
  onRequest: (method: string, params: unknown) => Promise<unknown>;
  onExit: (error: Error) => void;
};

export type LineRpcOptions = {
  name: string;
  executable: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  jsonrpc: boolean;
  timeoutMs: number;
};

type Message = {
  id?: number | string | null;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

const errorOf = (error: unknown): RpcError =>
  isObject(error)
    ? new RpcError(
        typeof error.code === "number" ? error.code : -32603,
        typeof error.message === "string" ? error.message : "Unknown error",
        error.data,
      )
    : new RpcError(-32603, typeof error === "string" ? error : "Unknown error");

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export class LineJsonRpcProcess {
  readonly #options: LineRpcOptions;
  readonly #handlers: LineRpcHandlers;
  readonly #process;
  #next = 0;
  #closed = false;
  readonly #pending = new Map<number, Pending>();

  constructor(options: LineRpcOptions, handlers: LineRpcHandlers) {
    this.#options = options;
    this.#handlers = handlers;
    this.#process = spawn(options.executable, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "inherit"],
    });
    const lines = new LineSplitter((line) => this.#receive(line));
    this.#process.stdout.on("data", (chunk: Buffer) => lines.push(chunk));
    this.#process.stdout.on("end", () => {
      const tail = lines.end();
      if (tail !== undefined) this.#receive(tail, true);
    });
    this.#process.stdin.on("error", (error) => this.close(error));
    this.#process.on("error", (error) => this.close(error));
    this.#process.on("close", (code, signal) =>
      this.close(new Error(`${options.name} exited (${signal ?? code})`)),
    );
  }

  #receive(line: string, last = false): void {
    if (this.#closed) return;
    if (line.trim() === "") return;
    try {
      const msg = JSON.parse(line) as Message;
      if (!isObject(msg)) throw new Error(`Invalid ${this.#options.name} message`);
      if (typeof msg.method === "string") {
        if (typeof msg.id === "number" || typeof msg.id === "string")
          this.#answer(msg.id, msg.method, msg.params);
        else if (msg.id === undefined) this.#handlers.onNotification(msg.method, msg.params);
      } else if (typeof msg.id === "number") {
        const call = this.#pending.get(msg.id);
        if (!call) return;
        this.#pending.delete(msg.id);
        if (msg.error !== undefined) call.reject(errorOf(msg.error));
        else call.resolve(msg.result);
      }
    } catch (error) {
      if (last) return;
      this.close(
        error instanceof Error ? error : new Error(`Invalid ${this.#options.name} message`),
      );
    }
  }

  #answer(id: number | string, method: string, params: unknown): void {
    void this.#handlers.onRequest(method, params).then(
      (result) => {
        if (!this.#closed) this.#send({ id, result });
      },
      (error: unknown) => {
        if (this.#closed) return;
        const message = error instanceof Error ? error.message : "Request failed";
        this.#send({ id, error: { code: codeOf(error), message } });
      },
    );
  }

  #send(message: Record<string, unknown>): void {
    if (this.#closed) throw new Error(`${this.#options.name} is closed`);
    const line = JSON.stringify(this.#options.jsonrpc ? { jsonrpc: "2.0", ...message } : message);
    this.#process.stdin.write(`${line}\n`);
  }

  request<T>(method: string, params: unknown, timeoutMs = this.#options.timeoutMs): Promise<T> {
    if (this.#closed) return Promise.reject(new Error(`${this.#options.name} is closed`));
    const id = ++this.#next;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.#pending.delete(id);
              reject(new Error(`${this.#options.name} timed out: ${method}`));
            }, timeoutMs)
          : undefined;
      const done = () => {
        if (timer !== undefined) clearTimeout(timer);
        this.#pending.delete(id);
      };
      this.#pending.set(id, {
        resolve: (value) => {
          done();
          resolve(value as T);
        },
        reject: (error) => {
          done();
          reject(error);
        },
      });
      try {
        this.#send({ id, method, params });
      } catch (error) {
        done();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (this.#closed) return;
    this.#send({ method, params });
  }

  get closed(): boolean {
    return this.#closed;
  }

  get waiting(): number {
    return this.#pending.size;
  }

  close(reason = new Error(`${this.#options.name} closed`)): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#process.stdin.end();
    const child = this.#process;
    if (child.exitCode === null && child.signalCode === null)
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 1000).unref();
    const calls = [...this.#pending.values()];
    this.#pending.clear();
    for (const call of calls) call.reject(reason);
    this.#handlers.onExit(reason);
  }
}
