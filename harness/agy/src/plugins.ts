import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type BuiltinBundle,
  classifyPluginCliError,
  HarnessPluginError,
  isJsonObject,
  PLUGIN_READ_TIMEOUT_MS,
  PLUGIN_WRITE_TIMEOUT_MS,
  type PluginFailureReason,
  type ProviderPlugin,
  type ProviderServer,
  type RunPluginCommand,
  runPluginCli,
  trimmedText,
} from "@cycle/harness";
import type { V1McpServer } from "./mcp.ts";

export type AgyPluginFailureReason = PluginFailureReason;
export type AgyPluginServer = ProviderServer;
export type AgyPlugin = ProviderPlugin;
export type AgyBuiltinBundle = BuiltinBundle;
export type RunAgyPluginCommand = RunPluginCommand;

export type AgyPluginSnapshot = {
  sources: never[];
  installed: AgyPlugin[];
  available: never[];
};

export class AgyPluginError extends HarnessPluginError {
  constructor(reason: AgyPluginFailureReason, detail: string) {
    super(reason, detail, "agy plugin command failed");
    this.name = "AgyPluginError";
  }
}

export type AgyPluginsOptions = {
  executable: () => string | undefined;
  env: Record<string, string>;
  cwd: string;
  prepareKeychain?: (home: string) => Promise<void>;
  run?: RunAgyPluginCommand;
};

const PLUGIN_ROOT_TOKEN = ["$", "{PLUGIN_ROOT}"].join("");
const STDIO_LIST_TIMEOUT_MS = 10_000;
const STDIO_CACHE_TTL_MS = 30_000;
const stdioServersCache = new Map<string, { at: number; servers: V1McpServer[] }>();

const countArrayOrNumber = (value: unknown): number => {
  if (Array.isArray(value)) return value.length;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (isJsonObject(value)) return Object.keys(value).length;
  return 0;
};

const readJsonFile = (filePath: string): Record<string, unknown> | undefined => {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const manifestDescription = (pluginPath: string | undefined): string | undefined => {
  if (!pluginPath) return undefined;
  for (const rel of [
    ".antigravity-plugin/plugin.json",
    ".gemini-plugin/plugin.json",
    "plugin.json",
  ]) {
    const json = readJsonFile(join(pluginPath, rel));
    const desc = trimmedText(json?.description);
    if (desc !== undefined) return desc;
  }
  return undefined;
};

const readDeclaredServerNames = (pluginPath: string | undefined): string[] => {
  if (!pluginPath) return [];
  const mcp = readJsonFile(join(pluginPath, "mcp_config.json"));
  const map = isJsonObject(mcp?.mcpServers) ? mcp.mcpServers : undefined;
  return map ? Object.keys(map) : [];
};

const parseInstalledEntry = (raw: unknown): AgyPlugin | undefined => {
  if (!isJsonObject(raw)) return undefined;
  const name = trimmedText(raw.name);
  if (!name) return undefined;
  const pluginPath = trimmedText(raw.path);
  const description = trimmedText(raw.description) ?? manifestDescription(pluginPath);
  const version = trimmedText(raw.version);
  const sourceId = trimmedText(raw.source) ?? "local";
  const enabled = raw.enabled === true;

  const declaredServers = readDeclaredServerNames(pluginPath);
  const jsonServerCount = countArrayOrNumber(raw.mcpServers);
  const mcpCount = Math.max(declaredServers.length, jsonServerCount);

  const serverNames =
    declaredServers.length > 0
      ? declaredServers
      : Array.isArray(raw.mcpServers)
        ? raw.mcpServers.filter((s): s is string => typeof s === "string" && s !== "")
        : isJsonObject(raw.mcpServers)
          ? Object.keys(raw.mcpServers)
          : [];

  const servers: AgyPluginServer[] = serverNames.map((serverName) => ({
    name: serverName,
    agentName: serverName,
  }));

  return {
    id: name,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(version !== undefined ? { version } : {}),
    sourceId,
    installed: true,
    enabled,
    scope: "user",
    contents: {
      skills: countArrayOrNumber(raw.skills),
      commands: countArrayOrNumber(raw.commands),
      agents: countArrayOrNumber(raw.agents),
      hooks: countArrayOrNumber(raw.hooks),
      mcpServers: mcpCount,
    },
    ...(servers.length > 0 ? { servers } : {}),
  };
};

const pluginArg = (id: string): string => {
  if (id.trim() === "" || id.startsWith("-")) {
    throw new AgyPluginError("not_found", "Not a plugin name or location");
  }
  return id;
};

export class AgyPlugins {
  readonly #executable: () => string | undefined;
  readonly #env: Record<string, string>;
  readonly #cwd: string;
  readonly #prepareKeychain: ((home: string) => Promise<void>) | undefined;
  readonly #run: RunAgyPluginCommand;
  readonly #useCache: boolean;

  constructor(options: AgyPluginsOptions) {
    this.#executable = options.executable;
    this.#env = { ...options.env };
    this.#cwd = options.cwd;
    this.#prepareKeychain = options.prepareKeychain;
    this.#run = options.run ?? runPluginCli;
    this.#useCache = options.run === undefined;
  }

  #invalidateCache(): void {
    const home = this.#env.HOME;
    if (!home) {
      stdioServersCache.clear();
      return;
    }
    for (const key of stdioServersCache.keys()) {
      if (key.startsWith(`${home}\0`)) stdioServersCache.delete(key);
    }
  }

  async #exec(args: readonly string[], timeoutMs: number): Promise<string> {
    const bin = this.#executable();
    if (!bin) {
      throw new AgyPluginError("unavailable", "agy is not installed or is below 1.5.10");
    }
    mkdirSync(this.#cwd, { recursive: true });
    if (this.#env.HOME) {
      mkdirSync(this.#env.HOME, { recursive: true, mode: 0o700 });
      await this.#prepareKeychain?.(this.#env.HOME);
    }
    let result: Awaited<ReturnType<RunAgyPluginCommand>>;
    try {
      result = await this.#run([bin, "plugin", ...args], {
        env: this.#env,
        cwd: this.#cwd,
        timeoutMs,
      });
    } catch (error) {
      throw new AgyPluginError(
        "unavailable",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (result.timedOut) {
      throw new AgyPluginError("timeout", `agy plugin ${args[0] ?? ""} timed out`);
    }
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new AgyPluginError(classifyPluginCliError(detail), detail);
    }
    return result.stdout;
  }

  async installed(): Promise<AgyPlugin[]> {
    const stdout = await this.#exec(["list", "--json"], PLUGIN_READ_TIMEOUT_MS);
    const trimmed = stdout.trim();
    if (trimmed === "") return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new AgyPluginError("failed", "agy plugin list --json returned invalid JSON");
    }
    if (!Array.isArray(parsed)) {
      throw new AgyPluginError("failed", "agy plugin list --json did not return an array");
    }
    return parsed.map(parseInstalledEntry).filter((item): item is AgyPlugin => item !== undefined);
  }

  async stdioServers(timeoutMs = STDIO_LIST_TIMEOUT_MS): Promise<V1McpServer[]> {
    const bin = this.#executable() ?? "";
    const cacheKey = `${this.#env.HOME ?? ""}\0${bin}`;
    if (this.#useCache) {
      const cached = stdioServersCache.get(cacheKey);
      if (cached !== undefined && Date.now() - cached.at < STDIO_CACHE_TTL_MS) {
        return cached.servers;
      }
    }
    let stdout: string;
    try {
      stdout = await this.#exec(["list", "--json"], timeoutMs);
    } catch {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout.trim());
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const out: V1McpServer[] = [];
    for (const raw of parsed) {
      if (!isJsonObject(raw) || raw.enabled !== true) continue;
      const plugin = trimmedText(raw.name);
      const root = trimmedText(raw.path);
      if (plugin === undefined || root === undefined) continue;
      const servers = readJsonFile(join(root, "mcp_config.json"))?.mcpServers;
      if (!isJsonObject(servers)) continue;
      for (const [name, def] of Object.entries(servers)) {
        if (!isJsonObject(def) || typeof def.command !== "string" || def.command === "") continue;
        if (def.type !== undefined && def.type !== "stdio") continue;
        const fill = (value: string) => value.replaceAll(PLUGIN_ROOT_TOKEN, root);
        const scalar = (value: unknown): string | undefined =>
          typeof value === "string"
            ? fill(value)
            : typeof value === "number" || typeof value === "boolean"
              ? String(value)
              : undefined;
        const args = Array.isArray(def.args) ? def.args.flatMap((a) => scalar(a) ?? []) : [];
        const env = isJsonObject(def.env)
          ? Object.entries(def.env).flatMap(([key, value]) => {
              const filled = scalar(value);
              return filled === undefined ? [] : [{ name: key, value: filled }];
            })
          : [];
        out.push({ name: `${plugin}_${name}`, command: fill(def.command), args, env });
      }
    }
    if (this.#useCache) stdioServersCache.set(cacheKey, { at: Date.now(), servers: out });
    return out;
  }

  async snapshot(): Promise<AgyPluginSnapshot> {
    const installed = await this.installed();
    return { sources: [], installed, available: [] };
  }

  async install(id: string): Promise<void> {
    try {
      await this.#exec(["install", pluginArg(id)], PLUGIN_WRITE_TIMEOUT_MS);
    } finally {
      this.#invalidateCache();
    }
  }

  async uninstall(id: string): Promise<void> {
    try {
      await this.#exec(["uninstall", pluginArg(id)], PLUGIN_WRITE_TIMEOUT_MS);
    } finally {
      this.#invalidateCache();
    }
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    try {
      await this.#exec([enabled ? "enable" : "disable", pluginArg(id)], PLUGIN_READ_TIMEOUT_MS);
    } finally {
      this.#invalidateCache();
    }
  }

  async update(_id: string): Promise<{ updated: boolean }> {
    throw new AgyPluginError("unavailable", "agy does not support updating plugins via CLI");
  }

  async addSource(_location: string): Promise<string> {
    throw new AgyPluginError("unavailable", "agy does not support managing plugin sources via CLI");
  }

  async removeSource(_id: string): Promise<void> {
    throw new AgyPluginError("unavailable", "agy does not support managing plugin sources via CLI");
  }

  async refreshSource(_id?: string): Promise<void> {
    throw new AgyPluginError(
      "unavailable",
      "agy does not support refreshing plugin sources via CLI",
    );
  }

  async ensureBuiltin(bundle: AgyBuiltinBundle): Promise<void> {
    const installed = await this.installed();
    for (const plugin of bundle.plugins) {
      const found = installed.find((p) => p.name === plugin.name);
      if (found !== undefined && found.version === plugin.version) continue;
      await this.install(plugin.dir);
      if (found?.enabled === false) await this.setEnabled(plugin.name, false);
    }
  }
}
