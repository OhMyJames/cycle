import { at, clamp, type Dot, easeInOut, easeOut, lerp, sample } from "./sample.ts";
import {
  DOTS,
  type LoaderState,
  SCENE_NAMES,
  SCENES,
  type SceneName,
  SLOTS,
  STATES,
} from "./scenes.ts";
import { delayOf, MAX_DELAY, mixDot, type Recipe, recipe } from "./transition.ts";

export interface Frame {
  dots: readonly Dot[];
  core: number;
  guides: Readonly<Record<SceneName, number>>;
  scale: number;
  order: readonly number[];
}

interface Leaving {
  state: LoaderState;
  snapshot: readonly Dot[] | undefined;
  core: number;
  guides: Readonly<Record<SceneName, number>>;
}

const SETTLE_MS = 600;
export const CORE_INDEX = SLOTS * DOTS;
const NO_GUIDES: Readonly<Record<SceneName, number>> = {
  swim: 0,
  orbit: 0,
  figure8: 0,
  trefoil: 0,
  seam: 0,
};

export class Engine {
  state: LoaderState;
  private reduced: boolean;
  private leaving: Leaving | undefined;
  private recipe: Recipe | undefined;
  private startedAt = 0;
  private settledAt = -1;
  private last: number;
  private clocks: Record<SceneName, number> = {
    swim: 0,
    orbit: 0,
    figure8: 0,
    trefoil: 0,
    seam: 0,
  };
  private shown: readonly Dot[] | undefined;
  private shownCore = 0;
  private shownGuides: Readonly<Record<SceneName, number>> = NO_GUIDES;

  constructor(state: LoaderState, now: number, reducedMotion: boolean) {
    this.state = state;
    this.last = now;
    this.reduced = reducedMotion;
  }

  setReducedMotion(reduced: boolean): void {
    this.reduced = reduced;
    if (reduced) {
      this.leaving = undefined;
      this.settledAt = -1;
    }
  }

  setState(next: LoaderState, now: number): void {
    if (next === this.state) return;
    const mid = this.leaving !== undefined && this.shown !== undefined;
    this.leaving = {
      state: this.state,
      snapshot: mid ? [...(this.shown ?? [])] : undefined,
      core: this.shownCore,
      guides: this.shownGuides,
    };
    this.recipe = recipe(this.state, next);
    this.state = next;
    this.startedAt = now;
    if (this.reduced) this.leaving = undefined;
  }

  get idle(): boolean {
    return (
      this.leaving === undefined &&
      this.settledAt < 0 &&
      (this.reduced || STATES[this.state].freeze === true)
    );
  }

  private dotsOf(state: LoaderState): Dot[] {
    const look = STATES[state];
    const scene = SCENES[look.scene];
    const dots: Dot[] = [];
    for (let slot = 0; slot < SLOTS; slot++) {
      for (let i = 0; i < DOTS; i++)
        dots.push(
          sample(scene, this.clocks[look.scene], slot, i, this.reduced || look.freeze === true),
        );
    }
    return dots;
  }

  step(now: number): Frame {
    const look = STATES[this.state];
    const dt = Math.min(0.05, Math.max(0, (now - this.last) / 1000));
    this.last = now;
    for (const name of SCENE_NAMES) {
      let speed = 1;
      if (this.leaving !== undefined && STATES[this.leaving.state].scene === name)
        speed = STATES[this.leaving.state].speed;
      if (look.scene === name) speed = look.speed;
      this.clocks[name] += (dt * speed) / SCENES[name].dur;
    }

    let p = 1;
    if (this.leaving !== undefined && this.recipe !== undefined) {
      p = clamp((now - this.startedAt) / this.recipe.dur);
      if (p >= 1) {
        if (this.recipe.home && !this.reduced) this.settledAt = now;
        this.leaving = undefined;
      }
    }
    const rc = this.recipe;
    const from = p < 1 ? this.leaving : undefined;

    const target = this.dotsOf(this.state);
    const origin = from === undefined ? undefined : (from.snapshot ?? this.dotsOf(from.state));
    const dots = target.map((b, n) => {
      if (from === undefined || rc === undefined || origin === undefined) return b;
      const slot = Math.floor(n / DOTS);
      const w = easeInOut(clamp((p - delayOf(rc, slot, n % DOTS) * 0.9) / (1 - MAX_DELAY * 0.9)));
      return mixDot(at(origin, n), b, w);
    });
    this.shown = dots;

    const coreTarget = SCENES[look.scene].core;
    let core = coreTarget;
    if (from !== undefined && rc !== undefined) {
      const w = rc.coreIn
        ? easeOut(clamp((p - 0.45) / 0.55))
        : rc.coreOut
          ? easeInOut(clamp(p / 0.4))
          : p;
      core = lerp(from.core, coreTarget, w);
    }
    if (coreTarget !== 0 && !this.reduced)
      core *= 1 + 0.05 * (1 - Math.cos(2 * Math.PI * this.clocks.orbit));
    this.shownCore = core;

    const guides = { ...NO_GUIDES };
    for (const name of SCENE_NAMES) {
      const goal = look.scene === name ? SCENES[name].guideOp : 0;
      let v = goal;
      if (from !== undefined) {
        const before = from.guides[name];
        v =
          goal > before
            ? lerp(before, goal, clamp((p - 0.5) / 0.5))
            : lerp(before, goal, clamp(p / 0.4));
      }
      guides[name] = v;
    }
    this.shownGuides = guides;

    let scale = 1;
    if (this.settledAt >= 0) {
      const q = (now - this.settledAt) / SETTLE_MS;
      if (q < 1) scale = 1 + 0.06 * Math.sin(Math.PI * q);
      else this.settledAt = -1;
    }
    return { dots, core: Math.max(0, core), guides, scale, order: drawingOrder(dots) };
  }
}

function drawingOrder(dots: readonly Dot[]): number[] {
  const keys = dots.map((dot, n) => dot.z + (DOTS - (n % DOTS)) * 0.001);
  keys.push(0.0005);
  return keys
    .map((key, n) => ({ key, n }))
    .toSorted((a, b) => a.key - b.key)
    .map(({ n }) => n);
}
