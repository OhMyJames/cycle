import { Engine, type Frame } from "./engine.ts";
import type { LoaderState } from "./scenes.ts";

export interface LoaderEnv {
  now(): number;
  request(callback: (time: number) => void): number;
  cancel(id: number): void;
  hidden(): boolean;
  onVisibility(callback: () => void): () => void;
  reducedMotion(): boolean;
  onReducedMotion(callback: () => void): () => void;
}

export interface LoaderOutput {
  paint(frame: Frame): void;
  animating(on: boolean): void;
}

export interface Runner {
  setState(next: LoaderState): void;
  dispose(): void;
}

export function runLoader(env: LoaderEnv, initial: LoaderState, out: LoaderOutput): Runner {
  const engine = new Engine(initial, env.now(), env.reducedMotion());
  let pending = 0;
  let disposed = false;
  let reported: boolean | undefined;

  const tick = (time: number): void => {
    pending = 0;
    out.paint(engine.step(time));
    schedule();
  };
  const schedule = (): void => {
    const want = !disposed && !engine.idle && !env.hidden();
    if (want && pending === 0) pending = env.request(tick);
    if (!want && pending !== 0) {
      env.cancel(pending);
      pending = 0;
    }
    const on = pending !== 0;
    if (reported !== on) {
      reported = on;
      out.animating(on);
    }
  };

  const changed = (): void => {
    if (!disposed && engine.idle) out.paint(engine.step(env.now()));
    schedule();
  };

  out.paint(engine.step(env.now()));
  schedule();
  const stopVisibility = env.onVisibility(schedule);
  const stopReduced = env.onReducedMotion(() => {
    engine.setReducedMotion(env.reducedMotion());
    changed();
  });

  return {
    setState(next) {
      engine.setState(next, env.now());
      changed();
    },
    dispose() {
      disposed = true;
      stopVisibility();
      stopReduced();
      schedule();
    },
  };
}
