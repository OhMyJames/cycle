import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const isShellEnvName = (name: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);

export const isSafeSessionEntryName = (sessionId: string): boolean =>
  /^[A-Za-z0-9-]+$/.test(sessionId);

export const shellSingleQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

export const formatShellExports = (variables: Record<string, string>): string =>
  Object.entries(variables)
    .filter(([name]) => isShellEnvName(name))
    .map(([name, value]) => `export ${name}=${shellSingleQuote(value)}\n`)
    .join("");

export const ensurePrivateModeDir = (dir: string): void => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
};

export const writePrivateFileAtomic = (file: string, text: string): void => {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, file);
};

export const clearSessionEnvRoot = (root: string): void => {
  rmSync(root, { recursive: true, force: true });
};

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
