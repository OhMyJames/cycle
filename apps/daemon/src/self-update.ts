import { createHash } from "node:crypto";
import { constants, createReadStream, existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import * as ch from "./channel.ts";
import type { Paths } from "./config.ts";
import { errorText, type Logger } from "./logger.ts";
import { startDetached } from "./proxy.ts";
import type { ReleaseKeys } from "./release-keys.ts";
import { isStartLocked } from "./start-lock.ts";
import { isListening } from "./transport/server.ts";
import { olderThan, VERSION_FORMAT } from "./version.ts";

export const CHECK_EVERY_MS = 30 * 60_000;
export const FIRST_CHECK_MS = 2 * 60_000;
export const APPLY_EVERY_MS = 30_000;
export const QUIET_MS = 15_000;
export const KEEP_OLD_MS = 10 * 60_000;
const SMALL_DEADLINE_MS = 30_000;
const FILE_DEADLINE_MS = 30 * 60_000;

export const stagedDir = (dir: string): string => `${dir}.staged`;
export const stagedNote = (dir: string): string => `${dir}.staged.json`;
export const oldDir = (dir: string): string => `${dir}.old`;
const stagingDir = (dir: string, pid = process.pid): string => `${dir}.staging-${pid}`;
const badDir = (dir: string): string => `${dir}.bad`;

export type Staged = { version: string };
export type Skipped =
  | "manifest_invalid"
  | "signature_refused"
  | "wrong_platform"
  | "failed_before"
  | "needs_manual_update";
export type UpdatePhase = { state: "waiting" | "draining"; since: number; forceAt?: number };
export type SelfUpdateState =
  | { updates: "off"; why: string }
  | { updates: "on"; pending?: Staged; phase?: UpdatePhase; error?: string; skipped?: Skipped };

export type SelfUpdateDeps = {
  version: string;
  platform: string;
  arch: string;
  protocol: string;
  installDir: string;
  keys: ReleaseKeys;
  verify: (bytes: Uint8Array, sig: string, keyId: string, keys: ReleaseKeys) => boolean;
  fetch: typeof fetch;
  baseUrl?: string;
  stateFile: string;
  check: (dir: string, version: string) => Promise<void>;
  idle: () => Promise<boolean>;
  drained?: () => Promise<boolean>;
  setDraining?: (draining: boolean) => void;
  forced?: () => Promise<{ sessions: number; background: number }>;
  changed?: () => void;
  drainAfterMs?: number | undefined;
  forceAfterMs?: number | undefined;
  now?: () => number;
  apply: (staged: Staged) => Promise<void>;
  log: Pick<Logger, "info" | "warn">;
  setTimeout?: typeof setTimeout;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
};

const runHost = async (argv: string[], timeoutMs: number) => {
  const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  const child = Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code: await child.exited, out, err };
  } finally {
    clearTimeout(timer);
  }
};

export const teamOf = async (path: string): Promise<string | undefined> => {
  if (process.platform !== "darwin") return undefined;
  const { err } = await runHost(["/usr/bin/codesign", "-dv", path], 30_000);
  const team = /^TeamIdentifier=(.+)$/m.exec(err)?.[1]?.trim();
  return !team || team === "not set" ? undefined : team;
};

const programsIn = async (dir: string): Promise<string[]> => {
  const out: string[] = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await programsIn(p)));
    else if (e.isFile() && ((await fsp.stat(p)).mode & 0o111) !== 0) out.push(p);
  }
  return out;
};

export const checkFolder =
  (runningExe: string) =>
  async (dir: string, version: string): Promise<void> => {
    const said = await runHost([join(dir, "cycle"), "version"], 30_000);
    if (said.code !== 0 || said.out.trim() !== version)
      throw new Error(`The new daemon says it is ${said.out.trim() || "nothing"}, not ${version}.`);
    const team = await teamOf(runningExe);
    if (!team) return;
    for (const prog of await programsIn(dir)) {
      if ((await runHost(["/usr/bin/codesign", "--verify", "--strict", prog], 60_000)).code !== 0)
        throw new Error(`A program of the new daemon is not validly signed: ${prog}`);
      if ((await teamOf(prog)) !== team)
        throw new Error(`A program of the new daemon is not signed by ${team}: ${prog}`);
    }
  };

export type StartAndWaitResult = {
  listening: boolean;
  kill: () => void;
  exited?: () => boolean;
  reason?: "exited" | "timeout";
};
export type StartAndWaitDeps = {
  spawn?: typeof startDetached;
  listening?: (socket: string) => Promise<boolean>;
  pollMs?: number;
};

export const cleanStaleSocket = async (socketPath: string): Promise<boolean> => {
  const found = await fsp.lstat(socketPath).catch(() => undefined);
  if (!found?.isSocket()) return false;
  if (await isListening(socketPath)) return false;
  await fsp.rm(socketPath, { force: true });
  return true;
};

const inFlightStarts = new Map<string, Promise<StartAndWaitResult>>();
const inFlightApplies = new Map<string, Promise<boolean>>();

export const startAndWait = (
  paths: Paths,
  exe: string,
  ms = 30_000,
  deps?: StartAndWaitDeps,
): Promise<StartAndWaitResult> => {
  const key = resolve(paths.dataDir);
  const active = inFlightStarts.get(key);
  if (active) return active;
  const run = (async (): Promise<StartAndWaitResult> => {
    const listening = deps?.listening ?? isListening;
    const spawn = deps?.spawn ?? startDetached;
    const pollMs = deps?.pollMs ?? 100;
    const noop = () => {};
    const at = Date.now();
    if (await listening(paths.socket)) return { listening: true, kill: noop };
    while (isStartLocked(paths.dataDir) && Date.now() - at < ms) {
      if (await listening(paths.socket)) return { listening: true, kill: noop };
      await Bun.sleep(pollMs);
    }
    if (await listening(paths.socket)) return { listening: true, kill: noop };
    if (Date.now() - at >= ms) return { listening: false, kill: noop, reason: "timeout" };
    const child = spawn(paths, [exe]);
    const kill = () => {
      if (!child.exited()) {
        try {
          process.kill(child.pid, "SIGKILL");
        } catch {}
      }
    };
    const exited = () => child.exited();
    for (; Date.now() - at < ms; await Bun.sleep(pollMs)) {
      if (await listening(paths.socket)) return { listening: true, kill, exited };
      if (child.exited() && !isStartLocked(paths.dataDir)) break;
    }
    const up = await listening(paths.socket);
    return {
      listening: up,
      kill,
      exited,
      ...(up ? {} : { reason: child.exited() ? "exited" : "timeout" }),
    };
  })().finally(() => {
    if (inFlightStarts.get(key) === run) inFlightStarts.delete(key);
  });
  inFlightStarts.set(key, run);
  return run;
};

export type SwitchOptions = {
  paths: Paths;
  installDir: string;
  stateFile: string;
  fromVersion: string;
  staged: Staged;
  close: (beforeRelease?: () => Promise<void>) => Promise<void>;
  log: Pick<Logger, "info" | "warn"> & { close?: () => void };
  startTimeoutMs?: number;
  startDeps?: StartAndWaitDeps;
  rollbackTimeoutMs?: number;
  rollbackDeps?: StartAndWaitDeps;
  onDone?: () => void;
};

export type SwitchOutcome = {
  outcome: "switched" | "rolled_back";
  reason?: string;
};

const waitUntilSettled = async (
  dataDir: string,
  exited?: () => boolean,
  maxMs = 2_000,
): Promise<void> => {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const childDone = exited ? exited() : true;
    if (childDone && !isStartLocked(dataDir)) return;
    await Bun.sleep(25);
  }
};

export const applySwitch = async (opts: SwitchOptions): Promise<SwitchOutcome> => {
  const { paths, installDir, stateFile, fromVersion, staged, close, log } = opts;
  let swapped = false;
  let swapError: unknown;
  await close(async () => {
    try {
      await swapIn(installDir);
      swapped = true;
    } catch (e) {
      swapError = e;
      throw e;
    }
  });
  const program = join(installDir, "cycle");
  let rollbackReason: string;
  try {
    if (swapped) {
      const started = await startAndWait(paths, program, opts.startTimeoutMs, opts.startDeps);
      if (started.listening) return { outcome: "switched" };
      rollbackReason =
        started.reason === "exited"
          ? "new daemon exited before listening"
          : "new daemon did not start listening in time";
      started.kill();
      await waitUntilSettled(paths.dataDir, started.exited);
      await cleanStaleSocket(paths.socket).catch(() => false);
      await swapBack(installDir).catch((e: unknown) =>
        log.warn("self_update_swap_back_failed", { error: errorText(e) }),
      );
    } else {
      rollbackReason =
        swapError !== undefined ? `swap failed: ${errorText(swapError)}` : "swap failed";
      await forgetStaged(installDir).catch(() => {});
      await cleanStaleSocket(paths.socket).catch(() => false);
    }
    await recordBad(stateFile, staged.version).catch(() => {});
    log.warn("self_update_rolled_back", {
      from: fromVersion,
      to: staged.version,
      reason: rollbackReason,
    });
    const rolledBack = await startAndWait(
      paths,
      program,
      opts.rollbackTimeoutMs,
      opts.rollbackDeps,
    ).catch(() => ({ listening: false, kill: () => {} }));
    if (!rolledBack.listening) {
      log.warn("self_update_rollback_start_failed", {
        from: fromVersion,
        to: staged.version,
      });
    }
    return { outcome: "rolled_back", reason: rollbackReason };
  } finally {
    log.close?.();
    opts.onDone?.();
  }
};

export const whyNotUpdatable = (o: {
  version: string;
  install: { kind: string };
  keys: ReleaseKeys;
  env: Record<string, string | undefined>;
}): string | undefined => {
  if (!VERSION_FORMAT.test(o.version)) return "not a release build";
  if (o.env.CYCLE_DAEMON_UPDATES === "off") return "turned off (CYCLE_DAEMON_UPDATES=off)";
  if (Object.keys(o.keys).length === 0) return "no release key is built in";
  if (o.install.kind === "bundled") return "it runs from inside the app";
  if (o.install.kind === "source") return "it runs from source";
  return o.install.kind !== "installed" && o.install.kind !== "managed"
    ? "it is not where an installer puts it"
    : undefined;
};

const sha256OfFile = async (path: string): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
};

const writeAtomic = async (file: string, body: unknown) => {
  const aside = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(aside, `${JSON.stringify(body)}\n`, { mode: 0o600 });
  await fsp.rename(aside, file);
};

export const readBad = async (stateFile: string): Promise<string[]> => {
  try {
    const v = JSON.parse(await fsp.readFile(stateFile, "utf8")) as { bad?: unknown };
    return Array.isArray(v.bad) ? v.bad.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
};

export const recordBad = async (stateFile: string, version: string): Promise<void> => {
  const bad = new Set(await readBad(stateFile));
  bad.add(version);
  await fsp.mkdir(dirname(stateFile), { recursive: true });
  await writeAtomic(stateFile, { bad: [...bad].slice(-20) });
};

export const readStaged = async (installDir: string): Promise<Staged | undefined> => {
  if (!existsSync(join(stagedDir(installDir), "cycle"))) return undefined;
  try {
    const v = JSON.parse(await fsp.readFile(stagedNote(installDir), "utf8")) as {
      version?: unknown;
    };
    return typeof v.version === "string" && VERSION_FORMAT.test(v.version)
      ? { version: v.version }
      : undefined;
  } catch {
    return undefined;
  }
};

export const forgetStaged = async (installDir: string): Promise<void> => {
  await fsp.rm(stagedNote(installDir), { force: true });
  await fsp.rm(stagedDir(installDir), { recursive: true, force: true });
};

export const putStaged = async (installDir: string, ready: string, version: string) => {
  await forgetStaged(installDir);
  await fsp.rename(ready, stagedDir(installDir));
  await writeAtomic(stagedNote(installDir), { version });
};

export const swapIn = async (installDir: string): Promise<void> => {
  await fsp.rm(oldDir(installDir), { recursive: true, force: true });
  await fsp.rename(installDir, oldDir(installDir));
  try {
    await fsp.rename(stagedDir(installDir), installDir);
  } catch (e) {
    await fsp.rename(oldDir(installDir), installDir);
    throw e;
  }
  await fsp.rm(stagedNote(installDir), { force: true });
};

export const swapBack = async (installDir: string): Promise<void> => {
  await fsp.rm(badDir(installDir), { recursive: true, force: true });
  if (existsSync(installDir)) await fsp.rename(installDir, badDir(installDir));
  await fsp.rename(oldDir(installDir), installDir);
  await fsp.rm(badDir(installDir), { recursive: true, force: true });
};

const cleanStaleStaging = async (installDir: string): Promise<void> => {
  const [parent, prefix] = [dirname(installDir), `${basename(installDir)}.staging-`];
  for (const name of await fsp.readdir(parent)) {
    if (!name.startsWith(prefix)) continue;
    const pid = Number(name.slice(prefix.length));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = pid !== process.pid;
    } catch {}
    if (!alive) await fsp.rm(join(parent, name), { recursive: true, force: true });
  }
};

export const forgetOld = (dir: string): Promise<void> =>
  fsp.rm(oldDir(dir), { recursive: true, force: true });

export class SelfUpdate {
  readonly #d: SelfUpdateDeps;
  #pending: Staged | undefined;
  #error: string | undefined;
  #skipped: Skipped | undefined;
  #etag: string | undefined;
  #busy = false;
  #applying = false;
  #timers: unknown[] = [];
  #waitingSince: number | undefined;
  #drainingSince: number | undefined;
  #quietTimer: unknown;

  constructor(deps: SelfUpdateDeps) {
    this.#d = deps;
  }

  get state(): SelfUpdateState {
    const phase = this.#phase();
    return {
      updates: "on",
      ...(this.#pending ? { pending: this.#pending } : {}),
      ...(phase ? { phase } : {}),
      ...(this.#error !== undefined ? { error: this.#error } : {}),
      ...(this.#skipped ? { skipped: this.#skipped } : {}),
    };
  }

  #now = (): number => (this.#d.now ?? Date.now)();
  #get = (url: string, headers: Record<string, string>, ms: number) =>
    this.#d.fetch(url, { headers, signal: AbortSignal.timeout(ms), redirect: "follow" });

  #phase(): UpdatePhase | undefined {
    if (!this.#pending) return undefined;
    if (this.#drainingSince !== undefined) {
      const f = this.#d.forceAfterMs;
      return {
        state: "draining",
        since: this.#drainingSince,
        ...(f !== undefined ? { forceAt: this.#drainingSince + f } : {}),
      };
    }
    return this.#waitingSince !== undefined
      ? { state: "waiting", since: this.#waitingSince }
      : undefined;
  }

  #resetPhase(): void {
    const was = this.#drainingSince !== undefined;
    this.#waitingSince = undefined;
    this.#drainingSince = undefined;
    if (was) {
      this.#d.setDraining?.(false);
      this.#d.changed?.();
    }
  }

  nudge(): void {
    void this.tryApply();
    const [later, clear] = [
      this.#d.setTimeout ?? setTimeout,
      this.#d.clearInterval ?? clearTimeout,
    ];
    if (this.#quietTimer !== undefined) clear(this.#quietTimer as never);
    if (this.#pending) this.#quietTimer = later(() => void this.tryApply(), QUIET_MS + 250);
  }

  async start(): Promise<void> {
    const d = this.#d;
    await cleanStaleStaging(d.installDir).catch(() => {});
    await this.#adoptStaged();
    const [later, every] = [d.setTimeout ?? setTimeout, d.setInterval ?? setInterval];
    this.#timers.push(
      later(() => void this.check(), FIRST_CHECK_MS),
      every(() => void this.check(), CHECK_EVERY_MS),
      every(() => void this.tryApply(), APPLY_EVERY_MS),
      later(() => void forgetOld(d.installDir).catch(() => {}), KEEP_OLD_MS),
    );
  }

  stop(): void {
    const clear = this.#d.clearInterval ?? clearInterval;
    for (const t of this.#timers) clear(t as never);
    if (this.#quietTimer !== undefined) clear(this.#quietTimer as never);
    this.#quietTimer = undefined;
    this.#timers = [];
  }

  async #adoptStaged(): Promise<void> {
    const bad = await readBad(this.#d.stateFile);
    if (this.#pending && bad.includes(this.#pending.version)) {
      this.#d.log.warn("self_update_failed_before", { to: this.#pending.version });
      this.#pending = undefined;
      this.#skipped = "failed_before";
      this.#resetPhase();
    }
    const staged = await readStaged(this.#d.installDir);
    if (!staged) return;
    if (!olderThan(this.#d.version, staged.version) || bad.includes(staged.version)) {
      await forgetStaged(this.#d.installDir);
      return;
    }
    if (!this.#pending || olderThan(this.#pending.version, staged.version)) this.#pending = staged;
  }

  tryApply(): Promise<boolean> {
    const key = resolve(dirname(this.#d.stateFile));
    const active = inFlightApplies.get(key);
    if (active) return active;
    if (this.#applying || this.#busy) return Promise.resolve(false);
    this.#applying = true;
    const run = (async (): Promise<boolean> => {
      let pending: Staged | undefined;
      try {
        await this.#adoptStaged().catch(() => {});
        pending = this.#pending;
        if (!pending) {
          this.#resetPhase();
          return false;
        }
        const now = this.#now();
        if (this.#waitingSince === undefined) {
          this.#waitingSince = now;
          this.#d.changed?.();
        }
        if (
          this.#drainingSince === undefined &&
          this.#d.drainAfterMs !== undefined &&
          now - this.#waitingSince >= this.#d.drainAfterMs
        ) {
          this.#drainingSince = now;
          this.#d.setDraining?.(true);
          this.#d.log.info("self_update_draining", { to: pending.version });
          this.#d.changed?.();
        }
        if (this.#drainingSince === undefined) {
          if (!(await this.#d.idle())) return false;
        } else if (!(await (this.#d.drained ?? this.#d.idle)())) {
          if (
            this.#d.forceAfterMs === undefined ||
            now - this.#drainingSince < this.#d.forceAfterMs
          )
            return false;
          const cut = (await this.#d.forced?.()) ?? { sessions: 0, background: 0 };
          this.#d.log.info("self_update_forced", {
            to: pending.version,
            sessions: cut.sessions,
            background: cut.background,
          });
        }
        this.#d.log.info("self_update_switching", { from: this.#d.version, to: pending.version });
        await this.#d.apply(pending);
        return true;
      } catch (e) {
        this.#resetPhase();
        this.#d.log.warn("self_update_switch_failed", {
          to: pending?.version ?? "",
          error: String(e),
        });
        this.#pending = undefined;
        return false;
      } finally {
        this.#applying = false;
      }
    })().finally(() => {
      if (inFlightApplies.get(key) === run) inFlightApplies.delete(key);
    });
    inFlightApplies.set(key, run);
    return run;
  }

  async check(): Promise<SelfUpdateState> {
    if (this.#busy || this.#applying) return this.state;
    this.#busy = true;
    const d = this.#d;
    try {
      const base = d.baseUrl ?? ch.channelBaseUrl();
      const fetchPair = async (retrying: boolean) => {
        const hdr: Record<string, string> = retrying
          ? { "Cache-Control": "no-cache" }
          : this.#etag
            ? { "If-None-Match": this.#etag }
            : {};
        const ans = await this.#get(
          `${base}${ch.daemonManifestName(d.platform, d.arch)}`,
          hdr,
          SMALL_DEADLINE_MS,
        );
        if (ans.status === 304 || ans.status === 404) return { status: ans.status as 304 | 404 };
        if (!ans.ok) throw new Error(`The daemon manifest answered ${ans.status}.`);
        const [etag, bytes] = [
          ans.headers.get("etag") ?? undefined,
          new Uint8Array(await ans.arrayBuffer()),
        ];
        const sigHdr: Record<string, string> = retrying ? { "Cache-Control": "no-cache" } : {};
        const sig = await this.#get(
          `${base}${ch.daemonSignatureName(d.platform, d.arch)}`,
          sigHdr,
          SMALL_DEADLINE_MS,
        );
        if (!sig.ok) throw new Error(`The daemon manifest's signature answered ${sig.status}.`);
        return { status: 200 as const, etag, bytes, signature: await sig.text() };
      };
      let fetched = await fetchPair(false);
      if (fetched.status !== 200) {
        this.#error = undefined;
        if (fetched.status === 404) this.#skipped = undefined;
        return this.state;
      }
      let { etag, bytes, signature } = fetched;
      const settled = (
        skipped?: Skipped,
        fields: Record<string, string> = {},
        keepEtag = true,
      ): SelfUpdateState => {
        this.#etag = keepEtag ? etag : undefined;
        this.#error = undefined;
        this.#skipped = skipped;
        if (skipped) d.log.warn(`self_update_${skipped}`, fields);
        return this.state;
      };
      let manifest = ch.parseDaemonManifest(bytes);
      if (!manifest) return settled("manifest_invalid");
      if (!d.verify(bytes, signature, manifest.keyId, d.keys)) {
        fetched = await fetchPair(true);
        if (fetched.status !== 200) {
          this.#etag = undefined;
          this.#error = undefined;
          if (fetched.status === 404) this.#skipped = undefined;
          return this.state;
        }
        ({ etag, bytes, signature } = fetched);
        manifest = ch.parseDaemonManifest(bytes);
        if (!manifest) return settled("manifest_invalid");
        if (!d.verify(bytes, signature, manifest.keyId, d.keys))
          return settled("signature_refused", { keyId: manifest.keyId }, false);
      }
      if (manifest.platform !== d.platform || manifest.arch !== d.arch)
        return settled("wrong_platform");
      if (!olderThan(d.version, manifest.version)) return settled();
      if (this.#pending && !olderThan(this.#pending.version, manifest.version)) return settled();
      if ((await readBad(d.stateFile)).includes(manifest.version))
        return settled("failed_before", { to: manifest.version });
      if (ch.protocolMajor(manifest.protocol) !== ch.protocolMajor(d.protocol))
        return settled("needs_manual_update", { to: manifest.version });
      await this.#stage(manifest, base);
      [this.#etag, this.#error, this.#skipped, this.#pending] = [
        etag,
        undefined,
        undefined,
        { version: manifest.version },
      ];
      d.log.info("self_update_staged", { from: d.version, to: manifest.version });
    } catch (e) {
      this.#error = e instanceof Error ? e.message : String(e);
      d.log.warn("self_update_check_failed", { error: this.#error });
    } finally {
      this.#busy = false;
    }
    return this.state;
  }

  async #stage(manifest: ch.DaemonManifest, base: string): Promise<void> {
    const d = this.#d;
    const into = stagingDir(d.installDir);
    await fsp.rm(into, { recursive: true, force: true });
    await fsp.mkdir(into, { recursive: true, mode: 0o755 });
    let [fetched, reused] = [0, 0];
    try {
      for (const [path, file] of Object.entries(manifest.files)) {
        const [target, installed] = [join(into, path), join(d.installDir, path)];
        await fsp.mkdir(dirname(target), { recursive: true });
        const same =
          existsSync(installed) &&
          (await fsp.stat(installed)).size === file.size &&
          (await sha256OfFile(installed)) === file.sha256;
        if (same) {
          await fsp.copyFile(installed, target, constants.COPYFILE_FICLONE);
          reused++;
        } else {
          await this.#download(
            `${base}${ch.blobName(file.sha256)}`,
            target,
            file.sha256,
            file.size,
          );
          fetched++;
        }
        await fsp.chmod(target, file.mode);
      }
      await d.check(into, manifest.version);
      await putStaged(d.installDir, into, manifest.version);
      d.log.info("self_update_downloaded", { files: fetched, reused });
    } catch (e) {
      await fsp.rm(into, { recursive: true, force: true });
      throw e;
    }
  }

  async #download(url: string, target: string, sha256: string, size: number): Promise<void> {
    const ans = await this.#get(url, {}, FILE_DEADLINE_MS);
    if (!ans.ok || !ans.body) throw new Error(`A daemon file answered ${ans.status}.`);
    const [hash, out] = [createHash("sha256"), Bun.file(target).writer()];
    let written = 0;
    try {
      for await (const chunk of ans.body.pipeThrough(new DecompressionStream("gzip"))) {
        written += chunk.byteLength;
        if (written > size) throw new Error("A daemon file is larger than its manifest says.");
        hash.update(chunk);
        out.write(chunk);
      }
    } finally {
      await out.end();
    }
    if (written !== size || hash.digest("hex") !== sha256)
      throw new Error("A daemon file is not what its manifest says.");
  }
}
