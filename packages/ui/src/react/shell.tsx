import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import { createPortal } from "react-dom";

type Slot = "sidebar" | "title" | "tools" | "notices";
type Targets = Readonly<Partial<Record<Slot, HTMLElement>>>;

const TargetsContext = createContext<Targets>({});
const PlaceContext = createContext<{ id: string; active: boolean }>({ id: "", active: true });

function useTargets() {
  const [targets, setTargets] = useState<Targets>({});
  const refs = useMemo(() => {
    const refOf = (slot: Slot) => (element: HTMLElement | null) =>
      setTargets((was) => {
        if ((was[slot] ?? null) === element) return was;
        const next = { ...was };
        if (element === null) delete next[slot];
        else next[slot] = element;
        return next;
      });
    return {
      sidebar: refOf("sidebar"),
      title: refOf("title"),
      tools: refOf("tools"),
      notices: refOf("notices"),
    };
  }, []);
  const ready =
    targets.sidebar !== undefined &&
    targets.title !== undefined &&
    targets.tools !== undefined &&
    targets.notices !== undefined;
  return { targets, refs, ready };
}

function ShellSlot({ slot, children }: { slot: Slot; children: ReactNode }) {
  const target = useContext(TargetsContext)[slot];
  const place = useContext(PlaceContext);
  if (target === undefined) return null;
  return createPortal(
    <div data-slot="place-part" data-place={place.id} hidden={!place.active}>
      {children}
    </div>,
    target,
  );
}

export function ShellSidebar({ children }: { children: ReactNode }) {
  return <ShellSlot slot="sidebar">{children}</ShellSlot>;
}

export function ShellTitle({ children }: { children: ReactNode }) {
  return <ShellSlot slot="title">{children}</ShellSlot>;
}

export function ShellTools({ children }: { children: ReactNode }) {
  return <ShellSlot slot="tools">{children}</ShellSlot>;
}

export function ShellNotices({ children }: { children: ReactNode }) {
  return <ShellSlot slot="notices">{children}</ShellSlot>;
}

export function Place({
  id,
  active,
  children,
}: {
  id: string;
  active: boolean;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ id, active }), [id, active]);
  return (
    <PlaceContext.Provider value={value}>
      <div data-slot="place" data-place={id} hidden={!active} inert={!active}>
        {children}
      </div>
    </PlaceContext.Provider>
  );
}

export function usePlaceActive(): boolean {
  return useContext(PlaceContext).active;
}

export function AppShell({
  layout,
  sidebarLabel,
  sidebarCollapsed,
  toggle,
  sidebarActions,
  sidebarNotices,
  topNotices,
  banner,
  footer,
  children,
}: {
  layout: (columns: { sidebar: ReactNode; main: ReactNode }) => ReactNode;
  sidebarLabel: string;
  sidebarCollapsed: boolean;
  toggle: ReactNode;
  sidebarActions?: ReactNode;
  sidebarNotices: ReactNode;
  topNotices: ReactNode;
  banner?: ReactNode;
  footer: ReactNode;
  children: ReactNode;
}) {
  const { targets, refs, ready } = useTargets();
  const sidebar = (
    <nav data-slot="sidebar" aria-label={sidebarLabel}>
      <div data-slot="titlebar">{sidebarCollapsed ? null : toggle}</div>
      {sidebarActions}
      <div data-slot="sidebar-place" ref={refs.sidebar} />
      {sidebarCollapsed ? null : sidebarNotices}
      <div data-slot="sidebar-footer">{footer}</div>
    </nav>
  );
  const main = (
    <main data-slot="main">
      <header data-slot="main-header">
        {sidebarCollapsed ? toggle : null}
        <div data-slot="main-title" ref={refs.title} />
        <div data-slot="main-tools" ref={refs.tools} />
      </header>
      {sidebarCollapsed ? topNotices : null}
      {banner}
      <div data-slot="place-notices" ref={refs.notices} />
      <TargetsContext.Provider value={targets}>{ready ? children : null}</TargetsContext.Provider>
    </main>
  );
  return layout({ sidebar, main });
}
