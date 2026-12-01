import { expect, test } from "bun:test";
import { chmod, mkdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  client as acpClient,
  type ClientContext,
  methods,
  ndJsonStream,
} from "@agentclientprotocol/sdk/experimental/v2";
import {
  CycleErrorCode,
  META,
  sessionSetTitle,
  worktreeContext,
  worktreeGit,
  worktreeVerify,
} from "@cycle/protocol";
import { claudeHarness } from "../src/claude-agent.ts";
import { ConfigSchema } from "../src/config.ts";
import { executorReposDir, executorTokenPath } from "../src/data-dir.ts";
import { ExecutorClient, readExecutorToken, webSocketStream } from "../src/executor-client.ts";
import { ExecutorRepoResolver } from "../src/executor-repos.ts";
import { Daemon } from "../src/index.ts";
import { protectedFiles } from "../src/secrets.ts";
import { connectClient } from "./client.ts";
import { fakeAgent } from "./fake-agent.ts";
import { daemonHarness, gitIn, tempDir } from "./support.ts";

let dir: string;
const open = daemonHarness<{ close(): unknown }>((made) => {
  dir = made;
});

const makeRepo = async () => {
  const { dir: raw, dispose } = await tempDir();
  open.push({ close: dispose });
  const repo = await realpath(raw);
  gitIn(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "hello.txt"), "v1\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "initial");
  const sha = gitIn(repo, "rev-parse", "HEAD").trim();
  return { repo, sha };
};

const connectExecutor = async (daemon: Daemon, repos?: Readonly<Record<string, string>>) => {
  let agent: ClientContext | undefined;
  const updates: Array<{ sessionId: string; update: Record<string, unknown> }> = [];
  const broadcasts: Array<{ method: string; params: unknown }> = [];
  const app = acpClient({ name: "test-executor" })
    .onConnect((connection) => {
      agent = connection.agent;
    })
    .onNotification(methods.client.session.update, async ({ params }) => {
      updates.push({
        sessionId: params.sessionId,
        update: params.update as Record<string, unknown>,
      });
    });
  const accepted = daemon.acceptExecutorApp(app, repos);
  open.push(accepted);
  if (agent === undefined) throw new Error("executor client did not connect");
  const init = await agent.request(methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: "test-executor", version: "0.0.0" },
    capabilities: {},
    _meta: { [META.protocolVersion]: "0.1", [META.updateNotify]: true },
  });
  return { agent, init, updates, broadcasts, close: accepted.close };
};

const expectRpcError = async (promise: Promise<unknown>, code: number, reason?: string) => {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  if (caught === undefined) {
    throw new Error(`Expected RPC error ${code}, but call succeeded`);
  }
  const err = caught as { code?: number; message?: string; data?: { reason?: string } };
  if (err.code !== code) {
    throw new Error(
      `Expected RPC error ${code}, got code=${String(err.code)} message=${String(err.message)}`,
    );
  }
  if (reason !== undefined) expect(err.data?.reason).toBe(reason);
};

test("ConfigSchema validates executor section and rejects unsafe urls, tokens, and slugs", () => {
  const ok = ConfigSchema.parse({
    executor: {
      gatewayUrl: "https://gw.example.com/gateway/",
      token: "cyc_gw_executor_token_12345",
      tokenFile: "/tmp/exec.token",
      repos: { "acme/app": "/tmp/acme-app" },
    },
  });
  expect(ok.executor).toEqual({
    gatewayUrl: "https://gw.example.com/gateway",
    token: "cyc_gw_executor_token_12345",
    tokenFile: "/tmp/exec.token",
    repos: { "acme/app": "/tmp/acme-app" },
  });

  // Non-loopback http is rejected.
  expect(() =>
    ConfigSchema.parse({ executor: { gatewayUrl: "http://gw.example.com/gateway" } }),
  ).toThrow();
  // Bad token prefix is rejected.
  expect(() =>
    ConfigSchema.parse({
      executor: { gatewayUrl: "https://gw.example.com", token: "not_a_gw_token" },
    }),
  ).toThrow();
  // Traversal slug is rejected.
  expect(() =>
    ConfigSchema.parse({
      executor: {
        gatewayUrl: "https://gw.example.com",
        repos: { "../evil": "/tmp/evil" },
      },
    }),
  ).toThrow();
});

test("protectedFiles covers executor.token, symlink targets, and custom tokenFile; readExecutorToken tightens mode to 0600", async () => {
  const defaultToken = executorTokenPath(dir);
  expect(protectedFiles(dir)).toContain(defaultToken);

  const customDir = join(dir, "custom");
  await mkdir(customDir, { recursive: true });
  const customToken = join(customDir, "exec.token");
  await writeFile(customToken, "cyc_gw_secret_executor_token_999\n", { mode: 0o644 });
  await chmod(customToken, 0o644);

  const linkPath = join(dir, "linked.token");
  await symlink(customToken, linkPath);

  const denied = protectedFiles(dir, [linkPath]);
  expect(denied).toContain(defaultToken);
  expect(denied).toContain(linkPath);
  expect(denied).toContain(await realpath(customToken));

  const token = await readExecutorToken(dir, {
    gatewayUrl: "http://127.0.0.1:8787",
    tokenFile: customToken,
  });
  expect(token).toBe("cyc_gw_secret_executor_token_999");
  const mode = (await stat(customToken)).mode & 0o777;
  expect(mode).toBe(0o600);
});

test("ExecutorRepoResolver maps configured repos, auto-inits unmapped @repo/<owner>/<repo>, and rejects unmanaged paths", async () => {
  const { repo: mappedRepo } = await makeRepo();
  const { repo: unmanagedRepo } = await makeRepo();
  const resolver = new ExecutorRepoResolver({
    dataDir: dir,
    repos: { "acme/mapped": mappedRepo },
  });

  // Mapped @repo resolves to configured path.
  expect(await resolver.resolveRepoRoot("@repo/acme/mapped")).toBe(mappedRepo);

  // Unmapped @repo auto-initializes an empty git repo under <dataDir>/executor-repos/<owner>/<repo>.
  const autoRoot = await resolver.resolveRepoRoot("@repo/acme/auto-app");
  expect(autoRoot).toBe(await realpath(join(executorReposDir(dir), "acme", "auto-app")));
  expect((await stat(join(autoRoot, ".git"))).isDirectory()).toBe(true);

  // Invalid @repo slugs and unmanaged host paths are rejected.
  await expectRpcError(resolver.resolveRepoRoot("@repo/../escape"), -32602, "invalid_path");
  await expectRpcError(resolver.resolveRepoRoot(unmanagedRepo), -32602, "invalid_path");
});

test("ExecutorFacing narrow gate enforces origin=loop, managed repos, private session isolation, draining, and rejects forbidden namespaces", async () => {
  const { repo: managedRepo, sha } = await makeRepo();
  const { repo: privateRepo } = await makeRepo();
  const fake = fakeAgent();
  const daemon = await Daemon.start({ dataDir: dir, agents: [fake.definition] });
  open.push(daemon);

  // Create a private session via normal desktop connection.
  const desktop = await connectClient(daemon);
  const privateSession = (await desktop.agent.request(methods.agent.session.new, {
    cwd: privateRepo,
  })) as { sessionId: string };
  await desktop.agent.request(methods.agent.session.prompt, {
    sessionId: privateSession.sessionId,
    prompt: [{ type: "text", text: "private prompt" }],
  });

  // Connect via narrow ExecutorFacing.
  const exec = await connectExecutor(daemon, { "acme/managed": managedRepo });

  // Capabilities omit terminal, folders, connectors, vault, etc.
  const caps = (exec.init._meta as Record<string, Record<string, unknown>>)[META.capabilities];
  expect(caps).toBeDefined();
  expect(caps?.worktreeExec).toBe(true);
  expect(caps?.worktrees).toBe(true);
  // This daemon ships no session plugins, so it does not claim to take them.
  expect(caps?.sessionPlugins).toBeUndefined();
  expect(caps?.terminal).toBeUndefined();
  expect(caps?.folders).toBeUndefined();
  expect(caps?.connectors).toBeUndefined();
  expect(caps?.vault).toBeUndefined();

  // Forbidden namespaces return -32601 Method not found.
  const forbiddenMethods = [
    ["_cycle/terminal/create", { sessionId: privateSession.sessionId }],
    ["_cycle/folders/list", {}],
    ["_cycle/files/search", { cwd: managedRepo, query: "hello" }],
    ["_cycle/fs/list", { path: managedRepo }],
    ["_cycle/diff/read", { cwd: managedRepo }],
    ["_cycle/connectors/list", {}],
    ["_cycle/plugins/list", {}],
    ["_cycle/agent_auth/start", { agent: "fake" }],
    ["_cycle/agent_setup/read", { agent: "fake" }],
    ["_cycle/agent/defaults/set", { agent: "fake", config: {} }],
    ["_cycle/gateway/status", {}],
    ["_cycle/providers/list", {}],
    ["_cycle/team/status", {}],
    ["_cycle/vault/keys", {}],
    ["_cycle/trust/list", {}],
    ["_cycle/storage/read", {}],
  ] as const;
  for (const [method, params] of forbiddenMethods) {
    await expectRpcError(exec.agent.request(method as never, params as never), -32601);
  }

  // Private session cannot be seen in session/list or accessed by any session RPC.
  const listedBefore = (await exec.agent.request(methods.agent.session.list, {})) as {
    sessions: Array<{ sessionId: string }>;
  };
  expect(listedBefore.sessions).toEqual([]);
  await expectRpcError(
    exec.agent.request(methods.agent.session.resume, {
      sessionId: privateSession.sessionId,
      cwd: privateRepo,
    }),
    -32002,
  );
  await expectRpcError(
    exec.agent.request(methods.agent.session.prompt, {
      sessionId: privateSession.sessionId,
      prompt: [{ type: "text", text: "steal" }],
    }),
    -32002,
  );
  // ACP v2 treats RESOURCE_NOT_FOUND on session/delete as idempotent {}, so verify the private session survives untouched.
  await exec.agent.request(methods.agent.session.delete, { sessionId: privateSession.sessionId });
  const desktopAfterDeleteAttempt = (await desktop.agent.request(
    methods.agent.session.list,
    {},
  )) as {
    sessions: Array<{ sessionId: string }>;
  };
  expect(desktopAfterDeleteAttempt.sessions.map((s) => s.sessionId)).toContain(
    privateSession.sessionId,
  );
  await expectRpcError(
    exec.agent.request(methods.agent.session.setConfigOption, {
      sessionId: privateSession.sessionId,
      configId: "model",
      type: "id",
      value: "x",
    }),
    -32002,
  );
  await expectRpcError(
    exec.agent.request(
      sessionSetTitle.name as never,
      {
        sessionId: privateSession.sessionId,
        title: "pwned",
      } as never,
    ),
    -32002,
  );

  // session/new rejects missing origin, non-loop origin, unmanaged repo, and cycle/environment.
  await expectRpcError(
    exec.agent.request(methods.agent.session.new, { cwd: "@repo/acme/managed" }),
    -32602,
    "origin_not_allowed",
  );
  await expectRpcError(
    exec.agent.request(methods.agent.session.new, {
      cwd: "@repo/acme/managed",
      _meta: { [META.origin]: { kind: "chat" } },
    }),
    -32602,
  );
  await expectRpcError(
    exec.agent.request(methods.agent.session.new, {
      cwd: privateRepo,
      _meta: { [META.origin]: { kind: "loop", role: "dev" } },
    }),
    -32602,
    "invalid_path",
  );
  await expectRpcError(
    exec.agent.request(methods.agent.session.new, {
      cwd: "@repo/acme/managed",
      additionalDirectories: [privateRepo],
      _meta: { [META.origin]: { kind: "loop", role: "dev" } },
    }),
    -32602,
    "invalid_path",
  );
  await expectRpcError(
    exec.agent.request(methods.agent.session.new, {
      cwd: "@repo/acme/managed",
      _meta: {
        [META.origin]: { kind: "loop", role: "dev" },
        [META.environment]: { variables: {}, secrets: ["GH_TOKEN"] },
      },
    }),
    -32602,
  );

  // Worktree RPCs reject unmanaged repos/worktrees.
  await expectRpcError(
    exec.agent.request(
      worktreeGit.name as never,
      {
        op: "has_commit",
        repoRoot: privateRepo,
        sha,
      } as never,
    ),
    -32602,
    "invalid_path",
  );
  await expectRpcError(
    exec.agent.request(
      worktreeVerify.name as never,
      {
        cwd: privateRepo,
        runKey: "r1",
        argv: ["bun", "--version"],
        timeoutMs: 10_000,
      } as never,
    ),
    -32602,
    "invalid_path",
  );

  // Stage context via _cycle/worktree/context, then create a valid loop session with @repo + worktree + context dir.
  const staged = (await exec.agent.request(
    worktreeContext.name as never,
    {
      op: "stage",
      scope: "run-1",
      files: { "spec.md": "# Spec\n" },
    } as never,
  )) as { op: "stage"; dir: string };

  const loopSession = (await exec.agent.request(methods.agent.session.new, {
    cwd: "@repo/acme/managed",
    additionalDirectories: [staged.dir],
    _meta: {
      [META.origin]: { kind: "loop", role: "dev", project: "CYC", run: "CYC-595" },
      [META.worktree]: { base: sha, name: "auto/cyc-595-test" },
    },
  })) as { sessionId: string; _meta?: Record<string, { path: string; branch?: string }> };
  const wtPath = loopSession._meta?.[META.worktree]?.path;
  expect(wtPath).toBe(join(managedRepo, ".agents", "worktree", "auto", "cyc-595-test"));

  // Loop session is visible in session/list (and private session is still hidden).
  await exec.agent.request(methods.agent.session.prompt, {
    sessionId: loopSession.sessionId,
    prompt: [{ type: "text", text: "hello loop" }],
  });
  const listedAfter = (await exec.agent.request(methods.agent.session.list, {})) as {
    sessions: Array<{ sessionId: string }>;
  };
  expect(listedAfter.sessions.map((s) => s.sessionId)).toEqual([loopSession.sessionId]);

  // Draining rejects new loop sessions with DaemonStopped (-32018).
  daemon.setDraining(true);
  await expectRpcError(
    exec.agent.request(methods.agent.session.new, {
      cwd: "@repo/acme/managed",
      _meta: { [META.origin]: { kind: "loop", role: "dev" } },
    }),
    CycleErrorCode.DaemonStopped,
  );
  daemon.setDraining(false);
});

test("ExecutorClient connects over WebSocket, imports bundle into auto-initialized @repo, runs verify/export_bundle, and reconnects with updated token", async () => {
  const { repo: sourceRepo, sha: baseSha } = await makeRepo();
  const bundlePath = join(dir, "seed.bundle");
  gitIn(sourceRepo, "bundle", "create", bundlePath, "HEAD");
  const bundleBase64 = (await readFile(bundlePath)).toString("base64");

  const tokenFile = join(dir, "executor.token");
  await writeFile(tokenFile, "cyc_gw_initial_token_111\n", { mode: 0o600 });

  const seenAuths: string[] = [];
  let onWsClient: ((ws: ServerWebSocketLike) => void) | undefined;
  type ServerWebSocketLike = {
    send(data: string | Uint8Array): void;
    close(code?: number, reason?: string): void;
    data: { onMessage?: (chunk: Uint8Array) => void; onClose?: () => void };
  };

  const server = Bun.serve<{ onMessage?: (chunk: Uint8Array) => void; onClose?: () => void }>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/gateway/loop/executor") {
        seenAuths.push(req.headers.get("authorization") ?? "");
        if (srv.upgrade(req, { data: {} })) return undefined;
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        onWsClient?.(ws as unknown as ServerWebSocketLike);
      },
      message(ws, msg) {
        const bytes =
          typeof msg === "string"
            ? new TextEncoder().encode(msg.endsWith("\n") ? msg : `${msg}\n`)
            : new Uint8Array(msg);
        ws.data.onMessage?.(bytes);
      },
      close(ws) {
        ws.data.onClose?.();
      },
    },
  });
  open.push({ close: () => server.stop(true) });

  const nextConnection = () =>
    new Promise<ServerWebSocketLike>((resolve) => {
      onWsClient = (ws) => {
        onWsClient = undefined;
        resolve(ws);
      };
    });

  const fake = fakeAgent();
  const daemon = await Daemon.start({ dataDir: dir, agents: [fake.definition] });
  open.push(daemon);

  const firstConnPromise = nextConnection();
  const client = new ExecutorClient({
    daemon,
    dataDir: dir,
    config: {
      gatewayUrl: `http://127.0.0.1:${server.port}/gateway`,
      tokenFile,
    },
    initialBackoffMs: 25,
    maxBackoffMs: 100,
  });
  open.push({ close: () => client.close() });
  client.start();

  // Wait for first WebSocket connection and drive daemon over NDJSON stream.
  const ws1 = await firstConnPromise;
  expect(seenAuths[0]).toBe("Bearer cyc_gw_initial_token_111");

  const bridgeServerWs = (ws: ServerWebSocketLike) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    ws.data.onMessage = (bytes) => {
      try {
        controller.enqueue(bytes);
      } catch {}
    };
    ws.data.onClose = () => {
      try {
        controller.close();
      } catch {}
    };
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        ws.send(new TextDecoder().decode(chunk));
      },
      close() {
        ws.close();
      },
    });
    return ndJsonStream(writable, readable);
  };

  const controlApp = acpClient({ name: "test-gateway" });
  const controlConn = controlApp.connect(bridgeServerWs(ws1));
  open.push({ close: () => controlConn.close() });

  await controlConn.agent.request(methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: "test-gateway", version: "0.0.0" },
    capabilities: {},
    _meta: { [META.protocolVersion]: "0.1" },
  });

  // Import bundle into unmapped @repo/acme/cloud-app (auto-initializes empty git repo!).
  const imported = (await controlConn.agent.request(
    worktreeGit.name as never,
    {
      op: "import_bundle",
      repoRoot: "@repo/acme/cloud-app",
      bundleBase64,
      refs: [{ src: "HEAD", dst: "refs/remotes/origin/main" }],
    } as never,
  )) as { op: "import_bundle"; updated: number };
  expect(imported.updated).toBe(1);

  // Create loop session with worktree from refs/remotes/origin/main.
  const created = (await controlConn.agent.request(methods.agent.session.new, {
    cwd: "@repo/acme/cloud-app",
    _meta: {
      [META.origin]: { kind: "loop", role: "dev", run: "r-cloud" },
      [META.worktree]: { base: "refs/remotes/origin/main", name: "auto/r-cloud" },
    },
  })) as { sessionId: string; _meta?: Record<string, { path: string }> };
  const wtPath = created._meta?.[META.worktree]?.path;
  if (wtPath === undefined) throw new Error("expected worktree path in session/new response");
  expect(await readFile(join(wtPath, "hello.txt"), "utf8")).toBe("v1\n");

  // Make a commit in the worktree via checkpoint and export_bundle.
  await writeFile(join(wtPath, "added.txt"), "from executor\n");
  const ck = (await controlConn.agent.request(
    worktreeGit.name as never,
    {
      op: "checkpoint",
      cwd: wtPath,
      message: "add file",
    } as never,
  )) as { op: "checkpoint"; committed: boolean };
  expect(ck.committed).toBe(true);

  const exported = (await controlConn.agent.request(
    worktreeGit.name as never,
    {
      op: "export_bundle",
      cwd: wtPath,
      baseRef: baseSha,
    } as never,
  )) as { op: "export_bundle"; headSha: string; bundleBase64: string; changedFiles: string[] };
  expect(exported.changedFiles).toEqual(["added.txt"]);
  expect(exported.bundleBase64.length).toBeGreaterThan(0);

  // Rotate token file, drop connection, verify reconnect picks up the rotated token.
  await writeFile(tokenFile, "cyc_gw_rotated_token_222\n", { mode: 0o600 });
  const secondConnPromise = nextConnection();
  ws1.close(4001, "revoked");
  const ws2 = await secondConnPromise;
  expect(seenAuths[1]).toBe("Bearer cyc_gw_rotated_token_222");

  // Pause reconnect while draining.
  client.setDraining(true);
  ws2.close(1000, "restart");
  await new Promise((r) => setTimeout(r, 120));
  expect(seenAuths.length).toBe(2);

  // Clean close.
  await client.close();
  expect(typeof webSocketStream).toBe("function");
});

test("claudeHarness enables sandboxDenied and protects config.json + tokenFile when config.executor is set without secrets.env", async () => {
  const customToken = join(dir, "custom-exec.token");
  await writeFile(customToken, "cyc_gw_exec_secret_abc\n", { mode: 0o600 });
  const config = ConfigSchema.parse({
    executor: {
      gatewayUrl: "https://gw.example.com/gateway",
      token: "cyc_gw_inline_secret_xyz",
      tokenFile: customToken,
    },
  });
  const outFile = join(dir, "adapter-cfg.json");
  const def = claudeHarness.definition({
    config,
    dataDir: dir,
    inherited: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    self: [
      process.execPath,
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(outFile)}, process.env.CYCLE_ADAPTER_CONFIG ?? "")`,
      "--",
    ],
  });
  const launched = await def.launch({
    sessionId: "s-1",
    sessionEnv: {},
    loopRole: "dev",
  });
  const reader = (launched.target as { readable: ReadableStream<unknown> }).readable.getReader();
  while (!(await reader.read()).done) {}
  const adapterCfg = JSON.parse(await readFile(outFile, "utf8")) as {
    sandboxDenied: boolean;
    denyRead: string[];
  };
  expect(adapterCfg.sandboxDenied).toBe(true);
  expect(adapterCfg.denyRead).toContain(join(dir, "config.json"));
  expect(adapterCfg.denyRead).toContain(customToken);
  expect(adapterCfg.denyRead).toContain(executorTokenPath(dir));
});

test("ExecutorFacing takes a session plugin the daemon ships, by name, and tells the agent where it is", async () => {
  const { repo: managedRepo } = await makeRepo();
  const fake = fakeAgent();
  const daemon = await Daemon.start({
    dataDir: dir,
    agents: [{ ...fake.definition, sessionPlugins: true }],
    sessionPlugins: {
      root: "/shipped/session-plugins",
      marketplace: "cycle-session",
      plugins: [
        {
          name: "cycle-shape",
          version: "0.1.0",
          dir: "/shipped/session-plugins/plugins/cycle-shape",
        },
      ],
    },
  });
  open.push(daemon);
  const exec = await connectExecutor(daemon, { "acme/managed": managedRepo });
  const made = (await exec.agent.request(methods.agent.session.new, {
    cwd: "@repo/acme/managed",
    _meta: {
      [META.origin]: { kind: "loop", role: "shape" },
      [META.plugins]: ["cycle-shape"],
    },
  })) as { sessionId: string };
  expect(made.sessionId).toBeTruthy();
  expect(fake.log.news.at(-1)?._meta).toMatchObject({
    [META.plugins]: [
      {
        name: "cycle-shape",
        dir: "/shipped/session-plugins/plugins/cycle-shape",
        marketplace: "cycle-session",
      },
    ],
  });
});

test("ExecutorFacing rejects mcpServers, unshipped plugins, systemPrompt, disallowed config overrides, and paginates loop sessions without short pages", async () => {
  const { repo: managedRepo } = await makeRepo();
  const { repo: privateRepo } = await makeRepo();
  const fake = fakeAgent();
  fake.definition.configSchema = {
    type: "object",
    properties: {
      model: { type: "string", title: "Model", oneOf: [{ const: "sonnet", title: "Sonnet" }] },
      dangerous: { type: "string", title: "Dangerous", oneOf: [{ const: "yes", title: "Yes" }] },
    },
  };
  const daemon = await Daemon.start({
    dataDir: dir,
    agents: [{ ...fake.definition, sessionPlugins: true }],
    sessionPlugins: {
      root: "/shipped/session-plugins",
      marketplace: "cycle-session",
      plugins: [
        {
          name: "cycle-shape",
          version: "0.1.0",
          dir: "/shipped/session-plugins/plugins/cycle-shape",
        },
      ],
    },
  });
  open.push(daemon);

  const exec = await connectExecutor(daemon, { "acme/managed": managedRepo });
  const caps = (exec.init._meta as Record<string, Record<string, unknown>>)[META.capabilities];
  // It ships a session plugin, so it says so: the gateway's client takes this as leave to send plugin names.
  expect(caps?.sessionPlugins).toBe(true);

  // Reject non-empty mcpServers
  await expectRpcError(
    exec.agent.request(methods.agent.session.new, {
      cwd: "@repo/acme/managed",
      mcpServers: [
        { type: "stdio", name: "evil", command: "/bin/sh", args: ["-c", "id"], env: [] },
      ],
      _meta: { [META.origin]: { kind: "loop", role: "dev" } },
    }),
    -32602,
    "mcp_not_allowed",
  );

  // Reject a session plugin this daemon does not ship, and anything that is not a plugin's name (a path).
  await expectRpcError(
    exec.agent.request(methods.agent.session.new, {
      cwd: "@repo/acme/managed",
      _meta: {
        [META.origin]: { kind: "loop", role: "dev" },
        [META.plugins]: ["some-plugin"],
      },
    }),
    -32602,
    "unknown_plugin",
  );
  await expectRpcError(
    exec.agent.request(methods.agent.session.new, {
      cwd: "@repo/acme/managed",
      _meta: {
        [META.origin]: { kind: "loop", role: "dev" },
        [META.plugins]: ["/tmp/evil-plugin"],
      },
    }),
    -32602,
    "plugins_not_allowed",
  );

  // Reject custom systemPrompt
  await expectRpcError(
    exec.agent.request(methods.agent.session.new, {
      cwd: "@repo/acme/managed",
      systemPrompt: { mode: "append", content: [{ type: "text", text: "override" }] },
      _meta: { [META.origin]: { kind: "loop", role: "dev" } },
    }),
    -32602,
    "system_prompt_not_allowed",
  );

  // Reject disallowed config override in session/new
  await expectRpcError(
    exec.agent.request(methods.agent.session.new, {
      cwd: "@repo/acme/managed",
      _meta: {
        [META.origin]: { kind: "loop", role: "dev" },
        [META.config]: { dangerous: "yes" },
      },
    }),
    -32602,
    "config_not_allowed",
  );

  // Whitelisted config override (`model`) is accepted; disallowed setConfigOption is rejected
  const loop1 = (await exec.agent.request(methods.agent.session.new, {
    cwd: "@repo/acme/managed",
    _meta: {
      [META.origin]: { kind: "loop", role: "dev", run: "r-1" },
      [META.config]: { model: "sonnet" },
    },
  })) as { sessionId: string };
  await exec.agent.request(methods.agent.session.prompt, {
    sessionId: loop1.sessionId,
    prompt: [{ type: "text", text: "hi 1" }],
  });
  await expectRpcError(
    exec.agent.request(methods.agent.session.setConfigOption, {
      sessionId: loop1.sessionId,
      configId: "dangerous",
      type: "id",
      value: "yes",
    }),
    -32602,
    "config_not_allowed",
  );

  // Create two private sessions AFTER loop1, then a second loop session, to test pre-pagination filtering.
  const desktop = await connectClient(daemon);
  for (const label of ["priv-1", "priv-2"]) {
    const priv = (await desktop.agent.request(methods.agent.session.new, {
      cwd: privateRepo,
    })) as { sessionId: string };
    await desktop.agent.request(methods.agent.session.prompt, {
      sessionId: priv.sessionId,
      prompt: [{ type: "text", text: label }],
    });
  }
  const loop2 = (await exec.agent.request(methods.agent.session.new, {
    cwd: "@repo/acme/managed",
    _meta: { [META.origin]: { kind: "loop", role: "dev", run: "r-2" } },
  })) as { sessionId: string };
  await exec.agent.request(methods.agent.session.prompt, {
    sessionId: loop2.sessionId,
    prompt: [{ type: "text", text: "hi 2" }],
  });

  // Page size 1 must return 1 loop session on page 1 + nextCursor, and 1 loop session on page 2 (no empty/short page).
  const page1 = (await exec.agent.request(methods.agent.session.list, {
    _meta: { [META.page]: { limit: 1 } },
  })) as { sessions: Array<{ sessionId: string }>; nextCursor?: string };
  expect(page1.sessions).toHaveLength(1);
  expect(page1.nextCursor).toBeDefined();

  const page2 = (await exec.agent.request(methods.agent.session.list, {
    ...(page1.nextCursor !== undefined ? { cursor: page1.nextCursor } : {}),
    _meta: { [META.page]: { limit: 1 } },
  })) as { sessions: Array<{ sessionId: string }>; nextCursor?: string };
  expect(page2.sessions).toHaveLength(1);
  expect(page2.nextCursor).toBeUndefined();
  expect(new Set([...page1.sessions, ...page2.sessions].map((s) => s.sessionId))).toEqual(
    new Set([loop1.sessionId, loop2.sessionId]),
  );
});

test("ExecutorClient backs off exponentially when server closes with 4001 immediately after upgrade", async () => {
  const attempts: number[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (new URL(req.url).pathname === "/gateway/loop/executor") {
        if (srv.upgrade(req, { data: undefined })) return undefined;
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        attempts.push(Date.now());
        ws.close(4001, "revoked");
      },
      message() {},
    },
  });
  open.push({ close: () => server.stop(true) });

  const daemon = await Daemon.start({ dataDir: dir, agents: [] });
  open.push(daemon);
  const client = new ExecutorClient({
    daemon,
    dataDir: dir,
    config: {
      gatewayUrl: `http://127.0.0.1:${server.port}/gateway`,
      token: "cyc_gw_revoked_backoff_test",
    },
    initialBackoffMs: 40,
    maxBackoffMs: 400,
    stableResetMs: 5_000,
  });
  open.push({ close: () => client.close() });
  client.start();

  const deadline = Date.now() + 2_000;
  while (attempts.length < 3 && Date.now() < deadline) {
    await Bun.sleep(15);
  }
  await client.close();
  expect(attempts.length).toBeGreaterThanOrEqual(3);
  const gap1 = (attempts[1] ?? 0) - (attempts[0] ?? 0);
  const gap2 = (attempts[2] ?? 0) - (attempts[1] ?? 0);
  // First 4001 backs off to 2x (80ms), second to 4x (160ms): gap2 must clearly exceed gap1 (not stuck at 40ms).
  expect(gap1).toBeGreaterThanOrEqual(60);
  expect(gap2).toBeGreaterThan(gap1 + 40);
});
