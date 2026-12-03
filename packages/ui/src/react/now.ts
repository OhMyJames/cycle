import { useSyncExternalStore } from "react";

const TICK_MS = 30_000;

const clock = (tickMs: number) => {
  const listeners = new Set<() => void>();
  let now = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    now = Date.now();
    timer ??= setInterval(() => {
      now = Date.now();
      for (const each of [...listeners]) each();
    }, tickMs);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
  };
  return { subscribe, read: (): number => now };
};

const minutes = clock(TICK_MS);

export const useNow = (): number =>
  useSyncExternalStore(minutes.subscribe, minutes.read, minutes.read);

const seconds = clock(500);

export const useNowSeconds = (): number =>
  useSyncExternalStore(seconds.subscribe, seconds.read, seconds.read);
