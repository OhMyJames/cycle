import { z } from "zod";

export const WorktreeRequestSchema = z.object({
  base: z.string().min(1).max(256).optional(),
  name: z.string().min(1).max(64).optional(),
  detach: z.boolean().optional(),
});
export type WorktreeRequest = z.infer<typeof WorktreeRequestSchema>;

export const WorktreeResultSchema = z.object({
  path: z.string().min(1),
  branch: z.string().min(1).optional(),
});
export type WorktreeResult = z.infer<typeof WorktreeResultSchema>;

export const WorktreeSummarySchema = z.object({
  root: z.string(),
  path: z.string(),
  branch: z.string().optional(),
  managed: z.boolean(),
  setupFailed: z.string().optional(),
});
export type WorktreeSummary = z.infer<typeof WorktreeSummarySchema>;

export const WORKTREE_REASONS = [
  "not_a_repository",
  "invalid_name",
  "invalid_base",
  "not_a_worktree",
  "unsaved_changes",
] as const;
export type WorktreeReason = (typeof WORKTREE_REASONS)[number];

export const WORKTREE_EXEC_REASONS = [
  "not_a_repository",
  "not_a_worktree",
  "invalid_path",
  "invalid_run_key",
  "invalid_scope",
  "command_not_allowed",
  "bundle_too_large",
  "invalid_bundle",
  "config_tampered",
  "not_found",
  "too_large",
] as const;
export type WorktreeExecReason = (typeof WORKTREE_EXEC_REASONS)[number];
