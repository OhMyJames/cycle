import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  clearSessionEnvRoot,
  ensurePrivateModeDir,
  formatShellExports,
  isSafeSessionEntryName,
  shellSingleQuote,
  writePrivateFileAtomic,
} from "@cycle/harness";

export const AGY_ENV_FILE = ".zshenv";
export { clearSessionEnvRoot as clearSessionEnvDirs, shellSingleQuote as shellWord };

export const envFileText = (variables: Record<string, string>): string => {
  const exports = formatShellExports(variables);
  return exports === ""
    ? ""
    : `if [ -n "$ZSH_VERSION" ] && [ -r "$HOME/.zshenv" ]; then . "$HOME/.zshenv"; fi\n${exports}unset ZDOTDIR BASH_ENV\n`;
};

export const writeSessionEnvDir = (
  root: string,
  sessionId: string,
  variables: Record<string, string>,
): string | undefined => {
  if (!isSafeSessionEntryName(sessionId)) return undefined;
  const dir = join(root, sessionId);
  const text = envFileText(variables);
  if (text === "") {
    rmSync(dir, { recursive: true, force: true });
    return undefined;
  }
  ensurePrivateModeDir(root);
  ensurePrivateModeDir(dir);
  writePrivateFileAtomic(join(dir, AGY_ENV_FILE), text);
  return dir;
};
