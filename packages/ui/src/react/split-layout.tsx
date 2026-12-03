import {
  type createResizableController,
  Resizable,
  ResizableHandle,
  ResizablePanel,
} from "@ui-sdk/react/resizable";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useI18n } from "./i18n.tsx";

export const SIDEBAR = { default: 256, min: 200, max: 360 } as const;
export const PANEL = { default: 400, min: 280 } as const;
export const MAIN_MIN = 400;
export const MAIN_KEEP = 480;

export type ResizableController = ReturnType<typeof createResizableController>;

export const fitColumns = (
  width: number,
  want: { sidebar: number; panel: number },
): { sidebar: number; panel: number; sidebarFolded: boolean } => {
  const keep = want.panel > 0 ? MAIN_KEEP : MAIN_MIN;
  const panelFor = (sidebar: number) =>
    want.panel > 0 ? Math.max(PANEL.min, Math.min(want.panel, width - sidebar - keep)) : 0;
  const panel = panelFor(want.sidebar);
  if (width - want.sidebar - panel >= keep || want.sidebar === 0)
    return { sidebar: want.sidebar, panel, sidebarFolded: false };
  return { sidebar: 0, panel: panelFor(0), sidebarFolded: true };
};

const FOLDED_KEY = "cycle-layout-folded";
const PANEL_KEY = "cycle-layout-panel";
const readPanel = (): number | undefined => {
  try {
    const width = Number(globalThis.localStorage?.getItem(PANEL_KEY));
    return width >= PANEL.min ? width : undefined;
  } catch {
    return undefined;
  }
};
const writePanel = (width: number) => {
  try {
    globalThis.localStorage?.setItem(PANEL_KEY, String(Math.round(width)));
  } catch {}
};
const readFolded = (): boolean => {
  try {
    return globalThis.localStorage?.getItem(FOLDED_KEY) === "1";
  } catch {
    return false;
  }
};
const writeFolded = (value: boolean) => {
  try {
    if (value) globalThis.localStorage?.setItem(FOLDED_KEY, "1");
    else globalThis.localStorage?.removeItem(FOLDED_KEY);
  } catch {}
};

export const foldedByWindow = (byWindow: boolean, wasFolded: boolean, folded: boolean): boolean =>
  folded === wasFolded ? byWindow : false;

const foldBy = (folded: { current: boolean }, byWindow: boolean) => {
  folded.current = byWindow;
  writeFolded(byWindow);
};

const askFor = (ours: { current: number }, change: () => boolean): boolean => {
  ours.current++;
  const done = change();
  if (!done) ours.current--;
  return done;
};

const sliding = new WeakMap<HTMLElement, number>();

export const slideColumns = (
  split: HTMLElement,
  column: "sidebar" | "panel",
  change: () => boolean,
  done?: () => void,
): (() => void) => {
  sliding.set(split, (sliding.get(split) ?? 0) + 1);
  split.setAttribute("data-animate", "");
  const moved = change();
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    const left = (sliding.get(split) ?? 1) - 1;
    sliding.set(split, left);
    if (left === 0) split.removeAttribute("data-animate");
    split.removeEventListener("transitionend", onEnd);
    window.clearTimeout(fallback);
    done?.();
  };
  const onEnd = (event: TransitionEvent) => {
    if ((event.target as HTMLElement).id === column && event.propertyName === "flex-basis") end();
  };
  const fallback = window.setTimeout(end, moved ? 400 : 0);
  split.addEventListener("transitionend", onEnd);
  return end;
};

const widthIn = (group: HTMLElement, id: string) =>
  group.querySelector<HTMLElement>(`[data-slot="resizable-panel"]#${id}`)?.getBoundingClientRect()
    .width ?? 0;

const COLUMNS = ["sidebar", "main", "panel"] as const;
const sizeIn = (
  group: HTMLElement,
  controller: ResizableController,
  id: (typeof COLUMNS)[number],
) => {
  const handles = [...group.querySelectorAll<HTMLElement>('[data-slot="resizable-handle"]')].reduce(
    (sum, handle) => sum + handle.getBoundingClientRect().width,
    0,
  );
  const share = controller.getLayout()[COLUMNS.indexOf(id)] ?? 0;
  return ((group.getBoundingClientRect().width - handles) * share) / 100;
};

export type SplitPanel = {
  content: ReactNode;
  label?: string | undefined;
  onClose?: () => void;
};

export function SplitLayout({
  controller,
  sidebar,
  main,
  panel,
  auxPanel,
  panelHidden = false,
  panelOf,
  onSidebarWidth,
}: {
  controller: ResizableController;
  sidebar: ReactNode;
  main: ReactNode;
  panel?: SplitPanel | undefined;
  auxPanel?: SplitPanel | undefined;
  panelHidden?: boolean | undefined;
  panelOf?: string | undefined;
  onSidebarWidth?: ((width: number) => void) | undefined;
}) {
  const { t } = useI18n();
  const groupRef = useRef<HTMLDivElement>(null);
  const sidebarWidth = useRef(onSidebarWidth);
  sidebarWidth.current = onSidebarWidth;
  const [wanted] = useState(() => ({
    sidebar: SIDEBAR.default as number,
    panel: readPanel() ?? PANEL.default,
  }));
  const want = useRef<{ sidebar: number; panel: number }>(wanted);
  const fitted = useRef(0);
  const folded = useRef(readFolded());
  const ours = useRef(0);
  const sidebarWasFolded = useRef(false);
  const activePanel = panelHidden ? auxPanel : panel;
  const isOpen = activePanel !== undefined;
  const opened = useRef(isOpen);
  opened.current = isOpen;
  const fit = useRef<(() => number) | undefined>(undefined);

  const lastPrimary = useRef(panel);
  if (panel !== undefined && !panelHidden) lastPrimary.current = panel;
  const lastAux = useRef(auxPanel);
  if (auxPanel !== undefined && panelHidden) lastAux.current = auxPanel;
  const [was, setWas] = useState<{
    open: boolean;
    of?: string | undefined;
    hidden: boolean;
    slide: boolean;
    going?: object | undefined;
  }>({ open: isOpen, of: panelOf, hidden: panelHidden, slide: false });
  const [ended, setEnded] = useState<object>();
  if (was.open !== isOpen || was.of !== panelOf || was.hidden !== panelHidden) {
    const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    const theUsers = was.of === panelOf && was.hidden === panelHidden && !reduced;
    const shut = theUsers && !isOpen && !controller.isCollapsed("panel");
    setWas({
      open: isOpen,
      of: panelOf,
      hidden: panelHidden,
      slide: theUsers && (isOpen || shut),
      going: shut ? {} : undefined,
    });
  }
  const leaving = was.going !== undefined && was.going !== ended;
  const shownPrimary = panelHidden
    ? undefined
    : (panel ?? (leaving ? lastPrimary.current : undefined));
  const shownAux = panelHidden ? (auxPanel ?? (leaving ? lastAux.current : undefined)) : undefined;
  const shown = panelHidden ? shownAux : shownPrimary;
  const renderedPrimary = panelHidden ? panel : shownPrimary;
  const renderedAux = shownAux;
  useEffect(() => {
    if (renderedPrimary === undefined) lastPrimary.current = undefined;
    if (renderedAux === undefined) lastAux.current = undefined;
  }, [renderedPrimary, renderedAux]);

  const endSlide = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    const split = groupRef.current;
    const refit = fit.current;
    if (split === null || refit === undefined) return;
    const now = widthIn(split, "panel");
    endSlide.current?.();
    if (!was.slide) {
      refit();
      return;
    }
    const keep = (width: number) => split.style.setProperty("--cycle-panel-width", `${width}px`);
    if (!was.open) keep(Math.max(now, fitted.current));
    endSlide.current = slideColumns(
      split,
      "panel",
      () => {
        const before = controller.getLayout().join();
        const width = refit();
        if (was.open) keep(width);
        return controller.getLayout().join() !== before;
      },
      () => {
        split.style.removeProperty("--cycle-panel-width");
        endSlide.current = undefined;
        setEnded(was.going);
      },
    );
  }, [was, controller]);
  useEffect(() => () => endSlide.current?.(), []);

  useEffect(() => {
    const group = groupRef.current;
    if (group === null || typeof ResizeObserver === "undefined") return;
    const widthOf = (id: string) => widthIn(group, id);
    const ask = (change: () => boolean) => askFor(ours, change);
    sidebarWasFolded.current = controller.isCollapsed("sidebar");
    if (!sidebarWasFolded.current && widthOf("sidebar") > 0)
      want.current.sidebar = widthOf("sidebar");
    sidebarWidth.current?.(want.current.sidebar);
    if (readPanel() === undefined && !controller.isCollapsed("panel") && widthOf("panel") > 0) {
      want.current.panel = widthOf("panel");
      writePanel(want.current.panel);
    }
    const refit = () => {
      const width = group.getBoundingClientRect().width;
      if (width === 0) return 0;
      const collapsed = controller.isCollapsed("sidebar");
      const userFolded = collapsed && !folded.current;
      const panelOpen = opened.current;
      const next = fitColumns(width, {
        sidebar: userFolded ? 0 : want.current.sidebar,
        panel: panelOpen ? want.current.panel : 0,
      });
      if (next.sidebarFolded && !collapsed) {
        if (ask(() => controller.collapse("sidebar"))) foldBy(folded, true);
      } else if (!next.sidebarFolded && folded.current && collapsed) {
        if (ask(() => controller.expand("sidebar"))) foldBy(folded, false);
      }
      sidebarWasFolded.current = controller.isCollapsed("sidebar");
      if (!sidebarWasFolded.current && Math.abs(widthOf("sidebar") - want.current.sidebar) > 1)
        ask(() => controller.resize("sidebar", `${want.current.sidebar}px`));
      if (!panelOpen) {
        if (!controller.isCollapsed("panel")) ask(() => controller.collapse("panel"));
      } else if (controller.isCollapsed("panel") || Math.abs(widthOf("panel") - next.panel) > 1)
        ask(() => controller.resize("panel", `${next.panel}px`));
      fitted.current = next.panel;
      return next.panel;
    };
    fit.current = refit;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      refit();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(refit);
    });
    observer.observe(group);
    refit();
    return () => {
      fit.current = undefined;
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [controller]);

  return (
    <div
      data-slot="split"
      ref={groupRef}
      style={{ "--cycle-sidebar-min": `${SIDEBAR.min}px` } as CSSProperties}
    >
      <Resizable
        controller={controller}
        autoSaveId="cycle-layout"
        onLayoutCommit={() => {
          if (ours.current > 0) {
            ours.current--;
            return;
          }
          const collapsed = controller.isCollapsed("sidebar");
          const byWindow = foldedByWindow(folded.current, sidebarWasFolded.current, collapsed);
          if (byWindow !== folded.current) foldBy(folded, byWindow);
          sidebarWasFolded.current = collapsed;
          const group = groupRef.current;
          if (group === null) return;
          if (!collapsed && widthIn(group, "sidebar") > 0) {
            want.current.sidebar = widthIn(group, "sidebar");
            sidebarWidth.current?.(want.current.sidebar);
          }
          if (!isOpen || activePanel === undefined) return;
          if (controller.isCollapsed("panel")) {
            activePanel.onClose?.();
            return;
          }
          const width = sizeIn(group, controller, "panel");
          if (width === 0 || Math.abs(width - fitted.current) <= 1) return;
          want.current.panel = width;
          fitted.current = width;
          writePanel(width);
        }}
      >
        <ResizablePanel
          id="sidebar"
          defaultSize={`${SIDEBAR.default}px`}
          minSize={`${SIDEBAR.min}px`}
          maxSize={`${SIDEBAR.max}px`}
          collapsible
          collapsedSize="0px"
        >
          {sidebar}
        </ResizablePanel>
        <ResizableHandle aria-label={t("layout.resizeSidebar")} />
        <ResizablePanel id="main" minSize={`${MAIN_MIN}px`}>
          {main}
        </ResizablePanel>
        {}
        <ResizableHandle
          aria-label={t("layout.resizePanel")}
          disabled={!isOpen}
          data-closed={shown === undefined ? "" : undefined}
        />
        <ResizablePanel
          id="panel"
          defaultSize="0px"
          minSize={`${PANEL.min}px`}
          collapsible
          collapsedSize="0px"
        >
          {renderedPrimary !== undefined ? (
            <aside
              data-slot="side-panel"
              aria-label={renderedPrimary.label ?? t("layout.panel")}
              hidden={panelHidden}
              inert={panelHidden}
            >
              {renderedPrimary.content}
            </aside>
          ) : null}
          {renderedAux !== undefined ? (
            <aside
              data-slot="loop-session-panel"
              aria-label={renderedAux.label ?? t("layout.panel")}
            >
              {renderedAux.content}
            </aside>
          ) : null}
        </ResizablePanel>
      </Resizable>
    </div>
  );
}
