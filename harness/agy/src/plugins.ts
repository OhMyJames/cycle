import { mkdirSync } from "node:fs";
import { join } from "node:path";
import * as H from "@cycle/harness";
import type { V1McpServer } from "./server.ts";

export type AgyPluginFailureReason = H.PluginFailureReason;
export type AgyPluginServer = H.ProviderServer;
export type AgyPlugin = H.ProviderPlugin;
export type AgyBuiltinBundle = H.BuiltinBundle;
export type RunAgyPluginCommand = H.RunPluginCommand;
export type AgyPluginSnapshot = { sources: never[]; installed: AgyPlugin[]; available: never[] };

export class AgyPluginError extends H.HarnessPluginError {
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
const stdioCache = new Map<string, { at: number; servers: V1McpServer[] }>();
const countOf = (v: unknown): number =>
  Array.isArray(v)
    ? v.length
    : typeof v === "number" && Number.isInteger(v) && v >= 0
      ? v
      : H.isJsonObject(v)
        ? Object.keys(v).length
        : 0;

const parseEntry = (raw: unknown): AgyPlugin | undefined => {
  if (!H.isJsonObject(raw)) return undefined;
  const name = H.trimmedText(raw.name);
  if (!name) return undefined;
  const root = H.trimmedText(raw.path);
  let description = H.trimmedText(raw.description);
  if (!description && root) {
    for (const rel of [
      ".antigravity-plugin/plugin.json",
      ".gemini-plugin/plugin.json",
      "plugin.json",
    ]) {
      description = H.trimmedText(H.readJsonObject(join(root, rel))?.description);
      if (description) break;
    }
  }
  const version = H.trimmedText(raw.version);
  const mcpMap = root ? H.readJsonObject(join(root, "mcp_config.json"))?.mcpServers : undefined;
  const declared = H.isJsonObject(mcpMap) ? Object.keys(mcpMap) : [];
  const names = declared.length
    ? declared
    : Array.isArray(raw.mcpServers)
      ? raw.mcpServers.filter((s): s is string => typeof s === "string" && s !== "")
      : H.isJsonObject(raw.mcpServers)
        ? Object.keys(raw.mcpServers)
        : [];
  const servers = names.map((s) => ({ name: s, agentName: s }));
  return {
    id: name,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(version !== undefined ? { version } : {}),
    sourceId: H.trimmedText(raw.source) ?? "local",
    installed: true,
    enabled: raw.enabled === true,
    scope: "user",
    contents: {
      skills: countOf(raw.skills),
      commands: countOf(raw.commands),
      agents: countOf(raw.agents),
      hooks: countOf(raw.hooks),
      mcpServers: Math.max(declared.length, countOf(raw.mcpServers)),
    },
    ...(servers.length ? { servers } : {}),
  };
};

const pluginArg = (id: string): string => {
  if (!id.trim() || id.startsWith("-"))
    throw new AgyPluginError("not_found", "Not a plugin name or location");
  return id;
};
const unavail =
  (msg: string) =>
  (..._args: unknown[]): Promise<never> =>
    Promise.reject(new AgyPluginError("unavailable", msg));

export class AgyPlugins {
  readonly #exe: () => string | undefined;
  readonly #env: Record<string, string>;
  readonly #cwd: string;
  readonly #prep: ((home: string) => Promise<void>) | undefined;
  readonly #run: RunAgyPluginCommand;
  readonly #useCache: boolean;

  constructor(options: AgyPluginsOptions) {
    this.#exe = options.executable;
    this.#env = { ...options.env };
    this.#cwd = options.cwd;
    this.#prep = options.prepareKeychain;
    this.#run = options.run ?? H.runPluginCli;
    this.#useCache = options.run === undefined;
  }

  #exec = (args: readonly string[], timeoutMs: number): Promise<string> =>
    H.execPluginCli(
      this.#exe(),
      args,
      { env: this.#env, cwd: this.#cwd, timeoutMs, run: this.#run },
      {
        agent: "agy",
        unavail: "agy is not installed or is below 1.5.10",
        make: (r, d) => new AgyPluginError(r, d),
        prepare: async () => {
          if (this.#env.HOME) {
            mkdirSync(this.#env.HOME, { recursive: true, mode: 0o700 });
            await this.#prep?.(this.#env.HOME);
          }
        },
      },
    );

  async installed(): Promise<AgyPlugin[]> {
    const trimmed = (await this.#exec(["list", "--json"], H.PLUGIN_READ_TIMEOUT_MS)).trim();
    if (!trimmed) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new AgyPluginError("failed", "agy plugin list --json returned invalid JSON");
    }
    if (!Array.isArray(parsed))
      throw new AgyPluginError("failed", "agy plugin list --json did not return an array");
    return parsed.flatMap((x) => parseEntry(x) ?? []);
  }

  async stdioServers(timeoutMs = 10_000): Promise<V1McpServer[]> {
    const key = `${this.#env.HOME ?? ""}\0${this.#exe() ?? ""}`;
    const hit = this.#useCache ? stdioCache.get(key) : undefined;
    if (hit && Date.now() - hit.at < 30_000) return hit.servers;
    let parsed: unknown;
    try {
      parsed = JSON.parse((await this.#exec(["list", "--json"], timeoutMs)).trim());
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const out: V1McpServer[] = [];
    for (const raw of parsed) {
      if (!H.isJsonObject(raw) || raw.enabled !== true) continue;
      const [plugin, root] = [H.trimmedText(raw.name), H.trimmedText(raw.path)];
      const servers =
        plugin && root ? H.readJsonObject(join(root, "mcp_config.json"))?.mcpServers : undefined;
      if (!plugin || !root || !H.isJsonObject(servers)) continue;
      const fill = (v: string) => v.replaceAll(PLUGIN_ROOT_TOKEN, root);
      const scalar = (v: unknown) =>
        typeof v === "string"
          ? fill(v)
          : typeof v === "number" || typeof v === "boolean"
            ? String(v)
            : undefined;
      for (const [name, def] of Object.entries(servers)) {
        if (!H.isJsonObject(def) || typeof def.command !== "string" || !def.command) continue;
        if (def.type !== undefined && def.type !== "stdio") continue;
        const args = Array.isArray(def.args) ? def.args.flatMap((a) => scalar(a) ?? []) : [];
        const env = H.isJsonObject(def.env)
          ? Object.entries(def.env).flatMap(([k, v]) => {
              const s = scalar(v);
              return s === undefined ? [] : [{ name: k, value: s }];
            })
          : [];
        out.push({ name: `${plugin}_${name}`, command: fill(def.command), args, env });
      }
    }
    if (this.#useCache) stdioCache.set(key, { at: Date.now(), servers: out });
    return out;
  }

  snapshot = async (): Promise<AgyPluginSnapshot> => ({
    sources: [],
    installed: await this.installed(),
    available: [],
  });

  async #mutate(args: readonly string[], timeoutMs: number): Promise<void> {
    try {
      await this.#exec(args, timeoutMs);
    } finally {
      const home = this.#env.HOME;
      if (!home) stdioCache.clear();
      else for (const k of stdioCache.keys()) if (k.startsWith(`${home}\0`)) stdioCache.delete(k);
    }
  }

  install = async (id: string) =>
    this.#mutate(["install", pluginArg(id)], H.PLUGIN_WRITE_TIMEOUT_MS);
  uninstall = async (id: string) =>
    this.#mutate(["uninstall", pluginArg(id)], H.PLUGIN_WRITE_TIMEOUT_MS);
  setEnabled = async (id: string, on: boolean) =>
    this.#mutate([on ? "enable" : "disable", pluginArg(id)], H.PLUGIN_READ_TIMEOUT_MS);
  update = unavail("agy does not support updating plugins via CLI");
  addSource = unavail("agy does not support managing plugin sources via CLI");
  removeSource = unavail("agy does not support managing plugin sources via CLI");
  refreshSource = unavail("agy does not support refreshing plugin sources via CLI");

  async ensureBuiltin(bundle: AgyBuiltinBundle): Promise<void> {
    const installed = await this.installed();
    for (const p of bundle.plugins) {
      const found = installed.find((x) => x.name === p.name);
      if (found?.version === p.version) continue;
      await this.install(p.dir);
      if (found?.enabled === false) await this.setEnabled(p.name, false);
    }
  }
}
