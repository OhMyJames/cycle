import { homedir } from "node:os";
import { join } from "node:path";

export const DATA_DIR_ENV = "CYCLE_HOME";

export const defaultDataDir = (env: Record<string, string | undefined> = process.env): string =>
  env[DATA_DIR_ENV] ?? join(homedir(), ".cycle");

export const dbPath = (dataDir: string): string => join(dataDir, "cycle.db");
export const appVersionPath = (dataDir: string): string => join(dataDir, "app-version");
export const sessionsDir = (dataDir: string): string => join(dataDir, "sessions");
export const blobsDir = (dataDir: string): string => join(dataDir, "blobs");
export const extensionsDir = (dataDir: string): string => join(dataDir, "extensions");
export const indexPath = (dataDir: string): string => join(dataDir, "index.json");
export const defaultsPath = (dataDir: string): string => join(dataDir, "agent-defaults.json");
export const agentSettingsPath = (dataDir: string): string => join(dataDir, "agent-settings.json");
export const optionsCachePath = (dataDir: string): string => join(dataDir, "agent-options.json");
export const trustPath = (dataDir: string): string => join(dataDir, "trust.json");
export const providersPath = (dataDir: string): string => join(dataDir, "providers.json");
export const secretsPath = (dataDir: string): string => join(dataDir, "secrets.env");
export const gatewayPath = (dataDir: string): string => join(dataDir, "gateway.json");
export const teamProviderPath = (dataDir: string): string => join(dataDir, "team-provider.json");
export const executorTokenPath = (dataDir: string): string => join(dataDir, "executor.token");
export const executorReposDir = (dataDir: string): string => join(dataDir, "executor-repos");
