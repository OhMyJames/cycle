import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  type ProviderSnapshot,
  type ProviderSource,
  type RunPluginCommand,
  runPluginCli,
  samePath,
  splitScopedPluginId,
  trimmedText,
} from "@cycle/harness";

export type CodexPluginFailureReason = PluginFailureReason;
export type CodexPluginSource = ProviderSource;
export type CodexPlugin = ProviderPlugin;
export type CodexPluginSnapshot = ProviderSnapshot;
export type CodexBuiltinBundle = BuiltinBundle;
export type RunCodexPluginCommand = RunPluginCommand;

export class CodexPluginError extends HarnessPluginError {
  constructor(reason: CodexPluginFailureReason, detail: string) {
    super(reason, detail, "codex plugin command failed");
    this.name = "CodexPluginError";
  }
}

export type CodexPluginsOptions = {
  executable: () => string | undefined;
  args?: readonly string[];
  env: Record<string, string>;
  cwd: string;
  run?: RunCodexPluginCommand;
};

const arg = (value: string): string => {
  if (value.trim() === "" || value.startsWith("-")) {
    throw new CodexPluginError("not_found", "Not a plugin id or location");
  }
  return value;
};

const pluginOf = (raw: unknown, installed: boolean): CodexPlugin | undefined => {
  if (!isJsonObject(raw)) return undefined;
  const id = trimmedText(raw.pluginId);
  const name = trimmedText(raw.name);
  if (id === undefined || name === undefined) return undefined;
  const version = trimmedText(raw.version);
  const description = trimmedText(raw.description);
  return {
    id,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(version !== undefined ? { version } : {}),
    sourceId: trimmedText(raw.marketplaceName) ?? "",
    installed,
    ...(installed ? { enabled: raw.enabled !== false, scope: "user" as const } : {}),
  };
};

const sourceOf = (raw: unknown): CodexPluginSource | undefined => {
  if (!isJsonObject(raw)) return undefined;
  const name = trimmedText(raw.name);
  if (name === undefined) return undefined;
  const origin = isJsonObject(raw.marketplaceSource) ? raw.marketplaceSource : {};
  const type = trimmedText(origin.sourceType);
  const location = trimmedText(origin.source) ?? trimmedText(raw.root);
  return {
    id: name,
    name,
    kind: type === "git" ? "git" : type === "local" ? "directory" : "other",
    ...(location !== undefined ? { location } : {}),
    removable: type === "git" || type === "local",
  };
};

export const withPluginEnabled = (toml: string, id: string, enabled: boolean): string => {
  const header = `[plugins."${id.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
  const value = `enabled = ${enabled}`;
  const lines = toml.split("\n");
  const at = lines.findIndex((line) => line.trim() === header);
  if (at === -1) {
    const body = toml.trimEnd();
    return `${body}${body === "" ? "" : "\n\n"}${header}\n${value}\n`;
  }
  let end = at + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end] ?? "")) end++;
  for (let i = at + 1; i < end; i++) {
    if (/^\s*enabled\s*=/.test(lines[i] ?? "")) {
      lines[i] = value;
      return lines.join("\n");
    }
  }
  lines.splice(at + 1, 0, value);
  return lines.join("\n");
};

export class CodexPlugins {
  readonly hasServers = false;
  readonly #executable: () => string | undefined;
  readonly #args: readonly string[];
  readonly #env: Record<string, string>;
  readonly #cwd: string;
  readonly #run: RunCodexPluginCommand;

  constructor(options: CodexPluginsOptions) {
    this.#executable = options.executable;
    this.#args = options.args ?? [];
    this.#env = { ...options.env };
    this.#cwd = options.cwd;
    this.#run = options.run ?? runPluginCli;
  }

  async #exec(args: readonly string[], timeoutMs: number): Promise<string> {
    const bin = this.#executable();
    if (!bin) throw new CodexPluginError("unavailable", "codex is not installed");
    mkdirSync(this.#cwd, { recursive: true });
    if (this.#env.CODEX_HOME) mkdirSync(this.#env.CODEX_HOME, { recursive: true, mode: 0o700 });
    let result: Awaited<ReturnType<RunCodexPluginCommand>>;
    try {
      result = await this.#run([bin, ...this.#args, "plugin", ...args], {
        env: this.#env,
        cwd: this.#cwd,
        timeoutMs,
      });
    } catch (error) {
      throw new CodexPluginError(
        "unavailable",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (result.timedOut) throw new CodexPluginError("timeout", `codex plugin ${args[0]} timed out`);
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new CodexPluginError(classifyPluginCliError(detail), detail);
    }
    return result.stdout;
  }

  async #json(args: readonly string[]): Promise<unknown> {
    const out = await this.#exec(args, PLUGIN_READ_TIMEOUT_MS);
    try {
      return JSON.parse(out);
    } catch {
      throw new CodexPluginError("failed", out.trim().slice(0, 500));
    }
  }

  async #listing(marketplace?: string): Promise<{
    installed: CodexPlugin[];
    available: CodexPlugin[];
  }> {
    const args =
      marketplace !== undefined ? ["list", "-m", arg(marketplace), "--json"] : ["list", "--json"];
    const listing = await this.#json(args);
    if (!isJsonObject(listing) || !Array.isArray(listing.installed)) {
      throw new CodexPluginError(
        "failed",
        `codex plugin ${args.join(" ")} did not return a listing`,
      );
    }
    const installed: CodexPlugin[] = [];
    for (const raw of listing.installed) {
      const plugin = pluginOf(raw, true);
      if (plugin !== undefined && !installed.some((p) => p.id === plugin.id))
        installed.push(plugin);
    }
    const available: CodexPlugin[] = [];
    const byId = new Map(installed.map((plugin) => [plugin.id, plugin]));
    for (const raw of Array.isArray(listing.available) ? listing.available : []) {
      const plugin = pluginOf(raw, false);
      if (plugin === undefined || available.some((p) => p.id === plugin.id)) continue;
      available.push(byId.get(plugin.id) ?? plugin);
    }
    for (const plugin of installed) if (!available.includes(plugin)) available.push(plugin);
    return { installed, available };
  }

  async #sources(): Promise<CodexPluginSource[]> {
    const listing = await this.#json(["marketplace", "list", "--json"]);
    const raw =
      isJsonObject(listing) && Array.isArray(listing.marketplaces) ? listing.marketplaces : [];
    return raw.map(sourceOf).filter((source): source is CodexPluginSource => source !== undefined);
  }

  async snapshot(): Promise<CodexPluginSnapshot> {
    const [{ installed, available }, sources] = await Promise.all([
      this.#listing(),
      this.#sources(),
    ]);
    return { sources, installed, available };
  }

  async installed(marketplace?: string): Promise<CodexPlugin[]> {
    return (await this.#listing(marketplace)).installed;
  }

  async install(id: string): Promise<void> {
    await this.#exec(["add", arg(id)], PLUGIN_WRITE_TIMEOUT_MS);
  }

  async uninstall(id: string): Promise<void> {
    await this.#exec(["remove", arg(id)], PLUGIN_WRITE_TIMEOUT_MS);
  }

  async update(id: string): Promise<{ updated: boolean }> {
    const marketplace = splitScopedPluginId(id).sourceId || undefined;
    const before = (await this.installed(marketplace)).find((plugin) => plugin.id === id);
    await this.#exec(["add", arg(id)], PLUGIN_WRITE_TIMEOUT_MS);
    const after = (await this.installed(marketplace)).find((plugin) => plugin.id === id);
    return { updated: before?.version !== after?.version };
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    arg(id);
    const home = this.#env.CODEX_HOME;
    if (!home) throw new CodexPluginError("unavailable", "CODEX_HOME is not set");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = join(home, "config.toml");
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    writeFileSync(file, withPluginEnabled(current, id, enabled));
  }

  async addSource(location: string): Promise<string> {
    const before = new Set((await this.#sources()).map((source) => source.id));
    await this.#exec(["marketplace", "add", arg(location)], PLUGIN_WRITE_TIMEOUT_MS);
    const added = (await this.#sources()).find((source) => !before.has(source.id));
    if (added === undefined) throw new CodexPluginError("failed", "No marketplace was added");
    return added.id;
  }

  async removeSource(id: string): Promise<void> {
    await this.#exec(["marketplace", "remove", arg(id)], PLUGIN_WRITE_TIMEOUT_MS);
  }

  async refreshSource(id?: string): Promise<void> {
    await this.#exec(
      ["marketplace", "upgrade", ...(id !== undefined ? [arg(id)] : [])],
      PLUGIN_WRITE_TIMEOUT_MS,
    );
  }

  async #syncMarketplace(bundle: CodexBuiltinBundle): Promise<{
    same: boolean;
    installed: CodexPlugin[];
  }> {
    const sources = await this.#sources();
    const have = sources.find((source) => source.id === bundle.marketplace);
    const same = have !== undefined && samePath(have.location, bundle.root);
    const previous = same || have === undefined ? [] : await this.installed(bundle.marketplace);
    if (have !== undefined && !same) await this.removeSource(have.id);
    if (!same) await this.#exec(["marketplace", "add", bundle.root], PLUGIN_WRITE_TIMEOUT_MS);
    return { same, installed: same ? await this.installed(bundle.marketplace) : previous };
  }

  async ensureBuiltin(bundle: CodexBuiltinBundle): Promise<void> {
    const { same, installed: before } = await this.#syncMarketplace(bundle);
    const turnedOff = new Set(
      same ? [] : before.filter((p) => p.enabled === false).map((p) => p.id),
    );
    const installed = same ? before : await this.installed(bundle.marketplace);
    for (const plugin of bundle.plugins) {
      const id = `${plugin.name}@${bundle.marketplace}`;
      const found = installed.find((p) => p.id === id);
      if (found !== undefined && found.version === plugin.version) continue;
      await this.install(id);
      if (found?.enabled === false || (found === undefined && turnedOff.has(id))) {
        await this.setEnabled(id, false);
      }
    }
  }

  async ensureSession(bundle: CodexBuiltinBundle): Promise<void> {
    const { same, installed: before } = await this.#syncMarketplace(bundle);
    const installed = same ? before : await this.installed(bundle.marketplace);
    for (const plugin of bundle.plugins) {
      const id = `${plugin.name}@${bundle.marketplace}`;
      const found = installed.find((p) => p.id === id);
      if (found === undefined || found.version !== plugin.version) await this.install(id);
      if (found === undefined || found.version !== plugin.version || found.enabled !== false)
        await this.setEnabled(id, false);
    }
    const now = await this.installed(bundle.marketplace);
    for (const plugin of bundle.plugins) {
      const id = `${plugin.name}@${bundle.marketplace}`;
      const found = now.find((p) => p.id === id);
      if (found === undefined || found.version !== plugin.version || found.enabled !== false)
        throw new CodexPluginError("failed", `The session plugin ${id} is not installed and off`);
    }
  }
}
