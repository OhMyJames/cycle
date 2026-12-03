import type { GitBranches } from "../api.ts";
import type { AppState, BlankConversation } from "./state.ts";

export type BlankWorktree = { on: boolean; base: string | undefined; branches: GitBranches };

export const blankWorktreeOf = (
  state: AppState,
  blank: BlankConversation,
  agentId: string | undefined,
): BlankWorktree | undefined => {
  if (state.status[blank.locationId]?.capabilities?.worktrees !== true) return undefined;
  const read = blank.branches;
  if (!read?.value || read.locationId !== blank.locationId || read.cwd !== blank.cwd.trim())
    return undefined;
  const { branches, current, defaultBranch } = read.value;
  const chosen = blank.worktreeChoice?.base;
  const base =
    chosen !== undefined && (branches.includes(chosen) || chosen === defaultBranch)
      ? chosen
      : (defaultBranch ?? current ?? branches[0]);
  const on =
    blank.worktreeChoice?.on ??
    (agentId !== undefined && (state.preferences?.worktreeAgents ?? []).includes(agentId));
  return { on, base, branches: read.value };
};
