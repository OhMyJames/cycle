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

export const TERMINAL_DEFAULTS = {
  allowEnv: ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LC_*", "TMPDIR"],
  maxPerSession: 8,
  max: 32,
  scrollback: 5000,
};

const UNSAFE_PROGRAMS = new Set(["sh", "bash", "zsh", "env", "sudo", "xargs", "python", "python3"]);
const programInWorktree = (name: string): boolean =>
  /^[A-Za-z0-9._+-]/.test(name) &&
  name.split("/").every((p) => /^[A-Za-z0-9._+-]+$/.test(p) && p !== "." && p !== "..");

export const ConfigSchema = z.object({
  agy: AgyConfigSchema,
  codex: CodexConfigSchema,
  claude: ClaudeConfigSchema,
  terminal: z
    .object({
      allowEnv: z.array(z.string()).default(TERMINAL_DEFAULTS.allowEnv),
      maxPerSession: z.number().int().min(1).max(100).default(TERMINAL_DEFAULTS.maxPerSession),
      max: z.number().int().min(1).max(500).default(TERMINAL_DEFAULTS.max),
      scrollback: z.number().int().min(0).max(100_000).default(TERMINAL_DEFAULTS.scrollback),
    })
    .default(TERMINAL_DEFAULTS),
  idle: z
    .object({
      agentMinutes: z.number().min(0).default(10),
      attachedAgentMinutes: z.number().min(0).default(60),
      exitMinutes: z.number().min(0).default(30),
    })
    .default({ agentMinutes: 10, attachedAgentMinutes: 60, exitMinutes: 30 }),
  update: z
    .object({
      drainAfterMinutes: z.number().min(0).default(15),
      forceAfterMinutes: z.number().min(0).default(15),
    })
    .default({ drainAfterMinutes: 15, forceAfterMinutes: 15 }),
  log: z
    .object({
      level: z.enum(["error", "warn", "info", "debug"]).default("info"),
      maxBytes: z.number().int().min(10_000).default(1_000_000),
      files: z.number().int().min(0).max(20).default(3),
    })
    .default({ level: "info", maxBytes: 1_000_000, files: 3 }),
  documents: z
    .object({
      projectKey: z.string().trim().min(1).max(128).optional(),
    })
    .optional(),
  executor: z
    .object({
      gatewayUrl: GatewayBaseUrlSchema,
      token: GatewayTokenSchema.optional(),
      tokenFile: z.string().startsWith("/").optional(),
      repos: z.record(z.string(), z.string().startsWith("/")).optional(),
      verifyPrograms: z
        .array(
          z
            .string()
            .max(256)
            .refine(programInWorktree, "a bare program name, or a path inside the worktree")
            .refine(
              (n) => !UNSAFE_PROGRAMS.has(n.split("/").at(-1) ?? ""),
              "runs whatever it is given",
            ),
        )
        .optional(),
      env: z
        .record(
          z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "a variable name"),
          z
            .string()
            .max(4096)
            .refine((v) => !v.includes("\0"), "no NUL"),
        )
        .optional(),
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
  log: string;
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
  loadedMtimeMs?: number | undefined;
  startupError?: string | undefined;
};

export const captureConfigMtime = (path: string): number | undefined => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
};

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
