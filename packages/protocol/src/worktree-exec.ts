// Controlled worktree execution primitives (docs/protocol.md §19, CYC-594): verify commands, credential-free git
// operations and incremental bundle sync, and scoped read-only context staging.
import { z } from "zod";
import { cycleMethod } from "./method.ts";

/** Maximum decoded size of a single incremental git bundle transferred over L1 (32 MiB). */
export const WORKTREE_BUNDLE_MAX_BYTES = 32 * 1024 * 1024;
/** Maximum base64 character length corresponding to `WORKTREE_BUNDLE_MAX_BYTES`. */
export const WORKTREE_BUNDLE_MAX_BASE64 = Math.ceil(WORKTREE_BUNDLE_MAX_BYTES / 3) * 4;
/** Maximum total UTF-8 byte size of staged read-only context files in one scope (4 MiB). */
export const WORKTREE_CONTEXT_MAX_BYTES = 4 * 1024 * 1024;
/** Maximum number of staged read-only context files in one scope. */
export const WORKTREE_CONTEXT_MAX_FILES = 512;
/** Maximum byte length readable via `_cycle/worktree/context` `read_text` (512 KiB). */
export const WORKTREE_READ_TEXT_MAX_BYTES = 512 * 1024;
/** Maximum timeout allowed for `_cycle/worktree/verify` and `_cycle/worktree/git` (240 minutes, matching Loop tuning). */
export const WORKTREE_TIMEOUT_MAX_MS = 240 * 60_000;

const WorktreePathSchema = z.string().min(1).max(4096);
const TimeoutMsSchema = z.number().int().min(1).max(WORKTREE_TIMEOUT_MAX_MS);

const safeKey = (label: string) =>
  z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/, `Invalid ${label}`)
    .refine(
      (value) => value !== "." && value !== ".." && !value.includes(".."),
      `Invalid ${label}`,
    );

const RunKeySchema = safeKey("runKey");
const ScopeSchema = safeKey("scope");

const GitRefSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      !value.startsWith("-") &&
      !value.includes("\0") &&
      !value.includes("\n") &&
      !value.includes("\r"),
    "Invalid git ref",
  );

const ManagedRefSchema = z
  .string()
  .regex(
    /^refs\/(?:remotes\/origin|loop-pr|heads\/loop-pr)\/[A-Za-z0-9._/-]+$/,
    "Invalid managed ref",
  )
  .refine(
    (value) => !value.includes("..") && !value.endsWith("/") && !value.endsWith(".lock"),
    "Invalid managed ref",
  );

const DiffFilterSchema = z.string().regex(/^[ACDMRTUXB*acdmtuxb]{1,16}$/);

const WorktreeCheckPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => {
    if (value.startsWith("/") || value.startsWith("\\") || value.includes("\0")) return false;
    return !value.split(/[/\\]/).includes("..");
  }, "Path must be relative without '..'");

const WorktreeRelativePathSchema = WorktreeCheckPathSchema.refine(
  (value) => value !== ".",
  "Path must be relative without '..'",
);

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const ContextFilePathSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => {
    if (
      value.startsWith("/") ||
      value.endsWith("/") ||
      value.includes("\\") ||
      hasControlChar(value)
    )
      return false;
    const parts = value.split("/");
    return parts.every((part) => part !== "" && part !== "." && part !== "..");
  }, "Context file key must be a clean relative path");

const ContextFilesSchema = z
  .record(ContextFilePathSchema, z.string())
  .refine(
    (files) => Object.keys(files).length <= WORKTREE_CONTEXT_MAX_FILES,
    "Too many staged context files",
  )
  .refine((files) => {
    let total = 0;
    for (const content of Object.values(files)) {
      total += Buffer.byteLength(content, "utf8");
      if (total > WORKTREE_CONTEXT_MAX_BYTES) return false;
    }
    return true;
  }, "Staged context files exceed size limit");

const doneResult = <Op extends string>(op: Op) =>
  z.discriminatedUnion("ok", [
    z.object({ op: z.literal(op), ok: z.literal(true) }),
    z.object({ op: z.literal(op), ok: z.literal(false), error: z.string() }),
  ]);

// ---- _cycle/worktree/verify ----

/**
 * The environment variables a Loop Project may add to its commands (docs/protocol.md §19): uv's, pip's, and
 * PYTHONDONTWRITEBYTECODE. Nothing that could change where a program is found or what it loads.
 */
export const WORKTREE_ENV_KEY = /^(?:UV_[A-Z0-9_]+|PIP_[A-Z0-9_]+|PYTHONDONTWRITEBYTECODE)$/;

/** A Project's environment for its verify and install commands; at most 32 variables. */
const ExecEnvSchema = z
  .record(
    z.string().regex(WORKTREE_ENV_KEY, "Only UV_*, PIP_* and PYTHONDONTWRITEBYTECODE"),
    z
      .string()
      .max(4096)
      .refine((value) => !value.includes("\0"), "No NUL"),
  )
  .refine((env) => Object.keys(env).length <= 32, "Too many variables");

/** A command as argv: a program and at most 127 arguments. */
const VerifyArgvSchema = z
  .tuple([z.string().min(1).max(256)])
  .rest(z.string().max(4096))
  .refine((argv) => argv.length <= 128, "Too many arguments");

export const WorktreeVerifyParamsSchema = z.object({
  cwd: WorktreePathSchema,
  runKey: RunKeySchema,
  argv: VerifyArgvSchema,
  timeoutMs: TimeoutMsSchema,
  /** Added to the command's environment; only a daemon with `worktreeExecPrograms` reads it. */
  env: ExecEnvSchema.optional(),
});
export type WorktreeVerifyParams = z.input<typeof WorktreeVerifyParamsSchema>;

export const WorktreeVerifyResultSchema = z.object({
  code: z.number().int(),
  output: z.string(),
  timedOut: z.boolean(),
});
export type WorktreeVerifyResult = z.infer<typeof WorktreeVerifyResultSchema>;

export const worktreeVerify = cycleMethod(
  "_cycle/worktree/verify",
  WorktreeVerifyParamsSchema,
  WorktreeVerifyResultSchema,
);

// ---- _cycle/worktree/git ----

export const WorktreeGitParamsSchema = z.discriminatedUnion("op", [
  // Read-only queries
  z.object({
    op: z.literal("head"),
    cwd: WorktreePathSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("diff"),
    cwd: WorktreePathSchema,
    base: GitRefSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("changed_files"),
    cwd: WorktreePathSchema,
    base: GitRefSchema,
    filter: DiffFilterSchema.optional(),
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("log"),
    cwd: WorktreePathSchema,
    base: GitRefSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("commit_subjects"),
    cwd: WorktreePathSchema,
    base: GitRefSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("snapshot"),
    cwd: WorktreePathSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("status"),
    cwd: WorktreePathSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("free_kb"),
    cwd: WorktreePathSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("node_modules_dirs"),
    cwd: WorktreePathSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("has_commit"),
    repoRoot: WorktreePathSchema,
    sha: GitRefSchema.optional(),
    ref: GitRefSchema.optional(),
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  // Workspace maintenance
  z.object({
    op: z.literal("install"),
    cwd: WorktreePathSchema,
    runKey: RunKeySchema.optional(),
    /** The install command instead of `bun install`, checked like a verify command; only a daemon with `worktreeExecPrograms` reads it. */
    argv: VerifyArgvSchema.optional(),
    /** Added to the install's environment, as for `_cycle/worktree/verify`. */
    env: ExecEnvSchema.optional(),
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("release_node_modules"),
    cwd: WorktreePathSchema,
    dirs: z.array(WorktreeRelativePathSchema).max(512),
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("checkpoint"),
    cwd: WorktreePathSchema,
    message: z.string().min(1).max(1000),
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("remove"),
    repoRoot: WorktreePathSchema,
    worktree: WorktreePathSchema,
    branches: z.array(GitRefSchema).max(32),
    force: z.boolean().optional(),
    runKey: RunKeySchema.optional(),
    contextScope: ScopeSchema.optional(),
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  // Merge conflict helpers
  z.object({
    op: z.literal("merge_state"),
    cwd: WorktreePathSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("merge_base"),
    cwd: WorktreePathSchema,
    base: GitRefSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("abort_merge"),
    cwd: WorktreePathSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("reset_hard"),
    cwd: WorktreePathSchema,
    sha: GitRefSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("is_ancestor"),
    cwd: WorktreePathSchema,
    ref: GitRefSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("their_commits"),
    cwd: WorktreePathSchema,
    preMergeSha: GitRefSchema,
    base: GitRefSchema,
    files: z.array(WorktreeRelativePathSchema).max(512),
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("conflict_markers"),
    cwd: WorktreePathSchema,
    files: z.array(WorktreeRelativePathSchema).max(512),
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("stage"),
    cwd: WorktreePathSchema,
    files: z.array(WorktreeRelativePathSchema).min(1).max(512),
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("commit_merge"),
    cwd: WorktreePathSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("conflict_probe"),
    cwd: WorktreePathSchema,
    base: GitRefSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  // Credential-free bundle sync
  z.object({
    op: z.literal("import_bundle"),
    repoRoot: WorktreePathSchema,
    bundleBase64: z.string().min(1).max(WORKTREE_BUNDLE_MAX_BASE64).optional(),
    refs: z
      .array(z.object({ src: GitRefSchema, dst: ManagedRefSchema }))
      .min(1)
      .max(32),
    timeoutMs: TimeoutMsSchema.optional(),
  }),
  z.object({
    op: z.literal("export_bundle"),
    cwd: WorktreePathSchema,
    baseRef: GitRefSchema,
    timeoutMs: TimeoutMsSchema.optional(),
  }),
]);
export type WorktreeGitParams = z.input<typeof WorktreeGitParamsSchema>;

export const WorktreeGitResultSchema = z.union([
  z.discriminatedUnion("ok", [
    z.object({ op: z.literal("head"), ok: z.literal(true), sha: z.string() }),
    z.object({ op: z.literal("head"), ok: z.literal(false), error: z.string() }),
  ]),
  z.object({ op: z.literal("diff"), output: z.string(), truncated: z.boolean().optional() }),
  z.object({
    op: z.literal("changed_files"),
    files: z.array(z.string()),
    truncated: z.boolean().optional(),
  }),
  z.object({ op: z.literal("log"), output: z.string(), truncated: z.boolean().optional() }),
  z.object({
    op: z.literal("commit_subjects"),
    output: z.string(),
    truncated: z.boolean().optional(),
  }),
  z.object({ op: z.literal("snapshot"), snapshot: z.string() }),
  z.discriminatedUnion("ok", [
    z.object({ op: z.literal("status"), ok: z.literal(true), porcelain: z.string() }),
    z.object({ op: z.literal("status"), ok: z.literal(false), error: z.string() }),
  ]),
  z.object({ op: z.literal("free_kb"), freeKb: z.number().int().nonnegative().nullable() }),
  z.discriminatedUnion("ok", [
    z.object({
      op: z.literal("node_modules_dirs"),
      ok: z.literal(true),
      dirs: z.array(z.string()),
    }),
    z.object({
      op: z.literal("node_modules_dirs"),
      ok: z.literal(false),
      reason: z.enum(["status_failed", "dirty", "list_failed"]),
    }),
  ]),
  z.object({
    op: z.literal("has_commit"),
    exists: z.boolean(),
    refSha: z.string().nullable(),
    isAncestor: z.boolean().optional(),
  }),
  doneResult("install"),
  doneResult("release_node_modules"),
  z.object({ op: z.literal("checkpoint"), committed: z.boolean() }),
  z.object({ op: z.literal("remove"), status: z.enum(["removed", "dirty", "failed"]) }),
  z.object({
    op: z.literal("merge_state"),
    inProgress: z.boolean(),
    unmergedFiles: z.array(z.string()),
  }),
  doneResult("merge_base"),
  doneResult("abort_merge"),
  doneResult("reset_hard"),
  z.object({ op: z.literal("is_ancestor"), isAncestor: z.boolean() }),
  z.object({ op: z.literal("their_commits"), subjects: z.array(z.string()) }),
  z.discriminatedUnion("kind", [
    z.object({ op: z.literal("conflict_markers"), kind: z.literal("clean") }),
    z.object({
      op: z.literal("conflict_markers"),
      kind: z.literal("found"),
      files: z.array(z.string()),
    }),
    z.object({
      op: z.literal("conflict_markers"),
      kind: z.literal("error"),
      output: z.string(),
    }),
  ]),
  doneResult("stage"),
  doneResult("commit_merge"),
  z.object({ op: z.literal("conflict_probe"), files: z.array(z.string()) }),
  z.object({ op: z.literal("import_bundle"), updated: z.number().int().nonnegative() }),
  z.object({
    op: z.literal("export_bundle"),
    headSha: z.string().min(1),
    bundleBase64: z.string(),
    changedFiles: z.array(z.string()),
    commitSubjects: z.string(),
  }),
]);
export type WorktreeGitResult = z.infer<typeof WorktreeGitResultSchema>;
export type WorktreeGitResultFor<Op extends WorktreeGitParams["op"]> = Extract<
  WorktreeGitResult,
  { op: Op }
>;

export const worktreeGit = cycleMethod(
  "_cycle/worktree/git",
  WorktreeGitParamsSchema,
  WorktreeGitResultSchema,
);

// ---- _cycle/worktree/context ----

export const WorktreeContextParamsSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("stage"),
    scope: ScopeSchema,
    files: ContextFilesSchema,
  }),
  z.object({
    op: z.literal("clean"),
    scope: ScopeSchema,
  }),
  z.object({
    op: z.literal("read_text"),
    cwd: WorktreePathSchema,
    path: WorktreeRelativePathSchema,
    maxBytes: z.number().int().min(1).max(WORKTREE_READ_TEXT_MAX_BYTES).optional(),
  }),
  z.object({
    op: z.literal("check_paths"),
    cwd: WorktreePathSchema,
    paths: z.array(WorktreeCheckPathSchema).max(256),
  }),
]);
export type WorktreeContextParams = z.input<typeof WorktreeContextParamsSchema>;

export const WorktreeContextResultSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("stage"), dir: z.string().min(1) }),
  z.object({ op: z.literal("clean"), removed: z.boolean() }),
  z.object({ op: z.literal("read_text"), content: z.string(), truncated: z.boolean() }),
  z.object({ op: z.literal("check_paths"), exists: z.record(z.string(), z.boolean()) }),
]);
export type WorktreeContextResult = z.infer<typeof WorktreeContextResultSchema>;
export type WorktreeContextResultFor<Op extends WorktreeContextParams["op"]> = Extract<
  WorktreeContextResult,
  { op: Op }
>;

export const worktreeContext = cycleMethod(
  "_cycle/worktree/context",
  WorktreeContextParamsSchema,
  WorktreeContextResultSchema,
);
