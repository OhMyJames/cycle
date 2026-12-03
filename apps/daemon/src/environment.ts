import {
  checkEnvironment,
  environmentVariables,
  META,
  type Scripts,
  type SessionEnvironment,
  secretKey,
  summarizeEnvironment,
} from "@cycle/protocol";
import { gitEnv } from "./git.ts";
import type { SessionEntry } from "./index-file.ts";
import { readSecrets, withoutSecrets } from "./secrets.ts";

const checked = new WeakMap<object, SessionEnvironment | undefined>();
const KEEP_BYTES = 8 * 1024;

export const SETUP_TIMEOUT_MS = 10 * 60_000;
export const CLEANUP_TIMEOUT_MS = 60_000;
export type ScriptResult = { ok: boolean; output: string };

export const environmentOf = (entry: SessionEntry): SessionEnvironment | undefined => {
  const kept = entry.environment;
  if (typeof kept !== "object" || kept === null) return undefined;
  if (!checked.has(kept)) {
    const result = checkEnvironment(kept);
    checked.set(kept, result.ok ? result.environment : undefined);
  }
  return checked.get(kept);
};

export const commandVariables = (entry: SessionEntry | undefined): Record<string, string> =>
  entry === undefined ? {} : environmentVariables(environmentOf(entry));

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
    const value = held[secretKey(secret)];
    if (value === undefined) continue;
    variables[secret.name] = value;
    values.push(value);
  }
  return { variables, scrub: (text) => withoutSecrets(text, values) };
};

export const shellVariables = (entry: SessionEntry | undefined, dataDir: string) =>
  shellVariablesOf(entry === undefined ? undefined : environmentOf(entry), dataDir);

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

export const runScript = async (
  script: string,
  options: { cwd: string; variables: Record<string, string>; timeoutMs: number; shell?: string },
): Promise<ScriptResult> => {
  const shell = options.shell ?? process.env.SHELL ?? "/bin/sh";
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([shell, "-c", script], {
      cwd: options.cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...gitEnv(), ...options.variables, CYCLE_WORKTREE: options.cwd },
    });
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : String(error) };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, options.timeoutMs);
  try {
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const all = `${out}${err}`;
    const output = all.length > KEEP_BYTES ? all.slice(-KEEP_BYTES) : all;
    return timedOut
      ? { ok: false, output: `${output}\n(timed out after ${options.timeoutMs} ms)`.trim() }
      : { ok: code === 0, output };
  } finally {
    clearTimeout(timer);
  }
};
