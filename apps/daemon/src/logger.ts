import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { type Fields, LEVELS, type Level, type Logger, silentLogger } from "@cycle/harness";
import { redactText } from "./redact.ts";

export { type Fields, LEVELS, type Level, type Logger, silentLogger };

const MAX_VALUE = 500;

const shown = (value: string | number | boolean): string => {
  if (typeof value !== "string") return String(value);
  let text = redactText(value);
  if (text.length > MAX_VALUE) text = `${text.slice(0, MAX_VALUE)}…(${value.length} chars)`;
  return /[\s"=\\]/.test(text) || text === "" ? JSON.stringify(text) : text;
};

export const formatLine = (
  time: Date,
  level: Level,
  event: string,
  fields: Fields = {},
): string => {
  const parts = [time.toISOString(), level.toUpperCase().padEnd(5), event];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    parts.push(`${key}=${shown(value)}`);
  }
  return `${parts.join(" ")}\n`;
};

export const errorText = (error: unknown, stack = false): string => {
  if (!(error instanceof Error)) return String(error);
  return stack && error.stack !== undefined ? error.stack : error.message;
};

export type FileLoggerOptions = {
  path: string;
  level: Level;
  maxBytes: number;
  files: number;
  echo?: (line: string) => void;
  now?: () => Date;
};

export type FileLogger = Logger & { close(): void };

export const fileLogger = (options: FileLoggerOptions): FileLogger => {
  const { path, maxBytes, files } = options;
  const threshold = LEVELS.indexOf(options.level);
  const now = options.now ?? (() => new Date());
  let fd: number | undefined;
  let size = 0;
  const open = () => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    fd = openSync(path, "a", 0o600);
    chmodSync(path, 0o600);
    size = fstatSync(fd).size;
  };
  const rotate = () => {
    if (fd !== undefined) closeSync(fd);
    fd = undefined;
    rmSync(`${path}.${files}`, { force: true });
    for (let i = files - 1; i >= 1; i--) {
      if (existsSync(`${path}.${i}`)) renameSync(`${path}.${i}`, `${path}.${i + 1}`);
    }
    if (files >= 1) renameSync(path, `${path}.1`);
    else rmSync(path, { force: true });
    open();
  };
  let broken = false;
  const write = (level: Level, event: string, fields?: Fields) => {
    if (LEVELS.indexOf(level) > threshold) return;
    const line = formatLine(now(), level, event, fields);
    options.echo?.(line);
    if (broken) return;
    try {
      if (fd === undefined) open();
      const bytes = Buffer.byteLength(line);
      if (size > 0 && size + bytes > maxBytes) rotate();
      writeSync(fd as number, line);
      size += bytes;
    } catch {
      broken = true;
    }
  };
  return {
    error: (event, fields) => write("error", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    info: (event, fields) => write("info", event, fields),
    debug: (event, fields) => write("debug", event, fields),
    close: () => {
      if (fd !== undefined) closeSync(fd);
      fd = undefined;
    },
  };
};

export const tailLines = (text: string, count: number): string => {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.length === 0 ? "" : `${lines.slice(-count).join("\n")}\n`;
};
