import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

const TIME_LIMIT_MS = 5_000;
const HARDENED = [
  "--no-pager",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.external=",
  "-c",
  "core.pager=cat",
];

export const gitEnv = (inherited: Record<string, string | undefined> = process.env) => {
  const env: Record<string, string> = {
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
  for (const k of ["PATH", "HOME"] as const) if (inherited[k] !== undefined) env[k] = inherited[k];
  return env;
};

export type GitResult = { code: number; stdout: Uint8Array; cut: boolean };
export type GitOptions = {
  input?: string;
  literal?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
};

const readUpTo = async (stream: ReadableStream<Uint8Array>, max: number) => {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size > max) {
      await reader.cancel();
      return { bytes: Buffer.concat(chunks).subarray(0, max), cut: true };
    }
  }
  return { bytes: Buffer.concat(chunks), cut: false };
};

export const runGit = async (
  dir: string,
  top: string,
  args: readonly string[],
  opts: GitOptions = {},
): Promise<GitResult | undefined> => {
  let child: Bun.Subprocess<"pipe", "pipe", "ignore">;
  try {
    const env = {
      ...gitEnv(),
      GIT_CEILING_DIRECTORIES: dirname(top),
      ...(opts.literal === true ? { GIT_LITERAL_PATHSPECS: "1" } : {}),
    };
    child = Bun.spawn(["git", "-C", dir, ...HARDENED, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env,
    });
  } catch {
    return undefined;
  }
  const timer = setTimeout(() => child.kill(), opts.timeoutMs ?? TIME_LIMIT_MS);
  try {
    const output = readUpTo(child.stdout, opts.maxBytes ?? Number.POSITIVE_INFINITY);
    if (opts.input !== undefined) child.stdin.write(opts.input);
    await child.stdin.end();
    const { bytes, cut } = await output;
    if (cut) child.kill();
    const code = await child.exited;
    return !cut && child.signalCode !== null ? undefined : { code, stdout: bytes, cut };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
};

export const repositoryOf = async (dir: string): Promise<string | undefined> => {
  for (let at = dir; ; at = dirname(at)) {
    if (
      await lstat(join(at, ".git")).then(
        () => true,
        () => false,
      )
    )
      return at;
    if (dirname(at) === at) return undefined;
  }
};

export const ignoredNames = async (
  dir: string,
  names: readonly string[],
  trusts: (repository: string) => boolean,
): Promise<Set<string>> => {
  if (names.length === 0) return new Set();
  const repo = await repositoryOf(dir);
  if (!repo || !trusts(repo)) return new Set();
  const input = names.map((n) => `./${n}\0`).join("");
  const res = await runGit(dir, repo, ["check-ignore", "-z", "--stdin"], { input });
  if (res?.code !== 0) return new Set();
  return new Set(
    new TextDecoder()
      .decode(res.stdout)
      .split("\0")
      .filter((n) => n !== "")
      .map((n) => (n.startsWith("./") ? n.slice(2) : n)),
  );
};

const linksBack = async (root: string, registry: string | undefined): Promise<boolean> => {
  if (!registry) return false;
  const file = await lstat(join(root, ".git")).catch(() => undefined);
  if (!file?.isFile()) return false;
  const line = (await readFile(join(root, ".git"), "utf8").catch(() => "")).split("\n")[0] ?? "";
  if (!line.startsWith("gitdir: ")) return false;
  const entry = await realpath(line.slice(8).trim()).catch(() => undefined);
  return entry?.startsWith(registry + sep) === true;
};

export const worktreeRootsOf = async (
  dir: string,
  trusts: (repository: string) => boolean,
): Promise<string[]> => {
  const repo = await repositoryOf(dir);
  if (!repo || !trusts(repo)) return [];
  const dotGit = await lstat(join(repo, ".git")).catch(() => undefined);
  if (!dotGit) return [];
  if (
    dotGit.isDirectory() &&
    (await readdir(join(repo, ".git", "worktrees")).catch(() => [])).length === 0
  )
    return [];
  const res = await runGit(dir, repo, ["worktree", "list", "--porcelain", "-z"]);
  if (res?.code !== 0) return [];
  const paths: string[] = [];
  for (const block of new TextDecoder().decode(res.stdout).split("\0\0")) {
    let path: string | undefined;
    let skip = false;
    for (const line of block.split("\0")) {
      if (line.startsWith("worktree ")) path = line.slice(9);
      else if (line === "bare" || line === "prunable" || line.startsWith("prunable ")) skip = true;
    }
    if (path !== undefined && !skip) paths.push(path);
  }
  const resolved = await Promise.all(paths.map((p) => realpath(p).catch(() => undefined)));
  const roots = [...new Set(resolved.filter((p): p is string => p !== undefined))];
  const main = roots[0];
  if (!main) return [];
  const registry = await realpath(join(main, ".git", "worktrees")).catch(() => undefined);
  const verified = await Promise.all(
    roots.slice(1).map(async (r) => ((await linksBack(r, registry)) ? r : undefined)),
  );
  return [main, ...verified.filter((p): p is string => p !== undefined)];
};
