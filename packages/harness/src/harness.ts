import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type AgentRuntimeValue, parseSecretsFile } from "@cycle/protocol";
import type { AgentDefinition, HarnessModelProviders } from "./agents.ts";
import type { Logger } from "./logger.ts";
import { systemProxyFill } from "./system-proxy.ts";

export const protectedFiles = (dataDir: string, extra: readonly string[] = []): string[] => {
  const paths = new Set<string>();
  for (const path of [
    join(dataDir, "cycle.db"),
    join(dataDir, "cycle.db-wal"),
    join(dataDir, "cycle.db-shm"),
    join(dataDir, "secrets.env"),
    join(dataDir, "providers.json"),
    join(dataDir, "gateway.json"),
    join(dataDir, "team-provider.json"),
    join(dataDir, "executor.token"),
    ...extra,
  ]) {
    paths.add(path);
    try {
      paths.add(realpathSync(path));
    } catch {
      try {
        paths.add(join(realpathSync(dirname(path)), basename(path)));
      } catch {}
    }
  }
  return [...paths];
};

export const agentProtectedFiles = (
  dataDir: string,
  executor?: { tokenFile?: string | undefined },
): string[] => {
  const executorFiles =
    executor === undefined
      ? []
      : [
          join(dataDir, "config.json"),
          ...(executor.tokenFile !== undefined ? [executor.tokenFile] : []),
        ];
  return protectedFiles(dataDir, executorFiles);
};

export const hasSecrets = (dataDir: string): boolean => {
  try {
    return (
      Object.keys(parseSecretsFile(readFileSync(join(dataDir, "secrets.env"), "utf8"))).length > 0
    );
  } catch {
    return false;
  }
};

export const executorOf = (config: unknown): { tokenFile?: string | undefined } | undefined => {
  if (typeof config !== "object" || config === null || !("executor" in config)) return undefined;
  const executor = (config as { executor?: unknown }).executor;
  return typeof executor === "object" && executor !== null
    ? (executor as { tokenFile?: string | undefined })
    : undefined;
};

export interface AgentRuntimeSettingsReader {
  fileError(): string | undefined;
  revisionOf(agent: string): number;
  overridesOf(agent: string): Record<string, AgentRuntimeValue>;
  effective<T extends Record<string, AgentRuntimeValue>>(
    agent: string,
    defaults: T,
    configValues: Partial<T>,
  ): { values: T; overrides: string[]; revision: number };
}

export function harnessEnv(
  config: { allowEnv: readonly string[]; env: Record<string, string> },
  inherited: Record<string, string | undefined>,
  defaults: Record<string, string> = {},
): Record<string, string> {
  const env = { ...defaults };
  for (const name of config.allowEnv) {
    if (Object.hasOwn(defaults, name)) continue;
    const value = inherited[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...systemProxyFill(config.allowEnv, inherited, config.env), ...config.env };
}

export type HarnessContext<TConfig = unknown> = {
  config: TConfig;
  dataDir: string;
  inherited: Record<string, string | undefined>;
  self?: string[] | undefined;
  log?: Logger | undefined;
  agentSettings?: AgentRuntimeSettingsReader | undefined;
  providers?: HarnessModelProviders | undefined;
  protectedFiles?: (() => string[]) | undefined;
  hasSecrets?: (() => boolean) | undefined;
};

export type HarnessCliContext<TConfig = unknown> = Pick<
  HarnessContext<TConfig>,
  "config" | "dataDir" | "inherited"
>;

export type Harness<TConfig = unknown> = {
  id: string;
  name: string;
  runAdapter: () => Promise<void>;
  binary?: string;
  companions?: string[];
  definition: (context: HarnessContext<TConfig>) => AgentDefinition;
  storageDir?: (context: HarnessCliContext<TConfig>) => string | undefined;
  cli?: {
    executable: (context?: HarnessCliContext<TConfig>) => string | undefined;
    env: (context: HarnessCliContext<TConfig>) => Record<string, string>;
    args?: string[];
    login: string[];
    directories?: string[];
    prepare?: (context: HarnessCliContext<TConfig>, env: Record<string, string>) => Promise<void>;
  };
};
