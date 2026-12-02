import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, methods } from "@agentclientprotocol/sdk/experimental/v2";
import { createAdapter } from "../src/agent.ts";
import { isDeniedToolCall } from "../src/deny-read.ts";
import type { AdapterConfig } from "../src/server.ts";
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

  test("blocks shell commands reading protected files via direct path, cd, redirection, substitution, $HOME, or inline script", () => {
    const cases = [
      { CommandLine: "cat /data/gateway.json" },
      { CommandLine: 'head -n 1 "/data/executor.token"' },
      { CommandLine: "cd /data && cat gateway.json" },
      { CommandLine: "cat < /data/secrets.env" },
      { CommandLine: "echo $(cat /data/gateway.json)" },
      { CommandLine: 'cat "$HOME/../gateway.json"' },
      { CommandLine: "cat ~/../executor.token" },
      { CommandLine: `python3 -c "print(open('/data/gateway.json').read())"` },
      { CommandLine: "dd if=/data/executor.token" },
      { CommandLine: "cat gateway.json", Cwd: "/data" },
    ];
    for (const input of cases) {
      expect(
        isDeniedToolCall({ name: "run_command", input, cwd: "/work", home: "/data/agy" }, denyRead),
      ).toBe(true);
    }
  });

  test("allows ordinary file tools and commands not touching protected paths", () => {
    expect(
      isDeniedToolCall(
        { name: "read_file", input: { Path: "/work/gateway.json" }, cwd: "/work" },
        denyRead,
      ),
    ).toBe(false);
    expect(
      isDeniedToolCall(
        { name: "run_command", input: { CommandLine: "cat /work/README.md" }, cwd: "/work" },
        denyRead,
      ),
    ).toBe(false);
    expect(
      isDeniedToolCall(
        { name: "run_command", input: { CommandLine: "git status" }, cwd: "/work" },
        denyRead,
      ),
    ).toBe(false);
    expect(isDeniedToolCall({ name: "read_file", input: { Path: "/data/gateway.json" } }, [])).toBe(
      false,
    );
  });
});

describe("adapter denyRead interception", () => {
  const OPTIONS = [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ];

  test("rejects protected tool calls without prompting client, even when always-allow was remembered or path came only in tool_call", async () => {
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

        // 1. Direct read_file on protected file -> rejected immediately, client never asked.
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

        // 2. Path only in earlier tool_call notification (omitted from request_permission) -> still rejected.
        v1.emitUpdate("agy-deny", {
          sessionUpdate: "tool_call",
          toolCallId: "tc-earlier",
          name: "read_file",
          status: "pending",
          locations: [{ path: "/data/executor.token" }],
        });
        const fromEarlier = await v1.askClient("session/request_permission", {
          sessionId: "agy-deny",
          toolCall: {
            toolCallId: "tc-earlier",
            title: "Read token",
            status: "pending",
          },
          options: OPTIONS,
        });
        expect(fromEarlier).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
        expect(prompted).toEqual([]);

        // 3. Remember "always allow" for `cat` on an ordinary file -> allowed and prompted once.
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

        // 4. Subsequent `cat` on a protected file MUST still be rejected despite `cat` being remembered!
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
});
