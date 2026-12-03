import { useEffect, useRef } from "react";
import type { SessionSummary } from "../api.ts";
import { composerInput } from "./composer.tsx";
import { MOD } from "./sidebar.tsx";

const OVER_THE_PAGE =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="select-content"]';

export type Shortcuts = {
  dialogOpen: boolean;
  elsewhere: boolean;
  toggleSettings: () => void;
  search: () => void;
  newSession: (() => void) | undefined;
  toggleSidebar: () => void;
  toggleSidePanel: (() => void) | undefined;
  blankOpen: boolean;
  stop: (() => void) | undefined;
  allow: (() => void) | undefined;
  walk: {
    order: readonly SessionSummary[];
    open: SessionSummary | undefined;
    away: ReadonlyMap<string, unknown>;
    select: (session: SessionSummary) => void;
  };
};

export function useAppShortcuts(shortcuts: Shortcuts) {
  const latest = useRef(shortcuts);
  latest.current = shortcuts;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => onShortcut(event, latest.current);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

function onShortcut(event: KeyboardEvent, s: Shortcuts) {
  const isMac = MOD === "⌘";
  if (!(isMac ? event.metaKey : event.ctrlKey) || event.altKey || s.dialogOpen) return;
  const key = event.key;
  const run = (action: () => void) => {
    event.preventDefault();
    action();
  };
  if (key === ",") {
    if (document.querySelector(OVER_THE_PAGE) !== null) return;
    run(s.toggleSettings);
  } else if (s.elsewhere && key !== "k" && key !== "n" && key !== "b") return;
  else if (key === "k") run(s.search);
  else if (key === "n" && s.newSession !== undefined) run(s.newSession);
  else if (key === "b") run(s.toggleSidebar);
  else if (key === "\\" && s.toggleSidePanel !== undefined) run(s.toggleSidePanel);
  else if (key === "l") run(() => composerInput()?.focus());
  else if (
    key === "o" &&
    s.blankOpen &&
    document.querySelector('[role="dialog"], [role="alertdialog"]') === null
  )
    run(() =>
      document
        .querySelector<HTMLButtonElement>('[data-kind="blank-folder"]:not(:disabled)')
        ?.click(),
    );
  else if (key === "." && s.stop !== undefined) run(s.stop);
  else if (key === "Enter" && s.allow !== undefined) run(s.allow);
  else if (key === "[" || key === "]") {
    const { order, open, away, select } = s.walk;
    const at = open === undefined ? -1 : order.indexOf(open);
    const step = key === "]" ? 1 : -1;
    let to = at === -1 ? (step === 1 ? 0 : order.length - 1) : at + step;
    while (order[to] !== undefined && away.has(order[to]?.locationId ?? "")) to += step;
    const next = order[to];
    if (next !== undefined) run(() => select(next));
  }
}
