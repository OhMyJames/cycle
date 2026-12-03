import { type RefObject, useLayoutEffect, useSyncExternalStore } from "react";

const seen = new Map<string, Set<symbol>>();
const listeners = new Set<() => void>();

const set = (id: string, who: symbol, on: boolean) => {
  const by = seen.get(id);
  if ((by?.has(who) ?? false) === on) return;
  if (on) seen.set(id, (by ?? new Set()).add(who));
  else {
    by?.delete(who);
    if (by?.size === 0) seen.delete(id);
  }
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useReportInView(id: string, ref: RefObject<Element | null>, wanted: boolean): void {
  useLayoutEffect(() => {
    const card = ref.current;
    if (!wanted || card === null) return;
    const head = card.querySelector(":scope > button") ?? card;
    const who = Symbol(id);
    const box = head.getBoundingClientRect();
    set(
      id,
      who,
      box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight,
    );
    const observer = new IntersectionObserver(
      (entries) => {
        const last = entries.at(-1);
        if (last !== undefined) set(id, who, last.isIntersecting);
      },
      { threshold: 0.6 },
    );
    observer.observe(head);
    return () => {
      observer.disconnect();
      set(id, who, false);
    };
  }, [id, ref, wanted]);
}

export function useAllInView(ids: readonly (string | undefined)[]): boolean {
  return useSyncExternalStore(
    subscribe,
    () => ids.length > 0 && ids.every((id) => id !== undefined && seen.has(id)),
    () => false,
  );
}
