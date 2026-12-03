import { isComposing } from "@ui-sdk/core";
import { Button } from "@ui-sdk/react/button";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { Fragment, type ReactNode, useEffect, useId, useRef } from "react";
import { ChevronLeftIcon } from "./icons.tsx";
import { ShellSidebar, ShellTitle } from "./shell.tsx";
import { StateBlock } from "./state-block.tsx";

const ESCAPE_KEY = "Esc";

export type PageSection = {
  id: string;
  label: string;
  group?: string;
  icon?: ReactNode;
  disabled?: boolean;
  note?: string;
  heading?: ReactNode;
  layout?: "column" | "full";
  content: ReactNode;
};

export function PageLayout({
  title,
  sectionsLabel,
  backLabel,
  onBack,
  sections,
  value,
  onValueChange,
}: {
  title: string;
  sectionsLabel: string;
  backLabel: string;
  onBack: () => void;
  sections: readonly PageSection[];
  value: string;
  onValueChange: (id: string) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const back = useRef(onBack);
  back.current = onBack;

  useEffect(() => {
    const tab = listRef.current?.querySelector<HTMLElement>(
      '[data-slot="tabs-tab"][data-selected]',
    );
    if (tab != null && tab.closest("[inert]") === null) tab.focus();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isComposing(event)) return;
      const target = event.target as Node | null;
      const inFrame =
        target instanceof Element &&
        target.closest('[data-slot="main"], [data-slot="sidebar"]') !== null;
      if (target !== null && target !== document.body && !inFrame) return;
      event.preventDefault();
      back.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const shown = sections.find((section) => section.id === value);
  const groupIdPrefix = useId();
  const groupIdOf = (group: string) => `${groupIdPrefix}-${group.replace(/\s+/g, "-")}`;

  return (
    <Tabs
      data-kind="page"
      orientation="vertical"
      value={value}
      onValueChange={(next) => {
        if (typeof next === "string") onValueChange(next);
      }}
    >
      <ShellSidebar>
        <div data-slot="sidebar-actions">
          <Button data-variant="ghost" data-kind="sidebar-action" onClick={onBack}>
            <ChevronLeftIcon />
            {backLabel}
            <kbd>{ESCAPE_KEY}</kbd>
          </Button>
        </div>
        <h1 data-slot="page-title">{title}</h1>
        <div data-slot="sidebar-scroll" data-mode="page">
          <TabsList ref={listRef} data-kind="page-nav" aria-label={sectionsLabel}>
            {sections.map((section, index) => {
              const prevGroup = index > 0 ? sections[index - 1]?.group : undefined;
              const showGroup = section.group !== undefined && section.group !== prevGroup;
              return (
                <Fragment key={section.id}>
                  {}
                  {showGroup && section.group !== undefined ? (
                    <div
                      data-slot="page-nav-group"
                      id={groupIdOf(section.group)}
                      aria-hidden="true"
                    >
                      {section.group}
                    </div>
                  ) : null}
                  <TabsTab
                    value={section.id}
                    disabled={section.disabled === true}
                    aria-describedby={
                      section.group !== undefined ? groupIdOf(section.group) : undefined
                    }
                  >
                    {section.icon}
                    <span data-slot="page-nav-label">{section.label}</span>
                    {section.note !== undefined ? (
                      <span data-slot="page-nav-note">{section.note}</span>
                    ) : null}
                  </TabsTab>
                </Fragment>
              );
            })}
          </TabsList>
        </div>
      </ShellSidebar>
      <ShellTitle>
        <h2 data-slot="page-heading">{shown?.heading ?? shown?.label}</h2>
      </ShellTitle>
      {}
      <div data-slot="page-body" data-full={shown?.layout === "full" ? "" : undefined}>
        {sections
          .filter((section) => section.disabled !== true)
          .map((section) => (
            <TabsPanel
              key={section.id}
              value={section.id}
              data-layout={section.layout === "full" ? "full" : undefined}
            >
              {section.layout === "full" ? (
                section.content
              ) : (
                <div data-slot="page-column">{section.content}</div>
              )}
            </TabsPanel>
          ))}
      </div>
    </Tabs>
  );
}

export function PageGroup({
  title,
  lead,
  action,
  children,
}: {
  title?: string | undefined;
  lead?: string | undefined;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section data-slot="page-group">
      {title !== undefined || action !== undefined ? (
        <div data-slot="page-group-head">
          {title !== undefined ? (
            <h3 data-slot="page-group-title">{title}</h3>
          ) : lead !== undefined ? (
            <p data-slot="page-group-lead">{lead}</p>
          ) : null}
          {action}
        </div>
      ) : null}
      {lead !== undefined && (title !== undefined || action === undefined) ? (
        <p data-slot="page-group-lead">{lead}</p>
      ) : null}
      {children}
    </section>
  );
}

export function ResourceGroup<T>({
  title,
  lead,
  items,
  error,
  onRetry,
  says,
  add,
  status,
  children,
}: {
  title?: string | undefined;
  lead?: string | undefined;
  items: readonly T[] | undefined;
  error: string | undefined;
  onRetry: () => void;
  says: { loading: string; unreadable: string; retry: string; empty: string; emptyBody?: string };
  add?: { label: string; onAdd: () => void } | undefined;
  status?: ReactNode;
  children: (items: readonly T[]) => ReactNode;
}) {
  const action =
    add !== undefined && items !== undefined && items.length > 0 ? (
      <Button data-variant="outline" onClick={add.onAdd}>
        {add.label}
      </Button>
    ) : undefined;
  return (
    <PageGroup title={title} lead={lead} action={action}>
      {error !== undefined ? (
        <StateBlock
          size="inline"
          align="start"
          tone="error"
          title={says.unreadable}
          reason={error}
          action={{ label: says.retry, onAction: onRetry }}
        />
      ) : null}
      {status}
      {items === undefined ? (
        error === undefined ? (
          <StateBlock size="inline" align="start" tone="loading" title={says.loading} />
        ) : null
      ) : items.length === 0 ? (
        <StateBlock
          size="inline"
          align="start"
          tone="empty"
          title={says.empty}
          body={says.emptyBody}
          action={add !== undefined ? { label: add.label, onAction: add.onAdd } : undefined}
        />
      ) : (
        children(items)
      )}
    </PageGroup>
  );
}

export function PageRows({ children }: { children: ReactNode }) {
  return <div data-slot="page-rows">{children}</div>;
}

export function PageRow({
  label,
  labelId,
  description,
  before,
  below,
  children,
}: {
  label: string;
  labelId?: string;
  description?: ReactNode;
  before?: ReactNode;
  below?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div data-slot="page-row">
      <div data-slot="page-row-line">
        {before}
        <div data-slot="page-row-text">
          <span data-slot="page-row-label" id={labelId} title={label}>
            {label}
          </span>
          {description != null && description !== "" ? (
            <span data-slot="page-row-description">{description}</span>
          ) : null}
        </div>
        {children != null ? <div data-slot="page-row-control">{children}</div> : null}
      </div>
      {below}
    </div>
  );
}
