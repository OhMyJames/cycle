import { rmSync } from "node:fs";
import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { ndJsonStream, type Stream } from "@agentclientprotocol/sdk/experimental/v2";

export type SocketLike = { write(data: Uint8Array): number; end(): void };
export type ServerChannel = { stream: Stream; close: () => void };

export class SocketAdapter {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  #controller!: ReadableStreamDefaultController<Uint8Array>;
  #socket: SocketLike | undefined;
  #drained: (() => void) | undefined;
  #closed = false;

  constructor() {
    this.readable = new ReadableStream<Uint8Array>({
      start: (c) => {
        this.#controller = c;
      },
    });
    this.writable = new WritableStream<Uint8Array>({
      write: (chunk) => this.#writeAll(chunk),
      close: () => this.#socket?.end(),
      abort: () => this.#socket?.end(),
    });
  }

  attach(socket: SocketLike): void {
    this.#socket = socket;
  }
  data(chunk: Uint8Array): void {
    if (!this.#closed) this.#controller.enqueue(new Uint8Array(chunk));
  }
  drain(): void {
    this.#drained?.();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#controller.close();
    } catch {}
    this.#drained?.();
  }

  async #writeAll(chunk: Uint8Array): Promise<void> {
    let rest = chunk;
    while (rest.length > 0) {
      if (this.#closed || !this.#socket) throw new Error("The connection is closed");
      const written = this.#socket.write(rest);
      if (written >= rest.length) return;
      rest = rest.subarray(Math.max(written, 0));
      await new Promise<void>((r) => {
        this.#drained = r;
      });
      this.#drained = undefined;
    }
  }
}

export class AlreadyRunningError extends Error {
  constructor(path: string, message = `Something is already listening on ${path}`) {
    super(message);
    this.name = "AlreadyRunningError";
  }
}

export class NotASocketError extends Error {
  constructor(path: string) {
    super(`${path} exists and is not a socket, so it is left as it is; choose another --socket`);
    this.name = "NotASocketError";
  }
}

export const isListening = async (path: string): Promise<boolean> => {
  try {
    const sock = await Bun.connect({
      unix: path,
      socket: { data() {}, open() {}, close() {}, error() {} },
    });
    sock.end();
    return true;
  } catch (e) {
    return (e as { code?: unknown } | null)?.code === "ECONNRESET";
  }
};

export const listenUnix = async (opts: {
  path: string;
  onConnection: (channel: ServerChannel) => void;
  onListening?: () => void;
}): Promise<{ close: () => void }> => {
  const { path } = opts;
  const folder = dirname(path);
  const existed = await lstat(folder).then(
    () => true,
    () => false,
  );
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!existed) await chmod(folder, 0o700).catch(() => undefined);
  const found = await lstat(path).catch(() => undefined);
  if (found) {
    if (!found.isSocket()) throw new NotASocketError(path);
    if (await isListening(path)) throw new AlreadyRunningError(path);
    await rm(path, { force: true });
  }
  const before = process.umask(0o177);
  const server = (() => {
    try {
      return Bun.listen<{ adapter: SocketAdapter }>({
        unix: path,
        socket: {
          open(s) {
            const adapter = new SocketAdapter();
            adapter.attach(s);
            s.data = { adapter };
            opts.onConnection({
              stream: ndJsonStream(adapter.writable, adapter.readable),
              close: () => s.end(),
            });
          },
          data(s, chunk) {
            s.data.adapter.data(chunk);
          },
          drain(s) {
            s.data.adapter.drain();
          },
          close(s) {
            s.data.adapter.close();
          },
          error(s) {
            s.data.adapter.close();
          },
        },
      });
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code === "EADDRINUSE")
        throw new AlreadyRunningError(path);
      throw e;
    } finally {
      process.umask(before);
    }
  })();
  try {
    opts.onListening?.();
    await chmod(path, 0o600);
  } catch (e) {
    server.stop(true);
    await rm(path, { force: true });
    throw e;
  }
  return {
    close: () => {
      server.stop(true);
      try {
        rmSync(path, { force: true });
      } catch {}
    },
  };
};

export const bridgeStdio = async (
  path: string,
  io: { stdin: ReadableStream<Uint8Array>; stdout: WritableStream<Uint8Array> },
): Promise<void> => {
  const adapter = new SocketAdapter();
  const socket = await Bun.connect({
    unix: path,
    socket: {
      open(s) {
        adapter.attach(s);
      },
      data(_s, chunk) {
        adapter.data(chunk);
      },
      drain() {
        adapter.drain();
      },
      close() {
        adapter.close();
      },
      error() {
        adapter.close();
      },
    },
  });
  adapter.attach(socket);
  await Promise.race([
    io.stdin.pipeTo(adapter.writable).catch(() => undefined),
    adapter.readable.pipeTo(io.stdout).catch(() => undefined),
  ]);
  socket.end();
};
