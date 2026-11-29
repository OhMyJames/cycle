import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  builtinPluginNames,
  MARKETPLACE_DIR,
  SESSION_MARKETPLACE,
  SESSION_MARKETPLACE_DIR,
  sessionPluginNames,
} from "../src/index.ts";

const json = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

const MARKETPLACES = [
  { root: MARKETPLACE_DIR, name: "clawdot", names: builtinPluginNames() },
  { root: SESSION_MARKETPLACE_DIR, name: SESSION_MARKETPLACE, names: sessionPluginNames() },
];

for (const { root, name: marketplaceName, names } of MARKETPLACES) {
  test(`${marketplaceName}: there is at least one plugin, and the marketplace lists exactly the directories`, () => {
    expect(names.length).toBeGreaterThan(0);
    const marketplace = json(join(root, ".claude-plugin", "marketplace.json"));
    expect(marketplace.name).toBe(marketplaceName);
    const listed = (marketplace.plugins as { name: string; source: string }[]).map((p) => p.name);
    expect(listed.sort()).toEqual(names);
    for (const plugin of marketplace.plugins as { name: string; source: string }[]) {
      expect(plugin.source).toBe(`./plugins/${plugin.name}`);
    }
  });

  for (const name of names) {
    const dir = join(root, "plugins", name);
    test(`${name}: its manifest names it as its directory does and has a version`, () => {
      const manifest = json(join(dir, ".claude-plugin", "plugin.json"));
      expect(manifest.name).toBe(name);
      expect(String(manifest.version)).toMatch(/^\d+\.\d+\.\d+$/);
      expect(typeof manifest.description).toBe("string");
    });

    test(`${name}: each skill is a directory with a SKILL.md whose name is the directory's`, () => {
      const skills = join(dir, "skills");
      if (!existsSync(skills)) return;
      for (const skill of new Bun.Glob("*/SKILL.md").scanSync(skills)) {
        const skillDir = skill.split("/")[0];
        const head = readFileSync(join(skills, skill), "utf8").split("---")[1] ?? "";
        expect(head).toMatch(new RegExp(`^name: ${skillDir}$`, "m"));
        expect(head).toMatch(/^description: .+/m);
      }
    });
  }
}

test("a session plugin and a built-in one never share a name: an agent would take one for the other", () => {
  for (const name of sessionPluginNames()) expect(builtinPluginNames()).not.toContain(name);
});

test("a session plugin is skills only: no MCP servers, hooks, agents or commands reach a session through it", () => {
  for (const name of sessionPluginNames()) {
    const dir = join(SESSION_MARKETPLACE_DIR, "plugins", name);
    for (const part of [".mcp.json", "hooks", "agents", "commands"])
      expect(existsSync(join(dir, part))).toBe(false);
    expect(existsSync(join(dir, "skills"))).toBe(true);
  }
});
