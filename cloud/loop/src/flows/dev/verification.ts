import { Blocked, NetworkWait } from "../../engine/flow.ts";
import { ensureVerifyDirs, verifyEnv } from "../../env.ts";
import type { Exec, ExecResult } from "../../types.ts";
import { notAllowedText } from "../../verify-rules.ts";
import type { DevRun, FlowHost } from "./context.ts";

/** One verification pass has one environment, result cache and retry budget per command. */
export function verificationPass(h: FlowHost, run: DevRun, cwd: string, nodeId?: string) {
  const { config, store, workspace } = h.d;
  const sleep = h.d.sleep ?? ((ms: number) => Bun.sleep(ms));
  // The same command is run once, whichever criteria and layers name it.
  const results = new Map<string, ExecResult>();
  const runOnce: Exec = (argv, options) => {
    if (workspace.verify !== undefined) {
      if (argv.length === 0) {
        return Promise.resolve({ code: 1, output: "empty verify command", timedOut: false });
      }
      return workspace.verify(
        { cwd: options.cwd, timeoutMs: options.timeoutMs },
        run.key,
        argv as [string, ...string[]],
        config.verification?.env,
      );
    }
    return h.d.exec(argv, options);
  };
  const runWithReconnect: Exec = async (argv, options) => {
    let done = await runOnce(argv, options);
    for (
      let reconnect = 1;
      done.disconnected === true && reconnect <= config.maxInterruptRetries;
      reconnect++
    ) {
      await store.event(run.key, "verify_interrupted", {
        round: run.round,
        ...(nodeId === undefined ? {} : { nodeId }),
        command: argv.join(" "),
        attempt: reconnect,
      });
      await sleep(250);
      done = await runOnce(argv, options);
    }
    if (done.disconnected === true) {
      throw new NetworkWait(argv.join(" "));
    }
    // The executor does not run this program at all: no fix round can change that, a person must allow it (D21.1).
    if (done.notAllowed !== undefined) throw new Blocked(notAllowedText(done.notAllowed));
    return done;
  };
  const exec: Exec = async (argv, options) => {
    const key = JSON.stringify(argv);
    const known = results.get(key);
    if (known !== undefined) return known;
    let done = await runWithReconnect(argv, options);
    // A flaky command gets re-run in place; a timed-out one does not (it would stretch the round).
    for (
      let attempt = 1;
      attempt <= config.maxVerifyRetries && done.code !== 0 && !done.timedOut;
      attempt++
    ) {
      done = await runWithReconnect(argv, options);
      await store.event(run.key, "verify_retried", {
        round: run.round,
        ...(nodeId === undefined ? {} : { nodeId }),
        command: argv.join(" "),
        attempt,
        passed: done.code === 0 && !done.timedOut,
      });
    }
    results.set(key, done);
    return done;
  };
  if (workspace.verify !== undefined) {
    // Daemon manages its own isolated executor HOME and shared caches; Loop creates no local home dirs.
    return { exec, options: { cwd, env: {}, timeoutMs: config.commandTimeoutMs } };
  }
  const isolation = { stateDir: config.stateDir, key: run.key };
  ensureVerifyDirs(isolation);
  // A Project's own variables (D25) under the isolated environment, as the daemon lays them.
  const env = { ...config.verification?.env, ...verifyEnv(h.d.env, isolation) };
  return { exec, options: { cwd, env, timeoutMs: config.commandTimeoutMs } };
}
