import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Rectangle = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};
export type WindowFrame = {
  readonly bounds: Rectangle;
  readonly maximized: boolean;
  readonly fullScreen: boolean;
};
export const DEFAULT_SIZE = { width: 1200, height: 800 } as const;
export const MIN_SIZE = { width: 720, height: 480 } as const;
export const SAVE_DELAY_MS = 500;
const GRAB = 100;

const isRect = (v: unknown): v is Rectangle =>
  typeof v === "object" &&
  v !== null &&
  ["x", "y", "width", "height"].every((k) => Number.isFinite(Reflect.get(v, k))) &&
  Reflect.get(v, "width") > 0 &&
  Reflect.get(v, "height") > 0;

export const defaultBounds = (a: Rectangle): Rectangle => {
  const [width, height] = [
    Math.min(DEFAULT_SIZE.width, Math.max(a.width, 0)),
    Math.min(DEFAULT_SIZE.height, Math.max(a.height, 0)),
  ];
  return width <= 0 || height <= 0
    ? { x: 0, y: 0, ...DEFAULT_SIZE }
    : {
        x: Math.round(a.x + (a.width - width) / 2),
        y: Math.round(a.y + (a.height - height) / 2),
        width,
        height,
      };
};

const clamp = (v: number, s: number, room: number) =>
  Math.round(Math.min(Math.max(v, s), s + Math.max(room, 0)));
const overlap = (s: number, sz: number, as: number, asz: number) =>
  Math.min(s + sz, as + asz) - Math.max(s, as);

export const restoredFrame = (
  saved: unknown,
  workAreas: readonly Rectangle[],
  primary: Rectangle,
): WindowFrame => {
  const v = typeof saved === "object" && saved !== null ? saved : {};
  const [maximized, fullScreen, b] = [
    Reflect.get(v, "maximized") === true,
    Reflect.get(v, "fullScreen") === true,
    Reflect.get(v, "bounds"),
  ];
  const area = isRect(b)
    ? workAreas.find(
        (c) =>
          overlap(b.x, b.width, c.x, c.width) >= GRAB &&
          overlap(b.y, b.height, c.y, c.height) >= GRAB,
      )
    : undefined;
  if (!isRect(b) || !area) return { bounds: defaultBounds(primary), maximized, fullScreen };
  const [width, height] = [
    Math.round(Math.min(Math.max(b.width, MIN_SIZE.width), area.width)),
    Math.round(Math.min(Math.max(b.height, MIN_SIZE.height), area.height)),
  ];
  return {
    bounds: {
      x: clamp(b.x, area.x, area.width - width),
      y: clamp(b.y, area.y, area.height - height),
      width,
      height,
    },
    maximized,
    fullScreen,
  };
};

export type FrameStore = { load(): unknown; save(frame: WindowFrame): void };
export const fileFrameStore = (path: string): FrameStore => ({
  load() {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as unknown;
    } catch {
      return undefined;
    }
  },
  save(frame) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(frame, null, 2)}\n`);
      renameSync(tmp, path);
    } catch {}
  },
});

export const keepFrame = (o: {
  current: () => WindowFrame | undefined;
  store: FrameStore;
  delayMs?: number;
}) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    clearTimeout(timer);
    timer = undefined;
    const f = o.current();
    if (f) o.store.save(f);
  };
  return {
    changed() {
      clearTimeout(timer);
      timer = setTimeout(save, o.delayMs ?? SAVE_DELAY_MS);
    },
    closing: save,
  };
};
