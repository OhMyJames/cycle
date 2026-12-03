import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import type { ReactNode } from "react";
import { CloseIcon } from "./icons.tsx";

export type PanelTab = {
  id: string;
  label: string;
  icon?: ReactNode;
  content: ReactNode;
  onClose?: (() => void) | undefined;
  quiet?: boolean | undefined;
};

export function PanelTabs({
  label,
  tabs,
  value,
  onValueChange,
  actions,
}: {
  label: string;
  tabs: readonly PanelTab[];
  value: string | null;
  onValueChange: (id: string) => void;
  actions?: ReactNode;
}) {
  return (
    <Tabs
      data-kind="panel-tabs"
      value={value}
      onValueChange={(next) => {
        if (typeof next === "string") onValueChange(next);
      }}
    >
      <div data-slot="panel-tabs-bar">
        <TabsList aria-label={label}>
          {tabs.map((tab) => (
            <TabsTab
              key={tab.id}
              value={tab.id}
              data-closable={tab.onClose !== undefined || undefined}
              data-quiet={tab.quiet || undefined}
              aria-keyshortcuts={tab.onClose !== undefined ? "Delete" : undefined}
              onKeyDown={(event) => {
                if (tab.onClose === undefined) return;
                if (event.key !== "Delete" && event.key !== "Backspace") return;
                event.preventDefault();
                tab.onClose();
              }}
            >
              {tab.icon}
              <span data-slot="panel-tab-label">{tab.label}</span>
              {tab.onClose !== undefined ? (
                <span
                  data-slot="panel-tab-close"
                  aria-hidden="true"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    tab.onClose?.();
                  }}
                >
                  <CloseIcon size={12} />
                </span>
              ) : null}
            </TabsTab>
          ))}
        </TabsList>
        {actions}
      </div>
      {tabs.map((tab) => (
        <TabsPanel key={tab.id} value={tab.id}>
          {tab.content}
        </TabsPanel>
      ))}
    </Tabs>
  );
}
