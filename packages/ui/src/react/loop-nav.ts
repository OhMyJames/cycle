import type { LoopProjectInfo } from "../api.ts";

export const LOOP_PROJECT_TABS = ["console", "kanban", "timeline", "documents"] as const;
export type LoopProjectTab = (typeof LOOP_PROJECT_TABS)[number];

export const projectTabsFor = (hasProject: boolean): readonly LoopProjectTab[] =>
  hasProject ? LOOP_PROJECT_TABS : [];
export type LoopView =
  | { at: "overview" }
  | { at: "project"; projectKey: string; tab: LoopProjectTab }
  | { at: "ticket"; projectKey: string; identifier: string; over?: "console" | "kanban" };

export const up = (view: LoopView): LoopView | undefined =>
  view.at === "ticket"
    ? { at: "project", projectKey: view.projectKey, tab: view.over ?? "kanban" }
    : undefined;

export const viewProject = (view: LoopView): string | undefined =>
  view.at === "overview" ? undefined : view.projectKey;

export const matchLoopProject = (
  projects: readonly LoopProjectInfo[],
  repoDisplayName: string | null | undefined,
): LoopProjectInfo | undefined => {
  if (!repoDisplayName) return undefined;
  const target = repoDisplayName.toLowerCase();
  return projects.find((p) => p.repo.displayName.toLowerCase() === target);
};
