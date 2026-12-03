import { writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CYCLE_PROTOCOL_VERSION, type DaemonUpdateState } from "@cycle/protocol";
import { builtinPlugins, sessionPlugins } from "./builtin-plugins.ts";
import {
  type Config,
  ConfigSchema,
  captureConfigMtime,
  loadConfig,
  type Paths,
  secureConfigFile,
} from "./config.ts";
import { Daemon, defaultTerminals } from "./daemon.ts";
import { ExecutorClient } from "./executor-client.ts";
import { agentsFor, HARNESSES } from "./harnesses.ts";
import { errorText, type FileLogger, fileLogger } from "./logger.ts";
import { RELEASE_KEYS, verifySignature } from "./release-keys.ts";
import { compiled } from "./self.ts";
import {
  forgetStaged,
  QUIET_MS,
  recordBad,
  SelfUpdate,
  type Staged,
  swapBack,
  swapIn,
  whyNotUpdatable,
} from "./self-update.ts";
import { checkFolder, startAndWait } from "./self-update-host.ts";
import { agentHomesOf } from "./storage.ts";
import { AlreadyRunningError, listenUnix } from "./transport/server.ts";
import { installOf } from "./update.ts";
import { VERSION } from "./version.ts";

export type ServeOptions = {
  echo?: (line: string) => void;
  idleExit?: () => void;
  sweepMs?: number;
  switched?: () => void;
};

const minutes = (value: number): number | undefined => (value > 0 ? value * 60_000 : undefined);

const loggerFor = (paths: Paths, config: Config, echo?: (line: string) => void): FileLogger =>
  fileLogger({ path: paths.log, ...config.log, ...(echo !== undefined ? { echo } : {}) });

export const serve = async (paths: Paths, options: ServeOptions = {}) => {
  let config: Config;
  let configLoadedMtimeMs: number | undefined;
  try {
    configLoadedMtimeMs = captureConfigMtime(paths.config);
    config = await loadConfig(paths.config);
  } catch (error) {
    const log = loggerFor(paths, ConfigSchema.parse({}), options.echo);
    log.error("start_failed", { error: errorText(error) });
    log.close();
    throw error;
  }
  const log = loggerFor(paths, config, options.echo);
  log.info("daemon_starting", { version: VERSION, pid: process.pid, level: config.log.level });
  try {
    const was = await secureConfigFile(paths.config);
    if (was !== undefined)
      log.warn("config_mode_tightened", { path: paths.config, was: was.toString(8) });
  } catch (error) {
    log.warn("config_mode_unsafe", { path: paths.config, error: errorText(error) });
  }
  let daemon: Daemon;
  const executable = process.execPath;
  const installDir = dirname(executable);
  const notUpdating = whyNotUpdatable({
    version: VERSION,
    install: installOf(executable, compiled()),
    keys: RELEASE_KEYS,
    env: process.env,
  });
  let updater: SelfUpdate | undefined;
  const updateState = (): DaemonUpdateState => {
    const state = updater?.state;
    if (state === undefined || state.updates === "off") return { version: VERSION, updates: "off" };
    return {
      version: VERSION,
      updates: "on",
      ...(state.pending !== undefined
        ? {
            pending: {
              version: state.pending.version,
              ...(state.phase !== undefined
                ? {
                    state: state.phase.state,
                    since: new Date(state.phase.since).toISOString(),
                    ...(state.phase.forceAt !== undefined
                      ? { forceAt: new Date(state.phase.forceAt).toISOString() }
                      : {}),
                  }
                : {}),
            },
          }
        : {}),
    };
  };
  const builtin = builtinPlugins();
  const session = sessionPlugins();
  const agentIdleMs = minutes(config.idle.agentMinutes);
  const attachedAgentIdleMs = minutes(config.idle.attachedAgentMinutes);
  let refusing = false;
  let server: Awaited<ReturnType<typeof listenUnix>>;
  let executorClient: ExecutorClient | undefined;
  const pidFile = join(paths.dataDir, "daemon.pid");
  try {
    daemon = await Daemon.start({
      dataDir: paths.dataDir,
      agents: agentsFor(config, paths.dataDir, process.env, log, HARNESSES),
      agentHomes: () => agentHomesOf(HARNESSES, config, paths.dataDir, process.env),
      version: VERSION,
      log,
      ...(builtin !== undefined ? { builtinPlugins: builtin } : {}),
      ...(session !== undefined ? { sessionPlugins: session } : {}),
      terminals: defaultTerminals(process.env, config.terminal),
      configFile: {
        path: paths.config,
        ...(configLoadedMtimeMs !== undefined ? { loadedMtimeMs: configLoadedMtimeMs } : {}),
      },
      ...(agentIdleMs !== undefined ? { agentIdleMs } : {}),
      ...(attachedAgentIdleMs !== undefined ? { attachedAgentIdleMs } : {}),
      updateState,
      onSettled: () => updater?.nudge(),
    });
    let clients = 0;
    server = await listenUnix({
      path: paths.socket,
      onListening: () => writeFileSync(pidFile, `${process.pid}\n`),
      onConnection: ({ stream, close }) => {
        if (refusing) {
          close();
          return;
        }
        const id = ++clients;
        log.info("client_connected", { client: id });
        void daemon.accept(stream).closed.then(() => log.info("client_left", { client: id }));
      },
    });
  } catch (error) {
    if (error instanceof AlreadyRunningError) log.info("start_failed", { error: errorText(error) });
    else log.error("start_failed", { error: errorText(error) });
    log.close();
    throw error;
  }
  log.info("listening", { socket: paths.socket });
  if (config.executor !== undefined) {
    executorClient = new ExecutorClient({
      daemon,
      dataDir: paths.dataDir,
      config: config.executor,
      log,
    });
    executorClient.start();
  }
  let closing: Promise<void> | undefined;
  const close = (beforeRelease?: () => Promise<void>): Promise<void> => {
    closing ??= (async () => {
      refusing = true;
      clearInterval(sweep);
      updater?.stop();
      const working = daemon.activity();
      log.info("daemon_stopping", {
        working: working.length,
        turns: working.filter((w) => w.turn).length,
      });
      await executorClient?.close();
      await daemon.close();
      if (beforeRelease !== undefined)
        await beforeRelease().catch((error: unknown) =>
          log.warn("self_update_swap_failed", { error: errorText(error) }),
        );
      await rm(pidFile, { force: true });
      server.close();
      log.info("daemon_stopped");
      log.close();
    })();
    return closing;
  };
  const exitAfter = minutes(config.idle.exitMinutes);
  const sweep = setInterval(() => {
    if (closing !== undefined) return;
    daemon.reclaimIdleAgents();
    const since = daemon.idleSince();
    if (exitAfter === undefined || since === undefined || Date.now() - since < exitAfter) return;
    log.info("idle_exit", { idleMinutes: Math.round((Date.now() - since) / 60_000) });
    void close().then(options.idleExit ?? (() => process.exit(0)));
  }, options.sweepMs ?? 30_000);

  const switchTo = async (staged: Staged): Promise<void> => {
    if (closing !== undefined) return;
    const stateFile = join(paths.dataDir, "daemon-update.json");
    let swapped = false;
    await close(async () => {
      await swapIn(installDir);
      swapped = true;
    });
    const program = join(installDir, "cycle");
    const done = options.switched ?? (() => process.exit(0));
    if (swapped) {
      const started = await startAndWait(paths, program);
      if (started.listening) {
        done();
        return;
      }
      started.kill();
      await swapBack(installDir).catch((error: unknown) =>
        log.warn("self_update_swap_back_failed", { error: errorText(error) }),
      );
    } else {
      await forgetStaged(installDir).catch(() => {});
    }
    await recordBad(stateFile, staged.version).catch(() => {});
    await startAndWait(paths, program).catch(() => undefined);
    done();
  };

  if (notUpdating === undefined) {
    updater = new SelfUpdate({
      version: VERSION,
      platform: process.platform,
      arch: process.arch,
      protocol: CYCLE_PROTOCOL_VERSION,
      installDir,
      keys: RELEASE_KEYS,
      verify: verifySignature,
      fetch,
      stateFile: join(paths.dataDir, "daemon-update.json"),
      check: checkFolder(executable),
      idle: () => daemon.quietForUpdate(QUIET_MS),
      drained: () => daemon.drainedForUpdate(),
      setDraining: (draining) => {
        daemon.setDraining(draining);
        executorClient?.setDraining(draining);
      },
      forced: () => daemon.noteForcedStop(),
      changed: () => daemon.announceUpdate(),
      drainAfterMs: minutes(config.update.drainAfterMinutes),
      forceAfterMs: minutes(config.update.forceAfterMinutes),
      apply: switchTo,
      log,
    });
    await updater
      .start()
      .catch((error: unknown) => log.warn("self_update_start_failed", { error: errorText(error) }));
    log.info("self_update_on", {});
  } else {
    log.info("self_update_off", { why: notUpdating });
  }
  return { log, close: () => close() };
};

export const onSignalsAndCrashes = (running: Awaited<ReturnType<typeof serve>>): void => {
  let stopping = false;
  const stop = (signal: string) => async () => {
    if (stopping) return;
    stopping = true;
    running.log.info("signal", { signal });
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", stop("SIGINT"));
  process.on("SIGTERM", stop("SIGTERM"));
  const died = (kind: string) => (error: unknown) => {
    running.log.error(kind, { error: errorText(error, true) });
    console.error(error);
    process.exit(1);
  };
  process.on("uncaughtException", died("uncaught_exception"));
  process.on("unhandledRejection", died("unhandled_rejection"));
};
