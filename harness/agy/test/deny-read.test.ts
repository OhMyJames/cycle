import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, methods } from "@agentclientprotocol/sdk/experimental/v2";
import { createAdapter } from "../src/agent.ts";
import { isDeniedToolCall, seatbeltProfile } from "../src/deny-read.ts";
import { agySettingsPath } from "../src/permissions.ts";
import { type AdapterConfig, buildAgyArgs, isOsDenyReadActive } from "../src/server.ts";
import { defaultInitResult, defaultSessionResponse, FakeV1Agent } from "./fake-v1.ts";

const tempDirs: string[] = [];
const makeTemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("isDeniedToolCall", () => {
  const denyRead = ["/data/gateway.json", "/data/executor.token", "/data/secrets.env"];

  test("blocks file tools targeting protected paths directly, via relative path, ~, $HOME, file://, or locations", () => {
    expect(
      isDeniedToolCall({ name: "read_file", input: { Path: "/data/gateway.json" } }, denyRead),
    ).toBe(true);
    expect(
      isDeniedToolCall(
        { name: "read_file", input: { Path: "../gateway.json" }, cwd: "/data/work" },
        denyRead,
      ),
    ).toBe(true);
    expect(
      isDeniedToolCall(
        { name: "read_file", input: { Path: "~/../gateway.json" }, home: "/data/agy" },
        denyRead,
      ),
    ).toBe(true);
    expect(
      isDeniedToolCall(
        { name: "read_file", input: { Path: "$HOME/../executor.token" }, home: "/data/agy" },
        denyRead,
      ),
    ).toBe(true);
    expect(
      isDeniedToolCall({ name: "read_file", input: { uri: "file:///data/secrets.env" } }, denyRead),
    ).toBe(true);
    expect(
      isDeniedToolCall(
        { name: "view_file", locations: [{ path: "/data/gateway.json", line: 1 }] },
        denyRead,
      ),
    ).toBe(true);
    expect(
      isDeniedToolCall(
        { name: "mcp_fs_read", input: { files: ["/work/ok.txt", "/data/executor.token"] } },
        denyRead,
      ),
    ).toBe(true);
  });

  test("blocks symlinks pointing to protected files", () => {
    const root = makeTemp("cycle-agy-deny-sym-");
    const dataDir = join(root, "data");
    const workDir = join(root, "work");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const gateway = join(dataDir, "gateway.json");
    writeFileSync(gateway, '{"token":"secret"}\n');
    const link = join(workDir, "innocent.json");
    symlinkSync(gateway, link);

    expect(
      isDeniedToolCall({ name: "read_file", input: { Path: link }, cwd: workDir }, [gateway]),
    ).toBe(true);
    expect(
      isDeniedToolCall({ name: "read_file", input: { Path: "innocent.json" }, cwd: workDir }, [
        gateway,
      ]),
    ).toBe(true);
    expect(
      isDeniedToolCall(
        { name: "run_command", input: { CommandLine: "cat innocent.json" }, cwd: workDir },
        [gateway],
      ),
    ).toBe(true);
  });

  test("blocks shell commands via globs, parent dir, inline scripts, relative Cwd, tight redirects, vars, and darwin case", () => {
    const cases: Array<{
      input: Record<string, unknown>;
      cwd?: string;
      platform?: NodeJS.Platform;
    }> = [
      { input: { CommandLine: "cat /data/gateway.json" } },
      { input: { CommandLine: 'head -n 1 "/data/executor.token"' } },
      { input: { CommandLine: "cd /data && cat gateway.json" } },
      { input: { CommandLine: "cat < /data/secrets.env" } },
      { input: { CommandLine: "cat</data/gateway.json" } },
      { input: { CommandLine: "cd /data && cat<gateway.json" } },
      { input: { CommandLine: "echo $(cat /data/gateway.json)" } },
      { input: { CommandLine: 'cat "$HOME/../gateway.json"' } },
      { input: { CommandLine: "cat ~/../executor.token" } },
      { input: { CommandLine: "cat /data/gat*" } },
      { input: { CommandLine: "cat /data/$FILE" } },
      { input: { CommandLine: "cd /data && cat gat*" } },
      { input: { CommandLine: "grep -r . /data" } },
      { input: { CommandLine: `python3 -c "print(open('/data/' + 'gateway.json').read())"` } },
      { input: { CommandLine: "dd if=/data/executor.token" } },
      { input: { CommandLine: "cat gateway.json", Cwd: "/data" } },
      { input: { CommandLine: "cat gateway.json", Cwd: ".." }, cwd: "/data/sub" },
      { input: { CommandLine: "cat /DATA/GATEWAY.JSON" }, platform: "darwin" },
    ];
    for (const c of cases) {
      expect(
        isDeniedToolCall(
          {
            name: "run_command",
            input: c.input,
            cwd: c.cwd ?? "/work",
            home: "/data/agy",
            platform: c.platform,
          },
          denyRead,
        ),
      ).toBe(true);
    }
    expect(
      isDeniedToolCall(
        { name: "read_file", input: { Path: "/data/GATEWAY.JSON" }, platform: "darwin" },
        denyRead,
      ),
    ).toBe(true);
    expect(
      isDeniedToolCall(
        { name: "read_file", input: { Path: "/data/GATEWAY.JSON" }, platform: "linux" },
        denyRead,
      ),
    ).toBe(false);
  });

  test("allows ordinary files, agy HOME files, non-path tool contents, and falls back on deep nesting", () => {
    expect(
      isDeniedToolCall(
        { name: "read_file", input: { Path: "/work/gateway.json" }, cwd: "/work" },
        denyRead,
      ),
    ).toBe(false);
    expect(
      isDeniedToolCall(
        {
          name: "run_command",
          input: { CommandLine: "cat /data/agy/notes.txt" },
          cwd: "/work",
          home: "/data/agy",
        },
        denyRead,
      ),
    ).toBe(false);
    expect(
      isDeniedToolCall(
        {
          name: "write_file",
          input: {
            Path: "/work/README.md",
            Content: "Tokens live in /data/gateway.json",
          },
          cwd: "/work",
        },
        denyRead,
      ),
    ).toBe(false);
    expect(
      isDeniedToolCall(
        {
          name: "grep_search",
          input: { Query: "/data/gateway.json", SearchPath: "/work" },
          cwd: "/work",
        },
        denyRead,
      ),
    ).toBe(false);
    expect(
      isDeniedToolCall(
        {
          name: "run_command",
          input: { CommandLine: "echo $(echo $(echo $(echo $(echo $(echo $(echo hi))))))" },
          cwd: "/work",
        },
        denyRead,
      ),
    ).toBe(false);
    expect(isDeniedToolCall({ name: "read_file", input: { Path: "/data/gateway.json" } }, [])).toBe(
      false,
    );
  });

  test("seatbeltProfile builds a valid deny-read and deny-write profile", () => {
    const profile = seatbeltProfile(["/data/gateway.json"]);
    expect(profile).toContain("(version 1)");
    expect(profile).toContain("(allow default)");
    expect(profile).toContain(
      '(deny file-read* (literal "/data/gateway.json") (subpath "/data/gateway.json"))',
    );
    expect(profile).toContain(
      '(deny file-write* (literal "/data/gateway.json") (subpath "/data/gateway.json"))',
    );
    expect(seatbeltProfile([])).toBeUndefined();
    const sandboxCfg: AdapterConfig = {
      env: { HOME: "/data/agy" },
      agyExecutable: "/bin/agy",
      sandbox: true,
      denyRead: ["/data/gateway.json"],
    };
    expect(buildAgyArgs(sandboxCfg)).toContain("--sandbox");
    expect(isOsDenyReadActive(sandboxCfg)).toBe(false);
  });

  test("blocks directory-scanning file tools on dataDir, ancestors, globs, and alternative shell/unknown tools", () => {
    expect(
      isDeniedToolCall(
        { name: "grep_search", input: { Query: "token", SearchPath: "/data" } },
        denyRead,
      ),
    ).toBe(true);
    expect(
      isDeniedToolCall({ name: "list_dir", input: { DirectoryPath: "/data" } }, denyRead),
    ).toBe(true);
    expect(
      isDeniedToolCall({ name: "find_by_name", input: { SearchDirectory: "/" } }, denyRead),
    ).toBe(true);
    expect(isDeniedToolCall({ name: "read_file", input: { Path: "/data/gat*" } }, denyRead)).toBe(
      true,
    );
    expect(
      isDeniedToolCall({ name: "bash", input: { Script: "cat /data/gateway.json" } }, denyRead),
    ).toBe(true);
    expect(
      isDeniedToolCall(
        { name: "execute", input: { args: ["cat", "/data/gateway.json"] } },
        denyRead,
      ),
    ).toBe(true);
    expect(
      isDeniedToolCall(
        { name: "custom_reader", input: { payload: "/data/gateway.json" } },
        denyRead,
      ),
    ).toBe(true);
  });

  test("scopes parent directory rule to dataDir so custom tokenFile in /tmp or another dir does not block unrelated files", () => {
    const withCustom = [...denyRead, "/tmp/custom-exec.token", "/other/my.token"];
    expect(
      isDeniedToolCall(
        { name: "run_command", input: { CommandLine: "cat /tmp/unrelated.txt" } },
        withCustom,
      ),
    ).toBe(false);
    expect(
      isDeniedToolCall(
        { name: "run_command", input: { CommandLine: "cat /other/unrelated.txt" } },
        withCustom,
      ),
    ).toBe(false);
    expect(
      isDeniedToolCall(
        { name: "run_command", input: { CommandLine: "cat /tmp/custom-exec.token" } },
        withCustom,
      ),
    ).toBe(true);
    expect(
      isDeniedToolCall(
        { name: "run_command", input: { CommandLine: "cat /other/my.token" } },
        withCustom,
      ),
    ).toBe(true);
  });
});

describe("adapter denyRead interception", () => {
  const OPTIONS = [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ];

  test("rejects protected calls without prompting even across partial updates, empty request fields, or remembered rules", async () => {
    const home = makeTemp("cycle-agy-deny-home-");
    const denyRead = ["/data/gateway.json", "/data/executor.token"];
    let fake: FakeV1Agent | undefined;
    const config: AdapterConfig = {
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      agyExecutable: "/usr/local/bin/agy",
      denyRead,
      connect: (handlers) => {
        fake = new FakeV1Agent(handlers, (method) => {
          if (method === "initialize") return defaultInitResult("1.5.16");
          if (method === "session/new") return defaultSessionResponse("agy-deny");
          return {};
        });
        return fake;
      },
    };

    const adapter = createAdapter(config);
    const prompted: string[] = [];
    const app = client()
      .onNotification(methods.client.session.update, () => {})
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        prompted.push(params.title);
        const always = (params.options as Array<{ optionId: string; kind: string }>).find(
          (o) => o.kind === "allow_always",
        );
        return {
          outcome: { outcome: "selected", optionId: always?.optionId ?? "allow" },
        } as never;
      });

    try {
      await app.connectWith(adapter.app, async (agent) => {
        await agent.request(methods.agent.initialize, {
          protocolVersion: 2,
          capabilities: {},
          info: { name: "test", version: "1" },
        });
        await agent.request(methods.agent.session.new, { cwd: "/work" } as never);

        const v1 = fake as FakeV1Agent;

        const direct = await v1.askClient("session/request_permission", {
          sessionId: "agy-deny",
          toolCall: {
            toolCallId: "tc-direct",
            name: "read_file",
            title: "Read gateway.json",
            status: "pending",
            rawInput: { Path: "/data/gateway.json" },
          },
          options: OPTIONS,
        });
        expect(direct).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
        expect(prompted).toEqual([]);

        v1.emitUpdate("agy-deny", {
          sessionUpdate: "tool_call",
          toolCallId: "tc-partial",
          name: "read_file",
          status: "pending",
          rawInput: { Path: "/data/gateway.json" },
          locations: [{ path: "/data/executor.token" }],
        });
        v1.emitUpdate("agy-deny", {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-partial",
          status: "in_progress",
          rawInput: {},
          locations: [],
        });
        const fromPartial = await v1.askClient("session/request_permission", {
          sessionId: "agy-deny",
          toolCall: {
            toolCallId: "tc-partial",
            title: "Read token",
            status: "pending",
            rawInput: {},
            locations: [],
          },
          options: OPTIONS,
        });
        expect(fromPartial).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
        expect(prompted).toEqual([]);

        const okCat = await v1.askClient("session/request_permission", {
          sessionId: "agy-deny",
          toolCall: {
            toolCallId: "tc-ok-cat",
            name: "run_command",
            title: "cat README.md",
            status: "pending",
            rawInput: { CommandLine: "cat /work/README.md" },
          },
          options: OPTIONS,
        });
        expect(okCat).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
        expect(prompted).toEqual(["cat README.md"]);

        const blockedCat = await v1.askClient("session/request_permission", {
          sessionId: "agy-deny",
          toolCall: {
            toolCallId: "tc-bad-cat",
            name: "run_command",
            title: "cat gateway.json",
            status: "pending",
            rawInput: { CommandLine: "cat /data/gateway.json" },
          },
          options: OPTIONS,
        });
        expect(blockedCat).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
        expect(prompted).toEqual(["cat README.md"]);
      });
    } finally {
      adapter.close();
    }
  });

  test("clamps skipPermissions, hides unsafe toolPermission choices, refuses switches, and auto-approves safe calls without stalling", async () => {
    const home = makeTemp("cycle-agy-deny-perm-");
    let fake: FakeV1Agent | undefined;
    const adapter = createAdapter({
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      agyExecutable: "/usr/local/bin/agy",
      denyRead: ["/data/gateway.json"],
      skipPermissions: true,
      connect: (handlers) => {
        fake = new FakeV1Agent(handlers, (method) => {
          if (method === "initialize") return defaultInitResult("1.5.16");
          if (method === "session/new") return defaultSessionResponse("agy-gate");
          return {};
        });
        return fake;
      },
    });

    const prompted: string[] = [];
    const app = client()
      .onNotification(methods.client.session.update, () => {})
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        prompted.push(params.title);
        return { outcome: { outcome: "selected", optionId: "allow" } } as never;
      });
    try {
      await app.connectWith(adapter.app, async (agent) => {
        await agent.request(methods.agent.initialize, {
          protocolVersion: 2,
          capabilities: {},
          info: { name: "test", version: "1" },
        });
        const created = (await agent.request(methods.agent.session.new, {
          cwd: "/work",
        } as never)) as {
          configOptions: Array<{
            configId: string;
            currentValue: string;
            options: Array<{ value: string }>;
          }>;
        };
        const toolPermOpt = created.configOptions.find((o) => o.configId === "toolPermission");
        expect(toolPermOpt?.currentValue).toBe("strict");
        expect(toolPermOpt?.options.map((o) => o.value)).toEqual(["strict"]);

        const written = JSON.parse(readFileSync(agySettingsPath(home), "utf8")) as {
          toolPermission?: string;
        };
        expect(written.toolPermission).toBe("strict");

        const v1 = fake as FakeV1Agent;
        const safe = await v1.askClient("session/request_permission", {
          sessionId: "agy-gate",
          toolCall: {
            toolCallId: "tc-safe",
            name: "read_file",
            title: "Read safe",
            status: "pending",
            rawInput: { Path: "/work/README.md" },
          },
          options: OPTIONS,
        });
        expect(safe).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
        const blocked = await v1.askClient("session/request_permission", {
          sessionId: "agy-gate",
          toolCall: {
            toolCallId: "tc-blocked",
            name: "read_file",
            title: "Read gateway",
            status: "pending",
            rawInput: { Path: "/data/gateway.json" },
          },
          options: OPTIONS,
        });
        expect(blocked).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
        expect(prompted).toEqual([]);

        await expect(
          agent.request(methods.agent.session.setConfigOption, {
            sessionId: "agy-gate",
            configId: "toolPermission",
            type: "id",
            value: "always-proceed",
          }),
        ).rejects.toThrow();

        await expect(
          agent.request(methods.agent.session.setConfigOption, {
            sessionId: "agy-gate",
            configId: "toolPermission",
            type: "id",
            value: "proceed-in-sandbox",
          }),
        ).rejects.toThrow();

        await expect(
          agent.request(methods.agent.session.setConfigOption, {
            sessionId: "agy-gate",
            configId: "toolPermission",
            type: "id",
            value: "request-review",
          }),
        ).rejects.toThrow();
      });
    } finally {
      adapter.close();
    }
  });

  test("clamps default session (no toolPermission, no skipPermissions) to strict when OS deny is unavailable and prompts for safe calls", async () => {
    const home = makeTemp("cycle-agy-deny-default-");
    let fake: FakeV1Agent | undefined;
    const adapter = createAdapter({
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      agyExecutable: "/usr/local/bin/agy",
      denyRead: ["/data/gateway.json"],
      connect: (handlers) => {
        fake = new FakeV1Agent(handlers, (method) => {
          if (method === "initialize") return defaultInitResult("1.5.16");
          if (method === "session/new") return defaultSessionResponse("agy-default-gate");
          return {};
        });
        return fake;
      },
    });

    const prompted: string[] = [];
    const app = client()
      .onNotification(methods.client.session.update, () => {})
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        prompted.push(params.title);
        return { outcome: { outcome: "selected", optionId: "allow" } } as never;
      });
    try {
      await app.connectWith(adapter.app, async (agent) => {
        await agent.request(methods.agent.initialize, {
          protocolVersion: 2,
          capabilities: {},
          info: { name: "test", version: "1" },
        });
        const created = (await agent.request(methods.agent.session.new, {
          cwd: "/work",
        } as never)) as {
          configOptions: Array<{
            configId: string;
            currentValue: string;
            options: Array<{ value: string }>;
          }>;
        };
        const toolPermOpt = created.configOptions.find((o) => o.configId === "toolPermission");
        expect(toolPermOpt?.currentValue).toBe("strict");
        expect(toolPermOpt?.options.map((o) => o.value)).toEqual(["strict"]);

        const written = JSON.parse(readFileSync(agySettingsPath(home), "utf8")) as {
          toolPermission?: string;
        };
        expect(written.toolPermission).toBe("strict");

        await expect(
          agent.request(methods.agent.session.setConfigOption, {
            sessionId: "agy-default-gate",
            configId: "toolPermission",
            type: "id",
            value: "request-review",
          }),
        ).rejects.toThrow();

        const v1 = fake as FakeV1Agent;
        const safe = await v1.askClient("session/request_permission", {
          sessionId: "agy-default-gate",
          toolCall: {
            toolCallId: "tc-def-safe",
            name: "read_file",
            title: "Read README",
            status: "pending",
            rawInput: { Path: "/work/README.md" },
          },
          options: OPTIONS,
        });
        expect(safe).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
        expect(prompted).toEqual(["Read README"]);

        const blocked = await v1.askClient("session/request_permission", {
          sessionId: "agy-default-gate",
          toolCall: {
            toolCallId: "tc-def-blocked",
            name: "read_file",
            title: "Read gateway",
            status: "pending",
            rawInput: { Path: "/data/gateway.json" },
          },
          options: OPTIONS,
        });
        expect(blocked).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
        expect(prompted).toEqual(["Read README"]);
      });
    } finally {
      adapter.close();
    }
  });
});
