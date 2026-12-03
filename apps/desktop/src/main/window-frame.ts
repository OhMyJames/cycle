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
const GRAB = 100;
export const SAVE_DELAY_MS = 500;

const isRectangle = (value: unknown): value is Rectangle =>
  typeof value === "object" &&
  value !== null &&
  ["x", "y", "width", "height"].every((key) => Number.isFinite(Reflect.get(value, key))) &&
  Reflect.get(value, "width") > 0 &&
  Reflect.get(value, "height") > 0;

export const defaultBounds = (workArea: Rectangle): Rectangle => {
  const width = Math.min(DEFAULT_SIZE.width, Math.max(workArea.width, 0));
  const height = Math.min(DEFAULT_SIZE.height, Math.max(workArea.height, 0));
  if (width <= 0 || height <= 0) return { x: 0, y: 0, ...DEFAULT_SIZE };
  return {
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + (workArea.height - height) / 2),
    width,
    height,
  };
};

const clamp = (value: number, start: number, room: number): number =>
  Math.round(Math.min(Math.max(value, start), start + Math.max(room, 0)));

const overlap = (start: number, size: number, areaStart: number, areaSize: number): number =>
  Math.min(start + size, areaStart + areaSize) - Math.max(start, areaStart);

export const restoredFrame = (
  saved: unknown,
  workAreas: readonly Rectangle[],
  primary: Rectangle,
): WindowFrame => {
  const value = typeof saved === "object" && saved !== null ? saved : {};
  const maximized = Reflect.get(value, "maximized") === true;
  const fullScreen = Reflect.get(value, "fullScreen") === true;
  const bounds = Reflect.get(value, "bounds");
  const area = isRectangle(bounds)
    ? workAreas.find(
        (candidate) =>
          overlap(bounds.x, bounds.width, candidate.x, candidate.width) >= GRAB &&
          overlap(bounds.y, bounds.height, candidate.y, candidate.height) >= GRAB,
      )
    : undefined;
  if (!isRectangle(bounds) || area === undefined) {
    return { bounds: defaultBounds(primary), maximized, fullScreen };
  }
  const width = Math.round(Math.min(Math.max(bounds.width, MIN_SIZE.width), area.width));
  const height = Math.round(Math.min(Math.max(bounds.height, MIN_SIZE.height), area.height));
  return {
    bounds: {
      x: clamp(bounds.x, area.x, area.width - width),
      y: clamp(bounds.y, area.y, area.height - height),
      width,
      height,
    },
    maximized,
    fullScreen,
  };
};

export type FrameStore = {
  load(): unknown;
  save(frame: WindowFrame): void;
};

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
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(frame, null, 2)}\n`);
      renameSync(temporary, path);
    } catch {}
  },
});

export const keepFrame = (options: {
  current: () => WindowFrame | undefined;
  store: FrameStore;
  delayMs?: number;
}): { changed: () => void; closing: () => void } => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    clearTimeout(timer);
    timer = undefined;
    const frame = options.current();
    if (frame !== undefined) options.store.save(frame);
  };
  return {
    changed() {
      clearTimeout(timer);
      timer = setTimeout(save, options.delayMs ?? SAVE_DELAY_MS);
    },
    closing() {
      save();
    },
  };
};
