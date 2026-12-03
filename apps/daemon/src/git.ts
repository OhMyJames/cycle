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
  for (const name of ["PATH", "HOME"] as const) {
    const value = inherited[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
};

export type GitResult = {
  code: number;
  stdout: Uint8Array;
  cut: boolean;
};

export type GitOptions = {
  input?: string;
  literal?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
};

const readUpTo = async (
  stream: ReadableStream<Uint8Array>,
  max: number,
): Promise<{ bytes: Uint8Array; cut: boolean }> => {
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
  options: GitOptions = {},
): Promise<GitResult | undefined> => {
  let child: Bun.Subprocess<"pipe", "pipe", "ignore">;
  try {
    child = Bun.spawn(["git", "-C", dir, ...HARDENED, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: {
        ...gitEnv(),
        GIT_CEILING_DIRECTORIES: dirname(top),
        ...(options.literal === true ? { GIT_LITERAL_PATHSPECS: "1" } : {}),
      },
    });
  } catch {
    return undefined;
  }
  const timer = setTimeout(() => child.kill(), options.timeoutMs ?? TIME_LIMIT_MS);
  try {
    const output = readUpTo(child.stdout, options.maxBytes ?? Number.POSITIVE_INFINITY);
    if (options.input !== undefined) child.stdin.write(options.input);
    await child.stdin.end();
    const { bytes, cut } = await output;
    if (cut) child.kill();
    const code = await child.exited;
    if (!cut && child.signalCode !== null) return undefined;
    return { code, stdout: bytes, cut };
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
  const repository = await repositoryOf(dir);
  if (repository === undefined || !trusts(repository)) return new Set();
  const input = names.map((name) => `./${name}\0`).join("");
  const result = await runGit(dir, repository, ["check-ignore", "-z", "--stdin"], { input });
  if (result === undefined || result.code !== 0) return new Set();
  return new Set(
    new TextDecoder()
      .decode(result.stdout)
      .split("\0")
      .filter((name) => name !== "")
      .map((name) => (name.startsWith("./") ? name.slice(2) : name)),
  );
};

export const worktreeRootsOf = async (
  dir: string,
  trusts: (repository: string) => boolean,
): Promise<string[]> => {
  const repository = await repositoryOf(dir);
  if (repository === undefined || !trusts(repository)) return [];
  const dotGit = await lstat(join(repository, ".git")).catch(() => undefined);
  if (dotGit === undefined) return [];
  if (dotGit.isDirectory()) {
    const linked = await readdir(join(repository, ".git", "worktrees")).catch(() => []);
    if (linked.length === 0) return [];
  }
  const result = await runGit(dir, repository, ["worktree", "list", "--porcelain", "-z"]);
  if (result === undefined || result.code !== 0) return [];
  const text = new TextDecoder().decode(result.stdout);
  const paths: string[] = [];
  for (const block of text.split("\0\0")) {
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
  if (main === undefined) return [];
  const registry = await realpath(join(main, ".git", "worktrees")).catch(() => undefined);
  const verified = await Promise.all(
    roots.slice(1).map(async (root) => ((await linksBack(root, registry)) ? root : undefined)),
  );
  return [main, ...verified.filter((p): p is string => p !== undefined)];
};

const linksBack = async (root: string, registry: string | undefined): Promise<boolean> => {
  if (registry === undefined) return false;
  const file = await lstat(join(root, ".git")).catch(() => undefined);
  if (file === undefined || !file.isFile()) return false;
  const line = (await readFile(join(root, ".git"), "utf8").catch(() => "")).split("\n")[0] ?? "";
  if (!line.startsWith("gitdir: ")) return false;
  const entry = await realpath(line.slice(8).trim()).catch(() => undefined);
  return entry?.startsWith(registry + sep) === true;
};
