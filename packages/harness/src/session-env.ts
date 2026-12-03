import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A name a shell can export. The daemon refuses any other; one that comes anyway is left out, never quoted in. */
export const isShellEnvName = (name: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);

/** A session id safe to use as a file or directory name (UUIDs and similar). */
export const isSafeSessionEntryName = (sessionId: string): boolean =>
  /^[A-Za-z0-9-]+$/.test(sessionId);

/** A value as one single-quoted shell word: nothing in it is expanded. */
export const shellSingleQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** Formats exportable variables as `export NAME='...'\n` lines in order. */
export const formatShellExports = (variables: Record<string, string>): string =>
  Object.entries(variables)
    .filter(([name]) => isShellEnvName(name))
    .map(([name, value]) => `export ${name}=${shellSingleQuote(value)}\n`)
    .join("");

/** Ensures `dir` exists with mode `0700` (even if an earlier umask created it looser). */
export const ensurePrivateModeDir = (dir: string): void => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
};

/** Writes `text` to `file` (`0600`) via a per-PID sibling temporary file and atomic rename. */
export const writePrivateFileAtomic = (file: string, text: string): void => {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, file);
};

/** Removes a directory or file tree written by a former daemon start. */
export const clearSessionEnvRoot = (root: string): void => {
  rmSync(root, { recursive: true, force: true });
};

/**
 * Writes `<dir>/<sessionId>.sh` (`0700` folder, `0600` file) with `export` lines, or removes it and returns
 * `undefined` when there are no exportable variables.
 */
export const writeSessionEnvFile = (
  dir: string,
  sessionId: string,
  variables: Record<string, string>,
): string | undefined => {
  if (!isSafeSessionEntryName(sessionId)) return undefined;
  const file = join(dir, `${sessionId}.sh`);
  const text = formatShellExports(variables);
  if (text === "") {
    rmSync(file, { force: true });
    return undefined;
  }
  ensurePrivateModeDir(dir);
  writePrivateFileAtomic(file, text);
  return file;
};
