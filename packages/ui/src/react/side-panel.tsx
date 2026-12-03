import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@ui-sdk/react/menu";
import type { ReactNode } from "react";
import type { MessageKey } from "../messages/en-US.ts";
import {
  CLOSED,
  isTab,
  PANEL_TABS,
  type PanelTabId,
  type PanelTabKind,
  type SidePanelState,
} from "../side-panel.ts";
import { viewKey } from "../store/store.ts";
import { neighbourOf, type TerminalTab, tabLabels, terminalTab } from "../terminals.ts";
import { BrowserPanel } from "./browser-panel.tsx";
import { Diff } from "./diff.tsx";
import { Files } from "./files.tsx";
import { useI18n } from "./i18n.tsx";
import { DiffIcon, FolderIcon, GlobeIcon, OverviewIcon, PlusIcon, TerminalIcon } from "./icons.tsx";
import { Overview } from "./overview.tsx";
import { PanelTabs } from "./panel-tabs.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { TerminalView } from "./terminal.tsx";
import { Tip } from "./tip.tsx";

const LABEL: Record<PanelTabKind, MessageKey> = {
  overview: "panel.tab.overview",
  files: "panel.tab.files",
  diff: "panel.tab.diff",
  browser: "panel.tab.browser",
};

const ICON: Record<PanelTabKind, ReactNode> = {
  overview: <OverviewIcon size={14} />,
  files: <FolderIcon size={14} />,
  diff: <DiffIcon size={14} />,
  browser: <GlobeIcon size={14} />,
};

const contentOf = (tab: PanelTabKind) => {
  switch (tab) {
    case "overview":
      return <Overview />;
    case "files":
      return <Files />;
    case "diff":
      return <Diff />;
    case "browser":
      return <BrowserPanel />;
  }
};

const NONE: readonly TerminalTab[] = [];

export const FIRST_SIZE = { cols: 80, rows: 24 };

export function SidePanel({
  locationId,
  sessionId,
  state,
  onShow,
  onClose,
}: {
  locationId: string;
  sessionId: string;
  state: SidePanelState;
  onShow: (tab: PanelTabId) => void;
  onClose: (tab: PanelTabKind, next: PanelTabId | undefined) => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const key = viewKey(locationId, sessionId);
  const listed = useAppState((s) => s.terminals[key]);
  const terminals = listed ?? NONE;
  const canOpen = useAppState(
    (s) =>
      s.status[locationId]?.capabilities?.terminal === true &&
      s.status[locationId]?.state === "connected",
  );
  const canShowFiles = useAppState((s) => s.status[locationId]?.capabilities?.fs === true);
  const offered = (tab: PanelTabKind) => tab !== "files" || canShowFiles;
  const kept = state.tabs.filter(offered);
  const known = listed !== undefined || !canOpen;
  const again = kept.length === 0 && terminals.length === 0 && known;
  const views = again ? CLOSED.tabs.filter(offered) : kept;
  const settle = () => {
    if (again) store.sidePanels.restore(key);
  };
  const ids: PanelTabId[] = [...views, ...terminals.map((x) => terminalTab(x.terminalId))];
  const labels = tabLabels(terminals);
  const active = ids.includes(state.active) ? state.active : (ids.at(-1) ?? "overview");
  return (
    <PanelTabs
      label={t("panel.tabs")}
      value={active}
      onValueChange={(id) => {
        const tab = ids.find((x) => x === id);
        if (tab === undefined || tab === active) return;
        settle();
        onShow(tab);
      }}
      tabs={[
        ...views.map((tab) => ({
          id: tab,
          label: t(LABEL[tab]),
          icon: ICON[tab],
          content: contentOf(tab),
          onClose: () => {
            settle();
            onClose(tab, neighbourOf(ids, tab));
          },
        })),
        ...terminals.map((terminal, i) => ({
          id: terminalTab(terminal.terminalId),
          label: labels[i] ?? terminal.title,
          icon: <TerminalIcon size={14} />,
          quiet: terminal.status === "exited" || terminal.ended === true,
          onClose: () => void store.closeTerminal(locationId, sessionId, terminal.terminalId),
          content: (
            <TerminalView
              key={terminal.terminalId}
              locationId={locationId}
              sessionId={sessionId}
              terminal={terminal}
            />
          ),
        })),
      ]}
      actions={
        <Menu
          onAction={(value) => {
            if (value === "terminal")
              void store.createTerminal(locationId, sessionId, FIRST_SIZE, "tab_strip");
            else if (isTab(value) && value !== active) {
              settle();
              onShow(value);
            }
          }}
        >
          <Tip label={t("panel.open")} side="bottom">
            <MenuTrigger data-variant="ghost" data-kind="panel-tab-add">
              <PlusIcon />
            </MenuTrigger>
          </Tip>
          <MenuContent>
            {PANEL_TABS.filter(offered).map((tab) => (
              <MenuItem key={tab} value={tab}>
                {ICON[tab]}
                {t(LABEL[tab])}
              </MenuItem>
            ))}
            {canOpen ? (
              <>
                <MenuSeparator />
                <MenuItem value="terminal">
                  <TerminalIcon size={14} />
                  {t("terminal.new")}
                </MenuItem>
              </>
            ) : null}
          </MenuContent>
        </Menu>
      }
    />
  );
}
