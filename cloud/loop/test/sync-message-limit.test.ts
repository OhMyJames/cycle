import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutorRepoResolver } from "@cycle/daemon";
import type * as Proto from "@cycle/protocol";
import { worktreeGit } from "@cycle/protocol";
import type { ServerWebSocket } from "bun";
import { webSocketStream } from "../../../apps/daemon/src/executor-client.ts";
import { runWorktreeGit } from "../../../apps/daemon/src/worktree-exec.ts";
import { daemonWorkspace } from "../src/ports/daemon-workspace.ts";
import { initDeliveryRepo } from "../src/ports/git.ts";
import { DaemonUnavailableError, type WorktreeClient } from "../src/ports/sessions.ts";
import { runCommand } from "../src/runner.ts";

const EXECUTOR_MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const WS_MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
const MIB = 1024 * 1024;

let baseDir: string;
const cleanups: (() => Promise<void> | void)[] = [];

const gitEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
});

const runGit = async (cwd: string, args: string[]) => {
  const res = await runCommand(["git", ...args], {
    cwd,
    env: gitEnv(),
    timeoutMs: 30_000,
  });
  expect(res.code).toBe(0);
  return res.output.trim();
};

const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "loop-sync-msg-limit-"));
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch {}
  }
  await rm(baseDir, { recursive: true, force: true });
});

type ImportCall = {
  rawBundleBytes: number;
  wireBytes: number;
};

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params: Proto.WorktreeGitParams;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

const setupRealWsSyncEnv = async () => {
  const upstream = join(baseDir, "upstream.git");
  const seed = join(baseDir, "seed");
  const stateDir = join(baseDir, "loop-state");
  const daemonData = join(baseDir, "daemon-data");
  await Promise.all([
    mkdir(seed, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
    mkdir(daemonData, { recursive: true }),
  ]);

  await runGit(baseDir, ["init", "--bare", "-b", "main", upstream]);
  await runGit(seed, ["init", "-b", "main"]);
  await runGit(seed, ["config", "user.name", "Seed"]);
  await runGit(seed, ["config", "user.email", "seed@example.com"]);
  await runGit(seed, ["remote", "add", "origin", upstream]);

  const deliveryRepo = await initDeliveryRepo(stateDir, upstream, runCommand, process.env);
  const resolver = new ExecutorRepoResolver({ dataDir: daemonData });
  const repoRoot = "@repo/acme/msg-limit-repo";
  const daemonRepoPath = join(daemonData, "executor-repos", "acme", "msg-limit-repo");

  const importCalls: ImportCall[] = [];
  let disconnects = 0;
  let streamError: unknown;
  let serverWs: ServerWebSocket<undefined> | undefined;
  let resolveServerWs!: (ws: ServerWebSocket<undefined>) => void;
  const serverWsReady = new Promise<ServerWebSocket<undefined>>((resolve) => {
    resolveServerWs = resolve;
  });

  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: unknown) => void }
  >();
  let nextId = 1;

  const rejectPending = (err: Error) => {
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  };

  const server = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) return;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      maxPayloadLength: WS_MAX_PAYLOAD_BYTES,
      backpressureLimit: WS_MAX_PAYLOAD_BYTES,
      open(ws) {
        serverWs = ws;
        resolveServerWs(ws);
      },
      message(_ws, raw) {
        const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
        for (const line of text.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const msg = JSON.parse(trimmed) as JsonRpcResponse;
          const entry = pending.get(msg.id);
          if (!entry) continue;
          pending.delete(msg.id);
          if (msg.error) {
            const err = Object.assign(new Error(msg.error.message), {
              code: msg.error.code,
              data: msg.error.data,
            });
            entry.reject(err);
          } else {
            entry.resolve(msg.result);
          }
        }
      },
      close() {
        disconnects += 1;
        serverWs = undefined;
        rejectPending(new DaemonUnavailableError("executor WebSocket closed"));
      },
    },
  });

  const clientWs = new WebSocket(`ws://127.0.0.1:${server.port}/`);
  const clientOpen = new Promise<void>((resolve, reject) => {
    clientWs.addEventListener("open", () => resolve(), { once: true });
    clientWs.addEventListener("error", () => reject(new Error("client WebSocket error")), {
      once: true,
    });
  });
  await withTimeout(Promise.all([clientOpen, serverWsReady]), 5_000, "WebSocket handshake");

  const stream = webSocketStream(clientWs);
  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const req = value as unknown as JsonRpcRequest;
        if (req.method !== worktreeGit.name) continue;
        try {
          const resolved =
            "repoRoot" in req.params
              ? { ...req.params, repoRoot: await resolver.resolveRepoRoot(req.params.repoRoot) }
              : req.params;
          const result = await runWorktreeGit(daemonData, resolved);
          await writer.write({ jsonrpc: "2.0", id: req.id, result });
        } catch (err) {
          const rpcErr = err as { code?: number; message?: string; data?: unknown };
          await writer.write({
            jsonrpc: "2.0",
            id: req.id,
            error: {
              code: typeof rpcErr.code === "number" ? rpcErr.code : -32603,
              message: rpcErr.message ?? String(err),
              ...(rpcErr.data !== undefined ? { data: rpcErr.data } : {}),
            },
          });
        }
      }
    } catch (err) {
      streamError = err;
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close(1009, "message too large");
      }
    }
  })();

  cleanups.push(async () => {
    if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
      clientWs.close(1000, "test cleanup");
    }
    await reader.cancel().catch(() => undefined);
    await writer.close().catch(() => undefined);
    await withTimeout(pump, 5_000, "executor pump shutdown").catch(() => undefined);
    server.stop(true);
  });

  const client: WorktreeClient = {
    capabilities: { worktreeExec: true },
    worktreeVerify: async () => {
      throw new Error("unused in sync-message-limit tests");
    },
    worktreeContext: async () => {
      throw new Error("unused in sync-message-limit tests");
    },
    worktreeGit: (async (params: Proto.WorktreeGitParams) => {
      const ws = serverWs;
      if (!ws) throw new DaemonUnavailableError("executor WebSocket not connected");
      const id = nextId++;
      const wire = `${JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: worktreeGit.name,
        params,
      })}\n`;
      if (params.op === "import_bundle" && params.bundleBase64 !== undefined) {
        importCalls.push({
          rawBundleBytes: Buffer.from(params.bundleBase64, "base64").byteLength,
          wireBytes: Buffer.byteLength(wire, "utf8"),
        });
      }
      const response = new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
      });
      const sent = ws.send(wire);
      if (sent === 0) {
        pending.delete(id);
        throw new DaemonUnavailableError("executor WebSocket send dropped");
      }
      return await withTimeout(response, 30_000, `worktreeGit:${params.op}`);
    }) as WorktreeClient["worktreeGit"],
  };

  const workspace = daemonWorkspace({
    client,
    exec: runCommand,
    env: process.env,
    repoRoot,
    baseBranch: "main",
    baseRef: "origin/main",
    stateDir,
    delivery: { repo: deliveryRepo },
  });

  const commitBlob = async (name: string, bytes: number, msg: string) => {
    await writeFile(join(seed, name), randomBytes(bytes));
    await runGit(seed, ["add", name]);
    await runGit(seed, ["commit", "-m", msg]);
    return runGit(seed, ["rev-parse", "HEAD"]);
  };

  return {
    seed,
    deliveryRepo,
    repoRoot,
    daemonRepoPath,
    workspace,
    importCalls,
    commitBlob,
    getDisconnects: () => disconnects,
    getStreamError: () => streamError,
  };
};

test("default bundleMaxBytes batches oversized history and keeps near-limit wire messages under 32 MiB over real WebSocket", async () => {
  const {
    seed,
    deliveryRepo,
    repoRoot,
    daemonRepoPath,
    workspace,
    importCalls,
    commitBlob,
    getDisconnects,
    getStreamError,
  } = await setupRealWsSyncEnv();

  await commitBlob("chunk-1.bin", 11 * MIB, "commit 1");
  await commitBlob("chunk-2.bin", Math.floor(11.5 * MIB), "commit 2");
  await commitBlob("chunk-3.bin", 6 * MIB, "commit 3");
  await runGit(seed, ["push", "-u", "origin", "main"]);
  const mainTip = await runGit(seed, ["rev-parse", "HEAD"]);
  const sourceCount = await runGit(seed, ["rev-list", "--count", "HEAD"]);

  expect(existsSync(daemonRepoPath)).toBe(false);

  const res = await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 });
  expect(res.code).toBe(0);
  expect(getDisconnects()).toBe(0);
  expect(getStreamError()).toBeUndefined();

  expect(importCalls.length).toBeGreaterThan(1);
  expect(importCalls[0]?.rawBundleBytes).toBeGreaterThan(22 * MIB);
  expect(importCalls[0]?.rawBundleBytes).toBeLessThanOrEqual(23 * MIB);
  for (const call of importCalls) {
    expect(call.wireBytes).toBeLessThan(EXECUTOR_MAX_MESSAGE_BYTES);
  }
  expect(importCalls[0]?.wireBytes).toBeGreaterThan(29 * MIB);

  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/remotes/origin/main"])).toBe(mainTip);
  expect(await runGit(daemonRepoPath, ["rev-list", "--count", "refs/remotes/origin/main"])).toBe(
    sourceCount,
  );
  expect(await runGit(deliveryRepo.dir, ["for-each-ref", "refs/loop/sync-tmp"])).toBe("");
}, 60_000);

test("repository under the single-batch default still syncs in a single import_bundle call", async () => {
  const {
    seed,
    deliveryRepo,
    repoRoot,
    daemonRepoPath,
    workspace,
    importCalls,
    commitBlob,
    getDisconnects,
    getStreamError,
  } = await setupRealWsSyncEnv();

  for (let i = 1; i <= 3; i += 1) {
    await commitBlob(`small-${i}.bin`, 64 * 1024, `small ${i}`);
  }
  await runGit(seed, ["push", "-u", "origin", "main"]);
  const mainTip = await runGit(seed, ["rev-parse", "HEAD"]);
  const sourceCount = await runGit(seed, ["rev-list", "--count", "HEAD"]);

  const res = await workspace.fetchMain({ cwd: repoRoot, timeoutMs: 30_000 });
  expect(res.code).toBe(0);
  expect(getDisconnects()).toBe(0);
  expect(getStreamError()).toBeUndefined();

  expect(importCalls).toHaveLength(1);
  expect(importCalls[0]?.wireBytes).toBeLessThan(EXECUTOR_MAX_MESSAGE_BYTES);
  expect(await runGit(daemonRepoPath, ["rev-parse", "refs/remotes/origin/main"])).toBe(mainTip);
  expect(await runGit(daemonRepoPath, ["rev-list", "--count", "refs/remotes/origin/main"])).toBe(
    sourceCount,
  );
  expect(await runGit(deliveryRepo.dir, ["for-each-ref", "refs/loop/sync-tmp"])).toBe("");
}, 30_000);
