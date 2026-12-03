import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as H from "@cycle/harness";
import { sdkBundledClaude } from "./binary.ts";
export type ClaudePluginFailureReason = H.PluginFailureReason;
export type ClaudePluginSource = H.ProviderSource;
export type ClaudePluginServer = H.ProviderServer;
export type ClaudePlugin = H.ProviderPlugin;
export type ClaudePluginSnapshot = H.ProviderSnapshot;
export type ClaudeBuiltinBundle = H.BuiltinBundle;
export class ClaudePluginError extends H.HarnessPluginError {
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
const text = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;
const countHooks = (root: string): number => {
  const hooks = H.readJsonObject(join(root, "hooks", "hooks.json"))?.hooks;
  let count = 0;
  for (const ms of Object.values(H.isJsonObject(hooks) ? hooks : {}))
    for (const m of Array.isArray(ms) ? ms : [])
      count += H.isJsonObject(m) && Array.isArray(m.hooks) ? m.hooks.length : 1;
  return count;
};
const serversOf = (pluginName: string, declared: unknown): ClaudePluginServer[] =>
  !H.isJsonObject(declared)
    ? []
    : Object.entries(declared).map(([name, cfg]) => {
        const server: ClaudePluginServer = { name, agentName: `plugin:${pluginName}:${name}` };
        const url = H.isJsonObject(cfg) && cfg.type === "http" ? text(cfg.url) : undefined;
        if (!url || url.includes("${")) return server;
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(
          H.isJsonObject(cfg) && H.isJsonObject(cfg.headers) ? cfg.headers : {},
        )) {
          if (typeof v !== "string") continue;
          if (v.replace(/\$\{[A-Za-z0-9_]+\}/g, "").includes("${")) return server;
          headers[k] = v;
        }
        return { ...server, http: { url, headers } };
      });
const installedOf = (raw: unknown): ClaudePlugin | undefined => {
  if (!H.isJsonObject(raw)) return undefined;
  const id = text(raw.id);
  if (!id || (raw.scope !== undefined && raw.scope !== "user")) return undefined;
  const { name, sourceId } = H.splitScopedPluginId(id);
  if (sourceId === "builtin") return undefined;
  const servers = serversOf(name, raw.mcpServers);
  const root = text(raw.readFromFolder) ?? text(raw.installPath);
  const contents = !root
    ? { skills: 0, commands: 0, agents: 0, hooks: 0, mcpServers: servers.length }
    : {
        skills: H.countMatchingFiles(join(root, "skills"), (n) => n === "SKILL.md"),
        commands: H.countMatchingFiles(join(root, "commands"), (n) => n.endsWith(".md")),
        agents: H.countMatchingFiles(join(root, "agents"), (n) => n.endsWith(".md")),
        hooks: countHooks(root),
        mcpServers: servers.length,
      };
  return H.compact({
    id,
    name,
    sourceId,
    installed: true,
    description: root
      ? text(H.readJsonObject(join(root, ".claude-plugin", "plugin.json"))?.description)
      : undefined,
    enabled: raw.enabled === true,
    scope: "user" as const,
    version: text(raw.version),
    contents,
    servers,
  });
};
const availableOf = (raw: unknown): ClaudePlugin | undefined => {
  if (!H.isJsonObject(raw)) return undefined;
  const id = text(raw.pluginId);
  if (!id) return undefined;
  const split = H.splitScopedPluginId(id);
  return H.compact({
    id,
    name: text(raw.name) ?? split.name,
    sourceId: text(raw.marketplaceName) ?? split.sourceId,
    installed: false,
    description: text(raw.description),
    version: text(raw.version),
  });
};
const sourceOf = (raw: unknown): ClaudePluginSource | undefined => {
  if (!H.isJsonObject(raw)) return undefined;
  const name = text(raw.name);
  if (!name) return undefined;
  const from = text(raw.source);
  const kind: ClaudePluginSource["kind"] =
    from === "directory" || from === "file"
      ? "directory"
      : from === "github" || from === "git"
        ? "git"
        : from === "url"
          ? "url"
          : "other";
  return H.compact({
    id: name,
    name,
    kind,
    removable: true,
    location: text(raw.repo) ?? text(raw.url) ?? text(raw.path),
  });
};
const refusal = (said: Record<string, unknown>): ClaudePluginError => {
  const code = typeof said.failureCode === "string" ? said.failureCode : "";
  const reason: ClaudePluginFailureReason = [
    "not_found",
    "not_installed",
    "invalid_source",
    "not_configured",
  ].includes(code)
    ? "not_found"
    : code.includes("command")
      ? "needs_command"
      : "failed";
  return new ClaudePluginError(reason, text(said.message) ?? "");
};
const named = (id: string) => {
  if (id.startsWith("-")) throw new ClaudePluginError("not_found", "");
};
export class ClaudePlugins {
  readonly #exe: string | undefined;
  readonly #env: Record<string, string>;
  readonly #cwd: string;
  readonly #run: RunCommand;
  readonly #directToggle: boolean;
  constructor(options: ClaudePluginsOptions) {
    this.#exe = options.executable ?? sdkBundledClaude();
    this.#env = options.env;
    this.#cwd = options.cwd;
    this.#run = options.run ?? H.runPluginCli;
    this.#directToggle = options.run === undefined;
  }
  async #exec(
    args: readonly string[],
    timeoutMs: number,
  ): Promise<{ stdout: string; ok: boolean }> {
    if (!this.#exe) throw new ClaudePluginError("unavailable", "");
    mkdirSync(this.#cwd, { recursive: true });
    const res = await this.#run([this.#exe, "plugin", ...args], {
      env: this.#env,
      cwd: this.#cwd,
      timeoutMs,
    }).catch(() => {
      throw new ClaudePluginError("unavailable", "");
    });
    if (res.timedOut) throw new ClaudePluginError("timeout", "");
    return { stdout: res.stdout, ok: res.code === 0 };
  }
  async #read(args: readonly string[]): Promise<unknown> {
    const { stdout: out, ok } = await this.#exec([...args, "--json"], H.PLUGIN_READ_TIMEOUT_MS);
    if (!ok) {
      const said = H.parseJson(out.trim().split("\n").at(-1) ?? "");
      if (H.isJsonObject(said) && "outcome" in said) throw refusal(said);
      throw new ClaudePluginError("failed", "");
    }
    const parsed = H.parseJson(out);
    if (parsed === undefined) throw new ClaudePluginError("failed", out.trim().slice(0, 500));
    return parsed;
  }
  async #write(args: readonly string[]): Promise<Record<string, unknown>> {
    const end = args.indexOf("--");
    const asked =
      end === -1 ? [...args, "--json"] : [...args.slice(0, end), "--json", ...args.slice(end)];
    const { stdout: out } = await this.#exec(asked, H.PLUGIN_WRITE_TIMEOUT_MS);
    const res = H.parseJson(out.trim().split("\n").at(-1) ?? "");
    if (res === undefined) throw new ClaudePluginError("failed", out.trim().slice(0, 500));
    if (!H.isJsonObject(res)) throw new ClaudePluginError("failed", "");
    if (res.outcome !== "ok") throw refusal(res);
    return res;
  }
  async snapshot(): Promise<ClaudePluginSnapshot> {
    const [listing, marketplaces] = await Promise.all([
      this.#read(["list", "--available"]),
      this.#read(["marketplace", "list"]),
    ]);
    if (
      !H.isJsonObject(listing) ||
      !Array.isArray(listing.installed) ||
      !Array.isArray(marketplaces)
    )
      throw new ClaudePluginError("failed", "");
    const sources = marketplaces.flatMap((s) => sourceOf(s) ?? []);
    const installed = H.dedupePluginsById(listing.installed, installedOf);
    const byId = new Map(installed.map((p) => [p.id, p]));
    const [available, seen] = [[] as ClaudePlugin[], new Set<string>()];
    for (const raw of Array.isArray(listing.available) ? listing.available : []) {
      const p = availableOf(raw);
      if (!p || seen.has(p.id)) continue;
      seen.add(p.id);
      const mine = byId.get(p.id);
      if (!mine) available.push(p);
      else {
        mine.description ??= p.description;
        mine.name = p.name;
        available.push(mine);
      }
    }
    for (const p of installed) if (!seen.has(p.id)) available.push(p);
    const known = new Set(sources.map((s) => s.id));
    for (const p of available)
      if (p.sourceId && !known.has(p.sourceId)) {
        known.add(p.sourceId);
        sources.unshift({ id: p.sourceId, name: p.sourceId, kind: "builtin", removable: false });
      }
    return { sources, installed, available };
  }
  async installed(): Promise<ClaudePlugin[]> {
    const listing = await this.#read(["list"]);
    if (!Array.isArray(listing)) throw new ClaudePluginError("failed", "");
    return H.dedupePluginsById(listing, installedOf);
  }
  install = async (id: string) => {
    named(id);
    await this.#write(["install", id, "--scope", "user"]);
  };
  uninstall = async (id: string) => {
    named(id);
    await this.#write(["uninstall", id, "--scope", "user"]);
  };
  async update(id: string): Promise<{ updated: boolean }> {
    named(id);
    const r = await this.#write(["update", id, "--scope", "user"]);
    return { updated: r.updateOutcome !== "up_to_date" && r.oldVersion !== r.newVersion };
  }
  async setEnabled(id: string, enabled: boolean): Promise<void> {
    named(id);
    const cfgDir = this.#env.CLAUDE_CONFIG_DIR;
    const pluginsMap =
      this.#directToggle && cfgDir
        ? H.readJsonObject(join(cfgDir, "plugins", "installed_plugins.json"))?.plugins
        : undefined;
    if (cfgDir && H.isJsonObject(pluginsMap) && id in pluginsMap) {
      const file = join(cfgDir, "settings.json");
      const cur = existsSync(file) ? (H.readJsonObject(file) ?? {}) : {};
      const enabledPlugins = {
        ...(H.isJsonObject(cur.enabledPlugins) ? cur.enabledPlugins : {}),
        [id]: enabled,
      };
      mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
      writeFileSync(file, `${JSON.stringify({ ...cur, enabledPlugins }, null, 2)}\n`);
      return;
    }
    await this.#write([enabled ? "enable" : "disable", id, "--scope", "user"]);
  }
  async addSource(location: string): Promise<string> {
    const name = text(
      (await this.#write(["marketplace", "add", "--scope", "user", "--", location])).marketplace,
    );
    if (!name) throw new ClaudePluginError("failed", "");
    return name;
  }
  removeSource = async (id: string) => {
    await this.#write(["marketplace", "remove", "--", id]);
  };
  refreshSource = async (id?: string) => {
    await this.#write(["marketplace", "update", ...(id !== undefined ? ["--", id] : [])]);
  };
  async ensureBuiltin(bundle: ClaudeBuiltinBundle): Promise<void> {
    const mps = await this.#read(["marketplace", "list"]);
    const have = (Array.isArray(mps) ? mps : [])
      .flatMap((s) => sourceOf(s) ?? [])
      .find((s) => s.id === bundle.marketplace);
    const same = have !== undefined && H.samePath(have.location, bundle.root);
    const turnedOff = new Set(
      same ? [] : (await this.installed()).filter((p) => !p.enabled).map((p) => p.id),
    );
    if (have && !same) await this.removeSource(have.id);
    if (!same) await this.addSource(bundle.root);
    const installed = await this.installed();
    for (const p of bundle.plugins) {
      const id = `${p.name}@${bundle.marketplace}`;
      const found = installed.find((x) => x.id === id);
      if (!found) {
        await this.install(id);
        if (turnedOff.has(id)) await this.setEnabled(id, false);
      } else if (found.version !== p.version) {
        await this.refreshSource(bundle.marketplace);
        await this.update(id);
      }
    }
  }
}
