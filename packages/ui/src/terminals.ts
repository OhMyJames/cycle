import type { TerminalInfo } from "./api.ts";
import { isTab, type PanelTabId, type PanelTabKind } from "./side-panel.ts";

export const terminalTab = (terminalId: string): PanelTabId => `terminal:${terminalId}`;

export const terminalOfTab = (tab: string): string | undefined =>
  tab.startsWith("terminal:") ? tab.slice("terminal:".length) : undefined;

export type TerminalTab = TerminalInfo & { ended?: true };

export const mergeTerminals = (
  known: readonly TerminalTab[] | undefined,
  told: readonly TerminalInfo[],
  gone: "kept" | "dropped",
): TerminalTab[] => {
  const ids = new Set(told.map((t) => t.terminalId));
  const ended =
    gone === "kept"
      ? (known ?? [])
          .filter((t) => !ids.has(t.terminalId))
          .map((t): TerminalTab => ({ ...t, ended: true }))
      : (known ?? []).filter((t) => t.ended === true && !ids.has(t.terminalId));
  return [...told, ...ended];
};

export const neighbourOf = (
  tabs: readonly PanelTabId[],
  gone: PanelTabId,
): PanelTabId | undefined => {
  const at = tabs.indexOf(gone);
  const rest = tabs.filter((t) => t !== gone);
  if (rest.length === 0) return undefined;
  return at <= 0 ? rest[0] : rest[Math.min(at - 1, rest.length - 1)];
};

export const tabLabels = (terminals: readonly TerminalInfo[]): string[] => {
  const seen = new Map<string, number>();
  return terminals.map(({ title }) => {
    const n = (seen.get(title) ?? 0) + 1;
    seen.set(title, n);
    return n === 1 ? title : `${title} ${n}`;
  });
};

export const terminalCount = (n: number): "none" | "one" | "few" | "many" =>
  n <= 0 ? "none" : n === 1 ? "one" : n <= 3 ? "few" : "many";

export const tabKind = (tab: PanelTabId): PanelTabKind | "terminal" =>
  isTab(tab) ? tab : "terminal";

const INPUT_PIECE = 16 * 1024;

export const inputPieces = (data: string, size = INPUT_PIECE): string[] => {
  const pieces: string[] = [];
  let at = 0;
  while (at < data.length) {
    let end = Math.min(at + size, data.length);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && last >= 0xd800 && last <= 0xdbff) end += end - 1 > at ? -1 : 1;
    pieces.push(data.slice(at, end));
    at = end;
  }
  return pieces;
};

export const HELD_LIMIT = 8 * 1024 * 1024;

export class TerminalFeed {
  #seq: number | undefined;
  #held: { seq: number; data: string }[] = [];
  #heldBytes = 0;
  readonly #write: (data: string) => void;
  readonly #redraw: (screen: string, cols: number, rows: number) => void;

  constructor(
    write: (data: string) => void,
    redraw: (screen: string, cols: number, rows: number) => void,
  ) {
    this.#write = write;
    this.#redraw = redraw;
  }

  wait(): void {
    this.#seq = undefined;
  }

  get waiting(): boolean {
    return this.#seq === undefined;
  }

  output(seq: number, data: string): void {
    if (this.#seq === undefined) {
      this.#held.push({ seq, data });
      this.#heldBytes += data.length;
      while (this.#heldBytes > HELD_LIMIT && this.#held.length > 1) {
        this.#heldBytes -= this.#held.shift()?.data.length ?? 0;
      }
      return;
    }
    if (seq <= this.#seq) return;
    this.#seq = seq;
    this.#write(data);
  }

  screen(seq: number, screen: string, cols: number, rows: number): void {
    if (this.#seq !== undefined && seq < this.#seq) return;
    this.#seq = seq;
    this.#redraw(screen, cols, rows);
    const held = this.#held;
    this.#held = [];
    this.#heldBytes = 0;
    for (const piece of held) this.output(piece.seq, piece.data);
  }
}
