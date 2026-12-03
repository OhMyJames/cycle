import { clamp, type Dot, easeOut, lerp } from "./sample.ts";
import { CENTER, DOTS, type LoaderState, SCENES, SLOTS, STATES } from "./scenes.ts";

export interface Recipe {
  dur: number;
  split: boolean;
  merge: boolean;
  coreIn: boolean;
  coreOut: boolean;
  home: boolean;
}

export function recipe(from: LoaderState, to: LoaderState): Recipe {
  const a = SCENES[STATES[from].scene];
  const b = SCENES[STATES[to].scene];
  const split = b.chains.length > a.chains.length;
  const merge = b.chains.length < a.chains.length;
  const home = to === "done";
  let dur = 900;
  if (split || merge) dur = 1100;
  if (home) dur = 1200;
  if (from === "done") dur = 1000;
  return {
    dur,
    split,
    merge,
    coreIn: a.core === 0 && b.core !== 0,
    coreOut: a.core !== 0 && b.core === 0,
    home,
  };
}

export function delayOf(rc: Recipe, slot: number, i: number): number {
  const chainGap = rc.split || rc.merge || rc.home ? 0.16 : 0.06;
  return i * 0.035 + slot * chainGap;
}

export const MAX_DELAY = (DOTS - 1) * 0.035 + (SLOTS - 1) * 0.16;

export function mixDot(a: Dot, b: Dot, w: number): Dot {
  const ra = Math.hypot(a.x - CENTER, a.y - CENTER);
  const rb = Math.hypot(b.x - CENTER, b.y - CENTER);
  const aa = Math.atan2(a.y - CENTER, a.x - CENTER);
  const ab = Math.atan2(b.y - CENTER, b.x - CENTER);
  const turn = ((((ab - aa + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI;
  const angle = aa + turn * w;
  const radius = lerp(ra, rb, w) * (1 - 0.12 * Math.sin(Math.PI * w));
  let wo = w;
  if (a.o === 0 && b.o > 0) wo = easeOut(clamp(w * 1.6));
  if (b.o === 0 && a.o > 0) wo = w ** 3;
  return {
    x: CENTER + radius * Math.cos(angle),
    y: CENTER + radius * Math.sin(angle),
    r: lerp(a.r, b.r, w),
    o: lerp(a.o, b.o, wo),
    z: lerp(a.z, b.z, w),
  };
}
