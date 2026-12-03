import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk/experimental/v2";
import { META } from "@cycle/protocol";
import { builtinPlugins, hostExtensions } from "../src/builtin-plugins.ts";
import { CycleDb, Daemon, FolderTrust } from "../src/index.ts";
import { connectClient } from "./client.ts";
import { fakeAgent } from "./fake-agent.ts";

test("the plugins that ship with Cycle are the directories of packages/clawdot-plugins, with their versions", () => {
  const bundle = builtinPlugins();
  expect(bundle?.marketplace).toBe("clawdot");
  const basics = bundle?.plugins.find((plugin) => plugin.name === "clawdot-itsaplan");
  expect(basics?.version).toMatch(/^\d+\.\d+\.\d+/);
  expect(basics?.dir).toBe(`${bundle?.root}/plugins/clawdot-itsaplan`);
});

test("a folder without plugins is no bundle", () => {
  expect(builtinPlugins("/nonexistent-cycle-plugins")).toBeUndefined();
});

test("a plugin's assets/icon.svg is given as a data URL, small enough to send with the list", () => {
  const basics = builtinPlugins()?.plugins.find((plugin) => plugin.name === "clawdot-itsaplan");
  expect(basics?.icon).toStartWith("data:image/svg+xml;base64,");
  expect(basics?.icon?.length).toBeLessThan(100_000);
});

test("a plugin whose manifest does not name it as its folder does is left out: its id would be one nothing installs", async () => {
  const root = mkdtempSync(join(tmpdir(), "builtin-plugins-"));
  try {
    for (const [dir, name] of [
      ["right", "right"],
      ["wrong", "somethingelse"],
    ] as const) {
      mkdirSync(join(root, "plugins", dir, ".claude-plugin"), { recursive: true });
      writeFileSync(
        join(root, "plugins", dir, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name, version: "1.0.0" }),
      );
    }
    expect(builtinPlugins(root)?.plugins.map((p) => p.name)).toEqual(["right"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CycleDb two-tier host_settings and workspace_settings migrate folder_trust and mirror kv_state", async () => {
  const root = mkdtempSync(join(tmpdir(), "cycle-db-tiers-"));
  try {
    const seeded = CycleDb.open(root);
    seeded.sqlite.run(
      "INSERT INTO kv_state (namespace, key, value_json, revision) VALUES ('folder_trust', '/legacy/repo', 'true', 1)",
    );
    seeded.sqlite.run("DELETE FROM workspace_settings");
    seeded.close();

    const db = CycleDb.open(root);
    expect(db.workspaceGet("/legacy/repo", "trusted")?.valueJson).toBe("true");
    db.hostSet("ui", "locale", '"zh-CN"');
    expect(db.hostGet("ui", "locale")?.valueJson).toBe('"zh-CN"');
    expect(db.kvGet("ui", "locale")?.valueJson).toBe('"zh-CN"');

    const trust = new FolderTrust(db);
    expect(trust.of("/legacy/repo/sub")).toEqual({
      path: "/legacy/repo/sub",
      trusted: true,
      from: "/legacy/repo",
    });
    await trust.set("/workspace/app", true);
    expect(db.workspaceGet("/workspace/app", "trusted")?.valueJson).toBe("true");
    const mirrored = db.sqlite
      .query<{ key: string; value_json: string }, []>(
        "SELECT key, value_json FROM kv_state WHERE namespace = 'folder_trust' ORDER BY key ASC",
      )
      .all();
    expect(mirrored).toEqual([
      { key: "/legacy/repo", value_json: "true" },
      { key: "/workspace/app", value_json: "true" },
    ]);
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hostExtensions discovers <dataDir>/extensions, mounts across claude/codex/agy sessions, and registers HTTP MCP servers in ConnectorService", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-extensions-"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as { id: number };
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { ok: true } });
    },
  });
  let daemon: Daemon | undefined;
  try {
    const extOne = join(root, "extensions", "team-kit");
    mkdirSync(join(extOne, "skills", "review"), { recursive: true });
    writeFileSync(join(extOne, "skills", "review", "SKILL.md"), "---\nname: review\n---\n");
    writeFileSync(
      join(extOne, "extension.json"),
      JSON.stringify({ name: "team-kit", version: "2.1.0" }),
    );
    writeFileSync(
      join(extOne, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          docs: { type: "http", url: `http://127.0.0.1:${server.port}/mcp` },
        },
      }),
    );

    const extTwo = join(root, "extensions", "plugins", "ops-helper");
    mkdirSync(join(extTwo, "agents"), { recursive: true });
    writeFileSync(join(extTwo, "agents", "triage.md"), "# triage\n");

    const bundle = hostExtensions(root);
    expect(bundle?.marketplace).toBe("cycle-extensions");
    expect(bundle?.plugins.map((p) => [p.name, p.version])).toEqual([
      ["ops-helper", "1.0.0"],
      ["team-kit", "2.1.0"],
    ]);
    expect(existsSync(join(extOne, ".claude-plugin", "plugin.json"))).toBe(true);
    expect(
      JSON.parse(
        readFileSync(join(root, "extensions", ".claude-plugin", "marketplace.json"), "utf8"),
      ).name,
    ).toBe("cycle-extensions");

    const work = join(root, "work");
    mkdirSync(work, { recursive: true });
    const claude = fakeAgent({}, { mcpHttp: true });
    const codex = fakeAgent({}, { mcpHttp: true });
    const agy = fakeAgent({}, { mcpHttp: true });
    const logs = { claude: claude.log, codex: codex.log, agy: agy.log } as const;
    daemon = await Daemon.start({
      dataDir: root,
      agents: [
        { ...claude.definition, id: "claude", name: "Claude", sessionPlugins: true },
        { ...codex.definition, id: "codex", name: "Codex", sessionPlugins: true },
        { ...agy.definition, id: "agy", name: "Antigravity", sessionPlugins: true },
      ],
    });
    const client = await connectClient(daemon);
    const call = <R>(method: string, params: Record<string, unknown>): Promise<R> =>
      client.agent.request(method as never, params as never) as Promise<R>;
    const trustRes = await call<{ trusted: boolean }>("_cycle/trust/set", {
      path: work,
      trusted: true,
    });
    expect(trustRes.trusted).toBe(true);

    const connectors = await call<{
      connectors: {
        name: string;
        origin?: Record<string, unknown>;
      }[];
    }>("_cycle/connectors/list", {});
    expect(connectors.connectors).toHaveLength(1);
    expect(connectors.connectors[0]?.origin).toEqual({
      type: "plugin",
      agentId: "cycle",
      pluginId: "team-kit@cycle-extensions",
      pluginName: "team-kit",
      server: "docs",
    });

    for (const agent of ["claude", "codex", "agy"] as const) {
      await client.agent.request(methods.agent.session.new, {
        cwd: work,
        _meta: { [META.agent]: agent },
      });
      const got = logs[agent].news[0] as {
        mcpServers?: { name: string }[];
        _meta?: Record<string, unknown>;
      };
      expect(got.mcpServers?.map((s) => s.name)).toContain("plugin:team-kit:docs");
      expect(got._meta?.[META.plugins]).toEqual([
        { name: "ops-helper", dir: extTwo, marketplace: "cycle-extensions" },
        { name: "team-kit", dir: extOne, marketplace: "cycle-extensions" },
      ]);
    }
    client.close();
  } finally {
    await daemon?.close();
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});
