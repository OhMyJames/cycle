import { isComposing } from "@ui-sdk/core";
import { Dialog, DialogBackdrop, DialogContent, DialogTitle } from "@ui-sdk/react/dialog";
import {
  type ComponentProps,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { ImageType } from "../attachments.ts";
import { useI18n } from "./i18n.tsx";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  MinusIcon,
  PlusIcon,
} from "./icons.tsx";
import { useOptionalAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";

export type LightboxImage = {
  src: string;
  type: ImageType;
  data: string;
  name: string;
  alt: string;
};

const IconBtn = ({
  tip,
  side,
  slot = "lightbox-button",
  children,
  ...rest
}: {
  tip: string;
  side?: ComponentProps<typeof Tip>["side"];
  slot?: string;
  children: ReactNode;
} & Omit<ComponentProps<"button">, "type" | "children">) => (
  <Tip label={tip} {...(side !== undefined ? { side } : {})}>
    <button type="button" data-slot={slot} {...rest}>
      {children}
    </button>
  </Tip>
);
type Size = { w: number; h: number };
type Point = { x: number; y: number };

export const ZOOM_MIN = 0.1;
export const ZOOM_MAX = 8;
const ZOOM_STEP = 1.25;
const SAID_MS = 1500;

export const clampZoom = (zoom: number): number => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));

export const fitScale = (natural: Size, room: Size): number =>
  natural.w <= 0 || natural.h <= 0 || room.w <= 0 || room.h <= 0
    ? 1
    : clampZoom(Math.min(1, room.w / natural.w, room.h / natural.h));

const clampPan = (pan: Point, natural: Size, scale: number, room: Size): Point => {
  const maxX = Math.max(0, (natural.w * scale - room.w) / 2);
  const maxY = Math.max(0, (natural.h * scale - room.h) / 2);
  return { x: Math.min(maxX, Math.max(-maxX, pan.x)), y: Math.min(maxY, Math.max(-maxY, pan.y)) };
};

export function Lightbox({
  images,
  index,
  onIndexChange,
  open,
  onOpenChange,
  from,
  finalFocus,
}: {
  images: LightboxImage[];
  index: number;
  onIndexChange: (index: number) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  from: "agent" | "user";
  finalFocus?: () => HTMLElement | null;
}) {
  const { t, number } = useI18n();
  const store = useOptionalAppStore();
  const image = images[index];
  const many = images.length > 1;

  const [natural, setNatural] = useState<Size | undefined>(undefined);
  const [room, setRoom] = useState<Size>({ w: 0, h: 0 });
  const [zoom, setZoom] = useState<number | undefined>(undefined);
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 });
  const [said, setSaid] = useState<{ what: "copy" | "download"; ok: boolean } | undefined>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const frame = useRef<HTMLDivElement | null>(null);
  const picture = useRef<HTMLImageElement | null>(null);
  const drag = useRef<{ id: number; start: Point; pan: Point; moved: boolean } | undefined>(
    undefined,
  );
  const dragged = useRef(false);

  const showing = open ? index : -1;
  const [seen, setSeen] = useState(showing);
  if (seen !== showing) {
    setSeen(showing);
    setNatural(undefined);
    setZoom(undefined);
    setPan({ x: 0, y: 0 });
    setSaid(undefined);
  }

  const watching = useRef<ResizeObserver | undefined>(undefined);
  const measure = useCallback((element: HTMLDivElement | null) => {
    watching.current?.disconnect();
    watching.current = undefined;
    frame.current = element;
    if (element === null) return;
    const read = () =>
      setRoom((was) =>
        was.w === element.clientWidth && was.h === element.clientHeight
          ? was
          : { w: element.clientWidth, h: element.clientHeight },
      );
    read();
    watching.current = new ResizeObserver(read);
    watching.current.observe(element);
  }, []);

  const fit = natural === undefined ? 1 : fitScale(natural, room);
  const scale = zoom ?? fit;
  const shift = natural === undefined ? pan : clampPan(pan, natural, scale, room);
  const live = useRef({ scale, pan: shift });
  live.current = { scale, pan: shift };

  const zoomTo = useCallback(
    (next: (scale: number) => number, at: Point = { x: 0, y: 0 }) => {
      if (natural === undefined) return;
      const was = live.current;
      const to = clampZoom(next(was.scale));
      const ratio = to / was.scale;
      const moved = clampPan(
        { x: at.x - (at.x - was.pan.x) * ratio, y: at.y - (at.y - was.pan.y) * ratio },
        natural,
        to,
        room,
      );
      live.current = { scale: to, pan: moved };
      setZoom(to);
      setPan(moved);
    },
    [natural, room],
  );
  const reset = () => {
    live.current = { scale: fit, pan: { x: 0, y: 0 } };
    setZoom(undefined);
    setPan({ x: 0, y: 0 });
  };
  const pannable =
    natural !== undefined && (natural.w * scale > room.w + 0.5 || natural.h * scale > room.h + 0.5);

  const now = useRef({ natural, room, pannable, zoomTo });
  now.current = { natural, room, pannable, zoomTo };
  const unwheel = useRef<(() => void) | undefined>(undefined);
  const content = useCallback((element: HTMLDivElement | null) => {
    unwheel.current?.();
    unwheel.current = undefined;
    if (element === null) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const { natural, room, pannable, zoomTo } = now.current;
      const box = frame.current?.getBoundingClientRect();
      if (box === undefined || natural === undefined) return;
      if (event.ctrlKey || event.metaKey) {
        const delta = Math.max(-50, Math.min(50, event.deltaY));
        zoomTo((scale) => scale * 2 ** (-delta / 100), {
          x: event.clientX - (box.left + box.width / 2),
          y: event.clientY - (box.top + box.height / 2),
        });
      } else if (pannable) {
        const { scale, pan } = live.current;
        const moved = clampPan(
          { x: pan.x - event.deltaX, y: pan.y - event.deltaY },
          natural,
          scale,
          room,
        );
        live.current = { scale, pan: moved };
        setPan(moved);
      }
    };
    element.addEventListener("wheel", wheel, { passive: false });
    unwheel.current = () => element.removeEventListener("wheel", wheel);
  }, []);

  const step = (by: number) => {
    if (!many) return;
    onIndexChange((index + by + images.length) % images.length);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (isComposing(event.nativeEvent) || event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key;
    if (key === "+" || key === "=") zoomTo((s) => s * ZOOM_STEP);
    else if (key === "-" || key === "_") zoomTo((s) => s / ZOOM_STEP);
    else if (key === "0") reset();
    else if (key === "ArrowLeft" && many) step(-1);
    else if (key === "ArrowRight" && many) step(1);
    else return;
    event.preventDefault();
  };

  const onPointerDown = (event: PointerEvent<HTMLImageElement>) => {
    if (!pannable || event.button !== 0) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {}
    drag.current = {
      id: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      pan: shift,
      moved: false,
    };
  };
  const onPointerMove = (event: PointerEvent<HTMLImageElement>) => {
    const held = drag.current;
    if (held === undefined || held.id !== event.pointerId || natural === undefined) return;
    const dx = event.clientX - held.start.x;
    const dy = event.clientY - held.start.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) held.moved = true;
    const moved = clampPan({ x: held.pan.x + dx, y: held.pan.y + dy }, natural, scale, room);
    live.current = { scale, pan: moved };
    setPan(moved);
  };
  const onPointerUp = (event: PointerEvent<HTMLImageElement>) => {
    const held = drag.current;
    if (held === undefined || held.id !== event.pointerId) return;
    drag.current = undefined;
    dragged.current = held.moved;
    setTimeout(() => {
      dragged.current = false;
    }, 0);
  };

  const current = useRef(showing);
  current.current = showing;
  const tell = (what: "copy" | "download", ok: boolean, on: number) => {
    if (current.current !== on) return;
    setSaid({ what, ok });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaid(undefined), SAID_MS);
  };
  const copy = async () => {
    if (store === undefined || image === undefined) return;
    const on = showing;
    const asIs =
      (image.type === "image/png" || image.type === "image/jpeg") &&
      (await store.copyImage(image.type, image.data));
    const redrawn = asIs ? undefined : pngOf(picture.current);
    const done = asIs || (redrawn !== undefined && (await store.copyImage("image/png", redrawn)));
    tell("copy", done, on);
    if (done) store.track("image_copied", { from });
  };
  const download = async () => {
    if (store === undefined || image === undefined) return;
    const on = showing;
    const saved = await store.saveImage(image.name, image.type, image.data);
    if (saved === "cancelled") return;
    tell("download", saved === "saved", on);
    if (saved === "saved") store.track("image_downloaded", { from });
  };

  if (image === undefined) return null;
  const name = image.name !== "" ? image.name : image.alt;
  const copyLabel =
    said?.what === "copy" ? t(said.ok ? "image.copied" : "image.copyFailed") : t("image.copy");
  const downloadLabel =
    said?.what === "download"
      ? t(said.ok ? "image.downloaded" : "image.downloadFailed")
      : t("image.download");
  const shown = natural !== undefined && room.w > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop data-palette="lightbox" />
      <DialogContent
        ref={content}
        data-palette="lightbox"
        initialFocus="content"
        {...(finalFocus !== undefined ? { finalFocus } : {})}
        onKeyDown={onKeyDown}
        onClick={(event) => {
          const was = dragged.current;
          dragged.current = false;
          if (was || (event.target !== event.currentTarget && event.target !== frame.current))
            return;
          onOpenChange(false);
        }}
      >
        {}
        <DialogTitle>
          {many
            ? t("image.viewer.many", { name, index: index + 1, total: images.length })
            : t("image.viewer.one", { name })}
        </DialogTitle>
        <div data-slot="lightbox-frame" ref={measure}>
          <img
            key={index}
            ref={(element) => {
              picture.current = element;
              if (element?.complete && element.naturalWidth > 0 && natural === undefined)
                setNatural({ w: element.naturalWidth, h: element.naturalHeight });
            }}
            src={image.src}
            alt={image.alt}
            draggable={false}
            data-slot="lightbox-image"
            data-shown={shown ? "" : undefined}
            data-pannable={pannable ? "" : undefined}
            onLoad={(event) => {
              const element = event.currentTarget;
              setNatural({ w: element.naturalWidth, h: element.naturalHeight });
            }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            style={
              shown
                ? {
                    width: natural.w * scale,
                    height: natural.h * scale,
                    transform: `translate(${shift.x}px, ${shift.y}px)`,
                  }
                : undefined
            }
          />
        </div>
        <div data-slot="lightbox-actions">
          {store !== undefined ? (
            <>
              <IconBtn
                tip={copyLabel}
                side="bottom"
                data-said={said?.what === "copy" ? (said.ok ? "done" : "failed") : undefined}
                onClick={() => void copy()}
              >
                {said?.what === "copy" && said.ok ? <CheckIcon /> : <CopyIcon />}
              </IconBtn>
              <IconBtn
                tip={downloadLabel}
                side="bottom"
                data-said={said?.what === "download" ? (said.ok ? "done" : "failed") : undefined}
                onClick={() => void download()}
              >
                {said?.what === "download" && said.ok ? <CheckIcon /> : <DownloadIcon />}
              </IconBtn>
            </>
          ) : null}
          <IconBtn tip={t("image.close")} side="bottom" onClick={() => onOpenChange(false)}>
            <CloseIcon />
          </IconBtn>
        </div>
        {many ? (
          <>
            <IconBtn
              tip={t("image.previous")}
              side="right"
              data-side="previous"
              onClick={() => step(-1)}
            >
              <ChevronLeftIcon />
            </IconBtn>
            <IconBtn tip={t("image.next")} side="left" data-side="next" onClick={() => step(1)}>
              <ChevronRightIcon />
            </IconBtn>
          </>
        ) : null}
        <fieldset data-slot="lightbox-zoom" aria-label={t("image.zoom")}>
          <IconBtn
            tip={t("image.zoomOut")}
            slot="lightbox-zoom-button"
            aria-disabled={scale <= ZOOM_MIN + 1e-6}
            onClick={() => zoomTo((s) => s / ZOOM_STEP)}
          >
            <MinusIcon />
          </IconBtn>
          <span data-slot="lightbox-percent">
            {number(scale, { style: "percent", maximumFractionDigits: 0 })}
          </span>
          <IconBtn
            tip={t("image.zoomIn")}
            slot="lightbox-zoom-button"
            aria-disabled={scale >= ZOOM_MAX - 1e-6}
            onClick={() => zoomTo((s) => s * ZOOM_STEP)}
          >
            <PlusIcon />
          </IconBtn>
        </fieldset>
        <span data-slot="visually-hidden" role="status">
          {said === undefined ? "" : said.what === "copy" ? copyLabel : downloadLabel}
        </span>
      </DialogContent>
    </Dialog>
  );
}

const pngOf = (element: HTMLImageElement | null): string | undefined => {
  if (element === null || element.naturalWidth === 0) return undefined;
  const canvas = document.createElement("canvas");
  canvas.width = element.naturalWidth;
  canvas.height = element.naturalHeight;
  const context = canvas.getContext("2d");
  if (context === null) return undefined;
  context.drawImage(element, 0, 0);
  return canvas.toDataURL("image/png").split(",")[1];
};
