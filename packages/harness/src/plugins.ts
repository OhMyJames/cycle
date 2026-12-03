import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Plugin, PluginFailureReason, PluginSource } from "@cycle/protocol";
import { parseJson, tryRun } from "./util.ts";

export type { PluginFailureReason };
export type ProviderSource = Omit<PluginSource, "agentId">;
export type ProviderServer = {
  name: string;
  agentName: string;
  http?: { url: string; headers: Record<string, string> };
};
export type ProviderPlugin = Omit<Plugin, "agentId" | "servers" | "builtin" | "icon"> & {
  servers?: ProviderServer[];
};
export type BuiltinBundle = {
  root: string;
  marketplace: string;
  plugins: { name: string; version: string; dir: string; icon?: string }[];
};
export type ProviderSnapshot = {
  sources: ProviderSource[];
  installed: ProviderPlugin[];
  available: ProviderPlugin[];
};
export interface PluginProvider {
  snapshot(): Promise<ProviderSnapshot>;
  installed(): Promise<ProviderPlugin[]>;
  readonly hasServers?: boolean;
  install(id: string): Promise<void>;
  uninstall(id: string): Promise<void>;
  update(id: string): Promise<{ updated: boolean }>;
  setEnabled(id: string, enabled: boolean): Promise<void>;
  addSource(location: string): Promise<string>;
  removeSource(id: string): Promise<void>;
  refreshSource(id?: string): Promise<void>;
  ensureBuiltin?(bundle: BuiltinBundle): Promise<void>;
  ensureSession?(bundle: BuiltinBundle): Promise<void>;
}
export class HarnessPluginError extends Error {
  constructor(
    readonly reason: PluginFailureReason,
    readonly detail = "",
    fallbackPrefix = "plugin command failed",
  ) {
    super(detail === "" ? `${fallbackPrefix} (${reason})` : detail);
    this.name = "HarnessPluginError";
  }
}
export const PLUGIN_READ_TIMEOUT_MS = 30_000;
export const PLUGIN_WRITE_TIMEOUT_MS = 180_000;
export type RunPluginCommand = (
  command: readonly string[],
  options: { env: Record<string, string>; cwd: string; timeoutMs: number },
) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;
export const runPluginCli: RunPluginCommand = async (command, { env, cwd, timeoutMs }) => {
  mkdirSync(cwd, { recursive: true });
  const proc = Bun.spawn([...command], {
    env,
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) {
      timedOut = true;
      proc.kill();
    }
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
};
export const isJsonObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const readJsonObject = (filePath: string): Record<string, unknown> | undefined => {
  if (!existsSync(filePath)) return undefined;
  const p = tryRun(() => parseJson(readFileSync(filePath, "utf8")));
  return isJsonObject(p) ? p : undefined;
};
export const countMatchingFiles = (
  dir: string,
  match: (name: string) => boolean,
  depth = 3,
): number => {
  const entries = tryRun(() => readdirSync(dir)) ?? [];
  let count = 0;
  for (const name of entries) {
    const p = join(dir, name);
    const isDir = tryRun(() => statSync(p).isDirectory());
    if (isDir === true) count += depth > 0 ? countMatchingFiles(p, match, depth - 1) : 0;
    else if (isDir === false && match(name)) count += 1;
  }
  return count;
};
export const trimmedText = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
export const splitScopedPluginId = (id: string) => {
  const at = id.lastIndexOf("@");
  return at <= 0
    ? { name: id, sourceId: "" }
    : { name: id.slice(0, at), sourceId: id.slice(at + 1) };
};
export const classifyPluginCliError = (detail: string): PluginFailureReason =>
  /not found|no such|does not exist|unknown plugin|not available/i.test(detail)
    ? "not_found"
    : /unrecognized|unknown command/i.test(detail)
      ? "needs_command"
      : "failed";
export const samePath = (a: string | undefined, b: string): boolean => {
  if (a === undefined) return false;
  const real = (p: string) => tryRun(() => realpathSync(p)) ?? resolve(p);
  return real(a) === real(b);
};
export const assertSafeCliArg = (value: string, label: string): void => {
  if (value.trim() === "" || value.startsWith("-"))
    throw new HarnessPluginError("failed", `Invalid ${label}`);
};
export const dedupePluginsById = <T extends { id: string }>(
  items: readonly unknown[],
  parse: (r: unknown) => T | undefined,
): T[] => {
  const seen = new Set<string>();
  return items.flatMap((r) => {
    const p = parse(r);
    if (!p || seen.has(p.id)) return [];
    seen.add(p.id);
    return [p];
  });
};
export const execPluginCli = async <E extends Error>(
  bin: string | undefined,
  args: readonly string[],
  ctx: {
    env: Record<string, string>;
    cwd: string;
    timeoutMs: number;
    run: RunPluginCommand;
    prefixArgs?: readonly string[];
  },
  err: {
    agent: string;
    unavail: string;
    make: (r: PluginFailureReason, d: string) => E;
    prepare?: () => Promise<void> | void;
  },
): Promise<string> => {
  if (!bin) throw err.make("unavailable", err.unavail);
  mkdirSync(ctx.cwd, { recursive: true });
  await err.prepare?.();
  const res = await ctx.run([bin, ...(ctx.prefixArgs ?? []), "plugin", ...args], ctx).catch((e) => {
    throw err.make("unavailable", e instanceof Error ? e.message : String(e));
  });
  if (res.timedOut) throw err.make("timeout", `${err.agent} plugin ${args[0] ?? ""} timed out`);
  if (res.code !== 0) {
    const d = (res.stderr || res.stdout).trim();
    throw err.make(classifyPluginCliError(d), d);
  }
  return res.stdout;
};
