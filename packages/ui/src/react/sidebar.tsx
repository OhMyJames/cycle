import { Button } from "@ui-sdk/react/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/react/menu";
import type {
  LocationConfig,
  LocationStatus,
  LoopProjectInfo,
  SessionOrigin,
  SessionSummary,
} from "../api.ts";
import type { SessionTree } from "../session-tree.ts";
import type { Elsewhere, SessionList, Workspace } from "../sessions.ts";
import { useI18n } from "./i18n.tsx";
import {
  ConsoleIcon,
  FileIcon,
  KanbanIcon,
  MoreIcon,
  PlugIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  TimelineIcon,
} from "./icons.tsx";
import { type LoopProjectTab, projectTabsFor } from "./loop-nav.ts";
import { type Away, type RowAction, SessionListView, SessionTreeView } from "./session-list.tsx";
import { LOCATION_STATE, StatusDot } from "./status.tsx";
import { Tip } from "./tip.tsx";
import { WorkspaceSwitcher } from "./workspace-switcher.tsx";

export type SidebarActionsProps = {
  locations: LocationConfig[];
  status: Record<string, LocationStatus>;
  onNewSession: () => void;
  onSearch: () => void;
  onConnectors?: () => void;
  onLoop?: () => void;
  loopOverviewActive?: boolean;
  loopNoticeCount?: number;
};

export type SessionsNavProps = {
  locations: LocationConfig[];
  status: Record<string, LocationStatus>;
  workspaces: readonly Workspace[];
  current: Workspace | undefined;
  elsewhere: Elsewhere;
  onChooseWorkspace: (workspaceKey: string) => void;
  loopProject?: LoopProjectInfo | undefined;
  loopAway?: boolean | undefined;
  activeProjectTab?: LoopProjectTab | undefined;
  onOpenProjectTab?: ((tab: LoopProjectTab) => void) | undefined;
  list: SessionList;
  tree?: SessionTree | undefined;
  selected: string | undefined;
  away: ReadonlyMap<string, Away>;
  showArchived: boolean;
  pinned: ReadonlySet<string>;
  onSelectSession: (session: SessionSummary) => void;
  onNewTreeSession?: ((origin: SessionOrigin | undefined) => void) | undefined;
  onSessionAction: (session: SessionSummary, action: RowAction) => void;
  onConnectLocation: (locationId: string) => void;
  onToggleArchived: () => void;
  onShowAll: () => void;
  trust?: boolean | null | undefined;
  onTrust?: (trusted: boolean) => void;
};

export const MOD = /Mac/.test(globalThis.navigator?.userAgent ?? "") ? "⌘" : "Ctrl+";

export function SidebarActions(props: SidebarActionsProps) {
  const { t } = useI18n();
  const connected = props.locations.filter((h) => props.status[h.id]?.state === "connected");
  const loopActive = props.loopOverviewActive === true;
  return (
    <div data-slot="sidebar-actions">
      <Button
        data-variant="ghost"
        data-kind="sidebar-action"
        disabled={connected.length === 0}
        aria-label={t("sidebar.newSession")}
        title={`${t("sidebar.newSession")}  ${MOD}N`}
        onClick={props.onNewSession}
      >
        <PlusIcon />
        {t("sidebar.newShort")}
        <kbd>{MOD}N</kbd>
      </Button>
      <Button
        data-variant="ghost"
        data-kind="sidebar-action"
        aria-label={t("search.open")}
        title={`${t("search.open")}  ${MOD}K`}
        onClick={props.onSearch}
      >
        <SearchIcon />
        {t("sidebar.searchShort")}
        <kbd>{MOD}K</kbd>
      </Button>
      {props.onConnectors !== undefined ? (
        <Button
          data-variant="ghost"
          data-kind="sidebar-action"
          data-page-open="connectors"
          onClick={props.onConnectors}
        >
          <PlugIcon />
          {t("connectors.open")}
        </Button>
      ) : null}
      {props.onLoop !== undefined ? (
        <Button
          data-variant="ghost"
          data-kind="sidebar-action"
          data-page-open="loop"
          aria-current={loopActive ? "page" : undefined}
          data-selected={loopActive ? "" : undefined}
          aria-description={
            props.loopNoticeCount !== undefined && props.loopNoticeCount > 0
              ? t("loop.notices.count", { count: props.loopNoticeCount })
              : undefined
          }
          onClick={props.onLoop}
        >
          <RefreshIcon />
          <span>{t("loop.open")}</span>
          {props.loopNoticeCount !== undefined && props.loopNoticeCount > 0 ? (
            <span data-slot="loop-nav-badge" aria-hidden="true">
              {props.loopNoticeCount}
            </span>
          ) : null}
        </Button>
      ) : null}
    </div>
  );
}

export function SessionsNav(props: SessionsNavProps) {
  const { t } = useI18n();
  const connected = props.locations.filter((h) => props.status[h.id]?.state === "connected");
  const apart = props.locations.filter((h) => props.away.has(h.id));
  const loopAway = props.loopAway === true;
  return (
    <>
      {}
      <div data-slot="location-bar">
        <WorkspaceSwitcher
          workspaces={props.workspaces}
          current={props.current}
          elsewhere={props.elsewhere}
          locations={props.locations}
          status={props.status}
          onChoose={props.onChooseWorkspace}
        />
        {}
        {props.trust !== undefined && props.onTrust !== undefined ? (
          <Menu
            onAction={(value) => {
              if (value === "trust") props.onTrust?.(true);
              else if (value === "untrust") props.onTrust?.(false);
            }}
          >
            <Tip label={t("workspace.actions")}>
              <MenuTrigger data-variant="ghost">
                <MoreIcon />
              </MenuTrigger>
            </Tip>
            <MenuContent>
              <MenuItem value={props.trust === true ? "untrust" : "trust"}>
                {t(props.trust === true ? "trust.untrust" : "trust.trust")}
              </MenuItem>
            </MenuContent>
          </Menu>
        ) : null}
      </div>
      {props.loopProject !== undefined && props.onOpenProjectTab !== undefined ? (
        <section data-slot="project-nav" aria-label={t("loop.projectNav")}>
          {projectTabsFor(true).map((tab) => {
            const Icon =
              tab === "console"
                ? ConsoleIcon
                : tab === "kanban"
                  ? KanbanIcon
                  : tab === "timeline"
                    ? TimelineIcon
                    : FileIcon;
            return (
              <button
                key={tab}
                type="button"
                data-slot="project-nav-item"
                data-kind={`project-nav-${tab}`}
                aria-current={props.activeProjectTab === tab ? "page" : undefined}
                disabled={loopAway}
                onClick={() => props.onOpenProjectTab?.(tab)}
              >
                <Icon />
                <span>{t(`loop.tab.${tab}`)}</span>
                {loopAway ? <span data-slot="loop-nav-note">{t("loop.offline.note")}</span> : null}
              </button>
            );
          })}
        </section>
      ) : null}
      {apart.map((h) => {
        const state = props.status[h.id];
        const how = LOCATION_STATE[state?.state ?? "closed"];
        const line = t("location.status", { location: h.name, state: t(how.word) });
        return (
          <span
            key={h.id}
            data-slot="location-state"
            data-state={state?.state ?? "closed"}
            role="status"
          >
            <StatusDot tone={how.tone} shape={how.shape} />
            <span data-slot="location-name" title={line}>
              {line}
            </span>
            {state?.error !== undefined && (state?.state ?? "closed") === "closed" ? (
              <span data-slot="hint" title={state.error}>
                {state.error}
              </span>
            ) : null}
            {(state?.state ?? "closed") === "closed" ? (
              <Button data-variant="ghost" onClick={() => props.onConnectLocation(h.id)}>
                {t("location.connectAgain")}
              </Button>
            ) : null}
          </span>
        );
      })}
      {}
      <div data-slot="sidebar-scroll">
        {props.tree !== undefined ? (
          <SessionTreeView
            key={props.tree.projectKey}
            tree={props.tree}
            selected={props.selected}
            away={props.away}
            pinned={props.pinned}
            canCreate={connected.length > 0}
            onSelect={props.onSelectSession}
            onNewSession={props.onNewTreeSession}
            onShowAll={props.onShowAll}
            onAction={props.onSessionAction}
          />
        ) : props.list.order.length > 0 ? (
          <SessionListView
            list={props.list}
            selected={props.selected}
            away={props.away}
            pinned={props.pinned}
            onSelect={props.onSelectSession}
            onShowAll={props.onShowAll}
            onAction={props.onSessionAction}
          />
        ) : (
          <p data-slot="hint">
            {t(
              connected.length === 0 && props.locations.length > 0
                ? "sessions.unavailable"
                : "sessions.empty",
            )}
          </p>
        )}
        <button type="button" data-slot="list-toggle" onClick={props.onToggleArchived}>
          {t(props.showArchived ? "sessions.hideArchived" : "sessions.showArchived")}
        </button>
      </div>
    </>
  );
}

export { sessionTitle } from "./session-list.tsx";
