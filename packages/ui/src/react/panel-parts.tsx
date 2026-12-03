import { Button } from "@ui-sdk/react/button";
import type { ReactElement, ReactNode } from "react";
import { Tip } from "./tip.tsx";

export function PanelBar({ children, actions }: { children?: ReactNode; actions?: ReactNode }) {
  return (
    <div data-slot="panel-bar">
      <div data-slot="panel-bar-lead">{children}</div>
      {actions !== undefined ? <div data-slot="panel-bar-actions">{actions}</div> : null}
    </div>
  );
}

export function PanelAction({
  label,
  pressed,
  onClick,
  children,
  opens,
}: {
  label: string;
  pressed?: boolean;
  onClick: () => void;
  children: ReactElement;
  opens?: string;
}) {
  return (
    <Tip label={label} side="bottom">
      <Button
        data-variant="ghost"
        data-kind="panel-action"
        aria-pressed={pressed}
        onClick={onClick}
        data-opens={opens}
      >
        {children}
      </Button>
    </Tip>
  );
}

export function PathLabel({ path }: { path: string }) {
  const cut = path.lastIndexOf("/") + 1;
  return (
    <span data-slot="path-label" title={path}>
      {}
      <span data-slot="visually-hidden">{path}</span>
      {cut > 0 ? (
        <span data-slot="path-folder" aria-hidden="true">
          <bdi>{path.slice(0, cut)}</bdi>
        </span>
      ) : null}
      <span data-slot="path-name" aria-hidden="true">
        {path.slice(cut)}
      </span>
    </span>
  );
}
