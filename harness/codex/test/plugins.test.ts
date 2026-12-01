import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexPlugins, withPluginEnabled } from "../src/plugins.ts";

test("the enabled switch of one plugin is written and nothing else of config.toml is touched", () => {
  const id = "basics@clawdot";
  expect(withPluginEnabled("", id, false)).toBe('[plugins."basics@clawdot"]\nenabled = false\n');
  const other = 'model = "x"\n\n[plugins."other@m"]\nenabled = true\n';
  expect(withPluginEnabled(other, id, false)).toBe(
    `${other}\n[plugins."basics@clawdot"]\nenabled = false\n`,
  );
  const mine = '[plugins."basics@clawdot"]\nenabled = true\n\n[other]\na = 1\n';
  expect(withPluginEnabled(mine, id, false)).toBe(
    '[plugins."basics@clawdot"]\nenabled = false\n\n[other]\na = 1\n',
  );
  expect(withPluginEnabled('[plugins."basics@clawdot"]\nfoo = 1\n[other]\n', id, true)).toBe(
    '[plugins."basics@clawdot"]\nenabled = true\nfoo = 1\n[other]\n',
  );
});

/** A `codex` that is a table of what it has and says. */
const fakeCodex = () => {
  const commands: string[] = [];
  const state = {
    marketplaces: [] as { name: string; root: string }[],
    installed: new Map<string, string>(),
  };
  const plugin = new CodexPlugins({
    executable: () => "/bin/codex",
    args: ["-c", "x=1"],
    env: { CODEX_HOME: "/tmp/does-not-matter-codex-home-test" },
    cwd: "/tmp",
    run: async (command) => {
      const args = command.slice(1).join(" ");
      commands.push(args);
      const rest = command.slice(command.indexOf("plugin") + 1);
      const ok = (stdout = "") => ({ code: 0, stdout, stderr: "", timedOut: false });
      if (rest[0] === "marketplace" && rest[1] === "list") {
        return ok(
          JSON.stringify({
            marketplaces: state.marketplaces.map((m) => ({
              name: m.name,
              root: m.root,
              marketplaceSource: { sourceType: "local", source: m.root },
            })),
          }),
        );
      }
      if (rest[0] === "marketplace" && rest[1] === "add") {
        state.marketplaces.push({ name: "clawdot", root: rest[2] ?? "" });
        return ok();
      }
      if (rest[0] === "add") {
        state.installed.set(rest[1] ?? "", "1.0.0");
        return ok();
      }
      if (rest[0] === "list") {
        return ok(
          JSON.stringify({
            installed: [...state.installed].map(([id, version]) => ({
              pluginId: id,
              name: id.split("@")[0],
              marketplaceName: "clawdot",
              version,
              enabled: true,
            })),
            available: [],
          }),
        );
      }
      return { code: 1, stdout: "", stderr: "unrecognized subcommand", timedOut: false };
    },
  });
  return { plugin, commands, state };
};

test("what ships is added as a marketplace once and each plugin installed once", async () => {
  const { plugin, commands } = fakeCodex();
  const bundle = {
    root: "/shipped",
    marketplace: "clawdot",
    plugins: [{ name: "basics", version: "1.0.0", dir: "/shipped/plugins/basics" }],
  };
  await plugin.ensureBuiltin(bundle);
  await plugin.ensureBuiltin(bundle);
  expect(commands.filter((c) => c.includes("marketplace add"))).toHaveLength(1);
  expect(commands.filter((c) => c.endsWith("plugin add basics@clawdot"))).toHaveLength(1);
  expect(commands.every((c) => c.startsWith("-c x=1 plugin"))).toBe(true);
  // Builtin sync scopes `plugin list` to the bundle's marketplace so remote curated catalogs are never polled.
  expect(commands.filter((c) => c.includes("plugin list"))).toEqual([
    "-c x=1 plugin list -m clawdot --json",
    "-c x=1 plugin list -m clawdot --json",
  ]);
});

/** A `codex` whose plugins are on or off as its config.toml says, as the real one lists them. */
const sessionCodex = async () => {
  const home = await mkdtemp(join(tmpdir(), "cycle-codex-session-"));
  const commands: string[] = [];
  const state = {
    marketplaces: [] as { name: string; root: string }[],
    installed: new Map<string, string>(),
    version: "0.1.0",
  };
  const enabledIn = (id: string) => {
    const toml = existsSync(join(home, "config.toml"))
      ? readFileSync(join(home, "config.toml"), "utf8")
      : "";
    const at = toml.indexOf(`[plugins."${id}"]`);
    return at < 0 || !/^enabled = false$/m.test(toml.slice(at).split(/\n\[/)[0] ?? "");
  };
  const plugin = new CodexPlugins({
    executable: () => "/bin/codex",
    args: [],
    env: { CODEX_HOME: home },
    cwd: "/tmp",
    run: async (command) => {
      const rest = command.slice(command.indexOf("plugin") + 1);
      commands.push(rest.join(" "));
      const ok = (stdout = "") => ({ code: 0, stdout, stderr: "", timedOut: false });
      if (rest[0] === "marketplace" && rest[1] === "list")
        return ok(
          JSON.stringify({
            marketplaces: state.marketplaces.map((m) => ({
              name: m.name,
              root: m.root,
              marketplaceSource: { sourceType: "local", source: m.root },
            })),
          }),
        );
      if (rest[0] === "marketplace" && rest[1] === "add") {
        state.marketplaces.push({ name: "cycle-session", root: rest[2] ?? "" });
        return ok();
      }
      if (rest[0] === "add") {
        const id = rest[1] ?? "";
        state.installed.set(id, state.version);
        // `plugin add` turns it on, as Codex does.
        await writeFile(
          join(home, "config.toml"),
          withPluginEnabled(
            existsSync(join(home, "config.toml"))
              ? readFileSync(join(home, "config.toml"), "utf8")
              : "",
            id,
            true,
          ),
        );
        return ok();
      }
      if (rest[0] === "list")
        return ok(
          JSON.stringify({
            installed: [...state.installed].map(([id, version]) => ({
              pluginId: id,
              name: id.split("@")[0],
              marketplaceName: id.split("@")[1],
              version,
              enabled: enabledIn(id),
            })),
            available: [],
          }),
        );
      return { code: 1, stdout: "", stderr: "unrecognized subcommand", timedOut: false };
    },
  });
  return { plugin, commands, state, home, enabledIn };
};

const SESSION_BUNDLE = {
  root: "/shipped/session-plugins",
  marketplace: "cycle-session",
  plugins: [
    { name: "cycle-shape", version: "0.1.0", dir: "/shipped/session-plugins/plugins/cycle-shape" },
  ],
};

test("the session plugins are installed from their own marketplace and left off, so only a thread that asks loads them", async () => {
  const { plugin, commands, state, home, enabledIn } = await sessionCodex();
  try {
    await plugin.ensureSession(SESSION_BUNDLE);
    expect(commands.filter((c) => c.startsWith("marketplace add"))).toEqual([
      "marketplace add /shipped/session-plugins",
    ]);
    expect(state.installed.get("cycle-shape@cycle-session")).toBe("0.1.0");
    expect(enabledIn("cycle-shape@cycle-session")).toBe(false);

    // Turned on by hand since: off again. Nothing is installed again while the version is the same.
    await writeFile(
      join(home, "config.toml"),
      withPluginEnabled(
        readFileSync(join(home, "config.toml"), "utf8"),
        "cycle-shape@cycle-session",
        true,
      ),
    );
    commands.length = 0;
    await plugin.ensureSession(SESSION_BUNDLE);
    expect(commands.filter((c) => c.startsWith("add") || c.startsWith("marketplace add"))).toEqual(
      [],
    );
    expect(enabledIn("cycle-shape@cycle-session")).toBe(false);

    // A newer one ships: installed again, and still off.
    state.version = "0.2.0";
    await plugin.ensureSession({
      ...SESSION_BUNDLE,
      plugins: [
        { ...SESSION_BUNDLE.plugins[0], version: "0.2.0" } as (typeof SESSION_BUNDLE.plugins)[0],
      ],
    });
    expect(commands).toContain("add cycle-shape@cycle-session");
    expect(enabledIn("cycle-shape@cycle-session")).toBe(false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a session plugin that does not end up installed, of the shipped version and off, is a failure", async () => {
  const { plugin, state, home } = await sessionCodex();
  try {
    // Codex installs something else than what ships (an older copy in its cache): said, not taken as done.
    state.version = "0.0.9";
    await expect(plugin.ensureSession(SESSION_BUNDLE)).rejects.toThrow(/not installed and off/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
