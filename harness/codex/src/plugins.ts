import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as H from "@cycle/harness";

export type CodexPluginFailureReason = H.PluginFailureReason;
export type CodexPluginSource = H.ProviderSource;
export type CodexPlugin = H.ProviderPlugin;
export type CodexPluginSnapshot = H.ProviderSnapshot;
export type CodexBuiltinBundle = H.BuiltinBundle;
export type RunCodexPluginCommand = H.RunPluginCommand;

export class CodexPluginError extends H.HarnessPluginError {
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

const arg = (v: string): string => {
  if (!v.trim() || v.startsWith("-"))
    throw new CodexPluginError("not_found", "Not a plugin id or location");
  return v;
};

const pluginOf = (raw: unknown, installed: boolean): CodexPlugin | undefined => {
  if (!H.isJsonObject(raw)) return undefined;
  const [id, name] = [H.trimmedText(raw.pluginId), H.trimmedText(raw.name)];
  if (!id || !name) return undefined;
  const [version, description] = [H.trimmedText(raw.version), H.trimmedText(raw.description)];
  return {
    id,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(version !== undefined ? { version } : {}),
    sourceId: H.trimmedText(raw.marketplaceName) ?? "",
    installed,
    ...(installed ? { enabled: raw.enabled !== false, scope: "user" as const } : {}),
  };
};

const sourceOf = (raw: unknown): CodexPluginSource | undefined => {
  if (!H.isJsonObject(raw)) return undefined;
  const name = H.trimmedText(raw.name);
  if (!name) return undefined;
  const origin = H.isJsonObject(raw.marketplaceSource) ? raw.marketplaceSource : {};
  const type = H.trimmedText(origin.sourceType);
  const location = H.trimmedText(origin.source) ?? H.trimmedText(raw.root);
  const kind = type === "git" ? "git" : type === "local" ? "directory" : "other";
  return {
    id: name,
    name,
    kind,
    ...(location !== undefined ? { location } : {}),
    removable: type === "git" || type === "local",
  };
};

export const withPluginEnabled = (toml: string, id: string, enabled: boolean): string => {
  const header = `[plugins."${id.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
  const value = `enabled = ${enabled}`;
  const lines = toml.split("\n");
  const at = lines.findIndex((l) => l.trim() === header);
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
  readonly #exe: () => string | undefined;
  readonly #args: readonly string[];
  readonly #env: Record<string, string>;
  readonly #cwd: string;
  readonly #run: RunCodexPluginCommand;

  constructor(options: CodexPluginsOptions) {
    this.#exe = options.executable;
    this.#args = options.args ?? [];
    this.#env = { ...options.env };
    this.#cwd = options.cwd;
    this.#run = options.run ?? H.runPluginCli;
  }

  #exec = (args: readonly string[], timeoutMs: number): Promise<string> =>
    H.execPluginCli(
      this.#exe(),
      args,
      { env: this.#env, cwd: this.#cwd, timeoutMs, run: this.#run, prefixArgs: this.#args },
      {
        agent: "codex",
        unavail: "codex is not installed",
        make: (r, d) => new CodexPluginError(r, d),
        prepare: () => {
          if (this.#env.CODEX_HOME)
            mkdirSync(this.#env.CODEX_HOME, { recursive: true, mode: 0o700 });
        },
      },
    );

  async #json(args: readonly string[]): Promise<unknown> {
    const out = await this.#exec(args, H.PLUGIN_READ_TIMEOUT_MS);
    try {
      return JSON.parse(out);
    } catch {
      throw new CodexPluginError("failed", out.trim().slice(0, 500));
    }
  }

  async #listing(mp?: string): Promise<{ installed: CodexPlugin[]; available: CodexPlugin[] }> {
    const args = mp !== undefined ? ["list", "-m", arg(mp), "--json"] : ["list", "--json"];
    const listing = await this.#json(args);
    if (!H.isJsonObject(listing) || !Array.isArray(listing.installed))
      throw new CodexPluginError(
        "failed",
        `codex plugin ${args.join(" ")} did not return a listing`,
      );
    const installed = H.dedupePluginsById(listing.installed, (r) => pluginOf(r, true));
    const byId = new Map(installed.map((p) => [p.id, p]));
    const avail = Array.isArray(listing.available) ? listing.available : [];
    const available = H.dedupePluginsById(avail, (r) => {
      const p = pluginOf(r, false);
      return p ? (byId.get(p.id) ?? p) : undefined;
    });
    for (const p of installed) if (!available.includes(p)) available.push(p);
    return { installed, available };
  }

  async #sources(): Promise<CodexPluginSource[]> {
    const l = await this.#json(["marketplace", "list", "--json"]);
    return (H.isJsonObject(l) && Array.isArray(l.marketplaces) ? l.marketplaces : []).flatMap(
      (r) => sourceOf(r) ?? [],
    );
  }

  async snapshot(): Promise<CodexPluginSnapshot> {
    const [{ installed, available }, sources] = await Promise.all([
      this.#listing(),
      this.#sources(),
    ]);
    return { sources, installed, available };
  }

  installed = async (mp?: string): Promise<CodexPlugin[]> => (await this.#listing(mp)).installed;
  install = async (id: string) => {
    await this.#exec(["add", arg(id)], H.PLUGIN_WRITE_TIMEOUT_MS);
  };
  uninstall = async (id: string) => {
    await this.#exec(["remove", arg(id)], H.PLUGIN_WRITE_TIMEOUT_MS);
  };

  async update(id: string): Promise<{ updated: boolean }> {
    const mp = H.splitScopedPluginId(id).sourceId || undefined;
    const before = (await this.installed(mp)).find((p) => p.id === id);
    await this.#exec(["add", arg(id)], H.PLUGIN_WRITE_TIMEOUT_MS);
    const after = (await this.installed(mp)).find((p) => p.id === id);
    return { updated: before?.version !== after?.version };
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    arg(id);
    const home = this.#env.CODEX_HOME;
    if (!home) throw new CodexPluginError("unavailable", "CODEX_HOME is not set");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = join(home, "config.toml");
    writeFileSync(
      file,
      withPluginEnabled(existsSync(file) ? readFileSync(file, "utf8") : "", id, enabled),
    );
  }

  async addSource(location: string): Promise<string> {
    const before = new Set((await this.#sources()).map((s) => s.id));
    await this.#exec(["marketplace", "add", arg(location)], H.PLUGIN_WRITE_TIMEOUT_MS);
    const added = (await this.#sources()).find((s) => !before.has(s.id));
    if (!added) throw new CodexPluginError("failed", "No marketplace was added");
    return added.id;
  }

  removeSource = async (id: string) => {
    await this.#exec(["marketplace", "remove", arg(id)], H.PLUGIN_WRITE_TIMEOUT_MS);
  };
  refreshSource = async (id?: string) => {
    await this.#exec(
      ["marketplace", "upgrade", ...(id !== undefined ? [arg(id)] : [])],
      H.PLUGIN_WRITE_TIMEOUT_MS,
    );
  };

  async #syncMarketplace(bundle: CodexBuiltinBundle) {
    const have = (await this.#sources()).find((s) => s.id === bundle.marketplace);
    const same = have !== undefined && H.samePath(have.location, bundle.root);
    const previous = same || !have ? [] : await this.installed(bundle.marketplace);
    if (have && !same) await this.removeSource(have.id);
    if (!same) await this.#exec(["marketplace", "add", bundle.root], H.PLUGIN_WRITE_TIMEOUT_MS);
    return { same, installed: same ? await this.installed(bundle.marketplace) : previous };
  }

  async ensureBuiltin(bundle: CodexBuiltinBundle): Promise<void> {
    const { same, installed: before } = await this.#syncMarketplace(bundle);
    const turnedOff = new Set(same ? [] : before.filter((p) => !p.enabled).map((p) => p.id));
    const installed = same ? before : await this.installed(bundle.marketplace);
    for (const p of bundle.plugins) {
      const id = `${p.name}@${bundle.marketplace}`;
      const found = installed.find((x) => x.id === id);
      if (found?.version === p.version) continue;
      await this.install(id);
      if (found?.enabled === false || (!found && turnedOff.has(id)))
        await this.setEnabled(id, false);
    }
  }

  async ensureSession(bundle: CodexBuiltinBundle): Promise<void> {
    const { same, installed: before } = await this.#syncMarketplace(bundle);
    const installed = same ? before : await this.installed(bundle.marketplace);
    for (const p of bundle.plugins) {
      const id = `${p.name}@${bundle.marketplace}`;
      const found = installed.find((x) => x.id === id);
      if (found?.version !== p.version) await this.install(id);
      if (found?.version !== p.version || found.enabled !== false) await this.setEnabled(id, false);
    }
    const now = await this.installed(bundle.marketplace);
    for (const p of bundle.plugins) {
      const id = `${p.name}@${bundle.marketplace}`;
      const found = now.find((x) => x.id === id);
      if (found?.version !== p.version || found.enabled !== false)
        throw new CodexPluginError("failed", `The session plugin ${id} is not installed and off`);
    }
  }
}
