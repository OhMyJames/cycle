import { spawn } from "node:child_process";
export class LineSplitter {
  #parts: Buffer[] = [];
  constructor(readonly onLine: (line: string) => void) {}
  push(chunk: Buffer): void {
    let begin = 0;
    for (let nl = chunk.indexOf(10, begin); nl >= 0; nl = chunk.indexOf(10, begin)) {
      this.#parts.push(chunk.subarray(begin, nl));
      const text = (
        this.#parts.length === 1 ? (this.#parts[0] as Buffer) : Buffer.concat(this.#parts)
      ).toString("utf8");
      this.#parts = [];
      begin = nl + 1;
      this.onLine(text.endsWith("\r") ? text.slice(0, -1) : text);
    }
    if (begin < chunk.length) this.#parts.push(chunk.subarray(begin));
  }
  end(): string | undefined {
    if (!this.#parts.length) return undefined;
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
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const codeOf = (e: unknown): number =>
  isObj(e) && !(e instanceof DOMException) && typeof e.code === "number" && Number.isInteger(e.code)
    ? e.code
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
export class LineJsonRpcProcess {
  readonly #opts: LineRpcOptions;
  readonly #handlers: LineRpcHandlers;
  readonly #proc;
  #next = 0;
  #closed = false;
  readonly #pending = new Map<number, (v: unknown, err?: Error) => void>();
  constructor(opts: LineRpcOptions, handlers: LineRpcHandlers) {
    this.#opts = opts;
    this.#handlers = handlers;
    this.#proc = spawn(opts.executable, [...opts.args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "inherit"],
    });
    const lines = new LineSplitter((l) => this.#receive(l));
    this.#proc.stdout.on("data", (c: Buffer) => lines.push(c));
    this.#proc.stdout.on("end", () => {
      const tail = lines.end();
      if (tail !== undefined) this.#receive(tail, true);
    });
    this.#proc.stdin.on("error", (e) => this.close(e));
    this.#proc.on("error", (e) => this.close(e));
    this.#proc.on("close", (code, sig) =>
      this.close(new Error(`${opts.name} exited (${sig ?? code})`)),
    );
  }
  #receive(line: string, last = false): void {
    if (this.#closed || !line.trim()) return;
    try {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (!isObj(msg)) throw new Error(`Invalid ${this.#opts.name} message`);
      if (typeof msg.method === "string") {
        if (typeof msg.id === "number" || typeof msg.id === "string")
          void this.#handlers
            .onRequest(msg.method, msg.params)
            .then((result) => !this.#closed && this.#send({ id: msg.id, result }))
            .catch(
              (e: unknown) =>
                !this.#closed &&
                this.#send({
                  id: msg.id,
                  error: {
                    code: codeOf(e),
                    message: e instanceof Error ? e.message : "Request failed",
                  },
                }),
            );
        else if (msg.id === undefined) this.#handlers.onNotification(msg.method, msg.params);
      } else if (typeof msg.id === "number") {
        const call = this.#pending.get(msg.id);
        if (!call) return;
        this.#pending.delete(msg.id);
        const e = msg.error;
        if (e === undefined) call(msg.result);
        else
          call(
            undefined,
            isObj(e)
              ? new RpcError(
                  typeof e.code === "number" ? e.code : -32603,
                  typeof e.message === "string" ? e.message : "Unknown error",
                  e.data,
                )
              : new RpcError(-32603, typeof e === "string" ? e : "Unknown error"),
          );
      }
    } catch (e) {
      if (!last)
        this.close(e instanceof Error ? e : new Error(`Invalid ${this.#opts.name} message`));
    }
  }
  #send(m: Record<string, unknown>): void {
    if (this.#closed) throw new Error(`${this.#opts.name} is closed`);
    this.#proc.stdin.write(
      `${JSON.stringify(this.#opts.jsonrpc ? { jsonrpc: "2.0", ...m } : m)}\n`,
    );
  }
  request<T>(method: string, params: unknown, timeoutMs = this.#opts.timeoutMs): Promise<T> {
    if (this.#closed) return Promise.reject(new Error(`${this.#opts.name} is closed`));
    const id = ++this.#next;
    return new Promise<T>((res, rej) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.#pending.delete(id);
              rej(new Error(`${this.#opts.name} timed out: ${method}`));
            }, timeoutMs)
          : undefined;
      const settle = (v: unknown, err?: Error) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        if (err) rej(err);
        else res(v as T);
      };
      this.#pending.set(id, settle);
      try {
        this.#send({ id, method, params });
      } catch (e) {
        settle(undefined, e instanceof Error ? e : new Error(String(e)));
      }
    });
  }
  notify(method: string, params: unknown): void {
    if (!this.#closed) this.#send({ method, params });
  }
  get closed(): boolean {
    return this.#closed;
  }
  get waiting(): number {
    return this.#pending.size;
  }
  close(reason = new Error(`${this.#opts.name} closed`)): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#proc.stdin.end();
    const child = this.#proc;
    if (child.exitCode === null && child.signalCode === null)
      setTimeout(
        () => child.exitCode === null && child.signalCode === null && child.kill("SIGKILL"),
        1000,
      ).unref();
    const calls = [...this.#pending.values()];
    this.#pending.clear();
    for (const c of calls) c(undefined, reason);
    this.#handlers.onExit(reason);
  }
}
