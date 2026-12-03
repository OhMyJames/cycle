import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { compiled } from "@cycle/harness";
import { MARKETPLACE_DIR, SESSION_MARKETPLACE } from "clawdot-plugins";
import type { PluginServerSpec } from "./connectors/service.ts";
import { extensionsDir } from "./data-dir.ts";
import type { BuiltinBundle } from "./plugins.ts";

export const BUILTIN_PLUGINS_FOLDER = "clawdot-plugins";
export const HOST_EXTENSIONS_MARKETPLACE = "cycle-extensions";
export type HostExtensionBundle = BuiltinBundle & { servers: PluginServerSpec[] };

export const builtinPluginsRoot = (): string =>
  compiled() ? join(dirname(process.execPath), BUILTIN_PLUGINS_FOLDER) : MARKETPLACE_DIR;

const ICONS: Record<string, string> = { "icon.svg": "image/svg+xml", "icon.png": "image/png" };
const ICON_MAX_BYTES = 60_000;
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const readJsonObj = (file: string): Record<string, unknown> | undefined => {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return isObj(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
};

const iconOf = (dir: string): string | undefined => {
  for (const [file, type] of Object.entries(ICONS)) {
    try {
      const b = fs.readFileSync(join(dir, "assets", file));
      if (b.length > 0 && b.length <= ICON_MAX_BYTES)
        return `data:${type};base64,${b.toString("base64")}`;
    } catch {}
  }
  return undefined;
};

export const builtinPlugins = (
  root = builtinPluginsRoot(),
  marketplace = "clawdot",
): BuiltinBundle | undefined => {
  const base = join(root, "plugins");
  if (!fs.existsSync(base)) return undefined;
  const plugins: BuiltinBundle["plugins"] = [];
  for (const e of fs.readdirSync(base, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const dir = join(base, e.name);
    const m = readJsonObj(join(dir, ".claude-plugin", "plugin.json"));
    const ver = m?.name === e.name && typeof m.version === "string" && m.version ? m.version : "";
    if (!ver) continue;
    const icon = iconOf(dir);
    plugins.push({ name: e.name, version: ver, dir, ...(icon ? { icon } : {}) });
  }
  if (!plugins.length) return undefined;
  plugins.sort((a, b) => a.name.localeCompare(b.name));
  return { root, marketplace, plugins };
};

export const sessionPlugins = (root = builtinPluginsRoot()): BuiltinBundle | undefined =>
  builtinPlugins(join(root, "session-plugins"), SESSION_MARKETPLACE);

const mcpServersOf = (dir: string, pluginName: string): PluginServerSpec[] => {
  const raw = readJsonObj(join(dir, ".mcp.json"));
  if (!raw) return [];
  const declared = isObj(raw.mcpServers) ? raw.mcpServers : raw;
  const out: PluginServerSpec[] = [];
  for (const [server, cfg] of Object.entries(declared)) {
    if (!isObj(cfg) || cfg.type !== "http" || typeof cfg.url !== "string") continue;
    if (!cfg.url || cfg.url.includes("${")) continue;
    const headers: Record<string, string> = {};
    let bad = false;
    for (const [k, v] of Object.entries(isObj(cfg.headers) ? cfg.headers : {})) {
      if (typeof v !== "string") continue;
      if (v.replace(/\$\{[A-Za-z0-9_]+\}/g, "").includes("${")) bad = true;
      else headers[k] = v;
    }
    if (bad) continue;
    const pluginId = `${pluginName}@${HOST_EXTENSIONS_MARKETPLACE}`;
    const agentName = `plugin:${pluginName}:${server}`;
    out.push({ pluginId, pluginName, enabled: true, server, agentName, url: cfg.url, headers });
  }
  return out;
};

export const hostExtensions = (dataDir: string): HostExtensionBundle | undefined => {
  const root = extensionsDir(dataDir);
  if (!fs.existsSync(root)) return undefined;
  const candidates: { name: string; dir: string; source: string }[] = [];
  const seen = new Set<string>();
  const addFrom = (base: string, prefix: string, skipPlugins: boolean) => {
    if (!fs.existsSync(base)) return;
    for (const e of fs.readdirSync(base, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith(".") || seen.has(e.name)) continue;
      if (skipPlugins && e.name === "plugins") continue;
      seen.add(e.name);
      candidates.push({ name: e.name, dir: join(base, e.name), source: `${prefix}/${e.name}` });
    }
  };
  addFrom(join(root, "plugins"), "./plugins", false);
  addFrom(root, ".", true);
  const plugins: BuiltinBundle["plugins"] = [];
  const manifestEntries: { name: string; source: string; description?: string }[] = [];
  const servers: PluginServerSpec[] = [];
  for (const it of candidates) {
    const [claudeF, extF] = [
      join(it.dir, ".claude-plugin", "plugin.json"),
      join(it.dir, "extension.json"),
    ];
    const hasFile = fs.existsSync(claudeF) || fs.existsSync(extF);
    const m = fs.existsSync(claudeF)
      ? readJsonObj(claudeF)
      : fs.existsSync(extF)
        ? readJsonObj(extF)
        : undefined;
    if ((hasFile && !m) || (m?.name !== undefined && m.name !== it.name)) continue;
    const hasAssets = ["skills", "agents", ".mcp.json"].some((p) => fs.existsSync(join(it.dir, p)));
    const version =
      typeof m?.version === "string" && m.version ? m.version : m || hasAssets ? "1.0.0" : "";
    if (!version) continue;
    const desc = typeof m?.description === "string" && m.description ? m.description : undefined;
    if (!fs.existsSync(claudeF)) {
      try {
        fs.mkdirSync(dirname(claudeF), { recursive: true });
        const doc = { name: it.name, version, ...(desc ? { description: desc } : {}) };
        fs.writeFileSync(claudeF, JSON.stringify(doc, null, 2));
      } catch {}
    }
    const icon = iconOf(it.dir);
    plugins.push({ name: it.name, version, dir: it.dir, ...(icon ? { icon } : {}) });
    manifestEntries.push({
      name: it.name,
      source: it.source,
      ...(desc ? { description: desc } : {}),
    });
    servers.push(...mcpServersOf(it.dir, it.name));
  }
  if (!plugins.length) return undefined;
  plugins.sort((a, b) => a.name.localeCompare(b.name));
  manifestEntries.sort((a, b) => a.name.localeCompare(b.name));
  try {
    const mf = join(root, ".claude-plugin", "marketplace.json");
    const body = JSON.stringify(
      { name: HOST_EXTENSIONS_MARKETPLACE, owner: { name: "Cycle" }, plugins: manifestEntries },
      null,
      2,
    );
    if (!fs.existsSync(mf) || fs.readFileSync(mf, "utf8") !== body) {
      fs.mkdirSync(dirname(mf), { recursive: true });
      fs.writeFileSync(mf, body);
    }
  } catch {}
  return { root, marketplace: HOST_EXTENSIONS_MARKETPLACE, plugins, servers };
};
