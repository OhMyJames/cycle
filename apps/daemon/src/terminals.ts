import { dlopen, FFIType } from "bun:ffi";
import { accessSync, constants, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename } from "node:path";
import {
  CycleErrorCode,
  TERMINAL_LIMITS,
  TERMINAL_NOTIFICATIONS,
  type TerminalAttached,
  type TerminalInfo,
} from "@cycle/protocol";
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
  onChanged: (sessionId: string, terminals: TerminalInfo[]) => void;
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
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const allowed = allow.some((pattern) =>
      pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern,
    );
    if (allowed) env[name] = value;
  }
  env.HOME ??= homedir();
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.CLICOLOR ??= "1";
  if (
    platform === "darwin" &&
    env.LANG === undefined &&
    env.LC_ALL === undefined &&
    env.LC_CTYPE === undefined
  )
    env.LANG = "en_US.UTF-8";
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
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 1);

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
  if (getsid === null) return undefined;
  const sid = getsid(pid);
  return sid < 0 ? undefined : sid;
};

const sessionMembers = async (sid: number): Promise<number[]> => {
  if (process.platform === "linux") return pidsOf(await ps(["-s", String(sid), "-o", "pid="]));
  if (process.platform !== "darwin") return [];
  return pidsOf(await ps(["-x", "-o", "pid="])).filter((pid) => sessionOf(pid) === sid);
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

export const bunPtySpawn: PtySpawn = (options) => {
  const proc = Bun.spawn(options.argv, {
    cwd: options.cwd,
    env: options.env,
    terminal: {
      cols: options.cols,
      rows: options.rows,
      data: (_terminal, data) => options.onData(data),
    },
  });
  const terminal = proc.terminal;
  if (terminal === undefined) throw new Error("no pseudo-terminal");
  const device = ps(["-o", "tty=", "-p", String(proc.pid)]).then((out) => {
    const name = out.trim();
    return name === "" || name.startsWith("?") ? undefined : name;
  });
  return {
    pid: proc.pid,
    write: (data) => {
      if (!terminal.closed) terminal.write(data);
    },
    resize: (cols, rows) => {
      if (!terminal.closed) terminal.resize(cols, rows);
    },
    processes: async () => {
      if (terminal.closed) return [];
      const name = await device;
      const on = name === undefined ? [] : pidsOf(await ps(["-t", name, "-o", "pid="]));
      const reaped = proc.exitCode !== null || proc.signalCode !== null;
      const ours = () => !reaped || !alive(proc.pid);
      if (!ours()) return on;
      const members = await sessionMembers(proc.pid);
      if (!ours()) return on;
      return [...new Set([...on, ...members])];
    },
    hangup: () => {
      if (!terminal.closed) terminal.close();
    },
    exited: proc.exited.then((code) => (proc.signalCode !== null ? null : code)),
  };
};

export const xtermScreen: ScreenFactory = ({ cols, rows, scrollback }) => {
  const term = new Headless({ cols, rows, scrollback, allowProposedApi: true });
  const serializer = new SerializeAddon();
  term.loadAddon(serializer as never);
  return {
    write: (data, parsed) => term.write(data, parsed),
    snapshot: () => new Promise((resolve) => term.write("", () => resolve(serializer.serialize()))),
    resize: (c, r) => term.resize(c, r),
    onTitle: (listener) => {
      term.onTitleChange(listener);
    },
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
  info: TerminalInfo;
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

const notFound = (terminalId: string) =>
  new RpcError(RESOURCE_NOT_FOUND, "Terminal not found", { terminalId });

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
    for (const entry of this.#terminals.values()) {
      if (entry.gone || entry.info.status !== "running") continue;
      if (entry.action) return true;
      const pids = await entry.pty.processes().catch(() => []);
      if (pids.some((pid) => pid !== entry.pty.pid)) return true;
    }
    return false;
  }

  list(sessionId: string): TerminalInfo[] {
    return [...this.#terminals.values()]
      .filter((entry) => entry.info.sessionId === sessionId && !entry.gone)
      .map((entry) => ({ ...entry.info }));
  }

  async create(
    sessionId: string,
    cwd: string,
    cols: number,
    rows: number,
    sink: TerminalSink,
    run: { env?: Record<string, string>; command?: { title: string; script: string } } = {},
  ): Promise<TerminalAttached> {
    if (this.#stopped)
      throw new RpcError(INVALID_PARAMS, "The daemon is stopping", {
        sessionId,
        reason: "daemon_stopping",
      });
    const ofSession = [...this.#terminals.values()].filter((e) => e.info.sessionId === sessionId);
    if (ofSession.length >= this.#options.maxPerSession)
      throw new RpcError(
        CycleErrorCode.TerminalLimit,
        "This session has as many terminals as it may",
        { sessionId, limit: this.#options.maxPerSession },
      );
    if (this.#terminals.size >= this.#options.max)
      throw new RpcError(
        CycleErrorCode.TerminalLimit,
        "The daemon has as many terminals as it may",
        {
          sessionId,
          limit: this.#options.max,
        },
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
      pty = this.#spawn({
        argv:
          run.command !== undefined
            ? [this.#options.shell, "-l", "-c", run.command.script]
            : [this.#options.shell, "-l"],
        cwd,
        env: { ...this.#env, ...(run.env ?? {}) },
        cols,
        rows,
        onData: (data) => (entry ? this.#onData(entry, data) : early.push(data)),
      });
    } catch (error) {
      this.#log.warn("terminal_spawn_failed", { session: sessionId });
      throw new RpcError(INVALID_PARAMS, "The shell could not be started", {
        sessionId,
        reason: "spawn_failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    const info: TerminalInfo = {
      terminalId,
      sessionId,
      title: run.command?.title ?? basename(this.#options.shell),
      cols,
      rows,
      status: "running",
    };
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
    for (const data of early) this.#onData(created, data);
    this.#terminals.set(terminalId, created);
    this.#log.info("terminal_opened", { session: sessionId, terminal: terminalId });
    void pty.exited.then((code) => this.#onExit(created, code));
    this.#changed(sessionId);
    return this.#attach(created, sink);
  }

  attach(terminalId: string, sink: TerminalSink): Promise<TerminalAttached> {
    return this.#attach(this.#entry(terminalId), sink);
  }

  detach(terminalId: string, sinkId: string): void {
    this.#entry(terminalId).viewers.delete(sinkId);
  }

  detachAll(sinkId: string): void {
    for (const entry of this.#terminals.values()) entry.viewers.delete(sinkId);
  }

  input(terminalId: string, data: string): void {
    const entry = this.#entry(terminalId);
    if (Buffer.byteLength(data) > TERMINAL_LIMITS.input)
      throw new RpcError(INVALID_PARAMS, "Too much input at once", {
        terminalId,
        reason: "too_large",
      });
    if (entry.info.status === "exited")
      throw new RpcError(INVALID_PARAMS, "The terminal's shell has exited", {
        terminalId,
        reason: "exited",
      });
    entry.pty.write(data);
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const entry = this.#entry(terminalId);
    if (entry.info.cols === cols && entry.info.rows === rows) return;
    entry.info.cols = cols;
    entry.info.rows = rows;
    if (entry.info.status === "running") entry.pty.resize(cols, rows);
    entry.screen.screen.resize(cols, rows);
    this.#changed(entry.info.sessionId);
  }

  close(terminalId: string): Promise<void> {
    return this.#close(this.#entry(terminalId));
  }

  closeSession(sessionId: string): Promise<void> {
    const entries = [...this.#terminals.values()].filter((e) => e.info.sessionId === sessionId);
    return Promise.all(entries.map((entry) => this.#close(entry))).then(() => {});
  }

  closeAll(): Promise<void> {
    this.#stopped = true;
    return Promise.all([...this.#terminals.values()].map((entry) => this.#close(entry))).then(
      () => {},
    );
  }

  get size(): number {
    return this.#terminals.size;
  }

  #entry(terminalId: string): Entry {
    const entry = this.#terminals.get(terminalId);
    if (entry === undefined || entry.gone) throw notFound(terminalId);
    return entry;
  }

  #newScreen(info: TerminalInfo): ScreenState {
    const screen = this.#screen({
      cols: info.cols,
      rows: info.rows,
      scrollback: this.#options.scrollback,
    });
    const state: ScreenState = { screen, backlog: 0 };
    screen.onTitle((title) => {
      const entry = this.#terminals.get(info.terminalId);
      const next = title.slice(0, 200);
      if (entry?.screen !== state || entry.gone || info.title === next) return;
      info.title = next;
      this.#changed(info.sessionId);
    });
    return state;
  }

  async #attach(entry: Entry, sink: TerminalSink): Promise<TerminalAttached> {
    this.#flush(entry);
    const seq = entry.seq;
    entry.viewers.set(sink.id, { sink, inflight: 0, resetting: 0, state: "live", waiting: [] });
    const screen = await entry.screen.screen.snapshot();
    return { terminal: { ...entry.info }, screen, seq };
  }

  #onData(entry: Entry, data: Uint8Array): void {
    const text = entry.decoder.decode(data, { stream: true });
    if (text.length === 0) return;
    entry.batch += text;
    entry.batchBytes += data.byteLength;
    if (entry.batchBytes >= (this.#options.batchBytes ?? 64 * 1024)) this.#flush(entry);
    else entry.timer ??= setTimeout(() => this.#flush(entry), this.#options.batchMs ?? 16);
  }

  #flush(entry: Entry): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.batch.length === 0) return;
    const piece: Piece = { seq: ++entry.seq, data: entry.batch, bytes: entry.batchBytes };
    entry.batch = "";
    entry.batchBytes = 0;
    let state = entry.screen;
    if (state.backlog + piece.bytes > (this.#options.screenBacklogBytes ?? 8 * 1024 * 1024)) {
      this.#log.warn("terminal_screen_restarted", { terminal: entry.info.terminalId });
      const old = state.screen;
      void old.snapshot().then(() => old.dispose());
      state = this.#newScreen(entry.info);
      entry.screen = state;
    }
    const written = state;
    written.backlog += piece.bytes;
    written.screen.write(piece.data, () => {
      written.backlog -= piece.bytes;
    });
    for (const viewer of entry.viewers.values()) this.#deliver(entry, viewer, piece);
  }

  #deliver(entry: Entry, viewer: Viewer, piece: Piece): void {
    if (viewer.state === "syncing") {
      viewer.waiting.push(piece);
      return;
    }
    if (viewer.state === "behind") return;
    if (viewer.inflight > (this.#options.behindBytes ?? 1024 * 1024)) {
      viewer.state = "behind";
      return;
    }
    viewer.inflight += piece.bytes;
    this.#send(viewer, TERMINAL_NOTIFICATIONS.output, {
      terminalId: entry.info.terminalId,
      seq: piece.seq,
      data: piece.data,
    }).finally(() => {
      viewer.inflight -= piece.bytes;
      this.#drained(entry, viewer);
    });
  }

  #send(viewer: Viewer, method: string, params: object): Promise<void> {
    return viewer.sink.send(method, params).catch(() => {});
  }

  #drained(entry: Entry, viewer: Viewer): void {
    if (viewer.state === "behind" && viewer.inflight === 0 && viewer.resetting === 0)
      void this.#reset(entry, viewer);
  }

  async #reset(entry: Entry, viewer: Viewer): Promise<void> {
    if (entry.viewers.get(viewer.sink.id) !== viewer || entry.gone) return;
    this.#flush(entry);
    const seq = entry.seq;
    viewer.state = "syncing";
    viewer.waiting = [];
    const screen = await entry.screen.screen.snapshot();
    if (entry.viewers.get(viewer.sink.id) !== viewer) return;
    viewer.resetting++;
    void this.#send(viewer, TERMINAL_NOTIFICATIONS.reset, {
      terminalId: entry.info.terminalId,
      seq,
      screen,
      cols: entry.info.cols,
      rows: entry.info.rows,
    }).finally(() => {
      viewer.resetting--;
      this.#drained(entry, viewer);
    });
    viewer.state = "live";
    const waiting = viewer.waiting;
    viewer.waiting = [];
    for (const piece of waiting) this.#deliver(entry, viewer, piece);
  }

  #onExit(entry: Entry, code: number | null): void {
    this.#flush(entry);
    entry.info.status = "exited";
    entry.info.exitCode = code;
    this.#log.info("terminal_exited", { terminal: entry.info.terminalId });
    if (!entry.gone) this.#changed(entry.info.sessionId);
  }

  #close(entry: Entry): Promise<void> {
    if (entry.closing !== undefined) return entry.closing;
    entry.gone = true;
    entry.viewers.clear();
    this.#changed(entry.info.sessionId);
    entry.closing = (async () => {
      const { terminalId, sessionId } = entry.info;
      const shell = entry.pty.pid;
      const processes = new Set(await entry.pty.processes());
      if (entry.info.status !== "exited") processes.add(shell);
      for (const pid of processes) signal(pid, "SIGHUP");
      const grace = this.#options.killGraceMs ?? 2000;
      const ended = await Promise.race([
        entry.pty.exited.then(() => true),
        Bun.sleep(grace).then(() => false),
      ]);
      if (!ended) {
        signal(-shell, "SIGKILL");
        await Promise.race([entry.pty.exited, Bun.sleep(grace)]);
      }
      entry.pty.hangup();
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      entry.screen.screen.dispose();
      this.#terminals.delete(terminalId);
      this.#log.info("terminal_closed", { session: sessionId, terminal: terminalId });
    })();
    return entry.closing;
  }

  #changed(sessionId: string): void {
    this.#options.onChanged(sessionId, this.list(sessionId));
  }
}
