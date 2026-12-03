import { closeSync, mkdirSync, openSync, readFileSync, statSync, truncateSync } from "node:fs";
import type { Paths } from "./config.ts";
import { selfCommand } from "./self.ts";
import { bridgeStdio, isListening } from "./transport/server.ts";

const OUTPUT_LIMIT = 1_000_000;

export const logPath = (paths: Paths): string => paths.log;

const tailOf = (path: string, chars: number): string => {
  try {
    return readFileSync(path, "utf8").trim().slice(-chars);
  } catch {
    return "";
  }
};

export const logTail = (paths: Paths): string =>
  [
    tailOf(paths.log, 1500) !== "" ? `Its log (${paths.log}):\n${tailOf(paths.log, 1500)}` : "",
    tailOf(paths.output, 1000) !== ""
      ? `Its output (${paths.output}):\n${tailOf(paths.output, 1000)}`
      : "",
  ]
    .filter((part) => part !== "")
    .join("\n");

export const startDetached = (
  paths: Paths,
  command: string[] = selfCommand(),
): { exited: () => boolean; pid: number } => {
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  try {
    if (statSync(paths.output).size > OUTPUT_LIMIT) truncateSync(paths.output, 0);
  } catch {}
  const fd = openSync(paths.output, "a", 0o600);
  try {
    const child = Bun.spawn(
      [...command, "serve", "--data-dir", paths.dataDir, "--socket", paths.socket],
      { detached: true, stdin: "ignore", stdout: fd, stderr: fd, env: process.env },
    );
    child.unref();
    return { exited: () => child.exitCode !== null, pid: child.pid };
  } finally {
    closeSync(fd);
  }
};

export const proxy = async (
  paths: Paths,
  io: { stdin: ReadableStream<Uint8Array>; stdout: WritableStream<Uint8Array> },
  wait = { total: 30_000, step: 50 },
): Promise<void> => {
  if (!(await isListening(paths.socket))) {
    const daemon = startDetached(paths);
    const started = Date.now();
    while (!(await isListening(paths.socket))) {
      if (daemon.exited() || Date.now() - started > wait.total) {
        await Bun.sleep(50);
        const said = logTail(paths);
        throw new Error(
          `The daemon did not start: nothing is listening on ${paths.socket}${
            said !== "" ? `\n${said}` : ""
          }`,
        );
      }
      await Bun.sleep(wait.step);
    }
  }
  await bridgeStdio(paths.socket, io);
};
