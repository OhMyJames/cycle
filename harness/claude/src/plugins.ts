import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  type BuiltinBundle,
  HarnessPluginError,
  isJsonObject,
  PLUGIN_READ_TIMEOUT_MS,
  PLUGIN_WRITE_TIMEOUT_MS,
  type PluginFailureReason,
  type ProviderPlugin,
  type ProviderServer,
  type ProviderSnapshot,
  type ProviderSource,
  runPluginCli,
  samePath,
  splitScopedPluginId,
} from "@cycle/harness";
import { sdkBundledClaude } from "./binary.ts";

export type ClaudePluginFailureReason = PluginFailureReason;
export type ClaudePluginSource = ProviderSource;
export type ClaudePluginServer = ProviderServer;
export type ClaudePlugin = ProviderPlugin;
export type ClaudePluginSnapshot = ProviderSnapshot;
export type ClaudeBuiltinBundle = BuiltinBundle;

export class ClaudePluginError extends HarnessPluginError {
  constructor(reason: ClaudePluginFailureReason, detail: string) {
    super(reason, detail, "Claude's plugin command failed");
    this.name = "ClaudePluginError";
  }
}

export type RunCommand = (
  command: readonly string[],
  options: { env: Record<string, string>; cwd: string; timeoutMs: number },
) => Promise<{ code: number | null; stdout: string; timedOut: boolean }>;

export type ClaudePluginsOptions = {
  executable?: string | undefined;
  env: Record<string, string>;
  cwd: string;
  run?: RunCommand;
};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const countFiles = (dir: string, match: (name: string) => boolean, depth = 3): number => {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }
  let count = 0;
  for (const name of entries) {
    const path = join(dir, name);
    let directory = false;
    try {
      directory = statSync(path).isDirectory();
    } catch {
      continue;
    }
    if (directory) count += depth > 0 ? countFiles(path, match, depth - 1) : 0;
    else if (match(name)) count += 1;
  }
  return count;
};

const countHooks = (root: string): number => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, "hooks", "hooks.json"), "utf8"));
    const hooks = isJsonObject(parsed) && isJsonObject(parsed.hooks) ? parsed.hooks : {};
    let count = 0;
    for (const matchers of Object.values(hooks)) {
      for (const matcher of Array.isArray(matchers) ? matchers : []) {
        count += isJsonObject(matcher) && Array.isArray(matcher.hooks) ? matcher.hooks.length : 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
};

const contentsOf = (
  root: string | undefined,
  mcpServers: number,
): NonNullable<ClaudePlugin["contents"]> => {
  if (root === undefined) return { skills: 0, commands: 0, agents: 0, hooks: 0, mcpServers };
  return {
    skills: countFiles(join(root, "skills"), (name) => name === "SKILL.md"),
    commands: countFiles(join(root, "commands"), (name) => name.endsWith(".md")),
    agents: countFiles(join(root, "agents"), (name) => name.endsWith(".md")),
    hooks: countHooks(root),
    mcpServers,
  };
};

const serversOf = (pluginName: string, declared: unknown): ClaudePluginServer[] => {
  if (!isJsonObject(declared)) return [];
  return Object.entries(declared).map(([name, config]) => {
    const server: ClaudePluginServer = { name, agentName: `plugin:${pluginName}:${name}` };
    if (!isJsonObject(config) || config.type !== "http") return server;
    const url = text(config.url);
    if (url === undefined || url.includes("${")) return server;
    const headers: Record<string, string> = {};
    for (const [header, value] of Object.entries(
      isJsonObject(config.headers) ? config.headers : {},
    )) {
      if (typeof value !== "string") continue;
      if (value.replace(/\$\{[A-Za-z0-9_]+\}/g, "").includes("${")) return server;
      headers[header] = value;
    }
    return { ...server, http: { url, headers } };
  });
};

const descriptionOf = (root: string | undefined): string | undefined => {
  if (root === undefined) return undefined;
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"),
    );
    return isJsonObject(manifest) ? text(manifest.description) : undefined;
  } catch {
    return undefined;
  }
};

const installedOf = (raw: unknown): ClaudePlugin | undefined => {
  if (!isJsonObject(raw)) return undefined;
  const id = text(raw.id);
  if (id === undefined) return undefined;
  if (raw.scope !== undefined && raw.scope !== "user") return undefined;
  const { name, sourceId } = splitScopedPluginId(id);
  if (sourceId === "builtin") return undefined;
  const servers = serversOf(name, raw.mcpServers);
  const root = text(raw.readFromFolder) ?? text(raw.installPath);
  const version = text(raw.version);
  const description = descriptionOf(root);
  return {
    id,
    name,
    sourceId,
    installed: true,
    ...(description !== undefined ? { description } : {}),
    enabled: raw.enabled === true,
    scope: "user",
    ...(version !== undefined ? { version } : {}),
    contents: contentsOf(root, servers.length),
    servers,
  };
};

const availableOf = (raw: unknown): ClaudePlugin | undefined => {
  if (!isJsonObject(raw)) return undefined;
  const id = text(raw.pluginId);
  if (id === undefined) return undefined;
  const split = splitScopedPluginId(id);
  const description = text(raw.description);
  const version = text(raw.version);
  return {
    id,
    name: text(raw.name) ?? split.name,
    sourceId: text(raw.marketplaceName) ?? split.sourceId,
    installed: false,
    ...(description !== undefined ? { description } : {}),
    ...(version !== undefined ? { version } : {}),
  };
};

const sourceOf = (raw: unknown): ClaudePluginSource | undefined => {
  if (!isJsonObject(raw)) return undefined;
  const name = text(raw.name);
  if (name === undefined) return undefined;
  const from = text(raw.source);
  const kind: ClaudePluginSource["kind"] =
    from === "directory" || from === "file"
      ? "directory"
      : from === "github" || from === "git"
        ? "git"
        : from === "url"
          ? "url"
          : "other";
  const location = text(raw.repo) ?? text(raw.url) ?? text(raw.path);
  return { id: name, name, kind, removable: true, ...(location !== undefined ? { location } : {}) };
};

const reasonOf = (failureCode: unknown): ClaudePluginFailureReason => {
  const code = typeof failureCode === "string" ? failureCode : "";
  if (["not_found", "not_installed", "invalid_source", "not_configured"].includes(code)) {
    return "not_found";
  }
  if (code.includes("command")) return "needs_command";
  return "failed";
};

const refusal = (said: Record<string, unknown>): ClaudePluginError =>
  new ClaudePluginError(reasonOf(said.failureCode), text(said.message) ?? "");

const failedListing = (out: string): ClaudePluginError => {
  try {
    const said: unknown = JSON.parse(out.trim().split("\n").at(-1) ?? "");
    if (isJsonObject(said) && "outcome" in said) return refusal(said);
  } catch {}
  return new ClaudePluginError("failed", "");
};

const named = (id: string): void => {
  if (id.startsWith("-")) throw new ClaudePluginError("not_found", "");
};

export class ClaudePlugins {
  readonly #executable: string | undefined;
  readonly #env: Record<string, string>;
  readonly #cwd: string;
  readonly #run: RunCommand;

  constructor(options: ClaudePluginsOptions) {
    this.#executable = options.executable ?? sdkBundledClaude();
    this.#env = options.env;
    this.#cwd = options.cwd;
    this.#run = options.run ?? runPluginCli;
  }

  async #exec(
    args: readonly string[],
    timeoutMs: number,
  ): Promise<{ stdout: string; succeeded: boolean }> {
    if (this.#executable === undefined) throw new ClaudePluginError("unavailable", "");
    let result: Awaited<ReturnType<RunCommand>>;
    try {
      mkdirSync(this.#cwd, { recursive: true });
      result = await this.#run([this.#executable, "plugin", ...args], {
        env: this.#env,
        cwd: this.#cwd,
        timeoutMs,
      });
    } catch {
      throw new ClaudePluginError("unavailable", "");
    }
    if (result.timedOut) throw new ClaudePluginError("timeout", "");
    return { stdout: result.stdout, succeeded: result.code === 0 };
  }

  async #read(args: readonly string[]): Promise<unknown> {
    const { stdout: out, succeeded } = await this.#exec(
      [...args, "--json"],
      PLUGIN_READ_TIMEOUT_MS,
    );
    if (!succeeded) throw failedListing(out);
    try {
      return JSON.parse(out);
    } catch {
      throw new ClaudePluginError("failed", out.trim().slice(0, 500));
    }
  }

  async #write(args: readonly string[]): Promise<Record<string, unknown>> {
    const end = args.indexOf("--");
    const asked =
      end === -1 ? [...args, "--json"] : [...args.slice(0, end), "--json", ...args.slice(end)];
    const { stdout: out } = await this.#exec(asked, PLUGIN_WRITE_TIMEOUT_MS);
    const last = out.trim().split("\n").at(-1) ?? "";
    let result: unknown;
    try {
      result = JSON.parse(last);
    } catch {
      throw new ClaudePluginError("failed", out.trim().slice(0, 500));
    }
    if (!isJsonObject(result)) throw new ClaudePluginError("failed", "");
    if (result.outcome !== "ok") throw refusal(result);
    return result;
  }

  async snapshot(): Promise<ClaudePluginSnapshot> {
    const [listing, marketplaces] = await Promise.all([
      this.#read(["list", "--available"]),
      this.#read(["marketplace", "list"]),
    ]);
    if (
      !isJsonObject(listing) ||
      !Array.isArray(listing.installed) ||
      !Array.isArray(marketplaces)
    ) {
      throw new ClaudePluginError("failed", "");
    }
    const sources = marketplaces
      .map(sourceOf)
      .filter((source): source is ClaudePluginSource => source !== undefined);
    const installed: ClaudePlugin[] = [];
    for (const raw of listing.installed) {
      const plugin = installedOf(raw);
      if (plugin !== undefined && !installed.some((p) => p.id === plugin.id))
        installed.push(plugin);
    }
    const byId = new Map(installed.map((plugin) => [plugin.id, plugin]));
    const available: ClaudePlugin[] = [];
    const seen = new Set<string>();
    for (const raw of Array.isArray(listing.available) ? listing.available : []) {
      const plugin = availableOf(raw);
      if (plugin === undefined || seen.has(plugin.id)) continue;
      seen.add(plugin.id);
      const mine = byId.get(plugin.id);
      if (mine === undefined) {
        available.push(plugin);
        continue;
      }
      if (mine.description === undefined && plugin.description !== undefined) {
        mine.description = plugin.description;
      }
      mine.name = plugin.name;
      available.push(mine);
    }
    for (const plugin of installed) if (!seen.has(plugin.id)) available.push(plugin);
    const known = new Set(sources.map((source) => source.id));
    for (const plugin of available) {
      if (plugin.sourceId === "" || known.has(plugin.sourceId)) continue;
      known.add(plugin.sourceId);
      sources.unshift({
        id: plugin.sourceId,
        name: plugin.sourceId,
        kind: "builtin",
        removable: false,
      });
    }
    return { sources, installed, available };
  }

  async installed(): Promise<ClaudePlugin[]> {
    const listing = await this.#read(["list"]);
    if (!Array.isArray(listing)) throw new ClaudePluginError("failed", "");
    const installed: ClaudePlugin[] = [];
    for (const raw of listing) {
      const plugin = installedOf(raw);
      if (plugin !== undefined && !installed.some((p) => p.id === plugin.id))
        installed.push(plugin);
    }
    return installed;
  }

  async install(id: string): Promise<void> {
    named(id);
    await this.#write(["install", id, "--scope", "user"]);
  }

  async uninstall(id: string): Promise<void> {
    named(id);
    await this.#write(["uninstall", id, "--scope", "user"]);
  }

  async update(id: string): Promise<{ updated: boolean }> {
    named(id);
    const result = await this.#write(["update", id, "--scope", "user"]);
    return {
      updated: result.updateOutcome !== "up_to_date" && result.oldVersion !== result.newVersion,
    };
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    named(id);
    await this.#write([enabled ? "enable" : "disable", id, "--scope", "user"]);
  }

  async addSource(location: string): Promise<string> {
    const result = await this.#write(["marketplace", "add", "--scope", "user", "--", location]);
    const name = text(result.marketplace);
    if (name === undefined) throw new ClaudePluginError("failed", "");
    return name;
  }

  async removeSource(id: string): Promise<void> {
    await this.#write(["marketplace", "remove", "--", id]);
  }

  async refreshSource(id?: string): Promise<void> {
    await this.#write(["marketplace", "update", ...(id !== undefined ? ["--", id] : [])]);
  }

  async ensureBuiltin(bundle: ClaudeBuiltinBundle): Promise<void> {
    const marketplaces = await this.#read(["marketplace", "list"]);
    const sources = (Array.isArray(marketplaces) ? marketplaces : [])
      .map(sourceOf)
      .filter((source): source is ClaudePluginSource => source !== undefined);
    const have = sources.find((source) => source.id === bundle.marketplace);
    const same = have !== undefined && samePath(have.location, bundle.root);
    const turnedOff = new Set(
      same ? [] : (await this.installed()).filter((p) => p.enabled === false).map((p) => p.id),
    );
    if (have !== undefined && !same) await this.removeSource(have.id);
    if (!same) await this.addSource(bundle.root);
    const installed = await this.installed();
    for (const plugin of bundle.plugins) {
      const id = `${plugin.name}@${bundle.marketplace}`;
      const found = installed.find((p) => p.id === id);
      if (found === undefined) {
        await this.install(id);
        if (turnedOff.has(id)) await this.setEnabled(id, false);
      } else if (found.version !== plugin.version) {
        await this.refreshSource(bundle.marketplace);
        await this.update(id);
      }
    }
  }
}
