import type { LoaderState } from "./scenes.ts";

export const HOLD_MS = 600;

export interface Shown {
  state: LoaderState;
  since: number;
}

const quiet = (state: LoaderState): boolean => state === "waiting" || state === "done";

export function settle(
  shown: Shown,
  target: LoaderState,
  now: number,
  hold: number = HOLD_MS,
): { shown: Shown; recheckIn: number | undefined } {
  if (target === shown.state) return { shown, recheckIn: undefined };
  const left = shown.since + hold - now;
  if (quiet(target) || quiet(shown.state) || left <= 0)
    return { shown: { state: target, since: now }, recheckIn: undefined };
  return { shown, recheckIn: left };
}

export interface HoldClock {
  now(): number;
  after(ms: number, callback: () => void): () => void;
}

export interface Hold {
  want(target: LoaderState): void;
  stop(): void;
}

export function holdState(
  clock: HoldClock,
  initial: LoaderState,
  onShow: (state: LoaderState) => void,
): Hold {
  let shown: Shown = { state: initial, since: clock.now() };
  let target = initial;
  let cancel: (() => void) | undefined;
  const look = (): void => {
    cancel?.();
    cancel = undefined;
    const next = settle(shown, target, clock.now());
    if (next.shown !== shown) {
      shown = next.shown;
      onShow(shown.state);
    }
    if (next.recheckIn !== undefined) cancel = clock.after(next.recheckIn, look);
  };
  return {
    want(next) {
      target = next;
      look();
    },
    stop() {
      cancel?.();
      cancel = undefined;
    },
  };
}
