import type { AppEvent, CycleBridge, TerminalAttached } from "../api.ts";
import { mergeTerminals, neighbourOf, terminalCount, terminalTab } from "../terminals.ts";
import { messageOf, RequestGate, type StoreKit } from "./core.ts";
import { viewKey } from "./state.ts";

export type TerminalScreen = {
  output: (seq: number, data: string) => void;
  screen: (seq: number, screen: string, cols: number, rows: number) => void;
};

export class TerminalsSlice {
  readonly #kit: StoreKit;
  readonly #screens = new Map<string, TerminalScreen>();
  readonly #gate = new RequestGate();
  constructor(kit: StoreKit) {
    this.#kit = kit;
  }

  onEvent(e: AppEvent & { type: "terminals" | "terminal-output" | "terminal-reset" }): void {
    if (e.type === "terminal-output") {
      this.#screens.get(`${e.locationId}:${e.terminalId}`)?.output(e.seq, e.data);
      return;
    }
    if (e.type === "terminal-reset") {
      this.#screens.get(`${e.locationId}:${e.terminalId}`)?.screen(e.seq, e.screen, e.cols, e.rows);
      return;
    }
    const key = viewKey(e.locationId, e.sessionId);
    const gone = this.#gate.busy(e.locationId) ? "kept" : "dropped";
    this.#kit.set((s) => ({
      terminals: { ...s.terminals, [key]: mergeTerminals(s.terminals[key], e.terminals, gone) },
    }));
  }

  load = async (loc: string, sid: string): Promise<void> => {
    if (this.#kit.state().terminals[viewKey(loc, sid)] === undefined)
      await this.#list(loc, sid, "dropped");
  };

  async relist(loc: string): Promise<void> {
    const prefix = `${loc}:`;
    const sessions = Object.keys(this.#kit.state().terminals)
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length));
    if (sessions.length === 0) return;
    const round = this.#gate.bump(loc);
    this.#gate.mark(loc, true);
    try {
      await Promise.all(sessions.map((s) => this.#list(loc, s, "kept")));
    } finally {
      if (this.#gate.current(loc, round)) this.#gate.mark(loc, false);
    }
  }

  async #list(loc: string, sid: string, gone: "kept" | "dropped"): Promise<void> {
    if (this.#kit.state().status[loc]?.capabilities?.terminal !== true) return;
    const key = viewKey(loc, sid);
    try {
      const told = await this.#kit.bridge.listTerminals(loc, sid);
      this.#kit.set((s) => ({
        terminals: { ...s.terminals, [key]: mergeTerminals(s.terminals[key], told, gone) },
      }));
    } catch {}
  }

  #running = (key: string) =>
    terminalCount(this.#kit.state().terminals[key]?.filter((t) => t.ended !== true).length ?? 0);

  create = async (
    loc: string,
    sid: string,
    size: { cols: number; rows: number },
    via: "header" | "tab_strip" | "action",
    actionId?: string,
  ): Promise<TerminalAttached | undefined> => {
    const { bridge, set, track, sidePanels } = this.#kit;
    let made: Awaited<ReturnType<CycleBridge["createTerminal"]>>;
    try {
      made =
        actionId === undefined
          ? await bridge.createTerminal(loc, sid, size.cols, size.rows)
          : await bridge.createTerminal(loc, sid, size.cols, size.rows, actionId);
    } catch (error) {
      made = { problem: "failed", message: messageOf(error) };
    }
    if ("problem" in made) {
      const { problem: p, message } = made;
      set({
        error:
          p === "failed" && message !== undefined
            ? message
            : { key: `terminal.problem.${p === "failed" ? "other" : p}` },
      });
      track("terminal_open_failed", {
        reason: p === "limit" || p === "archived" || p === "cwd_missing" ? p : "other",
      });
      return undefined;
    }
    const key = viewKey(loc, sid);
    this.detach(loc, made.terminal.terminalId);
    set((s) => {
      const known = s.terminals[key] ?? [];
      const has = known.some((t) => t.terminalId === made.terminal.terminalId);
      return { terminals: { ...s.terminals, [key]: has ? known : [...known, made.terminal] } };
    });
    sidePanels.show(key, terminalTab(made.terminal.terminalId));
    track("terminal_opened", { via, count: this.#running(key) });
    return made;
  };

  close = async (loc: string, sid: string, terminalId: string): Promise<void> => {
    const { bridge, set, track, sidePanels } = this.#kit;
    const key = viewKey(loc, sid);
    const known = this.#kit.state().terminals[key] ?? [];
    const was = known.find((t) => t.terminalId === terminalId);
    const panel = sidePanels.get(key);
    const tab = terminalTab(terminalId);
    if (panel.active === tab) {
      const next = neighbourOf(
        [...panel.tabs, ...known.map((t) => terminalTab(t.terminalId))],
        tab,
      );
      if (next !== undefined) sidePanels.show(key, next);
    }
    set((s) => ({
      terminals: {
        ...s.terminals,
        [key]: (s.terminals[key] ?? []).filter((t) => t.terminalId !== terminalId),
      },
    }));
    if (was === undefined) return;
    track("terminal_closed", {
      state: was.ended === true ? "ended" : was.status,
      count: this.#running(key),
    });
    if (was.ended === true) return;
    try {
      await bridge.closeTerminal(loc, terminalId);
    } catch (error) {
      set({ error: messageOf(error) });
      await this.#list(loc, sid, "dropped");
    }
  };

  show = (loc: string, terminalId: string, screen: TerminalScreen): (() => void) => {
    const id = `${loc}:${terminalId}`;
    this.#screens.set(id, screen);
    return () => {
      if (this.#screens.get(id) === screen) this.#screens.delete(id);
    };
  };
  attach = (loc: string, id: string): Promise<TerminalAttached> =>
    this.#kit.bridge.attachTerminal(loc, id);
  detach = (loc: string, id: string): void => {
    void this.#kit.bridge.detachTerminal(loc, id).catch(() => undefined);
  };
  input = (loc: string, id: string, data: string): Promise<void> =>
    this.#kit.bridge.terminalInput(loc, id, data);
  resize = (loc: string, id: string, cols: number, rows: number): Promise<void> =>
    this.#kit.bridge.resizeTerminal(loc, id, cols, rows);
}
