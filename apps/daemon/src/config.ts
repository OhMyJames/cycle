import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, lstat } from "node:fs/promises";
import { join } from "node:path";
import { AgyConfigSchema } from "@cycle/harness-agy";
import { ClaudeConfigSchema } from "@cycle/harness-claude";
import { CodexConfigSchema } from "@cycle/harness-codex";
import {
  type AgentConfigFileStatus,
  GatewayBaseUrlSchema,
  GatewayTokenSchema,
} from "@cycle/protocol";
import { z } from "zod";
import { defaultDataDir } from "./data-dir.ts";
import { isSafeRepoSlug } from "./executor-repos.ts";

/** Terminals' settings when `config.json` names none. The environment is who and where, never a key. */
export const TERMINAL_DEFAULTS = {
  allowEnv: ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LC_*", "TMPDIR"],
  maxPerSession: 8,
  max: 32,
  scrollback: 5000,
};

/**
 * `<dataDir>/config.json`. Everything an agent may see is written here or named here: the daemon
 * hands an agent nothing it was not told to (AGENTS.md), because its own environment holds keys that
 * override a user's login and bill an API.
 */
export const ConfigSchema = z.object({
  agy: AgyConfigSchema,
  codex: CodexConfigSchema,
  claude: ClaudeConfigSchema,
  /**
   * Terminals the person opens beside a session (docs/protocol.md §8 "终端"). Their environment is not the daemon's:
   * only the variables named here are passed (a name ending in `*` is a prefix), then `TERM`, `COLORTERM`, `SHELL`,
   * `CLICOLOR` and, on a Mac with no locale, a UTF-8 `LANG`.
   */
  terminal: z
    .object({
      allowEnv: z.array(z.string()).default(TERMINAL_DEFAULTS.allowEnv),
      /** Terminals one session may have, exited ones not yet closed included. */
      maxPerSession: z.number().int().min(1).max(100).default(TERMINAL_DEFAULTS.maxPerSession),
      /** Terminals the daemon may have in all. */
      max: z.number().int().min(1).max(500).default(TERMINAL_DEFAULTS.max),
      /** Lines a terminal keeps above its screen, for a client that attaches later. */
      scrollback: z.number().int().min(0).max(100_000).default(TERMINAL_DEFAULTS.scrollback),
    })
    .default(TERMINAL_DEFAULTS),
  /** What is let go when nothing is happening (docs/daemon.md "空闲回收"、"空闲退出"). 0 turns either off. */
  idle: z
    .object({
      /**
       * A session's agent process, once it has had nothing to do and nobody attached this long, is ended (about
       * 230 MB each for Claude). The session stays; its next prompt starts and resumes the agent.
       */
      agentMinutes: z.number().min(0).default(10),
      /**
       * The same for a session a client is still attached to: the desktop stays attached to every session it has
       * shown, so without this their agents (agy's three processes each, 30-150 MB a worker) live as long as the app.
       * The session stays; its next prompt starts and resumes the agent.
       */
      attachedAgentMinutes: z.number().min(0).default(60),
      /**
       * The daemon itself, once no client has been connected and no session has been doing anything this long, stops.
       * Nothing is lost; the next `cycle proxy` (a client connecting) starts it again.
       */
      exitMinutes: z.number().min(0).default(30),
    })
    .default({ agentMinutes: 10, attachedAgentMinutes: 60, exitMinutes: 30 }),
  /**
   * The daemon updating itself (docs/daemon.md "自动更新"): with a new version ready and no quiet moment, after
   * `drainAfterMinutes` it stops starting turns and waits for the running ones; `forceAfterMinutes` after that it
   * switches whatever is still working. 0 turns the next step off.
   */
  update: z
    .object({
      drainAfterMinutes: z.number().min(0).default(15),
      forceAfterMinutes: z.number().min(0).default(15),
    })
    .default({ drainAfterMinutes: 15, forceAfterMinutes: 15 }),
  /** The daemon's own log, `<dataDir>/daemon.log` (docs/daemon.md "日志"). Events only, never content. */
  log: z
    .object({
      /** `debug` adds sessions loaded and clients attaching; `warn` and `error` keep only what went wrong. */
      level: z.enum(["error", "warn", "info", "debug"]).default("info"),
      /** Past this size the file is rotated. */
      maxBytes: z.number().int().min(10_000).default(1_000_000),
      /** Rotated files kept beside the current one: the log takes at most maxBytes × (files + 1). */
      files: z.number().int().min(0).max(20).default(3),
    })
    .default({ level: "info", maxBytes: 1_000_000, files: 3 }),
  /**
   * Optional outbound cloud Loop executor connection (docs/protocol.md §20, CYC-595).
   * Connects to `<gatewayUrl>/loop/executor` using a privileged `loop:executor` token and serves only `ExecutorFacing`.
   */
  executor: z
    .object({
      /** Gateway base URL (`https:` or loopback `http:`), without query, fragment, or trailing slash. */
      gatewayUrl: GatewayBaseUrlSchema,
      /** Inline `cyc_gw_` executor token. Prefer `tokenFile` so secrets stay out of `config.json`. */
      token: GatewayTokenSchema.optional(),
      /** Path to a `0600` file holding the executor token (default `<dataDir>/executor.token`). */
      tokenFile: z.string().startsWith("/").optional(),
      /** Optional mapping from `<owner>/<repo>` slug to a local git repository root. */
      repos: z.record(z.string(), z.string().startsWith("/")).optional(),
    })
    .refine(
      (cfg) =>
        cfg.repos === undefined || Object.keys(cfg.repos).every((slug) => isSafeRepoSlug(slug)),
      "executor.repos keys must be safe <owner>/<repo> slugs",
    )
    .optional(),
});
export type Config = z.infer<typeof ConfigSchema>;
export type ExecutorConfig = NonNullable<Config["executor"]>;

export type Paths = {
  dataDir: string;
  socket: string;
  config: string;
  /** The daemon's log (docs/daemon.md "日志"). */
  log: string;
  /** What a daemon started in the background writes to its stdout and stderr: what the runtime says as it dies. */
  output: string;
};

export const pathsFor = (dataDir: string, socket?: string): Paths => ({
  dataDir,
  socket: socket ?? join(dataDir, "daemon.sock"),
  config: join(dataDir, "config.json"),
  log: join(dataDir, "daemon.log"),
  output: join(dataDir, "daemon.out"),
});

export const loadConfig = async (path: string): Promise<Config> => {
  const file = Bun.file(path);
  if (!(await file.exists())) return ConfigSchema.parse({});
  try {
    return ConfigSchema.parse(JSON.parse(await file.text()));
  } catch (error) {
    throw new Error(`${path} cannot be read: ${error instanceof Error ? error.message : error}`);
  }
};

/**
 * `config.json` holds tokens in the clear (`env`), and the user creates it by hand with whatever mode their umask
 * gave. If anyone but the owner can read or write it, take that away (the owner's own bits stay) and return the mode
 * it had. Undefined when it was fine, is missing, is a symlink (its target may be shared; not ours to change), or the
 * platform has no such modes. Anything else that goes wrong is thrown.
 */
export const secureConfigFile = async (path: string): Promise<number | undefined> => {
  if (process.platform === "win32") return undefined;
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const mode = info.mode & 0o777;
  if (info.isSymbolicLink() || (mode & 0o077) === 0) return undefined;
  await chmod(path, mode & 0o700);
  return mode;
};

export type ConfigFileSnapshotOptions = {
  path: string;
  /** `mtimeMs` captured when the daemon loaded `config.json` at startup; undefined when the file did not exist then. */
  loadedMtimeMs?: number | undefined;
  /** Startup load error, if any. */
  startupError?: string | undefined;
};

/** Capture `config.json`'s mtime at daemon startup for later `stale` comparison. */
export const captureConfigMtime = (path: string): number | undefined => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
};

/**
 * Sanitize `config.json` read/parse errors so secret values under `env` (e.g. near a syntax error)
 * can never be echoed over L1. Reports only error category or schema field paths, never raw snippets.
 */
const sanitizeConfigError = (err: unknown): string => {
  if (err instanceof SyntaxError) return "Invalid JSON syntax in config.json";
  if (
    typeof err === "object" &&
    err !== null &&
    Array.isArray((err as { issues?: unknown }).issues)
  ) {
    const issues = (err as { issues: { path?: unknown }[] }).issues;
    const paths = issues
      .map((issue) => (Array.isArray(issue.path) ? issue.path.map(String).join(".") : ""))
      .filter((p) => p !== "");
    if (paths.length > 0) {
      return `Invalid config.json fields: ${[...new Set(paths)].slice(0, 5).join(", ")}`;
    }
    return "Invalid config.json schema";
  }
  return "Could not read config.json";
};

/**
 * Inspect `config.json` strictly read-only: whether it exists, whether its mtime changed since startup (`stale`),
 * and whether its current contents fail JSON/schema validation. Never returns any env values or raw file snippets.
 */
export const readConfigFileStatus = (options: ConfigFileSnapshotOptions): AgentConfigFileStatus => {
  const exists = existsSync(options.path);
  let currentMtimeMs: number | undefined;
  if (exists) {
    try {
      currentMtimeMs = statSync(options.path).mtimeMs;
    } catch {
      currentMtimeMs = undefined;
    }
  }
  const stale =
    options.loadedMtimeMs === undefined
      ? exists
      : !exists || (currentMtimeMs !== undefined && currentMtimeMs !== options.loadedMtimeMs);

  let error = options.startupError !== undefined ? "Invalid config.json at startup" : undefined;
  if (exists) {
    try {
      ConfigSchema.parse(JSON.parse(readFileSync(options.path, "utf8")));
      error = undefined;
    } catch (err) {
      error = sanitizeConfigError(err);
    }
  }

  return {
    path: options.path,
    exists,
    stale,
    ...(error !== undefined ? { error } : {}),
  };
};

export { defaultDataDir };
