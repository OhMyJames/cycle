import { z } from "zod";
import { cycleMethod as cm } from "./method.ts";
import { fields, zEnum } from "./shape.ts";

export const WORKTREE_BUNDLE_MAX_BYTES = 32 * 1024 * 1024;
export const WORKTREE_BUNDLE_MAX_BASE64 = Math.ceil(WORKTREE_BUNDLE_MAX_BYTES / 3) * 4;
export const WORKTREE_CONTEXT_MAX_BYTES = 4 * 1024 * 1024;
export const WORKTREE_CONTEXT_MAX_FILES = 512;
export const WORKTREE_READ_TEXT_MAX_BYTES = 512 * 1024;
export const WORKTREE_TIMEOUT_MAX_MS = 240 * 60_000;

const [obj, arr, lit] = [z.object, z.array, z.literal];
const [S, B, Int] = [z.string(), z.boolean(), z.number().int()];
const PathS = S.min(1).max(4096);
const TimeoutS = Int.min(1).max(WORKTREE_TIMEOUT_MAX_MS);
const OptT = TimeoutS.optional();
const safeKey = (l: string) =>
  S.regex(/^[A-Za-z0-9._-]{1,64}$/, `Invalid ${l}`).refine(
    (v) => v !== "." && v !== ".." && !v.includes(".."),
    `Invalid ${l}`,
  );
const [RunKeyS, ScopeS] = [safeKey("runKey"), safeKey("scope")];
const GitRefS = S.min(1)
  .max(256)
  .refine((v) => !v.startsWith("-") && !/[\0\n\r]/.test(v), "Invalid git ref");
const ManagedRefS = S.regex(
  /^refs\/(?:remotes\/origin|loop-pr|heads\/loop-pr)\/[A-Za-z0-9._/-]+$/,
  "Invalid managed ref",
).refine(
  (v) => !v.includes("..") && !v.endsWith("/") && !v.endsWith(".lock"),
  "Invalid managed ref",
);
const DiffFilterS = S.regex(/^[ACDMRTUXB*acdmtuxb]{1,16}$/);
const CheckPathS = S.min(1)
  .max(1024)
  .refine(
    (v) =>
      !v.startsWith("/") &&
      !v.startsWith("\\") &&
      !v.includes("\0") &&
      !v.split(/[/\\]/).includes(".."),
    "Path must be relative without '..'",
  );
const RelPathS = CheckPathS.refine((v) => v !== ".", "Path must be relative without '..'");

const hasCtrl = (v: string): boolean => {
  for (let i = 0; i < v.length; i += 1) {
    const c = v.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
};
const CtxPathS = S.min(1)
  .max(256)
  .refine(
    (v) =>
      !v.startsWith("/") &&
      !v.endsWith("/") &&
      !v.includes("\\") &&
      !hasCtrl(v) &&
      v.split("/").every((p) => p !== "" && p !== "." && p !== ".."),
    "Context file key must be a clean relative path",
  );
const CtxFilesS = z
  .record(CtxPathS, S)
  .refine(
    (f) => Object.keys(f).length <= WORKTREE_CONTEXT_MAX_FILES,
    "Too many staged context files",
  )
  .refine((f) => {
    let total = 0;
    for (const c of Object.values(f)) {
      total += Buffer.byteLength(c, "utf8");
      if (total > WORKTREE_CONTEXT_MAX_BYTES) return false;
    }
    return true;
  }, "Staged context files exceed size limit");

const opObj = <Op extends string, R extends z.ZodRawShape>(op: Op, s: R) =>
  obj({ op: lit(op), ...s } as { op: z.ZodLiteral<Op> } & R);
type CwdBase<Op extends string> = {
  op: z.ZodLiteral<Op>;
  cwd: typeof PathS;
  timeoutMs: typeof OptT;
};
function cwdOp<Op extends string>(op: Op): z.ZodObject<CwdBase<Op>>;
function cwdOp<Op extends string, R extends z.ZodRawShape>(
  op: Op,
  s: R,
): z.ZodObject<CwdBase<Op> & R>;
function cwdOp(op: string, s?: z.ZodRawShape) {
  return obj({ op: lit(op), cwd: PathS, timeoutMs: OptT, ...s });
}
const okErr = <Op extends string, R extends z.ZodRawShape>(op: Op, okShape: R) =>
  z.discriminatedUnion("ok", [
    opObj(op, { ok: lit(true), ...okShape }),
    opObj(op, { ok: lit(false), error: S }),
  ]);
const doneRes = <Op extends string>(op: Op) => okErr(op, {});
const outRes = <Op extends string>(op: Op) => opObj(op, { output: S, truncated: B.optional() });

export const WORKTREE_ENV_KEY = /^(?:UV_[A-Z0-9_]+|PIP_[A-Z0-9_]+|PYTHONDONTWRITEBYTECODE)$/;
const ExecEnvS = z
  .record(
    S.regex(WORKTREE_ENV_KEY, "Only UV_*, PIP_* and PYTHONDONTWRITEBYTECODE"),
    S.max(4096).refine((v) => !v.includes("\0"), "No NUL"),
  )
  .refine((e) => Object.keys(e).length <= 32, "Too many variables");
const ArgvS = z
  .tuple([S.min(1).max(256)])
  .rest(S.max(4096))
  .refine((a) => a.length <= 128, "Too many arguments");

export const WorktreeVerifyParamsSchema = obj({
  cwd: PathS,
  runKey: RunKeyS,
  argv: ArgvS,
  timeoutMs: TimeoutS,
  env: ExecEnvS.optional(),
});
export type WorktreeVerifyParams = z.input<typeof WorktreeVerifyParamsSchema>;
export const WorktreeVerifyResultSchema = obj({ code: Int, output: S, timedOut: B });
export type WorktreeVerifyResult = z.infer<typeof WorktreeVerifyResultSchema>;
export const worktreeVerify = cm(
  "_cycle/worktree/verify",
  WorktreeVerifyParamsSchema,
  WorktreeVerifyResultSchema,
);

export const WorktreeGitParamsSchema = z.discriminatedUnion("op", [
  cwdOp("head"),
  cwdOp("diff", { base: GitRefS }),
  cwdOp("changed_files", { base: GitRefS, filter: DiffFilterS.optional() }),
  cwdOp("log", { base: GitRefS }),
  cwdOp("commit_subjects", { base: GitRefS }),
  cwdOp("snapshot"),
  cwdOp("status"),
  cwdOp("free_kb"),
  cwdOp("node_modules_dirs"),
  opObj("has_commit", {
    repoRoot: PathS,
    ...fields("sha ref", GitRefS.optional()),
    timeoutMs: OptT,
  }),
  cwdOp("install", {
    runKey: RunKeyS.optional(),
    argv: ArgvS.optional(),
    env: ExecEnvS.optional(),
  }),
  cwdOp("release_node_modules", { dirs: arr(RelPathS).max(512) }),
  cwdOp("checkpoint", { message: S.min(1).max(1000) }),
  opObj("remove", {
    ...fields("repoRoot worktree", PathS),
    branches: arr(GitRefS).max(32),
    force: B.optional(),
    runKey: RunKeyS.optional(),
    contextScope: ScopeS.optional(),
    timeoutMs: OptT,
  }),
  cwdOp("merge_state"),
  cwdOp("merge_base", { base: GitRefS }),
  cwdOp("abort_merge"),
  cwdOp("reset_hard", { sha: GitRefS }),
  cwdOp("is_ancestor", { ref: GitRefS }),
  cwdOp("their_commits", { ...fields("preMergeSha base", GitRefS), files: arr(RelPathS).max(512) }),
  cwdOp("conflict_markers", { files: arr(RelPathS).max(512) }),
  cwdOp("stage", { files: arr(RelPathS).min(1).max(512) }),
  cwdOp("commit_merge"),
  cwdOp("conflict_probe", { base: GitRefS }),
  opObj("import_bundle", {
    repoRoot: PathS,
    bundleBase64: S.min(1).max(WORKTREE_BUNDLE_MAX_BASE64).optional(),
    refs: arr(obj({ src: GitRefS, dst: ManagedRefS }))
      .min(1)
      .max(32),
    timeoutMs: OptT,
  }),
  cwdOp("export_bundle", { baseRef: GitRefS }),
]);
export type WorktreeGitParams = z.input<typeof WorktreeGitParamsSchema>;

export const WorktreeGitResultSchema = z.union([
  okErr("head", { sha: S }),
  outRes("diff"),
  opObj("changed_files", { files: arr(S), truncated: B.optional() }),
  outRes("log"),
  outRes("commit_subjects"),
  opObj("snapshot", { snapshot: S }),
  okErr("status", { porcelain: S }),
  opObj("free_kb", { freeKb: Int.nonnegative().nullable() }),
  z.discriminatedUnion("ok", [
    opObj("node_modules_dirs", { ok: lit(true), dirs: arr(S) }),
    opObj("node_modules_dirs", {
      ok: lit(false),
      reason: zEnum("status_failed dirty list_failed"),
    }),
  ]),
  opObj("has_commit", { exists: B, refSha: S.nullable(), isAncestor: B.optional() }),
  doneRes("install"),
  doneRes("release_node_modules"),
  opObj("checkpoint", { committed: B }),
  opObj("remove", { status: zEnum("removed dirty failed") }),
  opObj("merge_state", { inProgress: B, unmergedFiles: arr(S) }),
  doneRes("merge_base"),
  doneRes("abort_merge"),
  doneRes("reset_hard"),
  opObj("is_ancestor", { isAncestor: B }),
  opObj("their_commits", { subjects: arr(S) }),
  z.discriminatedUnion("kind", [
    opObj("conflict_markers", { kind: lit("clean") }),
    opObj("conflict_markers", { kind: lit("found"), files: arr(S) }),
    opObj("conflict_markers", { kind: lit("error"), output: S }),
  ]),
  doneRes("stage"),
  doneRes("commit_merge"),
  opObj("conflict_probe", { files: arr(S) }),
  opObj("import_bundle", { updated: Int.nonnegative() }),
  opObj("export_bundle", {
    headSha: S.min(1),
    ...fields("bundleBase64 commitSubjects", S),
    changedFiles: arr(S),
  }),
]);
export type WorktreeGitResult = z.infer<typeof WorktreeGitResultSchema>;
export type WorktreeGitResultFor<Op extends WorktreeGitParams["op"]> = Extract<
  WorktreeGitResult,
  { op: Op }
>;
export const worktreeGit = cm(
  "_cycle/worktree/git",
  WorktreeGitParamsSchema,
  WorktreeGitResultSchema,
);

export const WorktreeContextParamsSchema = z.discriminatedUnion("op", [
  opObj("stage", { scope: ScopeS, files: CtxFilesS }),
  opObj("clean", { scope: ScopeS }),
  opObj("read_text", {
    cwd: PathS,
    path: RelPathS,
    maxBytes: Int.min(1).max(WORKTREE_READ_TEXT_MAX_BYTES).optional(),
  }),
  opObj("check_paths", { cwd: PathS, paths: arr(CheckPathS).max(256) }),
]);
export type WorktreeContextParams = z.input<typeof WorktreeContextParamsSchema>;
export const WorktreeContextResultSchema = z.discriminatedUnion("op", [
  opObj("stage", { dir: S.min(1) }),
  opObj("clean", { removed: B }),
  opObj("read_text", { content: S, truncated: B }),
  opObj("check_paths", { exists: z.record(S, B) }),
]);
export type WorktreeContextResult = z.infer<typeof WorktreeContextResultSchema>;
export type WorktreeContextResultFor<Op extends WorktreeContextParams["op"]> = Extract<
  WorktreeContextResult,
  { op: Op }
>;
export const worktreeContext = cm(
  "_cycle/worktree/context",
  WorktreeContextParamsSchema,
  WorktreeContextResultSchema,
);
