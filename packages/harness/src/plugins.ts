import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin, PluginFailureReason, PluginSource } from "@cycle/protocol";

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
  readonly reason: PluginFailureReason;
  readonly detail: string;

  constructor(reason: PluginFailureReason, detail = "", fallbackPrefix = "plugin command failed") {
    super(detail === "" ? `${fallbackPrefix} (${reason})` : detail);
    this.name = "HarnessPluginError";
    this.reason = reason;
    this.detail = detail;
  }
}

export const PLUGIN_READ_TIMEOUT_MS = 30_000;
export const PLUGIN_WRITE_TIMEOUT_MS = 180_000;

export type RunPluginCommand = (
  command: readonly string[],
  options: { env: Record<string, string>; cwd: string; timeoutMs: number },
) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;

export const runPluginCli: RunPluginCommand = async (command, { env, cwd, timeoutMs }) => {
  const proc = Bun.spawn([...command], {
    env,
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    timedOut = true;
    proc.kill();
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

export const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const trimmedText = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

export const splitScopedPluginId = (id: string): { name: string; sourceId: string } => {
  const at = id.lastIndexOf("@");
  return at <= 0
    ? { name: id, sourceId: "" }
    : { name: id.slice(0, at), sourceId: id.slice(at + 1) };
};

export const classifyPluginCliError = (detail: string): PluginFailureReason => {
  if (/not found|no such|does not exist|unknown plugin|not available/i.test(detail))
    return "not_found";
  if (/unrecognized|unknown command/i.test(detail)) return "needs_command";
  return "failed";
};

export const samePath = (a: string | undefined, b: string): boolean => {
  if (a === undefined) return false;
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return real(a) === real(b);
};

export const assertSafeCliArg = (value: string, label: string): void => {
  if (value.trim() === "" || value.startsWith("-")) {
    throw new HarnessPluginError("failed", `Invalid ${label}`);
  }
};
