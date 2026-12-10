import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";

export const START_LOCK_FILE = "daemon.lock";
const FRESH_EMPTY_LOCK_MS = 2_000;

const heldInProcess = new Set<string>();

export const startLockPath = (dataDir: string): string => join(resolve(dataDir), START_LOCK_FILE);

export const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export const readStartLockHolder = (dataDir: string): { pid?: number; alive: boolean } => {
  const path = startLockPath(dataDir);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { alive: false };
  }
  const pid = Number(text.trim());
  if (Number.isInteger(pid) && pid > 0) return { pid, alive: isPidAlive(pid) };
  try {
    const age = Date.now() - statSync(path).mtimeMs;
    if (age < FRESH_EMPTY_LOCK_MS) return { alive: true };
  } catch {}
  return { alive: false };
};

export const isStartLocked = (dataDir: string): boolean => {
  const key = resolve(dataDir);
  return heldInProcess.has(key) || readStartLockHolder(key).alive;
};

export type StartLock = { path: string; release: () => void };

export const tryAcquireStartLock = (dataDir: string): StartLock | undefined => {
  const key = resolve(dataDir);
  if (heldInProcess.has(key)) return undefined;
  mkdirSync(key, { recursive: true, mode: 0o700 });
  const path = startLockPath(key);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      heldInProcess.add(key);
      let released = false;
      return {
        path,
        release: () => {
          if (released) return;
          released = true;
          heldInProcess.delete(key);
          try {
            const current = Number(readFileSync(path, "utf8").trim());
            if (current === process.pid) rmSync(path, { force: true });
          } catch {}
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (readStartLockHolder(key).alive) return undefined;
      try {
        rmSync(path, { force: true });
      } catch {}
    }
  }
  return undefined;
};
