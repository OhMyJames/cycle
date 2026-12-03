export type Spawned = {
  stdin: { write(data: string): void; end(): void };
  stdout: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(): void;
};

export type Spawn = (cmd: string[], opts: { cwd: string; env: Record<string, string> }) => Spawned;

export const bunSpawn: Spawn = (cmd, opts) => {
  const p = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const write = (d: string) => {
    p.stdin.write(d);
    p.stdin.flush();
  };
  return {
    stdin: { write, end: () => p.stdin.end() },
    stdout: p.stdout,
    exited: p.exited,
    kill: () => p.kill(),
  };
};

type Message = { id?: string | number | null; method?: string };
type Id = string | number;
type Waiter = { id: Id; resolve: (message: unknown) => void };

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const rpcErr = (id: Id | null, code: number, message: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});
const sseFrame = (msg: unknown) =>
  new TextEncoder().encode(`event: message\ndata: ${JSON.stringify(msg)}\n\n`);

const MAX_LINE = 16 * 1024 * 1024;
const MAX_WAITING = 256;

export class StdioBridge {
  readonly #process: Spawned;
  readonly #pending = new Map<string, Waiter>();
  readonly #sent = new Map<string, number>();
  #next = 0;
  readonly #streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  #waiting: unknown[] = [];
  #ended = false;
  #stopped = false;
  readonly ended: Promise<void>;

  constructor(process: Spawned, onEnd: (failed: boolean) => void) {
    this.#process = process;
    let answered = false;
    this.ended = (async () => {
      const dec = new TextDecoder();
      let buf = "";
      try {
        for await (const chunk of process.stdout) {
          buf += dec.decode(chunk, { stream: true });
          if (buf.length > MAX_LINE && !buf.includes("\n")) break;
          for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line !== "") {
              answered = true;
              this.#received(line);
            }
          }
        }
      } catch {}
      process.kill();
      this.#end();
      onEnd(!answered && !this.#stopped);
    })();
  }

  #received(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const m = msg as Message;
    if (m.method === undefined && m.id !== undefined && m.id !== null) {
      const key = String(m.id);
      const w = this.#pending.get(key);
      if (w !== undefined) {
        this.#settle(key, w);
        w.resolve({ ...(msg as object), id: w.id });
      }
      return;
    }
    if (this.#streams.size === 0) {
      this.#waiting.push(msg);
      if (this.#waiting.length > MAX_WAITING) this.#waiting.shift();
      return;
    }
    const ev = sseFrame(msg);
    for (const s of this.#streams) s.enqueue(ev);
  }

  #settle = (key: string, w: Waiter): void => {
    this.#pending.delete(key);
    this.#sent.delete(JSON.stringify(w.id));
  };

  #drop(ours: number): boolean {
    const key = String(ours);
    const w = this.#pending.get(key);
    if (w === undefined) return false;
    this.#settle(key, w);
    w.resolve(rpcErr(w.id, -32800, "Request cancelled"));
    return true;
  }

  #end(): void {
    if (this.#ended) return;
    this.#ended = true;
    for (const w of this.#pending.values())
      w.resolve(rpcErr(w.id, -32603, "The connector stopped"));
    this.#pending.clear();
    this.#sent.clear();
    for (const s of this.#streams) {
      try {
        s.close();
      } catch {}
    }
    this.#streams.clear();
  }

  stop(): void {
    this.#stopped = true;
    this.#process.kill();
    this.#end();
  }

  async handle(req: Request): Promise<Response> {
    if (this.#ended) return json(502, { error: "The connector stopped" });
    if (req.method === "DELETE") {
      this.stop();
      return new Response(null, { status: 200 });
    }
    if (req.method === "GET") {
      if (!(req.headers.get("accept") ?? "").includes("text/event-stream"))
        return new Response(null, { status: 405 });
      let mine: ReadableStreamDefaultController<Uint8Array> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start: (c) => {
          mine = c;
          this.#streams.add(c);
          for (const msg of this.#waiting) c.enqueue(sseFrame(msg));
          this.#waiting = [];
        },
        cancel: () => {
          if (mine !== undefined) this.#streams.delete(mine);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    }
    if (req.method !== "POST") return new Response(null, { status: 405 });
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json(400, rpcErr(null, -32700, "Parse error"));
    }
    if (this.#ended) return json(502, { error: "The connector stopped" });
    const batch = Array.isArray(body);
    const replies: Promise<unknown>[] = [];
    const asked: number[] = [];
    for (const msg of (batch ? body : [body]) as Message[]) {
      if (typeof msg !== "object" || msg === null) continue;
      let sent: unknown = msg;
      if (msg.method !== undefined && msg.id !== undefined && msg.id !== null) {
        const id = msg.id;
        const agentKey = JSON.stringify(id);
        if (this.#sent.has(agentKey)) {
          replies.push(Promise.resolve(rpcErr(id, -32600, "Request id already in use")));
          continue;
        }
        const ours = ++this.#next;
        this.#sent.set(agentKey, ours);
        asked.push(ours);
        replies.push(new Promise((resolve) => this.#pending.set(String(ours), { id, resolve })));
        sent = { ...msg, id: ours };
      }
      if (msg.method === "notifications/cancelled") {
        const params = (msg as { params?: { requestId?: unknown } }).params;
        if (params?.requestId === undefined) continue;
        const ours = this.#sent.get(JSON.stringify(params.requestId));
        if (ours === undefined) continue;
        this.#drop(ours);
        sent = { ...msg, params: { ...params, requestId: ours } };
      }
      this.#process.stdin.write(`${JSON.stringify(sent)}\n`);
    }
    if (replies.length === 0) return new Response(null, { status: 202 });
    const onAbort = () => {
      for (const ours of asked) {
        if (this.#drop(ours) && !this.#ended) {
          const cancel = {
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: ours, reason: "The request was abandoned" },
          };
          this.#process.stdin.write(`${JSON.stringify(cancel)}\n`);
        }
      }
    };
    if (req.signal.aborted) onAbort();
    else req.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const answers = await Promise.all(replies);
      return json(200, batch ? answers : answers[0]);
    } finally {
      req.signal.removeEventListener("abort", onAbort);
    }
  }
}
