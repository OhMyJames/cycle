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
import { isListening } from "./transport/server.ts";

export const START_LOCK_FILE = "daemon.lock";
export const DEFAULT_STARTUP_BUDGET_MS = 15_000;
const FRESH_EMPTY_LOCK_MS = 2_000;

export type StaleLockReason = "dead_pid" | "empty_expired" | "startup_timeout";

export type StartLockOptions = {
  socketPath?: string;
  startupBudgetMs?: number;
  now?: () => number;
  listening?: (socket: string) => Promise<boolean>;
};

export type StartLockHolder = {
  pid?: number;
  ageMs: number;
  stale: boolean;
  reason?: StaleLockReason;
  ino?: number;
};

export type ReclaimedLock = {
  pid?: number;
  ageMs: number;
  reason: StaleLockReason;
};

export type StartLock = {
  path: string;
  reclaimed?: ReclaimedLock;
  release: () => void;
};

export type AcquireStartLockResult =
  | { acquired: true; lock: StartLock }
  | { acquired: false; holder: { pid?: number; ageMs: number } };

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

export const inspectStartLock = async (
  dataDir: string,
  opts: StartLockOptions = {},
): Promise<StartLockHolder | undefined> => {
  const path = startLockPath(dataDir);
  let text: string;
  let stat: ReturnType<typeof statSync>;
  try {
    text = readFileSync(path, "utf8");
    stat = statSync(path);
  } catch {
    return undefined;
  }
  const now = opts.now ?? Date.now;
  const ageMs = Math.max(0, Math.round(now() - stat.mtimeMs));
  const pid = Number(text.trim());
  if (!Number.isInteger(pid) || pid <= 0) {
    return ageMs < FRESH_EMPTY_LOCK_MS
      ? { ageMs, stale: false, ino: stat.ino }
      : { ageMs, stale: true, reason: "empty_expired", ino: stat.ino };
  }
  if (!isPidAlive(pid)) {
    return { pid, ageMs, stale: true, reason: "dead_pid", ino: stat.ino };
  }
  if (opts.socketPath) {
    const checkListening = opts.listening ?? isListening;
    if (await checkListening(opts.socketPath)) {
      return { pid, ageMs, stale: false, ino: stat.ino };
    }
  }
  const budget = opts.startupBudgetMs ?? DEFAULT_STARTUP_BUDGET_MS;
  if (ageMs >= budget) {
    return { pid, ageMs, stale: true, reason: "startup_timeout", ino: stat.ino };
  }
  return { pid, ageMs, stale: false, ino: stat.ino };
};

export const isStartLocked = async (
  dataDir: string,
  opts: StartLockOptions = {},
): Promise<boolean> => {
  const holder = await inspectStartLock(dataDir, opts);
  return holder !== undefined && !holder.stale;
};

export const tryAcquireStartLock = async (
  dataDir: string,
  opts: StartLockOptions = {},
): Promise<AcquireStartLockResult> => {
  const key = resolve(dataDir);
  mkdirSync(key, { recursive: true, mode: 0o700 });
  const path = startLockPath(key);
  let reclaimed: ReclaimedLock | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        acquired: true,
        lock: {
          path,
          ...(reclaimed ? { reclaimed } : {}),
          release: () => {
            if (released) return;
            released = true;
            try {
              const current = Number(readFileSync(path, "utf8").trim());
              if (current === process.pid) rmSync(path, { force: true });
            } catch {}
          },
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const holder = await inspectStartLock(key, opts);
      if (!holder) continue;
      if (!holder.stale) {
        return {
          acquired: false,
          holder: {
            ...(holder.pid !== undefined ? { pid: holder.pid } : {}),
            ageMs: holder.ageMs,
          },
        };
      }
      reclaimed = {
        ...(holder.pid !== undefined ? { pid: holder.pid } : {}),
        ageMs: holder.ageMs,
        reason: holder.reason ?? "dead_pid",
      };
      try {
        if (holder.ino === undefined || statSync(path).ino === holder.ino) {
          rmSync(path, { force: true });
        }
      } catch {}
    }
  }
  const holder = await inspectStartLock(key, opts);
  return {
    acquired: false,
    holder: {
      ...(holder?.pid !== undefined ? { pid: holder.pid } : {}),
      ageMs: holder?.ageMs ?? 0,
    },
  };
};
