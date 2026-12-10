import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CycleClient, connectUnix } from "@cycle/client";
import { compiled, type Harness } from "@cycle/harness";
import { CYCLE_PROTOCOL_VERSION } from "@cycle/protocol";
import { parseCli } from "./args.ts";
import { type Config, defaultDataDir, loadConfig, pathsFor } from "./config.ts";
import { tailLines } from "./logger.ts";
import { logTail, proxy } from "./proxy.ts";
import { RELEASE_KEYS, verifySignature } from "./release-keys.ts";
import * as su from "./self-update.ts";
import { onSignalsAndCrashes, serve } from "./serve.ts";
import { askWorking, stopDaemon } from "./stop.ts";
import { AlreadyRunningError, isListening, NotASocketError } from "./transport/server.ts";
import { installOf, runUpdate } from "./update.ts";
import { olderThan, VERSION } from "./version.ts";

const SKIPPED_SAYS: Record<su.Skipped, string> = {
  manifest_invalid: "the channel's manifest is not one this daemon can read.",
  signature_refused: "the channel's manifest is not signed by a key this daemon knows.",
  wrong_platform: "the channel's manifest is for another platform.",
  failed_before: "the newest version did not start here before, so it is not taken again.",
  needs_manual_update:
    "the newest version speaks another major version of the protocol: install it with install.sh.",
};

const usage = (harnesses: readonly Harness<Config>[]): string => {
  const withCli = harnesses.filter((h) => h.cli !== undefined);
  const [ids, first] = [withCli.map((h) => h.id).join(" | "), withCli[0]];
  const agentBlock = !first
    ? ""
    : `  login [${ids}]   Sign in to an agent for this daemon (${first.name} when none is named): the
          agent's own sign-in, with the environment and config directory the daemon gives
          it. Run it on the machine the daemon is on.
  ${ids} <args>   Run that agent's binary with that same environment (e.g. ${first.id} ${first.cli?.login.join(" ")}).
          Everything after the agent's name goes to it as typed, --help included.\n`;
  return [
    "cycle <command> [options]\n",
    "  serve   Run the daemon in the foreground.",
    "  proxy   Join stdin and stdout to the daemon's socket, starting the daemon if needed.",
    "          This is what a client runs over ssh.",
    '  version Print this build\'s version ("dev" when run from source).',
    "  status  Say whether the daemon is running (exit 0) or not (exit 1), and where its log is.",
    "  logs    Print the end of the daemon's log (what it did and what went wrong; never",
    "          prompts, agent output or credentials). --lines <n>: how many, default 100.",
    "  update  Install the newest version on the release channel now, check it, and move a running",
    "          daemon onto it: it waits until no session is working, then restarts the daemon. (An",
    "          installed daemon also does this by itself when it is idle.)",
    "          --now              switch at once: working sessions end as interrupted",
    "  stop    Stop the daemon if it is running. If sessions are working (a turn, a request",
    "          waiting for an answer, background tasks) they are listed, and it asks whether",
    "          to wait for them or stop now; without a terminal it does not stop (exit 4).",
    "          --wait    wait until nothing is working, then stop",
    "          --force   stop now: running turns end as interrupted, queued messages are kept",
    `${agentBlock}  adapter <agent>   (internal) Run an agent's adapter on stdin and stdout.\n`,
    "Options:",
    "  --data-dir <dir>   Where sessions and settings live. Default: $CYCLE_HOME or ~/.cycle",
    "  --socket <path>    The unix socket. Default: <data-dir>/daemon.sock\n",
  ].join("\n");
};

const readPidFile = async (pidFile: string) =>
  Number(
    (
      await Bun.file(pidFile)
        .text()
        .catch(() => "")
    ).trim(),
  );

export const runCli = async (
  argv: string[],
  harnesses: readonly Harness<Config>[],
): Promise<void> => {
  const USAGE = usage(harnesses);
  const withCli = harnesses.filter((h) => h.cli !== undefined);
  const { values, positionals, forwarded } = parseCli(argv, ["login", ...withCli.map((h) => h.id)]);
  const command = positionals[0];
  if (command === "adapter") {
    const h = harnesses.find((x) => x.id === positionals[1]);
    if (!h) {
      console.error(
        `No adapter for ${positionals[1] ?? "(no agent named)"}: this build has ${harnesses.map((x) => x.id).join(", ")}.`,
      );
      process.exit(2);
    }
    await h.runAdapter();
    process.exit(0);
  }
  if (command === "version") {
    console.log(VERSION);
    process.exit(0);
  }
  const ownCommand = withCli.find((h) => h.id === command);
  const commands = [
    "serve",
    "proxy",
    "status",
    "stop",
    "update",
    "logs",
    ...(withCli.length > 0 ? ["login"] : []),
  ];
  if (values.help || !command || !(commands.includes(command) || ownCommand)) {
    console.error(USAGE);
    process.exit(!command || values.help ? 0 : 2);
  }
  const paths = pathsFor(values["data-dir"] ?? defaultDataDir(), values.socket);
  const pidFile = join(paths.dataDir, "daemon.pid");

  if (command === "serve") {
    try {
      const echoOpt =
        process.stderr.isTTY === true ? { echo: (line: string) => process.stderr.write(line) } : {};
      const running = await serve(paths, echoOpt);
      if (running.joined) process.exit(0);
      onSignalsAndCrashes(running);
    } catch (e) {
      if (e instanceof AlreadyRunningError || e instanceof NotASocketError) {
        console.error(e.message);
        process.exit(e instanceof AlreadyRunningError ? 3 : 2);
      }
      throw e;
    }
  } else if (command === "login" || ownCommand) {
    const word = command === "login" ? forwarded?.[0] : undefined;
    const named = withCli.find((h) => h.id === word);
    if (word !== undefined && !word.startsWith("-") && !named) {
      console.error(
        `No agent named ${word} to sign in to: this build has ${withCli.map((h) => h.id).join(", ")}.`,
      );
      process.exit(2);
    }
    const harness = ownCommand ?? named ?? withCli[0];
    const cli = harness?.cli;
    if (!harness || !cli) {
      console.error(USAGE);
      process.exit(2);
    }
    const typed = (named ? forwarded?.slice(1) : forwarded) ?? [];
    const ctx = {
      config: await loadConfig(paths.config),
      dataDir: paths.dataDir,
      inherited: process.env,
    };
    const exe = cli.executable(ctx);
    if (!exe) {
      console.error(`No ${harness.name} binary: it is meant to sit beside cycle, or be on PATH.`);
      process.exit(1);
    }
    const env = cli.env(ctx);
    for (const k of cli.directories ?? [])
      if (env[k]) await mkdir(env[k], { recursive: true, mode: 0o700 });
    await cli.prepare?.(ctx, env);
    const cmd = [exe, ...(cli.args ?? []), ...(command === "login" ? cli.login : []), ...typed];
    process.exit(
      await Bun.spawn(cmd, { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited,
    );
  } else if (command === "status") {
    const up = await isListening(paths.socket);
    console.log(up ? `running, listening on ${paths.socket}` : `not running (${paths.socket})`);
    console.log(`log: ${paths.log}`);
    process.exit(up ? 0 : 1);
  } else if (command === "logs") {
    const lines = Number(values.lines ?? 100);
    console.error(
      `${paths.log}${existsSync(paths.output) ? ` (runtime output: ${paths.output})` : ""}`,
    );
    const text = await Bun.file(paths.log)
      .text()
      .catch(() => "");
    if (!text) {
      console.error("The log is empty: the daemon has not run with this data directory.");
      process.exit(0);
    }
    process.stdout.write(tailLines(text, Number.isInteger(lines) && lines > 0 ? lines : 100));
    process.exit(0);
  } else if (command === "update") {
    const [installDir, stateFile] = [
      dirname(process.execPath),
      join(paths.dataDir, "daemon-update.json"),
    ];
    const code = await runUpdate({
      version: VERSION,
      requested: values.version,
      now: values.now === true,
      install: installOf(process.execPath, compiled()),
      installDir,
      stage: async () => {
        const updater = new su.SelfUpdate({
          version: VERSION,
          platform: process.platform,
          arch: process.arch,
          protocol: CYCLE_PROTOCOL_VERSION,
          installDir,
          keys: RELEASE_KEYS,
          verify: verifySignature,
          fetch,
          stateFile,
          check: su.checkFolder(process.execPath),
          idle: async () => false,
          apply: async () => {},
          log: { info: () => {}, warn: (ev) => console.log(`(${ev})`) },
        });
        const st = await updater.check();
        if (st.updates === "on" && st.error !== undefined) return { error: st.error };
        if (st.updates === "on" && st.skipped !== undefined)
          return { error: SKIPPED_SAYS[st.skipped] };
        const staged = await su.readStaged(installDir);
        if (!staged) return {};
        if (
          !olderThan(VERSION, staged.version) ||
          (await su.readBad(stateFile)).includes(staged.version)
        ) {
          await su.forgetStaged(installDir);
          return {};
        }
        return { staged };
      },
      isRunning: () => isListening(paths.socket),
      stop: async (force) => {
        const pid = await readPidFile(pidFile);
        if (!Number.isInteger(pid) || pid <= 0) {
          console.log(`${pidFile} has no pid: cannot tell the daemon to stop.`);
          return 1;
        }
        return stopDaemon({
          force,
          wait: !force,
          interactive: false,
          isRunning: () => isListening(paths.socket),
          working: () => askWorking(paths.socket),
          choose: async () => "cancel",
          signal: () => process.kill(pid, "SIGTERM"),
          say: (line) => console.log(line),
        });
      },
      stillStaged: async () => (await su.readStaged(installDir)) !== undefined,
      selfUpdating: async () => {
        const client = new CycleClient({
          connect: () => connectUnix(paths.socket),
          name: "cycle-update",
        });
        try {
          await client.start();
          return (await client.readDaemonUpdate())?.updates === "on";
        } finally {
          await client.close();
        }
      },
      start: async (installed) => {
        if ((await su.startAndWait(paths, installed)).listening) return true;
        const said = logTail(paths);
        if (said) console.log(said);
        return false;
      },
      say: (line) => console.log(line),
    });
    process.exit(code);
  } else if (command === "stop") {
    const known = (p: number) => Number.isInteger(p) && p > 0;
    if (!(await isListening(paths.socket))) {
      console.log("not running");
      process.exit(0);
    }
    let pid = await readPidFile(pidFile);
    for (
      const at = Date.now();
      !known(pid) && Date.now() - at < 1_000;
      pid = await readPidFile(pidFile)
    )
      await Bun.sleep(50);
    if (!known(pid)) {
      if (!(await isListening(paths.socket))) {
        console.log("not running");
        process.exit(0);
      }
      console.log(
        `A daemon is listening on ${paths.socket}, but ${pidFile} has no pid: it may be stopping.`,
      );
      process.exit(1);
    }
    process.exit(
      await stopDaemon({
        force: values.force === true,
        wait: values.wait === true,
        interactive: process.stdin.isTTY === true,
        isRunning: () => isListening(paths.socket),
        working: () => askWorking(paths.socket),
        choose: async (question, unknown) => {
          process.stdout.write(question);
          for await (const line of console) {
            const ans = line.trim().toLowerCase();
            if (ans.startsWith("f")) return "force";
            if (ans.startsWith("w") && !unknown) return "wait";
            if (ans.startsWith("c") || !ans) return "cancel";
            process.stdout.write(question);
          }
          return "cancel";
        },
        signal: () => process.kill(pid, "SIGTERM"),
        say: (line) => console.log(line),
      }),
    );
  } else {
    const stdout = new WritableStream<Uint8Array>({ write: (c) => void process.stdout.write(c) });
    await proxy(paths, { stdin: Bun.stdin.stream(), stdout });
    process.exit(0);
  }
};
