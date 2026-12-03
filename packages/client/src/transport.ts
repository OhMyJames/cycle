// The half of the transport a client uses. It must run in Electron's main process, which is Node
// and not Bun, so it uses node:net, node:fs and node:child_process and nothing of Bun's own API (scripts/check.ts checks).
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, truncateSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { Duplex, Readable, Writable } from "node:stream";
import { ndJsonStream, type Stream } from "@agentclientprotocol/sdk/experimental/v2";

/** One end of a connection: ACP messages in and out, and a way to hang up. */
export type Channel = {
  stream: Stream;
  close: () => void;
  /** What the far side said besides the protocol (a program's standard error): why it failed, if it did. */
  diagnostics?: () => string;
};

const OUTPUT_LIMIT = 1_000_000;

const tailOf = (path: string, chars: number): string => {
  try {
    return readFileSync(path, "utf8").trim().slice(-chars);
  } catch {
    return "";
  }
};

const daemonLogTail = (dataDir: string): string => {
  const log = join(dataDir, "daemon.log");
  const out = join(dataDir, "daemon.out");
  return [
    tailOf(log, 1500) !== "" ? `Its log (${log}):\n${tailOf(log, 1500)}` : "",
    tailOf(out, 1000) !== "" ? `Its output (${out}):\n${tailOf(out, 1000)}` : "",
  ]
    .filter((part) => part !== "")
    .join("\n");
};

/** Connects to a daemon's unix socket. */
export const connectUnix = (path: string): Promise<Channel> =>
  new Promise((resolve, reject) => {
    const socket = connect(path);
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.once("error", fail);
    socket.setTimeout(2_000, () => fail(new Error(`Timed out connecting to ${path}`)));
    socket.once("connect", () => {
      socket.setTimeout(0);
      socket.off("error", fail);
      // A socket that errors later just ends: the stream closes and the client reconnects.
      socket.on("error", () => socket.destroy());
      const { readable, writable } = Duplex.toWeb(socket);
      resolve({
        stream: ndJsonStream(
          writable as WritableStream<Uint8Array>,
          readable as unknown as ReadableStream<Uint8Array>,
        ),
        close: () => socket.destroy(),
      });
    });
  });

export type LocalDaemonOptions = {
  dataDir: string;
  /** Command prefix to run `serve` when the daemon is not yet listening. */
  daemon: string[];
  env?: Record<string, string>;
  socket?: string;
  wait?: { total: number; step: number };
};

/**
 * Connects directly to the local daemon's Unix socket (`<dataDir>/daemon.sock`) with zero resident proxy process.
 * If nothing is listening yet, starts a detached `serve` daemon first and waits until the socket accepts connections.
 */
export const localDaemonChannel = async (options: LocalDaemonOptions): Promise<Channel> => {
  const socket = options.socket ?? join(options.dataDir, "daemon.sock");
  try {
    return await connectUnix(socket);
  } catch {}
  const [program, ...prefix] = options.daemon;
  if (program === undefined) throw new Error("No daemon command to run");
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const output = join(options.dataDir, "daemon.out");
  try {
    if (statSync(output).size > OUTPUT_LIMIT) truncateSync(output, 0);
  } catch {}
  const fd = openSync(output, "a", 0o600);
  let exited = false;
  try {
    const child = spawn(
      program,
      [...prefix, "serve", "--data-dir", options.dataDir, "--socket", socket],
      {
        detached: true,
        stdio: ["ignore", fd, fd],
        ...(options.env !== undefined ? { env: options.env } : {}),
      },
    );
    child.once("error", () => {
      exited = true;
    });
    child.once("exit", () => {
      exited = true;
    });
    child.unref();
  } finally {
    closeSync(fd);
  }
  const wait = options.wait ?? { total: 30_000, step: 50 };
  const started = Date.now();
  for (;;) {
    try {
      return await connectUnix(socket);
    } catch {}
    if (exited || Date.now() - started > wait.total) {
      await new Promise((r) => setTimeout(r, 50));
      try {
        return await connectUnix(socket);
      } catch {}
      const said = daemonLogTail(options.dataDir);
      throw new Error(
        `The daemon did not start: nothing is listening on ${socket}${said !== "" ? `\n${said}` : ""}`,
      );
    }
    await new Promise((r) => setTimeout(r, wait.step));
  }
};

export type CommandOptions = {
  command: string[];
  /** The child's whole environment. Default: this process's. */
  env?: Record<string, string>;
  cwd?: string;
};

/** Runs a command and speaks ACP over its stdin and stdout. */
export const commandChannel = (options: CommandOptions): Channel => {
  const [program, ...args] = options.command;
  if (program === undefined) throw new Error("No command to run");
  const child = spawn(program, args, {
    stdio: ["pipe", "pipe", "pipe"],
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
  });
  // A command that cannot start (no such program) ends the stream rather than crashing the process.
  child.on("error", () => child.stdin.destroy());
  child.stdin.on("error", () => undefined);
  // What it says on standard error is the reason it failed (ssh: "Permission denied", the shell: "No such
  // file"). The last of it is kept for whoever has to tell the user, and it still reaches this process's own.
  let said = "";
  child.stderr.on("data", (chunk: Buffer) => {
    said = `${said}${chunk.toString()}`.slice(-2000);
    process.stderr.write(chunk);
  });
  return {
    diagnostics: () => said.trim(),
    stream: ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    ),
    close: () => {
      child.kill();
    },
  };
};

export type SshOptions = {
  /** What `ssh` takes: `host`, `user@host`, or an alias from ~/.ssh/config. */
  host: string;
  /** What to run on the far side. It must speak ACP on stdin and stdout: `cycle proxy`. */
  command: string[];
  /** The ssh program. Replaceable for tests. */
  ssh?: string;
  /** Extra arguments, before the host. */
  args?: string[];
  env?: Record<string, string>;
};

/**
 * Reaches a daemon over ssh. It uses the system's `ssh`, so keys, known_hosts and ~/.ssh/config all
 * apply and nothing of ssh is reimplemented. BatchMode is on: there is no one to type a password,
 * and a prompt would hang the connection.
 */
export const sshChannel = (options: SshOptions): Channel => {
  return commandChannel({
    command: sshCommand(options),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
};

/**
 * The program and arguments that run `options.command` on the host. The one place that decides how ssh is called, so
 * anything else that runs something there (the app updating a daemon) is called the same way.
 */
export const sshCommand = (options: SshOptions): string[] => [
  options.ssh ?? "ssh",
  "-T",
  "-o",
  "BatchMode=yes",
  "-o",
  "ServerAliveInterval=15",
  ...(options.args ?? []),
  // Whatever the host is, it is the host: ssh reads a word that starts with "-" as an option unless this ends them
  // (-oProxyCommand=... would run a command here).
  "--",
  options.host,
  ...options.command,
];
