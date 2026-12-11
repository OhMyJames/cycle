import { Button } from "@ui-sdk/react/button";
import { ToastRegion } from "@ui-sdk/react/toast";
import {
  type ComponentProps,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  AccountStatus,
  PermissionRequest,
  SessionOrigin,
  SessionSummary,
  UnsavedWork,
} from "../api.ts";
import { SOURCE_LOCALE } from "../i18n.ts";
import { resolveLanguage, translatorFor } from "../languages.ts";
import { contextOf } from "../model/conversation.ts";
import { pins } from "../pins.ts";
import { buildSessionTree } from "../session-tree.ts";
import { sessionKey } from "../sessions.ts";
import { sameOrigin } from "../store/blank.ts";
import { viewKey } from "../store/index.ts";
import { AccountMenu, SignInPage } from "./account.tsx";
import { useSessionPanel, useSidebarFold } from "./app-layout.ts";
import { NoSession, PendingRequest } from "./app-main.tsx";
import { useMarkRead, useSessionNavigation, useWorkspaceTrust } from "./app-navigation.ts";
import { AppNotices } from "./app-notices.tsx";
import { usePlaces } from "./app-pages.ts";
import { useAppShortcuts } from "./app-shortcuts.ts";
import { BlankConversationView } from "./blank.tsx";
import { Composer } from "./composer.tsx";
import { mergeConfigSchema } from "./config-form.tsx";
import { ConnectorsPage } from "./connectors.tsx";
import { ContinueNotice } from "./continue-hint.tsx";
import { ConversationView } from "./conversation.tsx";
import { ConfirmDialog, LocationDialog, type RemoteLocation } from "./dialogs.tsx";
import { StoredDocPage } from "./doc-view.tsx";
import { I18nProvider, useI18n } from "./i18n.tsx";
import { ErrorCircleIcon, SidebarIcon, TimelineIcon } from "./icons.tsx";
import { LoopMain } from "./loop.tsx";
import { type LoopProjectTab, matchLoopProject, viewProject } from "./loop-nav.ts";
import {
  LoopBoardChatPanel,
  LoopSessionPanel,
  type ProjectChatPanelState,
  type TicketChatPanelItem,
} from "./loop-session-panel.tsx";
import { errorText, NoticeLine, SessionNotices } from "./notice-line.tsx";
import { currentPlan } from "./plan.tsx";
import { SearchDialog } from "./search.tsx";
import { SessionHeader } from "./session-header.tsx";
import { SessionSettings } from "./session-settings.tsx";
import { SettingsPage } from "./settings.tsx";
import { AppShell, Place, ShellNotices } from "./shell.tsx";
import { SidePanel } from "./side-panel.tsx";
import { SessionsNav, SidebarActions, sessionTitle } from "./sidebar.tsx";
import { SplitLayout } from "./split-layout.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";
import { WorktreeSetupNotice } from "./worktrees.tsx";

const SIGNED_OUT: AccountStatus = { state: "signed-out", open: false, signingIn: false };

const isInsideComposer = (node: Element | null): boolean =>
  node !== null && node.closest('[data-slot="composer"]') !== null;

function useBlankFocusHandoff({
  appRef,
  blankOpen,
  blankStarting,
  blankAsking,
  sessionReady,
  canFocus,
}: {
  appRef: RefObject<HTMLDivElement | null>;
  blankOpen: boolean;
  blankStarting: boolean;
  blankAsking: boolean;
  sessionReady: boolean;
  canFocus: boolean;
}) {
  const keepFocus = useRef(false);
  const prevStarting = useRef(false);

  useEffect(() => {
    if (!blankStarting) return;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      keepFocus.current = isInsideComposer(target);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (isInsideComposer(target)) keepFocus.current = true;
    };
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [blankStarting]);

  useLayoutEffect(() => {
    const wasStarting = prevStarting.current;
    prevStarting.current = blankStarting;
    if (blankStarting && !wasStarting) {
      if (isInsideComposer(document.activeElement)) keepFocus.current = true;
      return;
    }
    if (!blankStarting && !blankAsking) {
      if (wasStarting && !blankOpen && sessionReady && canFocus && keepFocus.current) {
        const active = document.activeElement;
        if (active === null || active === document.body || isInsideComposer(active)) {
          const input = appRef.current?.querySelector<HTMLElement>(
            '[data-slot="place"][data-place="sessions"] [data-slot="composer"] [data-slot="composer-input"]',
          );
          if (input != null && input.closest("[inert]") === null) {
            input.focus({ preventScroll: true });
          }
        }
      }
      keepFocus.current = false;
    }
  }, [appRef, blankOpen, blankStarting, blankAsking, sessionReady, canFocus]);

  return {
    noteSent: () => {
      if (isInsideComposer(document.activeElement)) keepFocus.current = true;
    },
    cancel: () => {
      keepFocus.current = false;
    },
  };
}

type Panel =
  | "none"
  | "add-location"
  | "edit-location"
  | "remove-location"
  | "delete"
  | "settings"
  | "search"
  | "trust";

const PANEL_EVENT = {
  search: "search",
  "add-location": "add_location",
  "edit-location": "edit_location",
  "remove-location": "remove_location",
  settings: "session_settings",
  delete: "delete",
  trust: "trust",
} as const;

export function App() {
  const preferences = useAppState((s) => s.preferences);
  const language = resolveLanguage(
    preferences?.language ?? "system",
    preferences?.systemLanguage ?? SOURCE_LOCALE,
  );
  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);
  const ready = useAppState((s) => s.ready);
  const account = useAppState((s) => s.account);
  const signedOut = ready && (account === undefined || !account.open);
  return (
    <I18nProvider translator={translatorFor(language)}>
      {signedOut ? <SignInPage account={account ?? SIGNED_OUT} /> : <AppWindow />}
    </I18nProvider>
  );
}

const NO_PERMISSIONS: readonly PermissionRequest[] = [];

function OpenConversation(
  props: Omit<ComponentProps<typeof ConversationView>, "conversation"> & { sessionKey: string },
) {
  const conversation = useAppState((s) => s.views[props.sessionKey]?.conversation);
  if (conversation === undefined) return null;
  return <ConversationView {...props} conversation={conversation} />;
}

function AppWindow() {
  const store = useAppStore();
  const { t } = useI18n();
  const ready = useAppState((s) => s.ready);
  const locations = useAppState((s) => s.locations);
  const status = useAppState((s) => s.status);
  const selectedLocation = useAppState((s) => s.selectedLocation);
  const selectedSession = useAppState((s) => s.selectedSession);
  const sessionsByLocation = useAppState((s) => s.sessions);
  const agentsByLocation = useAppState((s) => s.agents);
  const blank = useAppState((s) => s.blank);
  const error = useAppState((s) => s.error);
  const [panel, setPanel] = useState<Panel>("none");
  const [deleting, setDeleting] = useState<SessionSummary | undefined>(undefined);
  const [unsaved, setUnsaved] = useState<UnsavedWork | undefined>(undefined);
  const pinned = useSyncExternalStore(pins.subscribe, pins.all, pins.all);
  const [renaming, setRenaming] = useState<string | undefined>();
  const [sent, setSent] = useState(0);
  const [targetLocation, setTargetLocation] = useState<string | undefined>(undefined);
  const appRef = useRef<HTMLDivElement>(null);

  const sessions = useMemo(
    () => locations.flatMap((h) => sessionsByLocation[h.id] ?? []),
    [locations, sessionsByLocation],
  );
  const agents = selectedLocation !== undefined ? (agentsByLocation[selectedLocation] ?? []) : [];
  const session = sessions.find(
    (s) => s.locationId === selectedLocation && s.sessionId === selectedSession,
  );
  const agent = agents.find((a) => a.id === session?.agent);
  const connectedLocations = locations.filter((h) => status[h.id]?.state === "connected");
  const openKey =
    selectedLocation !== undefined && selectedSession !== undefined
      ? viewKey(selectedLocation, selectedSession)
      : undefined;
  const openView = useAppState((s) => (openKey !== undefined ? s.views[openKey] : undefined));
  const opened = openView !== undefined;
  const view =
    opened && selectedLocation !== undefined && selectedSession !== undefined
      ? { locationId: selectedLocation, sessionId: selectedSession }
      : undefined;
  const openConv = openView?.conversation;
  const loading = openView?.loading ?? false;
  const permissions = openView?.permissions;
  const conversationStatus = openConv?.status;
  const configOptions = openConv?.configOptions;
  const usage = openConv?.usage;
  const { compactions, compacting } = useMemo(
    () => (openConv === undefined ? { compactions: 0, compacting: false } : contextOf(openConv)),
    [openConv],
  );
  const plan = useMemo(
    () => (openConv === undefined ? undefined : currentPlan(openConv)),
    [openConv],
  );
  const sessionSchema = useMemo(
    () => (agent === undefined ? undefined : mergeConfigSchema(agent.configSchema, configOptions)),
    [agent, configOptions],
  );
  const context = useMemo(
    () => (opened ? { usage, compactions, compacting } : undefined),
    [opened, usage, compactions, compacting],
  );
  const planUsage = useAppState((s) =>
    selectedLocation !== undefined && session !== undefined
      ? s.planUsage[selectedLocation]?.[session.agent]
      : undefined,
  );
  const locationState =
    selectedLocation !== undefined ? status[selectedLocation]?.state : undefined;
  const connected = locationState === "connected";

  const places = usePlaces(appRef);
  const { place } = places;
  const loopProjects = useAppState((s) => s.loop.projects);
  const loopConnected = useAppState((s) => s.loop.connected);
  const workspaceRepos = useAppState((s) => s.loop.workspaceRepos);
  const knownLoopSessions = useAppState((s) => s.loop.knownSessions);
  const knownLoopSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const list of Object.values(knownLoopSessions)) {
      for (const id of list) ids.add(id);
    }
    return ids;
  }, [knownLoopSessions]);
  const [timelineReturn, setTimelineReturn] = useState<
    { projectKey: string; sessionId: string } | undefined
  >(undefined);
  const [timelinePanel, setTimelinePanel] = useState<
    | {
        projectKey: string;
        locationId?: string | undefined;
        sessionId: string;
        title?: string | undefined;
      }
    | undefined
  >(undefined);
  const [boardChatPanel, setBoardChatPanel] = useState<
    | {
        projectKey: string;
        open: boolean;
        active: "project" | "ticket";
        project?: ProjectChatPanelState | undefined;
        ticket?: TicketChatPanelItem | undefined;
      }
    | undefined
  >(undefined);
  const projectChatReq = useRef(0);
  const closeBoardChat = () => {
    projectChatReq.current += 1;
    setBoardChatPanel((prev) =>
      prev === undefined
        ? undefined
        : {
            ...prev,
            open: false,
            project: prev.project?.kind === "ready" ? prev.project : undefined,
          },
    );
  };
  const openProjectChat = (projectKey: string) => {
    setTimelinePanel(undefined);
    const req = ++projectChatReq.current;
    store.track("panel_opened", { panel: "project_chat", via: "click" });
    setBoardChatPanel((prev) => ({
      projectKey,
      open: true,
      active: "project",
      project: { kind: "loading" },
      ticket: prev?.projectKey === projectKey ? prev.ticket : undefined,
    }));
    void store.openLoopProjectChat(projectKey).then((res) => {
      if (projectChatReq.current !== req) return;
      const nextProject: ProjectChatPanelState =
        res.kind === "started"
          ? { kind: "ready", locationId: res.locationId, sessionId: res.sessionId }
          : {
              kind: "failed",
              reason: res.reason,
              orphan:
                res.locationId !== undefined && res.sessionId !== undefined
                  ? { locationId: res.locationId, sessionId: res.sessionId }
                  : undefined,
            };
      setBoardChatPanel((prev) =>
        prev?.projectKey === projectKey ? { ...prev, project: nextProject } : prev,
      );
    });
  };
  const toggleProjectChat = (projectKey: string) => {
    if (
      boardChatPanel?.projectKey === projectKey &&
      boardChatPanel.open &&
      boardChatPanel.active === "project"
    ) {
      closeBoardChat();
      return;
    }
    if (
      boardChatPanel?.projectKey === projectKey &&
      boardChatPanel.open &&
      boardChatPanel.project?.kind === "ready"
    ) {
      setBoardChatPanel((prev) => (prev ? { ...prev, active: "project" } : prev));
      return;
    }
    openProjectChat(projectKey);
  };
  const openTicketChat = (
    projectKey: string,
    identifier: string,
    locationId: string,
    sessionId: string,
  ) => {
    setTimelinePanel(undefined);
    setBoardChatPanel((prev) => ({
      projectKey,
      open: true,
      active: "ticket",
      project: prev?.projectKey === projectKey ? prev.project : undefined,
      ticket: { identifier, locationId, sessionId },
    }));
  };
  const switchBoardChat = (projectKey: string, next: "project" | "ticket") => {
    if (next === "ticket") {
      setBoardChatPanel((prev) =>
        prev?.projectKey === projectKey && prev.ticket !== undefined
          ? { ...prev, open: true, active: "ticket" }
          : prev,
      );
      return;
    }
    if (boardChatPanel?.projectKey === projectKey && boardChatPanel.project?.kind === "ready") {
      setBoardChatPanel((prev) => (prev ? { ...prev, open: true, active: "project" } : prev));
      return;
    }
    openProjectChat(projectKey);
  };
  const loopNoticeCount = useAppState((s) =>
    s.loop.projects.reduce((sum, p) => {
      const answer = s.loop.notices[p.projectKey];
      return sum + (answer?.kind === "ok" ? answer.notices.length : 0);
    }, 0),
  );
  const { layout, sidebarCollapsed, toggleSidebar } = useSidebarFold(appRef, ready);
  const sessionPanel = useSessionPanel(session, blank);
  const { panelKey, sidePanel } = sessionPanel;
  const nav = useSessionNavigation({
    locations,
    status,
    sessions,
    session,
    blank,
    pinned,
    knownLoopSessionIds,
  });
  const trust = useWorkspaceTrust(nav.current, status, panel !== "none");
  useMarkRead(session, status, places.base === "sessions");
  const blankFocus = useBlankFocusHandoff({
    appRef,
    blankOpen: blank !== undefined,
    blankStarting: blank?.starting !== undefined,
    blankAsking: blank?.asking !== undefined,
    sessionReady: view !== undefined && !loading,
    canFocus: place.id === "sessions" && panel === "none",
  });

  useEffect(() => {
    if (!ready) return;
    void store.loadLoopProjects();
  }, [ready, store]);

  const localCwdsKey = useMemo(
    () =>
      nav.workspaces
        .filter(
          (w) => locations.find((h) => h.id === w.locationId)?.kind === "local" && w.cwd !== "",
        )
        .map((w) => w.cwd)
        .join("\n"),
    [nav.workspaces, locations],
  );
  useEffect(() => {
    if (!ready || localCwdsKey === "") return;
    for (const cwd of localCwdsKey.split("\n")) void store.loadWorkspaceRepo(cwd);
  }, [ready, store, localCwdsKey]);

  const matchedProjectOf = (workspace: { locationId: string; cwd: string } | undefined) => {
    if (workspace === undefined) return undefined;
    if (locations.find((h) => h.id === workspace.locationId)?.kind !== "local") return undefined;
    return matchLoopProject(loopProjects, workspaceRepos[workspace.cwd]);
  };
  const currentLoopProject = matchedProjectOf(nav.current);
  const currentProjectKey = currentLoopProject?.projectKey;
  const currentLoopBoard = useAppState((s) =>
    currentProjectKey !== undefined ? s.loop.boards[currentProjectKey] : undefined,
  );
  const currentLoopTimeline = useAppState((s) =>
    currentProjectKey !== undefined ? s.loop.timelines[currentProjectKey] : undefined,
  );
  const loopRuns = useAppState((s) => s.loop.runs);
  useEffect(() => {
    if (!ready || loopConnected !== true || currentProjectKey === undefined) return;
    if (!Object.hasOwn(knownLoopSessions, currentProjectKey)) {
      void store.loadLoopTimeline(currentProjectKey);
    }
    if (currentLoopBoard === undefined) {
      void store.loadLoopBoard(currentProjectKey);
    }
  }, [ready, loopConnected, currentProjectKey, knownLoopSessions, currentLoopBoard, store]);
  const sessionTree = useMemo(() => {
    if (currentProjectKey === undefined || nav.current === undefined) return undefined;
    const activeKeys =
      loopRuns?.kind === "ok" ? (loopRuns.running[currentProjectKey] ?? []) : undefined;
    return buildSessionTree({
      projectKey: currentProjectKey,
      sessions: [...nav.current.sessions, ...nav.current.loopSessions],
      columns:
        typeof currentLoopBoard === "object" && currentLoopBoard.kind === "ok"
          ? currentLoopBoard.columns
          : undefined,
      boardPending:
        loopConnected !== false &&
        (currentLoopBoard === undefined || currentLoopBoard === "loading"),
      runs: activeKeys?.map((key) => ({ key, state: "active" as const })),
      timeline:
        typeof currentLoopTimeline === "object" && currentLoopTimeline.kind === "ok"
          ? currentLoopTimeline.entries
          : undefined,
      knownLoopSessionIds,
      listOptions: nav.listOptions,
    });
  }, [
    currentProjectKey,
    nav.current,
    nav.listOptions,
    currentLoopBoard,
    currentLoopTimeline,
    loopConnected,
    loopRuns,
    knownLoopSessionIds,
  ]);
  const syncWorkspaceForProject = (projectKey: string) => {
    const project = loopProjects.find((p) => p.projectKey === projectKey);
    if (project === undefined) return;
    const hit = nav.workspaces.find((w) => matchedProjectOf(w)?.projectKey === project.projectKey);
    if (hit !== undefined && hit.key !== nav.current?.key) nav.chooseWorkspace(hit.key);
  };
  const loopRequest = useAppState((s) => s.loop.request);
  const lastSyncedRequest = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (loopRequest === undefined || loopRequest.n === lastSyncedRequest.current) return;
    const project = loopProjects.find((p) => p.projectKey === loopRequest.projectKey);
    const localWorkspaces = nav.workspaces.filter(
      (w) => locations.find((h) => h.id === w.locationId)?.kind === "local" && w.cwd !== "",
    );
    const hit =
      project === undefined
        ? undefined
        : localWorkspaces.find(
            (w) =>
              matchLoopProject(loopProjects, workspaceRepos[w.cwd])?.projectKey ===
              project.projectKey,
          );
    if (hit !== undefined) {
      lastSyncedRequest.current = loopRequest.n;
      if (hit.key !== nav.current?.key) nav.chooseWorkspace(hit.key);
      return;
    }
    const allReposSettled = localWorkspaces.every((w) => w.cwd in workspaceRepos);
    if (loopConnected !== undefined && allReposSettled) {
      lastSyncedRequest.current = loopRequest.n;
    }
  }, [loopRequest, loopProjects, loopConnected, nav, locations, workspaceRepos]);

  const close = () => setPanel("none");
  const open = (next: Exclude<Panel, "none">, via: "click" | "shortcut" = "click") => {
    setPanel(next);
    store.track("panel_opened", { panel: PANEL_EVENT[next], via });
  };
  const pin = (chosen: SessionSummary, on: boolean, where: "sidebar" | "header") => {
    pins.set(sessionKey(chosen), on);
    store.track("session_pinned", { pinned: on, where });
  };
  const turnIntoTicket = async (chosen: SessionSummary, source: "header" | "sidebar") => {
    const result = await store.turnSessionIntoTicket(chosen);
    store.track("session_turned_into_ticket", {
      source,
      result: result.ok ? "success" : "failure",
    });
    if (!result.ok) return;
    const alreadyOpen =
      blank === undefined &&
      place.id === "sessions" &&
      chosen.locationId === selectedLocation &&
      chosen.sessionId === selectedSession;
    if (!alreadyOpen) {
      if (place.id !== "sessions") places.leaveLoop();
      void store.selectSession(chosen.locationId, chosen.sessionId);
    }
    setSent((n) => n + 1);
  };
  const askDelete = (chosen: SessionSummary) => {
    setDeleting(chosen);
    setUnsaved(undefined);
    open("delete");
  };
  const locationIds = useMemo(() => new Set(locations.map((h) => h.id)), [locations]);
  const editingLocation = useMemo(() => {
    const found = locations.find((h) => h.id === targetLocation);
    return found !== undefined && found.kind === "remote" ? (found as RemoteLocation) : undefined;
  }, [locations, targetLocation]);
  const removingLocation = useMemo(() => {
    const found = locations.find((h) => h.id === targetLocation);
    return found !== undefined && found.kind !== "local" ? found : undefined;
  }, [locations, targetLocation]);
  const newSession = (via: "click" | "shortcut" = "click", origin?: SessionOrigin) => {
    places.closePage();
    if (blank !== undefined && sameOrigin(blank.origin, origin))
      return store.openBlank({ locationId: blank.locationId, origin: blank.origin });
    const { startOn } = nav;
    const locationId =
      startOn?.locationId ??
      (connected ? selectedLocation : undefined) ??
      connectedLocations[0]?.id;
    if (locationId === undefined) return;
    store.track("panel_opened", { panel: "new_session", via });
    store.openBlank({
      locationId,
      cwd: startOn?.locationId === locationId ? startOn.cwd : undefined,
      origin,
    });
  };

  const activity = permissions?.length ? "requires_action" : (conversationStatus ?? "idle");
  const firstRequest = permissions?.[0];
  const askerConversation = firstRequest?.subagentId !== undefined ? openConv : undefined;
  const firstAllow = firstRequest?.options.find((o) => o.kind === "allow_once");

  useAppShortcuts({
    dialogOpen: panel !== "none",
    elsewhere: place.id !== "sessions",
    toggleSettings: () =>
      place.id === "settings" ? places.leavePage() : places.openSettings("shortcut"),
    search: () => open("search", "shortcut"),
    newSession: connectedLocations.length > 0 ? () => newSession("shortcut") : undefined,
    toggleSidebar: () => toggleSidebar("shortcut"),
    toggleSidePanel:
      panelKey !== undefined ? () => sessionPanel.toggleSidePanel("shortcut") : undefined,
    blankOpen: blank !== undefined,
    stop: connected && activity !== "idle" ? () => void store.cancel() : undefined,
    allow:
      connected && firstAllow !== undefined && firstRequest !== undefined
        ? () => void store.answerPermission(firstRequest.key, firstAllow.optionId)
        : undefined,
    walk: {
      order: nav.list.order,
      open: session,
      away: nav.away,
      select: (next) => {
        blankFocus.cancel();
        void store.selectSession(next.locationId, next.sessionId);
      },
    },
  });

  if (!ready)
    return (
      <div data-slot="starting">
        <StateBlock tone="loading" title={t("app.starting")} />
      </div>
    );

  const sidebarToggle = (
    <Tip
      label={t(sidebarCollapsed ? "sidebar.show" : "sidebar.hide")}
      shortcut="mod+b"
      side="bottom"
    >
      <Button
        data-variant="ghost"
        data-kind="sidebar-toggle"
        onClick={() => toggleSidebar("click")}
      >
        <SidebarIcon />
      </Button>
    </Tip>
  );

  const errorBanner =
    error !== undefined ? (
      <div data-slot="banner" data-severity="error" role="alert">
        <ErrorCircleIcon />
        <span>{errorText(error, t)}</span>
        <Button data-variant="ghost" onClick={store.dismissError}>
          {t("banner.dismiss")}
        </Button>
      </div>
    ) : null;

  const sidebarLabel = t(
    place.id === "loop"
      ? "loop.title"
      : place.id === "settings"
        ? "settings.title"
        : place.id === "connectors"
          ? "connectors.title"
          : place.id === "doc"
            ? "docs.title"
            : "sessions.label",
  );
  const backLabel = t(places.base === "loop" ? "settings.backToLoop" : "settings.back");
  const activeProjectTab: LoopProjectTab | undefined =
    place.id === "loop" && currentLoopProject !== undefined
      ? place.view.at === "project" && place.view.projectKey === currentLoopProject.projectKey
        ? place.view.tab
        : place.view.at === "ticket" && place.view.projectKey === currentLoopProject.projectKey
          ? (place.view.over ?? "kanban")
          : undefined
      : undefined;

  const mainSidebar = (
    <>
      <SidebarActions
        locations={locations}
        status={status}
        onNewSession={() => newSession()}
        onSearch={() => open("search")}
        onConnectors={places.openConnectors}
        onLoop={places.openLoop}
        loopOverviewActive={place.id === "loop" && place.view.at === "overview"}
        loopNoticeCount={loopNoticeCount}
      />
      <SessionsNav
        locations={locations}
        status={status}
        workspaces={nav.workspaces}
        current={nav.current}
        elsewhere={nav.elsewhere}
        onChooseWorkspace={(key) => {
          nav.chooseWorkspace(key);
          if (place.id === "loop" && place.view.at !== "overview") {
            const ws = nav.workspaces.find((w) => w.key === key);
            const matched = matchedProjectOf(ws);
            if (matched !== undefined) {
              const nextTab: LoopProjectTab =
                place.view.at === "project" ? place.view.tab : (place.view.over ?? "console");
              places.openLoopProject(matched.projectKey, nextTab, "sidebar");
            } else {
              places.leaveLoop();
            }
          }
        }}
        loopProject={currentLoopProject}
        loopAway={loopConnected === false}
        activeProjectTab={activeProjectTab}
        onOpenProjectTab={
          currentLoopProject !== undefined
            ? (tab) => places.openLoopProject(currentLoopProject.projectKey, tab, "sidebar")
            : undefined
        }
        list={nav.list}
        tree={sessionTree}
        selected={place.id === "sessions" ? nav.openKey : undefined}
        away={nav.away}
        showArchived={nav.showArchived}
        pinned={pinned}
        onSelectSession={(chosen) => {
          blankFocus.cancel();
          setTimelineReturn(undefined);
          const alreadyOpen =
            blank === undefined &&
            chosen.locationId === selectedLocation &&
            chosen.sessionId === selectedSession;
          if (place.id !== "sessions") places.leaveLoop();
          if (!alreadyOpen) void store.selectSession(chosen.locationId, chosen.sessionId);
        }}
        onNewTreeSession={(origin) => newSession("click", origin)}
        onSessionAction={(chosen, action) => {
          switch (action) {
            case "pin":
            case "unpin":
              pin(chosen, action === "pin", "sidebar");
              return;
            case "turn-into-ticket":
              void turnIntoTicket(chosen, "sidebar");
              return;
            case "archive":
            case "restore":
              void store.archiveSession(chosen.sessionId, action === "archive", chosen.locationId);
              return;
            case "delete":
              askDelete(chosen);
              return;
            default:
              action satisfies never;
          }
        }}
        onConnectLocation={(id) => void store.connectLocation(id)}
        onToggleArchived={() => nav.setShowArchived((v) => !v)}
        onShowAll={nav.showAllSessions}
        trust={trust.trusted}
        onTrust={(trusted) => {
          if (trusted) open("trust");
          else void trust.changeTrust(false);
        }}
      />
    </>
  );
  const { loopView } = places;
  const onTimeline =
    place.id === "loop" && loopView?.at === "project" && loopView.tab === "timeline";
  const onBoard =
    place.id === "loop" &&
    loopView !== undefined &&
    ((loopView.at === "project" && loopView.tab === "kanban") ||
      (loopView.at === "ticket" && (loopView.over === undefined || loopView.over === "kanban")));
  const loopProjectKey = loopView !== undefined ? viewProject(loopView) : undefined;
  const activeTimelinePanel =
    place.id === "loop" &&
    loopProjectKey !== undefined &&
    timelinePanel !== undefined &&
    timelinePanel.projectKey === loopProjectKey
      ? timelinePanel
      : undefined;
  const activeBoardChat =
    onBoard && boardChatPanel?.open && boardChatPanel.projectKey === loopView.projectKey
      ? boardChatPanel
      : undefined;
  const timelinePanelSession =
    activeTimelinePanel !== undefined && activeTimelinePanel.locationId !== undefined
      ? sessionsByLocation[activeTimelinePanel.locationId]?.find(
          (s) => s.sessionId === activeTimelinePanel.sessionId,
        )
      : undefined;
  const splitPanelOf =
    place.id === "sessions"
      ? panelKey
      : onTimeline
        ? `timeline:${loopView.projectKey}`
        : activeTimelinePanel !== undefined && loopProjectKey !== undefined
          ? `loop-session:${loopProjectKey}`
          : onBoard
            ? `board:${loopView.projectKey}`
            : undefined;

  return (
    <div data-slot="app" ref={appRef}>
      <AppShell
        layout={({ sidebar, main }) => (
          <SplitLayout
            controller={layout}
            panelOf={splitPanelOf}
            onSidebarWidth={(width) =>
              appRef.current?.style.setProperty("--cycle-sidebar-width", `${width}px`)
            }
            panelHidden={place.id !== "sessions"}
            panel={
              panelKey !== undefined && sidePanel?.open === true
                ? {
                    content: (
                      <SidePanel
                        locationId={session?.locationId ?? ""}
                        sessionId={session?.sessionId ?? ""}
                        state={sidePanel}
                        onShow={sessionPanel.showTab}
                        onClose={sessionPanel.closeTab}
                      />
                    ),
                    onClose: () => sessionPanel.toggleSidePanel("handle"),
                  }
                : undefined
            }
            auxPanel={
              activeTimelinePanel !== undefined
                ? {
                    label:
                      activeTimelinePanel.title ??
                      (timelinePanelSession !== undefined
                        ? sessionTitle(timelinePanelSession)
                        : t("loop.timeline.sessionPanel")),
                    content: (
                      <LoopSessionPanel
                        projectKey={activeTimelinePanel.projectKey}
                        locationId={activeTimelinePanel.locationId}
                        sessionId={activeTimelinePanel.sessionId}
                        title={activeTimelinePanel.title}
                        onClose={() => setTimelinePanel(undefined)}
                        onOpenFull={() => {
                          const { projectKey, sessionId } = activeTimelinePanel;
                          if (store.joinLoopSession(sessionId)) {
                            if (onTimeline) setTimelineReturn({ projectKey, sessionId });
                            setTimelinePanel(undefined);
                          }
                        }}
                      />
                    ),
                    onClose: () => setTimelinePanel(undefined),
                  }
                : activeBoardChat !== undefined
                  ? {
                      label:
                        activeBoardChat.active === "ticket" && activeBoardChat.ticket !== undefined
                          ? t("loop.ticketChat.title", { id: activeBoardChat.ticket.identifier })
                          : t("loop.projectChat.title"),
                      content: (
                        <LoopBoardChatPanel
                          active={activeBoardChat.active}
                          project={activeBoardChat.project}
                          ticket={activeBoardChat.ticket}
                          onSwitch={(next) => switchBoardChat(activeBoardChat.projectKey, next)}
                          onClose={closeBoardChat}
                          onRetryProject={() => openProjectChat(activeBoardChat.projectKey)}
                          onOpenProjectOrphan={(locationId, sessionId) =>
                            setBoardChatPanel((prev) =>
                              prev?.projectKey === activeBoardChat.projectKey
                                ? {
                                    ...prev,
                                    open: true,
                                    active: "project",
                                    project: { kind: "ready", locationId, sessionId },
                                  }
                                : prev,
                            )
                          }
                          onOpenFull={(locationId, sessionId) => {
                            places.leaveLoop();
                            void store.selectSession(locationId, sessionId);
                          }}
                          onOpenTicket={(projectKey, ticketKey) =>
                            places.showLoopView({
                              at: "ticket",
                              projectKey,
                              identifier: ticketKey,
                            })
                          }
                        />
                      ),
                      onClose: closeBoardChat,
                    }
                  : undefined
            }
            sidebar={sidebar}
            main={main}
          />
        )}
        sidebarLabel={sidebarLabel}
        sidebarCollapsed={sidebarCollapsed}
        toggle={sidebarToggle}
        sidebarActions={place.id === "sessions" || place.id === "loop" ? mainSidebar : null}
        sidebarNotices={<AppNotices />}
        topNotices={<AppNotices at="top" />}
        banner={place.id === "sessions" ? null : errorBanner}
        footer={<AccountMenu onSettings={() => places.openSettings()} />}
      >
        {}
        <Place id="sessions" active={place.id === "sessions"}>
          <ShellNotices>
            <SessionNotices
              locationId={selectedLocation}
              shows={blank !== undefined ? "blank" : view !== undefined ? "session" : "nothing"}
            />
            {blank === undefined ? <WorktreeSetupNotice worktree={session?.worktree} /> : null}
            {}
            {blank === undefined &&
            timelineReturn !== undefined &&
            session?.sessionId === timelineReturn.sessionId ? (
              <NoticeLine
                kind="loop-timeline-return"
                tone="info"
                icon={<TimelineIcon />}
                text={t("loop.timeline.viewingLoopSession")}
                action={{
                  label: t("loop.timeline.backToTimeline"),
                  onAction: () => {
                    const back = timelineReturn.projectKey;
                    setTimelineReturn(undefined);
                    places.openLoopProject(back, "timeline", "timeline");
                  },
                }}
              />
            ) : null}
            {blank === undefined && view !== undefined ? (
              <ContinueNotice
                key={viewKey(view.locationId, view.sessionId)}
                locationId={view.locationId}
                sessionId={view.sessionId}
                sessionKey={viewKey(view.locationId, view.sessionId)}
                idle={activity === "idle"}
                connected={connected}
                context={context}
              />
            ) : null}
          </ShellNotices>
          {blank !== undefined ? (
            <BlankConversationView
              blank={blank}
              locations={connectedLocations}
              recent={nav.blankRecent}
              connected={connected}
              follow={sent}
              onSent={() => {
                blankFocus.noteSent();
                setSent((n) => n + 1);
              }}
              onOpenHarnessSettings={places.openHarnessSettings}
            />
          ) : null}
          {blank === undefined && session !== undefined ? (
            <SessionHeader
              session={session}
              renaming={renaming === sessionKey(session)}
              onRenaming={(editing) => setRenaming(editing ? sessionKey(session) : undefined)}
              pinned={pinned.has(sessionKey(session))}
              onPin={(on) => pin(session, on, "header")}
              onTurnIntoTicket={() => void turnIntoTicket(session, "header")}
              onSettings={() => open("settings")}
              onDelete={() => askDelete(session)}
              panel={sessionPanel}
            />
          ) : null}
          {blank !== undefined ? null : view !== undefined ? (
            <OpenConversation
              key={viewKey(view.locationId, view.sessionId)}
              sessionKey={viewKey(view.locationId, view.sessionId)}
              follow={sent}
              loading={loading}
              awaitingApproval={activity === "requires_action"}
              onOpenSession={(locationId, sessionId) => {
                if (
                  sessionsByLocation[locationId]?.find((s) => s.sessionId === sessionId)?.archived
                )
                  nav.setShowArchived(true);
                nav.followOpen();
              }}
              onOpenTicket={(projectKey, ticketKey) =>
                places.showLoopView({
                  at: "ticket",
                  projectKey,
                  identifier: ticketKey,
                })
              }
            />
          ) : (
            <NoSession
              locationId={selectedLocation}
              state={locationState}
              error={selectedLocation !== undefined ? status[selectedLocation]?.error : undefined}
              incompatible={
                selectedLocation !== undefined &&
                status[selectedLocation]?.incompatible !== undefined
              }
              onNewSession={connectedLocations.length > 0 ? () => newSession() : undefined}
            />
          )}
          <PendingRequest
            sessionKey={
              view !== undefined && !loading ? viewKey(view.locationId, view.sessionId) : undefined
            }
            permissions={permissions ?? NO_PERMISSIONS}
            conversation={askerConversation}
            connected={connected}
          />
          {view !== undefined ? (
            <Composer
              key={`composer:${viewKey(view.locationId, view.sessionId)}`}
              locationId={view.locationId}
              sessionId={view.sessionId}
              sessionKey={viewKey(view.locationId, view.sessionId)}
              canAttach={agent?.promptCapabilities?.image != null}
              canAttachFiles={agent?.promptCapabilities?.embeddedContext != null}
              settings={
                sessionSchema !== undefined && session !== undefined
                  ? { schema: sessionSchema, value: session.config ?? {}, live: true }
                  : undefined
              }
              onSetting={(key, value) => store.setSessionConfig(key, value)}
              canSteer={agent?.steer === true}
              enabled={!loading}
              connected={connected}
              activity={activity}
              plan={plan}
              context={context}
              planUsage={planUsage}
              onSent={() => setSent((n) => n + 1)}
            />
          ) : null}
        </Place>
        {}
        {loopView !== undefined ? (
          <Place id="loop" active={place.id === "loop"}>
            <LoopMain
              view={loopView}
              onView={(next) => {
                if (next.at === "ticket" && loopView.at === "overview")
                  syncWorkspaceForProject(next.projectKey);
                places.showLoopView(next);
              }}
              onOpenProject={(projectKey, tab, from) => {
                syncWorkspaceForProject(projectKey);
                places.openLoopProject(projectKey, tab, from);
              }}
              onBack={places.loopBack}
              onClose={places.leaveLoop}
              activeTimelineSessionId={activeTimelinePanel?.sessionId}
              onOpenTimelineSession={(projectKey, locationId, sessionId, title) => {
                closeBoardChat();
                setTimelinePanel({ projectKey, locationId, sessionId, title });
              }}
              onCloseTimelineSession={() => setTimelinePanel(undefined)}
              projectChatOpen={
                activeBoardChat !== undefined && activeBoardChat.active === "project"
              }
              boardChatOpen={activeBoardChat !== undefined}
              activeTicketChatId={
                activeBoardChat !== undefined && activeBoardChat.active === "ticket"
                  ? activeBoardChat.ticket?.identifier
                  : undefined
              }
              onToggleProjectChat={toggleProjectChat}
              onOpenTicketChat={openTicketChat}
              onCloseProjectChat={closeBoardChat}
              locationId={selectedLocation}
              onOpenDocument={(loc, docId, ver) => {
                store.track("doc_opened", { from: "documents" });
                places.openStoredDoc(loc, docId, ver);
              }}
              active={place.id === "loop"}
            />
          </Place>
        ) : null}
        {place.id === "settings" ? (
          <Place id="settings" active>
            <SettingsPage
              section={place.section}
              onSection={places.showSection}
              harnessAgent={place.harness.agent}
              harnessFrom={place.harness.from}
              onHarnessAgent={places.showHarnessAgent}
              onClose={places.leavePage}
              backLabel={backLabel}
              locations={locations}
              status={status}
              agents={agentsByLocation}
              locationId={place.harness.location ?? selectedLocation}
              onAddLocation={() => {
                setTargetLocation(undefined);
                open("add-location");
              }}
              onEditLocation={(id) => {
                setTargetLocation(id);
                open("edit-location");
              }}
              onRemoveLocation={(id) => {
                setTargetLocation(id);
                open("remove-location");
              }}
            />
          </Place>
        ) : null}
        {place.id === "doc" ? (
          <Place id="doc" active>
            <StoredDocPage
              key={place.documentId}
              locationId={place.locationId}
              documentId={place.documentId}
              version={place.version}
              onVersionChange={(version) =>
                places.openStoredDoc(place.locationId, place.documentId, version)
              }
              onClose={places.leaveDoc}
            />
          </Place>
        ) : null}
        {place.id === "connectors" ? (
          <Place id="connectors" active>
            <ConnectorsPage
              section={place.section}
              onSection={places.showConnectorsSection}
              onClose={places.leavePage}
              backLabel={backLabel}
              locations={locations}
              status={status}
              locationId={selectedLocation}
              onShowLocations={() => places.openSettings("click", "locations")}
            />
          </Place>
        ) : null}
      </AppShell>

      <SearchDialog
        open={panel === "search"}
        onOpenChange={(open) => !open && close()}
        locations={locations}
        status={status}
        sessions={sessionsByLocation}
        agents={agentsByLocation}
        knownLoopSessionIds={knownLoopSessionIds}
        onPick={async (locationId, sessionId) => {
          blankFocus.cancel();
          if (sessionsByLocation[locationId]?.find((s) => s.sessionId === sessionId)?.archived)
            nav.setShowArchived(true);
          nav.followOpen();
          places.closePage();
          await store.selectSession(locationId, sessionId);
        }}
        onNewSession={() => {
          close();
          newSession();
        }}
      />
      {trust.folder !== undefined ? (
        <ConfirmDialog
          open={panel === "trust"}
          onOpenChange={(open) => !open && close()}
          title={t("trust.title")}
          description={t("trust.description", {
            location: locations.find((h) => h.id === trust.folder?.locationId)?.name ?? "",
          })}
          detail={trust.folder.cwd}
          confirmLabel={t("trust.confirm")}
          onConfirm={() => trust.changeTrust(true)}
        />
      ) : null}
      <LocationDialog
        open={panel === "add-location" || panel === "edit-location"}
        onOpenChange={(open) => !open && close()}
        editing={panel === "edit-location" ? editingLocation : undefined}
        existingIds={locationIds}
        onSave={store.saveLocation}
      />
      {removingLocation !== undefined ? (
        <ConfirmDialog
          open={panel === "remove-location"}
          onOpenChange={(open) => !open && close()}
          title={t("location.removeTitle", { name: removingLocation.name })}
          description={t("location.removeDescription", { name: removingLocation.name })}
          confirmLabel={t("location.removeConfirm")}
          destructive
          onConfirm={() => store.removeLocation(removingLocation.id)}
        />
      ) : null}
      {deleting !== undefined ? (
        <ConfirmDialog
          open={panel === "delete"}
          onOpenChange={(open) => !open && close()}
          title={t("session.deleteTitle")}
          description={
            unsaved === undefined
              ? t("session.deleteDescription")
              : t("session.deleteUnsaved", {
                  files: unsaved.files.length,
                  commits: unsaved.commits.length,
                })
          }
          {...(unsaved !== undefined
            ? { detail: [...unsaved.files.slice(0, 8), ...unsaved.commits.slice(0, 4)].join("\n") }
            : {})}
          confirmLabel={
            unsaved === undefined ? t("session.deleteConfirm") : t("session.deleteDiscard")
          }
          destructive
          onConfirm={async () => {
            const done = await store.deleteSession(
              deleting.sessionId,
              deleting.locationId,
              unsaved !== undefined,
            );
            if (typeof done === "object") {
              setUnsaved(done);
              return t("session.deleteUnsavedRefused");
            }
            if (done === undefined) pins.set(sessionKey(deleting), false);
            return done;
          }}
        />
      ) : null}
      {session !== undefined && panel === "settings" ? (
        <SessionSettings connected={connected} onClose={close} />
      ) : null}
      <ToastRegion side="bottom" align="center" />
    </div>
  );
}
