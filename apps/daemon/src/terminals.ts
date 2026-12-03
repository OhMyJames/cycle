import { dlopen, FFIType } from "bun:ffi";
import { accessSync, constants, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename } from "node:path";
import * as P from "@cycle/protocol";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Terminal as Headless } from "@xterm/headless";
import { INVALID_PARAMS, RESOURCE_NOT_FOUND, RpcError } from "./errors.ts";
import { type Logger, silentLogger } from "./logger.ts";

export type Pty = {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  processes(): Promise<number[]>;
  hangup(): void;
  readonly exited: Promise<number | null>;
};

export type PtySpawnOptions = {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  onData: (data: Uint8Array) => void;
};

export type PtySpawn = (options: PtySpawnOptions) => Pty;
export type Screen = {
  write(data: string, parsed: () => void): void;
  snapshot(): Promise<string>;
  resize(cols: number, rows: number): void;
  onTitle(listener: (title: string) => void): void;
  dispose(): void;
};
export type ScreenFactory = (options: { cols: number; rows: number; scrollback: number }) => Screen;
export type TerminalSink = {
  readonly id: string;
  send(method: string, params: unknown): Promise<void>;
};

export type TerminalsOptions = {
  env: Record<string, string>;
  shell: string;
  maxPerSession: number;
  max: number;
  scrollback: number;
  onChanged: (sessionId: string, terminals: P.TerminalInfo[]) => void;
  log?: Logger;
  spawn?: PtySpawn;
  screen?: ScreenFactory;
  killGraceMs?: number;
  batchMs?: number;
  batchBytes?: number;
  behindBytes?: number;
  screenBacklogBytes?: number;
};

export const terminalEnv = (
  allow: readonly string[],
  source: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (
      v !== undefined &&
      allow.some((p) => (p.endsWith("*") ? k.startsWith(p.slice(0, -1)) : k === p))
    )
      env[k] = v;
  }
  env.HOME ??= homedir();
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.CLICOLOR ??= "1";
  if (platform === "darwin" && !env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LANG = "en_US.UTF-8";
  return env;
};

export const accountShell = (): string | undefined => {
  try {
    return userInfo().shell ?? undefined;
  } catch {
    return undefined;
  }
};

const runnable = (path: string | undefined): path is string => {
  if (!path?.startsWith("/")) return false;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export const terminalShell = (
  shell: string | undefined,
  account: () => string | undefined,
): string => {
  if (runnable(shell)) return shell;
  const login = account();
  return runnable(login) ? login : "/bin/sh";
};

const ps = async (args: string[]): Promise<string> => {
  try {
    const run = Bun.spawn(["ps", ...args], {
      env: { PATH: "/bin:/usr/bin" },
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(run.stdout).text();
    await run.exited;
    return out;
  } catch {
    return "";
  }
};

const pidsOf = (out: string): number[] =>
  out
    .split("\n")
    .map((l) => Number(l.trim()))
    .filter((p) => Number.isInteger(p) && p > 1);

let getsid: ((pid: number) => number) | null | undefined;
const sessionOf = (pid: number): number | undefined => {
  if (getsid === undefined) {
    try {
      const lib = dlopen("/usr/lib/libSystem.B.dylib", {
        getsid: { args: [FFIType.i32], returns: FFIType.i32 },
      });
      getsid = (p) => lib.symbols.getsid(p);
    } catch {
      getsid = null;
    }
  }
  const sid = getsid ? getsid(pid) : -1;
  return sid < 0 ? undefined : sid;
};

const sessionMembers = async (sid: number): Promise<number[]> =>
  process.platform === "linux"
    ? pidsOf(await ps(["-s", String(sid), "-o", "pid="]))
    : process.platform === "darwin"
      ? pidsOf(await ps(["-x", "-o", "pid="])).filter((p) => sessionOf(p) === sid)
      : [];

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export const bunPtySpawn: PtySpawn = (o) => {
  const proc = Bun.spawn(o.argv, {
    cwd: o.cwd,
    env: o.env,
    terminal: { cols: o.cols, rows: o.rows, data: (_t, data) => o.onData(data) },
  });
  const term = proc.terminal;
  if (!term) throw new Error("no pseudo-terminal");
  const device = ps(["-o", "tty=", "-p", String(proc.pid)]).then((out) => {
    const n = out.trim();
    return !n || n.startsWith("?") ? undefined : n;
  });
  return {
    pid: proc.pid,
    write: (d) => void (!term.closed && term.write(d)),
    resize: (c, r) => void (!term.closed && term.resize(c, r)),
    processes: async () => {
      if (term.closed) return [];
      const name = await device;
      const on = name ? pidsOf(await ps(["-t", name, "-o", "pid="])) : [];
      const reaped = proc.exitCode !== null || proc.signalCode !== null;
      const ours = () => !reaped || !alive(proc.pid);
      if (!ours()) return on;
      const members = await sessionMembers(proc.pid);
      return ours() ? [...new Set([...on, ...members])] : on;
    },
    hangup: () => void (!term.closed && term.close()),
    exited: proc.exited.then((code) => (proc.signalCode !== null ? null : code)),
  };
};

export const xtermScreen: ScreenFactory = ({ cols, rows, scrollback }) => {
  const term = new Headless({ cols, rows, scrollback, allowProposedApi: true });
  const ser = new SerializeAddon();
  term.loadAddon(ser as never);
  return {
    write: (d, parsed) => term.write(d, parsed),
    snapshot: () => new Promise((r) => term.write("", () => r(ser.serialize()))),
    resize: (c, r) => term.resize(c, r),
    onTitle: (fn) => void term.onTitleChange(fn),
    dispose: () => term.dispose(),
  };
};

type Piece = { seq: number; data: string; bytes: number };
type Viewer = {
  sink: TerminalSink;
  inflight: number;
  resetting: number;
  state: "live" | "behind" | "syncing";
  waiting: Piece[];
};
type ScreenState = { screen: Screen; backlog: number };
type Entry = {
  info: P.TerminalInfo;
  pty: Pty;
  action: boolean;
  screen: ScreenState;
  decoder: TextDecoder;
  seq: number;
  batch: string;
  batchBytes: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  viewers: Map<string, Viewer>;
  gone: boolean;
  closing: Promise<void> | undefined;
};

let counter = 0;
const newTerminalId = () =>
  `t_${Date.now().toString(36)}${(++counter).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const signal = (pid: number, name: NodeJS.Signals): void => {
  try {
    process.kill(pid, name);
  } catch {}
};

export class Terminals {
  readonly #options: TerminalsOptions;
  readonly #env: Record<string, string>;
  readonly #spawn: PtySpawn;
  readonly #screen: ScreenFactory;
  readonly #log: Logger;
  readonly #terminals = new Map<string, Entry>();
  #stopped = false;

  constructor(options: TerminalsOptions) {
    this.#options = options;
    this.#env = { ...options.env, SHELL: options.shell };
    this.#spawn = options.spawn ?? bunPtySpawn;
    this.#screen = options.screen ?? xtermScreen;
    this.#log = options.log ?? silentLogger;
  }

  async busy(): Promise<boolean> {
    for (const e of this.#terminals.values()) {
      if (e.gone || e.info.status !== "running") continue;
      if (e.action || (await e.pty.processes().catch(() => [])).some((p) => p !== e.pty.pid))
        return true;
    }
    return false;
  }

  list = (sid: string): P.TerminalInfo[] =>
    [...this.#terminals.values()]
      .filter((e) => e.info.sessionId === sid && !e.gone)
      .map((e) => ({ ...e.info }));

  async create(
    sessionId: string,
    cwd: string,
    cols: number,
    rows: number,
    sink: TerminalSink,
    run: { env?: Record<string, string>; command?: { title: string; script: string } } = {},
  ): Promise<P.TerminalAttached> {
    if (this.#stopped)
      throw new RpcError(INVALID_PARAMS, "The daemon is stopping", {
        sessionId,
        reason: "daemon_stopping",
      });
    if (
      [...this.#terminals.values()].filter((e) => e.info.sessionId === sessionId).length >=
      this.#options.maxPerSession
    )
      throw new RpcError(
        P.CycleErrorCode.TerminalLimit,
        "This session has as many terminals as it may",
        { sessionId, limit: this.#options.maxPerSession },
      );
    if (this.#terminals.size >= this.#options.max)
      throw new RpcError(
        P.CycleErrorCode.TerminalLimit,
        "The daemon has as many terminals as it may",
        { sessionId, limit: this.#options.max },
      );
    let isFolder = false;
    try {
      isFolder = statSync(cwd).isDirectory();
    } catch {}
    if (!isFolder)
      throw new RpcError(INVALID_PARAMS, "The session's folder is not there", {
        sessionId,
        reason: "cwd_missing",
      });

    const terminalId = newTerminalId();
    let entry: Entry | undefined;
    const early: Uint8Array[] = [];
    let pty: Pty;
    try {
      const argv = run.command
        ? [this.#options.shell, "-l", "-c", run.command.script]
        : [this.#options.shell, "-l"];
      pty = this.#spawn({
        argv,
        cwd,
        env: { ...this.#env, ...(run.env ?? {}) },
        cols,
        rows,
        onData: (d) => (entry ? this.#onData(entry, d) : early.push(d)),
      });
    } catch (e) {
      this.#log.warn("terminal_spawn_failed", { session: sessionId });
      const detail = e instanceof Error ? e.message : String(e);
      throw new RpcError(INVALID_PARAMS, "The shell could not be started", {
        sessionId,
        reason: "spawn_failed",
        detail,
      });
    }
    const title = run.command?.title ?? basename(this.#options.shell);
    const info: P.TerminalInfo = { terminalId, sessionId, title, cols, rows, status: "running" };
    entry = {
      info,
      pty,
      action: run.command !== undefined,
      screen: this.#newScreen(info),
      decoder: new TextDecoder(),
      seq: 0,
      batch: "",
      batchBytes: 0,
      timer: undefined,
      viewers: new Map(),
      gone: false,
      closing: undefined,
    };
    const created = entry;
    for (const d of early) this.#onData(created, d);
    this.#terminals.set(terminalId, created);
    this.#log.info("terminal_opened", { session: sessionId, terminal: terminalId });
    void pty.exited.then((code) => this.#onExit(created, code));
    this.#changed(sessionId);
    return this.#attach(created, sink);
  }

  attach = (tid: string, sink: TerminalSink): Promise<P.TerminalAttached> =>
    this.#attach(this.#entry(tid), sink);
  detach = (tid: string, sinkId: string): void => void this.#entry(tid).viewers.delete(sinkId);
  detachAll(sinkId: string): void {
    for (const e of this.#terminals.values()) e.viewers.delete(sinkId);
  }
  close = (tid: string): Promise<void> => this.#close(this.#entry(tid));
  closeSession = (sid: string): Promise<void> =>
    Promise.all(
      [...this.#terminals.values()]
        .filter((e) => e.info.sessionId === sid)
        .map((e) => this.#close(e)),
    ).then(() => {});
  closeAll = (): Promise<void> => {
    this.#stopped = true;
    return Promise.all([...this.#terminals.values()].map((e) => this.#close(e))).then(() => {});
  };
  get size(): number {
    return this.#terminals.size;
  }

  input(terminalId: string, data: string): void {
    const e = this.#entry(terminalId);
    if (Buffer.byteLength(data) > P.TERMINAL_LIMITS.input)
      throw new RpcError(INVALID_PARAMS, "Too much input at once", {
        terminalId,
        reason: "too_large",
      });
    if (e.info.status === "exited")
      throw new RpcError(INVALID_PARAMS, "The terminal's shell has exited", {
        terminalId,
        reason: "exited",
      });
    e.pty.write(data);
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const e = this.#entry(terminalId);
    if (e.info.cols === cols && e.info.rows === rows) return;
    [e.info.cols, e.info.rows] = [cols, rows];
    if (e.info.status === "running") e.pty.resize(cols, rows);
    e.screen.screen.resize(cols, rows);
    this.#changed(e.info.sessionId);
  }

  #entry(terminalId: string): Entry {
    const e = this.#terminals.get(terminalId);
    if (!e || e.gone) throw new RpcError(RESOURCE_NOT_FOUND, "Terminal not found", { terminalId });
    return e;
  }

  #newScreen(info: P.TerminalInfo): ScreenState {
    const screen = this.#screen({
      cols: info.cols,
      rows: info.rows,
      scrollback: this.#options.scrollback,
    });
    const state: ScreenState = { screen, backlog: 0 };
    screen.onTitle((title) => {
      const e = this.#terminals.get(info.terminalId);
      const next = title.slice(0, 200);
      if (e?.screen !== state || e.gone || info.title === next) return;
      info.title = next;
      this.#changed(info.sessionId);
    });
    return state;
  }

  async #attach(e: Entry, sink: TerminalSink): Promise<P.TerminalAttached> {
    this.#flush(e);
    const seq = e.seq;
    e.viewers.set(sink.id, { sink, inflight: 0, resetting: 0, state: "live", waiting: [] });
    return { terminal: { ...e.info }, screen: await e.screen.screen.snapshot(), seq };
  }

  #onData(e: Entry, data: Uint8Array): void {
    const text = e.decoder.decode(data, { stream: true });
    if (!text) return;
    e.batch += text;
    e.batchBytes += data.byteLength;
    if (e.batchBytes >= (this.#options.batchBytes ?? 64 * 1024)) this.#flush(e);
    else e.timer ??= setTimeout(() => this.#flush(e), this.#options.batchMs ?? 16);
  }

  #flush(e: Entry): void {
    if (e.timer !== undefined) {
      clearTimeout(e.timer);
      e.timer = undefined;
    }
    if (!e.batch) return;
    const piece: Piece = { seq: ++e.seq, data: e.batch, bytes: e.batchBytes };
    [e.batch, e.batchBytes] = ["", 0];
    let st = e.screen;
    if (st.backlog + piece.bytes > (this.#options.screenBacklogBytes ?? 8 * 1024 * 1024)) {
      this.#log.warn("terminal_screen_restarted", { terminal: e.info.terminalId });
      const old = st.screen;
      void old.snapshot().then(() => old.dispose());
      st = this.#newScreen(e.info);
      e.screen = st;
    }
    const written = st;
    written.backlog += piece.bytes;
    written.screen.write(piece.data, () => {
      written.backlog -= piece.bytes;
    });
    for (const v of e.viewers.values()) this.#deliver(e, v, piece);
  }

  #deliver(e: Entry, v: Viewer, piece: Piece): void {
    if (v.state === "syncing") {
      v.waiting.push(piece);
      return;
    }
    if (v.state === "behind") return;
    if (v.inflight > (this.#options.behindBytes ?? 1024 * 1024)) {
      v.state = "behind";
      return;
    }
    v.inflight += piece.bytes;
    v.sink
      .send(P.TERMINAL_NOTIFICATIONS.output, {
        terminalId: e.info.terminalId,
        seq: piece.seq,
        data: piece.data,
      })
      .catch(() => {})
      .finally(() => {
        v.inflight -= piece.bytes;
        this.#drained(e, v);
      });
  }

  #drained(e: Entry, v: Viewer): void {
    if (v.state === "behind" && v.inflight === 0 && v.resetting === 0) void this.#reset(e, v);
  }

  async #reset(e: Entry, v: Viewer): Promise<void> {
    if (e.viewers.get(v.sink.id) !== v || e.gone) return;
    this.#flush(e);
    const seq = e.seq;
    [v.state, v.waiting] = ["syncing", []];
    const screen = await e.screen.screen.snapshot();
    if (e.viewers.get(v.sink.id) !== v) return;
    v.resetting++;
    const resetMsg = {
      terminalId: e.info.terminalId,
      seq,
      screen,
      cols: e.info.cols,
      rows: e.info.rows,
    };
    void v.sink
      .send(P.TERMINAL_NOTIFICATIONS.reset, resetMsg)
      .catch(() => {})
      .finally(() => {
        v.resetting--;
        this.#drained(e, v);
      });
    const waiting = v.waiting;
    [v.state, v.waiting] = ["live", []];
    for (const piece of waiting) this.#deliver(e, v, piece);
  }

  #onExit(e: Entry, code: number | null): void {
    this.#flush(e);
    [e.info.status, e.info.exitCode] = ["exited", code];
    this.#log.info("terminal_exited", { terminal: e.info.terminalId });
    if (!e.gone) this.#changed(e.info.sessionId);
  }

  #close(e: Entry): Promise<void> {
    if (e.closing) return e.closing;
    e.gone = true;
    e.viewers.clear();
    this.#changed(e.info.sessionId);
    e.closing = (async () => {
      const { terminalId, sessionId } = e.info;
      const shell = e.pty.pid;
      const procs = new Set(await e.pty.processes());
      if (e.info.status !== "exited") procs.add(shell);
      for (const pid of procs) signal(pid, "SIGHUP");
      const grace = this.#options.killGraceMs ?? 2000;
      const ended = await Promise.race([
        e.pty.exited.then(() => true),
        Bun.sleep(grace).then(() => false),
      ]);
      if (!ended) {
        signal(-shell, "SIGKILL");
        await Promise.race([e.pty.exited, Bun.sleep(grace)]);
      }
      e.pty.hangup();
      if (e.timer !== undefined) clearTimeout(e.timer);
      e.screen.screen.dispose();
      this.#terminals.delete(terminalId);
      this.#log.info("terminal_closed", { session: sessionId, terminal: terminalId });
    })();
    return e.closing;
  }

  #changed = (sid: string): void => this.#options.onChanged(sid, this.list(sid));
}
