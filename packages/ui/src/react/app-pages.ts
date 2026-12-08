import { type RefObject, useEffect, useRef, useState } from "react";
import { CONNECTORS_SECTIONS, type ConnectorsSection } from "../connectors-sections.ts";
import type { SettingsSection } from "../settings-sections.ts";
import { type LoopProjectTab, type LoopView, up } from "./loop-nav.ts";
import { useAppState, useAppStore } from "./store-context.tsx";

export type Base = "sessions" | "loop";

export type HarnessTarget = {
  agent: string;
  location: string | undefined;
  from: "settings" | "blank" | "other";
};

export type Place =
  | { id: "sessions" }
  | { id: "loop"; view: LoopView }
  | { id: "settings"; section: SettingsSection; harness: HarnessTarget; base: Base }
  | { id: "connectors"; section: ConnectorsSection; base: Base }
  | { id: "doc"; source?: "file"; locationId: string; sessionId: string; path: string }
  | {
      id: "doc";
      source: "stored";
      locationId: string;
      documentId: string;
      version?: number;
      base?: Base;
    };

export type PageId = "settings" | "connectors";

const OPENER: Record<PageId, string> = {
  settings: '[data-slot="menu-trigger"][data-kind="account-menu"]',
  connectors: '[data-page-open="connectors"]',
};

export const isPage = (place: Place): place is Extract<Place, { id: PageId }> =>
  place.id === "settings" || place.id === "connectors";

export const baseOf = (place: Place): Base =>
  isPage(place) ? place.base : place.id === "loop" ? "loop" : "sessions";

export function usePlaces(appRef: RefObject<HTMLElement | null>) {
  const store = useAppStore();
  const [place, setPlace] = useState<Place>({ id: "sessions" });
  const last = useRef<{
    settings: SettingsSection;
    harness: string;
    connectors: ConnectorsSection;
    loop: LoopView | undefined;
  }>({
    settings: "general",
    harness: "claude",
    connectors: CONNECTORS_SECTIONS[0],
    loop: undefined,
  });
  const placeRef = useRef(place);
  placeRef.current = place;
  const returnFocus = useRef<string | undefined>(undefined);

  const baseView = (base: Base): Place =>
    base === "loop" && last.current.loop !== undefined
      ? { id: "loop", view: last.current.loop }
      : { id: "sessions" };

  const go = (next: Place) => {
    if (next.id === "loop") last.current.loop = next.view;
    if (next.id === "settings") {
      last.current.settings = next.section;
      last.current.harness = next.harness.agent;
    }
    if (next.id === "connectors") last.current.connectors = next.section;
    placeRef.current = next;
    setPlace(next);
  };

  const openSettings = (via: "click" | "shortcut" = "click", section?: SettingsSection) => {
    go({
      id: "settings",
      section: section ?? last.current.settings,
      harness: { agent: last.current.harness, location: undefined, from: "settings" },
      base: baseOf(placeRef.current),
    });
    store.track("panel_opened", { panel: "settings", via });
  };
  const openHarnessSettings = (
    locationId: string,
    agentId: string,
    section: "harness" | "subscriptions" = "harness",
  ) => {
    go({
      id: "settings",
      section,
      harness: { agent: agentId, location: locationId, from: "blank" },
      base: baseOf(placeRef.current),
    });
    store.track("panel_opened", { panel: "settings", via: "click" });
  };
  const showSection = (section: SettingsSection) => {
    const now = placeRef.current;
    if (now.id !== "settings" || section === now.section) return;
    go({ ...now, section });
    store.track("settings_section_shown", { section });
  };
  const showHarnessAgent = (agent: string) => {
    const now = placeRef.current;
    if (now.id !== "settings") return;
    go({ ...now, harness: { ...now.harness, agent, from: "settings" } });
  };

  const openConnectors = () => {
    go({ id: "connectors", section: last.current.connectors, base: baseOf(placeRef.current) });
    store.track("panel_opened", { panel: "connectors", via: "click" });
  };
  const showConnectorsSection = (section: ConnectorsSection) => {
    const now = placeRef.current;
    if (now.id !== "connectors" || section === now.section) return;
    go({ ...now, section });
    store.track("connectors_section_shown", { section });
  };

  const openDoc = (locationId: string, sessionId: string, path: string) =>
    go({ id: "doc", locationId, sessionId, path });
  const openStoredDoc = (locationId: string, documentId: string, version?: number) => {
    const now = placeRef.current;
    const base = now.id === "doc" && now.source === "stored" ? now.base : baseOf(now);
    go({
      id: "doc",
      source: "stored",
      locationId,
      documentId,
      ...(version !== undefined ? { version } : {}),
      ...(base !== undefined ? { base } : {}),
    });
  };
  const leaveDoc = () => {
    const now = placeRef.current;
    returnFocus.current = '[data-opens="doc"]';
    if (now.id === "doc" && now.source === "stored" && now.base !== undefined) {
      go(baseView(now.base));
      return;
    }
    go({ id: "sessions" });
  };

  const openLoop = () => {
    const now = placeRef.current;
    if (now.id === "loop" && now.view.at === "overview") return;
    go({ id: "loop", view: { at: "overview" } });
    store.track("panel_opened", { panel: "loop", via: "click" });
  };
  const openLoopProject = (
    projectKey: string,
    tab: LoopProjectTab,
    from: "sidebar" | "overview" | "timeline" | "notification" = "sidebar",
  ) => {
    const now = placeRef.current;
    if (
      now.id === "loop" &&
      now.view.at === "project" &&
      now.view.projectKey === projectKey &&
      now.view.tab === tab
    )
      return;
    go({ id: "loop", view: { at: "project", projectKey, tab } });
    store.track("loop_project_view_opened", { view: tab, from });
  };
  const showLoopView = (view: LoopView) => {
    const now = placeRef.current;
    if (isPage(now)) last.current.loop = view;
    else go({ id: "loop", view });
  };
  const loopBack = () => {
    const now = placeRef.current;
    const parent = now.id === "loop" ? up(now.view) : undefined;
    if (parent !== undefined) showLoopView(parent);
  };
  const leaveLoop = () => go({ id: "sessions" });

  const leavePage = () => {
    const now = placeRef.current;
    if (!isPage(now)) return;
    returnFocus.current = OPENER[now.id];
    go(baseView(now.base));
  };
  const closePage = () => go({ id: "sessions" });

  const focusRequests = useAppState((s) => s.focusRequests);
  const [shownRequests, setShownRequests] = useState(focusRequests);
  if (shownRequests !== focusRequests) {
    setShownRequests(focusRequests);
    if (place.id !== "sessions") closePage();
  }
  const loopRequest = useAppState((s) => s.loop.request);
  const [shownLoop, setShownLoop] = useState(loopRequest?.n);
  if (shownLoop !== loopRequest?.n) {
    setShownLoop(loopRequest?.n);
    if (loopRequest !== undefined)
      go({
        id: "loop",
        view: { at: "project", projectKey: loopRequest.projectKey, tab: "console" },
      });
  }
  const trackedLoopRequest = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (loopRequest === undefined || trackedLoopRequest.current === loopRequest.n) return;
    trackedLoopRequest.current = loopRequest.n;
    store.track("loop_project_view_opened", { view: "console", from: "notification" });
  }, [loopRequest, store]);
  const docRequest = useAppState((s) => s.docRequest);
  const [shownDoc, setShownDoc] = useState(docRequest?.n);
  if (shownDoc !== docRequest?.n) {
    setShownDoc(docRequest?.n);
    if (docRequest !== undefined) {
      if (docRequest.source === "stored")
        openStoredDoc(docRequest.locationId, docRequest.documentId, docRequest.version);
      else openDoc(docRequest.locationId, docRequest.sessionId, docRequest.path);
    }
  }
  const pageOpen = isPage(place) || place.id === "doc";
  useEffect(() => {
    const opener = returnFocus.current;
    if (pageOpen || opener === undefined) return;
    returnFocus.current = undefined;
    const root = appRef.current;
    const button = root?.querySelector<HTMLElement>(opener);
    const target =
      button != null && button.closest("[inert]") === null
        ? button
        : root?.querySelector<HTMLElement>(
            '[data-slot="main-header"] [data-kind="sidebar-toggle"]',
          );
    target?.focus();
  }, [pageOpen, appRef]);

  const loopView =
    place.id === "loop"
      ? place.view
      : isPage(place) && place.base === "loop"
        ? last.current.loop
        : undefined;

  return {
    place,
    base: baseOf(place),
    loopView,
    pageOpen,
    openSettings,
    openHarnessSettings,
    showSection,
    showHarnessAgent,
    openConnectors,
    showConnectorsSection,
    openDoc,
    openStoredDoc,
    leaveDoc,
    openLoop,
    openLoopProject,
    showLoopView,
    loopBack,
    leaveLoop,
    leavePage,
    closePage,
  };
}
