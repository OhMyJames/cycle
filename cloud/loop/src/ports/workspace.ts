import type { At, Failed } from "./forge.ts";

export type Out = {
  code: number;
  output: string;
  timedOut: boolean;
  disconnected?: boolean;
  notAllowed?: string;
};
export type ProjectEnv = Readonly<Record<string, string>>;
export type Done = { ok: true } | Failed;
export type ConflictMarkers =
  | { kind: "clean" }
  | { kind: "found"; files: string[] }
  | { kind: "error"; output: string };
export type NodeModulesDirs =
  | { ok: true; dirs: string[] }
  | { ok: false; reason: "status_failed" | "dirty" | "list_failed" };
export type Removal = "removed" | "dirty" | "failed";
export type RemoveOptions = { force?: boolean; runKey?: string; contextScope?: string };
export interface Workspace {
  fetchMain(at: At): Promise<Out>;
  push(at: At, branch: string): Promise<Out>;
  fetchPrBranch(at: At, branch: string, localName: string, sha?: string): Promise<Out>;
  head(at: At): Promise<{ ok: true; sha: string } | Failed>;
  diff(at: At, base: string): Promise<string>;
  changedFiles(at: At, base: string, filter?: string): Promise<string[]>;
  log(at: At, base: string): Promise<string>;
  commitSubjects(at: At, base: string): Promise<string>;
  snapshot(at: At): Promise<string>;
  status(at: At): Promise<{ ok: true; porcelain: string } | Failed>;
  checkpoint(at: At, message: string): Promise<void>;
  mergeInProgress(at: At): Promise<boolean>;
  mergeMain(at: At, base: string): Promise<Done>;
  abortMerge(at: At): Promise<Done>;
  resetHard(at: At, sha: string): Promise<Done>;
  isAncestor(at: At, ref: string): Promise<boolean>;
  unmergedFiles(at: At): Promise<string[]>;
  theirCommits(at: At, preMergeSha: string, base: string, files: string[]): Promise<string[]>;
  conflictMarkers(at: At, files: string[]): Promise<ConflictMarkers>;
  stage(at: At, files: string[]): Promise<void>;
  commitMerge(at: At): Promise<Done>;
  conflictProbe(at: At, base: string): Promise<string[]>;
  install(at: At, runKey?: string, argv?: readonly string[], env?: ProjectEnv): Promise<Done>;
  nodeModulesDirs(at: At): Promise<NodeModulesDirs>;
  releaseNodeModules(at: At, dirs: string[]): Promise<Done>;
  freeKb(at: At): Promise<number | undefined>;
  remove(at: At, worktree: string, branches: string[], options?: RemoveOptions): Promise<Removal>;
  configClean(at: At): Promise<Done>;
  verify?(at: At, runKey: string, argv: [string, ...string[]], env?: ProjectEnv): Promise<Out>;
  stageContext?(scope: string, files: Record<string, string>): Promise<string>;
  cleanContext?(scope: string): Promise<void>;
  readText?(cwd: string, relPath: string): Promise<string>;
  checkPaths?(cwd: string, paths: string[]): Promise<Record<string, boolean>>;
}
export const badOut = (output: string): Out => ({ code: 1, output, timedOut: false });
export const okOut = (): Out => ({ code: 0, output: "", timedOut: false });
export const trimLines = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
