import { readdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

export const logFileFor = (logFile: string, pid = process.pid, seq?: number): string => {
  const ext = extname(logFile);
  return join(
    dirname(logFile),
    `${basename(logFile, ext)}.${seq === undefined ? pid : `${pid}.${seq}`}${ext}`,
  );
};

export const LOG_KEEP = 40;
export const LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export const pruneLogs = (
  logFile: string,
  options: {
    current?: string;
    keep?: number;
    maxAgeMs?: number;
    now?: number;
    alive?: (pid: number) => boolean;
  } = {},
): string[] => {
  const [dir, ext] = [dirname(logFile), extname(logFile)];
  const stem = basename(logFile, ext);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const [own, runRe] = [
    new RegExp(`^${esc(stem)}(\\.\\d+)*${esc(ext)}(\\.\\d+)*$`),
    new RegExp(`^${esc(stem)}\\.(\\d+)\\.`),
  ];
  const alive = options.alive ?? isAlive;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const files = names
    .flatMap((name) => {
      const full = join(dir, name);
      const pid = Number(runRe.exec(name)?.[1]);
      if (
        !own.test(name) ||
        full === options.current ||
        (Number.isInteger(pid) && pid > 0 && alive(pid))
      )
        return [];
      try {
        return [{ path: full, mtime: statSync(full).mtimeMs }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.mtime - a.mtime);
  const [keep, maxAge, now] = [
    options.keep ?? LOG_KEEP,
    options.maxAgeMs ?? LOG_MAX_AGE_MS,
    options.now ?? Date.now(),
  ];
  const removed: string[] = [];
  files.forEach((f, i) => {
    if (i < keep - 1 && now - f.mtime <= maxAge) return;
    try {
      unlinkSync(f.path);
      removed.push(f.path);
    } catch {}
  });
  return removed;
};
