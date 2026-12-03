import { lstat, realpath, rm } from "node:fs/promises";
import { join, sep } from "node:path";
import type { Harness } from "@cycle/harness";
import type { StorageAgent, StorageItem } from "@cycle/protocol";
import type { Config } from "./config.ts";

export type AgentHome = { agent: string; name: string; home: string };

export const agentHomesOf = (
  harnesses: readonly Harness<Config>[],
  config: Config,
  dataDir: string,
  inherited: Record<string, string | undefined>,
): AgentHome[] =>
  harnesses.flatMap((harness) => {
    const context = { config, dataDir, inherited };
    const home =
      harness.storageDir !== undefined
        ? harness.storageDir(context)
        : harness.cli?.env(context).HOME;
    return home === undefined || home === ""
      ? []
      : [{ agent: harness.id, name: harness.name, home }];
  });

export const CACHE_LEAVES: readonly { id: string; path: readonly string[] }[] = [
  { id: "bun-cache", path: [".bun", "install", "cache"] },
  { id: "npm-cache", path: [".npm", "_cacache"] },
  { id: "npx-cache", path: [".npm", "_npx"] },
  { id: "library-caches", path: ["Library", "Caches"] },
  { id: "uv-cache", path: [".cache", "uv"] },
];

export const HISTORY_LEAVES: readonly { id: string; path: readonly string[] }[] = [
  { id: "projects", path: ["projects"] },
  { id: "sessions", path: ["sessions"] },
];

const missing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException).code === "ENOENT" ||
  (error as NodeJS.ErrnoException).code === "ENOTDIR";

export const sizeOf = async (path: string): Promise<number | undefined> => {
  try {
    const du = Bun.spawn(["du", "-skP", "--", path], {
      stdout: "pipe",
      stderr: "ignore",
      signal: AbortSignal.timeout(30_000),
    });
    const out = await new Response(du.stdout).text();
    await du.exited;
    const kilobytes = Number.parseInt(out, 10);
    return Number.isFinite(kilobytes) ? kilobytes * 1024 : undefined;
  } catch {
    return undefined;
  }
};

type HomeState = { state: "managed"; real: string } | { state: "missing" } | { state: "unmanaged" };

const homeState = async (home: string, dataDir: string): Promise<HomeState> => {
  try {
    const [real, root] = await Promise.all([realpath(home), realpath(dataDir)]);
    return real.startsWith(root + sep) ? { state: "managed", real } : { state: "unmanaged" };
  } catch (error) {
    return missing(error) ? { state: "missing" } : { state: "unmanaged" };
  }
};

const leafPath = async (home: string, path: readonly string[]): Promise<string | undefined> => {
  const full = join(home, ...path);
  try {
    const info = await lstat(full);
    if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
    return (await realpath(full)) === full ? full : undefined;
  } catch {
    return undefined;
  }
};

const itemsOf = async (
  home: string,
  leaves: typeof CACHE_LEAVES,
  kind: StorageItem["kind"],
): Promise<StorageItem[]> => {
  const found = await Promise.all(
    leaves.map(async (leaf) => {
      const path = await leafPath(home, leaf.path);
      if (path === undefined) return undefined;
      const bytes = await sizeOf(path);
      return bytes === undefined ? undefined : { id: leaf.id, kind, bytes };
    }),
  );
  return found.filter((item): item is StorageItem => item !== undefined);
};

export const readStorage = async (
  homes: readonly AgentHome[],
  dataDir: string,
): Promise<StorageAgent[]> =>
  Promise.all(
    homes.map(async ({ agent, name, home }): Promise<StorageAgent> => {
      const found = await homeState(home, dataDir);
      if (found.state !== "managed")
        return { agent, name, managed: found.state === "missing", items: [] };
      const [caches, history] = await Promise.all([
        itemsOf(found.real, CACHE_LEAVES, "cache"),
        itemsOf(found.real, HISTORY_LEAVES, "history"),
      ]);
      return { agent, name, managed: true, items: [...caches, ...history] };
    }),
  );

export type CleanResult =
  | { cleaned: true; freedBytes: number }
  | {
      cleaned: false;
      problem: "unmanaged" | "unknown_agent" | "busy" | "failed";
      message: string;
    };

export class CacheRemovals {
  readonly #active = new Map<string, Promise<void>>();
  constructor(
    private readonly removeTree = (path: string) => rm(path, { recursive: true, force: true }),
  ) {}

  active(agent: string) {
    return this.#active.get(agent);
  }

  remove(agent: string, path: string) {
    const done = this.removeTree(path).finally(() => this.#active.delete(agent));
    this.#active.set(agent, done);
    return done;
  }
}

export const cleanStorage = async (
  homes: readonly AgentHome[],
  dataDir: string,
  agent: string,
  busy: () => boolean = () => false,
  removals = new CacheRemovals(),
  measure = sizeOf,
): Promise<CleanResult> => {
  const target = homes.find((h) => h.agent === agent);
  if (target === undefined)
    return { cleaned: false, problem: "unknown_agent", message: `No agent named ${agent}.` };
  const found = await homeState(target.home, dataDir);
  if (found.state === "unmanaged")
    return {
      cleaned: false,
      problem: "unmanaged",
      message: `${target.name}'s home is not inside Cycle's data folder, so nothing in it is cleared.`,
    };
  if (found.state === "missing") return { cleaned: true, freedBytes: 0 };
  let freedBytes = 0;
  let removed = 0;
  let failed = 0;
  for (const leaf of CACHE_LEAVES) {
    const path = await leafPath(found.real, leaf.path);
    if (path === undefined) continue;
    const bytes = await measure(path);
    if (busy() || removals.active(agent))
      return {
        cleaned: false,
        problem: "busy",
        message: "A session of this agent started working. Clean up when it has finished.",
      };
    try {
      await removals.remove(agent, path);
      freedBytes += bytes ?? 0;
      removed += 1;
    } catch {
      failed += 1;
    }
  }
  if (failed > 0 && removed === 0)
    return {
      cleaned: false,
      problem: "failed",
      message: `${target.name}'s caches could not be removed. Check the folder's permissions.`,
    };
  return { cleaned: true, freedBytes };
};
