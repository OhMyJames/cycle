import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, truncateSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { Duplex, Readable, Writable } from "node:stream";
import { ndJsonStream, type Stream } from "@agentclientprotocol/sdk/experimental/v2";

type Env = Record<string, string>;
export type Channel = { stream: Stream; close: () => void; diagnostics?: () => string };
export type CommandOptions = { command: string[]; env?: Env; cwd?: string };
export type LocalDaemonOptions = {
  dataDir: string;
  daemon: string[];
  env?: Env;
  socket?: string;
  wait?: { total: number; step: number };
};
export type SshOptions = {
  host: string;
  command: string[];
  ssh?: string;
  args?: string[];
  env?: Env;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const webStream = (w: Writable, r: Readable) =>
  ndJsonStream(
    Writable.toWeb(w) as WritableStream<Uint8Array>,
    Readable.toWeb(r) as unknown as ReadableStream<Uint8Array>,
  );
const fmtTail = (dir: string, k: string, f: string, n: number) => {
  const p = join(dir, f);
  try {
    const t = readFileSync(p, "utf8").trim().slice(-n);
    return t ? `Its ${k} (${p}):\n${t}` : "";
  } catch {
    return "";
  }
};
const daemonLogTail = (d: string) =>
  [fmtTail(d, "log", "daemon.log", 1500), fmtTail(d, "output", "daemon.out", 1000)]
    .filter(Boolean)
    .join("\n");

export const connectUnix = (path: string): Promise<Channel> =>
  new Promise((resolve, reject) => {
    const sock = connect(path);
    const fail = (err: Error) => {
      sock.destroy();
      reject(err);
    };
    const onTimeout = () => fail(new Error(`Timed out connecting to ${path}`));
    sock.once("error", fail).setTimeout(2_000, onTimeout);
    sock.once("connect", () => {
      sock
        .setTimeout(0)
        .off("error", fail)
        .on("error", () => sock.destroy());
      const { readable, writable } = Duplex.toWeb(sock);
      const stream = ndJsonStream(
        writable as WritableStream<Uint8Array>,
        readable as unknown as ReadableStream<Uint8Array>,
      );
      resolve({ stream, close: () => sock.destroy() });
    });
  });

const tryUnix = (s: string) => connectUnix(s).catch(() => undefined);

export const localDaemonChannel = async (o: LocalDaemonOptions): Promise<Channel> => {
  const socket = o.socket ?? join(o.dataDir, "daemon.sock");
  const live = await tryUnix(socket);
  if (live) return live;
  const [program, ...prefix] = o.daemon;
  if (!program) throw new Error("No daemon command to run");
  mkdirSync(o.dataDir, { recursive: true, mode: 0o700 });
  const output = join(o.dataDir, "daemon.out");
  try {
    if (statSync(output).size > 1_000_000) truncateSync(output, 0);
  } catch {}
  const fd = openSync(output, "a", 0o600);
  let exited = false;
  try {
    const args = [...prefix, "serve", "--data-dir", o.dataDir, "--socket", socket];
    const opts = {
      detached: true,
      stdio: ["ignore", fd, fd] as ["ignore", number, number],
      ...(o.env ? { env: o.env } : {}),
    };
    const done = () => {
      exited = true;
    };
    spawn(program, args, opts).once("error", done).once("exit", done).unref();
  } finally {
    closeSync(fd);
  }
  const { total, step } = o.wait ?? { total: 30_000, step: 50 };
  const deadline = Date.now() + total;
  for (;;) {
    const ch = await tryUnix(socket);
    if (ch) return ch;
    if (exited || Date.now() > deadline) {
      await sleep(50);
      const retry = await tryUnix(socket);
      if (retry) return retry;
      const said = daemonLogTail(o.dataDir);
      throw new Error(
        `The daemon did not start: nothing is listening on ${socket}${said ? `\n${said}` : ""}`,
      );
    }
    await sleep(step);
  }
};

export const commandChannel = (o: CommandOptions): Channel => {
  const [program, ...args] = o.command;
  if (!program) throw new Error("No command to run");
  const opts = {
    stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
    ...(o.env ? { env: o.env } : {}),
    ...(o.cwd ? { cwd: o.cwd } : {}),
  };
  const child = spawn(program, args, opts);
  child.on("error", () => child.stdin.destroy());
  child.stdin.on("error", () => undefined);
  let said = "";
  child.stderr.on("data", (c: Buffer) => {
    said = `${said}${c.toString()}`.slice(-2000);
    process.stderr.write(c);
  });
  return {
    diagnostics: () => said.trim(),
    stream: webStream(child.stdin, child.stdout),
    close: () => child.kill(),
  };
};

const SSH_BASE = ["-T", "-o", "BatchMode=yes", "-o", "ServerAliveInterval=15"];
export const sshCommand = (o: SshOptions): string[] => [
  o.ssh ?? "ssh",
  ...SSH_BASE,
  ...(o.args ?? []),
  "--",
  o.host,
  ...o.command,
];
export const sshChannel = (o: SshOptions): Channel =>
  commandChannel({ command: sshCommand(o), ...(o.env ? { env: o.env } : {}) });
