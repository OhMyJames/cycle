import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { ndJsonStream, type Stream } from "@agentclientprotocol/sdk/experimental/v2";
import { SocketAdapter } from "./socket-adapter.ts";

export type ServerChannel = {
  stream: Stream;
  close: () => void;
};

export class AlreadyRunningError extends Error {
  constructor(path: string) {
    super(`Something is already listening on ${path}`);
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
    const socket = await Bun.connect({
      unix: path,
      socket: { data() {}, open() {}, close() {}, error() {} },
    });
    socket.end();
    return true;
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === "ECONNRESET";
  }
};

export const listenUnix = async (options: {
  path: string;
  onConnection: (channel: ServerChannel) => void;
  onListening?: () => void;
}): Promise<{ close: () => void }> => {
  const { path } = options;
  const folder = dirname(path);
  const existed = await lstat(folder).then(
    () => true,
    () => false,
  );
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!existed) await chmod(folder, 0o700).catch(() => undefined);
  const found = await lstat(path).catch(() => undefined);
  if (found !== undefined) {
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
          open(socket) {
            const adapter = new SocketAdapter();
            adapter.attach(socket);
            socket.data = { adapter };
            options.onConnection({
              stream: ndJsonStream(adapter.writable, adapter.readable),
              close: () => socket.end(),
            });
          },
          data(socket, chunk) {
            socket.data.adapter.data(chunk);
          },
          drain(socket) {
            socket.data.adapter.drain();
          },
          close(socket) {
            socket.data.adapter.close();
          },
          error(socket) {
            socket.data.adapter.close();
          },
        },
      });
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "EADDRINUSE")
        throw new AlreadyRunningError(path);
      throw error;
    } finally {
      process.umask(before);
    }
  })();
  try {
    options.onListening?.();
    await chmod(path, 0o600);
  } catch (error) {
    server.stop(true);
    await rm(path, { force: true });
    throw error;
  }
  return {
    close: () => {
      server.stop(true);
      void rm(path, { force: true });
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
  const toDaemon = io.stdin.pipeTo(adapter.writable).catch(() => undefined);
  const toClient = adapter.readable.pipeTo(io.stdout).catch(() => undefined);
  await Promise.race([toDaemon, toClient]);
  socket.end();
};
