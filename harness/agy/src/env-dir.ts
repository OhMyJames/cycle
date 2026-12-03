// The session's environment variables (docs/protocol.md §6 "环境", CYC-314) reach the shell commands `agy` runs,
// and nothing else: not the `agy` process itself, whose environment stays the daemon's explicit allowlist (AGENTS.md).
// `agy` runs commands through a non-interactive shell (`zsh -c` on macOS without `-f`, `bash -c` on Linux) and passes
// `ZDOTDIR` / `BASH_ENV` through without interpreting them itself. The daemon writes `<dataDir>/agy-env/<sessionId>/.zshenv`
// (folder 0700, file 0600, atomic rename) and clears `<dataDir>/agy-env` each time it starts.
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

/** The startup file inside a session's `ZDOTDIR`, also referenced by `BASH_ENV`. */
export const AGY_ENV_FILE = ".zshenv";

export { clearSessionEnvRoot as clearSessionEnvDirs, shellSingleQuote as shellWord };

/**
 * The file's text: optionally sources `$HOME/.zshenv` when running under zsh, exports each session variable in order,
 * then unsets `ZDOTDIR` and `BASH_ENV` so interactive/login subshells keep `$HOME` and nested shells can override
 * variables without re-sourcing the file. Empty string when there are no exportable variables.
 */
export const envFileText = (variables: Record<string, string>): string => {
  const exports = formatShellExports(variables);
  if (exports === "") return "";
  return (
    'if [ -n "$ZSH_VERSION" ] && [ -r "$HOME/.zshenv" ]; then . "$HOME/.zshenv"; fi\n' +
    exports +
    "unset ZDOTDIR BASH_ENV\n"
  );
};

/**
 * Writes this session's variables to `<root>/<sessionId>/.zshenv` (directories 0700, file 0600) and returns the
 * session directory path (suitable for `ZDOTDIR`), or removes it and returns undefined when there are none.
 */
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
