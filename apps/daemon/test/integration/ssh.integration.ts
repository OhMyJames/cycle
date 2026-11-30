// The ssh layer for real: a private sshd (unprivileged, on a loopback port, with a host key and an
// authorized key made for this test) and the system's `ssh` client, so nothing in ~/.ssh is read or
// changed. A client reaches the daemon through it, has a turn with a mock model, loses the connection,
// and comes back to the same daemon and the same history.
// Skipped if there is no sshd or ssh-keygen. Run with `bun run test:integration` (in apps/daemon).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { CycleClient, sshChannel } from "@cycle/client";
import { META } from "@cycle/protocol";
import {
  startMock,
  textReply,
} from "../../../../harness/claude/test/integration/mock-anthropic.ts";

const sshd = ["/usr/sbin/sshd", "/usr/local/sbin/sshd"].find((p) => existsSync(p));
const keygen = Bun.which("ssh-keygen");
const ssh = Bun.which("ssh");
const ready = sshd !== undefined && keygen !== null && ssh !== null;

const MAIN = new URL("../../src/main.ts", import.meta.url).pathname;
const BIN = process.env.CYCLE_DAEMON_BIN;
const DAEMON = BIN !== undefined ? [BIN] : [process.execPath, MAIN];

let root: string;
let server: ReturnType<typeof Bun.spawn> | undefined;
let sshEndpoint: { username: string; port: number; userKey: string } | undefined;

const until = async (condition: () => boolean, what: string, ms = 30_000) => {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
};

/**
 * Under Cycle's isolated agent env (`USER` and `LOGNAME` unset), Bun on macOS reports
 * `os.userInfo().username === "unknown"`, which sshd rejects. Fall back to `id -un`.
 */
const currentUsername = (): string => {
  try {
    const name = userInfo().username;
    if (name && name !== "unknown") return name;
  } catch {
    // Fall through to passwd lookup.
  }
  const id = Bun.spawnSync(["id", "-un"], { stdout: "pipe", stderr: "ignore" });
  const resolved = id.exitCode === 0 ? new TextDecoder().decode(id.stdout).trim() : "";
  if (resolved) return resolved;
  return userInfo().username;
};

const run = async (command: string[], env?: Record<string, string>) => {
  const p = Bun.spawn(command, {
    stdout: "pipe",
    stderr: "pipe",
    ...(env !== undefined ? { env } : {}),
  });
  const [, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code !== 0) throw new Error(`${command[0]} failed: ${err}`);
};

const git = (dir: string, ...args: string[]) =>
  run(["git", "-C", dir, ...args], {
    PATH: process.env.PATH ?? "",
    HOME: root,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  });

const connectToDaemon = (dataDir: string, socket: string) => {
  if (sshEndpoint === undefined) throw new Error("sshd is not running");
  return sshChannel({
    host: `${sshEndpoint.username}@127.0.0.1`,
    args: [
      "-p",
      String(sshEndpoint.port),
      "-i",
      sshEndpoint.userKey,
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      `UserKnownHostsFile=${join(root, "known_hosts")}`,
    ],
    command: [...DAEMON, "proxy", "--data-dir", dataDir, "--socket", socket],
  });
};

const stopDaemon = async (dataDir: string) => {
  const pid = Number(
    (
      await Bun.file(join(dataDir, "daemon.pid"))
        .text()
        .catch(() => "")
    ).trim(),
  );
  if (pid > 0) process.kill(pid, "SIGTERM");
};

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "cv1-ssh-")));
  if (!ready) return;
  const username = currentUsername();
  const hostKey = join(root, "host_key");
  const userKey = join(root, "user_key");
  await run([keygen as string, "-q", "-t", "ed25519", "-N", "", "-f", hostKey]);
  await run([keygen as string, "-q", "-t", "ed25519", "-N", "", "-f", userKey]);
  await Bun.write(join(root, "authorized_keys"), await Bun.file(`${userKey}.pub`).text());
  const port = 20000 + Math.floor(Math.random() * 20000);
  const config = join(root, "sshd_config");
  await Bun.write(
    config,
    [
      `Port ${port}`,
      "ListenAddress 127.0.0.1",
      `HostKey ${hostKey}`,
      `AuthorizedKeysFile ${join(root, "authorized_keys")}`,
      `PidFile ${join(root, "sshd.pid")}`,
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "UsePAM no",
      "StrictModes no",
      `AllowUsers ${username}`,
    ].join("\n"),
  );
  server = Bun.spawn([sshd as string, "-D", "-e", "-f", config], {
    stdout: "ignore",
    stderr: Bun.file(join(root, "sshd.log")),
  });
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    up = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        data() {},
        open(s) {
          s.end();
        },
      },
    }).then(
      () => true,
      () => false,
    );
    if (!up) await Bun.sleep(50);
  }
  // An sshd that cannot start (no privilege separation directory, say) is a failure to explain, not to skip past.
  if (!up) throw new Error(`sshd did not start: ${await Bun.file(join(root, "sshd.log")).text()}`);
  sshEndpoint = { username, port, userKey };
});
afterAll(async () => {
  server?.kill();
  await rm(root, { recursive: true, force: true });
});

test.skipIf(!ready)(
  "over real ssh: a turn, a dropped connection that changes nothing, and a new connection with the history",
  async () => {
    const mock = startMock(() => textReply("Hello over ssh."));
    const dataDir = join(root, "data");
    const socket = join(root, "d.sock");
    const cwd = join(root, "work");
    await Bun.write(join(cwd, ".keep"), "");
    await Bun.write(
      join(dataDir, "config.json"),
      JSON.stringify({
        claude: {
          configDir: join(root, "claude"),
          env: { ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: "mock-key-not-real" },
        },
      }),
    );
    const connect = () => connectToDaemon(dataDir, socket);
    try {
      const seen: SessionUpdate[] = [];
      const first = new CycleClient({
        connect: async () => connect(),
        events: { update: (_i, u) => seen.push(u) },
      });
      await first.start();
      const sessionId = await first.newSession({ cwd });
      await first.watch(sessionId, cwd);
      await first.prompt(sessionId, [{ type: "text", text: "Say hello." }]);
      await until(
        () => seen.some((u) => (u as { stopReason?: string }).stopReason === "end_turn"),
        "the turn",
      );
      await first.close();

      const again: SessionUpdate[] = [];
      const second = new CycleClient({
        connect: async () => connect(),
        events: { update: (_i, u) => again.push(u) },
      });
      await second.start();
      expect((await second.listSessions()).map((s) => s.sessionId)).toEqual([sessionId]);
      await second.watch(sessionId, cwd);
      const text = again
        .filter((u) => u.sessionUpdate === "agent_message_chunk")
        .map((u) => (u as unknown as { content: { text: string } }).content.text)
        .join("");
      expect(text).toBe("Hello over ssh.");
      await second.close();
    } finally {
      await stopDaemon(dataDir);
      mock.stop();
    }
  },
  90_000,
);

test.skipIf(!ready)(
  "over real ssh: query branches, create a worktree session, refuse unsaved delete, and force cleanup",
  async () => {
    const mock = startMock(() => textReply("Hello from remote worktree."));
    const dataDir = join(root, "data-worktree");
    const socket = join(root, "d-worktree.sock");
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await writeFile(join(repo, "a.txt"), "a\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "first");
    await git(repo, "checkout", "-q", "-b", "topic");
    await writeFile(join(repo, "topic.txt"), "from topic\n");
    await git(repo, "add", "topic.txt");
    await git(repo, "commit", "-q", "-m", "topic commit");
    await git(repo, "checkout", "-q", "main");
    await Bun.write(
      join(dataDir, "config.json"),
      JSON.stringify({
        claude: {
          configDir: join(root, "claude-worktree"),
          env: { ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: "mock-key-not-real" },
        },
      }),
    );

    const seen: SessionUpdate[] = [];
    const client = new CycleClient({
      connect: async () => connectToDaemon(dataDir, socket),
      events: { update: (_i, u) => seen.push(u) },
    });
    try {
      await client.start();
      expect(client.capabilities.worktrees).toBe(true);

      const branches = await client.gitBranches(repo);
      expect([...branches.branches].sort()).toEqual(["main", "topic"]);
      expect(branches.current).toBe("main");

      const sessionId = await client.newSession({
        cwd: repo,
        worktree: { name: "remote-wt", base: "topic" },
      });
      const worktreePath = join(repo, ".agents", "worktree", "remote-wt");
      expect(existsSync(worktreePath)).toBe(true);
      expect(existsSync(join(worktreePath, "topic.txt"))).toBe(true);

      await client.watch(sessionId, worktreePath);
      await client.prompt(sessionId, [{ type: "text", text: "Say hello." }]);
      await until(
        () => seen.some((u) => (u as { stopReason?: string }).stopReason === "end_turn"),
        "the worktree turn",
      );

      const listed = await client.listSessions();
      expect(listed).toHaveLength(1);
      expect(listed[0]?.sessionId).toBe(sessionId);
      expect(listed[0]?.cwd).toBe(worktreePath);
      expect(listed[0]?._meta?.[META.worktree]).toMatchObject({
        root: repo,
        path: worktreePath,
        branch: "worktree-remote-wt",
        managed: true,
      });

      // Unsaved commit + untracked file: plain delete must be refused and leave the worktree intact.
      await writeFile(join(worktreePath, "committed.txt"), "c\n");
      await git(worktreePath, "add", "committed.txt");
      await git(worktreePath, "commit", "-q", "-m", "worktree commit");
      await writeFile(join(worktreePath, "dirty.txt"), "unsaved\n");

      const refused = await client.delete(sessionId).catch((error) => error);
      expect(refused).toMatchObject({
        code: -32602,
        data: {
          reason: "unsaved_changes",
          files: ["dirty.txt"],
        },
      });
      expect((refused as { data: { commits: string[] } }).data.commits).toHaveLength(1);
      expect(existsSync(worktreePath)).toBe(true);
      expect((await client.listSessions()).map((s) => s.sessionId)).toEqual([sessionId]);

      // Forced cleanup removes the session, worktree directory, and its branch.
      await client.delete(sessionId, { discardWorktree: true });
      expect(await client.listSessions()).toEqual([]);
      expect(existsSync(worktreePath)).toBe(false);
      expect((await client.gitBranches(repo)).branches).not.toContain("worktree-remote-wt");
    } finally {
      await client.close();
      await stopDaemon(dataDir);
      mock.stop();
    }
  },
  90_000,
);
