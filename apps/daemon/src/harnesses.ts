import type { AgentDefinition, Harness, Logger } from "@cycle/harness";
import { agyHarness } from "@cycle/harness-agy";
import { claudeHarness } from "@cycle/harness-claude";
import { codexHarness } from "@cycle/harness-codex";
import type { AgentSettings } from "./agent-settings.ts";
import type { Config } from "./config.ts";
import type { ModelProviders } from "./providers.ts";
import { agentProtectedFiles, hasSecrets } from "./secrets.ts";

export const HARNESSES: readonly Harness<Config>[] = [claudeHarness, codexHarness, agyHarness];

export const agentsFor =
  (
    config: Config,
    dataDir: string,
    inherited: Record<string, string | undefined> = process.env,
    log?: Logger,
    harnesses: readonly Harness<Config>[] = HARNESSES,
    self?: string[],
  ): ((agentSettings: AgentSettings, providers: ModelProviders) => AgentDefinition[]) =>
  (agentSettings, providers) =>
    harnesses.map((harness) =>
      harness.definition({
        config,
        dataDir,
        inherited,
        ...(self !== undefined ? { self } : {}),
        agentSettings,
        providers,
        protectedFiles: () =>
          agentProtectedFiles(
            dataDir,
            config.executor?.tokenFile !== undefined
              ? { tokenFile: config.executor.tokenFile }
              : undefined,
          ),
        hasSecrets: () => hasSecrets(dataDir) || config.executor !== undefined,
        ...(log !== undefined ? { log } : {}),
      }),
    );
