// A session's worktree (docs/protocol.md §6 "Worktree"): where its work is done, apart from the main checkout.
import { z } from "zod";

/** In `session/new` `_meta["cycle/worktree"]`: make a worktree and run the session in it. */
export const WorktreeRequestSchema = z.object({
  /** A local branch, remote ref, or commit SHA to start from; the remote's default when absent. No fetch. */
  base: z.string().min(1).max(256).optional(),
  /** Up to 64 characters of letters, digits, ".", "_" and "-", in parts separated by "/"; made up when absent. */
  name: z.string().min(1).max(64).optional(),
  /** When true, create a detached worktree without creating a local branch (requires `worktreeExec`). */
  detach: z.boolean().optional(),
});
export type WorktreeRequest = z.infer<typeof WorktreeRequestSchema>;

/** In `session/new` response `_meta["cycle/worktree"]`: the worktree created or reused for the session. */
export const WorktreeResultSchema = z.object({
  path: z.string().min(1),
  branch: z.string().min(1).optional(),
});
export type WorktreeResult = z.infer<typeof WorktreeResultSchema>;

/** In a `session/list` row `_meta["cycle/worktree"]`: the worktree the session is in now. */
export const WorktreeSummarySchema = z.object({
  /** The main checkout it belongs to: the workspace the session is listed under. */
  root: z.string(),
  path: z.string(),
  branch: z.string().optional(),
  /** True when Cycle made it (its setup ran, its cleanup runs before it is removed). */
  managed: z.boolean(),
  /** What setup said when it failed, for the person to read; absent when it did not run or went well. */
  setupFailed: z.string().optional(),
});
export type WorktreeSummary = z.infer<typeof WorktreeSummarySchema>;

/** Why a worktree request or removal was refused (`data.reason` of the `-32602` error). */
export const WORKTREE_REASONS = [
  "not_a_repository",
  "invalid_name",
  "invalid_base",
  "not_a_worktree",
  "unsaved_changes",
] as const;
export type WorktreeReason = (typeof WORKTREE_REASONS)[number];

/** Why a `_cycle/worktree/{verify,git,context}` request was refused (`data.reason` of the `-32602` error). */
export const WORKTREE_EXEC_REASONS = [
  "not_a_repository",
  "not_a_worktree",
  "invalid_path",
  "invalid_run_key",
  "invalid_scope",
  "command_not_allowed",
  "env_not_allowed",
  "bundle_too_large",
  "invalid_bundle",
  "config_tampered",
  "not_found",
  "too_large",
] as const;
export type WorktreeExecReason = (typeof WORKTREE_EXEC_REASONS)[number];
