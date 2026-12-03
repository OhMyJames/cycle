// The session's environment variables (docs/protocol.md §6 "环境") reach the commands Claude runs, and nothing else:
// not the Claude process, whose environment is the daemon's explicit allowlist (AGENTS.md). Claude Code sources the
// file named by CLAUDE_ENV_FILE before each Bash command (checked with the SDK's 0.3.327 binary, 2026-11-24).
import {
  clearSessionEnvRoot,
  formatShellExports,
  shellSingleQuote,
  writeSessionEnvFile,
} from "@cycle/harness";

export {
  clearSessionEnvRoot as clearSessionEnvFiles,
  formatShellExports as envFileText,
  shellSingleQuote as shellWord,
  writeSessionEnvFile,
};
