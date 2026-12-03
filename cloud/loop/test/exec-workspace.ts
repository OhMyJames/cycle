import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Deps } from "../src/engine/flow.ts";
import { GIT_SAFE, gitCleanEnv, gitDeliverAuthArgs, gitDeliverEnv, verifyEnv } from "../src/env.ts";
import { Pipeline as CorePipeline } from "../src/pipeline.ts";
import { type At, fail, OK } from "../src/ports/forge.ts";
import { resolvePrFetch, withRepoLock } from "../src/ports/git.ts";
import { githubForge } from "../src/ports/github.ts";
import { badOut, type Done, trimLines, type Workspace } from "../src/ports/workspace.ts";
import type { Exec } from "../src/types.ts";

export type { Deps, StepResult } from "../src/engine/flow.ts";
export type DepsInput = Omit<Deps, "forge" | "workspace"> &
  Partial<Pick<Deps, "forge" | "workspace">>;

const done = (r: { code: number; output: string }): Done => (r.code === 0 ? OK : fail(r.output));
const GREP_ARGS = "--literal-pathspecs grep --no-index -l -E -e".split(" ");
const MERGE_TREE_ARGS = "merge-tree --write-tree --name-only --no-messages".split(" ");
const LS_IGNORED_ARGS = "ls-files -z --others --ignored --exclude-standard --directory".split(" ");
type ExecWsDeps = {
  exec: Exec;
  env: Record<string, string | undefined>;
  repoRoot: string;
  remote: string;
  stateDir?: string;
};

export const execWorkspace = ({ exec, env, repoRoot, remote, stateDir }: ExecWsDeps): Workspace => {
  const git = (at: At, args: string[]) =>
    exec(["git", ...GIT_SAFE, ...args], {
      cwd: at.cwd,
      env: gitCleanEnv(env, stateDir),
      timeoutMs: at.timeoutMs,
    });
  const gitDeliver = (at: At, args: string[]) =>
    exec(["git", ...GIT_SAFE, ...gitDeliverAuthArgs(env), ...args], {
      cwd: at.cwd,
      env: gitDeliverEnv(env, stateDir),
      timeoutMs: at.timeoutMs,
    });
  const gitText = async (at: At, ...args: string[]) => (await git(at, args)).output;
  const gitLines = async (at: At, ...args: string[]) => trimLines(await gitText(at, ...args));
  const gitDone = async (at: At, ...args: string[]) => done(await git(at, args));
  const runVerify = (at: At, argv: string[]) =>
    exec(argv, { cwd: at.cwd, env: verifyEnv(env), timeoutMs: at.timeoutMs });
  const fetchMain: Workspace["fetchMain"] = (at) =>
    withRepoLock(repoRoot, () => gitDeliver(at, ["fetch", remote]));
  return {
    fetchMain,
    fetchPrBranch: (at, branch, localName, sha) =>
      withRepoLock(repoRoot, async () => {
        const res = resolvePrFetch(branch, localName, sha);
        return res.ok
          ? gitDeliver({ cwd: repoRoot, timeoutMs: at.timeoutMs }, [
              "fetch",
              remote,
              `+${res.source}:${res.stageRef}`,
            ])
          : badOut(res.error);
      }),
    push: (at, branch) => gitDeliver(at, ["push", remote, `HEAD:refs/heads/${branch}`]),
    head: async (at) => {
      const r = await git(at, ["rev-parse", "HEAD"]);
      return r.code === 0 ? { ok: true, sha: r.output.trim() } : fail(r.output);
    },
    diff: (at, base) => gitText(at, "diff", "--no-ext-diff", "--no-textconv", `${base}...HEAD`),
    changedFiles: (at, base, filter) =>
      gitLines(
        at,
        "diff",
        "--no-ext-diff",
        "--name-only",
        ...(filter !== undefined ? [`--diff-filter=${filter}`] : []),
        `${base}...HEAD`,
      ),
    log: (at, base) => gitText(at, "log", "--oneline", `${base}..HEAD`),
    commitSubjects: (at, base) =>
      gitText(at, "log", "--reverse", "--no-merges", "--format=%s", `${base}..HEAD`),
    snapshot: async (at) =>
      `${(await gitText(at, "rev-parse", "HEAD")).trim()}\n${await gitText(at, "status", "--porcelain")}`,
    status: async (at) => {
      const r = await git(at, ["status", "--porcelain"]);
      return r.code === 0 ? { ok: true, porcelain: r.output } : fail(r.output);
    },
    checkpoint: async (at, message) => {
      if ((await gitText(at, "status", "--porcelain")).trim() === "") return;
      await git(at, ["add", "-A"]);
      await git(at, ["commit", "-m", message]);
    },
    mergeInProgress: async (at) =>
      (await git(at, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0,
    mergeMain: (at, base) => gitDone(at, "merge", "--no-edit", base),
    abortMerge: (at) => gitDone(at, "merge", "--abort"),
    resetHard: (at, sha) => gitDone(at, "reset", "--hard", sha),
    isAncestor: async (at, ref) =>
      (await git(at, ["merge-base", "--is-ancestor", ref, "HEAD"])).code === 0,
    unmergedFiles: (at) => gitLines(at, "diff", "--no-ext-diff", "--name-only", "--diff-filter=U"),
    theirCommits: (at, preMergeSha, base, files) =>
      gitLines(at, "log", "--format=%s", `${preMergeSha}..${base}`, "--", ...files),
    conflictMarkers: async (at, files) => {
      const pat = `^(${"<".repeat(7)}|${">".repeat(7)})( |$)`;
      const r = await git(at, [...GREP_ARGS, pat, "--", ...files]);
      if (r.code === 0) return { kind: "found", files: trimLines(r.output) };
      return r.code === 1 ? { kind: "clean" } : { kind: "error", output: r.output };
    },
    stage: async (at, files) =>
      void (await git(at, ["--literal-pathspecs", "add", "-A", "--", ...files])),
    commitMerge: (at) => gitDone(at, "commit", "--no-edit"),
    conflictProbe: async (at, base) => {
      await fetchMain(at);
      const m = await git(at, [...MERGE_TREE_ARGS, "HEAD", base]);
      return m.code === 1 ? trimLines(m.output.split("\n").slice(1).join("\n")) : [];
    },
    install: async (at, _runKey, argv = ["bun", "install"]) => done(await runVerify(at, [...argv])),
    nodeModulesDirs: async (at) => {
      const status = await git(at, ["status", "--porcelain"]);
      if (status.code !== 0) return { ok: false, reason: "status_failed" };
      if (status.output.trim() !== "") return { ok: false, reason: "dirty" };
      const listed = await git(at, LS_IGNORED_ARGS);
      if (listed.code !== 0) return { ok: false, reason: "list_failed" };
      const dirs = listed.output
        .split("\0")
        .map((l) => l.trim().replace(/\/+$/, ""))
        .filter(
          (d) =>
            d !== "" &&
            !d.startsWith("/") &&
            !d.split("/").includes("..") &&
            d.split("/").at(-1) === "node_modules",
        );
      return { ok: true, dirs };
    },
    releaseNodeModules: async (at, dirs) => done(await runVerify(at, ["rm", "-rf", "--", ...dirs])),
    freeKb: async (at) => {
      try {
        const out = await runVerify({ cwd: at.cwd, timeoutMs: 10_000 }, ["df", "-kP", at.cwd]);
        const rows = out.code === 0 ? out.output.trim().split("\n") : [];
        if (rows.length !== 2 || !/avail/i.test(rows[0] ?? "")) return undefined;
        const row = (rows[1] ?? "").trim().split(/\s+/);
        const cap = row.findIndex((t) => /^\d+%$/.test(t));
        const field = cap > 0 ? (row[cap - 1] ?? "") : "";
        const free = /^\d+$/.test(field) ? Number(field) : Number.NaN;
        return Number.isSafeInteger(free) ? free : undefined;
      } catch {
        return undefined;
      }
    },
    remove: async (at, worktree, branches, options) => {
      if (existsSync(worktree) || !existsSync(repoRoot)) {
        if (options?.force !== true) {
          const status = await git({ ...at, cwd: worktree }, ["status", "--porcelain"]);
          if (status.code !== 0) return "failed";
          if (status.output.trim() !== "") return "dirty";
        }
        const args = [
          "worktree",
          "remove",
          ...(options?.force === true ? ["--force"] : []),
          worktree,
        ];
        if ((await git(at, args)).code !== 0) return "failed";
      } else if ((await git(at, ["worktree", "prune"])).code !== 0) return "failed";
      if (options?.contextScope && stateDir !== undefined)
        await rm(join(stateDir, "staged", options.contextScope), { recursive: true, force: true });
      for (const branch of branches) {
        const del = await git(at, ["branch", "-D", branch]);
        if (del.code !== 0 && !/not found/i.test(del.output)) return "failed";
      }
      return "removed";
    },
    configClean: async () => OK,
    verify: (at, _runKey, argv) => runVerify(at, argv),
    stageContext: async (scope, files) => {
      const dir = join(stateDir ?? repoRoot, "staged", scope);
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true, mode: 0o700 });
      for (const [name, content] of Object.entries(files)) {
        const target = join(dir, name);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, content, { mode: 0o600 });
      }
      return dir;
    },
    cleanContext: async (scope) => {
      if (stateDir !== undefined)
        await rm(join(stateDir, "staged", scope), { recursive: true, force: true });
    },
    readText: (cwd, relPath) => readFile(join(cwd, relPath), "utf8"),
    checkPaths: async (cwd, paths) =>
      Object.fromEntries(paths.map((p) => [p, existsSync(join(cwd, p))])),
  };
};

export class Pipeline extends CorePipeline {
  constructor(input: DepsInput) {
    super({
      ...input,
      forge: input.forge ?? githubForge({ exec: input.exec, env: input.env }),
      workspace:
        input.workspace ??
        execWorkspace({
          exec: input.exec,
          env: input.env,
          repoRoot: input.config.repoRoot,
          remote: input.config.remote,
          stateDir: input.config.stateDir,
        }),
    });
  }
}
