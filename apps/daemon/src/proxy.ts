import * as fs from "node:fs";
import { compiled } from "@cycle/harness";
import type { Paths } from "./config.ts";
import { isStartLocked } from "./start-lock.ts";
import { bridgeStdio, isListening } from "./transport/server.ts";

const OUTPUT_LIMIT = 1_000_000;
const MAIN = new URL("./main.ts", import.meta.url).pathname;
export const selfCommand = (): string[] => [process.execPath, ...(compiled() ? [] : [MAIN])];
export const logPath = (paths: Paths): string => paths.log;

const tailOf = (path: string, chars: number): string => {
  try {
    return fs.readFileSync(path, "utf8").trim().slice(-chars);
  } catch {
    return "";
  }
};

export const logTail = (paths: Paths): string => {
  const [lg, out] = [tailOf(paths.log, 1500), tailOf(paths.output, 1000)];
  return [
    lg ? `Its log (${paths.log}):\n${lg}` : "",
    out ? `Its output (${paths.output}):\n${out}` : "",
  ]
    .filter(Boolean)
    .join("\n");
};

export const startDetached = (paths: Paths, command: string[] = selfCommand()) => {
  fs.mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  try {
    if (fs.statSync(paths.output).size > OUTPUT_LIMIT) fs.truncateSync(paths.output, 0);
  } catch {}
  const fd = fs.openSync(paths.output, "a", 0o600);
  try {
    const argv = [...command, "serve", "--data-dir", paths.dataDir, "--socket", paths.socket];
    const opts = {
      detached: true,
      stdin: "ignore" as const,
      stdout: fd,
      stderr: fd,
      env: process.env,
    };
    const child = Bun.spawn(argv, opts);
    let done = false;
    void child.exited.then(() => {
      done = true;
    });
    child.unref();
    return {
      exited: () => done || child.exitCode !== null || child.signalCode !== null,
      pid: child.pid,
    };
  } finally {
    fs.closeSync(fd);
  }
};

export const proxy = async (
  paths: Paths,
  io: { stdin: ReadableStream<Uint8Array>; stdout: WritableStream<Uint8Array> },
  wait = { total: 30_000, step: 50 },
): Promise<void> => {
  if (!(await isListening(paths.socket))) {
    const started = Date.now();
    let daemon: ReturnType<typeof startDetached> | undefined;
    while (!(await isListening(paths.socket))) {
      if (!daemon && !(await isStartLocked(paths.dataDir, { socketPath: paths.socket }))) {
        daemon = startDetached(paths);
      }
      if (daemon?.exited()) {
        if (await isStartLocked(paths.dataDir, { socketPath: paths.socket })) {
          daemon = undefined;
        } else {
          await Bun.sleep(50);
          if (await isListening(paths.socket)) break;
          const said = logTail(paths);
          const suffix = said ? `\n${said}` : "";
          throw new Error(
            `The daemon did not start: nothing is listening on ${paths.socket}${suffix}`,
          );
        }
      }
      if (Date.now() - started > wait.total) {
        await Bun.sleep(50);
        const said = logTail(paths);
        const suffix = said ? `\n${said}` : "";
        throw new Error(
          `The daemon did not start: nothing is listening on ${paths.socket}${suffix}`,
        );
      }
      await Bun.sleep(wait.step);
    }
  }
  await bridgeStdio(paths.socket, io);
};
