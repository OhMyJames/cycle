import {
  checkEnvironment,
  environmentVariables,
  META,
  type Scripts,
  type SessionEnvironment,
  secretKey,
  summarizeEnvironment,
} from "@cycle/protocol";
import type { SessionEntry } from "./index-file.ts";
import { readSecrets, withoutSecrets } from "./secrets.ts";

export const environmentOf = (entry: SessionEntry): SessionEnvironment | undefined => {
  const kept = entry.environment;
  if (typeof kept !== "object" || kept === null) return undefined;
  if (!checked.has(kept)) {
    const result = checkEnvironment(kept);
    checked.set(kept, result.ok ? result.environment : undefined);
  }
  return checked.get(kept);
};

const checked = new WeakMap<object, SessionEnvironment | undefined>();

export const commandVariables = (entry: SessionEntry | undefined): Record<string, string> =>
  entry === undefined ? {} : environmentVariables(environmentOf(entry));

export const shellVariables = async (
  entry: SessionEntry | undefined,
  dataDir: string,
): Promise<{ variables: Record<string, string>; scrub: (text: string) => string }> =>
  shellVariablesOf(entry === undefined ? undefined : environmentOf(entry), dataDir);

export const shellVariablesOf = async (
  environment: SessionEnvironment | undefined,
  dataDir: string,
): Promise<{ variables: Record<string, string>; scrub: (text: string) => string }> => {
  const variables = environmentVariables(environment);
  const secrets = environment?.secrets ?? [];
  if (secrets.length === 0) return { variables, scrub: (text) => text };
  const held = await readSecrets(dataDir);
  const values: string[] = [];
  for (const secret of secrets) {
    const { name } = secret;
    const value = held[secretKey(secret)];
    if (value === undefined) continue;
    variables[name] = value;
    values.push(value);
  }
  return { variables, scrub: (text) => withoutSecrets(text, values) };
};

export const environmentRowMeta = (entry: SessionEntry): Record<string, unknown> => {
  const environment = environmentOf(entry);
  return {
    ...(environment !== undefined ? { [META.environment]: summarizeEnvironment(environment) } : {}),
    ...(entry.worktree !== undefined ? { [META.worktree]: entry.worktree } : {}),
  };
};

export const scriptFor = (
  scripts: Scripts | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined => {
  if (scripts === undefined) return undefined;
  const own =
    platform === "darwin"
      ? scripts.macos
      : platform === "win32"
        ? scripts.windows
        : platform === "linux"
          ? scripts.linux
          : undefined;
  const chosen = own ?? scripts.default;
  return chosen !== undefined && chosen.trim() !== "" ? chosen : undefined;
};
