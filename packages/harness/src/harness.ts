import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type AgentRuntimeValue, parseSecretsFile } from "@cycle/protocol";
import type { AgentDefinition, HarnessModelProviders } from "./agents.ts";
import type { Logger } from "./logger.ts";
import { systemProxyFill } from "./system-proxy.ts";

export const protectedFiles = (dataDir: string, extra: readonly string[] = []): string[] => {
  const paths = new Set<string>();
  for (const path of [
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

/** Read-only view of Cycle-managed per-agent runtime overrides (`<dataDir>/agent-settings.json`). */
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

/** The allowed host variables, harness defaults, missing system proxies and explicit overrides, in that order. */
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

/** What a harness is given to make its agent from: nothing of the daemon's own environment but what is named here. */
export type HarnessContext<TConfig = unknown> = {
  config: TConfig;
  dataDir: string;
  /** The daemon's own environment, to take the allowed names from. Never handed on whole (AGENTS.md). */
  inherited: Record<string, string | undefined>;
  /** Optional command override to run `adapter <id>` out-of-process; when omitted, adapters run in-process. */
  self?: string[] | undefined;
  log?: Logger | undefined;
  /**
   * The daemon's own live per-agent runtime overrides (`<dataDir>/agent-settings.json`), for env and limits read at
   * each start (hot reload). Absent only when a test makes a definition by hand.
   */
  agentSettings?: AgentRuntimeSettingsReader | undefined;
  /** The owner's model providers, which an agent that can serve them reads at each start. Absent in a test's hand-made definition. */
  providers?: HarnessModelProviders | undefined;
  /** Absolute paths of host secret/credential files that agents must be denied reading (evaluated at each launch). */
  protectedFiles?: (() => string[]) | undefined;
  /** Whether the host vault holds any secrets right now (evaluated at each launch). */
  hasSecrets?: (() => boolean) | undefined;
};

/** What a harness's own command line is given: no daemon, so no live runtime settings. */
export type HarnessCliContext<TConfig = unknown> = Pick<
  HarnessContext<TConfig>,
  "config" | "dataDir" | "inherited"
>;

/**
 * One agent the daemon is built with: its adapter, its binary, its own command line. Everything outside the daemon's
 * core that has to know an agent by name reads it from here (harnesses.ts lists them), so a new one is a new entry:
 *
 * - `cycle adapter <id>` runs `runAdapter`;
 * - `cycle <id> <args>` and `cycle login <id>` run its `cli`;
 * - `scripts/build.ts` ships its `binary` and `companions` beside the daemon;
 * - `config.json` has a section named `id` (config.ts).
 */
export type Harness<TConfig = unknown> = {
  /** The agent's id: also its adapter's subcommand, its section in `config.json` and its command. */
  id: string;
  name: string;
  /** Runs the adapter on this process's stdin and stdout, until the connection closes. */
  runAdapter: () => Promise<void>;
  /** The file name its own binary is shipped under, beside the daemon. Absent: it ships none. */
  binary?: string;
  /**
   * Executables the binary runs from its own directory, shipped beside it under the same names, taken from beside
   * the binary's source. Codex starts `codex-code-mode-host` there for every tool call in code mode; without it each
   * call fails before it runs. Absent: none.
   */
  companions?: string[];
  definition: (context: HarnessContext<TConfig>) => AgentDefinition;
  /**
   * The agent's own Cycle-managed data directory (for storage inspection and cache cleanup in storage.ts).
   * Separate from `HOME` because agents like Claude and Codex keep the host `HOME` while isolating in their
   * own config directory (CYC-401). Absent: falls back to `cli.env(...).HOME`.
   */
  storageDir?: (context: HarnessCliContext<TConfig>) => string | undefined;
  /** Its own command line, run with the environment the daemon gives the agent. Absent: it has none to run. */
  cli?: {
    /** The binary to run: the shipped one, else the machine's. */
    executable: (context?: HarnessCliContext<TConfig>) => string | undefined;
    env: (context: HarnessCliContext<TConfig>) => Record<string, string>;
    /** Put before every command it is given (its own options that must always hold). Absent: none. */
    args?: string[];
    /** The arguments that sign in. */
    login: string[];
    /**
     * Variables of `env` naming a directory the agent needs and does not make itself: made (private) before it runs.
     * Absent: none.
     */
    directories?: string[];
    /** Optional per-invocation setup run after `directories` are created and before spawning the CLI. */
    prepare?: (context: HarnessCliContext<TConfig>, env: Record<string, string>) => Promise<void>;
  };
};
