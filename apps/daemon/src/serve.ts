import { writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { compiled } from "@cycle/harness";
import { CYCLE_PROTOCOL_VERSION, type DaemonUpdateState } from "@cycle/protocol";
import { builtinPlugins, hostExtensions, sessionPlugins } from "./builtin-plugins.ts";
import * as cfg from "./config.ts";
import { Daemon, defaultTerminals } from "./daemon.ts";
import type { CycleDbRetryOptions } from "./db.ts";
import { ExecutorClient } from "./executor-client.ts";
import { agentsFor, HARNESSES } from "./harnesses.ts";
import { errorText, type FileLogger, fileLogger } from "./logger.ts";
import { RELEASE_KEYS, verifySignature } from "./release-keys.ts";
import * as su from "./self-update.ts";
import { tryAcquireStartLock } from "./start-lock.ts";
import { agentHomesOf } from "./storage.ts";
import { AlreadyRunningError, isListening, listenUnix } from "./transport/server.ts";
import { installOf } from "./update.ts";
import { VERSION } from "./version.ts";

export type ServeOptions = {
  echo?: (line: string) => void;
  idleExit?: () => void;
  sweepMs?: number;
  switched?: () => void;
  dbOpen?: CycleDbRetryOptions;
  startLockBudgetMs?: number;
};

const minutes = (v: number): number | undefined => (v > 0 ? v * 60_000 : undefined);
const loggerFor = (paths: cfg.Paths, c: cfg.Config, echo?: (line: string) => void): FileLogger =>
  fileLogger({ path: paths.log, ...c.log, ...(echo ? { echo } : {}) });

export type RunningDaemon = {
  log: FileLogger;
  close: () => Promise<void>;
};

export const serve = async (
  paths: cfg.Paths,
  options: ServeOptions = {},
): Promise<RunningDaemon> => {
  const acquired = await tryAcquireStartLock(paths.dataDir, {
    socketPath: paths.socket,
    ...(options.startLockBudgetMs !== undefined
      ? { startupBudgetMs: options.startLockBudgetMs }
      : {}),
  });
  if (!acquired.acquired) {
    const log = loggerFor(paths, cfg.ConfigSchema.parse({}), options.echo);
    log.info("start_refused", {
      reason: "start_locked",
      ...(acquired.holder.pid !== undefined ? { holderPid: acquired.holder.pid } : {}),
      lockAgeMs: acquired.holder.ageMs,
      socket: paths.socket,
    });
    log.close();
    throw new AlreadyRunningError(
      paths.socket,
      acquired.holder.pid !== undefined
        ? `Another daemon (pid ${acquired.holder.pid}) is already starting for ${paths.dataDir}`
        : `Another daemon is already starting for ${paths.dataDir}`,
    );
  }
  const { lock } = acquired;
  let config: cfg.Config;
  let loadedMtimeMs: number | undefined;
  let log: FileLogger;
  let daemon: Daemon | undefined;
  let server: Awaited<ReturnType<typeof listenUnix>>;
  const [executable, installDir] = [process.execPath, dirname(process.execPath)];
  let updater: su.SelfUpdate | undefined;
  let refusing = false;
  let executorClient: ExecutorClient | undefined;
  const pidFile = join(paths.dataDir, "daemon.pid");
  try {
    if (await isListening(paths.socket)) {
      const refusedLog = loggerFor(paths, cfg.ConfigSchema.parse({}), options.echo);
      refusedLog.info("start_refused", { reason: "already_listening", socket: paths.socket });
      refusedLog.close();
      throw new AlreadyRunningError(paths.socket);
    }
    try {
      loadedMtimeMs = cfg.captureConfigMtime(paths.config);
      config = await cfg.loadConfig(paths.config);
    } catch (e) {
      const failLog = loggerFor(paths, cfg.ConfigSchema.parse({}), options.echo);
      failLog.error("start_failed", { error: errorText(e) });
      failLog.close();
      throw e;
    }
    log = loggerFor(paths, config, options.echo);
    if (lock.reclaimed) {
      log.warn("start_lock_reclaimed", {
        reason: lock.reclaimed.reason,
        ...(lock.reclaimed.pid !== undefined ? { holderPid: lock.reclaimed.pid } : {}),
        lockAgeMs: lock.reclaimed.ageMs,
      });
    }
    log.info("daemon_starting", { version: VERSION, pid: process.pid, level: config.log.level });
    try {
      const was = await cfg.secureConfigFile(paths.config);
      if (was !== undefined)
        log.warn("config_mode_tightened", { path: paths.config, was: was.toString(8) });
    } catch (e) {
      log.warn("config_mode_unsafe", { path: paths.config, error: errorText(e) });
    }
    const updateState = (): DaemonUpdateState => {
      const st = updater?.state;
      if (!st || st.updates === "off") return { version: VERSION, updates: "off" };
      const ph = st.phase;
      const forcePart =
        ph?.forceAt !== undefined ? { forceAt: new Date(ph.forceAt).toISOString() } : {};
      const phasePart = ph
        ? { state: ph.state, since: new Date(ph.since).toISOString(), ...forcePart }
        : {};
      const pending = st.pending ? { version: st.pending.version, ...phasePart } : undefined;
      return { version: VERSION, updates: "on", ...(pending ? { pending } : {}) };
    };
    const [builtin, session, extensions] = [
      builtinPlugins(),
      sessionPlugins(),
      hostExtensions(paths.dataDir),
    ];
    const [agentIdleMs, attachedAgentIdleMs] = [
      minutes(config.idle.agentMinutes),
      minutes(config.idle.attachedAgentMinutes),
    ];
    try {
      const started = await Daemon.start({
        dataDir: paths.dataDir,
        agents: agentsFor(config, paths.dataDir, process.env, log, HARNESSES),
        agentHomes: () => agentHomesOf(HARNESSES, config, paths.dataDir, process.env),
        version: VERSION,
        log,
        ...(builtin ? { builtinPlugins: builtin } : {}),
        ...(session ? { sessionPlugins: session } : {}),
        ...(extensions ? { extensions } : {}),
        terminals: defaultTerminals(process.env, config.terminal),
        configFile: {
          path: paths.config,
          ...(loadedMtimeMs !== undefined ? { loadedMtimeMs } : {}),
        },
        ...(agentIdleMs !== undefined ? { agentIdleMs } : {}),
        ...(attachedAgentIdleMs !== undefined ? { attachedAgentIdleMs } : {}),
        ...(config.documents?.projectKey
          ? { documentProjectKey: config.documents.projectKey }
          : {}),
        ...(config.executor ? { executor: true } : {}),
        updateState,
        onSettled: () => updater?.nudge(),
        ...(options.dbOpen ? { dbOpen: options.dbOpen } : {}),
      });
      daemon = started;
      let clients = 0;
      server = await listenUnix({
        path: paths.socket,
        onListening: () => writeFileSync(pidFile, `${process.pid}\n`),
        onConnection: ({ stream, close }) => {
          if (refusing) return close();
          const id = ++clients;
          log.info("client_connected", { client: id });
          void started.accept(stream).closed.then(() => log.info("client_left", { client: id }));
        },
      });
    } catch (e) {
      await daemon?.close().catch(() => {});
      if (e instanceof AlreadyRunningError) log.info("start_failed", { error: errorText(e) });
      else log.error("start_failed", { error: errorText(e) });
      log.close();
      throw e;
    }
  } finally {
    lock.release();
  }
  const notUpdating = su.whyNotUpdatable({
    version: VERSION,
    install: installOf(executable, compiled()),
    keys: RELEASE_KEYS,
    env: process.env,
  });
  const activeDaemon = daemon;
  log.info("listening", { socket: paths.socket });
  try {
    activeDaemon.removeMigratedLegacy();
  } catch (e) {
    log.warn("legacy_cleanup_failed", { error: errorText(e) });
  }
  if (config.executor) {
    executorClient = new ExecutorClient({
      daemon: activeDaemon,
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
      const working = activeDaemon.activity();
      log.info("daemon_stopping", {
        working: working.length,
        turns: working.filter((w) => w.turn).length,
      });
      await executorClient?.close();
      await activeDaemon.close();
      await beforeRelease?.().catch((e: unknown) =>
        log.warn("self_update_swap_failed", { error: errorText(e) }),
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
    if (closing) return;
    activeDaemon.reclaimIdleAgents();
    const since = activeDaemon.idleSince();
    if (exitAfter === undefined || since === undefined || Date.now() - since < exitAfter) return;
    log.info("idle_exit", { idleMinutes: Math.round((Date.now() - since) / 60_000) });
    void close().then(options.idleExit ?? (() => process.exit(0)));
  }, options.sweepMs ?? 30_000);

  const switchTo = async (staged: su.Staged): Promise<void> => {
    if (closing) return;
    await su.applySwitch({
      paths,
      installDir,
      stateFile: join(paths.dataDir, "daemon-update.json"),
      fromVersion: VERSION,
      staged,
      close,
      log,
      onDone: options.switched ?? (() => process.exit(0)),
    });
  };

  if (notUpdating === undefined) {
    updater = new su.SelfUpdate({
      version: VERSION,
      platform: process.platform,
      arch: process.arch,
      protocol: CYCLE_PROTOCOL_VERSION,
      installDir,
      keys: RELEASE_KEYS,
      verify: verifySignature,
      fetch,
      stateFile: join(paths.dataDir, "daemon-update.json"),
      check: su.checkFolder(executable),
      idle: () => activeDaemon.quietForUpdate(su.QUIET_MS),
      drained: () => activeDaemon.drainedForUpdate(),
      setDraining: (d) => {
        activeDaemon.setDraining(d);
        executorClient?.setDraining(d);
      },
      forced: () => activeDaemon.noteForcedStop(),
      changed: () => activeDaemon.announceUpdate(),
      drainAfterMs: minutes(config.update.drainAfterMinutes),
      forceAfterMs: minutes(config.update.forceAfterMinutes),
      apply: switchTo,
      log,
    });
    await updater
      .start()
      .catch((e: unknown) => log.warn("self_update_start_failed", { error: errorText(e) }));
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
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, stop(sig));
  const died = (kind: string) => (e: unknown) => {
    running.log.error(kind, { error: errorText(e, true) });
    console.error(e);
    process.exit(1);
  };
  process.on("uncaughtException", died("uncaught_exception"));
  process.on("unhandledRejection", died("unhandled_rejection"));
};
