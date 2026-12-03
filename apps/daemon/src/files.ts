import { readdir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { within } from "./trust-file.ts";

export type FileEntry = { path: string; kind: "file" | "folder" };

export type FileSearch = { entries: FileEntry[]; truncated: boolean };

export const FILE_SEARCH_LIMITS = { entries: 50_000, ms: 2_000, results: 50 } as const;

const SKIPPED = new Set([".git", "node_modules"]);

const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

export const rank = (path: string, query: string): number | undefined => {
  const lower = path.toLowerCase();
  if (query.includes("/")) return lower.includes(query) ? 2 : undefined;
  const name = nameOf(lower);
  if (name.startsWith(query)) return 0;
  if (name.includes(query)) return 1;
  return lower.includes(query) ? 2 : undefined;
};

export const searchFiles = async (
  cwd: string,
  rawQuery: string,
  limit: number = 20,
  budget: { entries: number; ms: number } = FILE_SEARCH_LIMITS,
): Promise<FileSearch> => {
  const query = rawQuery.trim().toLowerCase();
  const wanted = Math.max(1, Math.min(limit, FILE_SEARCH_LIMITS.results));
  const withDots = query.includes(".");
  let root: string;
  try {
    root = await realpath(cwd);
  } catch {
    return { entries: [], truncated: false };
  }
  const started = Date.now();
  const found: { entry: FileEntry; rank: number }[] = [];
  let seen = 0;
  let truncated = false;
  let level = [root];
  walk: while (level.length > 0) {
    const next: string[] = [];
    for (const dir of level) {
      if (Date.now() - started > budget.ms) {
        truncated = true;
        break walk;
      }
      let items: import("node:fs").Dirent[];
      try {
        const here = await realpath(dir);
        if (!within(here, root)) continue;
        items = await readdir(here, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const item of items) {
        if (item.isSymbolicLink()) continue;
        const isDir = item.isDirectory();
        if (!isDir && !item.isFile()) continue;
        if (isDir && SKIPPED.has(item.name)) continue;
        if (item.name.startsWith(".") && !withDots) continue;
        seen += 1;
        if (seen > budget.entries) {
          truncated = true;
          break walk;
        }
        const full = join(dir, item.name);
        const path = relative(root, full).split(sep).join("/");
        if (path === "" || path.startsWith("../") || path === "..") continue;
        if (isDir && query !== "") next.push(full);
        if (query === "") {
          if (!path.includes("/"))
            found.push({ entry: { path, kind: isDir ? "folder" : "file" }, rank: isDir ? 0 : 1 });
          continue;
        }
        const r = rank(path, query);
        if (r !== undefined)
          found.push({ entry: { path, kind: isDir ? "folder" : "file" }, rank: r });
      }
    }
    level = next;
  }
  found.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.entry.path.length - b.entry.path.length ||
      a.entry.path.localeCompare(b.entry.path),
  );
  return { entries: found.slice(0, wanted).map((f) => f.entry), truncated };
};
