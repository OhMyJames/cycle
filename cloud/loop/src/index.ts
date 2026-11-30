// Public entry point for embedding the Loop control plane inside `cloud/gateway` (CYC-595).

export { type ApiTracker, type LoopApi, LoopApiHandler, type ProjectApi } from "./api.ts";
export { type ProjectUnit, type SetUpOptions, setUpProject } from "./assemble.ts";
export type { Config as LoopConfig } from "./config.ts";
export {
  type ConfigFile,
  deliveryRepoParentDir,
  isVirtualRepoRoot,
  loadConfigFiles,
  loadMaxConcurrent,
  parseConfigFiles,
  parseRepoSlug,
} from "./config-file.ts";
export { DB_FILE, openDb } from "./db/db.ts";
export { SqliteStore } from "./db/store.ts";
export { createGate, gateStep, idleIntervalMs, runLoops, workerSpecs } from "./loop.ts";
export { daemonWorkspace } from "./ports/daemon-workspace.ts";
export { initDeliveryRepo } from "./ports/git.ts";
export {
  DaemonSessions,
  DaemonUnavailableError,
  SharedDaemonClient,
  type WorktreeClient,
} from "./ports/sessions.ts";
export { runCommand } from "./runner.ts";
export { WATCH_TICK_MS } from "./runtime.ts";
export { answerLoopMessage, type LoopRpcMessage, type LoopRpcResponse } from "./server.ts";
