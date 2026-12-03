import { useEffect, useLayoutEffect, useRef } from "react";
import { mount, paint, unmount } from "./paint.ts";
import { prefersReducedMotion, subscribeReducedMotion } from "./reduced-motion.ts";
import { type LoaderEnv, type Runner, runLoader } from "./runner.ts";
import type { LoaderState } from "./scenes.ts";
import { useHeldState } from "./use-held-state.ts";

function browserEnv(element: Element): LoaderEnv {
  let seen = true;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const callback of listeners) callback();
  };
  const observer =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver((entries) => {
          const entry = entries.at(-1);
          if (entry === undefined || entry.isIntersecting === seen) return;
          seen = entry.isIntersecting;
          notify();
        })
      : undefined;
  return {
    now: () => performance.now(),
    request: (callback) => requestAnimationFrame(callback),
    cancel: (id) => cancelAnimationFrame(id),
    hidden: () => document.hidden || !seen,
    onVisibility: (callback) => {
      if (listeners.size === 0) {
        observer?.observe(element);
        document.addEventListener("visibilitychange", notify);
      }
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
        if (listeners.size > 0) return;
        observer?.disconnect();
        document.removeEventListener("visibilitychange", notify);
      };
    },
    reducedMotion: prefersReducedMotion,
    onReducedMotion: subscribeReducedMotion,
  };
}

export function MorphLoader({ state }: { state: LoaderState }) {
  const shown = useHeldState(state);
  const svg = useRef<SVGSVGElement>(null);
  const runner = useRef<Runner | undefined>(undefined);
  const first = useRef(shown);

  useLayoutEffect(() => {
    const element = svg.current;
    if (element === null) return undefined;
    const canvas = mount(element);
    const run = runLoader(browserEnv(element), first.current, {
      paint: (frame) => paint(canvas, frame),
      animating: (on) => {
        element.dataset.animating = String(on);
      },
    });
    runner.current = run;
    return () => {
      run.dispose();
      runner.current = undefined;
      unmount(element);
    };
  }, []);

  useEffect(() => {
    runner.current?.setState(shown);
  }, [shown]);

  return (
    <span aria-hidden="true" data-slot="morph-loader" data-state={shown}>
      <svg ref={svg} viewBox="0 0 100 100" />
    </span>
  );
}
