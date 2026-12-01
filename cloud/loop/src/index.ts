// Public entry point for embedding the Loop control plane inside `cloud/gateway` (CYC-595).

export {
  type ApiTracker,
  type LoopApi,
  LoopApiHandler,
  type ProjectApi,
  type ProjectScope,
} from "./api.ts";
export { type ProjectUnit, type SetUpOptions, setUpProject } from "./assemble.ts";
export type { Config as LoopConfig } from "./config.ts";
export {
  type CloudProject,
  type ConfigFile,
  deliveryRepoParentDir,
  isVirtualRepoRoot,
  ProjectSettingsSchema,
  parseRepoSlug,
  projectConfigFile,
  type Tuning,
  TuningSchema,
} from "./config-file.ts";
export { DB_FILE, openDb } from "./db/db.ts";
export {
  importProjectDb,
  ProjectImportRefused,
  type ProjectImportResult,
} from "./db/import-project.ts";
export { SqliteStore } from "./db/store.ts";
export {
  createGate,
  gateStep,
  idleIntervalMs,
  runLoops,
  WATCH_TICK_MS,
  workerSpecs,
} from "./loop.ts";
export { daemonWorkspace } from "./ports/daemon-workspace.ts";
export { initDeliveryRepo } from "./ports/git.ts";
export {
  DaemonSessions,
  DaemonUnavailableError,
  SharedDaemonClient,
  type WorktreeClient,
} from "./ports/sessions.ts";
export { runCommand } from "./runner.ts";
export { answerLoopMessage, type LoopRpcMessage, type LoopRpcResponse } from "./server.ts";
