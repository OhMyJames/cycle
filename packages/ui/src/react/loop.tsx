import { isComposing } from "@ui-sdk/core";
import { Button } from "@ui-sdk/react/button";
import { useEffect, useRef, useState } from "react";
import type { LoopBoardColumn, LoopProjectInfo, LoopRunsAnswer } from "../api.ts";
import { DocumentsPage } from "./documents-page.tsx";
import { useI18n } from "./i18n.tsx";
import { ChevronRightIcon, RefreshIcon } from "./icons.tsx";
import { Board } from "./loop-board.tsx";
import { LoopConsole } from "./loop-console.tsx";
import { type LoopProjectTab, type LoopView, up, viewProject } from "./loop-nav.ts";
import { LoopTimeline } from "./loop-timeline.tsx";
import { PageGroup, PageRows } from "./page-layout.tsx";
import { ShellNotices, ShellTitle } from "./shell.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";

const NOTICES_REFRESH_MS = 30_000;
const STATE_OF = {
  backlog: "backlog",
  todo: "unstarted",
  doing: "started",
  done: "completed",
} as const;
const COLUMNS = ["doing", "todo", "backlog", "done"] as const;

const countOf = (columns: LoopBoardColumn[], c: keyof typeof STATE_OF): number =>
  columns
    .filter((col) => col.stateType === STATE_OF[c])
    .reduce((n, col) => n + col.tickets.length, 0);
const pendingCountOf = (columns: LoopBoardColumn[]): number =>
  columns
    .filter((col) => col.stateType === "backlog")
    .reduce((n, col) => n + col.tickets.filter((tk) => tk.pending !== undefined).length, 0);

function RunState({ runs, projectKey }: { runs: LoopRunsAnswer | undefined; projectKey: string }) {
  const { t } = useI18n();
  if (runs === undefined) return null;
  const state =
    runs.kind === "ok" && (runs.running[projectKey]?.length ?? 0) > 0 ? "running" : "idle";
  return (
    <span data-slot="loop-run" data-kind="loop-run" data-state={state}>
      {t(`loop.run.${state}`)}
    </span>
  );
}

function Overview({
  projects,
  away,
  onOpenProject,
}: {
  projects: LoopProjectInfo[];
  away: boolean;
  onOpenProject: (projectKey: string) => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const boards = useAppState((s) => s.loop.boards);
  const runs = useAppState((s) => s.loop.runs);
  const allNotices = useAppState((s) => s.loop.notices);
  const [refreshing, setRefreshing] = useState(false);

  const refreshAll = async () => {
    setRefreshing(true);
    try {
      await store.loadLoopProjects();
      await Promise.all(
        projects.flatMap((p) => [
          store.loadLoopBoard(p.projectKey),
          store.loadLoopNotices(p.projectKey),
        ]),
      );
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div data-slot="loop-overview" data-kind="loop-overview">
      <section data-slot="loop-projects" aria-label={t("loop.projects")}>
        <PageGroup
          title={t("loop.projects")}
          action={
            <Button
              data-variant="outline"
              data-kind="loop-refresh"
              data-busy={refreshing ? "" : undefined}
              disabled={refreshing || away}
              onClick={() => void refreshAll()}
            >
              <RefreshIcon size={14} />
              <span>{t("loop.reload")}</span>
            </Button>
          }
        >
          <PageRows>
            <ul data-slot="loop-project-list">
              {projects.map((p) => {
                const board = boards[p.projectKey];
                const boardOk = board !== undefined && board !== "loading" && board.kind === "ok";
                const pending = boardOk ? pendingCountOf(board.columns) : 0;
                const answer = allNotices[p.projectKey];
                const needs =
                  (answer?.kind === "ok"
                    ? answer.notices.filter((n) => n.kind !== "operator").length
                    : 0) + pending;
                return (
                  <li key={p.projectKey} data-slot="loop-project-row" data-project={p.projectKey}>
                    <button
                      type="button"
                      data-slot="loop-project-open"
                      disabled={away}
                      onClick={() => onOpenProject(p.projectKey)}
                    >
                      <span data-slot="loop-project-info">
                        <span data-slot="loop-project-title">
                          <span data-slot="loop-project-name">{p.name}</span>
                          <span data-slot="loop-project-key">{p.projectKey}</span>
                          <RunState runs={runs} projectKey={p.projectKey} />
                        </span>
                        <span data-slot="loop-repo">{p.repo.displayName}</span>
                      </span>
                      {needs > 0 ? (
                        <span data-slot="loop-project-needs" data-kind="loop-project-needs">
                          {t("loop.project.needs", { count: needs })}
                        </span>
                      ) : null}
                      {board === undefined || board === "loading" ? (
                        <span data-slot="loop-repo">{away ? "" : t("loop.loading")}</span>
                      ) : boardOk ? (
                        <span data-slot="loop-project-counts">
                          {pending > 0 ? (
                            <span data-slot="loop-pending-badge">
                              <span data-slot="loop-pending-dot" aria-hidden="true" />
                              {t("loop.pending")} {pending}
                            </span>
                          ) : null}
                          {COLUMNS.map((c) => [c, countOf(board.columns, c)] as const)
                            .filter(([, n]) => n > 0)
                            .map(([c, n]) => (
                              <span key={c} data-slot="loop-project-count" data-column={c}>
                                <span data-slot="loop-count-dot" aria-hidden="true" />
                                {t(`loop.col.${c}`)} <strong>{n}</strong>
                              </span>
                            ))}
                        </span>
                      ) : null}
                      <ChevronRightIcon size={14} />
                    </button>
                    {board !== undefined && board !== "loading" && board.kind !== "ok" ? (
                      <span data-slot="loop-project-failed" data-kind="loop-project-failed">
                        <span data-slot="loop-problem">
                          {t(
                            board.kind === "no_server"
                              ? "loop.offline.title"
                              : "loop.unreachable.title",
                          )}
                        </span>
                        <Button
                          data-variant="outline"
                          aria-label={`${t("loop.reload")} ${p.name}`}
                          onClick={() => void store.loadLoopBoard(p.projectKey)}
                        >
                          {t("loop.reload")}
                        </Button>
                      </span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </PageRows>
        </PageGroup>
      </section>
    </div>
  );
}

export function LoopMain({
  view,
  onView,
  onOpenProject,
  onBack,
  onClose,
  activeTimelineSessionId,
  onOpenTimelineSession,
  onCloseTimelineSession,
  projectChatOpen = false,
  boardChatOpen,
  activeTicketChatId,
  onToggleProjectChat,
  onOpenTicketChat,
  onCloseProjectChat,
  locationId,
  onOpenDocument,
  active = true,
}: {
  view: LoopView;
  onView: (view: LoopView) => void;
  onOpenProject?: (
    projectKey: string,
    tab: LoopProjectTab,
    from: "overview" | "sidebar" | "timeline",
  ) => void;
  onBack: () => void;
  onClose: () => void;
  activeTimelineSessionId?: string | undefined;
  onOpenTimelineSession?: (
    projectKey: string,
    locationId: string | undefined,
    sessionId: string,
    title?: string,
  ) => void;
  onCloseTimelineSession?: () => void;
  projectChatOpen?: boolean | undefined;
  boardChatOpen?: boolean | undefined;
  activeTicketChatId?: string | undefined;
  onToggleProjectChat?: ((projectKey: string) => void) | undefined;
  onOpenTicketChat?:
    | ((projectKey: string, identifier: string, locationId: string, sessionId: string) => void)
    | undefined;
  onCloseProjectChat?: (() => void) | undefined;
  locationId?: string | undefined;
  onOpenDocument?: (locationId: string, documentId: string, version?: number) => void;
  active?: boolean;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const loop = useAppState((s) => s.loop);
  const { projects, connected } = loop;

  useEffect(() => {
    void store.loadLoopProjects();
    void store.loadLoopRuns();
  }, [store]);

  const projectKey = viewProject(view);
  const chosen = projects.find((p) => p.projectKey === projectKey);
  const chosenKey = chosen?.projectKey;
  const isTimeline = view.at === "project" && view.tab === "timeline";
  const isDocuments = view.at === "project" && view.tab === "documents";
  const isConsole =
    (view.at === "project" && view.tab === "console") ||
    (view.at === "ticket" && view.over === "console");
  const allKeys = projects.map((p) => p.projectKey).join("\n");

  const openProject = (
    key: string,
    tab: LoopProjectTab,
    from: "overview" | "sidebar" | "timeline",
  ) => {
    if (onOpenProject !== undefined) onOpenProject(key, tab, from);
    else onView({ at: "project", projectKey: key, tab });
  };

  useEffect(() => {
    if (connected !== true) return;
    if (chosenKey !== undefined) {
      if (!isTimeline && !isDocuments) void store.loadLoopBoard(chosenKey);
    } else for (const key of allKeys.split("\n")) if (key !== "") void store.loadLoopBoard(key);
  }, [store, chosenKey, isTimeline, isDocuments, connected, allKeys]);

  const waiting = useAppState((s) =>
    Object.values(s.sessions)
      .flat()
      .filter((x) => x.state === "requires_action")
      .map((x) => x.sessionId)
      .sort()
      .join(),
  );
  useEffect(() => {
    if (connected !== true) return;
    const read = () => {
      for (const key of allKeys.split("\n")) if (key !== "") void store.loadLoopNotices(key);
    };
    read();
    void waiting;
    const timer = setInterval(read, NOTICES_REFRESH_MS);
    return () => clearInterval(timer);
  }, [store, connected, allKeys, waiting]);

  const request = loop.request;
  const requestedBoard = request === undefined ? undefined : loop.boards[request.projectKey];
  useEffect(() => {
    if (request === undefined || connected !== true) return;
    const unknown = !projects.some((p) => p.projectKey === request.projectKey);
    const failed = typeof requestedBoard === "object" && requestedBoard.kind !== "ok";
    if (unknown || failed) store.takeLoopRequest(request.n);
  }, [store, request, requestedBoard, connected, projects]);

  const latest = useRef({
    onBack,
    view,
    activeTimelineSessionId,
    onCloseTimelineSession,
    boardChatOpen: boardChatOpen ?? projectChatOpen,
    onCloseProjectChat,
  });
  latest.current = {
    onBack,
    view,
    activeTimelineSessionId,
    onCloseTimelineSession,
    boardChatOpen: boardChatOpen ?? projectChatOpen,
    onCloseProjectChat,
  };
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isComposing(event)) return;
      const target = event.target as Node | null;
      const inPanel =
        target instanceof Element && target.closest('[data-slot="loop-session-panel"]') !== null;
      const inLoop =
        inPanel ||
        (target instanceof Element &&
          target.closest('[data-slot="main"], [data-slot="sidebar"]') !== null);
      if (target !== null && target !== document.body && !inLoop) return;
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="select-content"], [data-slot="picker"]',
        ) !== null
      )
        return;
      const cur = latest.current;
      if (cur.activeTimelineSessionId !== undefined && cur.onCloseTimelineSession !== undefined) {
        event.preventDefault();
        cur.onCloseTimelineSession();
        return;
      }
      if (
        cur.boardChatOpen &&
        cur.onCloseProjectChat !== undefined &&
        (inPanel || (cur.view.at === "project" && cur.view.tab === "kanban"))
      ) {
        event.preventDefault();
        cur.onCloseProjectChat();
        return;
      }
      if (up(cur.view) === undefined) return;
      event.preventDefault();
      cur.onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  const away = connected === false;
  const openIdentifier =
    chosen !== undefined && view.at === "ticket" && view.projectKey === chosen.projectKey
      ? view.identifier
      : undefined;

  return (
    <>
      <ShellTitle>
        {chosen === undefined ? (
          <h1 data-slot="loop-heading">{t("loop.overview")}</h1>
        ) : (
          <nav data-slot="loop-crumbs" aria-label={t("loop.crumbs")}>
            <button
              type="button"
              data-slot="loop-crumb"
              onClick={() =>
                onView(
                  view.at === "ticket"
                    ? { at: "project", projectKey: chosen.projectKey, tab: view.over ?? "kanban" }
                    : { at: "overview" },
                )
              }
            >
              {chosen.name}
            </button>
            <span aria-hidden="true">/</span>
            <span aria-current="page">
              {openIdentifier ??
                t(
                  `loop.tab.${view.at === "project" ? view.tab : view.at === "ticket" ? (view.over ?? "kanban") : "kanban"}`,
                )}
            </span>
          </nav>
        )}
      </ShellTitle>
      {away ? (
        <ShellNotices>
          <div data-slot="loop-offline-banner">
            <StateBlock
              tone="away"
              size="inline"
              title={t("loop.offline.title")}
              body={t("loop.offline.body")}
              action={{ label: t("loop.reload"), onAction: () => void store.loadLoopProjects() }}
            />
          </div>
        </ShellNotices>
      ) : null}
      <div
        data-slot="page-body"
        data-kind="loop-body"
        data-full={chosen !== undefined && !isTimeline && !isDocuments ? "" : undefined}
      >
        {chosen !== undefined && isDocuments ? (
          <div data-slot="page-column">
            <DocumentsPage
              key={chosen.projectKey}
              projectKey={chosen.projectKey}
              locationId={locationId}
              onOpenDocument={(loc, docId, ver) => onOpenDocument?.(loc, docId, ver)}
            />
          </div>
        ) : chosen !== undefined && isTimeline ? (
          <LoopTimeline
            key={chosen.projectKey}
            projectKey={chosen.projectKey}
            activeSessionId={activeTimelineSessionId}
            onOpenTicket={(identifier) =>
              onView({ at: "ticket", projectKey: chosen.projectKey, identifier })
            }
            onOpenKanban={() => openProject(chosen.projectKey, "kanban", "timeline")}
            onOpenSession={(k, loc, sid) => onOpenTimelineSession?.(k, loc, sid)}
          />
        ) : chosen !== undefined && isConsole ? (
          <LoopConsole
            key={chosen.projectKey}
            projectKey={chosen.projectKey}
            locationId={locationId}
            answer={loop.boards[chosen.projectKey]}
            openIdentifier={openIdentifier}
            onOpen={(identifier) =>
              onView({ at: "ticket", projectKey: chosen.projectKey, identifier, over: "console" })
            }
            onBack={onBack}
            onChatStarted={onClose}
            onOpenLoopSession={
              onOpenTimelineSession
                ? (sid, title) =>
                    onOpenTimelineSession(
                      chosen.projectKey,
                      store.findLoopSessionLocation(sid),
                      sid,
                      title,
                    )
                : undefined
            }
          />
        ) : chosen !== undefined ? (
          <Board
            projectKey={chosen.projectKey}
            locationId={locationId}
            answer={loop.boards[chosen.projectKey]}
            openIdentifier={openIdentifier}
            projectChatOpen={projectChatOpen}
            activeTicketChatId={activeTicketChatId}
            onToggleProjectChat={
              onToggleProjectChat ? () => onToggleProjectChat(chosen.projectKey) : undefined
            }
            onOpenTicketChat={
              onOpenTicketChat
                ? (identifier, loc, sid) =>
                    onOpenTicketChat(chosen.projectKey, identifier, loc, sid)
                : undefined
            }
            onOpenLoopSession={
              onOpenTimelineSession
                ? (sid, title) =>
                    onOpenTimelineSession(
                      chosen.projectKey,
                      store.findLoopSessionLocation(sid),
                      sid,
                      title,
                    )
                : undefined
            }
            onOpen={(identifier) =>
              onView({ at: "ticket", projectKey: chosen.projectKey, identifier })
            }
            onOpenConsole={() =>
              onView({ at: "project", projectKey: chosen.projectKey, tab: "console" })
            }
            onBack={onBack}
            onChatStarted={onClose}
          />
        ) : (
          <div data-slot="page-column">
            {projects.length === 0 ? (
              connected === undefined ? (
                <StateBlock tone="loading" title={t("loop.loading")} />
              ) : away ? null : (
                <StateBlock
                  tone="empty"
                  title={t("loop.noProjects.title")}
                  body={t("loop.noProjects.body")}
                  action={{
                    label: t("loop.reload"),
                    onAction: () => void store.loadLoopProjects(),
                  }}
                />
              )
            ) : (
              <Overview
                projects={projects}
                away={away}
                onOpenProject={(key) => openProject(key, "console", "overview")}
              />
            )}
          </div>
        )}
      </div>
    </>
  );
}
